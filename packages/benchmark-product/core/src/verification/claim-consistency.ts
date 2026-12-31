import { BENCHMARKING_METHOD_IDS, type BenchmarkRecord, type MatrixRecord, type ReportRecord, type RunRecord } from "@jinn-network/benchmarking-records";
import {
  OWNER_CONTROLLED_PUBLICATION_LIMIT,
  TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY,
  TERMINAL_BENCH_21_COMPARABILITY_LIMIT,
  assertOwnerControlledPublicationLimitations,
  assertTerminalBench21ComparabilityLimitations,
  deriveClaimTerminalBench21Comparability,
  firstDifference,
  matchesEarlierDeepSweLimitations,
  type ClaimAnchor,
  type ClaimDisclosureSection,
  type ClaimExternalImportSection,
} from "@colophon-claims/check";
import { canonicalJsonBytes } from "@jinn-network/trust-core";
import { refuse } from "../errors.js";
import { buildLocalVenueHonesty, localVenueLimitsForRun } from "../operations/run-results.js";
import { buildClaimPackage, type BuildClaimPackageInput, type ClaimPackage } from "../report/claim.js";
import { binaryInstrumentReportLimitations } from "../run/binary-instrument-profile.js";
import { previewDisclosureSummaryLine } from "../run/preview-log.js";
import { venueIsolationPostureForPolicy } from "../venue/isolation.js";
import { EXTERNAL_IMPORT_CAPABILITY, OWNER_CONTROLLED_PUBLICATION_CAPABILITY } from "@colophon-claims/check";

/** Mirrors `operations/report.ts`'s own (unexported) copy of this exact string -- see the comment
 * at its use below. Not shared via export: `operations/publication-report.ts` already carries its
 * own independent copy too, and this module follows that established precedent rather than
 * introducing a new shared export for one string. */
const PAIRED_ESTIMATE_LIMITATION =
  "This method estimates an effect; it does not gate one — no verdict, threshold, or selection was registered.";

