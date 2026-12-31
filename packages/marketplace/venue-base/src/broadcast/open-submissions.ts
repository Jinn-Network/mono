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
//   3. A transaction open for longer than the stale window is sent again with a higher fee and
//      otherwise unchanged. It keeps its account nonce, so only one of the two can be mined, and
//      no operation is ever displaced by a different one.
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
import { flattenError } from "./classify.js";
import { bumpFees, type FeeSnapshot } from "./fees.js";
import type { SubmissionLedger, SubmissionRecord } from "./ledger.js";

/** How often a sender's open transactions are looked up again. */
const POLL_MS = 1_000;
/** How long one endpoint may lag behind another before its answer is taken at face value. */
export const REPLICA_LAG_MS = 30_000;

/** The sender still has a transaction in flight that could not be settled within the bound. */
export class SenderBusyError extends Error {
  override readonly name = "SenderBusyError";
}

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
  readonly isSameCall: (row: SubmissionRecord) => boolean;
  /** Throws when `transaction` would cost more than its operation is allowed to. */
  readonly assertWithinCost: (transaction: OutgoingTransaction, fees: FeeSnapshot) => void;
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
  input.ledger.record({
    ...row,
    txHash,
    rawTransaction,
    priorTxHashes: (row.priorTxHashes ?? []).filter((hash) => hash !== txHash),
  });
  try {
    await input.walletClient.sendRawTransaction({ serializedTransaction: rawTransaction });
  } catch (error) {
    if (!isAlreadyKnown(error)) throw error;
  }
  return txHash;
}

/** The receipt of whichever of the row's transactions was mined. */
export async function lookUpReceipt(
  publicClient: PublicClient,
  row: SubmissionRecord,
): Promise<TransactionReceipt | "absent" | "unreadable"> {
  let unreadable = false;
  for (const hash of hashesOf(row)) {
    try {
      return await publicClient.getTransactionReceipt({ hash });
    } catch (error) {
      // Some public endpoints answer an unknown hash with an error of their own rather than with
      // nothing. That is not evidence that the transaction does not exist.
      if ((error as Error | undefined)?.name !== "TransactionReceiptNotFoundError") unreadable = true;
    }
  }
  return unreadable ? "unreadable" : "absent";
}

/** Sends an open transaction again: same nonce, same call, same gas, higher fee. */
async function resend(input: OpenSubmissionsInput, row: SubmissionRecord): Promise<void> {
  const sent = parseTransaction(row.rawTransaction!);
  if (sent.to === undefined || sent.to === null || sent.gas === undefined) {
    throw new Error(`the ledger's transaction at nonce ${row.nonce} cannot be read back`);
  }
  const estimate = await input.publicClient.estimateFeesPerGas();
  const fees = bumpFees(
    row.fees.gasPrice === undefined
      ? { maxFeePerGas: estimate.maxFeePerGas, maxPriorityFeePerGas: estimate.maxPriorityFeePerGas }
      : { gasPrice: estimate.maxFeePerGas },
    row.fees,
    0,
  );
  const transaction = { to: sent.to, value: sent.value ?? 0n, data: sent.data ?? "0x" as Hex, gas: sent.gas };
  input.assertWithinCost(transaction, fees);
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
    let sameCallUnseen: { readonly row: SubmissionRecord; readonly found: "absent" | "unreadable" }[] = [];
    for (const row of ledger.unresolvedBetween(chainId, from, 0, Number.MAX_SAFE_INTEGER)) {
      if (!input.isSameCall(row)) continue;
      const found = await lookUpReceipt(publicClient, row);
      if (typeof found === "string") { sameCallUnseen.push({ row, found }); continue; }
      ledger.markResolved({ chainId, from, nonce: row.nonce }, input.now());
      if (found.status === "success") return { kind: "mined", receipt: found };
      // It was mined and reverted, so the call has not happened and may be signed again.
    }

    const [latest, pending] = await Promise.all([
      publicClient.getTransactionCount({ address: from, blockTag: "latest" }),
      publicClient.getTransactionCount({ address: from, blockTag: "pending" }),
    ]);

    // This call's nonce has been used, but the node does not show our transaction there.
    const used = sameCallUnseen.find(({ row }) => row.nonce < latest);
    if (used !== undefined) {
      const key = `used:${used.row.nonce}`;
      if (!waitedOut(key, REPLICA_LAG_MS)) { await wait(key); continue; }
      if (used.found === "unreadable") {
        throw new SenderBusyError(
          `account nonce ${used.row.nonce} is used, and no endpoint could say whether by `
          + `${hashesOf(used.row).join(" or ")}; nothing was sent`,
        );
      }
      // Something else took the nonce, so none of our transactions can be mined any more.
      ledger.markResolved({ chainId, from, nonce: used.row.nonce }, input.now());
      continue;
    }

    const open = ledger.unresolvedBetween(chainId, from, latest, Number.MAX_SAFE_INTEGER)[0];
    if (open?.nonce === latest && open.rawTransaction !== undefined) {
      const key = `open:${latest}`;
      const stale = input.now() - open.submittedAtMs >= staleAfterMs || waitedOut(key, staleAfterMs);
      if (!stale) { await wait(key); continue; }
      if (resent) {
        throw new SenderBusyError(
          `the transaction at account nonce ${latest} (${hashesOf(open).join(", ")}) was sent again `
          + "with a higher fee and is still not mined; nothing else was sent",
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
        ledger.record({ ...ledger.get(open)!, submittedAtMs: input.now() });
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
    if (open?.nonce === latest && input.now() - open.submittedAtMs < staleAfterMs) {
      const key = `unreadable:${latest}`;
      if (!waitedOut(key, staleAfterMs)) { await wait(key); continue; }
    }

    // The ledger saw this nonce mined: the node is behind the one that said so.
    if (ledger.get({ chainId, from, nonce: latest })?.resolvedAtMs !== undefined) {
      const key = `behind:${latest}`;
      if (!waitedOut(key, REPLICA_LAG_MS)) { await wait(key); continue; }
    }
    return { kind: "clear", nonce: latest };
  }
}
