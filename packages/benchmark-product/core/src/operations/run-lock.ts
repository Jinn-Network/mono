/**
 * `lock` (spec §4.1: quoted --lock--> locked, GATED): "seals the Run record; refuses if
 * validation fails; irreversible." Recompiles the draft (the same `compileDraft` `run-quote.ts`
 * uses) with a FRESH `closeAt` resolved against the current clock — the quote's own provisional
 * `closeAt` was a price-time estimate, not a promise — seals the resulting Run record, and
 * stores its exact bytes in the workspace's sealed-bytes store (spec §4.5).
 *
 * A2 (quote invalidation): `run-quote.ts` persists `RunState.specSha256`, the digest of the
 * draft spec as of the most recent quote. `lock` refuses `"conflict"` unless that digest still
 * matches the CURRENT draft spec — an edit between quote and lock invalidates the quote, and
 * the product refuses to lock a draft whose priced description no longer describes it.
 *
 * A brought run (DR-2026-10-06, decision 4): `lock` also takes a `draft` that was never quoted
 * when its run is brought (`isBroughtRunDraft`). A quote describes the local venue, and a brought
 * run is made on the claimant's own harness, so there is nothing for a quote to describe. Such a
 * lock writes the RunState a quote would have, without the quote, and seals the same Run bytes a
 * quoted lock of the same draft at the same instant seals.
 *
 * Once locked, the draft is immutable by construction: `isDraftMutable` (domain/lifecycle.ts)
 * already fences every draft-mutation operation (`updateDraft`, `armAdd`/`armUpdate`/`armRemove`,
 * the intake operations) to `draft`/`quoted` states only — this module adds no separate
 * enforcement, it just drives the draft into a state those checks already treat as immutable.
 */

import { carriesOfficialTerminalBench21Slate, taskSelectionContradiction } from "@colophon-claims/check";
import {
  RUN_RECORD_KIND,
  parseRun,
  sealRun,
  withRunAnchorIntentExtension,
  withRunTaskSelectionExtension,
  withRunBeaconSourceExtension,
  withRunPublicationExtension,
  withRunSampleSizeAdvisoryExtension,
  parseBenchmark,
  type BenchmarkRecord,
} from "@jinn-network/benchmarking-records";
import { resolveAssurance, type DraftDocument } from "../domain/draft.js";
import { transition } from "../domain/lifecycle.js";
import { refuse } from "../errors.js";
import { atomicWriteFileSync } from "../fs/atomic.js";
import { HARBOR_RUN_IMPORT_VERSIONS } from "../intake/harbor-run-records.js";
import { TERMINAL_BENCH_21_OFFICIAL_SLATE_EXTENSION } from "../intake/terminal-bench-2-1.js";
import { compileDraft } from "../run/compile.js";
import { sampleSizeAdvisory, type DeclaredAnalysis, type SampleSizeAdvisory } from "../run/sample-size-advisory.js";
import { deriveInspectEvaluationStrategy } from "../runtime/inspect/assurance.js";
import {
  inspectRuntimeMethodForBinding,
  type InspectRuntimeMethodDisclosure,
} from "../runtime/inspect/disclosure.js";
import { loadOrCreateReportSigningKey } from "../report/signing.js";
import {
  createPublicationState,
  readRunState,
  requireRunState,
  specDigest,
  writeRunState,
  type RunState,
} from "../run/state.js";
import { draftPath } from "../workspace/layout.js";
import { getSealedBytes, putSealedBytes } from "../workspace/sealed-store.js";
import { HarborSelectionManifestSchema, isHarborCompatibleEvaluationRuntime } from "../runtime/harbor/manifest.js";
import { suiteProtocolDisplayName } from "../runtime/suite-protocol/comparability.js";
import { suiteSelectionFromHarbor } from "../runtime/suite-protocol/from-harbor.js";
import { SwebenchVerifiedSelectionManifestSchema } from "../runtime/swe-bench-verified/manifest.js";
import { APEX_SWE_DEV_ADAPTER_ID, ApexSweDevSelectionManifestSchema } from "../runtime/apex-swe-dev/manifest.js";
import { ApexAgentsSelectionManifestSchema } from "../runtime/apex-agents/manifest.js";
import { readInspectEvalSelectionManifest } from "../runtime/inspect/host.js";
import { runtimeRegistrationArtifacts } from "../runtime/adapter.js";
import { recordWorkspaceAuthorship } from "../run/publication-authority.js";
import type { OperationContext } from "./context.js";
import { readDraftDocument } from "./drafts.js";
import { operate } from "./operate.js";
import type { OperationResult } from "./result.js";

