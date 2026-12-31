// SPDX-License-Identifier: MIT

// Adapts `createBaseVenue`'s real output (and the per-port factories underneath it) to the three
// kit subject interfaces (design §6.6, plan Task 17 Step 5). Every subject built here drives the
// REAL `@jinn-network/marketplace-venue-base` implementation -- never a stand-in -- so a kit
// failure means the fresh rewrite diverges from the legacy oracle, not that the fixture is wrong.
// The broadcast() and logSource() subjects wire the real Safe broadcaster / chain log source
// against a scripted, in-memory viem-client double (no network); fork() drives `createBaseVenue`
// itself against snapshot-backed Anvil (`venue-fork.ts`). The well-known Anvil dev key here is the
// one private-key literal this plan allows anywhere in this component (it never appears in
// `venue-base`).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TransactionReceiptNotFoundError, createPublicClient, createWalletClient, encodeFunctionData, http, keccak256,
  parseTransaction, serializeTransaction, zeroAddress,
  type Address, type Hex, type Log, type PublicClient, type TransactionSerializable, type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_TODAY, SAFE_ABI, keccakEvidenceHash } from "@jinn-network/marketplace-binding";
import {
  classifyBroadcastError,
  createBroadcastLock,
  createChainLogSource,
  createSafeBroadcaster,
  createSubmissionLedger,
  isNonceTooLow,
  isReplacementUnderpriced,
  openVenueState,
  type BaseVenue,
  type BaseVenueConfig,
} from "@jinn-network/marketplace-venue-base";
import type { BroadcastConformanceSubject, BroadcastScenarioChain } from "./venue-broadcast-conformance.js";
import type { LogSourceConformanceSubject, LogSourceScenarioChain } from "./venue-log-source-conformance.js";
import type { ForkVenueDeployment, ForkVenueSubject } from "./venue-fork.js";

// The well-known Anvil dev key (Anvil's default account 0). Test-only funds on an ephemeral fork.
const DEV_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;

const FROM = "0x1111111111111111111111111111111111111111" as Address;
const SAFE = "0x2222222222222222222222222222222222222222" as Address;
const FIXED_SIGNATURE = `0x${"ab".repeat(65)}` as Hex;

/**
 * A fresh on-disk state file. `openVenueState` requires WAL journaling (`state/database.ts`),
 * which SQLite refuses on a `:memory:` handle -- every subject needs a real (throwaway) file.
 */
function freshStateDbPath(): string {
  return join(mkdtempSync(join(tmpdir(), "venue-subjects-")), "venue.db");
}

// ---------------------------------------------------------------------------------------------
// broadcast(): the real Safe broadcaster against a scripted chain double.
// ---------------------------------------------------------------------------------------------

interface RecordedAttempt {
  readonly nonce: number;
  readonly txHash: Hex;
  logicalTx?: string;
  to?: Address;
  data?: Hex;
  value?: bigint;
  readonly submittedAtMs: number;
  resolvedAtMs?: number;
  readonly fees: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gasPrice?: bigint };
}

