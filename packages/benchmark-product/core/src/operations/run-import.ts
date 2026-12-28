// SPDX-License-Identifier: Apache-2.0

/**
 * `run.import` (#2979): make a locked run a run by IMPORTING an external harness's results,
 * instead of driving the cells on a venue.
 *
 * The design's central claim is a NON-change. This operation writes run-journal entries and
 * sealed bytes into the workspace and then stops; the unmodified `runCollect` → `runReport` →
 * `materializePublicBundle` chain finishes the job, reading that journal exactly as it reads a
 * driven run's. Nothing in the public reader, the benchmarking platform, or bundle materialization
 * knows this path exists — which is the point: if importing needed a special case anywhere
 * downstream, the resulting bundle would be a second, weaker kind of artifact wearing the same
 * name. Everything import cannot honestly produce is refused up front (below) rather than
 * approximated.
 *
 * ## Why this performs the launch transition, under the launch grant
 *
 * `runCollect` requires `state === "running"`. So import runs on a LOCKED draft and performs
 * `locked --launch--> running` itself (`../domain/lifecycle.ts`), stamping `RunState.launchedAt`.
 * It is gated as `action: "launch"` — NOT as a new gated action. A new entry in
 * `GATED_OPERATIONS` would deny the operation in every workspace whose stored `authority.json`
 * predates it, and the authority question here is genuinely the launch question: import is the
 * act that turns this pre-registration into a run with results attached. The audit trail
 * distinguishes the two through the durable `external-import` journal entry and the sealed
 * `ExternalRunImportDeclaration` it names, not through a second grant nobody has been given.
 *
 * ## What it refuses, and why each refusal is a refusal rather than a best effort
 *
 * - **Any state but `locked`**, and any run whose journal is non-empty. Import is not a merge: a
 *   run that has already been driven (or already imported) has evidence whose lineage this
 *   operation cannot extend without inventing dispatch numbering it never observed.
 * - **An Inspect / binary-judgment adapter, unless this is `--from inspect`.** Materialization
 *   demands native Inspect logs for those runs. A summary synthesized from a foreign dump would
 *   be a fabrication of the artifact a skeptic reads. The named Inspect reader brings real
 *   `.eval` logs and projects sealed scorers; it does not invent inspect-summary. Binary-judgment
 *   stays refused.
 * - **`policy.evaluation.minVerdicts > 1`.** Fanning one external result into N evaluator legs
 *   would manufacture agreement between evaluators that never independently existed — the
 *   distinct-is-not-independent laundering `PRINCIPLES.md` forbids naming outright.
 * - **An Inspect run whose assurance derives separate log verification.** That strategy needs a
 *   verifier to re-read each cell's native log, and an import brings none: `report` would seal a
 *   sentence saying the verdicts were verified that way, and no bundle of the run could pass the
 *   checker.
 * - **Anything but `--from harbor` on the official Terminal-Bench 2.1 slate.** The Harbor reader
 *   holds each trial's package ref and dataset revision against what the slate seals for that
 *   task. A generic dump row names a slot and nothing else, so it could place any result on any
 *   official task. The refusal lives here, in the producer: a reader of the bundle can see that
 *   the import names Harbor, but cannot see which route wrote the rows.
 */

import {
  expectedCellSet,
  parseBenchmark,
  parseRun,
} from "@jinn-network/benchmarking-records";
import type { DraftDocument } from "../domain/draft.js";
import { transition } from "../domain/lifecycle.js";
import { refuse } from "../errors.js";
import { atomicWriteFileSync } from "../fs/atomic.js";
import type { ExternalRunRecord } from "../intake/external-run-records.js";
import { harborCarriedEvidence } from "../intake/harbor-run-records.js";
import { TERMINAL_BENCH_21_OFFICIAL_SLATE_EXTENSION } from "../intake/terminal-bench-2-1.js";
import { readRunJournalEntries } from "../run/journal.js";
import {
  assertExternalRunImportSource,
  dumpIdentityFromRecords,
  preflightExternalRunImport,
  validateExternalRunRecords,
  writeExternalRunImport,
  type ExternalRunImportSource,
} from "../run/external-import.js";
import { requireRunState, writeRunState } from "../run/state.js";
import { isInspectRuntimeAdapterId } from "../runtime/adapter.js";
import { inspectImportMeetsAssurance } from "../runtime/inspect/assurance.js";
import { INSPECT_ADAPTER_ID } from "../runtime/inspect/manifest.js";
import { draftPath } from "../workspace/layout.js";
import { getSealedBytes } from "../workspace/sealed-store.js";
import type { OperationContext } from "./context.js";
import { readDraftDocument } from "./drafts.js";
import { operateAsync } from "./operate-async.js";
import type { OperationResult } from "./result.js";

