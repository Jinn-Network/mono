// SPDX-License-Identifier: MIT

// A process that dies with a transaction in flight, and the one that takes over its state file.
// The first process is a broadcaster whose node never answers: it keeps its lock row and its
// ledger row, exactly what a killed process leaves behind.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { parseTransaction, type Address, type Hex, type Transaction } from "viem";
import { openVenueState, type VenueStateDatabase } from "../state/database.js";
import { BROADCAST_DEFAULTS } from "./classify.js";
import { createSubmissionLedger } from "./ledger.js";
import { createBroadcastLock } from "./lock.js";
import { REPLICA_LAG_MS, SenderBusyError } from "./open-submissions.js";
import { createSafeBroadcaster, type SafeBroadcastRequest } from "./safe-broadcaster.js";
import { buildScriptedChain, type ScriptedChain } from "./scripted-chain.fixture.js";

const CHAIN_ID = 84532;
const SAFE = "0x5afe000000000000000000000000000000000000" as Address;
const TO = "0x2222222222222222222222222222222222222222" as Address;

const CLAIM: SafeBroadcastRequest = { to: TO, value: 0n, data: "0xc1a10000", logicalTx: "claim:1" };
const SETTLEMENT: SafeBroadcastRequest = {
  to: TO, value: 0n, data: "0x5e771e00", logicalTx: "settlement.claimSolutionDelivery:0x01",
};
const BATCH: SafeBroadcastRequest = {
  to: TO, value: 0n, data: "0xba7c4000", operation: 1, logicalTx: "settlement.settleRevisedSolutionDelivery:1:0",
};
const VERDICT: SafeBroadcastRequest = { to: TO, value: 0n, data: "0x4e8d1c70", logicalTx: "verdict:1" };

const LEASE_MS = BROADCAST_DEFAULTS.lockLeaseMs;
const STALE_MS = BROADCAST_DEFAULTS.stuckNonceAfterMs;

let root: string;
let state: VenueStateDatabase;
let chain: ScriptedChain;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "venue-open-submissions-"));
  state = openVenueState(join(root, "venue.db"));
  chain = buildScriptedChain();
});
afterEach(() => { state.close(); rmSync(root, { recursive: true, force: true }); });

/** One process: its own lock holder over the shared state file. */
function startProcess(cap?: bigint | ((request: SafeBroadcastRequest) => bigint)) {
  return createSafeBroadcaster({
    chainId: CHAIN_ID,
    safeAddress: SAFE,
    publicClient: chain.publicClient,
    walletClient: chain.walletClient,
    ledger: createSubmissionLedger(state),
    lock: createBroadcastLock(state, { now: chain.now, sleep: chain.sleep }),
    options: {
      now: chain.now, sleep: chain.sleep,
      maxCostWei: typeof cap === "bigint" ? () => cap : cap,
    },
  });
}

/** Runs `request` in a process that dies at `method`, and returns once it is dead. */
async function die(request: SafeBroadcastRequest, method: "send" | "receipt", lost?: "lost"): Promise<void> {
  chain.holdMining();
  chain.killAt(method, lost);
  void startProcess().execute(request);
  await new Promise((done) => { setTimeout(done, 20); });
}

/** The parts of each send that decide what it does on chain. */
const calls = () => chain.writes().map(({ nonce, args }) => ({ nonce, to: args[0], data: args[2], operation: args[3] }));