function buildBroadcastSubject(): { subject: BroadcastConformanceSubject; chain: BroadcastScenarioChain } {
  let clockMs = 1_000;
  let pendingCounter = 0;
  let latestCounter = 0;
  let pendingOverride: number | undefined;
  let safeNonceCounter = 0n;
  let hashCounter = 0;
  let currentLogicalTx: string | undefined;

  let orphan: RecordedAttempt | undefined;
  const attempts: RecordedAttempt[] = [];
  const attemptsByNonce = new Map<number, Hex[]>();
  const minedHashes: Hex[] = [];
  const receiptsByHash = new Map<Hex, { transactionHash: Hex; status: "success"; blockNumber: bigint; blockHash: Hex; logs: readonly Log[] }>();
  const failQueue: unknown[] = [];

  /** The double's only signature. `s` counts, so that no two transactions share a hash. */
  function sign(transaction: Record<string, unknown>): Hex {
    const { to, data, value, gas, nonce, maxFeePerGas, maxPriorityFeePerGas, gasPrice } = transaction;
    hashCounter += 1;
    return serializeTransaction(
      { to, data, value, gas, nonce, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId: 84532 } as
        TransactionSerializable,
      { r: `0x${"1".repeat(64)}`, s: `0x${hashCounter.toString(16).padStart(64, "0")}`, yParity: 0 },
    );
  }

  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const turn = queue.then(fn, fn);
    queue = turn.then(() => undefined, () => undefined);
    return turn;
  }

  function isGenericTransient(error: unknown): boolean {
    return classifyBroadcastError(error) === "retryable"
      && !isNonceTooLow(error) && !isReplacementUnderpriced(error);
  }

  const state = openVenueState(freshStateDbPath());
  const ledger = createSubmissionLedger(state);
  const lock = createBroadcastLock(state, { now: () => clockMs, sleep: async () => {} });

  const publicClient = {
    async readContract({ functionName }: { readonly functionName: string }) {
      if (functionName === "nonce") return safeNonceCounter;
      if (functionName === "getTransactionHash") {
        return `0x${(safeNonceCounter + 1n).toString(16).padStart(64, "0")}` as Hex;
      }
      if (functionName === "isOwner") return true;
      throw new Error(`venue-subjects broadcast chain: unexpected readContract "${functionName}"`);
    },
    async estimateFeesPerGas() {
      return { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n };
    },
    async getTransaction({ hash }: { readonly hash: Hex }) {
      if (orphan?.txHash !== hash) throw new Error("not pending");
      return { from: FROM, hash, nonce: orphan.nonce, blockNumber: null };
    },
    async getBlockNumber() { return 1n; },
    async getBlock() {
      const hash = `0x${"f".repeat(64)}` as Hex;
      const blockHash = `0x${"9".repeat(64)}` as Hex;
      receiptsByHash.set(hash, { transactionHash: hash, status: "success", blockNumber: 1n, blockHash, logs: [] });
      return { number: 1n, hash: blockHash, transactions: [
        { from: FROM, nonce: latestCounter - 1, hash, to: FROM, input: "0x", value: 0n },
      ] };
    },
    async getTransactionCount({ blockTag, blockNumber }: { blockTag?: "pending" | "latest"; blockNumber?: bigint }) {
      if (blockNumber === 0n) return 0;
      if (pendingOverride !== undefined) return pendingOverride;
      return blockTag === "pending" ? pendingCounter : latestCounter;
    },
    async waitForTransactionReceipt({ hash }: { readonly hash: Hex }) {
      const entry = receiptsByHash.get(hash);
      if (entry === undefined) throw new Error(`venue-subjects broadcast chain: no receipt for ${hash}`);
      return entry;
    },
    async getTransactionReceipt({ hash }: { readonly hash: Hex }) {
      const entry = receiptsByHash.get(hash);
      if (entry === undefined) throw new TransactionReceiptNotFoundError({ hash });
      return entry;
    },
    async call() {
      return { data: "0x" as Hex };
    },
  } as unknown as PublicClient;

  function mine(hash: Hex, nonce: number): void {
    minedHashes.push(hash);
    receiptsByHash.set(hash, { transactionHash: hash, status: "success", blockNumber: 1n, blockHash: `0x${"9".repeat(64)}` as Hex, logs: [] });
    safeNonceCounter += 1n;
    latestCounter = Math.max(latestCounter, nonce + 1);
    pendingCounter = Math.max(pendingCounter, nonce + 1);
  }

  const walletClient = {
    account: { address: FROM },
    chain: undefined,
    async signMessage() {
      return FIXED_SIGNATURE;
    },
    async prepareTransactionRequest(request: Record<string, unknown>) {
      return { ...request, gas: 21_000n };
    },
    async signTransaction(request: Record<string, unknown>) {
      return sign(request);
    },
    async sendRawTransaction({ serializedTransaction }: { readonly serializedTransaction: Hex }) {
      const request = parseTransaction(serializedTransaction);
      const nonce = request.nonce ?? 0;
      const fees = {
        ...(request.maxFeePerGas === undefined ? {} : { maxFeePerGas: request.maxFeePerGas }),
        ...(request.maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas: request.maxPriorityFeePerGas }),
        ...(request.gasPrice === undefined ? {} : { gasPrice: request.gasPrice }),
      };
      const attemptHash = keccak256(serializedTransaction);
      const list = attemptsByNonce.get(nonce) ?? [];
      list.push(attemptHash);
      attemptsByNonce.set(nonce, list);
      const attempt: RecordedAttempt = {
        nonce, txHash: attemptHash, submittedAtMs: clockMs, fees,
        // The one submission `execute` did not ask for keeps its own identity when it is resent.
        ...(nonce === orphan?.nonce
          ? { logicalTx: orphan.logicalTx, to: request.to!, data: request.data!, value: request.value ?? 0n }
          : { logicalTx: currentLogicalTx }),
      };
      attempts.push(attempt);

      if (failQueue.length > 0) {
        const error = failQueue.shift();
        if (isNonceTooLow(error)) {
          // An external actor's transaction has already landed at (at least) this nonce.
          pendingCounter = Math.max(pendingCounter, nonce + 1);
          latestCounter = Math.max(latestCounter, nonce + 1);
        }
        throw error;
      }

      mine(attemptHash, nonce);
      attempt.resolvedAtMs = clockMs;
      return attemptHash;
    },
  } as unknown as WalletClient;

  const broadcaster = createSafeBroadcaster({
    chainId: 84532,
    safeAddress: SAFE,
    publicClient,
    walletClient,
    ledger,
    lock,
    options: { now: () => clockMs, sleep: async () => {} },
  });

  function resolvedMatch(logicalTx: string, data: Hex, value: bigint): RecordedAttempt | undefined {
    return attempts.find(
      (entry) => entry.resolvedAtMs !== undefined && entry.logicalTx === logicalTx
        && entry.data === data && entry.value === value,
    );
  }

  const subject: BroadcastConformanceSubject = {
    async submissions() {
      return attempts.map((entry) => ({
        chainId: 84532,
        from: FROM,
        nonce: entry.nonce,
        txHash: entry.txHash,
        ...(entry.logicalTx === undefined ? {} : { logicalTx: entry.logicalTx }),
        ...(entry.to === undefined ? {} : { to: entry.to }),
        ...(entry.data === undefined ? {} : { data: entry.data }),
        ...(entry.value === undefined ? {} : { value: entry.value }),
        submittedAtMs: entry.submittedAtMs,
        ...(entry.resolvedAtMs === undefined ? {} : { resolvedAtMs: entry.resolvedAtMs }),
        fees: entry.fees,
      }));
    },
    async execute(request) {
      // Serialized at the subject level: `currentLogicalTx`/`pendingOverride` are read inside
      // the broadcaster's own (also-serialized) retry loop, but set here, one JS tick earlier --
      // without this queue, two `execute()` calls awaited via `Promise.all` could interleave
      // their synchronous prefixes and clobber each other's closure state before either reaches
      // the broadcaster's internal lock.
      const turn = serialize(async () => {
        // Simulate a stale `pending` read for a byte-identical replay of an already-mined
        // operation: this is the exact real-world condition `reconcile()` exists to recover from.
        const priorMatch = resolvedMatch(request.logicalTx, request.data, request.value);
        pendingOverride = priorMatch?.nonce;
        currentLogicalTx = request.logicalTx;
        try {
          return await broadcaster.execute(request);
        } finally {
          pendingOverride = undefined;
        }
      });
      const receipt = await turn;
      const row = attempts.find((entry) => entry.txHash === receipt.txHash);
      if (row !== undefined) { row.to = request.to; row.data = request.data; row.value = request.value; }
      return { txHash: receipt.txHash };
    },
    classify: classifyBroadcastError,
  };

  const chain: BroadcastScenarioChain = {
    failNextSubmissionWith(error) {
      if (isGenericTransient(error)) {
        // A network-transient failure represents a submission that WAS broadcast (occupying a
        // mempool slot) even though its acknowledgment was lost -- an orphan that is already
        // stale by the time this test's `advanceClock` runs.
        const nonce = pendingCounter;
        pendingCounter += 1;
        const fees = { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n };
        const data = encodeFunctionData({
          abi: SAFE_ABI, functionName: "execTransaction",
          args: [SAFE, 0n, "0x01", 0, 0n, 0n, 0n, zeroAddress, zeroAddress, FIXED_SIGNATURE],
        });
        const rawTransaction = sign({ to: SAFE, data, value: 0n, gas: 21_000n, nonce, ...fees });
        const txHash = keccak256(rawTransaction);
        orphan = { nonce, txHash, logicalTx: "orphaned-network-failure", to: SAFE, data, value: 0n, submittedAtMs: clockMs, fees };
        attempts.push(orphan);
        ledger.record({
          chainId: 84532, from: FROM, nonce, txHash, rawTransaction, logicalTx: "orphaned-network-failure",
          to: SAFE, value: 0n, data: "0x01", fees, submittedAtMs: clockMs,
        });
        return;
      }
      failQueue.push(error);
    },
    pendingNonce: () => pendingCounter,
    latestNonce: () => latestCounter,
    advanceClock(ms) { clockMs += ms; },
    minedTxHashes: () => [...minedHashes],
    replacedAtNonce: (nonce) => [...(attemptsByNonce.get(nonce) ?? [])],
  };

  return { subject, chain };
}