export interface RunImportInput {
  readonly draftId: string;
  /** The normalized rows, in dump order (`readExternalRunRecords`). */
  readonly records: readonly ExternalRunRecord[];
  /** Where the results came from — sealed verbatim into the import declaration. */
  readonly source: ExternalRunImportSource;
  /** Directory a relative `evidence[].path` resolves against; normally the dump's own directory. */
  readonly evidenceRoot: string;
  /**
   * Set only by `run import --from <reader>`, after that reader produced `records`:
   * `readInspectRunImport` or `readHarborRunImport`. It says which code read the harness's own
   * output, which `source.harness` cannot: a generic `--file` dump must not open an Inspect-bound
   * draft by labeling itself "inspect", nor a draft on the official Terminal-Bench 2.1 slate by
   * labeling itself "harbor".
   */
  readonly namedReader?: "inspect" | "harbor";
  /** Digest of the dump the operator handed the importer. Omitted, the canonical JSON of
   * `records` is hashed — the in-memory path tests use. */
  readonly dump?: { readonly sha256: string; readonly byteLength: number };
  /** The most evidence, in bytes, this import may carry in total. Omitted, the 64 MiB default
   * (`EXTERNAL_IMPORT_MAX_AGGREGATE_BYTES`) applies. */
  readonly maxAggregateEvidenceBytes?: number;
}

export interface RunImportResult {
  readonly draft: DraftDocument;
  /** The sealed `ExternalRunImportDeclaration` — the durable home for every imported reason. */
  readonly declarationSha256: string;
  readonly importedCellCount: number;
  /** Total bytes of the evidence files this import read, the figure the aggregate cap bounds. */
  readonly evidenceBytes: number;
  /** Per-outcome counts of what was WRITTEN, not of what the Matrix will derive: the outcome is
   * `run.collect`'s to derive from this evidence, never this operation's to assert. */
  readonly written: {
    readonly graded: number;
    readonly ungradeable: number;
    readonly notDelivered: number;
  };
}

