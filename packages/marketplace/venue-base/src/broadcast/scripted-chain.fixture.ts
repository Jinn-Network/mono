// SPDX-License-Identifier: MIT

// A deterministic, in-memory viem-client double for the Safe broadcaster's own unit suite. It
// keeps an account nonce, a Safe nonce and a pool of unmined transactions, because what the
// broadcaster does about an unmined transaction is most of what there is to test. It never touches
// the network and never holds a private key -- transactions carry a fixed signature, never a real
// ECDSA one (this file is exempt from nothing: the signer-injection-only guard scans it like any
// other production file and it carries no key material).
import {
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  parseAbiParameters,
  parseTransaction,
  serializeTransaction,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type TransactionSerializable,
  type WalletClient,
} from "viem";
import { JINN_ROUTER_V3_ABI, SAFE_ABI } from "@jinn-network/marketplace-binding";

const FROM = "0x1111111111111111111111111111111111111111" as Address;
const GAS = 21_000n;

interface ReceiptLike {
  readonly transactionHash: Hex;
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly logs: readonly Log[];
}

export interface ScriptedWrite {
  readonly hash: Hex;
  readonly address: Address;
  readonly functionName: string;
  readonly args: readonly unknown[];
  readonly value: bigint;
  readonly nonce: number;
  readonly gas: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
  readonly gasPrice?: bigint;
}

interface FailureConfig {
  readonly error: unknown;
  readonly persistent: boolean;
  /** The node took the transaction and only its answer was lost. */
  readonly accepted: boolean;
}

type Replacement = "fee" | "signature" | "inner data" | "inner target" | "operation" | "inner value"
  | "unknown input" | "outer value" | "Safe gas limit" | "Safe gas price";

export interface ScriptedChain {
  /** An outside wallet replaces the next transaction at the same sender nonce. */
  replaceNext(kind: Replacement): void;
  readonly from: Address;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  now(): number;
  setFeeEstimate(maxFeePerGas: bigint): void;
  delayReceipts(ms: number, errorsForMs?: number): void;
  sleep(ms: number): Promise<void>;
  minedTxHashes(): readonly Hex[];
  submittedNonces(): readonly number[];
  submittedFees(): readonly { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gasPrice?: bigint }[];
  lastSignature(): Hex | undefined;
  lastWrite(): ScriptedWrite | undefined;
  writes(): readonly ScriptedWrite[];
  writeCount(): number;
  failNextWriteWith(error: unknown): void;
  failEveryWriteWith(error: unknown): void;
  /** The node accepts the next transaction, and the caller sees only `error`. */
  loseNextAnswerWith(error: unknown): void;
  /** Transactions sent outside this broadcaster used every nonce below `nonce`. */
  mineForeignUpTo(nonce: number): void;
  /** Transactions sent outside this broadcaster are pending up to `nonce`. */
  setPendingNonce(nonce: number): void;
  seedMinedTx(hash: Hex): void;
  setInnerRevert(selector: Hex): void;
  revertNextReceipt(): void;
  emitTaskCreated(taskId: bigint): void;
  /** Stop mining on arrival; what is sent waits in the pool. */
  holdMining(): void;
  /** Mine the pool, now or once the clock has moved on by `afterMs`; later sends mine on arrival. */
  resumeMining(afterMs?: number): void;
  /** Answer `pending` from the latest block, as an endpoint without a view of the pool does. */
  hidePool(): void;
  /**
   * The next call to `method` is never answered, as for a process killed while waiting for it.
   * With `lost`, the request did not reach the node either.
   */
  killAt(method: "send" | "receipt", lost?: "lost"): void;
  /** Make every receipt lookup fail with an endpoint error. */
  refuseReceipts(): void;
}

function buildTaskCreatedLog(taskId: bigint): Log {
  const manifestDigest = `0x${"0".repeat(64)}` as Hex;
  const topics = encodeEventTopics({
    abi: JINN_ROUTER_V3_ABI,
    eventName: "TaskCreated",
    args: { creator: FROM, taskId, manifestDigest },
  });
  const data = encodeAbiParameters(
    parseAbiParameters("bytes32 taskCidDigest, uint32 maxClaims, uint256 solutionBudget, uint256 verdictBudget"),
    [`0x${"1".repeat(64)}` as Hex, 1, 0n, 0n],
  );
  return {
    address: FROM,
    topics,
    data,
    blockHash: `0x${"2".repeat(64)}` as Hex,
    blockNumber: 1n,
    logIndex: 0,
    transactionHash: `0x${"3".repeat(64)}` as Hex,
    transactionIndex: 0,
    removed: false,
  } as Log;
}

