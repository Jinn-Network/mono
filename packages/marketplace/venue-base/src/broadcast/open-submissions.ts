// SPDX-License-Identifier: MIT

// What the broadcaster does about transactions this sender may still have pending, before it
// signs another one. A process can die at any point after it hands a transaction to the node, so a
// restart cannot assume that the ledger's unresolved rows failed. Signing the same call again at a
// fresh account nonce and a fresh Safe nonce is what executes it twice.
//
// The rules, in the order they are applied:
//   1. A transaction of this same call that has been mined is adopted, not repeated.
//   2. While any earlier transaction of the sender is open, nothing new is signed. Only the
//      ledger can be trusted to know about those: a public Base endpoint answers `pending` from the
//      block being built, so a transaction that is queued but not yet in a block is often missing.
//   3. Replay signed bytes at the same nonce. Raise fees only for a pending transaction the
//      node identifies as ours, and only up to the original operation's cap.
//   4. Every wait is bounded. When one runs out the call fails without having sent anything new,
//      and the caller's own retry starts over from the chain.
import {
  keccak256,
  parseTransaction,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { CostCapError, SenderBusyError, flattenError, isDefiniteRejection, isReplacementRefused } from "./classify.js";
import { bumpFees, type FeeSnapshot } from "./fees.js";
import type { SubmissionLedger, SubmissionRecord } from "./ledger.js";

/** How often a sender's open transactions are looked up again. */
const POLL_MS = 1_000;
/** How long to poll for a delayed receipt before checking for positive evidence of displacement. */
export const REPLICA_LAG_MS = 30_000;

export { SenderBusyError };

export interface OutgoingTransaction {
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  readonly gas: bigint;
}

export interface OpenSubmissionsInput {
  readonly chainId: number;
  readonly signer: Account;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly ledger: SubmissionLedger;
  /** True for a row that carries the exact call about to be sent. */
  readonly isSameCall: (row: SubmissionRecord) => Promise<boolean>;
  /** A replacement may carry a new signature over the same action. Throws for unreadable input. */
  readonly matchesInnerCall: (input: Hex) => boolean;
  /** A send in this execution just lost its response. Retry that hash without another stale window. */
  readonly retryHash?: Hex;
  /** Throws when `transaction` would cost more than its operation is allowed to. */
  readonly assertWithinCost: (transaction: OutgoingTransaction, fees: FeeSnapshot, logicalTx: string) => void;
  readonly staleAfterMs: number;
  /** Waiting left for the whole operation, across every time it settles the sender. */
  readonly budget: { remainingMs: number };
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export type OpenSubmissionsOutcome =
  | { readonly kind: "mined"; readonly receipt: TransactionReceipt }
  /** Nothing of this sender is open: `nonce` is the next account nonce. */
  | { readonly kind: "clear"; readonly nonce: number };

/** Every hash under which a row's call was handed to the node, newest first. */
export function hashesOf(row: SubmissionRecord): readonly Hex[] {
  return [...(row.txHash === undefined ? [] : [row.txHash]), ...(row.priorTxHashes ?? [])];
}

/** The node already holds this exact transaction, which is as good as having accepted it. */
function isAlreadyKnown(error: unknown): boolean {
  const lower = flattenError(error).toLowerCase();
  return lower.includes("already known") || lower.includes("already imported");
}

/** Older fallback transports expose only the last failure. The earlier attempts are unknown. */
function submissionFailures(error: unknown): readonly unknown[] {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof AggregateError && cause.errors.length > 0) return cause.errors;
  }
  return flattenError(error).toLowerCase().includes("all rpc providers in the fallback chain failed")
    ? [undefined, error] : [error];
}

/**
 * Sends a signed transaction with its ledger row written first. The hash of a signed transaction
 * is known before it is sent, so there is no moment at which the node holds one the ledger has
 * no hash for.
 */