export interface RunLockInput {
  readonly draftId: string;
  /**
   * Set when the caller has been shown the seal-time sample-size advisory (issue #2978) and locked
   * at the declared n anyway. Optional and defaulted off: a caller that does not acknowledge seals
   * byte-identical Run bytes to before the advisory existed, so no stored record or fixture moves.
   */
  readonly acknowledgedSampleSizeAdvisory?: boolean;
}

/**
 * The fewest trials of every task the Terminal-Bench 2.1 leaderboard asks for (DR-2026-08-17-b).
 * A run that plans fewer is not leaderboard-comparable, and `lock` says so before it seals.
 */
export const TERMINAL_BENCH_21_LEADERBOARD_TRIALS_PER_TASK = 5;

/**
 * What `run import --from harbor` will hold the Harbor run of a draft on the official
 * Terminal-Bench 2.1 slate to (operator rulings of 2026-10-06, decision 8).
 *
 * Each of these is refused at import, after the run has been paid for, so `lock` states them
 * before the claimant starts Harbor. They are facts about the reader and the sealed plan, never
 * about a run: nothing here is sealed, and a lock seals the same Run bytes with or without them.
 */
export interface HarborRunRequirements {
  readonly harness: "harbor";
  /** The Harbor versions the reader accepts (`HARBOR_RUN_IMPORT_VERSIONS`). */
  readonly versions: readonly string[];
  /** The only retry setting the reader accepts: `harbor run --max-retries 0`, Harbor's default. */
  readonly maxRetries: 0;
  /** `<datasetId>@<datasetRevision>`: the Harbor dataset argument that names the sealed revision. */
  readonly dataset: string;
  /** Trials of each task the reader has a slot for: the draft's replicate count, as
   * `harbor run --n-attempts`. */
  readonly attemptsPerTask: number;
  readonly leaderboardTrialsPerTask: typeof TERMINAL_BENCH_21_LEADERBOARD_TRIALS_PER_TASK;
}

export interface RunLockResult {
  readonly draft: DraftDocument;
  readonly runSha256: string;
  readonly closeAt: string;
  readonly runtimeMethod?: InspectRuntimeMethodDisclosure;
  /** Present exactly when the caller acknowledged it, which is exactly when the seal carries it. */
  readonly sampleSizeAdvisory?: SampleSizeAdvisory;
  /** Present exactly when the Benchmark is the official Terminal-Bench 2.1 slate. */
  readonly harborRun?: HarborRunRequirements;
}

/** `undefined` for any Benchmark that is not the official slate, or whose slate extension does not
 * name its dataset: a dataset argument is never guessed. */
function harborRunRequirements(benchmark: BenchmarkRecord, replicates: number): HarborRunRequirements | undefined {
  if (!carriesOfficialTerminalBench21Slate(benchmark)) return undefined;
  const slate = (benchmark as unknown as Readonly<Record<string, Readonly<Record<string, unknown>>>>)[
    TERMINAL_BENCH_21_OFFICIAL_SLATE_EXTENSION
  ]!;
  const { datasetId, datasetRevision } = slate;
  if (typeof datasetId !== "string" || typeof datasetRevision !== "string") return undefined;
  return {
    harness: "harbor",
    versions: HARBOR_RUN_IMPORT_VERSIONS,
    maxRetries: 0,
    dataset: `${datasetId}@${datasetRevision}`,
    attemptsPerTask: replicates,
    leaderboardTrialsPerTask: TERMINAL_BENCH_21_LEADERBOARD_TRIALS_PER_TASK,
  };
}

/**
 * The requirements a lock of this draft would return, so an operator surface can state the
 * replicate count's consequence BEFORE the irreversible seal. `undefined` for a draft with no
 * benchmark or one that is not on the official slate, on the same terms as
 * `draftSampleSizeAdvisory` below: `runLock` stays the one place that says why a lock cannot happen.
 */