/** Builds a scripted, in-memory chain double: no network, no real signatures, fully deterministic. */
export function buildScriptedChain(options: {
  readonly signerIsOwner?: boolean;
  readonly preparedGas?: bigint;
  readonly preparedMaxFee?: bigint;
} = {}): ScriptedChain {
  const signerIsOwner = options.signerIsOwner ?? true;

  let clockMs = 1_000;
  let accountNonce = 0;
  let feeEstimate = 1_000_000_000n;
  let unavailableUntil = 0;
  let missingUntil = 0;
  let replacement: Replacement | undefined;
  const replaced = new Map<Hex, Hex>();
  const minedByNonce = new Map<number, { hash: Hex; to: Address; input: Hex; value: bigint }>();
  let foreignPendingNonce = 0;
  let safeNonce = 0n;
  let mining = true;
  let mineAtMs: number | undefined;
  let poolHidden = false;
  let receiptsRefused = false;
  let killed: { readonly method: "send" | "receipt"; readonly lost: boolean } | undefined;

  const pool = new Map<number, ScriptedWrite & { readonly signedSafeNonce: bigint; readonly input: Hex }>();
  const writes: ScriptedWrite[] = [];
  const minedHashes: Hex[] = [];
  const receiptsByHash = new Map<Hex, ReceiptLike>();

  let nextFailure: FailureConfig | undefined;
  let innerRevertSelector: Hex | undefined;
  let revertNextReceiptFlag = false;
  let pendingTaskCreatedId: bigint | undefined;

  function mine(): void {
    for (let tx = pool.get(accountNonce); tx !== undefined; tx = pool.get(accountNonce)) {
      pool.delete(accountNonce);
      accountNonce += 1;
      // As on chain: a signature over a Safe nonce that is already used reverts.
      const success = !revertNextReceiptFlag && tx.signedSafeNonce === safeNonce;
      revertNextReceiptFlag = false;
      if (success) safeNonce += 1n;
      const logs = success && pendingTaskCreatedId !== undefined ? [buildTaskCreatedLog(pendingTaskCreatedId)] : [];
      if (success) pendingTaskCreatedId = undefined;
      let { hash, input, value } = tx;
      if (replacement !== undefined) {
        const decoded = decodeFunctionData({ abi: SAFE_ABI, data: input });
        if (decoded.functionName !== "execTransaction") throw new Error("expected a Safe execution");
        const args = [...decoded.args] as [...typeof decoded.args];
        if (replacement === "signature") args[9] = `${args[9].slice(0, -2)}01` as Hex;
        if (replacement === "inner target") args[0] = FROM;
        if (replacement === "inner value") args[1] += 1n;
        if (replacement === "inner data") args[2] = "0x1234";
        if (replacement === "operation") args[3] = 1;
        if (replacement === "Safe gas limit") args[4] = 100_000n;
        if (replacement === "Safe gas price") args[6] = 1n;
        if (replacement === "outer value") value += 1n;
        input = replacement === "unknown input" ? "0xabcd"
          : encodeFunctionData({ abi: SAFE_ABI, functionName: "execTransaction", args });
        hash = keccak256(serializeTransaction({
          type: "eip1559", chainId: 84532, to: tx.address, nonce: tx.nonce, value, data: input, gas: tx.gas,
          maxFeePerGas: tx.maxFeePerGas! * 2n, maxPriorityFeePerGas: tx.maxPriorityFeePerGas! * 2n,
        }, { r: `0x${"1".repeat(64)}`, s: `0x${"2".repeat(64)}`, yParity: 0 }));
        replaced.set(tx.hash, hash);
        replacement = undefined;
      }
      minedByNonce.set(tx.nonce, { hash, to: tx.address, input, value });
      minedHashes.push(hash);
      receiptsByHash.set(hash, {
        transactionHash: hash, status: success ? "success" : "reverted",
        blockNumber: 1n, blockHash: `0x${"9".repeat(64)}` as Hex, logs,
      });
    }
  }

  /** Resolves unless this call is the one the process dies in; then it never settles. */
  async function answer(method: "send" | "receipt"): Promise<void> {
    if (killed?.method !== method) return;
    killed = undefined;
    await new Promise<never>(() => {});
  }

  async function sleep(ms: number): Promise<void> {
    clockMs += ms;
    if (mineAtMs !== undefined && clockMs >= mineAtMs) {
      mineAtMs = undefined;
      mining = true;
      mine();
    }
  }

  const publicClient = {
    async readContract({ functionName }: { readonly functionName: string }) {
      if (functionName === "nonce") return safeNonce;
      if (functionName === "getTransactionHash") {
        return `0x${safeNonce.toString(16).padStart(64, "0")}` as Hex;
      }
      if (functionName === "isOwner") return signerIsOwner;
      throw new Error(`scripted chain: unexpected readContract "${functionName}"`);
    },
    async estimateFeesPerGas() {
      return { maxFeePerGas: feeEstimate, maxPriorityFeePerGas: 100_000_000n };
    },
    async estimateContractGas() {
      return GAS;
    },
    async getTransaction({ hash }: { readonly hash: Hex }) {
      const tx = [...pool.values()].find((entry) => entry.hash === hash);
      if (tx === undefined || poolHidden) throw new Error("transaction unavailable");
      return { from: FROM, hash, nonce: tx.nonce, blockNumber: null };
    },
    async getBlockNumber() { return 1n; },
    async getBlock({ blockNumber }: { readonly blockNumber: bigint }) {
      const transactions = [...minedByNonce].map(([nonce, tx]) => ({ from: FROM, nonce, ...tx }));
      return { number: blockNumber, hash: `0x${"9".repeat(64)}`, transactions: blockNumber === 1n ? transactions : [] };
    },
    async getTransactionCount({ blockTag, blockNumber }: { blockTag?: "pending" | "latest"; blockNumber?: bigint }) {
      if (blockNumber === 0n) return 0;
      if (blockTag !== "pending") return accountNonce;
      let next = Math.max(accountNonce, foreignPendingNonce);
      while (!poolHidden && pool.has(next)) next += 1;
      return next;
    },
    async waitForTransactionReceipt({ hash }: { readonly hash: Hex }) {
      await answer("receipt");
      for (let waited = 0; waited <= 180; waited += 1) {
        const receipt = receiptsByHash.get(replaced.get(hash) ?? hash);
        if (receipt !== undefined) return receipt;
        await sleep(1_000);
      }
      throw new Error(`Timed out while waiting for transaction with hash "${hash}" to be confirmed.`);
    },
    async getTransactionReceipt({ hash }: { readonly hash: Hex }) {
      if (receiptsRefused || clockMs < unavailableUntil) throw new Error("Archive requests require a personal token");
      const receipt = receiptsByHash.get(hash);
      if (receipt === undefined || clockMs < missingUntil) throw new TransactionReceiptNotFoundError({ hash });
      return receipt;
    },
    async call() {
      if (innerRevertSelector !== undefined) {
        const error = new Error("scripted chain: simulated inner revert") as Error & { data?: Hex };
        error.data = innerRevertSelector;
        throw error;
      }
      return { data: "0x" as Hex };
    },
  } as unknown as PublicClient;

  const walletClient = {
    account: { address: FROM },
    chain: undefined,
    /** The signature names the Safe nonce it was made for, which is what `mine` checks. */
    async signMessage({ message }: { readonly message: { readonly raw: Hex } }) {
      return `${message.raw}${"ab".repeat(33)}` as Hex;
    },
    async prepareTransactionRequest(request: Record<string, unknown>) {
      return {
        ...request, gas: options.preparedGas ?? GAS,
        ...(options.preparedMaxFee === undefined ? {} : { maxFeePerGas: options.preparedMaxFee }),
      };
    },
    async signTransaction({ to, data, value, gas, nonce, maxFeePerGas, maxPriorityFeePerGas, gasPrice }:
    TransactionSerializable) {
      return serializeTransaction(
        { to, data, value, gas, nonce, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId: 84532 } as
          TransactionSerializable,
        { r: `0x${"1".repeat(64)}`, s: `0x${"2".repeat(64)}`, yParity: 0 },
      );
    },
    async sendRawTransaction({ serializedTransaction }: { readonly serializedTransaction: Hex }) {
      if (killed?.lost === true) await answer("send");
      const tx = parseTransaction(serializedTransaction);
      const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: tx.data! });
      const signature = args![9] as Hex;
      const write = {
        hash: keccak256(serializedTransaction),
        address: tx.to!,
        input: tx.data!,
        functionName,
        args: args!,
        value: tx.value ?? 0n,
        nonce: tx.nonce ?? 0,
        gas: tx.gas!,
        ...(tx.maxFeePerGas === undefined ? {} : { maxFeePerGas: tx.maxFeePerGas }),
        ...(tx.maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas: tx.maxPriorityFeePerGas }),
        ...(tx.gasPrice === undefined ? {} : { gasPrice: tx.gasPrice }),
        signedSafeNonce: BigInt(signature.slice(0, 66)),
      };
      writes.push(write);

      const failure = nextFailure;
      if (failure !== undefined && !failure.persistent) nextFailure = undefined;
      if (failure !== undefined && !failure.accepted) throw failure.error;
      if (write.nonce < accountNonce) throw new Error("nonce too low");
      const occupant = pool.get(write.nonce);
      if (occupant?.hash === write.hash) throw new Error("already known");
      const fee = write.maxFeePerGas ?? write.gasPrice ?? 0n;
      const occupantFee = occupant?.maxFeePerGas ?? occupant?.gasPrice ?? 0n;
      if (occupant !== undefined && fee * 10n < occupantFee * 11n) {
        throw new Error("replacement transaction underpriced");
      }
      pool.set(write.nonce, write);
      if (mining) mine();
      if (failure !== undefined) throw failure.error;
      await answer("send");
      return write.hash;
    },
  } as unknown as WalletClient;

  return {
    from: FROM,
    replaceNext(kind) { replacement = kind; },
    publicClient,
    walletClient,
    now: () => clockMs,
    setFeeEstimate(value) { feeEstimate = value; },
    delayReceipts(ms, errorsForMs = 0) {
      unavailableUntil = clockMs + errorsForMs;
      missingUntil = clockMs + ms;
    },
    sleep,
    minedTxHashes: () => [...minedHashes],
    submittedNonces: () => writes.map((write) => write.nonce),
    submittedFees: () => writes.map((write) => ({
      ...(write.maxFeePerGas === undefined ? {} : { maxFeePerGas: write.maxFeePerGas }),
      ...(write.maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas: write.maxPriorityFeePerGas }),
      ...(write.gasPrice === undefined ? {} : { gasPrice: write.gasPrice }),
    })),
    lastSignature: () => writes.at(-1)?.args[9] as Hex | undefined,
    lastWrite: () => writes.at(-1),
    writes: () => [...writes],
    writeCount: () => writes.length,
    failNextWriteWith(error) {
      nextFailure = { error, persistent: false, accepted: false };
    },
    failEveryWriteWith(error) {
      nextFailure = { error, persistent: true, accepted: false };
    },
    loseNextAnswerWith(error) {
      nextFailure = { error, persistent: false, accepted: true };
    },
    mineForeignUpTo(nonce) {
      for (let n = accountNonce; n < nonce; n++) {
        const hash = `0x${(n + 1).toString(16).padStart(64, "0")}` as Hex;
        minedByNonce.set(n, { hash, to: FROM, input: "0x", value: 0n });
        receiptsByHash.set(hash, {
          transactionHash: hash, status: "success", blockNumber: 1n, blockHash: `0x${"9".repeat(64)}`, logs: [],
        });
        pool.delete(n);
      }
      accountNonce = Math.max(accountNonce, nonce);
    },
    setPendingNonce(nonce) {
      foreignPendingNonce = nonce;
    },
    seedMinedTx(hash) {
      receiptsByHash.set(hash, {
        transactionHash: hash, status: "success", blockNumber: 1n, blockHash: `0x${"8".repeat(64)}` as Hex, logs: [],
      });
    },
    setInnerRevert(selector) {
      innerRevertSelector = selector;
    },
    revertNextReceipt() {
      revertNextReceiptFlag = true;
    },
    emitTaskCreated(taskId) {
      pendingTaskCreatedId = taskId;
    },
    holdMining() {
      mining = false;
    },
    resumeMining(afterMs = 0) {
      mineAtMs = clockMs + afterMs;
      if (afterMs === 0) void sleep(0);
    },
    hidePool() {
      poolHidden = true;
    },
    killAt(method, lost) {
      killed = { method, lost: lost !== undefined };
    },
    refuseReceipts() {
      receiptsRefused = true;
    },
  };
}
