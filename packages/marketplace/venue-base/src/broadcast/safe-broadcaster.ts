// SPDX-License-Identifier: MIT

// The single transaction path (design §6.1 single-broadcaster rule). Every venue writer -- claim,
// settlement, lifecycle, posting -- funnels through `execute`. Two independent nonce stacks
// against one Safe and one EOA is the #525/#562/#897 failure class; it is excluded here by
// construction: one lock, one ledger, one nonce assignment.
import {
  JINN_ROUTER_V3_ABI,
  SAFE_ABI,
  SafeInnerRevertError,
  decodeSafeInnerRevert,
  formatDecodedRevert,
  type PostingOutcome,
  type SafeBroadcastPort,
} from "@jinn-network/marketplace-binding";
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  parseTransaction,
  type Account,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import {
  BROADCAST_DEFAULTS,
  CostCapError,
  SenderBusyError,
  classifyBroadcastError,
  flattenError,
  isDefiniteRejection,
  isNonceTooLow,
  isReplacementRefused,
  type VenueRevertClassification,
} from "./classify.js";
import { bumpFees, type FeeSnapshot } from "./fees.js";
import type { BroadcastLock } from "./lock.js";
import type { SubmissionLedger, SubmissionRecord } from "./ledger.js";
import {
  hashesOf,
  lookUpReceipt,
  recordAndSend,
  resolveMinedNonce,
  settleOpenSubmissions,
  type OutgoingTransaction,
} from "./open-submissions.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

export interface SafeBroadcastRequest {
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  /** Logical operation identity; stored in the ledger so reconciliation never adopts a foreign tx. */
  readonly logicalTx: string;
  /**
   * Safe `Enum.Operation`: `0` = CALL (default), `1` = DELEGATECALL. A batched request routed
   * through the MultiSend singleton MUST use `1`, otherwise every inner call executes with
   * `msg.sender == MultiSend` instead of the Safe and the venue's operator checks reject it.
   * A single-target call always uses `0`.
   */
  readonly operation?: 0 | 1;
  /**
   * Runs under the sender lock, after every earlier transaction of this sender is settled and
   * immediately before a new one is signed. Waiting for the lock can take as long as the previous
   * holder's lease, so a caller that decided to send from a chain read makes that read again here
   * and throws to send nothing.
   */
  readonly beforeSign?: () => Promise<void>;
}

export interface SafeBroadcastReceipt {
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly logs: readonly Log[];
  /** True when the inner call reverted because its effect is already on chain. */
  readonly alreadySettled: boolean;
}

export interface SafeBroadcastOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly stuckNonceAfterMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Product-owned per-operation gas-cost cap, evaluated over the exact Safe calldata. */
  readonly maxCostWei?: (request: SafeBroadcastRequest) => bigint;
}

export interface BaseVenueSafeBroadcaster extends SafeBroadcastPort {
  execute(request: SafeBroadcastRequest): Promise<SafeBroadcastReceipt>;
  classify(error: unknown): VenueRevertClassification;
}

/**
 * Pre-validated (approved-hash) signature encoding: `r` = the signer address, `s` = 0, `v` = 1.
 * Safe contracts specification, `checkNSignatures`: `v == 1` means the signature is
 * pre-validated by `approvedHashes[owner][hash]` or by `owner == msg.sender`. Exported for the
 * callers that need the approved-hash form rather than the eth_sign form.
 */
export function encodePreValidatedSignature(signer: Address): Hex {
  const r = signer.toLowerCase().replace("0x", "").padStart(64, "0");
  return `0x${r}${"0".repeat(64)}01` as Hex;
}

/**
 * eth_sign `v` adjustment. Safe contracts specification, `checkNSignatures`: `v > 30` marks a
 * signature produced over the `"\x19Ethereum Signed Message:\n32"`-prefixed hash, so an EOA
 * `personal_sign` result must have 4 added to its recovery id before the Safe will accept it.
 */
function toSafeEthSignSignature(signature: Hex): Hex {
  const bytes = Buffer.from(signature.slice(2), "hex");
  if (bytes.length !== 65) {
    throw new Error(`expected a 65-byte signature, received ${bytes.length} bytes`);
  }
  bytes[64] = bytes[64]! + 4;
  return `0x${bytes.toString("hex")}` as Hex;
}