export function importRunRecords(
  context: OperationContext,
  input: RunImportInput,
): Promise<OperationResult<RunImportResult>> {
  const at = context.clock();
  const clockedContext: OperationContext = { ...context, clock: () => at };

  return operateAsync({
    context: clockedContext,
    // Gated as "launch" — see the module header. Never a new GATED_OPERATIONS entry.
    action: "launch",
    subject: input.draftId,
    inputs: { draftId: input.draftId, source: input.source, rowCount: input.records.length },
    run: async () => {
      const { workspaceDir } = clockedContext;
      const document = readDraftDocument(workspaceDir, input.draftId);
      if (document.state !== "locked") {
        refuse(
          "illegal-transition",
          `drafts.${input.draftId}.state`,
          `draft ${input.draftId} is in state "${document.state}" — only a locked draft can be imported into`,
        );
      }
      if (document.spec.taskSet.kind !== "benchmark") {
        refuse("conflict", `drafts.${input.draftId}.taskSet`, `draft ${input.draftId} has no attached benchmark`);
      }
      const adapterId = document.spec.evaluationRuntime?.adapterId;
      if (adapterId !== undefined && isInspectRuntimeAdapterId(adapterId)) {
        // `--from inspect` brings native EvalLogs and projects sealed scorers; it does not
        // synthesize inspect-summary. Generic dumps — including `--file` with
        // `--source inspect` — and the binary-judgment adapter still refuse.
        if (adapterId !== "inspect" || input.namedReader !== "inspect") {
          refuse(
            "conflict",
            `drafts.${input.draftId}.evaluationRuntime`,
            `draft ${input.draftId} binds the "${adapterId}" runtime, whose bundle requires native `
              + "Inspect logs, summaries, and selection manifests. Those cannot be synthesized from "
              + "an external dump without fabricating the very artifacts a reader checks — import is "
              + "refused rather than approximated. Use `run import --from inspect` for finished "
              + "Inspect eval logs.",
          );
        }
      }

      // The harness name, version, and note are sealed VERBATIM into two annotations per cell and
      // into the import declaration, so they are checked here — before the transition below —
      // exactly as the dump's own strings are checked before it.
      assertExternalRunImportSource(input.source);

      const runState = requireRunState(workspaceDir, input.draftId);
      if (runState.runSha256 === undefined || runState.closeAt === undefined || runState.lockedAt === undefined) {
        refuse("conflict", `runs.${input.draftId}`, `draft ${input.draftId} has no sealed Run record yet — lock it first`);
      }
      const journal = readRunJournalEntries(workspaceDir, input.draftId);
      if (journal.length > 0) {
        refuse(
          "conflict",
          `runs.${input.draftId}`,
          `draft ${input.draftId} already has ${journal.length} run-journal entries — import writes a `
            + "run's evidence from scratch and never merges into an existing lineage",
        );
      }

      const runRecord = parseRun(getSealedBytes(workspaceDir, runState.runSha256));
      const minVerdicts = runRecord.policy.evaluation?.minVerdicts ?? 1;
      if (minVerdicts > 1) {
        refuse(
          "conflict",
          `runs.${input.draftId}.policy.evaluation.minVerdicts`,
          `this Run pre-registered minVerdicts=${minVerdicts}, but an external dump carries one `
            + "result per slot. Splitting it across several evaluator legs would assert agreement "
            + "between evaluators that never independently existed.",
        );
      }
      if (adapterId === INSPECT_ADAPTER_ID && !inspectImportMeetsAssurance(runRecord.policy.evaluation)) {
        const { preset, overrides } = document.spec.assurance;
        refuse(
          "conflict",
          `runs.${input.draftId}.policy.evaluation`,
          `this Run pre-registered the "${preset}" assurance`
            + `${overrides === undefined ? "" : ` with overrides ${JSON.stringify(overrides)}`}, under which `
            + "each Inspect verdict must be separately verified from the cell's native log. An import "
            + "brings no log verifier, so an imported Inspect run cannot meet that assurance. Lock the "
            + "run under the \"direct-check\" assurance to bring its results with run import.",
        );
      }
      const benchmarkSha256 = document.spec.taskSet.benchmarkSha256;
      const benchRecord = parseBenchmark(getSealedBytes(workspaceDir, benchmarkSha256));
      if (carriesOfficialTerminalBench21Slate(benchRecord) && input.namedReader !== "harbor") {
        refuse(
          "conflict",
          `drafts.${input.draftId}.taskSet`,
          `draft ${input.draftId} is bound to the official Terminal-Bench 2.1 slate, and a run on `
            + "that slate is brought with `run import --from harbor <jobs-dir>`. Only the Harbor "
            + "reader checks each trial's package ref and dataset revision against what the slate "
            + "seals for its task, so no other import is accepted on this slate.",
        );
      }
      // Refuses with EVERY problem at once, and writes nothing, before the transition below.
      const plan = validateExternalRunRecords({
        records: input.records,
        benchmark: benchRecord,
        run: runRecord,
        benchmarkSha256: `sha256:${benchmarkSha256}`,
        runSha256: `sha256:${runState.runSha256}`,
        // The window every imported timestamp must fall inside. `lockedAt` is the seal instant —
        // the sealed Run record itself carries only `closeAt` — and `at` is this operation's own
        // frozen clock. An imported timestamp becomes a journal `at`, a Delivery `createdAt`, and
        // the `evaluatedAt` inside a SIGNED verdict, and nothing downstream bounds any of them.
        runOpenAt: runState.lockedAt,
        importedAt: at,
      });
      // Guards a slate/expected-set drift that would otherwise surface much later as a collect
      // refusal; the validator already proves the correspondence, so this can only fail on a bug.
      if (plan.cells.length !== expectedCellSet(benchRecord, runRecord).length) {
        refuse("record-integrity", `runs.${input.draftId}`, "accepted import plan does not cover the expected cell set");
      }

      // Every fallible resolution — the subject EvaluationSpec behind each graded row, the typing
      // of its measurements, the verdict rule over them, every evidence file, and the arm behind
      // every dispatched cell — happens HERE, before the transition below. `operateAsync` has no
      // rollback, so a refusal raised after the transition would leave the draft stranded in
      // `running` with a partial journal and no way back: re-import is refused twice over, there
      // is no `running -> locked` edge, and collect refuses on the outstanding cells. What is left
      // to fail below is genuine I/O.
      const preflight = preflightExternalRunImport({
        workspaceDir,
        plan,
        runRecord,
        evidenceRoot: input.evidenceRoot,
        ...(input.maxAggregateEvidenceBytes === undefined
          ? {}
          : { maxAggregateEvidenceBytes: input.maxAggregateEvidenceBytes }),
        // Harbor writes the machine it ran on into its own record of each trial, and whatever is
        // carried is published. The Harbor reader's evidence root is the jobs directory (#5266).
        ...(input.namedReader === "harbor" ? { carriedEvidence: harborCarriedEvidence(input.evidenceRoot) } : {}),
      });
      // The dump's identity is one more thing that can refuse: with no `dump` supplied it is the
      // hash of the records' canonical JSON, and canonical JSON carries no fractional number. So
      // it is taken here, with every other fallible resolution, and not after the transition.
      const dump = input.dump ?? recordsDumpIdentity(input.records);

      const transitioned = transition("locked", "launch");
      if (!transitioned.ok) {
        refuse("illegal-transition", `drafts.${input.draftId}.state`, transitioned.error.detail);
      }
      const draft: DraftDocument = { ...document, state: transitioned.state, updatedAt: at };
      atomicWriteFileSync(draftPath(workspaceDir, input.draftId), JSON.stringify(draft, null, 2));
      writeRunState(workspaceDir, input.draftId, { ...runState, launchedAt: at });

      const written = await writeExternalRunImport({
        workspaceDir,
        draftId: input.draftId,
        plan,
        runRecord,
        owner: runState.owner,
        source: input.source,
        dump,
        preflight,
        at,
      });

      writeRunState(workspaceDir, input.draftId, {
        ...requireRunState(workspaceDir, input.draftId),
        externalImportSha256: written.declarationSha256,
      });

      return {
        draft,
        declarationSha256: written.declarationSha256,
        importedCellCount: plan.cells.length,
        evidenceBytes: preflight.evidenceBytes,
        written: {
          graded: written.judged,
          ungradeable: written.unscorable,
          notDelivered: written.expired,
        },
      };
    },
  });
}

/** True when the sealed Benchmark carries the official Terminal-Bench 2.1 slate extension, the
 * one `method terminal-bench-2.1` seals (`../intake/terminal-bench-2-1.ts`). */
function carriesOfficialTerminalBench21Slate(benchmark: Readonly<Record<string, unknown>>): boolean {
  const slate = benchmark[TERMINAL_BENCH_21_OFFICIAL_SLATE_EXTENSION];
  return typeof slate === "object" && slate !== null
    && (slate as Readonly<Record<string, unknown>>)["protocol"] === "terminal-bench-2.1";
}

/** `dumpIdentityFromRecords`, with its one failure raised as a refusal: records the canonical
 * JSON sealer will not write have no identity to seal into the declaration. */
function recordsDumpIdentity(
  records: readonly ExternalRunRecord[],
): { readonly sha256: string; readonly byteLength: number } {
  try {
    return dumpIdentityFromRecords(records);
  } catch (cause) {
    refuse(
      "validation",
      "records",
      "the dump identity could not be taken from these records, because they are not canonical "
        + `JSON: ${cause instanceof Error ? cause.message : String(cause)} Pass the identity of `
        + "the dump the records were read from, or write a fractional value as a decimal string.",
    );
  }
}
