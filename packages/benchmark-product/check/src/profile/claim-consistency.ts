import { BENCHMARKING_METHOD_IDS, type BenchmarkRecord, type MatrixRecord, type ReportRecord, type RunRecord } from "@jinn-network/benchmarking-records";
import { canonicalJsonBytes } from "@jinn-network/trust-core";
import { refuse } from "./errors.js";
import { buildClaimPackage, type BuildClaimPackageInput, type ClaimPackage } from "./claim.js";
import type { ClaimAnchor } from "./anchor-claims.js";
import type { ClaimDisclosureSection } from "./disclosure.js";
import type { ClaimExternalImportSection } from "./external-import.js";
import { EXTERNAL_IMPORT_CAPABILITY, OWNER_CONTROLLED_PUBLICATION_CAPABILITY, TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY } from "../capabilities.js";
import { OWNER_CONTROLLED_PUBLICATION_LIMIT, assertOwnerControlledPublicationLimitations } from "./owner-controlled-publication.js";
import { TERMINAL_BENCH_21_COMPARABILITY_LIMIT, assertTerminalBench21ComparabilityLimitations, deriveClaimTerminalBench21Comparability } from "./terminal-bench-2-1-comparability.js";
import { buildLocalVenueHonesty, localVenueLimitsForRun } from "./run-results.js";
import { previewDisclosureSummaryLine } from "./preview-log.js";
import { venueIsolationPostureForPolicy } from "./isolation.js";
import { binaryInstrumentReportLimitations } from "./binary-qualification.js";
import { matchesEarlierDeepSweLimitations, SUITE_LIMITATION_SENTENCES, type SuiteComparability } from "./suite-comparability.js";

/** Mirrors `benchmark-product/core/src/verification/claim-consistency.ts`'s own (unexported)
 * copy of this exact string. Not imported from core: this package cannot take a package edge
 * on core, and core already depends on this package. The two copies must stay byte-identical. */
const PAIRED_ESTIMATE_LIMITATION =
  "This method estimates an effect; it does not gate one — no verdict, threshold, or selection was registered.";

export interface ClaimRecordIdentities { readonly benchmarkSha256: string; readonly runSha256: string; readonly matrixSha256: string; readonly reportSha256: string | undefined; readonly reportEnvelopeSha256: string; }
const equal = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index]);
/** The path of the first field that actually differs, or `undefined` when the two values are
 * equal — equal leaves must report NO difference, or the object branch returns on its first key
 * and every mismatch names the first key in sorted order instead of the edited field. Single
 * implementation: product core imports this helper rather than keeping a second copy. */
export function firstDifference(actual: unknown, expected: unknown, path = "claim"): string | undefined {
  // Never hand `undefined` to canonicalJsonBytes: it is deliberately not a JSON value, and a
  // field carried by one side alone is itself the first difference.
  if (actual === undefined || expected === undefined) return actual === expected ? undefined : path;
  if (equal(canonicalJsonBytes(actual), canonicalJsonBytes(expected))) return undefined;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object" || Array.isArray(actual) !== Array.isArray(expected)) return path;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return path;
    for (const [index, value] of actual.entries()) {
      const nested = firstDifference(value, expected[index], `${path}.${index}`);
      if (nested !== undefined) return nested;
    }
    return path;
  }
  for (const key of [...new Set([...Object.keys(actual as object), ...Object.keys(expected as object)])].sort()) {
    const nested = firstDifference((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], path === "claim" ? key : `${path}.${key}`);
    if (nested !== undefined) return nested;
  }
  return path;
}