function minedReceipt(receipt: TransactionReceipt): SafeBroadcastReceipt {
  const { transactionHash: txHash, blockNumber, blockHash, logs } = receipt;
  return { txHash, blockNumber, blockHash, logs, alreadySettled: false };
}

export function createSafeBroadcaster(input: {
  readonly chainId: number;
  readonly safeAddress: Address;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly ledger: SubmissionLedger;
  readonly lock: BroadcastLock;
  readonly options?: SafeBroadcastOptions;
}): BaseVenueSafeBroadcaster {
  const options = input.options ?? {};
  const maxAttempts = options.maxAttempts ?? BROADCAST_DEFAULTS.maxAttempts;
  const baseDelayMs = options.baseDelayMs ?? BROADCAST_DEFAULTS.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? BROADCAST_DEFAULTS.maxDelayMs;
  const stuckNonceAfterMs = options.stuckNonceAfterMs ?? BROADCAST_DEFAULTS.stuckNonceAfterMs;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const account = input.walletClient.account;
  if (account === undefined) {
    throw new Error("venue-base requires an injected WalletClient account (signer-injection only)");
  }
  // Re-bound to a definitely-`Account`-typed const: TS does not carry the `undefined` guard's
  // narrowing of `account` into the nested `async function` closures below (`executeInner` et
  // al.), so the raw `account` capture still types as `Account | undefined` at their call sites.
  const signer: Account = account;
  const from = signer.address;

  async function estimateFees(previous: FeeSnapshot | undefined, attemptIndex: number): Promise<FeeSnapshot> {
    try {
      const estimate = await input.publicClient.estimateFeesPerGas();
      return bumpFees(
        {
          ...(estimate.maxFeePerGas === undefined ? {} : { maxFeePerGas: estimate.maxFeePerGas }),
          ...(estimate.maxPriorityFeePerGas === undefined
            ? {}
            : { maxPriorityFeePerGas: estimate.maxPriorityFeePerGas }),
        },
        previous,
        attemptIndex,
      );
    } catch {
      const gasPrice = await input.publicClient.getGasPrice();
      return bumpFees({ gasPrice }, previous, attemptIndex);
    }
  }

  async function decodeInner(request: SafeBroadcastRequest, txHash: Hex | null): Promise<SafeInnerRevertError | undefined> {
    const inner = await decodeSafeInnerRevert(input.publicClient, {
      safeAddress: input.safeAddress,
      to: request.to,
      value: request.value,
      data: request.data,
    });
    if (inner.decodedName !== null) {
      return new SafeInnerRevertError(
        `Safe execTransaction inner revert: ${formatDecodedRevert(inner.decodedName, inner.decodedArgs)}`,
        inner.innerSelector, inner.innerData, inner.decodedName, inner.decodedArgs, txHash,
      );
    }
    if (inner.innerSelector !== null) {
      return new SafeInnerRevertError(
        `Safe execTransaction inner revert (undecoded selector ${inner.innerSelector})`,
        inner.innerSelector, inner.innerData, null, null, txHash,
      );
    }
    return undefined;
  }

  async function assertSignerIsOwner(): Promise<void> {
    const isOwner = await input.publicClient.readContract({
      address: input.safeAddress, abi: SAFE_ABI, functionName: "isOwner", args: [from],
    });
    if (isOwner !== true) {
      throw new Error(
        "Safe execTransaction rejected (GS026: invalid owner — signing key is not a Safe owner). "
        + "Repair the Safe owner set or repoint the agent signing key to a current owner.",
      );
    }
  }

  /** The reconcile step: adopt the ledger's tx at this nonce only when it is provably ours. */
  async function reconcile(nonce: number, request: SafeBroadcastRequest): Promise<SafeBroadcastReceipt | undefined> {
    const existing = input.ledger.get({ chainId: input.chainId, from, nonce });
    if (existing === undefined || !(await isSameCall(existing, request))) return undefined;
    const receipt = await lookUpReceipt(input.publicClient, existing);
    if (receipt?.status !== "success") return undefined;
    input.ledger.markResolved({ chainId: input.chainId, from, nonce }, now());
    return minedReceipt(receipt);
  }

  function decodeCall(calldata: Hex, logicalTx: string): SafeBroadcastRequest {
    const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: calldata });
    if (functionName !== "execTransaction") throw new Error(`the ledger holds a Safe ${functionName} call`);
    const [to, value, data, operation, safeTxGas, , gasPrice] = args;
    // Safe 1.3 can return false without reverting when either gas setting is nonzero.
    // In that case the outer receipt alone cannot establish that the action succeeded.
    if (safeTxGas !== 0n || gasPrice !== 0n) throw new Error("Safe execution can mask an inner failure");
    if (operation !== 0 && operation !== 1) throw new Error(`unknown Safe operation ${operation}`);
    return { to, value, data, operation, logicalTx };
  }

  function matchesInnerCall(calldata: Hex, request: SafeBroadcastRequest): boolean {
    const inner = decodeCall(calldata, request.logicalTx);
    return inner.to.toLowerCase() === request.to.toLowerCase() && inner.operation === (request.operation ?? 0)
      && inner.value === request.value && inner.data.toLowerCase() === request.data.toLowerCase();
  }

  async function isSameCall(row: SubmissionRecord, request: SafeBroadcastRequest): Promise<boolean> {
    if (row.logicalTx !== request.logicalTx || row.to?.toLowerCase() !== input.safeAddress.toLowerCase()
      || row.value !== request.value || row.data?.toLowerCase() !== request.data.toLowerCase()) return false;
    try {
      // Before v6 only the hash and partial call identity were stored. Recover the full Safe
      // payload from the node, or leave the operation unresolved until it can be identified.
      if (!row.txHash) throw new Error("ledger transaction has no hash");
      const tx = row.rawTransaction !== undefined
        ? parseTransaction(row.rawTransaction)
        : await input.publicClient.getTransaction({ hash: row.txHash });
      if ("hash" in tx && (tx.hash !== row.txHash || tx.from.toLowerCase() !== row.from.toLowerCase())) {
        throw new Error("node returned a different transaction");
      }
      if (tx.to?.toLowerCase() !== input.safeAddress.toLowerCase() || tx.nonce !== row.nonce) {
        throw new Error("ledger transaction does not match the recorded Safe and nonce");
      }
      return matchesInnerCall("input" in tx ? tx.input : tx.data!, request);
    } catch (cause) {
      throw new SenderBusyError(`cannot verify the Safe call at nonce ${row.nonce}; nothing was sent`, { cause });
    }
  }

  function assertWithinCost(request: SafeBroadcastRequest, gas: bigint, fees: FeeSnapshot): void {
    if (options.maxCostWei === undefined) return;
    const feePerGas = fees.maxFeePerGas ?? fees.gasPrice;
    if (feePerGas === undefined) throw new Error("Safe broadcast fee estimate is unavailable");
    const exactMaximumWei = gas * feePerGas;
    const cap = options.maxCostWei(request);
    if (cap <= 0n || exactMaximumWei > cap) {
      throw new CostCapError(`Safe broadcast exact gas maximum ${exactMaximumWei} exceeds configured cap ${cap}`);
    }
  }

  /** The cost cap of a transaction read back from the ledger, which belongs to any operation. */
  function assertResendWithinCost(transaction: OutgoingTransaction, fees: FeeSnapshot, logicalTx: string): void {
    assertWithinCost(decodeCall(transaction.data, logicalTx), transaction.gas, fees);
  }

  async function executeInner(request: SafeBroadcastRequest): Promise<SafeBroadcastReceipt> {
    /** Undefined whenever this sender's open transactions have to be settled (again) first. */
    let pinnedNonce: number | undefined;
    const recovery = {
      publicClient: input.publicClient, ledger: input.ledger, now,
      matchesInnerCall: (data: Hex) => matchesInnerCall(data, request),
    };
    let refusedFees: FeeSnapshot | undefined;
    let retryHash: Hex | undefined;
    // One stale window to wait for a transaction, one after it was sent again, one to spare.
    const budget = { remainingMs: stuckNonceAfterMs * 3 };
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (pinnedNonce === undefined) {
        const settled = await settleOpenSubmissions({
          ...recovery, chainId: input.chainId, signer, walletClient: input.walletClient,
          isSameCall: (row) => isSameCall(row, request), assertWithinCost: assertResendWithinCost,
          staleAfterMs: stuckNonceAfterMs, budget, sleep, retryHash,
        });
        if (settled.kind === "mined") return minedReceipt(settled.receipt);
        pinnedNonce = settled.nonce;
        retryHash = undefined;
        refusedFees = undefined;
      }
      await request.beforeSign?.();

      const row = input.ledger.get({ chainId: input.chainId, from, nonce: pinnedNonce });
      const priorTxHashes = row !== undefined && (await isSameCall(row, request)) ? hashesOf(row) : [];
      let fees = await estimateFees(refusedFees, refusedFees === undefined ? 0 : attempt);
      const safeNonce = await input.publicClient.readContract({
        address: input.safeAddress, abi: SAFE_ABI, functionName: "nonce",
      });
      const safeTxHash = await input.publicClient.readContract({
        address: input.safeAddress, abi: SAFE_ABI, functionName: "getTransactionHash",
        args: [
          request.to, request.value, request.data, request.operation ?? 0,
          0n, 0n, 0n, ZERO_ADDRESS, ZERO_ADDRESS, safeNonce,
        ],
      });
      const signature = toSafeEthSignSignature(
        await input.walletClient.signMessage({ account: signer, message: { raw: safeTxHash as Hex } }) as Hex,
      );

      let txHash: Hex;
      try {
        // `fees` is a `FeeSnapshot` (`{maxFeePerGas?, maxPriorityFeePerGas?, gasPrice?}`);
        // `estimateFees` only ever actually populates the legacy OR EIP-1559 shape, never both,
        // but viem's parameters are a discriminated union over exactly that split, which the
        // spread's wider static type can't satisfy without this assertion.
        const prepared = await input.walletClient.prepareTransactionRequest({
          account: signer, chain: input.walletClient.chain, to: input.safeAddress,
          data: encodeFunctionData({
            abi: SAFE_ABI, functionName: "execTransaction",
            args: [
              request.to, request.value, request.data, request.operation ?? 0,
              0n, 0n, 0n, ZERO_ADDRESS, ZERO_ADDRESS, signature,
            ],
          }),
          value: request.value, nonce: pinnedNonce, ...fees,
        } as unknown as Parameters<typeof input.walletClient.prepareTransactionRequest>[0]);
        // Preparation can choose different gas and fees from an earlier estimate. Check and
        // persist exactly the fields passed to the signer, including legacy gasPrice.
        fees = prepared.gasPrice !== undefined ? { gasPrice: prepared.gasPrice } : {
          maxFeePerGas: prepared.maxFeePerGas, maxPriorityFeePerGas: prepared.maxPriorityFeePerGas,
        };
        assertWithinCost(request, prepared.gas, fees);
        const raw = await input.walletClient.signTransaction({
          ...prepared, chain: input.walletClient.chain ?? null,
        } as unknown as Parameters<typeof input.walletClient.signTransaction>[0]) as Hex;
        // Recorded before it is sent, so a process that dies in between leaves its hash behind.
        txHash = await recordAndSend(input, raw, {
          chainId: input.chainId, from, nonce: pinnedNonce, logicalTx: request.logicalTx,
          to: input.safeAddress, value: request.value, data: request.data, fees, submittedAtMs: now(),
          priorTxHashes,
        });
      } catch (writeError) {
        if (writeError instanceof CostCapError) throw writeError;
        lastError = writeError;
        // An ambiguous fallback can contain a definite refusal from only one provider.
        const message = writeError instanceof SenderBusyError ? "" : flattenError(writeError);
        if (message.includes("GS026")) await assertSignerIsOwner();
        if (message.includes("GS013") || message.includes("GS026")) {
          const inner = await decodeInner(request, null);
          if (inner !== undefined) {
            if (classifyBroadcastError(inner) === "already-settled") {
              return { txHash: "0x" as Hex, blockNumber: 0n, blockHash: "0x" as Hex, logs: [], alreadySettled: true };
            }
            throw inner;
          }
        }
        if (isNonceTooLow(message)) {
          // A transaction of this call may be the one that used the nonce, and re-signing a NEW
          // Safe execTransaction at the advanced Safe nonce is NOT idempotent. `reconcile` also
          // covers a row that is already resolved, when the node was behind the ledger; the rest
          // is settled at the top of the loop.
          const reconciled = await reconcile(pinnedNonce, request);
          if (reconciled !== undefined) return reconciled;
          pinnedNonce = undefined;
        } else if (isReplacementRefused(message)) {
          // Preparation can report the conflict before recordAndSend has written a row.
          const key = { chainId: input.chainId, from, nonce: pinnedNonce };
          const current = input.ledger.get(key);
          if (current === undefined || current.resolvedAtMs !== undefined) {
            input.ledger.record({ ...key, submittedAtMs: now(), fees: {}, sendFailure: "occupied" });
          }
          throw new SenderBusyError(`account nonce ${pinnedNonce} is occupied by an unknown transaction`, {
            cause: writeError,
          });
        } else if (isDefiniteRejection(message)) {
          // A fee floor refusal can be retried at this nonce. An ambiguous response cannot
          // authorize a higher bid, so it must go back through sender reconciliation instead.
          refusedFees = fees;
        } else {
          retryHash = input.ledger.get({ chainId: input.chainId, from, nonce: pinnedNonce })?.txHash;
          pinnedNonce = undefined;
        }
        if (classifyBroadcastError(writeError) !== "retryable" || attempt === maxAttempts - 1) throw writeError;
        await sleep(Math.min(maxDelayMs, baseDelayMs * 2 ** attempt));
        continue;
      }

      let receipt: TransactionReceipt;
      try {
        receipt = await input.publicClient.waitForTransactionReceipt({ hash: txHash });
      } catch (cause) {
        throw new SenderBusyError(`cannot confirm the receipt for ${txHash}`, { cause });
      }
      const sent = input.ledger.get({ chainId: input.chainId, from, nonce: pinnedNonce });
      if (!sent) throw new SenderBusyError(`missing submission at account nonce ${pinnedNonce}`);
      if (!hashesOf(sent).includes(receipt.transactionHash)) {
        if (!await resolveMinedNonce(recovery, sent, receipt)) {
          lastError = new Error(`account nonce ${pinnedNonce} was used by another call`);
          pinnedNonce = undefined;
          continue;
        }
      } else {
        if (receipt.status !== "success" && receipt.status !== "reverted") {
          throw new SenderBusyError(`unknown outcome at account nonce ${pinnedNonce}`);
        }
        input.ledger.markResolved(sent, now());
      }
      txHash = receipt.transactionHash;
      if (receipt.status === "success") return minedReceipt(receipt);

      await assertSignerIsOwner();
      const inner = await decodeInner(request, txHash);
      if (inner !== undefined) {
        if (classifyBroadcastError(inner) === "already-settled") {
          return {
            txHash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash,
            logs: receipt.logs, alreadySettled: true,
          };
        }
        throw inner;
      }
      // Re-simulation found no inner revert: a stale Safe nonce or signature race. Re-read and
      // re-sign inside the retry loop; it self-heals.
      lastError = new Error(`Safe execTransaction reverted with no inner revert (txHash=${txHash})`);
      if (attempt === maxAttempts - 1) throw lastError;
      pinnedNonce = undefined;
      await sleep(Math.min(maxDelayMs, baseDelayMs * 2 ** attempt));
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  return {
    classify: classifyBroadcastError,

    async execute(request) {
      return input.lock.withSender(input.chainId, from, () => executeInner(request));
    },

    async broadcastCreateTask(createTask): Promise<PostingOutcome> {
      const receipt = await this.execute({
        to: createTask.to, value: createTask.value, data: createTask.data, logicalTx: "posting.createTask",
      });
      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: JINN_ROUTER_V3_ABI, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true,
          });
          if (decoded.eventName === "TaskCreated") {
            const args = decoded.args as unknown as { taskId: bigint };
            return { taskId: args.taskId, txHash: receipt.txHash };
          }
        } catch {
          // Not a router event; the Safe receipt carries unrelated logs too.
        }
      }
      throw new Error(`no TaskCreated event in the posting receipt (txHash=${receipt.txHash})`);
    },
  };
}