export function draftHarborRunRequirements(workspaceDir: string, draftId: string): HarborRunRequirements | undefined {
  const document = readDraftDocument(workspaceDir, draftId);
  if (document.spec.taskSet.kind !== "benchmark") return undefined;
  return harborRunRequirements(
    parseBenchmark(getSealedBytes(workspaceDir, document.spec.taskSet.benchmarkSha256)),
    document.spec.replicates,
  );
}

/**
 * Whether this draft's run is brought, so `lock` takes it without a quote (DR-2026-10-06,
 * decision 4).
 *
 * `lock` comes before the run, so it cannot see the import that brings it. It reads the binding
 * instead: a draft `method terminal-bench-2.1` bound to the official slate, with no evaluation
 * runtime, is the claimant path, and its results arrive through `run import --from harbor`, the
 * one import that slate accepts (`run-import.ts`). A draft that binds a runtime, or that is on any
 * other Benchmark, is a run on a venue Colophon controls, and `lock` still takes it only quoted.
 */
function isBroughtRunDraft(workspaceDir: string, document: DraftDocument): boolean {
  if (document.spec.evaluationRuntime !== undefined || document.spec.taskSet.kind !== "benchmark") return false;
  return carriesOfficialTerminalBench21Slate(
    parseBenchmark(getSealedBytes(workspaceDir, document.spec.taskSet.benchmarkSha256)),
  );
}

/**
 * The RunState `quote` writes (`run-quote.ts`), without the quote. The owner is the same
 * workspace key, so the Run this lock seals is byte-identical to a quoted lock's; the publication
 * state is the same. A RunState that an edit-invalidated quote left behind keeps only its
 * publication state, as a re-quote keeps it, and none of its quote.
 */
function unquotedRunState(workspaceDir: string, draftId: string, document: DraftDocument): RunState {
  const owner = loadOrCreateReportSigningKey(workspaceDir).keyId;
  const previousPublication = readRunState(workspaceDir, draftId)?.publication;
  return {
    draftId,
    specSha256: specDigest(document.spec),
    owner,
    publication: previousPublication === undefined
      ? createPublicationState({ agentKeyRef: owner })
      : { ...previousPublication, source: { ...previousPublication.source, agentKeyRef: owner } },
  };
}

/**
 * The advisory a lock of this draft would print and seal (issue #2978), so an operator surface can
 * show the width BEFORE the irreversible seal and `runLock` can seal the same numbers afterwards.
 *
 * `undefined` for a draft no lock could seal right now: not quoted (and not a brought run, which
 * locks unquoted), or carrying no benchmark, so there is no item count and therefore no n.
 * Returning `undefined` rather than refusing keeps this a pure advisory: the caller gating on it
 * does not have to restate the lock's own preconditions, and `runLock` stays the one place that
 * says why a lock cannot happen.
 */
export function draftSampleSizeAdvisory(
  workspaceDir: string,
  draftId: string,
): SampleSizeAdvisory | undefined {
  const document = readDraftDocument(workspaceDir, draftId);
  const lockable = document.state === "quoted"
    || (document.state === "draft" && isBroughtRunDraft(workspaceDir, document));
  if (!lockable || document.spec.taskSet.kind !== "benchmark") return undefined;
  const benchmark = parseBenchmark(getSealedBytes(workspaceDir, document.spec.taskSet.benchmarkSha256));
  if (benchmark.items.length < 1) return undefined;
  return sampleSizeAdvisory({
    items: benchmark.items.length,
    replicates: document.spec.replicates,
    declaredAnalyses: declaredAnalyses(document.spec),
  });
}

/**
 * The draft's declared analysis-plan entries, primary first — the same order `buildAnalysisPlan`
 * seals them in. Read only so the advisory can name the readouts its width does not bound
 * (issue #3832); it never reaches the sealed extension.
 */
function declaredAnalyses(spec: DraftDocument["spec"]): readonly DeclaredAnalysis[] {
  return [...(spec.analysis === undefined ? [] : [spec.analysis]), ...(spec.additionalAnalyses ?? [])];
}

function computeCloseAt(at: string, closeAfterMs: number): string {
  return new Date(Date.parse(at) + closeAfterMs).toISOString();
}