// ---------------------------------------------------------------------------------------------
// logSource(): the real chunked log source against a scripted, block-mining chain double.
// ---------------------------------------------------------------------------------------------

const LOG_SOURCE_CHUNK_BLOCKS = 10n;

interface LogSourceFixture {
  readonly blocks: Hex[];
  finalizedOverride: bigint | undefined;
  hashSeed: number;
  readonly stateDbPath: string;
}

// The kit's own "resumable" obligation calls `build()` TWICE within one test -- once, closes the
// subject, then again, expecting the SECOND subject to pick up the persisted cursor over the SAME
// chain. `venue-conformance.test.ts` clears this between tests (`afterEach`) so every OTHER test
// still gets a fresh chain and a fresh state file.
let currentLogSourceFixture: LogSourceFixture | undefined;

export function resetLogSourceFixture(): void {
  currentLogSourceFixture = undefined;
}

function buildLogSourceSubject(): {
  subject: LogSourceConformanceSubject;
  chain: LogSourceScenarioChain;
  chunkBlocks: bigint;
} {
  const fixture: LogSourceFixture = currentLogSourceFixture ?? {
    blocks: [], finalizedOverride: undefined, hashSeed: 0, stateDbPath: freshStateDbPath(),
  };
  if (currentLogSourceFixture === undefined) currentLogSourceFixture = fixture;
  const { blocks } = fixture;
  const ranges: { fromBlock: bigint; toBlock: bigint }[] = [];

  function freshHash(): Hex {
    fixture.hashSeed += 1;
    return `0x${fixture.hashSeed.toString(16).padStart(64, "0")}` as Hex;
  }
  function mine(count: number): void {
    for (let index = 0; index < count; index += 1) blocks.push(freshHash());
  }
  if (blocks.length === 0) mine(1); // genesis (block 0), only for a brand-new fixture

  const publicClient = {
    async getBlock(args: { readonly blockTag?: "latest" | "finalized"; readonly blockNumber?: bigint } = {}) {
      if (args.blockNumber !== undefined) {
        const hash = blocks[Number(args.blockNumber)];
        if (hash === undefined) throw new Error(`venue-subjects log-source chain: no block ${args.blockNumber}`);
        return { number: args.blockNumber, hash };
      }
      if (args.blockTag === "finalized") {
        const number = fixture.finalizedOverride ?? BigInt(blocks.length - 1);
        return { number, hash: blocks[Number(number)]! };
      }
      const number = BigInt(blocks.length - 1);
      return { number, hash: blocks[Number(number)]! };
    },
    async getLogs(args: { readonly address: readonly Address[]; readonly fromBlock: bigint; readonly toBlock: bigint }) {
      ranges.push({ fromBlock: args.fromBlock, toBlock: args.toBlock });
      return [];
    },
  } as unknown as PublicClient;

  const state = openVenueState(fixture.stateDbPath);
  const logSource = createChainLogSource({
    chain: BASE_SEPOLIA_TODAY,
    publicClient,
    state,
    addresses: [BASE_SEPOLIA_TODAY.jinnRouter],
    options: { chunkBlocks: LOG_SOURCE_CHUNK_BLOCKS, startBlock: 0n },
  });

  const subject: LogSourceConformanceSubject = {
    async poll() {
      const batch = await logSource.poll();
      return {
        logs: batch.logs.map((log) => ({ blockNumber: log.blockNumber, blockHash: log.blockHash })),
        cursor: batch.cursor,
        finalizedCheckpoint: batch.finalizedCheckpoint,
        ...(batch.reorg === undefined ? {} : { reorg: batch.reorg }),
      };
    },
    close() { logSource.close(); state.close(); },
  };

  const chain: LogSourceScenarioChain = {
    requestedRanges: () => [...ranges],
    mine,
    setFinalized(blockNumber) { fixture.finalizedOverride = blockNumber; },
    reorgFrom(blockNumber) {
      for (let index = Number(blockNumber); index < blocks.length; index += 1) blocks[index] = freshHash();
    },
  };

  return { subject, chain, chunkBlocks: LOG_SOURCE_CHUNK_BLOCKS };
}