export function assertClaimConsistency(input: { readonly claim: ClaimPackage; readonly identities: ClaimRecordIdentities; readonly benchmarkRecord: BenchmarkRecord; readonly runRecord: RunRecord; readonly matrixRecord: MatrixRecord; readonly reportRecord: ReportRecord; readonly draftId: string; readonly assurancePreset: string; readonly additionalLimitations?: readonly string[]; readonly rehearsal?: { readonly previewCount: number; readonly timestamps: readonly string[] }; /** anchor-evidence §7.4: the anchors section re-derived from the carried AnchorEvidence bytes, never read from the claim under test. */ readonly anchors?: readonly ClaimAnchor[]; /** issue #3403: the capability vector a composed bundle's manifest declares, so the rebuilt claim is the composed generation's, with the id, check list, and reader line that vector derives. Read from the BUNDLE, never from the claim under test — that is what makes a section the vector does not declare a difference rather than a tautology. */ readonly composedCapabilities?: BuildClaimPackageInput["composedCapabilities"]; /** disclosure-specification-record design §7 step 10: the disclosure section re-derived from the carried record's own bytes, never read from the claim under test. */ readonly disclosure?: ClaimDisclosureSection; /** issue #3417: the external-import section re-derived from the authenticated marker, never read from the claim under test. */ readonly externalImport?: ClaimExternalImportSection; /** issues #4759, #4761, #4762: the suite comparability and the limitation sentence it selects, re-derived from the carried selection bytes, the Run, the Matrix and the carried evidence, never read from the claim under test. Supplied exactly when the vector declares `suite-comparability`. */ readonly suite?: { readonly comparability: SuiteComparability; readonly limitation: string | undefined }; }): void {
  const { claim, identities, benchmarkRecord, runRecord, matrixRecord, reportRecord } = input;
  if (identities.reportSha256 === undefined) refuse("record-integrity", "claim-consistency", "verified Report identity is absent");
  const plan = runRecord.analysisPlan?.find((entry) => entry.method === reportRecord.method.id && entry.version === reportRecord.method.version);
  const verdictRule = (plan?.parameters as { verdictRule?: unknown } | undefined)?.verdictRule;
  const minVerdicts = runRecord.policy.evaluation.minVerdicts;
  const distinctEvaluator = runRecord.policy.evaluation.distinctEvaluator;
  if ((verdictRule !== "sole" && verdictRule !== "majority" && verdictRule !== "unanimous") || minVerdicts === undefined || distinctEvaluator === undefined) refuse("record-integrity", "claim-consistency", "sealed Run carries no complete supported evaluation assurance primitives");
  // Presence, not emptiness: an empty section belongs to the anchored closure's declared-but-absent
  // bundle, and an omitted one to every unanchored bundle.
  const anchors = input.anchors;
  const imported = input.composedCapabilities?.includes(EXTERNAL_IMPORT_CAPABILITY) === true;
  // issue #3401: the sixth venue sentence and its section, rebuilt from the declared vector.
  const ownerControlledPublication = input.composedCapabilities?.includes(OWNER_CONTROLLED_PUBLICATION_CAPABILITY) === true;
  // The comparability section, rebuilt from the bundle's own Benchmark and import marker and never
  // from the claim under test. Deriving it is what holds the Benchmark to the pinned official
  // slate: an extension off the pin, a Task digest off the pin, or an import that does not name
  // Harbor refuses here, before the claim is compared.
  const comparability = input.composedCapabilities?.includes(TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY) === true
    ? deriveClaimTerminalBench21Comparability({ benchmarkRecord, importSourceHarness: input.externalImport?.source.harness })
    : undefined;
  const expected = buildClaimPackage({ draftId: input.draftId, benchmarkSha256: identities.benchmarkSha256, runRecord, runSha256: identities.runSha256, matrixRecord, matrixSha256: identities.matrixSha256, reportRecord, reportSha256: identities.reportSha256, reportEnvelopeSha256: identities.reportEnvelopeSha256, venueHonesty: buildLocalVenueHonesty(matrixRecord.cells, runRecord, anchors ?? [], undefined, imported, ownerControlledPublication), verificationCommandVerb: "bundle verify", assurance: { preset: input.assurancePreset, resolved: { independence: runRecord.policy.independence, minVerdicts, distinctEvaluator, verdictRule } }, ...(input.rehearsal === undefined ? {} : { previewDisclosure: input.rehearsal }), ...(anchors === undefined ? {} : { anchors }), ...(input.composedCapabilities === undefined ? {} : { composedCapabilities: input.composedCapabilities }), ...(input.disclosure === undefined ? {} : { disclosure: input.disclosure }), ...(input.externalImport === undefined ? {} : { externalImport: input.externalImport }), ...(ownerControlledPublication ? { ownerControlledPublication: OWNER_CONTROLLED_PUBLICATION_LIMIT } : {}), ...(comparability === undefined ? {} : { terminalBench21Comparability: comparability }), ...(input.suite === undefined ? {} : { suiteComparability: input.suite.comparability }) });
  if (!equal(canonicalJsonBytes(claim), canonicalJsonBytes(expected))) refuse("record-integrity", "claim-consistency", `claim package ${firstDifference(claim, expected) ?? "claim"} is not the exact projection of verified facts`);
  const rehearsalLine = input.rehearsal === undefined ? undefined : previewDisclosureSummaryLine(input.rehearsal);
  const binaryLimitations = reportRecord.method.id === BENCHMARKING_METHOD_IDS.binaryInstrument
    ? binaryInstrumentReportLimitations((plan?.parameters ?? {}) as Readonly<Record<string, unknown>>)
    : [];
  // paired-majority-delta@1 carries the same PAIRED_ESTIMATE_LIMITATION as paired-delta@1
  // (coordinator ruling, packet #2837) -- mirrors core's `verification/claim-consistency.ts`
  // method-conditional exactly, so the portable rebuild agrees with what `report` sealed.
  // Computed from `reportRecord.method.id` directly (like this file's own `binaryLimitations`)
  // rather than threaded through `input.additionalLimitations`.
  const pairedEstimateLimitation =
    reportRecord.method.id === BENCHMARKING_METHOD_IDS.pairedDelta
    || reportRecord.method.id === BENCHMARKING_METHOD_IDS.pairedMajorityDelta
      ? [PAIRED_ESTIMATE_LIMITATION]
      : [];
  const venueLimits = localVenueLimitsForRun(runRecord, imported, ownerControlledPublication);
  // The suite sentence's slot: after the binary-instrument lines, before the comparability line.
  // Mirrors where core's `report` seals it.
  const suiteLimitations = input.suite?.limitation === undefined ? [] : [input.suite.limitation];
  // The comparability sentence's slot: after the suite sentence, before the paired-estimate line.
  const beforeComparability = [...venueLimits, ...(input.additionalLimitations ?? []), ...binaryLimitations, ...suiteLimitations];
  const expectedLimitations = [
    ...beforeComparability,
    ...(comparability === undefined ? [] : [TERMINAL_BENCH_21_COMPARABILITY_LIMIT]),
    ...pairedEstimateLimitation,
    ...(rehearsalLine === undefined ? [] : [rehearsalLine]),
  ];
  assertOwnerControlledPublicationLimitations({ reportLimitations: reportRecord.limitations ?? [], venueLimits, declared: ownerControlledPublication });
  // The whole-list compare below runs only under its gate, so the capability settles its own
  // sentence on every bundle: once and in its slot when declared, nowhere when not.
  assertTerminalBench21ComparabilityLimitations({ reportLimitations: reportRecord.limitations ?? [], precedingLimitations: beforeComparability, declared: comparability !== undefined });
  const posture = venueIsolationPostureForPolicy(runRecord.policy.submissionBaseline?.isolationPolicy);
  // The gate itself is UNCHANGED by the paired-estimate addition (still isolation posture,
  // caller-supplied additionalLimitations, or the existing binary-instrument arm). Deliberately
  // not widened to `|| pairedEstimateLimitation.length > 0` -- core left that gate unchanged so
  // this addition is not responsible for surfacing an unrelated pre-existing gap. For flagship
  // oci-container runs, `posture.inventory.length > 1` already activates the gate; folding the
  // line into `expectedLimitations` is what makes expected match the sealed Report.
  // A suite sentence is a fact the claim re-derives, so a Report carrying one where no suite is
  // declared states a suite fact nothing checked. With the suite declared, the whole-list compare
  // below runs and holds the re-derived sentence, or its absence, to its slot.
  if (input.suite === undefined && (reportRecord.limitations ?? []).some((line) => SUITE_LIMITATION_SENTENCES.includes(line))) refuse("record-integrity", "claim-consistency", "Report limitations carry an official-suite sentence, but the bundle declares no suite-comparability");
  if (
    (posture.inventory.length > 1 || (input.additionalLimitations?.length ?? 0) > 0 || binaryLimitations.length > 0 || input.suite !== undefined)
    && !equal(canonicalJsonBytes(reportRecord.limitations ?? []), canonicalJsonBytes(expectedLimitations))
    && !matchesEarlierDeepSweLimitations(reportRecord.limitations ?? [], expectedLimitations)
  ) refuse("record-integrity", "claim-consistency", "Report limitations are not the exact disclosure derived from the sealed Run and rehearsal history");
  if (rehearsalLine === undefined ? (reportRecord.limitations ?? []).some((line) => line.includes("disposable preview rehearsal(s)")) : !(reportRecord.limitations ?? []).includes(rehearsalLine)) refuse("record-integrity", "claim-consistency", "claim rehearsal and verified Report disclosure disagree");
}