describe("a restart with a transaction in flight", () => {
  describe.for([
    { name: "a claim", request: CLAIM },
    { name: "a settlement", request: SETTLEMENT },
    { name: "a batched settlement", request: BATCH },
    { name: "a verdict", request: VERDICT },
  ])("$name", ({ request }) => {
    test.for([
      { at: "send" as const, mined: "during", minedAfterMs: 5_000, pool: "shown" },
      { at: "send" as const, mined: "after", minedAfterMs: LEASE_MS + 10_000, pool: "shown" },
      { at: "send" as const, mined: "after", minedAfterMs: LEASE_MS + 10_000, pool: "hidden" },
      { at: "receipt" as const, mined: "during", minedAfterMs: 5_000, pool: "shown" },
      { at: "receipt" as const, mined: "after", minedAfterMs: LEASE_MS + 10_000, pool: "hidden" },
    ])("is found, not repeated: killed at the $at, mined $mined the lease, pool $pool", async ({ at, minedAfterMs, pool }) => {
      await die(request, at);
      if (pool === "hidden") chain.hidePool();
      chain.resumeMining(minedAfterMs);

      const receipt = await startProcess().execute(request);

      expect(chain.writeCount()).toBe(1);
      expect(chain.minedTxHashes()).toEqual([chain.writes()[0]!.hash]);
      expect(receipt).toMatchObject({ txHash: chain.writes()[0]!.hash, alreadySettled: false });
    });
  });

  test("a transaction that never reached the node is sent, once", async () => {
    await die(CLAIM, "send", "lost");
    expect(chain.writeCount()).toBe(0);
    chain.resumeMining();

    const receipt = await startProcess().execute(CLAIM);

    expect(chain.writeCount()).toBe(1);
    expect(chain.minedTxHashes()).toEqual([receipt.txHash]);
  });

  test("a stuck transaction is sent again with a higher fee and nothing else changed", async () => {
    await die(BATCH, "send");
    chain.resumeMining(LEASE_MS + STALE_MS + 10_000);

    const receipt = await startProcess().execute(BATCH);

    const [first, second] = chain.writes();
    expect(chain.writeCount()).toBe(2);
    expect(second!.args).toEqual(first!.args);
    expect(second!.nonce).toBe(first!.nonce);
    expect(second!.gas).toBe(first!.gas);
    expect(second!.maxFeePerGas! * 100n).toBeGreaterThanOrEqual(first!.maxFeePerGas! * 115n);
    expect(chain.minedTxHashes()).toEqual([second!.hash]);
    expect(receipt.txHash).toBe(second!.hash);
  });

  test("another operation waits for a stuck transaction and never takes its place", async () => {
    await die(CLAIM, "receipt");
    chain.hidePool();
    chain.resumeMining(LEASE_MS + STALE_MS + 10_000);

    await startProcess().execute(VERDICT);

    expect(calls()).toEqual([
      { nonce: 0, to: TO, data: CLAIM.data, operation: 0 },
      { nonce: 0, to: TO, data: CLAIM.data, operation: 0 },
      { nonce: 1, to: TO, data: VERDICT.data, operation: 0 },
    ]);
    expect(chain.minedTxHashes()).toHaveLength(2);

    const claim = await startProcess().execute(CLAIM);
    expect(claim.txHash).toBe(chain.minedTxHashes()[0]);
    expect(chain.writeCount()).toBe(3);
  });

  test("a transaction that is never mined ends the call in bounded time, and is all that was ever sent", async () => {
    await die(CLAIM, "send");
    const startedAt = chain.now();

    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);

    expect(chain.now() - startedAt).toBeLessThan(LEASE_MS + STALE_MS * 3);
    expect(calls()).toEqual(Array(2).fill({ nonce: 0, to: TO, data: CLAIM.data, operation: 0 }));
  });

  test("a stuck transaction is not sent again above its operation's cost cap", async () => {
    await die(CLAIM, "send");

    const failure = await startProcess(20_999_999_999_999n).execute(CLAIM).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SenderBusyError);
    expect((failure as Error).cause).toMatchObject({ message: expect.stringContaining("exceeds configured cap") });
    expect(chain.writeCount()).toBe(1);
  });
});

const firstRow = () => createSubmissionLedger(state).get({ chainId: CHAIN_ID, from: chain.from, nonce: 0 });