export function runLock(context: OperationContext, input: RunLockInput): OperationResult<RunLockResult> {
  const at = context.clock();
  const clockedContext: OperationContext = { ...context, clock: () => at };

  return operate({
    context: clockedContext,
    action: "lock",
    subject: input.draftId,
    inputs: input,
    run: () => {
      const document = readDraftDocument(clockedContext.workspaceDir, input.draftId);
      const unquoted = document.state === "draft" && isBroughtRunDraft(clockedContext.workspaceDir, document);
      if (document.state !== "quoted" && !unquoted) {
        refuse(
          "illegal-transition",
          `drafts.${input.draftId}.state`,
          `draft ${input.draftId} is in state "${document.state}" — only a quoted draft can be locked`,
        );
      }
      const resolvedAssurance = resolveAssurance(document.spec.assurance);
      const runtimeMethod = inspectRuntimeMethodForBinding(
        clockedContext.workspaceDir,
        document.spec.evaluationRuntime,
        resolvedAssurance,
      );

      // Written only with the seal below, so a refusal before it leaves no RunState behind.
      const runState = unquoted
        ? unquotedRunState(clockedContext.workspaceDir, input.draftId, document)
        : requireRunState(clockedContext.workspaceDir, input.draftId);
      const currentSpecSha256 = specDigest(document.spec);
      if (runState.specSha256 !== currentSpecSha256) {
        refuse(
          "conflict",
          `drafts.${input.draftId}.spec`,
          "quote invalidated by edit — re-quote",
        );
      }
      if (isHarborCompatibleEvaluationRuntime(document.spec.evaluationRuntime)) {
        const harborSelection = HarborSelectionManifestSchema.parse(
          JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(getSealedBytes(clockedContext.workspaceDir, document.spec.evaluationRuntime.selectionManifestSha256))),
        );
        const suite = suiteSelectionFromHarbor(harborSelection);
        // Select seals replicates into the suite; the draft spec stays patchable until lock, so a
        // post-select `replicates: 1` would otherwise lock and quote as protocol-conforming k=5.
        if (suite !== undefined && document.spec.replicates !== suite.replicates) {
          refuse(
            "conflict",
            `drafts.${input.draftId}.spec.replicates`,
            `Terminal-Bench 2.1 sealed replicates ${suite.replicates} at select; the draft now says ${document.spec.replicates} — re-run "runtime terminal-bench-2-1 select"`,
          );
        }
        if (suite?.coverage === "full" && runState.suiteQuote === undefined) {
          refuse(
            "conflict",
            `runs.${input.draftId}.suiteQuote`,
            `full-suite ${suiteProtocolDisplayName(suite.protocol)} lock requires a quote that recorded comparability bits`,
          );
        }
      }
      if (document.spec.evaluationRuntime?.adapterId === "swebench-harness") {
        const verified = SwebenchVerifiedSelectionManifestSchema.parse(
          JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(getSealedBytes(clockedContext.workspaceDir, document.spec.evaluationRuntime.selectionManifestSha256))),
        );
        if (verified.coverage === "full" && runState.suiteQuote === undefined) {
          refuse(
            "conflict",
            `runs.${input.draftId}.suiteQuote`,
            "full-suite SWE-bench Verified lock requires a quote that recorded comparability bits",
          );
        }
      }
      if (document.spec.evaluationRuntime?.adapterId === "archipelago") {
        const apex = ApexAgentsSelectionManifestSchema.parse(
          JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(getSealedBytes(clockedContext.workspaceDir, document.spec.evaluationRuntime.selectionManifestSha256))),
        );
        if (apex.coverage === "full" && runState.suiteQuote === undefined) {
          refuse(
            "conflict",
            `runs.${input.draftId}.suiteQuote`,
            "full-suite APEX-Agents lock requires a quote that recorded comparability bits",
          );
        }
      }
      if (document.spec.evaluationRuntime?.adapterId === APEX_SWE_DEV_ADAPTER_ID) {
        const apex = ApexSweDevSelectionManifestSchema.parse(
          JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(getSealedBytes(clockedContext.workspaceDir, document.spec.evaluationRuntime.selectionManifestSha256))),
        );
        // Select seals replicates into the suite; the draft spec stays patchable until lock, so a
        // post-select `replicates: 5` would otherwise lock and quote as protocol-conforming k=1.
        if (document.spec.replicates !== apex.suite.replicates) {
          refuse(
            "conflict",
            `drafts.${input.draftId}.spec.replicates`,
            `APEX-SWE-dev sealed replicates ${apex.suite.replicates} at select; the draft now says ${document.spec.replicates} — re-run "runtime apex-swe-dev select"`,
          );
        }
        if (apex.coverage === "full" && runState.suiteQuote === undefined) {
          refuse(
            "conflict",
            `runs.${input.draftId}.suiteQuote`,
            "full-suite APEX-SWE-dev lock requires a quote that recorded comparability bits",
          );
        }
      }
      if (document.spec.evaluationRuntime?.adapterId === "inspect") {
        const inspectSuite = readInspectEvalSelectionManifest(
          clockedContext.workspaceDir,
          document.spec.evaluationRuntime.selectionManifestSha256,
        );
        if (inspectSuite?.coverage === "full" && runState.suiteQuote === undefined) {
          refuse(
            "conflict",
            `runs.${input.draftId}.suiteQuote`,
            "full-suite Inspect eval lock requires a quote that recorded comparability bits",
          );
        }
      }

      const unreadyAgent = context.runtimeHost?.assessAgentReadiness(
        document.spec.arms.map((arm) => ({ armId: arm.armId, pinning: arm.pinning })),
      ).find((finding) => !finding.ready);
      if (unreadyAgent !== undefined) {
        refuse(
          "venue-unavailable",
          `arms.${unreadyAgent.armId}.pinning`,
          `${unreadyAgent.detail}${unreadyAgent.remediation === undefined ? "" : ` ${unreadyAgent.remediation}`}`,
        );
      }

      const closeAt = computeCloseAt(at, document.spec.policy.closeAfterMs);
      const compiled = compileDraft({
        workspaceDir: clockedContext.workspaceDir,
        draft: document,
        owner: runState.owner,
        closeAt,
      });

      // Launch and the public checker derive the strategy from policy.evaluation alone.
      // The Run stores independence and verdictRule elsewhere, so either can change the
      // draft's strategy without changing the one a reader will derive after lock.
      if (
        runtimeMethod !== undefined
        && deriveInspectEvaluationStrategy(resolvedAssurance)
          !== deriveInspectEvaluationStrategy(compiled.plannedRun.record.policy.evaluation)
      ) {
        refuse(
          "validation",
          "spec.assurance",
          "This Inspect draft requires separate log verification, but the locked run would use the embedded scorer. "
            + "Set assurance.overrides.distinctEvaluator to true and quote again.",
        );
      }

      const runWithPublicationAuthorization = withRunPublicationExtension(
        compiled.plannedRun.record as unknown as Record<string, unknown>,
        {
          registrationArtifacts: [...runtimeRegistrationArtifacts(clockedContext.workspaceDir, document.spec.evaluationRuntime)],
        },
      );
      // Declared anchoring intent (anchor-evidence design §7.3), sealed ONLY when the draft
      // declares it. A draft that declares nothing produces byte-identical Run records to the
      // ones this operation produced before the extension existed: the record object is not
      // touched at all, rather than extended with an empty declaration. Intent is the draft's own
      // statement, never derived from workspace configuration — deriving it would make the sealed
      // bytes depend on the machine that produced them.
      const declaredProviders = document.spec.anchoring?.declaredProviders;
      const runWithDeclaredIntent = declaredProviders === undefined
        ? runWithPublicationAuthorization
        : withRunAnchorIntentExtension(runWithPublicationAuthorization, {
          providers: [...new Set(declaredProviders)].sort(),
        });
      // Declared task-selection provenance (#2980), sealed on exactly the same terms as the
      // anchoring intent above: only when the draft declares it, so a draft that declares nothing
      // produces byte-identical Run records to the ones this operation produced before the
      // extension existed. Sealing is what makes the answer unforgeable after the lock; the cold
      // verifier separately refuses a declaration the Benchmark and Run records contradict.
      const declaredTaskSelection = document.spec.taskSelection;
      const runWithTaskSelection = declaredTaskSelection === undefined
        ? runWithDeclaredIntent
        : withRunTaskSelectionExtension(runWithDeclaredIntent, { mode: declaredTaskSelection });
      // The beacon source this run will bind to (#3426), sealed on exactly the same terms. Naming
      // it here — before any admissible beacon value exists — is what leaves `bind` no source to
      // choose: with the round already determined by `(source, sealedAt)` (#3322), a sealed source
      // determines the beacon outright. Declaring nothing stays legal and seals byte-identical
      // bytes; it just leaves the choice where PR #3375 found it, and the report face says so.
      const declaredBeaconSource = document.spec.beaconSource;
      const runWithBeaconSource = declaredBeaconSource === undefined
        ? runWithTaskSelection
        : withRunBeaconSourceExtension(runWithTaskSelection, { source: declaredBeaconSource });
      // Check the declaration against the records BEFORE the irreversible seal, using the exact
      // rule the cold verifier applies afterwards. Left to publish time, a contradiction would
      // surface only once the run had been locked, executed, reported, and materialized -- a
      // bundle the workspace can never verify, and no way back. Same rule, earlier and cheaper.
      // Computed from the benchmark this lock just compiled, so the sealed width can never describe
      // a different plan than the one being sealed. Sealed only on acknowledgement: n and the width
      // are both derivable from the plan, and the fact worth recording is that the operator saw the
      // width before the seal and locked at this n regardless.
      // An itemless benchmark has no n and therefore no width. It cannot reach a lock through any
      // shipped path, but guarding here keeps that a missing advisory rather than an untyped throw
      // out of the arithmetic, one line before the irreversible seal.
      const advisory = compiled.benchmarkRecord.items.length < 1
        ? undefined
        : sampleSizeAdvisory({
          items: compiled.benchmarkRecord.items.length,
          replicates: document.spec.replicates,
          declaredAnalyses: declaredAnalyses(document.spec),
        });
      const runWithSampleSizeAdvisory = input.acknowledgedSampleSizeAdvisory !== true || advisory === undefined
        ? runWithBeaconSource
        : withRunSampleSizeAdvisoryExtension(runWithBeaconSource, {
          n: advisory.n,
          expectedIntervalWidth: advisory.expectedIntervalWidth,
        });
      const sealed = sealRun(runWithSampleSizeAdvisory);
      if (declaredTaskSelection !== undefined) {
        // Judged on the exact bytes just sealed, so the rule cannot be shown a different Run from
        // the one that gets stored. This is the only refusal after `sealRun`, and it is safe there
        // because sealing is pure — the first side effect is the `putSealedBytes` below.
        const contradiction = taskSelectionContradiction({
          benchmarkRecord: compiled.benchmarkRecord,
          runRecord: parseRun(sealed.bytes),
        });
        if (contradiction !== undefined) refuse("validation", "spec.taskSelection", contradiction);
      }
      const runSha256 = putSealedBytes(clockedContext.workspaceDir, sealed.bytes);
      recordWorkspaceAuthorship({
        workspaceDir: clockedContext.workspaceDir,
        recordSha256: runSha256,
        recordKind: RUN_RECORD_KIND,
        authoredAt: at,
      });

      const transitioned = transition(document.state, "lock");
      if (!transitioned.ok) {
        // Unreachable given the state guard above — kept so a future TRANSITIONS edit fails
        // loud here instead of silently locking a state the table no longer permits.
        refuse("illegal-transition", `drafts.${input.draftId}.state`, transitioned.error.detail);
      }

      writeRunState(clockedContext.workspaceDir, input.draftId, {
        ...runState,
        runSha256,
        closeAt,
        lockedAt: at,
      });

      const draft: DraftDocument = { ...document, state: transitioned.state, updatedAt: at };
      atomicWriteFileSync(draftPath(clockedContext.workspaceDir, input.draftId), JSON.stringify(draft, null, 2));

      const harborRun = harborRunRequirements(compiled.benchmarkRecord, document.spec.replicates);
      return {
        draft,
        runSha256,
        closeAt,
        ...(runtimeMethod === undefined ? {} : { runtimeMethod }),
        ...(input.acknowledgedSampleSizeAdvisory === true && advisory !== undefined
          ? { sampleSizeAdvisory: advisory }
          : {}),
        ...(harborRun === undefined ? {} : { harborRun }),
      };
    },
  });
}