export async function recordAndSend(
  input: Pick<OpenSubmissionsInput, "walletClient" | "ledger">,
  rawTransaction: Hex,
  row: Omit<SubmissionRecord, "txHash" | "rawTransaction">,
): Promise<Hex> {
  const txHash = keccak256(rawTransaction);
  const previous = input.ledger.get(row);
  const candidate = {
    ...row,
    txHash,
    rawTransaction,
    priorTxHashes: (row.priorTxHashes ?? []).filter((hash) => hash !== txHash),
  };
  input.ledger.record(candidate);
  try {
    await input.walletClient.sendRawTransaction({ serializedTransaction: rawTransaction });
  } catch (error) {
    const failures = submissionFailures(error);
    if (failures.some(isAlreadyKnown)) return txHash;
    const conflict = failures.find(isReplacementRefused);
    const occupied = conflict !== undefined;
    if (failures.every((failure) => isReplacementRefused(failure) || isDefiniteRejection(failure))) {
      // The refusal applies only to this send. Even an identical earlier send could have made
      // it to another node. Keep every earlier candidate, including its original signed bytes.
      if (previous !== undefined && previous.resolvedAtMs === undefined) {
        input.ledger.record(occupied ? { ...previous, sendFailure: "occupied" } : previous);
      } else {
        const { chainId, from, nonce, submittedAtMs } = row;
        input.ledger.record({
          chainId, from, nonce, submittedAtMs, fees: {},
          ...(occupied ? { sendFailure: "occupied" } : { sendFailure: "rejected", resolvedAtMs: submittedAtMs }),
        });
      }
      throw conflict ?? failures.at(-1);
    }
    if (failures.length > 1) {
      // Another provider may have accepted the bytes. A later refusal cannot undo that
      // send or authorize a fresh bid. Reconcile this candidate and every predecessor.
      if (occupied) input.ledger.record({ ...candidate, sendFailure: "occupied" });
      throw new SenderBusyError(`submission at nonce ${row.nonce} has an uncertain outcome`, { cause: error });
    }
    throw error;
  }
  return txHash;
}

/** The receipt of whichever of the row's transactions was mined. */
export async function lookUpReceipt(
  publicClient: PublicClient,
  row: SubmissionRecord,
): Promise<TransactionReceipt | undefined> {
  for (const hash of hashesOf(row)) {
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash });
      if (receipt?.transactionHash === hash && (receipt.status === "success" || receipt.status === "reverted")) {
        return receipt;
      }
    } catch {
      // Neither a failed read nor a missing receipt establishes who used this nonce.
    }
  }
  return undefined;
}

/** Signing proves neither delivery nor ownership of a slot in the node's pool. */
async function pendingAtNode(client: PublicClient, row: SubmissionRecord): Promise<boolean> {
  if (!row.txHash) return false;
  try {
    const tx = await client.getTransaction({ hash: row.txHash });
    return tx.hash === row.txHash && tx.from.toLowerCase() === row.from.toLowerCase()
      && tx.nonce === row.nonce && tx.blockNumber === null;
  } catch {
    return false;
  }
}

/** Find the first canonical block in which this nonce was used. */
async function blockAtNonce(client: PublicClient, row: SubmissionRecord): Promise<bigint> {
  let high = await client.getBlockNumber();
  let low = 0n;
  while (low < high) {
    const middle = (low + high) / 2n;
    const count = await client.getTransactionCount({ address: row.from, blockNumber: middle });
    if (count > row.nonce) high = middle;
    else low = middle + 1n;
  }
  return high;
}

/**
 * Viem can follow a replacement during a receipt wait. A restart can discover the same
 * replacement through account history. Both paths need the canonical transaction and a
 * matching receipt. Only a proven different action returns undefined.
 */