export interface ClaimRecordIdentities {
  readonly benchmarkSha256: string;
  readonly runSha256: string;
  readonly matrixSha256: string;
  readonly reportSha256: string | undefined;
  readonly reportEnvelopeSha256: string;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** One complete claim projection shared by workspace verify, publish preflight, and portable
 * verify. Every claim field is either re-derived from sealed records, fixed product truth, or an
 * explicitly supplied product fact that is independently cross-linked to the signed Report. */
export function assertClaimConsistency(input: {
  readonly claim: ClaimPackage;
  readonly identities: ClaimRecordIdentities;
  readonly benchmarkRecord: BenchmarkRecord;
  readonly runRecord: RunRecord;
  readonly matrixRecord: MatrixRecord;
  readonly reportRecord: ReportRecord;
  readonly draftId: string;
  readonly assurancePreset: string;
  /** Product-private disclosures whose applicability is proven by evidence outside the frozen
   * Run schema (for example, the bundled Inspect task/selection closure). */
  readonly additionalLimitations?: readonly string[];
  readonly rehearsal?: { readonly previewCount: number; readonly timestamps: readonly string[] };
  /** anchor-evidence §7.4: the anchors section re-derived from the AnchorEvidence bytes this
   * verification path authenticated, never read out of the claim being checked. Empty rebuilds the
   * unanchored claim, so a stored claim asserting an anchor nobody carries fails here. */
  readonly anchors?: readonly ClaimAnchor[];
  /** issue #3403: the capability vector of the composed bundle this claim is for, so the rebuilt
   * claim is the composed generation's, with the id, check list, and reader line that vector
   * derives. Derived from the run's own facts, never read from the claim under test — that is what
   * makes a section the vector does not declare a difference rather than a tautology. */
  readonly composedCapabilities?: BuildClaimPackageInput["composedCapabilities"];
  /** disclosure-specification-record design §7 step 10 (issue #2839): the disclosure section
   * re-derived from the sealed record's own bytes, never read from the claim under test. */
  readonly disclosure?: ClaimDisclosureSection;
  /** issue #3417: the external-import section re-derived from the authenticated marker, never
   * read from the claim under test. */
  readonly externalImport?: ClaimExternalImportSection;
  readonly suiteComparability?: {
    readonly executionConformance: boolean;
    readonly coverage: "one_task" | "ten_task" | "full" | "custom";
    readonly leaderboardSubmitReady: boolean;
  };
}): void {
  const { claim, identities, benchmarkRecord, runRecord, matrixRecord, reportRecord } = input;
  if (identities.reportSha256 === undefined) {
    refuse("record-integrity", "claim-consistency", "verified Report identity is absent");
  }
  // The sealed plan may carry more than one entry (one per candidate method, P4b Task 5) — select
  // the entry matching the produced Report's method, not a fixed index.
  const matchingPlanEntry = runRecord.analysisPlan?.find(
    (entry) => entry.method === reportRecord.method.id && entry.version === reportRecord.method.version,
  );
  const verdictRule = (matchingPlanEntry?.parameters as { verdictRule?: unknown } | undefined)?.verdictRule;
  if (verdictRule !== "sole" && verdictRule !== "majority" && verdictRule !== "unanimous") {
    refuse("record-integrity", "claim-consistency", "sealed Run carries no supported verdictRule");
  }
  const minVerdicts = runRecord.policy.evaluation.minVerdicts;
  const distinctEvaluator = runRecord.policy.evaluation.distinctEvaluator;
  if (minVerdicts === undefined || distinctEvaluator === undefined) {
    refuse("record-integrity", "claim-consistency", "sealed Run carries no complete evaluation-assurance primitives");
  }
  const imported = input.composedCapabilities?.includes(EXTERNAL_IMPORT_CAPABILITY) === true;
  // issue #3401: the sixth venue sentence and its section, rebuilt from the declared vector.
  const ownerControlledPublication =
    input.composedCapabilities?.includes(OWNER_CONTROLLED_PUBLICATION_CAPABILITY) === true;
  // The comparability section, rebuilt from the run's own Benchmark and import marker and never from
  // the claim under test. Deriving it is what holds the Benchmark to the checker's pinned official
  // slate: an extension or a Task digest off the pin, or an import that does not name Harbor,
  // refuses here, before the claim is compared. Mirrors the checker's copy exactly.
  const comparability = input.composedCapabilities?.includes(TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY) === true
    ? deriveClaimTerminalBench21Comparability({
      benchmarkRecord,
      importSourceHarness: input.externalImport?.source.harness,
    })
    : undefined;
  const expected = buildClaimPackage({
    draftId: input.draftId,
    benchmarkSha256: identities.benchmarkSha256,
    runRecord,
    runSha256: identities.runSha256,
    matrixRecord,
    matrixSha256: identities.matrixSha256,
    reportRecord,
    reportSha256: identities.reportSha256,
    reportEnvelopeSha256: identities.reportEnvelopeSha256,
    venueHonesty: buildLocalVenueHonesty(
      matrixRecord.cells,
      runRecord,
      input.anchors ?? [],
      imported,
      ownerControlledPublication,
    ),
    verificationCommandVerb: "bundle verify",
    assurance: {
      preset: input.assurancePreset,
      resolved: {
        independence: runRecord.policy.independence,
        minVerdicts,
        distinctEvaluator,
        verdictRule,
      },
    },
    ...(input.rehearsal === undefined ? {} : { previewDisclosure: input.rehearsal }),
    ...(input.anchors === undefined ? {} : { anchors: input.anchors }),
    ...(input.composedCapabilities === undefined ? {} : { composedCapabilities: input.composedCapabilities }),
    ...(input.disclosure === undefined ? {} : { disclosure: input.disclosure }),
    ...(input.externalImport === undefined ? {} : { externalImport: input.externalImport }),
    ...(ownerControlledPublication ? { ownerControlledPublication: OWNER_CONTROLLED_PUBLICATION_LIMIT } : {}),
    ...(comparability === undefined ? {} : { terminalBench21Comparability: comparability }),
    ...(input.suiteComparability === undefined ? {} : { suiteComparability: input.suiteComparability }),
  });
  if (!bytesEqual(canonicalJsonBytes(claim), canonicalJsonBytes(expected))) {
    const field = firstDifference(claim, expected) ?? "claim";
    refuse(
      "record-integrity",
      "claim-consistency",
      `claim package ${field} is not the exact projection of the verified Benchmark, Run, Matrix, Report, and disclosed product facts`,
    );
  }

  const rehearsalLine = input.rehearsal === undefined ? undefined : previewDisclosureSummaryLine(input.rehearsal);
  const reportLimitations = reportRecord.limitations ?? [];
  const binaryLimitations = reportRecord.method.id === BENCHMARKING_METHOD_IDS.binaryInstrument
    ? binaryInstrumentReportLimitations((matchingPlanEntry?.parameters ?? {}) as Readonly<Record<string, unknown>>)
    : [];
  // paired-majority-delta@1 carries the same PAIRED_ESTIMATE_LIMITATION as paired-delta@1
  // (coordinator ruling, packet #2837) -- mirrors `operations/report.ts`'s own method-conditional
  // exactly, so the cold rebuild here agrees with what `report` actually sealed. Computed from
  // `reportRecord.method.id` directly (like the portable verifier's own `binaryLimitations`,
  // `check/src/profile/claim-consistency.ts`) rather than threaded through
  // `input.additionalLimitations`, since it depends on WHICH method produced this Report, not on
  // venue/suite facts shared across every Report a run carries.
  const pairedEstimateLimitation =
    reportRecord.method.id === BENCHMARKING_METHOD_IDS.pairedDelta
    || reportRecord.method.id === BENCHMARKING_METHOD_IDS.pairedMajorityDelta
      ? [PAIRED_ESTIMATE_LIMITATION]
      : [];
  const venueLimits = localVenueLimitsForRun(runRecord, imported, ownerControlledPublication);
  // The comparability sentence's slot: after the binary-instrument lines, before the
  // paired-estimate line. `operations/report.ts` seals it there, directly after any suite line.
  const beforeComparability = [...venueLimits, ...(input.additionalLimitations ?? []), ...binaryLimitations];
  const expectedLimitations = [
    ...beforeComparability,
    ...(comparability === undefined ? [] : [TERMINAL_BENCH_21_COMPARABILITY_LIMIT]),
    ...pairedEstimateLimitation,
    ...(rehearsalLine === undefined ? [] : [rehearsalLine]),
  ];
  assertOwnerControlledPublicationLimitations({
    reportLimitations,
    venueLimits,
    declared: ownerControlledPublication,
  });
  // The whole-list compare below runs only under its gate, so the capability settles its own
  // sentence on every Report: once and in its slot when declared, nowhere when not.
  assertTerminalBench21ComparabilityLimitations({
    reportLimitations,
    precedingLimitations: beforeComparability,
    declared: comparability !== undefined,
  });
  const isolationPosture = venueIsolationPostureForPolicy(
    runRecord.policy.submissionBaseline?.["isolationPolicy"],
  );
  // The gate itself is unchanged by the paired-estimate addition (still isolation posture,
  // caller-supplied additionalLimitations, or the binary-instrument arm). Deliberately not widened
  // to `|| pairedEstimateLimitation.length > 0`: doing so would surface the unrelated historical
  // single-isolation paired-delta fixture gap. Binary limitations are different: they are sealed
  // method facts and must always be checked for binary-instrument Reports.
  if (
    (
      isolationPosture.inventory.length > 1
      || (input.additionalLimitations?.length ?? 0) > 0
      || binaryLimitations.length > 0
    )
    && !bytesEqual(canonicalJsonBytes(reportLimitations), canonicalJsonBytes(expectedLimitations))
    && !matchesEarlierDeepSweLimitations(reportLimitations, expectedLimitations)
  ) {
    refuse(
      "record-integrity",
      "claim-consistency",
      "Report limitations are not the exact disclosure derived from the sealed Run and rehearsal history",
    );
  }
  if (rehearsalLine === undefined) {
    if (reportLimitations.some((line) => line.includes("disposable preview rehearsal(s)"))) {
      refuse("record-integrity", "claim-consistency", "Report discloses a rehearsal absent from the claim");
    }
  } else if (!reportLimitations.includes(rehearsalLine)) {
    refuse("record-integrity", "claim-consistency", "claim rehearsal is not disclosed by the verified Report");
  }
}