describe("settling a previous attempt", () => {
  test.for([
    new Error("All RPC providers in the fallback chain failed", { cause: new Error("transaction underpriced") }),
    new AggregateError([new Error("request timed out"), new Error("insufficient funds")],
      "Submission failed", { cause: new Error("insufficient funds") }),
  ])("a final refusal after a lost reply preserves the accepted verdict ($message)", async (error) => {
    chain.loseNextAnswerWith(error);
    const result = await startProcess().execute(VERDICT);
    expect(chain.minedTxHashes()).toEqual([result.txHash]);
    expect(result.txHash).toBe(chain.writes()[0]!.hash);
    expect(chain.writeCount()).toBe(1);
  });

  test("a fallback refusal after an accepted bump retains both candidates, without a third bid", async () => {
    await die(VERDICT, "receipt");
    const refusal = new Error("replacement transaction underpriced");
    const attempts = new AggregateError([new Error("request timed out"), refusal], "Submission failed", {
      cause: refusal,
    });
    chain.loseNextAnswerWith(new Error("All RPC providers in the fallback chain failed", { cause: attempts }));
    await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
    const [initial, bump] = chain.writes();
    expect(firstRow()).toMatchObject({ txHash: bump!.hash, priorTxHashes: [initial!.hash], sendFailure: "occupied" });
    await chain.sleep(STALE_MS);
    await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
    chain.resumeMining();
    expect((await startProcess().execute(VERDICT)).txHash).toBe(bump!.hash);
    expect(chain.submittedNonces()).toEqual([0, 0]);
  });

  test("confirmed refusals on every provider retire the signed transaction", async () => {
    const refusal = new Error("insufficient funds");
    const attempts = new AggregateError([new Error("transaction underpriced"), refusal], "Submission failed", {
      cause: refusal,
    });
    chain.failNextWriteWith(new Error("All RPC providers in the fallback chain failed", { cause: attempts }));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(/insufficient funds/u);
    expect(firstRow()?.sendFailure).toBe("rejected");
    await startProcess().execute(VERDICT);
    expect(chain.submittedNonces()).toEqual([0, 0]);
  });

  test("a definitive rejection is never sent as a side effect of another operation", async () => {
    chain.failNextWriteWith(new Error("insufficient funds"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(/insufficient funds/u);
    await chain.sleep(STALE_MS);
    const receipt = await startProcess().execute(VERDICT);
    expect(chain.submittedNonces()).toEqual([0, 0]);
    expect(chain.minedTxHashes()).toEqual([receipt.txHash]);
    expect(chain.lastWrite()?.args[2]).toBe(VERDICT.data);
  });

  test("a refused replacement keeps the predecessor's hash and signed bytes until it mines", async () => {
    await die(CLAIM, "receipt");
    const original = firstRow()!;
    chain.failNextWriteWith(new Error("insufficient funds"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(2);
    expect(firstRow()).toMatchObject({ txHash: original.txHash, rawTransaction: original.rawTransaction });
    chain.resumeMining();
    expect((await startProcess().execute(CLAIM)).txHash).toBe(original.txHash);
    expect(chain.writeCount()).toBe(2);
  });

  test("a lost send at the exact cap reuses the signed bytes before another operation", async () => {
    await die(CLAIM, "send", "lost");
    const original = firstRow()!;
    chain.resumeMining();
    const cap = 21_000_000_000_000n;
    await expect(startProcess(cap - 1n).execute(VERDICT)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(0);
    const verdict = await startProcess(cap).execute(VERDICT);
    expect(chain.minedTxHashes()).toEqual([original.txHash, verdict.txHash]);
    expect(chain.submittedNonces()).toEqual([0, 1]);
    expect(firstRow()?.rawTransaction).toBe(original.rawTransaction);
  });

  test.for([0n, 1n])("the original operation controls the bump at the fee boundary minus %s wei", async (delta) => {
    await die(CLAIM, "receipt");
    const original = firstRow()!;
    chain.resumeMining(STALE_MS + 5_000);
    const bumpCap = 21_000n * 1_150_000_000n - delta;
    const process = startProcess((request) => request.logicalTx === CLAIM.logicalTx ? bumpCap : 21_000_000_000_000n);
    await process.execute(VERDICT);
    const [first, retry] = chain.writes();
    expect(retry!.gas).toBe(first!.gas);
    expect(retry!.maxFeePerGas).toBe(delta === 0n ? 1_150_000_000n : 1_000_000_000n);
    if (delta === 1n) expect(retry!.hash).toBe(original.txHash);
    expect(chain.submittedNonces()).toEqual([0, 0, 1]);
  });

  test.for([
    { field: "inner target", request: { ...CLAIM, to: "0x3333333333333333333333333333333333333333" as Address } },
    { field: "operation", request: { ...CLAIM, operation: 1 as const } },
    { field: "logical ID", request: { ...CLAIM, logicalTx: "another claim" } },
  ])("a different $field cannot adopt the earlier receipt", async ({ request }) => {
    await die(CLAIM, "receipt");
    chain.resumeMining();
    const receipt = await startProcess().execute(request);
    expect(receipt.txHash).not.toBe(firstRow()?.txHash);
    expect(chain.submittedNonces()).toEqual([0, 1]);
    expect((await startProcess().execute(CLAIM)).txHash).toBe(firstRow()?.txHash);
  });

  test.for([0, REPLICA_LAG_MS])("a delayed verdict receipt after %i ms of errors never permits a duplicate", async (errors) => {
    await die(VERDICT, "receipt");
    chain.resumeMining();
    chain.delayReceipts(LEASE_MS + REPLICA_LAG_MS + 5_000, errors === 0 ? 0 : LEASE_MS + errors);
    await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
    expect(firstRow()?.resolvedAtMs).toBeUndefined();
    await chain.sleep(5_000);
    const receipt = await startProcess().execute(VERDICT);
    expect(chain.minedTxHashes()).toEqual([receipt.txHash]);
    expect(chain.writeCount()).toBe(1);
  });

  test("an occupied nonce stays blocked after restart even when estimates rise and the pool is hidden", async () => {
    chain.hidePool();
    chain.failNextWriteWith(new Error("replacement transaction underpriced"));
    const broadcaster = startProcess();
    const failure = await broadcaster.execute(CLAIM).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SenderBusyError);
    expect(broadcaster.classify(failure)).toBe("retryable");
    chain.setFeeEstimate(5_000_000_000n);
    state.close();
    state = openVenueState(join(root, "venue.db"));
    await chain.sleep(STALE_MS * 2);
    await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(1);
    chain.mineForeignUpTo(1);
    await startProcess().execute(CLAIM);
    expect(chain.submittedNonces()).toEqual([0, 1]);
  });

  test("an occupied nonce reported during preparation also survives restart", async () => {
    vi.spyOn(chain.walletClient, "prepareTransactionRequest")
      .mockRejectedValueOnce(new Error("replacement transaction underpriced"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    chain.setFeeEstimate(5_000_000_000n);
    await chain.sleep(STALE_MS * 2);
    await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(0);
  });

  test("a refused fee bump blocks any further bid while its predecessor may still mine", async () => {
    await die(CLAIM, "receipt");
    const original = firstRow()!;
    chain.failNextWriteWith(new Error("replacement fee too low"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    chain.setFeeEstimate(5_000_000_000n);
    chain.hidePool();
    await chain.sleep(STALE_MS * 2);
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(2);
    expect(firstRow()?.rawTransaction).toBe(original.rawTransaction);
    chain.resumeMining();
    expect((await startProcess().execute(CLAIM)).txHash).toBe(original.txHash);
  });

  test("a network error before acceptance cannot authorize a higher bid", async () => {
    chain.hidePool();
    chain.failNextWriteWith(new Error("socket hang up"));
    const receipt = await startProcess().execute(CLAIM);
    expect(chain.writes().map(({ hash }) => hash)).toEqual([receipt.txHash, receipt.txHash]);
    expect(chain.minedTxHashes()).toEqual([receipt.txHash]);
  });
});

describe.for(["live wait", "restart"] as const)("an outside replacement during %s", (path) => {
  async function replace(kind: Parameters<ScriptedChain["replaceNext"]>[0]) {
    chain.replaceNext(kind);
    if (path === "restart") {
      await die(VERDICT, "receipt");
      chain.resumeMining();
    }
    return startProcess().execute(VERDICT);
  }

  test.for(["fee", "signature"] as const)("adopts the same verdict with a different %s", async (kind) => {
    const receipt = await replace(kind);
    expect(receipt.txHash).not.toBe(chain.writes()[0]!.hash);
    expect(chain.minedTxHashes()).toEqual([receipt.txHash]);
    expect(chain.submittedNonces()).toEqual([0]);
    expect(firstRow()?.resolvedAtMs).toBeDefined();
    expect(firstRow()?.priorTxHashes).toContain(receipt.txHash);
  });

  test.for(["inner target", "inner value", "inner data", "operation"] as const)(
    "a different %s frees the sender to execute the verdict", async (kind) => {
      const receipt = await replace(kind);
      expect(chain.submittedNonces()).toEqual([0, 1]);
      expect(chain.minedTxHashes()[1]).toBe(receipt.txHash);
      expect(firstRow()?.resolvedAtMs).toBeDefined();
    },
  );

  test("a reverted fee replacement frees the sender to execute the verdict", async () => {
    chain.revertNextReceipt();
    const receipt = await replace("fee");
    expect(chain.submittedNonces()).toEqual([0, 1]);
    expect(chain.minedTxHashes()[1]).toBe(receipt.txHash);
    expect(firstRow()?.resolvedAtMs).toBeDefined();
  });

  test.for(["unknown input", "outer value", "Safe gas limit", "Safe gas price"] as const)(
    "uncertain execution due to %s leaves the row open", async (kind) => {
      await expect(replace(kind)).rejects.toThrow(SenderBusyError);
      expect(chain.submittedNonces()).toEqual([0]);
      expect(firstRow()?.resolvedAtMs).toBeUndefined();
    },
  );

  test("a receipt from another block cannot settle the replacement", async () => {
    const getBlock = chain.publicClient.getBlock;
    vi.spyOn(chain.publicClient, "getBlock").mockImplementation(async (args) => ({
      ...await getBlock(args), hash: `0x${"f".repeat(64)}` as Hex,
    }));
    await expect(replace("fee")).rejects.toThrow(SenderBusyError);
    expect(firstRow()?.resolvedAtMs).toBeUndefined();
    expect(chain.submittedNonces()).toEqual([0]);
  });
});

test("a failed live receipt wait stays retryable and recovers the mined replacement", async () => {
  chain.replaceNext("fee");
  vi.spyOn(chain.publicClient, "waitForTransactionReceipt").mockRejectedValueOnce(new Error("receipt unavailable"));
  const broadcaster = startProcess();
  const failure = await broadcaster.execute(VERDICT).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(SenderBusyError);
  expect(broadcaster.classify(failure)).toBe("retryable");
  expect(firstRow()?.resolvedAtMs).toBeUndefined();
  const result = await startProcess().execute(VERDICT);
  expect(chain.minedTxHashes()).toEqual([result.txHash]);
  expect(chain.submittedNonces()).toEqual([0]);
});

test("a missing replacement receipt stays open until a later restart can read it", async () => {
  await die(VERDICT, "receipt");
  chain.replaceNext("fee");
  chain.resumeMining();
  chain.delayReceipts(LEASE_MS + REPLICA_LAG_MS + 5_000);
  await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
  expect(firstRow()?.resolvedAtMs).toBeUndefined();
  await chain.sleep(5_000);
  const receipt = await startProcess().execute(VERDICT);
  expect(chain.minedTxHashes()).toEqual([receipt.txHash]);
  expect(chain.submittedNonces()).toEqual([0]);
});

describe("what the ledger and the node cannot settle", () => {
  const record = (entry: { txHash: Hex; priorTxHashes?: readonly Hex[] }) => {
    createSubmissionLedger(state).record({
      chainId: CHAIN_ID, from: chain.from, nonce: 0, logicalTx: CLAIM.logicalTx, to: SAFE, value: CLAIM.value,
      data: CLAIM.data, fees: {}, submittedAtMs: chain.now(), ...entry,
    });
  };
  const NEWER = `0x${"a".repeat(64)}` as Hex;

  test("the cheaper of two sends may be the one that was mined", async () => {
    await die(CLAIM, "receipt");
    const original = firstRow()!;
    chain.loseNextAnswerWith(new Error("network error"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    expect(firstRow()?.priorTxHashes).toEqual([original.txHash]);
    chain.seedMinedTx(original.txHash!);
    chain.mineForeignUpTo(1);
    expect((await startProcess().execute(CLAIM)).txHash).toBe(original.txHash);
    expect(chain.writeCount()).toBe(2);
  });

  test("a legacy hash can be adopted after verifying its transaction on the node", async () => {
    await die(CLAIM, "receipt");
    const { rawTransaction, ...legacy } = firstRow()!;
    const parsed = parseTransaction(rawTransaction!);
    createSubmissionLedger(state).record(legacy);
    chain.resumeMining();
    vi.spyOn(chain.publicClient, "getTransaction").mockResolvedValue({
      from: chain.from, hash: legacy.txHash, nonce: legacy.nonce, to: SAFE, input: parsed.data,
    } as Transaction);
    expect((await startProcess().execute(CLAIM)).txHash).toBe(legacy.txHash);
    expect(chain.writeCount()).toBe(1);
  });

  test("a legacy receipt without the full call identity cannot be adopted or repeated", async () => {
    record({ txHash: NEWER });
    chain.seedMinedTx(NEWER);
    chain.mineForeignUpTo(1);
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(0);
    expect(firstRow()?.resolvedAtMs).toBeUndefined();
  });

  test("a legacy transaction hidden from the pool still reserves the nonce", async () => {
    record({ txHash: NEWER });
    chain.hidePool();
    await chain.sleep(STALE_MS);
    await expect(startProcess().execute(VERDICT)).rejects.toThrow(SenderBusyError);
    expect(chain.writeCount()).toBe(0);
  });

  test("a used nonce whose receipt no endpoint can read sends nothing", async () => {
    await die(CLAIM, "receipt");
    chain.resumeMining();
    chain.refuseReceipts();
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(/no endpoint could say/u);
    expect(chain.writeCount()).toBe(1);
  });

  test("a used nonce without a readable block or receipt stays unresolved", async () => {
    await die(CLAIM, "send", "lost");
    chain.mineForeignUpTo(1);
    chain.resumeMining();
    vi.spyOn(chain.publicClient, "getBlock").mockRejectedValue(new Error("historical state unavailable"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(SenderBusyError);
    expect(firstRow()?.resolvedAtMs).toBeUndefined();
    expect(chain.writeCount()).toBe(0);
  });

  test("a nonce that something else used frees the call to be sent again", async () => {
    await die(CLAIM, "send", "lost");
    chain.mineForeignUpTo(1);
    chain.resumeMining();
    const startedAt = chain.now();
    await startProcess().execute(CLAIM);
    expect(chain.submittedNonces()).toEqual([1]);
    expect(chain.now() - startedAt).toBeGreaterThanOrEqual(LEASE_MS + REPLICA_LAG_MS);
    expect(firstRow()?.resolvedAtMs).toBeDefined();
  });

  test("pending transactions the ledger does not know are left alone", async () => {
    chain.setPendingNonce(2);
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(/are not in this ledger/u);
    expect(chain.writeCount()).toBe(0);
  });

  test("a nonce the node says is taken is not outbid", async () => {
    chain.failEveryWriteWith(new Error("replacement transaction underpriced"));
    await expect(startProcess().execute(CLAIM)).rejects.toThrow();
    expect(new Set(chain.submittedFees().map(({ maxFeePerGas }) => maxFeePerGas)).size).toBe(1);
  });
});

describe("beforeSign", () => {
  test("runs after the wait for a dead process's lock and can stop the send", async () => {
    await die(VERDICT, "send");
    chain.resumeMining(5_000);
    const startedAt = chain.now();
    await expect(startProcess().execute({
      ...CLAIM,
      beforeSign: async () => {
        expect(chain.now() - startedAt).toBeGreaterThanOrEqual(LEASE_MS);
        throw new Error("already on chain");
      },
    })).rejects.toThrow("already on chain");
    expect(chain.writeCount()).toBe(1);
  });
});