// ---------------------------------------------------------------------------------------------
// fork(): the real createBaseVenue against snapshot-backed Anvil (venue-fork.ts's deployment).
// ---------------------------------------------------------------------------------------------

async function buildForkSubject(
  deployment: ForkVenueDeployment,
  createVenue: (config: BaseVenueConfig) => BaseVenue,
): Promise<ForkVenueSubject> {
  const account = privateKeyToAccount(DEV_KEY);
  const publicClient = createPublicClient({ transport: http(deployment.rpcUrl) });
  const walletClient = createWalletClient({ account, transport: http(deployment.rpcUrl) });

  const venue = createVenue({
    chain: deployment.chain,
    publicClient,
    walletClient,
    safeAddress: deployment.safe,
    stateDbPath: deployment.stateDbPath,
    priorityMech: deployment.mech,
    pin: async () => {},
    verifySettlementGrade: async () => {
      throw new Error("verifySettlementGrade is not exercised by the fork conformance subject");
    },
    isAuthorizedMechOrigin: (address) => address.toLowerCase() === deployment.mech.toLowerCase(),
    observations: async () => [],
  });

  return {
    async claim(taskId) {
      return venue.claim.claimTask({ taskId, priorityMech: deployment.mech });
    },
    async settle({ requestId, deliveryBytes }) {
      const solutionDigest = keccakEvidenceHash(deliveryBytes);
      const result = await venue.settlement.claimSolutionDelivery({ requestId, solutionDigest });
      return { settled: result.status === "settled" || result.status === "already-settled" };
    },
    close() { venue.close(); },
  };
}

export function buildVenueSubjects(): {
  broadcast(): Promise<{ subject: BroadcastConformanceSubject; chain: BroadcastScenarioChain }>;
  logSource(): Promise<{ subject: LogSourceConformanceSubject; chain: LogSourceScenarioChain; chunkBlocks: bigint }>;
  fork(
    deployment: ForkVenueDeployment,
    createVenue: (config: BaseVenueConfig) => BaseVenue,
  ): Promise<ForkVenueSubject>;
} {
  return {
    async broadcast() { return buildBroadcastSubject(); },
    async logSource() { return buildLogSourceSubject(); },
    async fork(deployment, createVenue) { return buildForkSubject(deployment, createVenue); },
  };
}

// Re-derives a fresh classifier bound to the real, exported `classifyBroadcastError` -- kept as a
// named factory (matching the plan's own call shape) even though the underlying function takes
// no construction-time state.
export function createBaseVenueClassifier(): (error: unknown) => ReturnType<typeof classifyBroadcastError> {
  return classifyBroadcastError;
}