export async function resolveMinedNonce(
  input: Pick<OpenSubmissionsInput, "publicClient" | "matchesInnerCall" | "ledger" | "now">,
  row: SubmissionRecord,
  waited?: TransactionReceipt,
): Promise<TransactionReceipt | undefined> {
  const { publicClient: client, ledger } = input;
  let receipt: TransactionReceipt;
  let sameCall: boolean;
  try {
    const number = waited?.blockNumber ?? await blockAtNonce(client, row);
    const block = await client.getBlock({ blockNumber: number, includeTransactions: true });
    const mined = block.transactions.find((tx) =>
      tx.from.toLowerCase() === row.from.toLowerCase() && tx.nonce === row.nonce);
    if (block.number !== number || !block.hash || !mined?.hash) throw new Error("missing transaction at nonce");
    receipt = waited ?? await client.getTransactionReceipt({ hash: mined.hash });
    if (receipt.transactionHash !== mined.hash || receipt.blockHash !== block.hash || receipt.blockNumber !== number
      || (receipt.status !== "success" && receipt.status !== "reverted")) {
      throw new Error("receipt does not confirm the mined transaction");
    }

    if (!mined.to || !row.to) throw new Error("missing destination");
    sameCall = mined.to.toLowerCase() === row.to.toLowerCase();
    if (sameCall) {
      if (mined.value !== row.value) throw new Error("unexpected outer Safe value");
      const original = row.rawTransaction && parseTransaction(row.rawTransaction).data;
      sameCall = mined.input.toLowerCase() === original?.toLowerCase() || input.matchesInnerCall(mined.input);
    }
  } catch (cause) {
    throw new SenderBusyError(
      `account nonce ${row.nonce} is used, and no endpoint could say whether the call executed`, { cause },
    );
  }

  if (!sameCall) {
    ledger.markResolved(row, input.now());
    return undefined;
  }
  // Keep the signed bytes paired with their hash and remember the observed replacement too.
  if (!hashesOf(row).includes(receipt.transactionHash)) {
    ledger.record({
      ...row, priorTxHashes: [...(row.priorTxHashes ?? []), receipt.transactionHash], resolvedAtMs: input.now(),
    });
  } else {
    ledger.markResolved(row, input.now());
  }
  return receipt;
}

/** Resend the original bytes unless the node confirms our pending hash and the cap allows a bump. */
async function resend(input: OpenSubmissionsInput, row: SubmissionRecord): Promise<void> {
  const { rawTransaction, logicalTx } = row;
  if (!rawTransaction || logicalTx === undefined || keccak256(rawTransaction) !== row.txHash) {
    throw new Error(`the ledger cannot identify its transaction at nonce ${row.nonce}`);
  }
  const sent = parseTransaction(rawTransaction);
  if (!sent.to || sent.gas === undefined || sent.nonce !== row.nonce) {
    throw new Error(`the ledger's transaction at nonce ${row.nonce} cannot be read back`);
  }
  const transaction = { to: sent.to, value: sent.value ?? 0n, data: sent.data ?? "0x" as Hex, gas: sent.gas };
  const original = sent.gasPrice !== undefined ? { gasPrice: sent.gasPrice }
    : { maxFeePerGas: sent.maxFeePerGas, maxPriorityFeePerGas: sent.maxPriorityFeePerGas };
  const replay = async (): Promise<void> => {
    input.assertWithinCost(transaction, original, logicalTx);
    await recordAndSend(input, rawTransaction, { ...row, fees: original, submittedAtMs: input.now() });
  };
  if (!(await pendingAtNode(input.publicClient, row))) return replay();

  const estimate = await input.publicClient.estimateFeesPerGas();
  const fees = bumpFees(
    sent.gasPrice === undefined
      ? { maxFeePerGas: estimate.maxFeePerGas, maxPriorityFeePerGas: estimate.maxPriorityFeePerGas }
      : { gasPrice: estimate.maxFeePerGas },
    original,
    0,
  );
  try {
    input.assertWithinCost(transaction, fees, logicalTx);
  } catch (error) {
    if (error instanceof CostCapError) return replay();
    throw error;
  }
  // `fees` carries the legacy or the EIP-1559 fields, never both, which its type cannot say.
  const raw = await input.walletClient.signTransaction({
    ...transaction, ...fees, account: input.signer, chain: input.walletClient.chain ?? null, nonce: row.nonce,
  } as unknown as Parameters<typeof input.walletClient.signTransaction>[0]) as Hex;
  await recordAndSend(input, raw, {
    ...row, fees, priorTxHashes: hashesOf(row), submittedAtMs: input.now(),
  });
}

