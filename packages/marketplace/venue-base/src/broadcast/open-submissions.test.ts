// SPDX-License-Identifier: MIT

// A process that dies with a transaction in flight, and the one that takes over its state file.
// The first process is a broadcaster whose node never answers: it keeps its lock row and its
// ledger row, exactly what a killed process leaves behind.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Address, Hex } from "viem";
import { openVenueState, type VenueStateDatabase } from "../state/database.js";
import { BROADCAST_DEFAULTS } from "./classify.js";
import { createSubmissionLedger } from "./ledger.js";
import { createBroadcastLock } from "./lock.js";
import { SenderBusyError } from "./open-submissions.js";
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
function startProcess(maxCostWei?: bigint) {
  return createSafeBroadcaster({
    chainId: CHAIN_ID,
    safeAddress: SAFE,
    publicClient: chain.publicClient,
    walletClient: chain.walletClient,
    ledger: createSubmissionLedger(state),
    lock: createBroadcastLock(state, { now: chain.now, sleep: chain.sleep }),
    options: {
      now: chain.now, sleep: chain.sleep, ...(maxCostWei === undefined ? {} : { maxCostWei: () => maxCostWei }),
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

    const failure = await startProcess(21_000_000_000_000n).execute(CLAIM).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SenderBusyError);
    expect((failure as Error).cause).toMatchObject({ message: expect.stringContaining("exceeds configured cap") });
    expect(chain.writeCount()).toBe(1);
  });
});

describe("what the ledger and the node cannot settle", () => {
  const record = (entry: { txHash: Hex; priorTxHashes?: readonly Hex[] }) => {
    createSubmissionLedger(state).record({
      chainId: CHAIN_ID, from: chain.from, nonce: 0, logicalTx: CLAIM.logicalTx, to: SAFE, value: CLAIM.value,
      data: CLAIM.data, fees: {}, submittedAtMs: chain.now(), ...entry,
    });
  };
  const NEWER = `0x${"a".repeat(64)}` as Hex;
  const OLDER = `0x${"b".repeat(64)}` as Hex;

  test("the cheaper of two sends may be the one that was mined", async () => {
    record({ txHash: NEWER, priorTxHashes: [OLDER] });
    chain.seedMinedTx(OLDER);
    chain.mineForeignUpTo(1);
    expect((await startProcess().execute(CLAIM)).txHash).toBe(OLDER);
    expect(chain.writeCount()).toBe(0);
  });

  test("a used nonce whose receipt no endpoint can read sends nothing", async () => {
    record({ txHash: NEWER });
    chain.mineForeignUpTo(1);
    chain.refuseReceipts();
    await expect(startProcess().execute(CLAIM)).rejects.toThrow(/no endpoint could say/u);
    expect(chain.writeCount()).toBe(0);
  });

  test("a nonce that something else used frees the call to be sent again", async () => {
    record({ txHash: NEWER });
    chain.mineForeignUpTo(1);
    const startedAt = chain.now();
    await startProcess().execute(CLAIM);
    expect(chain.submittedNonces()).toEqual([1]);
    expect(chain.now() - startedAt).toBeGreaterThanOrEqual(BROADCAST_DEFAULTS.replicaLagMs);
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