export async function settleOpenSubmissions(input: OpenSubmissionsInput): Promise<OpenSubmissionsOutcome> {
  const { chainId, ledger, publicClient, staleAfterMs } = input;
  const from = input.signer.address;
  /** Time spent in the present state; a state the chain has moved on from starts a new count. */
  let waitedMs = 0;
  let state = "";
  let resent = false;
  let resendFailure: unknown;

  const wait = async (next: string): Promise<void> => {
    // Counted apart from `waitedMs`, so endpoints that disagree cannot keep restarting the wait.
    if (input.budget.remainingMs <= 0) {
      throw new SenderBusyError(`the open transactions of ${from} did not settle in time; nothing new was sent`);
    }
    if (next !== state) { state = next; waitedMs = 0; }
    await input.sleep(POLL_MS);
    waitedMs += POLL_MS;
    input.budget.remainingMs -= POLL_MS;
  };
  const waitedOut = (next: string, limitMs: number): boolean => next === state && waitedMs >= limitMs;

  for (;;) {
    // Receipts first: a transaction mined between the two reads then shows up as a used nonce
    // without a receipt, which waits, and never as a clear sender.
    const sameCallUnseen: SubmissionRecord[] = [];
    for (const row of ledger.unresolvedBetween(chainId, from, 0, Number.MAX_SAFE_INTEGER)) {
      if (!(await input.isSameCall(row))) continue;
      const found = await lookUpReceipt(publicClient, row);
      if (found === undefined) { sameCallUnseen.push(row); continue; }
      ledger.markResolved({ chainId, from, nonce: row.nonce }, input.now());
      if (found.status === "success") return { kind: "mined", receipt: found };
      // It was mined and reverted, so the call has not happened and may be signed again.
    }

    const [latest, pending] = await Promise.all([
      publicClient.getTransactionCount({ address: from, blockTag: "latest" }),
      publicClient.getTransactionCount({ address: from, blockTag: "pending" }),
    ]);

    // This call's nonce has been used, but the node does not show our transaction there.
    const used = sameCallUnseen.find((row) => row.nonce < latest);
    if (used !== undefined) {
      const key = `used:${used.nonce}`;
      if (!waitedOut(key, REPLICA_LAG_MS)) { await wait(key); continue; }
      const receipt = await resolveMinedNonce(input, used);
      if (receipt?.status === "success") return { kind: "mined", receipt };
      // The mined call either differed or reverted.
      continue;
    }

    const open = ledger.unresolvedBetween(chainId, from, latest, Number.MAX_SAFE_INTEGER)[0];
    if (open?.nonce === latest && open.sendFailure === "occupied") {
      throw new SenderBusyError(`account nonce ${latest} is occupied by an unknown transaction; nothing was sent`);
    }
    if (open?.nonce === latest && open.rawTransaction !== undefined) {
      const key = `open:${latest}`;
      const stale = (!resent && input.retryHash !== undefined && input.retryHash === open.txHash)
        || input.now() - open.submittedAtMs >= staleAfterMs || waitedOut(key, staleAfterMs);
      if (!stale) { await wait(key); continue; }
      if (resent) {
        throw new SenderBusyError(
          `the transaction at account nonce ${latest} (${hashesOf(open).join(", ")}) is still unconfirmed; `
          + "nothing else was sent",
          resendFailure === undefined ? undefined : { cause: resendFailure },
        );
      }
      resent = true;
      state = "";
      try {
        await resend(input, open);
      } catch (error) {
        // Whatever the node made of it, one of the row's hashes may still be mined.
        resendFailure = error;
        // Preserve the timestamp and bytes of any predecessor restored after a definite refusal.
        if (error instanceof CostCapError) throw new SenderBusyError(error.message, { cause: error });
      }
      continue;
    }

    // Transactions the node counts and the ledger cannot resend: signed by an older version, or
    // by something else that uses this key. A new transaction could only queue behind them.
    if (pending > latest) {
      const key = `foreign:${latest}`;
      if (!waitedOut(key, staleAfterMs)) { await wait(key); continue; }
      throw new SenderBusyError(
        `${pending - latest} pending transaction(s) of ${from} from account nonce ${latest} are not in `
        + "this ledger; they were left alone and nothing was sent",
      );
    }
    if (open?.nonce === latest) {
      const key = `unreadable:${latest}`;
      if (!waitedOut(key, staleAfterMs)) { await wait(key); continue; }
      throw new SenderBusyError(`account nonce ${latest} has no signed transaction to replay; nothing was sent`);
    }

    // The ledger saw this nonce mined: the node is behind the one that said so.
    const known = ledger.get({ chainId, from, nonce: latest });
    if (known?.resolvedAtMs !== undefined && known.sendFailure !== "rejected") {
      const key = `behind:${latest}`;
      if (!waitedOut(key, REPLICA_LAG_MS)) { await wait(key); continue; }
    }
    return { kind: "clear", nonce: latest };
  }
}
