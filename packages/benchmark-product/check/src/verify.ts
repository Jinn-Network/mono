import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { verifyReport } from "@jinn-network/benchmarking-aggregate";
import {
  verifyEvidenceNativePortableBundle,
  type EvidenceNativePortableBundleVerification,
  type EvidenceNativeSignatureVerificationInput,
} from "@jinn-network/benchmarking-evidence";
import { exportStaticBundle } from "@jinn-network/benchmarking-interop";
import {
  BENCHMARKING_METHOD_IDS,
  DISCLOSURE_SPECIFICATION_EXTENSION,
  ReportDisclosureExtensionSchema,
  cellIdempotencyKey,
  compareCodeUnitStrings,
  expectedCellSet,
  parseBenchmark,
  parseMatrix,
  parseReport,
  parseRun,
  readReportDisclosureExtension,
  readRunAnchorIntentExtension,
  readRunPublicationExtension,
} from "@jinn-network/benchmarking-records";
import { verifyMatrix, type InScopeCell, type InScopeVerdict } from "@jinn-network/benchmarking-run";
import {
  type AcceptedJudgeModelId,
  BINARY_JUDGMENT_INSTRUMENT_REQUIREMENT_KEY,
  BINARY_JUDGMENT_PROFILE_URI,
  BinaryJudgmentSnapshotProbeSchema,
  deriveEvaluationTask,
  parseBinaryJudgmentAnalysisContext,
  parseBinaryJudgmentInstrument,
  parseEvaluationSpec,
} from "@jinn-network/task-execution-profiles";
import { DeliveryRecordSchema, SubmissionRecordSchema, TaskSpecificationSchema } from "@jinn-network/task-execution-protocol";
import { canonicalJsonBytes, parseExactDsseEnvelope } from "@jinn-network/trust-core";
import { verifyEd25519Signature } from "@jinn-network/verify";
import { refuse } from "./profile/errors.js";
import {
  BINARY_QUALIFICATION_CLAIM_PACKAGE_SCHEMA_ID,
  ClaimPackageSchema,
  COMPOSED_CLAIM_PACKAGE_SCHEMA_ID,
  DISCLOSED_CLAIM_PACKAGE_SCHEMA_ID,
} from "./profile/claim.js";
import { buildMethodPortsFromResolver } from "./profile/ports.js";
import { didKeyFromEd25519PublicKey, verifySoleSignature } from "./profile/signing.js";
import { buildPublicReportTrustDeps } from "./profile/trust.js";
import { evidenceNativeBundleSigners, legacyBundleSigners, type PublicBundleSigner } from "./signers.js";
import { buildAssemblyPortsFromFacts, type AssemblyPublicKeyRecord } from "./profile/assembly-ports.js";
import {
  parseRunPinningEvidenceArtifact,
  pinningEvidenceFacts,
  type RunPinningEvidence,
} from "./profile/pinning-evidence.js";
import {
  parsePredictionSnapshotAdmissionReceipt,
  type LocalAdmissionReceiptFact,
} from "./profile/admission-receipts.js";
import { EVALUATOR_REQUIREMENT_KEY } from "./profile/venue.js";
import {
  INSPECT_SELECTION_CORRELATION_ROLE,
  InspectBinaryJudgeSelectionManifestSchema,
} from "./profile/binary-judge-manifest.js";
import {
  readOrderedVerdictMeasurements,
  readVerdictEnvelope,
  verdictKeyIdFromEd25519PublicKey,
} from "./profile/verdict.js";
import {
  INSPECT_EMBEDDED_EVALUATOR_ID,
  InspectCellSummarySchema,
  INSPECT_TASK_PROFILE_URI,
  projectInspectCellVerdict,
  type InspectCellSummary,
} from "./profile/artifacts.js";
import {
  InspectSelectionManifestSchema,
  isInspectMultiScorerSelection,
  type InspectArmConfiguration,
  type InspectSelectionManifest,
} from "./profile/inspect-manifest.js";
import {
  describeInspectRuntimeMethod,
  type InspectRuntimeMethodDisclosure,
} from "./profile/inspect-disclosure.js";
import {
  deriveInspectEvaluationStrategy,
  INSPECT_SEPARATE_ASSURANCE_LIMITATIONS,
  inspectLogVerifierMethod,
} from "./profile/inspect-assurance.js";
import { assertClaimConsistency } from "./profile/claim-consistency.js";
import {
  EXTERNAL_IMPORT_BUNDLE_MEMBER,
  assertExternalImport,
  deriveClaimExternalImport,
  parseExternalImportMarker,
  type ClaimExternalImportSection,
} from "./profile/external-import.js";
import { assertTaskSelectionConsistency, assertTaskSelectionDeclaration } from "./profile/task-selection.js";
import { assertTerminalBench21ComparabilityDeclaration } from "./profile/terminal-bench-2-1-comparability.js";
import {
  INSPECT_EVAL_IMPORTED_LOG_OUTPUT,
  assertInspectEvalTask,
  resolveCarriedSuite,
  type CarriedSuite,
} from "./profile/suite-evidence.js";
import { buildPublicAssets } from "./assets.js";
import { derivePublicComparison, type PublicComparisonView } from "./comparison.js";
import {
  verifyBundleSnapshot,
  type VerifiedBundleSnapshot,
  type VerifyBundleSnapshotDeps,
} from "./manifest.js";
import { BUNDLE_V5_FORMAT, BUNDLE_V8_FORMAT, BUNDLE_V10_FORMAT } from "./manifest.js";
import {
  LEGACY_ANCHOR_MEMBER_PATTERN,
  PUBLIC_BUNDLE_V4_FILES,
  legacyClosure,
  type LegacyBundleFormat,
} from "./legacy-closures.js";
import {
  ANCHORING_CAPABILITY,
  BINARY_QUALIFICATION_CAPABILITY,
  DISCLOSURE_SPECIFICATION_CAPABILITY,
  EXTERNAL_IMPORT_CAPABILITY,
  TASK_SELECTION_CAPABILITY,
  TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY,
  SUITE_COMPARABILITY_CAPABILITY,
  assertMemberClosure,
  composeClosure,
} from "./capabilities.js";
import {
  DISCLOSURE_SPECIFICATION_BUNDLE_ROLE,
  DisclosureProjectionError,
  assertDisclosureSpecification,
  deriveDisclosureSpecification,
  type ClaimDisclosureSection,
  type DisclosureSpecificationReport,
} from "./profile/disclosure.js";
import {
  evaluateIntegrityAnchors,
  type IntegrityAnchorsReport,
  type PublicBundleAnchorTrustMaterial,
} from "./anchor/check.js";
import { ClaimAnchorProjectionError, deriveClaimAnchors } from "./profile/anchor-claims.js";
import {
  verifyBinaryJudgmentAdmissionClosure,
  type AdmissionAuthorityRole,
  type AdmissionSha256,
  type VerifiedBinaryJudgmentAdmissionExclusion,
} from "./admission/verification.js";
import { readAdmissionVerdictEnvelope } from "./admission/result-evaluation.js";
import {
  BINARY_ITEM_BANK_INTAKE_EXTENSION,
  BinaryAdmissionIndexEntrySchema,
  BinaryItemBankEntrySchema,
  BinaryItemBankIntakeExtensionSchema,
  BinarySourceManifestEntrySchema,
  type BinaryItemBankEntry,
  type BinarySourceManifestEntry,
} from "./admission/intake.js";
import {
  BundleAssemblyCellSchema,
  BundleAssemblyHeaderSchema,
  BundleCancelMarkerSchema,
  BundleEvidenceCatalogSchema,
  BundleQualificationSchema,
  BundleTrustSchema,
  BundleV4EvidenceCatalogSchema,
  BundleV4TrustSchema,
  BundleVerdictCatalogSchema,
  type BundleAssemblyCell,
  type BundleAssemblyHeader,
  type BundleEvidenceCatalog,
  type BundleQualification,
  type BundleV4EvidenceRole,
} from "./schema.js";

export type PublicBundleVerificationCheck =
  | "manifest"
  | "evidence-closure"
  | "trust"
  | "matrix-rederivation"
  | "report-verification"
  | "claim-consistency"
  /** Present exactly when the declared format's closure carries anchors — the `carriesAnchors`
   * axis resolved beside the mandatory-member list (anchor-evidence design §8, §12) — and for no
   * other format. Deliberately not an enumeration: the last one went stale when `/10` joined the
   * anchored closures (#4406). */
  | "integrity-anchors"
  /** Present exactly when the declared format's closure carries a disclosure record —
   * `benchmark-product-public-bundle/8`, and a `/10` bundle whose vector declares
   * `disclosure-specification` (disclosure-specification-record design §7, issue #2839). Absence
   * means the closure carries no disclosure record, not that the format is older: a `/10` bundle
   * is numerically later than `/8` and carries one only if it says so. Runs last: the claim's
   * `disclosure` section is among the things it depends on having already been byte-compared. */
  | "disclosure-specification"
  /** Present exactly when the declared vector names `external-import` (issue #3417): the
   * bundle-visible marker, its dump digest, and the claim section projected from it. Runs after
   * `claim-consistency` so the section byte-compare has already run; this check authenticates the
   * marker and pairs it with the sealed Matrix's cell keys. */
  | "external-import";

interface ClassicPublicBundleVerificationFacts extends PublicBundleSignerDisclosure {
  readonly identity: string;
  readonly checks: readonly PublicBundleVerificationCheck[];
  readonly benchmarkSha256: string;
  readonly runSha256: string;
  readonly matrixSha256: string;
  readonly reportSha256: string;
  readonly reportEnvelopeSha256: string;
  readonly runtimeMethod?: InspectRuntimeMethodDisclosure;
  /** Present exactly when the closure carries anchors (`carriesAnchors`, the same predicate that
   * adds `integrity-anchors` to `checks`): every carried anchor's own outcome plus each
   * subject's context outcome (anchor-evidence design §8). Statuses are disclosed facts, not a
   * summary — nothing here is folded into a single verified badge. */
  readonly anchors?: IntegrityAnchorsReport;
  /** Present exactly for the disclosed closure (issue #2839, design §7 step 11): the sealed record's
   * identity and all six variables' statuses. Statuses are DISCLOSED FACTS, never folded into a
   * single badge and never counted — the same posture `anchors` takes, and for the same reason. */
  readonly disclosure?: DisclosureSpecificationReport;
  readonly qualification?: {
    readonly publicationGrade: boolean;
    readonly truthAdmission: "two-human-unanimous" | "operator-only" | "screened-operator-sampled";
    readonly candidateClasses: readonly string[];
    readonly strata: readonly string[];
    // A count that is a constant is not a count (spec §1.6 site 8): a literal here does not
    // refuse a run with a different arm count, it publishes a false one.
    readonly armCount: number;
    readonly itemCount: number;
    readonly exclusionCount: number;
  };
}

/**
 * A classic-lineage result. A pre-composition bundle encodes its capabilities in the choice of
 * format number; a composed one states them, so its result carries the declared vector — the one
 * input `summarizeVerificationOutcome` derives its denominator from. A discriminated union rather
 * than an optional member, so a `/10` result with no vector is unrepresentable.
 */
export type LegacyPublicBundleVerificationResult = ClassicPublicBundleVerificationFacts & (
  | { readonly format: LegacyBundleFormat | typeof BUNDLE_V8_FORMAT }
  | { readonly format: typeof BUNDLE_V10_FORMAT; readonly capabilities: readonly string[] }
);

/** Who signed the bundle, with the identifiers the human surface deliberately does not print. */
export interface PublicBundleSignerDisclosure {
  readonly signers?: readonly PublicBundleSigner[];
}

export type PublicBundleVerificationResult =
  | LegacyPublicBundleVerificationResult
  | (EvidenceNativePortableBundleVerification & PublicBundleSignerDisclosure);

export interface VerifyPublicBundleDeps extends VerifyBundleSnapshotDeps {
  /**
   * Trust material for the `integrity-anchors` check (anchor-evidence design §8 step 3): timestamp
   * authority roots, Bitcoin block headers. **Strictly the verifier operator's own configuration.**
   * This package ships none, so the default outcome for a well-formed proof is `present`, not
   * `verified`; a chain validated solely against roots a bundle carried would re-import the
   * self-run problem with extra ceremony.
   */
  readonly anchorTrust?: PublicBundleAnchorTrustMaterial;
}

/**
 * One semantically verified result bound to the exact authenticated bytes used
 * to derive it. Consumers such as the local reader must serve these bytes
 * rather than reopening bundle paths after verification.
 */
export interface VerifiedPublicBundleSnapshot {
  readonly verification: PublicBundleVerificationResult;
  readonly comparison?: PublicComparisonView;
  readonly snapshot: VerifiedBundleSnapshot;
}

type EvidenceRole = BundleV4EvidenceRole;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function parseJson<T>(bytes: Uint8Array, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, path: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    refuse("record-integrity", path, `${path} is not valid UTF-8 JSON`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) refuse("record-integrity", path, `${path} does not satisfy its public bundle schema`);
  return parsed.data;
}

function parseRecord<T>(bytes: Uint8Array, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, path: string): T {
  return parseJson(bytes, schema, path);
}

function requireCanonical<T>(bytes: Uint8Array, value: T, path: string): void {
  if (!equalBytes(bytes, canonicalJsonBytes(value))) refuse("record-integrity", path, `${path} is not the exact canonical encoding`);
}

function analysisContextDigestFromEvalSpec(spec: ReturnType<typeof parseEvaluationSpec>): string | undefined {
  const block = spec.familyBlock;
  if (typeof block !== "object" || block === null || Array.isArray(block)) return undefined;
  const testMaterial = (block as { readonly testMaterial?: unknown }).testMaterial;
  if (!Array.isArray(testMaterial) || testMaterial.length !== 1) return undefined;
  const entry = testMaterial[0];
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as { readonly name?: unknown; readonly digest?: { readonly sha256?: unknown } };
  if (record.name !== "analysis-context.json" || typeof record.digest?.sha256 !== "string") return undefined;
  if (!/^[a-f0-9]{64}$/u.test(record.digest.sha256)) return undefined;
  return record.digest.sha256;
}

function unique(values: readonly string[], path: string): void {
  if (new Set(values).size !== values.length) refuse("record-integrity", path, `${path} contains duplicate identities`);
}

function publicKey(spkiDerBase64: string, path: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(spkiDerBase64, "base64"), format: "der", type: "spki" });
  } catch {
    refuse("record-integrity", path, `${path} is not a valid SPKI public key`);
  }
  if (key.asymmetricKeyType !== "ed25519") refuse("record-integrity", path, `${path} is not an Ed25519 public key`);
  return key;
}

function parseAssembly(bytes: Uint8Array): { header: BundleAssemblyHeader; cells: BundleAssemblyCell[] } {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    refuse("record-integrity", "verification/assembly.jsonl", "assembly JSONL is not valid UTF-8");
  }
  if (!text.endsWith("\n")) refuse("record-integrity", "verification/assembly.jsonl", "assembly JSONL must end with one newline");
  const lines = text.slice(0, -1).split("\n");
  if (lines.length < 1 || lines.some((line) => line.length === 0)) {
    refuse("record-integrity", "verification/assembly.jsonl", "assembly JSONL contains an empty line");
  }
  const headerBytes = new TextEncoder().encode(lines[0]!);
  const header = parseJson(headerBytes, BundleAssemblyHeaderSchema, "verification/assembly.jsonl#1");
  requireCanonical(headerBytes, header, "verification/assembly.jsonl#1");
  const cells = lines.slice(1).map((line, index) => {
    const lineBytes = new TextEncoder().encode(line);
    const cell = parseJson(lineBytes, BundleAssemblyCellSchema, `verification/assembly.jsonl#${index + 2}`);
    requireCanonical(lineBytes, cell, `verification/assembly.jsonl#${index + 2}`);
    return cell;
  });
  unique(cells.map((cell) => cell.cellKey), "verification/assembly.jsonl.cellKey");
  return { header, cells };
}

function addRole(expected: Map<string, Set<EvidenceRole>>, digest: string, role: EvidenceRole): void {
  const roles = expected.get(digest) ?? new Set<EvidenceRole>();
  roles.add(role);
  expected.set(digest, roles);
}

function sorted(values: ReadonlySet<string>): string[] {
  return [...values].sort();
}

function exactCanonicalJsonl<T>(
  bytes: Uint8Array,
  path: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
): readonly T[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    refuse("record-integrity", path, `${path} is not UTF-8 canonical JSONL`);
  }
  if (!text.endsWith("\n") || text.includes("\r")) refuse("record-integrity", path, `${path} must end in one LF and contain no CR`);
  const lines = text.slice(0, -1).split("\n");
  if (lines.length === 0 || lines.some((line) => line.length === 0)) refuse("record-integrity", path, `${path} contains an empty JSONL row`);
  return lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      refuse("record-integrity", `${path}#${index + 1}`, "JSONL row is not JSON");
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) refuse("record-integrity", `${path}#${index + 1}`, "JSONL row is outside its strict registered schema");
    if (!equalBytes(new TextEncoder().encode(line), canonicalJsonBytes(parsed.data))) {
      refuse("record-integrity", `${path}#${index + 1}`, "JSONL row is not exact canonical JSON");
    }
    return parsed.data;
  });
}

function sameCanonical(left: unknown, right: unknown): boolean {
  return equalBytes(canonicalJsonBytes(left as never), canonicalJsonBytes(right as never));
}

/**
 * `qualification.exclusions` re-derived from the replayed admission closure, so the carried list is
 * COMPARED rather than taken on the producer's word. Without this the exclusion list -- the record
 * of exactly what was dropped from the slate and why -- is the one part of the qualification
 * projection a cold verifier never re-derives: `BundleQualificationSchema` only proves each entry's
 * two digests are reachable and carry the `source-item` role, never that the entry exists, names
 * that replacement, or gives that reason (issue #3246).
 *
 * MIRROR of `benchmark-product/core/src/bundle/materialize.ts`'s qualification `exclusions`
 * projection: same three fields, same `itemSha256` code-unit sort. The sort is not cosmetic on
 * either side -- `admission.excluded` arrives in REPLACEMENT-LEDGER order, which carries no
 * sortedness guarantee, while `BundleQualificationSchema` requires the projection sorted and
 * unique, so a verifier that skipped the sort would refuse every published bundle whose ledger
 * happened to be unsorted. The two sides are duplicated rather than shared because this is a
 * standalone published verifier that deliberately re-states `core` instead of importing it (see
 * `profile/claim-consistency.ts`'s own mirror note); `materialize.ts` carries the matching note
 * naming this function, so neither side can be changed while believing it is the only one.
 */
function projectAdmissionExclusions(
  excluded: readonly VerifiedBinaryJudgmentAdmissionExclusion[],
): readonly { readonly itemSha256: string; readonly replacementItemSha256: string; readonly reason: string }[] {
  return excluded
    .map((entry) => ({
      itemSha256: entry.itemSha256,
      replacementItemSha256: entry.replacementItemSha256,
      reason: entry.reason,
    }))
    .sort((left, right) => compareCodeUnitStrings(left.itemSha256, right.itemSha256));
}

function verifyEvidenceNativeSignature(input: EvidenceNativeSignatureVerificationInput): boolean {
  return verifyEd25519Signature(input.publicKeyBytes, input.preAuthEncoding, input.signature);
}

/**
 * The cold verifier's item-bank/source-manifest closure, over already-parsed canonical rows.
 *
 * Exported so the closure can be exercised directly. It has to be: a bundle whose cluster key is
 * decoupled from its declared sources cannot be produced by this repository's own import path,
 * because the importer's code-unit-least rule is strictly stronger than the membership rule below.
 * This check exists for bundles produced by other implementations, so its test has to construct
 * the rows rather than round-trip them through the importer.
 */
export function checkItemBankSourceClosure(
  itemRows: readonly BinaryItemBankEntry[],
  sourceRows: readonly BinarySourceManifestEntry[],
): { readonly itemDigests: ReadonlySet<string> } {
  const itemDigests = new Set<string>();
  const coveredSourceDigests = new Set<string>();
  for (const [index, row] of itemRows.entries()) {
    const item = row.item;
    const digest = `sha256:${sha256(canonicalJsonBytes(item))}`;
    if (itemDigests.has(digest)) refuse("record-integrity", "item-bank.jsonl", "item bank contains duplicate payloads");
    itemDigests.add(digest);
    const itemSourceDigests = new Set<string>();
    for (const descriptor of item.sources) {
      const digestHex = descriptor.digest.sha256;
      itemSourceDigests.add(`sha256:${digestHex}`);
      coveredSourceDigests.add(`sha256:${digestHex}`);
    }
    // Membership only. The cluster key must name one of this item's own declared sources, or a
    // bundle could ship provenance decoupled from the sources it claims to draw on. Deliberately
    // NOT the code-unit-least rule and NOT the timestamp equality: both are enforced once, at
    // import. Membership is a different property, so this is not a second enforcement point.
    if (!itemSourceDigests.has(item.provenance.sourceCommitment)) {
      refuse(
        "record-integrity",
        `item-bank.jsonl.${index + 1}.item.provenance.sourceCommitment`,
        "item provenance sourceCommitment is not one of the item's declared sources",
      );
    }
  }
  // The covered set is derived from `sources` alone. Folding the cluster key in here would let a
  // source row count as used when only a cluster key names it, weakening this exact-equality
  // refusal against an unused source row.
  const sourceDigests = sourceRows.map((row) => row.provenanceSha256);
  if (!sameCanonical([...coveredSourceDigests].sort(), [...sourceDigests].sort())) {
    refuse("record-integrity", "source-manifest.jsonl", "source manifest does not exactly cover item-bank provenance");
  }
  return { itemDigests };
}

/** Verifies a copied public bundle using one authenticated byte snapshot and only bundle-carried
 * public keys. No pathname is reopened after manifest authentication. */
export async function verifyPublicBundleSnapshot(
  bundleDir: string,
  deps: VerifyPublicBundleDeps = {},
): Promise<VerifiedPublicBundleSnapshot> {
  const checked = verifyBundleSnapshot(bundleDir, deps);
  // ── G0, the closure-INDEPENDENT extension guard (disclosure design §7 preamble, issue #2839) ──
  //
  // A Report carrying `DISCLOSURE_SPECIFICATION_EXTENSION` on any closure that does not carry a
  // disclosure record refuses, here, before the format branch — so this holds for `/2`, `/4`, `/5`,
  // `/6`, and `/7` alike, the evidence-native path included, and for every `/10` bundle whose vector
  // does not declare `disclosure-specification`.
  //
  // Without it there is a real hole: a `/7` bundle could carry both the extension and the record,
  // have the record's role derived by the extension edge, satisfy the evidence-closure reachability
  // guard, and never be looked at by any check — because the named check runs only on `/8`. G0
  // closes that direction; the evidence closure's own size and per-digest guards close the
  // complementary one (role present, extension absent). The two together are what make the
  // extension and the closure inseparable.
  //
  // Read deliberately at the JSON level rather than through `parseReport`: this must fire on a
  // format whose `report.json` this function never otherwise parses, and it must fire on the
  // extension's PRESENCE, not on its well-formedness.
  const declaresDisclosureRecord = checked.manifest.format === BUNDLE_V8_FORMAT
    || (checked.manifest.format === BUNDLE_V10_FORMAT
      && checked.manifest.capabilities.includes(DISCLOSURE_SPECIFICATION_CAPABILITY));
  if (!declaresDisclosureRecord) {
    const carriedReport = checked.fileBytes.get("report.json");
    if (carriedReport !== undefined) {
      let parsedReportJson: unknown;
      try {
        parsedReportJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(carriedReport));
      } catch {
        parsedReportJson = undefined;
      }
      if (
        typeof parsedReportJson === "object" && parsedReportJson !== null && !Array.isArray(parsedReportJson)
        && (parsedReportJson as Record<string, unknown>)[DISCLOSURE_SPECIFICATION_EXTENSION] !== undefined
      ) {
        refuse(
          "record-integrity",
          "report.json",
          `a Report carrying ${DISCLOSURE_SPECIFICATION_EXTENSION} is publishable only on`
          + ` ${BUNDLE_V8_FORMAT}, or on ${BUNDLE_V10_FORMAT} declaring`
          + ` "${DISCLOSURE_SPECIFICATION_CAPABILITY}", whose disclosure-specification check reads it;`
          + ` this bundle declares ${checked.manifest.format}`
          + (checked.manifest.format === BUNDLE_V10_FORMAT
            ? ` with capabilities ${JSON.stringify(checked.manifest.capabilities)}`
            : ""),
        );
      }
    }
  }
  if (checked.manifest.format === BUNDLE_V5_FORMAT) {
    try {
      const claimPackageBytes = checked.fileBytes.get("claim-package.json");
      if (claimPackageBytes === undefined) throw new TypeError("portable bundle is missing claim-package.json");
      const verification = await verifyEvidenceNativePortableBundle({
        files: checked.fileBytes,
        verifySignature: verifyEvidenceNativeSignature,
      });
      return {
        verification: {
          ...verification,
          signers: evidenceNativeBundleSigners(
            claimPackageBytes,
            verification.verifiedSignerKeyIds,
            checked.fileBytes.get("cohort.json") ?? new Uint8Array(),
            checked.fileBytes,
          ),
        },
        snapshot: checked,
      };
    } catch (cause) {
      refuse(
        "record-integrity",
        "evidence-native-bundle",
        cause instanceof Error ? cause.message : "evidence-native bundle verification failed",
      );
    }
  }
  const read = (path: string): Uint8Array => {
    const bytes = checked.fileBytes.get(path);
    if (bytes === undefined) refuse("record-integrity", path, `authenticated bundle snapshot is missing "${path}"`);
    return bytes;
  };
  const checks: PublicBundleVerificationCheck[] = ["manifest"];
  const manifestPaths = new Set(checked.manifest.files.map((file) => file.path));
  // The four frozen closures answer from the frozen table (`legacy-closures.ts`); `/8` is a new
  // closure rather than a fifth cell in a module that is closed, so its shape is stated here.
  // Three independent axes: the qualification axis decides the mandatory member list, the
  // evidence-catalog grammar, and the trust grammar; the anchor axis decides the `anchors/`
  // allowlist and the `integrity-anchors` check; the disclosure axis decides the Report-extension
  // edge and the `disclosure-specification` check. v6 is v2 plus anchors, v7 is v4 plus anchors
  // (issue #3205), v8 is v7 plus disclosure (issue #2839) — no axis reinterprets another. v8 adds
  // no mandatory MEMBER: the sealed disclosure record travels at the already-allowlisted
  // `records/<sha256>.bin` path, so its list is v7's, which is v4's.
  //
  // `/10` states none of this by its number. It DECLARES the same three axes in its capability
  // vector, and the registry derives the mandatory members, the allowlisted member shapes, and the
  // check list from the declaration (bundle-capability-composition design §6, issue #3403). The
  // vector was resolved when the manifest was authenticated, so an unknown token never reaches
  // here. What each axis MEANS is unchanged and stays below: the registry moves carriage only.
  const composed = checked.manifest.format === BUNDLE_V10_FORMAT
    ? composeClosure(checked.manifest.capabilities)
    : undefined;
  const carriesDisclosure = declaresDisclosureRecord;
  const { carriesQualification, carriesAnchors, mandatoryFiles } = checked.manifest.format === BUNDLE_V10_FORMAT
    ? {
      carriesQualification: checked.manifest.capabilities.includes(BINARY_QUALIFICATION_CAPABILITY),
      carriesAnchors: checked.manifest.capabilities.includes(ANCHORING_CAPABILITY),
      mandatoryFiles: composed!.mandatoryFiles,
    }
    : checked.manifest.format === BUNDLE_V8_FORMAT
      ? { carriesQualification: true, carriesAnchors: true, mandatoryFiles: PUBLIC_BUNDLE_V4_FILES }
      : legacyClosure(checked.manifest.format);
  // Grammars are the base's, with each refined member's replaced by its single declared refiner's
  // (design §6 step 2). A pre-composition cell states the same thing as its qualification axis.
  const refinedByQualification = (member: string): boolean => composed === undefined
    ? carriesQualification
    : composed.refinedMembers.get(member) === BINARY_QUALIFICATION_CAPABILITY;
  for (const path of mandatoryFiles) {
    if (!manifestPaths.has(path)) refuse("record-integrity", path, `mandatory public bundle file "${path}" is missing`);
  }

  const evidenceBytes = read("evidence.json");
  const evidence = refinedByQualification("evidence.json")
    ? parseJson(evidenceBytes, BundleV4EvidenceCatalogSchema, "evidence.json")
    : parseJson(evidenceBytes, BundleEvidenceCatalogSchema, "evidence.json");
  requireCanonical(evidenceBytes, evidence, "evidence.json");
  unique(evidence.records.map((record) => record.sha256), "evidence.json.records");
  for (const record of evidence.records) unique(record.roles, `evidence.json.records.${record.sha256}.roles`);
  // The members the base graph derives from the bundle's own content, on every closure.
  const graphPaths = evidence.records.map((record) => `records/${record.sha256}.bin`);
  if (manifestPaths.has("verification/cancel-requested.json")) graphPaths.push("verification/cancel-requested.json");
  for (const path of manifestPaths) {
    if (/^native\/inspect\/[a-f0-9]{64}\.eval$/u.test(path)) graphPaths.push(path);
  }
  // One two-way closure for every classic format (design §6 step 3): the mechanism is unchanged,
  // and only the sets it runs over differ. A composed bundle's come from its declared vector; a
  // pre-composition bundle's are its frozen cell, stated in the same two terms.
  assertMemberClosure(
    composed ?? {
      mandatoryFiles,
      memberPatterns: carriesAnchors ? [{ pattern: LEGACY_ANCHOR_MEMBER_PATTERN, mayBeEmpty: true }] : [],
    },
    manifestPaths,
    graphPaths,
  );
  const anchorPaths = carriesAnchors
    ? [...manifestPaths].filter((path) => LEGACY_ANCHOR_MEMBER_PATTERN.test(path))
    : [];

  const records = new Map<string, Uint8Array>();
  const declaredRoles = new Map<string, ReadonlySet<EvidenceRole>>();
  for (const record of evidence.records) {
    const bytes = read(`records/${record.sha256}.bin`);
    if (sha256(bytes) !== record.sha256) refuse("record-integrity", `records/${record.sha256}.bin`, "evidence record digest mismatch");
    records.set(record.sha256, bytes);
    declaredRoles.set(record.sha256, new Set(record.roles));
  }

  const trustBytes = read("trust/public-keys.json");
  const trust = refinedByQualification("trust/public-keys.json")
    ? parseJson(trustBytes, BundleV4TrustSchema, "trust/public-keys.json")
    : parseJson(trustBytes, BundleTrustSchema, "trust/public-keys.json");
  requireCanonical(trustBytes, trust, "trust/public-keys.json");
  const reportKey = publicKey(trust.report.spkiDerBase64, "trust.report.spkiDerBase64");
  const carriedEvaluatorKeys = new Map(trust.evaluators.map((entry) => [
    entry.evaluator,
    { keyId: entry.keyId, publicKey: publicKey(entry.spkiDerBase64, `trust.evaluators.${entry.evaluator}`) },
  ] as const));

  let qualification: BundleQualification | undefined;
  if (carriesQualification) {
    const qualificationBytes = read("qualification.json");
    qualification = parseJson(qualificationBytes, BundleQualificationSchema, "qualification.json");
    requireCanonical(qualificationBytes, qualification, "qualification.json");
  }

  const benchmarkBytes = read("benchmark.json");
  const runBytes = read("run.json");
  const matrixBytes = read("matrix.json");
  const reportBytes = read("report.json");
  const envelopeBytes = read("report-envelope.json");
  const claimBytes = read("claim-package.json");
  const claim = parseJson(claimBytes, ClaimPackageSchema, "claim-package.json");
  requireCanonical(claimBytes, claim, "claim-package.json");
  let benchmark: ReturnType<typeof parseBenchmark>;
  let run: ReturnType<typeof parseRun>;
  let matrix: ReturnType<typeof parseMatrix>;
  let report: ReturnType<typeof parseReport>;
  try {
    benchmark = parseBenchmark(benchmarkBytes);
    run = parseRun(runBytes);
    matrix = parseMatrix(matrixBytes);
    report = parseReport(reportBytes);
  } catch (cause) {
    refuse("record-integrity", "evidence-closure", `primary benchmark record is invalid: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  // ── The qualification axis is BOUND to the sealed Report method (issue #3245) ──────────────
  //
  // Everything above reads the qualification axis off `bundle.json`'s format literal alone, and
  // the whole truth-admission closure hangs off it: the mandatory member list, the evidence and
  // trust grammars, `qualification.json`'s presence, and — downstream — the admission-manifest
  // replay, item coverage, instrument pins, and the binary intake roots. Unbound, the literal is
  // a self-assertion: an honest `/7` relabels to `/6` (and `/4` to `/2`) by dropping the
  // qualification document and the admission-only evidence records, rewriting `evidence.json` and
  // `trust/public-keys.json` into their `/2` grammars, and recomputing the manifest.
  // `claim-package.json` survives byte-unchanged, so `claim-consistency` still passes.
  //
  // What that downgrade did NOT do, measured against a real anchored `/7` fixture, is verify:
  // `buildPublicAssets` dispatches on the sealed Report's method too, so the last step of the run
  // found a binary Report where the comparison profile was expected and threw. So the closure was
  // never actually open — but what closed it was an unstructured `Error` from the PRESENTATION
  // layer, raised after every admission-bearing check had already been accepted, and only because
  // assets happen to be method-dispatched. That is an accident, not an invariant, and it is not a
  // refusal: the reader surfaces it as a crash rather than as a named disagreement.
  //
  // The producer has always held the other half of this binding: `materializeBundle` refuses when
  // its claim schema and `report.method.id` disagree about binary qualification. This is the
  // reader's counterpart, stated against the same fact, so the two agree by construction.
  //
  // Read here, before the report envelope is verified, so the refusal fires before the wrong
  // closure runs. That ordering costs nothing: `report.json` is authenticated by
  // `report-verification` below, which byte-compares it against the payload recovered from
  // `report-envelope.json` under the carried report key — so rewriting `method.id` to agree with
  // a downgraded format only MOVES the refusal there, it never removes one.
  //
  // Bidirectional deliberately. One predicate closes the `/7`→`/6` downgrade, the pre-existing
  // `/4`→`/2` one, and the inverse smuggle of a non-binary Report onto a qualifying format.
  if ((report.method.id === BENCHMARKING_METHOD_IDS.binaryInstrument) !== carriesQualification) {
    refuse(
      "record-integrity",
      "bundle.json",
      `bundle format ${checked.manifest.format}`
      + (composed === undefined ? "" : ` with capabilities ${JSON.stringify(composed.capabilities)}`)
      + ` declares ${carriesQualification ? "a qualifying" : "a non-qualifying"} closure, but its sealed`
      + ` Report declares method ${report.method.id}`,
    );
  }
  // ── The task-selection axis is BOUND to the sealed Run (issue #3416) ────────────────────────
  //
  // The operator ruling of 2026-09-24: a `/10` bundle whose Run carries `task-selection/v1` must
  // declare `task-selection`, and a bundle declaring it must have a Run that does. The capability
  // has no member, so the member closure cannot see either direction; refused here, on the vector,
  // before any check runs over the wrong closure. Earlier formats carry no vector and are
  // untouched: their pages never render the declaration.
  if (composed !== undefined) {
    assertTaskSelectionDeclaration({
      declared: composed.capabilities.includes(TASK_SELECTION_CAPABILITY),
      runRecord: run,
    });
    // ── The Terminal-Bench 2.1 comparability axis is BOUND to the Benchmark and the import ─────
    //
    // Operator rulings of 2026-10-06: a `/10` bundle whose Benchmark carries the official
    // Terminal-Bench 2.1 slate extension and whose run was imported must declare
    // `terminal-bench-2-1-comparability`, and a bundle declaring it must be both. It has no member
    // either, so it is refused here, on the vector, for the same reason. Whether the extension is
    // TRUE of the Benchmark (the pinned constants, names, coverage, and Task digests) is settled
    // under `claim-consistency`, where the section is rebuilt from it.
    assertTerminalBench21ComparabilityDeclaration({
      declared: composed.capabilities.includes(TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY),
      imported: composed.capabilities.includes(EXTERNAL_IMPORT_CAPABILITY),
      benchmarkRecord: benchmark,
    });
  }
  const identities = {
    benchmarkSha256: sha256(benchmarkBytes),
    runSha256: sha256(runBytes),
    matrixSha256: sha256(matrixBytes),
    reportSha256: sha256(reportBytes),
    reportEnvelopeSha256: sha256(envelopeBytes),
  };
  const staticBytes = read("static-bundle.json");
  if (!equalBytes(staticBytes, canonicalJsonBytes(exportStaticBundle(matrix, [report])))) {
    refuse("record-integrity", "static-bundle.json", "static bundle is not the exact platform metadata projection");
  }

  // ── integrity-anchors (anchor-evidence design §8) ──────────────────────────────────────────
  //
  // Evaluated here, before the claim is rebuilt, because an `invalid` anchor is affirmative
  // evidence of substitution and must be the refusal a reader sees — not a downstream claim
  // mismatch caused by it. Once nothing is invalid, the same bytes project the claim's anchors
  // section through the same function the producer used.
  let anchorReport: IntegrityAnchorsReport | undefined;
  // Supplied to the claim rebuild only for the anchored closure, and then even when empty: an
  // empty section and an omitted one are different claims, and §7.3's declared-but-absent bundle
  // carries the first.
  let claimAnchors: readonly import("./profile/anchor-claims.js").ClaimAnchor[] | undefined;
  if (carriesAnchors) {
    const anchorRecords = anchorPaths
      .map((path) => {
        const bytes = read(path);
        const recordSha256 = path.slice("anchors/".length, -".bin".length);
        if (sha256(bytes) !== recordSha256) {
          refuse("record-integrity", path, "anchor record digest mismatch");
        }
        return { recordSha256, bytes };
      });
    anchorReport = evaluateIntegrityAnchors({
      records: anchorRecords,
      runSha256: identities.runSha256,
      matrixSha256: identities.matrixSha256,
      closeAt: run.closeAt,
      declaredProfiles: readRunAnchorIntentExtension(run as unknown as Record<string, unknown>)?.providers ?? [],
      ...(deps.anchorTrust === undefined ? {} : { trust: deps.anchorTrust }),
    });
    const firstInvalid = anchorReport.invalid[0];
    if (firstInvalid !== undefined) {
      refuse(
        "record-integrity",
        `anchors/${firstInvalid.recordSha256}.bin`,
        `carried anchor is invalid: ${firstInvalid.reason ?? "the proof does not verify"}`,
      );
    }
    try {
      claimAnchors = deriveClaimAnchors({
        records: anchorRecords,
        runSha256: identities.runSha256,
        matrixSha256: identities.matrixSha256,
      });
    } catch (cause) {
      if (cause instanceof ClaimAnchorProjectionError) {
        refuse("record-integrity", `anchors/${cause.recordSha256}.bin`, cause.message);
      }
      throw cause;
    }
  }

  // ── The disclosed closure's Report-extension edge and claim projection (issue #2839) ────────
  //
  // Read here, beside the anchors, and for the same two reasons: the evidence-closure walk below
  // needs the edge to derive the record's role, and `assertClaimConsistency` needs the projection to
  // rebuild the claim from the RECORD'S OWN BYTES rather than from the claim under test.
  let disclosureExtensionDigest: string | undefined;
  let claimDisclosure: ClaimDisclosureSection | undefined;
  if (carriesDisclosure) {
    // `ReportRecordSchema` admits any value at an extension key, so `parseReport` has not checked
    // this one, and `readReportDisclosureExtension` throws the schema's issue list on a value the
    // schema refuses. Admitted here first, so a malformed descriptor ends in a worded refusal
    // (issue #5418).
    const extension = (report as unknown as Record<string, unknown>)[DISCLOSURE_SPECIFICATION_EXTENSION];
    if (extension !== undefined && !ReportDisclosureExtensionSchema.safeParse(extension).success) {
      refuse(
        "record-integrity",
        "report.json",
        `report.json carries ${DISCLOSURE_SPECIFICATION_EXTENSION}, but its value is not a resource descriptor`
        + " with a fingerprint of 64 lowercase hex digits",
      );
    }
    const descriptor = readReportDisclosureExtension(report as unknown as Record<string, unknown>);
    if (descriptor === undefined) {
      refuse(
        "record-integrity",
        "disclosure-specification",
        `a ${composed === undefined ? BUNDLE_V8_FORMAT : `${BUNDLE_V10_FORMAT} "${DISCLOSURE_SPECIFICATION_CAPABILITY}"`}`
        + ` bundle must carry ${DISCLOSURE_SPECIFICATION_EXTENSION} on its Report`,
      );
    }
    disclosureExtensionDigest = descriptor.digest.sha256;
    const disclosureBytes = records.get(disclosureExtensionDigest);
    if (disclosureBytes === undefined) {
      refuse(
        "record-integrity",
        `records/${disclosureExtensionDigest}.bin`,
        "the bundle does not carry the disclosure-specification record its Report names",
      );
    }
    try {
      claimDisclosure = deriveDisclosureSpecification(disclosureBytes);
    } catch (cause) {
      if (cause instanceof DisclosureProjectionError) {
        refuse("record-integrity", `records/${disclosureExtensionDigest}.bin`, cause.message);
      }
      throw cause;
    }
  }

  // Issue #3417: the marker is a mandatory member of the declared capability, so it is already
  // authenticated by the snapshot. The claim rebuild must project from THAT member, never from
  // the claim under test — same discipline as disclosure above.
  let claimExternalImport: ClaimExternalImportSection | undefined;
  if (composed !== undefined && composed.capabilities.includes(EXTERNAL_IMPORT_CAPABILITY)) {
    claimExternalImport = deriveClaimExternalImport(parseExternalImportMarker(read(EXTERNAL_IMPORT_BUNDLE_MEMBER)));
  }

  // Issues #4759, #4761, #4762: the `suite-comparability` axis is BOUND to the sealed Run both
  // ways, and on a declaring bundle the carried selection bytes, suite object and evidence are
  // resolved against the digests the Run registered and re-derived into the claim section and the
  // limitation sentence it selects. Read here, beside the other carried projections, and for the
  // same reason: the evidence-closure walk needs the roles, and `assertClaimConsistency` the
  // re-derivation, from bytes rather than from the claim under test.
  const carriedSuite: CarriedSuite | undefined = composed === undefined
    ? undefined
    : resolveCarriedSuite({
      declared: composed.capabilities.includes(SUITE_COMPARABILITY_CAPABILITY),
      runRecord: run,
      registrationArtifacts: readRunPublicationExtension(run as unknown as Record<string, unknown>)?.registrationArtifacts ?? [],
      runSha256: identities.runSha256,
      matrix,
      records,
      readMember: read,
    });

  const assembly = parseAssembly(read("verification/assembly.jsonl"));
  const expectedNativePaths = new Set(
    assembly.header.graph.solveDeliveries.flatMap((delivery) => delivery.outputs
      .filter((output) => output.name === "inspect-log")
      .map((output) => `native/inspect/${output.sha256}.eval`)),
  );
  const actualNativePaths = new Set([...manifestPaths].filter((path) => path.startsWith("native/inspect/")));
  if (!equalBytes(canonicalJsonBytes(sorted(expectedNativePaths)), canonicalJsonBytes(sorted(actualNativePaths)))) {
    refuse("record-integrity", "native/inspect", "native Inspect log paths do not exactly match the run's delivered artifacts");
  }
  for (const path of expectedNativePaths) {
    const digest = path.slice("native/inspect/".length, -".eval".length);
    const recordBytes = records.get(digest);
    if (recordBytes === undefined || !equalBytes(read(path), recordBytes)) {
      refuse("record-integrity", path, "viewer-ready Inspect log differs from its content-addressed evidence record");
    }
  }
  if (manifestPaths.has("verification/cancel-requested.json")) {
    const cancelBytes = read("verification/cancel-requested.json");
    const cancelMarker = parseJson(cancelBytes, BundleCancelMarkerSchema, "verification/cancel-requested.json");
    requireCanonical(cancelBytes, cancelMarker, "verification/cancel-requested.json");
    if (!assembly.header.runCancelled) refuse("record-integrity", "verification/assembly.jsonl", "cancel marker and assembly cancellation fact disagree");
  } else if (assembly.header.runCancelled) {
    refuse("record-integrity", "verification/cancel-requested.json", "assembly declares cancellation without its public marker");
  }

  const expectedCoordinates = expectedCellSet(benchmark, run);
  if (assembly.cells.length !== expectedCoordinates.length) refuse("record-integrity", "evidence-closure", "assembly does not cover every expected cell");
  const cellsByKey = new Map(assembly.cells.map((cell) => [cell.cellKey, cell]));
  const coordinatesByKey = new Map(expectedCoordinates.map((coord) => [coord.cellKey, coord]));
  const expectedRoles = new Map<string, Set<EvidenceRole>>();
  // ── The disclosed closure's one graph edge (issue #2839, design §6.2 / §10.2) ───────────────
  //
  // The Report extension IS the edge: it is the only thing that derives the
  // `disclosure-specification` role for any record. Adding it here — and only on a closure that
  // carries a disclosure record — is what makes the two refusals in §6.5.2 fire on every other
  // closure without a bespoke guard. A standalone disclosure record on a `/7` bundle makes
  // `declaredRoles` exceed `expectedRoles` and trips the size compare; the role appended to an
  // existing graph record's array leaves the sizes equal and trips the per-digest compare instead.
  // Both refusals already existed and cannot be forgotten.
  //
  // On a composed bundle the derivations are the base graph's plus each DECLARED capability's
  // (bundle-capability-composition design §6 step 2), so the edge is applied exactly when the
  // declared vector contributes it. A registry entry that carried the record but omitted the
  // derivation leaves its own declared record unreachable, here, rather than somewhere later.
  const derivesDisclosureRole = composed === undefined
    || composed.roleDerivations.some(({ role }) => role === DISCLOSURE_SPECIFICATION_BUNDLE_ROLE);
  if (disclosureExtensionDigest !== undefined && derivesDisclosureRole) {
    addRole(expectedRoles, disclosureExtensionDigest, DISCLOSURE_SPECIFICATION_BUNDLE_ROLE);
  }
  // The `suite-comparability` capability's three edges: the Run's registration rows reach the
  // runtime selection and the suite object, and `suite-evidence.json` reaches each evidence file.
  if (carriedSuite !== undefined) {
    addRole(expectedRoles, carriedSuite.runtimeSelectionSha256, "runtime-selection");
    if (carriedSuite.suiteSelectionSha256 !== undefined) {
      addRole(expectedRoles, carriedSuite.suiteSelectionSha256, "suite-protocol-selection");
    }
    for (const digest of carriedSuite.evidenceSha256s) addRole(expectedRoles, digest, "suite-evidence");
  }
  const evaluationSpecs = new Map<string, ReturnType<typeof parseEvaluationSpec>>();
  const taskSpecs = new Map<string, ReturnType<typeof TaskSpecificationSchema.parse>>();
  const inspectSelections = new Map<string, InspectSelectionManifest>();
  const minVerdicts = run.policy.evaluation?.minVerdicts ?? 1;

  let verifiedAdmission: ReturnType<typeof verifyBinaryJudgmentAdmissionClosure> | undefined;
  let binaryAssetQualification: NonNullable<Parameters<typeof buildPublicAssets>[0]["binaryQualification"]> | undefined;
  if (qualification !== undefined) {
    const v4Trust = BundleV4TrustSchema.parse(trust);
    const ports = {
      resolveExactRecord: (digest: AdmissionSha256): Uint8Array => {
        const bytes = records.get(digest.slice("sha256:".length));
        if (bytes === undefined) throw new Error(`bundle record ${digest} is missing`);
        return bytes;
      },
      verifyReviewerSignature: (input: { envelopeBytes: Uint8Array; evaluatorId: string; keyId: string }): boolean => {
        const key = carriedEvaluatorKeys.get(input.evaluatorId);
        if (key === undefined || key.keyId !== input.keyId) return false;
        return verifySoleSignature(input.envelopeBytes, key);
      },
      verifyAuthoritySignature: (input: { envelopeBytes: Uint8Array; keyId: string; role: AdmissionAuthorityRole }): boolean => {
        const binding = v4Trust.admission.authorities.find((candidate) => candidate.role === input.role);
        if (binding?.keyId !== input.keyId || input.keyId !== v4Trust.report.keyId) return false;
        return verifySoleSignature(input.envelopeBytes, { keyId: input.keyId, publicKey: reportKey });
      },
    };
    try {
      verifiedAdmission = verifyBinaryJudgmentAdmissionClosure({
        admissionManifestSha256: qualification.admissionManifestSha256 as AdmissionSha256,
        expectedDraftId: assembly.header.draftId,
      }, ports);
    } catch (cause) {
      refuse("record-integrity", "evidence-closure", `binary admission replay failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    if (
      !sameCanonical(verifiedAdmission.reachableSha256s, qualification.reachableSha256s)
      || !sameCanonical(verifiedAdmission.reachableRecords, qualification.admissionRecords)
      || verifiedAdmission.publicationGrade !== qualification.publicationGrade
      || verifiedAdmission.manifest.truthAdmission !== qualification.truthAdmission
      || !sameCanonical(verifiedAdmission.classes, qualification.candidateClasses)
      || !sameCanonical(verifiedAdmission.strata, qualification.strata)
      || !sameCanonical(qualification.exclusions, projectAdmissionExclusions(verifiedAdmission.excluded))
    ) refuse("record-integrity", "qualification.json", "qualification admission projection differs from portable replay");
    for (const record of verifiedAdmission.reachableRecords) {
      for (const role of record.roles) addRole(expectedRoles, record.sha256.slice("sha256:".length), role);
    }

    const intakeParsed = BinaryItemBankIntakeExtensionSchema.safeParse(
      (benchmark as unknown as Record<string, unknown>)[BINARY_ITEM_BANK_INTAKE_EXTENSION],
    );
    if (!intakeParsed.success) refuse("record-integrity", "evidence-closure", "Benchmark binary intake extension is outside its strict schema");
    const intake = intakeParsed.data;
    const itemBankSha256 = intake.itemBankSha256;
    const sourceManifestSha256 = intake.sourceManifestSha256;
    const admissionIndexSha256 = intake.admissionIndexSha256;
    if (
      typeof itemBankSha256 !== "string" || typeof sourceManifestSha256 !== "string"
      || typeof admissionIndexSha256 !== "string"
      || sourceManifestSha256 !== qualification.sourceManifestSha256
      || intake.admissionManifestSha256 !== qualification.admissionManifestSha256
      || intake.replacementLedgerSha256 !== verifiedAdmission.manifest.replacementLedgerSha256
    ) refuse("record-integrity", "evidence-closure", "Benchmark binary intake roots differ from qualification/admission replay");
    const roots = [
      [itemBankSha256, "item-bank"],
      [sourceManifestSha256, "source-manifest"],
      [admissionIndexSha256, "admission-index"],
    ] as const;
    for (const [digest, role] of roots) {
      if (!/^sha256:[a-f0-9]{64}$/u.test(digest) || !records.has(digest.slice("sha256:".length))) {
        refuse("record-integrity", "evidence-closure", `${role} root ${digest} is missing`);
      }
      addRole(expectedRoles, digest.slice("sha256:".length), role);
    }
    const itemRows = exactCanonicalJsonl(records.get(itemBankSha256.slice("sha256:".length))!, "item-bank.jsonl", BinaryItemBankEntrySchema);
    const sourceRows = exactCanonicalJsonl(records.get(sourceManifestSha256.slice("sha256:".length))!, "source-manifest.jsonl", BinarySourceManifestEntrySchema);
    const admissionRows = exactCanonicalJsonl(records.get(admissionIndexSha256.slice("sha256:".length))!, "admission-index.jsonl", BinaryAdmissionIndexEntrySchema);
    const strictOrder = (values: readonly string[], path: string): void => {
      for (let index = 1; index < values.length; index += 1) {
        if (values[index - 1]! >= values[index]!) refuse("record-integrity", path, `${path} rows are not sorted and unique`);
      }
    };
    strictOrder(itemRows.map((row) => row.item.itemId), "item-bank.jsonl");
    strictOrder(sourceRows.map((row) => row.provenanceSha256), "source-manifest.jsonl");
    strictOrder(admissionRows.map((row) => row.itemSha256), "admission-index.jsonl");
    const admittedByItem = new Map(verifiedAdmission.accepted.map((entry) => [entry.itemSha256, entry]));
    const { itemDigests } = checkItemBankSourceClosure(itemRows, sourceRows);
    const expectedAdmissions = verifiedAdmission.accepted.map((entry) => ({
      admissionManifestSha256: verifiedAdmission!.manifestSha256,
      itemSha256: entry.itemSha256,
      labelResolutionSha256: entry.labelResolutionSha256,
      analysisContextSha256: entry.analysisContextSha256,
    })).sort((left, right) => left.itemSha256 < right.itemSha256 ? -1 : left.itemSha256 > right.itemSha256 ? 1 : 0);
    const actualAdmissions = admissionRows.map((row) => ({
      admissionManifestSha256: row.admissionManifestSha256,
      itemSha256: row.itemSha256,
      labelResolutionSha256: row.labelResolutionSha256,
      analysisContextSha256: row.analysisContextSha256,
    }));
    if (!sameCanonical(actualAdmissions, expectedAdmissions)) refuse("record-integrity", "admission-index.jsonl", "admission index differs from authenticated accepted closure");

    const expectedTasks = new Set(benchmark.items.map((item) => item.task.digest.sha256));
    if (qualification.items.length !== expectedTasks.size || qualification.items.length !== verifiedAdmission.accepted.length) {
      refuse("record-integrity", "qualification.items", "qualification Task coverage cardinality differs from Benchmark/admission");
    }
    for (const entry of qualification.items) {
      const taskHex = entry.taskSha256.slice("sha256:".length);
      const taskBytes = records.get(taskHex);
      if (!expectedTasks.has(taskHex) || taskBytes === undefined) refuse("record-integrity", "qualification.items", `Task ${entry.taskSha256} is outside Benchmark evidence`);
      const task = parseRecord(taskBytes, TaskSpecificationSchema, `records/${taskHex}.bin`);
      if ((task as unknown as Record<string, unknown>)["network.jinn.binary-judgment.item-sha256"] !== entry.itemSha256) {
        refuse("record-integrity", "qualification.items", `Task ${entry.taskSha256} item commitment differs`);
      }
      const admitted = admittedByItem.get(entry.itemSha256 as AdmissionSha256);
      if (admitted === undefined || admitted.labelResolutionSha256 !== entry.labelResolutionSha256
        || admitted.analysisContextSha256 !== entry.analysisContextSha256 || !itemDigests.has(entry.itemSha256)) {
        refuse("record-integrity", "qualification.items", `Task ${entry.taskSha256} admission joins differ`);
      }
    }

    const runArms = new Map(run.arms.map((arm) => [arm.armId, arm]));
    if (!sameCanonical(
      [...runArms.keys()].sort(),
      qualification.arms.map((entry) => entry.armId),
    )) {
      refuse("record-integrity", "qualification.arms", "qualification does not exactly cover the Run arm set");
    }
    const instruments: Array<{
      armId: string;
      instrumentSha256: string;
      promptTemplateSha256: string;
      model: AcceptedJudgeModelId;
      generation: ReturnType<typeof parseBinaryJudgmentInstrument>["model"]["generation"];
    }> = [];
    for (const entry of qualification.arms) {
      const arm = runArms.get(entry.armId);
      if (arm?.pinning[BINARY_JUDGMENT_INSTRUMENT_REQUIREMENT_KEY] !== entry.instrumentSha256) {
        refuse("record-integrity", "qualification.arms", `Run arm ${entry.armId} instrument pin differs`);
      }
      const instrumentHex = entry.instrumentSha256.slice("sha256:".length);
      const instrumentBytes = records.get(instrumentHex);
      if (instrumentBytes === undefined) refuse("record-integrity", "qualification.arms", `instrument ${entry.instrumentSha256} is missing`);
      let instrument: ReturnType<typeof parseBinaryJudgmentInstrument>;
      try {
        instrument = parseBinaryJudgmentInstrument(instrumentBytes);
      } catch (cause) {
        refuse("record-integrity", "qualification.arms", `instrument ${entry.instrumentSha256} is invalid: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      if (!equalBytes(instrumentBytes, canonicalJsonBytes(instrument as never))) refuse("record-integrity", "qualification.arms", "instrument is not exact canonical profile bytes");
      addRole(expectedRoles, instrumentHex, "judge-instrument");
      instruments.push({
        armId: entry.armId,
        instrumentSha256: entry.instrumentSha256,
        promptTemplateSha256: instrument.promptTemplateSha256,
        model: instrument.model.requested,
        generation: instrument.model.generation,
      });
    }
    if (
      verifiedAdmission.screening !== undefined
      && instruments.some((entry) => entry.instrumentSha256 === verifiedAdmission!.screening!.instrumentSha256)
    ) {
      refuse("record-integrity", "qualification.arms", "the screening instrument is reused as a run judge arm");
    }
    const registeredSelections = readRunPublicationExtension(run as unknown as Record<string, unknown>)
      ?.registrationArtifacts.filter((artifact) => artifact.role === INSPECT_SELECTION_CORRELATION_ROLE) ?? [];
    if (
      registeredSelections.length !== 1
      || registeredSelections[0]!.artifact.mediaType !== "application/json"
    ) {
      refuse("record-integrity", "evidence-closure", "binary Run must register exactly one JSON Inspect runtime selection");
    }
    const registeredSelectionSha256 = registeredSelections[0]!.artifact.digest.sha256;
    const runtimeSelectionRecords = evidence.records.filter((record) => record.roles.includes("runtime-selection"));
    if (runtimeSelectionRecords.length !== 1) {
      refuse("record-integrity", "evidence-closure", "binary qualification requires exactly one runtime-selection record");
    }
    const binarySelectionRecord = runtimeSelectionRecords[0]!;
    if (binarySelectionRecord.sha256 !== registeredSelectionSha256) {
      refuse("record-integrity", "evidence-closure", "runtime-selection evidence differs from the selection frozen in Run registration");
    }
    const binarySelectionBytes = records.get(binarySelectionRecord.sha256)!;
    const binarySelection = parseRecord(
      binarySelectionBytes,
      InspectBinaryJudgeSelectionManifestSchema,
      `records/${binarySelectionRecord.sha256}.bin`,
    );
    requireCanonical(binarySelectionBytes, binarySelection, `records/${binarySelectionRecord.sha256}.bin`);
    const expectedSelectionArms = instruments.map((entry) => ({
      armId: entry.armId,
      instrumentSha256: entry.instrumentSha256,
      model: entry.model,
      generation: entry.generation,
    }));
    const actualSelectionArms = binarySelection.arms;
    if (!sameCanonical(actualSelectionArms, expectedSelectionArms)) {
      refuse("record-integrity", "evidence-closure", "binary runtime selection arms differ from qualification and Run pins");
    }
    addRole(expectedRoles, binarySelectionRecord.sha256, "runtime-selection");
    if (binarySelection.snapshotProbeSha256 !== undefined) {
      const probeHex = binarySelection.snapshotProbeSha256.slice("sha256:".length);
      const probeBytes = records.get(probeHex);
      if (probeBytes === undefined) refuse("record-integrity", "evidence-closure", `snapshot-serving probe ${binarySelection.snapshotProbeSha256} is missing`);
      const probe = parseRecord(probeBytes, BinaryJudgmentSnapshotProbeSchema, `records/${probeHex}.bin`);
      requireCanonical(probeBytes, probe, `records/${probeHex}.bin`);
      // This is the cold-verify SECOND COPY of the bind-time rule (spec §1.5 rule 4), not a
      // second enforcement point (§0.5): a cold verifier re-derives from bytes without trusting
      // the producer, which is the same reason this package already carries second copies of
      // other producer-side rules. Freshness (§1.5 rule 3) is deliberately NOT re-checked here —
      // it scopes to bind, where the bind clock exists.
      if (!instruments.some((entry) => entry.model === probe.requestedModel)) {
        refuse("record-integrity", "evidence-closure", "snapshot-serving probe model is not the model of any bound arm");
      }
      if (probe.outcome !== "serving") {
        refuse("record-integrity", "evidence-closure", "snapshot-serving probe outcome is not serving");
      }
      addRole(expectedRoles, probeHex, "snapshot-probe");
    }
    const reviewerBindingMap = new Map<string, string>();
    for (const entry of verifiedAdmission.reachableRecords
      .filter((candidate) => candidate.roles.includes("human-review-verdict"))) {
        const bytes = records.get(entry.sha256.slice("sha256:".length))!;
        const view = readAdmissionVerdictEnvelope(bytes);
        const keyId = parseExactDsseEnvelope(bytes).signatures[0]?.keyid;
        if (typeof keyId !== "string") {
          refuse("record-integrity", "trust.admission.reviewers", `reviewer ${view.evaluatorId} has no signer key id`);
        }
        const prior = reviewerBindingMap.get(view.evaluatorId);
        if (prior !== undefined && prior !== keyId) {
          refuse("record-integrity", "trust.admission.reviewers", `reviewer ${view.evaluatorId} uses more than one key`);
        }
        reviewerBindingMap.set(view.evaluatorId, keyId);
    }
    const reviewerBindings = [...reviewerBindingMap].map(([evaluator, keyId]) => ({ evaluator, keyId }))
      .sort((left, right) => left.evaluator < right.evaluator ? -1 : left.evaluator > right.evaluator ? 1 : 0);
    if (!sameCanonical(reviewerBindings, v4Trust.admission.reviewers)) {
      refuse("record-integrity", "trust.admission.reviewers", "reviewer registry differs from authenticated signed review closure");
    }
    binaryAssetQualification = {
      publicationGrade: qualification.publicationGrade,
      truthAdmission: qualification.truthAdmission,
      sourceManifestSha256: qualification.sourceManifestSha256,
      admissionManifestSha256: qualification.admissionManifestSha256,
      exclusions: qualification.exclusions,
      instruments: instruments.map(({ armId, instrumentSha256, promptTemplateSha256 }) => ({
        armId,
        instrumentSha256,
        promptTemplateSha256,
      })),
    };
  }

  for (const cell of assembly.cells) {
    unique(cell.verdicts.map((verdict) => String(verdict.evalIndex)), `${cell.cellKey}.verdicts.evalIndex`);
    if (cell.verdicts.some((verdict) => verdict.evalIndex < 1 || verdict.evalIndex > minVerdicts)) {
      refuse("record-integrity", "evidence-closure", `${cell.cellKey} verdict index is outside Run policy`);
    }
  }

  for (const coord of expectedCoordinates) {
    addRole(expectedRoles, coord.taskDigest, "task");
    const taskBytes = records.get(coord.taskDigest);
    if (taskBytes === undefined) refuse("record-integrity", "evidence-closure", `${coord.cellKey} has no exact Task bytes`);
    const task = taskSpecs.get(coord.taskDigest) ?? parseRecord(taskBytes, TaskSpecificationSchema, `records/${coord.taskDigest}.bin`);
    taskSpecs.set(coord.taskDigest, task);
    if (task.profile.uri === INSPECT_TASK_PROFILE_URI && carriedSuite?.selection.kind === "inspect-eval") {
      // An Inspect eval Task binds its sample by id, never a per-Task selection: the one selection
      // manifest the Run registered (carried above, under `runtime-selection`) names the samples.
      assertInspectEvalTask({ selection: carriedSuite.selection, payload: task.payload, taskDigest: coord.taskDigest, cellKey: coord.cellKey });
    } else if (task.profile.uri === INSPECT_TASK_PROFILE_URI) {
      const payload = task.payload as { selectionManifestSha256?: unknown };
      const selectionSha256 = payload.selectionManifestSha256;
      if (typeof selectionSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(selectionSha256)) {
        refuse("record-integrity", "evidence-closure", `${coord.cellKey} Inspect Task has no sealed runtime selection identity`);
      }
      addRole(expectedRoles, selectionSha256, "runtime-selection");
      if (!inspectSelections.has(selectionSha256)) {
        const selectionBytes = records.get(selectionSha256);
        if (selectionBytes === undefined) {
          refuse("record-integrity", "evidence-closure", `${coord.cellKey} has no exact Inspect runtime selection bytes`);
        }
        const selection = parseRecord(
          selectionBytes,
          InspectSelectionManifestSchema,
          `records/${selectionSha256}.bin`,
        );
        requireCanonical(selectionBytes, selection, `records/${selectionSha256}.bin`);
        inspectSelections.set(selectionSha256, selection);
      }
    }
    const evaluationSpecSha256 = task.evaluation?.digest?.sha256;
    if (typeof evaluationSpecSha256 !== "string") refuse("record-integrity", "evidence-closure", `${coord.cellKey} Task has no EvaluationSpec digest`);
    addRole(expectedRoles, evaluationSpecSha256, "evaluation-spec");
    if (!evaluationSpecs.has(evaluationSpecSha256)) {
      const specBytes = records.get(evaluationSpecSha256);
      if (specBytes === undefined) refuse("record-integrity", "evidence-closure", `${coord.cellKey} has no exact EvaluationSpec bytes`);
      try {
        evaluationSpecs.set(evaluationSpecSha256, parseEvaluationSpec(specBytes));
      } catch {
        refuse("record-integrity", "evidence-closure", `${coord.cellKey} EvaluationSpec bytes are invalid`);
      }
    }
  }

  // Binary-judgment Tasks (the family that includes binary-instrument@1 and the two judge
  // readouts) catalog a runtime-selection, arm instruments, analysis-context, and
  // label-resolution even when the Report is not binary-instrument@1 and there is therefore no
  // qualification.json. The V4 qualification block above already expects those roles; this is
  // the same producer-side `binaryInspectRuntime` catalog for the non-V4 additional-analysis
  // bundles. Snapshot-probe is V4-only (stripped from the /2 catalog).
  if (
    qualification === undefined
    && [...taskSpecs.values()].some((task) => task.profile.uri === BINARY_JUDGMENT_PROFILE_URI)
  ) {
    const registeredSelections = readRunPublicationExtension(run as unknown as Record<string, unknown>)
      ?.registrationArtifacts.filter((artifact) => artifact.role === INSPECT_SELECTION_CORRELATION_ROLE) ?? [];
    if (
      registeredSelections.length !== 1
      || registeredSelections[0]!.artifact.mediaType !== "application/json"
    ) {
      refuse("record-integrity", "evidence-closure", "binary Run must register exactly one JSON Inspect runtime selection");
    }
    const registeredSelectionSha256 = registeredSelections[0]!.artifact.digest.sha256;
    const selectionBytes = records.get(registeredSelectionSha256);
    if (selectionBytes === undefined) {
      refuse("record-integrity", "evidence-closure", "binary runtime-selection bytes are missing");
    }
    const binarySelection = parseRecord(
      selectionBytes,
      InspectBinaryJudgeSelectionManifestSchema,
      `records/${registeredSelectionSha256}.bin`,
    );
    requireCanonical(selectionBytes, binarySelection, `records/${registeredSelectionSha256}.bin`);
    addRole(expectedRoles, registeredSelectionSha256, "runtime-selection");
    for (const arm of run.arms) {
      const instrumentSha256 = arm.pinning[BINARY_JUDGMENT_INSTRUMENT_REQUIREMENT_KEY];
      if (typeof instrumentSha256 !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(instrumentSha256)) {
        refuse("record-integrity", "evidence-closure", `Run arm ${arm.armId} has no exact judge-instrument pin`);
      }
      const instrumentHex = instrumentSha256.slice("sha256:".length);
      const instrumentBytes = records.get(instrumentHex);
      if (instrumentBytes === undefined) {
        refuse("record-integrity", "evidence-closure", `instrument ${instrumentSha256} is missing`);
      }
      let instrument: ReturnType<typeof parseBinaryJudgmentInstrument>;
      try {
        instrument = parseBinaryJudgmentInstrument(instrumentBytes);
      } catch (cause) {
        refuse(
          "record-integrity",
          "evidence-closure",
          `instrument ${instrumentSha256} is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
      requireCanonical(instrumentBytes, instrument as never, `records/${instrumentHex}.bin`);
      addRole(expectedRoles, instrumentHex, "judge-instrument");
    }
    for (const task of taskSpecs.values()) {
      if (task.profile.uri !== BINARY_JUDGMENT_PROFILE_URI) continue;
      const specSha256 = task.evaluation?.digest?.sha256;
      if (typeof specSha256 !== "string") {
        refuse("record-integrity", "evidence-closure", "binary Task has no EvaluationSpec digest");
      }
      const spec = evaluationSpecs.get(specSha256);
      if (spec === undefined) {
        refuse("record-integrity", "evidence-closure", `EvaluationSpec ${specSha256} is not in the catalog`);
      }
      const analysisHex = analysisContextDigestFromEvalSpec(spec);
      if (analysisHex === undefined) {
        refuse("record-integrity", "evidence-closure", `EvaluationSpec ${specSha256} has no analysis-context`);
      }
      const analysisBytes = records.get(analysisHex);
      if (analysisBytes === undefined) {
        refuse("record-integrity", "evidence-closure", `analysis context ${analysisHex} is missing`);
      }
      let analysis: ReturnType<typeof parseBinaryJudgmentAnalysisContext>;
      try {
        analysis = parseBinaryJudgmentAnalysisContext(analysisBytes);
      } catch (cause) {
        refuse(
          "record-integrity",
          "evidence-closure",
          `analysis context ${analysisHex} is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
      requireCanonical(analysisBytes, analysis, `records/${analysisHex}.bin`);
      addRole(expectedRoles, analysisHex, "analysis-context");
      const labelHex = analysis.labelResolutionSha256.slice("sha256:".length);
      if (records.get(labelHex) === undefined) {
        refuse("record-integrity", "evidence-closure", `label resolution ${analysis.labelResolutionSha256} is missing`);
      }
      addRole(expectedRoles, labelHex, "label-resolution");
    }
  }

  unique(assembly.header.graph.admissions.map((entry) => entry.taskSha256), "verification.graph.admissions.taskSha256");
  const admissionByTask = new Map<string, { receiptSha256: string; fact: LocalAdmissionReceiptFact }>();
  for (const edge of assembly.header.graph.admissions) {
    if (![...coordinatesByKey.values()].some((coord) => coord.taskDigest === edge.taskSha256)) {
      refuse("record-integrity", "evidence-closure", `admission receipt is unreachable from Benchmark Task ${edge.taskSha256}`);
    }
    addRole(expectedRoles, edge.receiptSha256, "admission-receipt");
    const bytes = records.get(edge.receiptSha256);
    const parsed = bytes === undefined ? undefined : parsePredictionSnapshotAdmissionReceipt(bytes, edge.receiptSha256);
    if (parsed === undefined || parsed.taskSha256 !== edge.taskSha256) {
      refuse("record-integrity", "evidence-closure", `admission receipt ${edge.receiptSha256} does not bind Task ${edge.taskSha256}`);
    }
    admissionByTask.set(edge.taskSha256, { receiptSha256: edge.receiptSha256, fact: parsed.fact });
  }

  unique(assembly.header.graph.solveSubmissions.map((edge) => `${edge.cellKey}:${edge.dispatch}`), "verification.graph.solveSubmissions.coordinates");
  const solveSubmissionByCoordinate = new Map<string, (typeof assembly.header.graph.solveSubmissions)[number]>();
  const pinningEvidenceByDigest = new Map<string, RunPinningEvidence>();
  for (const edge of assembly.header.graph.solveSubmissions) {
    const coord = coordinatesByKey.get(edge.cellKey);
    if (coord === undefined) refuse("record-integrity", "evidence-closure", `solve Submission ${edge.sha256} names an unknown cell`);
    const cell = cellsByKey.get(edge.cellKey)!;
    if (edge.dispatch < 1 || edge.dispatch > cell.dispatches) {
      refuse("record-integrity", "evidence-closure", `solve Submission ${edge.sha256} dispatch is outside its cell lineage`);
    }
    addRole(expectedRoles, edge.sha256, "solve-submission");
    const bytes = records.get(edge.sha256);
    if (bytes === undefined) refuse("record-integrity", "evidence-closure", `solve Submission ${edge.sha256} bytes are missing`);
    const submission = parseRecord(bytes, SubmissionRecordSchema, `records/${edge.sha256}.bin`);
    const expectedNonce = `${edge.cellKey}:${edge.dispatch}`;
    if (
      submission.task.digest?.sha256 !== coord.taskDigest
      || submission.nonce !== expectedNonce
      || submission.idempotencyKey !== cellIdempotencyKey(`sha256:${identities.runSha256}`, edge.cellKey, edge.dispatch)
    ) refuse("record-integrity", "evidence-closure", `solve Submission ${edge.sha256} does not bind its Task/cell/dispatch`);
    if (edge.pinningEvidenceSha256 !== undefined) {
      addRole(expectedRoles, edge.pinningEvidenceSha256, "run-pinning-evidence");
      const evidenceBytes = records.get(edge.pinningEvidenceSha256);
      if (evidenceBytes === undefined) {
        refuse("record-integrity", "evidence-closure", `run-pinning evidence ${edge.pinningEvidenceSha256} bytes are missing`);
      }
      let evidence: RunPinningEvidence;
      try {
        evidence = parseRunPinningEvidenceArtifact(evidenceBytes);
      } catch {
        refuse("record-integrity", "evidence-closure", `run-pinning evidence ${edge.pinningEvidenceSha256} is invalid`);
      }
      requireCanonical(
        evidenceBytes,
        evidence,
        `records/${edge.pinningEvidenceSha256}.bin`,
      );
      if (evidence.submissionDigest !== `sha256:${edge.sha256}`) {
        refuse("record-integrity", "evidence-closure", `run-pinning evidence ${edge.pinningEvidenceSha256} names another Submission`);
      }
      pinningEvidenceByDigest.set(edge.pinningEvidenceSha256, evidence);
    }
    solveSubmissionByCoordinate.set(`${edge.cellKey}:${edge.dispatch}`, edge);
  }
  for (const cell of assembly.cells) {
    for (let dispatch = 1; dispatch <= cell.dispatches; dispatch += 1) {
      if (!solveSubmissionByCoordinate.has(`${cell.cellKey}:${dispatch}`)) {
        refuse("record-integrity", "evidence-closure", `${cell.cellKey} is missing solve Submission dispatch ${dispatch}`);
      }
    }
  }

  unique(assembly.header.graph.solveDeliveries.map((edge) => edge.cellKey), "verification.graph.solveDeliveries.cells");
  const importedRun = composed !== undefined && composed.capabilities.includes(EXTERNAL_IMPORT_CAPABILITY);
  // An imported Inspect eval run has no separate log verifier: no process re-read its native logs.
  // A Run whose assurance derives separate log verification would otherwise rebuild a Report saying
  // its official verdicts were separately verified from the native log.
  if (
    importedRun
    && carriedSuite?.selection.kind === "inspect-eval"
    && deriveInspectEvaluationStrategy(run.policy.evaluation) === "separate-log-verification"
  ) {
    refuse("record-integrity", "evidence-closure", "an imported Inspect eval run cannot satisfy separate Inspect log verification");
  }
  const solveDeliveryByCell = new Map<string, (typeof assembly.header.graph.solveDeliveries)[number]>();
  const inspectClosureByCell = new Map<string, {
    readonly summary: InspectCellSummary;
    readonly selection: InspectSelectionManifest;
    readonly selectionSha256: string;
    readonly arm: InspectArmConfiguration;
    readonly nativeLog: { readonly name: string; readonly sha256: string };
    readonly verdictOutput?: { readonly name: string; readonly sha256: string };
  }>();
  for (const edge of assembly.header.graph.solveDeliveries) {
    const coord = coordinatesByKey.get(edge.cellKey);
    if (coord === undefined) refuse("record-integrity", "evidence-closure", `solve Delivery ${edge.sha256} names an unknown cell`);
    const cell = cellsByKey.get(edge.cellKey)!;
    if (
      edge.dispatch !== cell.dispatches
      || solveSubmissionByCoordinate.get(`${edge.cellKey}:${edge.dispatch}`) === undefined
      || cell.deliverySha256 !== edge.sha256
    ) {
      refuse("record-integrity", "evidence-closure", `solve Delivery ${edge.sha256} is outside its exact cell lineage`);
    }
    addRole(expectedRoles, edge.sha256, "solve-delivery");
    const bytes = records.get(edge.sha256);
    if (bytes === undefined) refuse("record-integrity", "evidence-closure", `solve Delivery ${edge.sha256} bytes are missing`);
    const delivery = parseRecord(bytes, DeliveryRecordSchema, `records/${edge.sha256}.bin`);
    if (delivery.task !== `sha256:${coord.taskDigest}` || delivery.attempt !== edge.attempt) {
      refuse("record-integrity", "evidence-closure", `solve Delivery ${edge.sha256} does not bind its cell Task/attempt`);
    }
    const actualOutputs = delivery.outputs.flatMap((output) => typeof output.digest?.sha256 === "string"
      ? [{ name: output.name, sha256: output.digest.sha256 }]
      : []);
    if (!equalBytes(canonicalJsonBytes(actualOutputs), canonicalJsonBytes(edge.outputs))) {
      refuse("record-integrity", "evidence-closure", `solve Delivery ${edge.sha256} outputs disagree with the journal graph`);
    }
    for (const output of edge.outputs) addRole(expectedRoles, output.sha256, "solve-output");
    solveDeliveryByCell.set(edge.cellKey, edge);

    const task = taskSpecs.get(cell.taskDigest);
    // Issue #5244: an Inspect eval Task names no selection of its own, so each delivered Inspect eval
    // cell is bound to the arm and template of the one selection its Run registered, carried under
    // `suite-comparability`, never to a per-Task selection.
    const inspectEval = carriedSuite?.selection.kind === "inspect-eval" ? carriedSuite.selection : undefined;
    if (task?.profile.uri === INSPECT_TASK_PROFILE_URI && inspectEval !== undefined && importedRun) {
      // Brought with `run import --from inspect`: no venue ran the cell, so there is no summary, and
      // its Delivery carries exactly the native EvalLog the named reader read.
      if (!inspectEval.template.arms.some((candidate) => candidate.armId === cell.armId)) {
        refuse("record-integrity", "evidence-closure", "Inspect Delivery has no exact selected arm configuration");
      }
      if (edge.outputs.length !== 1 || edge.outputs[0]!.name !== INSPECT_EVAL_IMPORTED_LOG_OUTPUT) {
        refuse("record-integrity", "evidence-closure", "Inspect eval Delivery does not carry exactly the native log the named Inspect reader imports");
      }
    } else if (task?.profile.uri === INSPECT_TASK_PROFILE_URI) {
      const nativeLog = edge.outputs.find((output) => output.name === "inspect-log");
      const summaryOutput = edge.outputs.find((output) => output.name === "inspect-summary");
      const verdictOutput = edge.outputs.find((output) => output.name === "verdict");
      if (nativeLog === undefined || summaryOutput === undefined) {
        refuse("record-integrity", "evidence-closure", "Inspect Delivery lacks its native log or summary");
      }
      const nativeBytes = records.get(nativeLog.sha256);
      const summaryBytes = records.get(summaryOutput.sha256);
      if (nativeBytes === undefined || summaryBytes === undefined) {
        refuse("record-integrity", "evidence-closure", "Inspect native log or summary bytes are absent");
      }
      let summary: InspectCellSummary;
      try {
        summary = InspectCellSummarySchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(summaryBytes)));
      } catch {
        refuse("record-integrity", "evidence-closure", "Inspect summary is invalid");
      }
      if (
        summary.nativeLogSha256 !== nativeLog.sha256
        || summary.nativeLogBytes !== nativeBytes.length
        || sha256(nativeBytes) !== nativeLog.sha256
      ) refuse("record-integrity", "evidence-closure", "Inspect summary does not bind the exact native log");

      const selectionSha256 = inspectEval === undefined
        ? (task.payload as { selectionManifestSha256?: unknown }).selectionManifestSha256
        : carriedSuite!.runtimeSelectionSha256;
      const selection = inspectEval?.template
        ?? (typeof selectionSha256 === "string" ? inspectSelections.get(selectionSha256) : undefined);
      const arm = selection?.arms.find((candidate) => candidate.armId === cell.armId);
      if (selection === undefined || arm === undefined) {
        refuse("record-integrity", "evidence-closure", "Inspect Delivery has no exact selected arm configuration");
      }
      if (summary.schema === "jinn.network/benchmark-product/inspect-cell-summary/2") {
        let projectedVerdict: "pass" | "fail" | "inconclusive" | null;
        try {
          projectedVerdict = projectInspectCellVerdict(summary, selection);
        } catch {
          refuse("record-integrity", "evidence-closure", "Inspect summary differs from its sealed scorer projections");
        }
        if (summary.verdict !== projectedVerdict || !isInspectMultiScorerSelection(selection)) {
          refuse("record-integrity", "evidence-closure", "Inspect summary verdict does not match its sealed scoring rule");
        }
        const evaluationSpecSha256 = task.evaluation?.digest?.sha256;
        const spec = evaluationSpecSha256 === undefined ? undefined : evaluationSpecs.get(evaluationSpecSha256);
        const expectedDeclarations = summary.measurements.map((measurement) => ({
          name: measurement.measurementName,
          type: "boolean",
          required: true,
        }));
        if (
          spec === undefined
          || !equalBytes(canonicalJsonBytes(spec.measurements), canonicalJsonBytes(expectedDeclarations))
          || !equalBytes(canonicalJsonBytes(spec.verdictRule), canonicalJsonBytes(selection.scoring.verdictRule))
        ) {
          refuse("record-integrity", "evidence-closure", "Inspect summary measurements differ from the sealed EvaluationSpec");
        }
      } else if (isInspectMultiScorerSelection(selection) || summary.scorer !== selection.scorer.name) {
        refuse("record-integrity", "evidence-closure", "legacy Inspect summary differs from its sealed scorer selection");
      }
      if (arm.provider === undefined) {
        if (summary.provider !== undefined) {
          refuse("record-integrity", "evidence-closure", "credential-free Inspect arm carries provider evidence");
        }
      } else {
        const provider = summary.provider;
        const completed = provider?.terminalStatus === "completed";
        const noCall = provider?.terminalStatus === "no-call";
        const failedWithMethodConflict = provider?.terminalStatus === "method-conflict";
        if (
          provider?.surface !== arm.provider.surface
          || provider.brokerProtocol !== selection.runtime.execution?.broker?.protocol
          || provider.brokerSourceSha256 !== selection.runtime.execution?.brokerSourceSha256
          || (noCall ? provider.callCount !== 0 : provider.callCount !== 1)
          || (noCall && provider.resolvedModel !== null)
          || (completed && provider.resolvedModel !== arm.provider.upstreamModel)
          || (!completed && !failedWithMethodConflict && provider.resolvedModel !== null
            && provider.resolvedModel !== arm.provider.upstreamModel)
          || (summary.terminal === "scored" && !completed)
        ) {
          refuse("record-integrity", "evidence-closure", "Inspect provider evidence differs from the sealed arm/runtime selection");
        }
      }
      inspectClosureByCell.set(edge.cellKey, {
        summary,
        selection,
        selectionSha256: selectionSha256 as string,
        arm,
        nativeLog,
        ...(verdictOutput === undefined ? {} : { verdictOutput }),
      });
    }
  }

  unique(assembly.header.graph.evaluationSubmissions.map((edge) => `${edge.cellKey}:${edge.evalIndex}:${edge.evaluationAttempt ?? 1}`), "verification.graph.evaluationSubmissions.coordinates");
  const evaluationSubmissionByDigest = new Map<string, (typeof assembly.header.graph.evaluationSubmissions)[number]>();
  for (const edge of assembly.header.graph.evaluationSubmissions) {
    const cell = cellsByKey.get(edge.cellKey);
    if (cell === undefined) refuse("record-integrity", "evidence-closure", `evaluation Submission ${edge.sha256} names an unknown cell`);
    if (edge.dispatch < 1 || edge.dispatch > cell.dispatches || edge.evalIndex < 1 || edge.evalIndex > minVerdicts) {
      refuse("record-integrity", "evidence-closure", `evaluation Submission ${edge.sha256} is outside its cell/evaluator domain`);
    }
    const bytes = records.get(edge.sha256);
    if (bytes === undefined) refuse("record-integrity", "evidence-closure", `evaluation Submission ${edge.sha256} bytes are missing`);
    const submission = parseRecord(bytes, SubmissionRecordSchema, `records/${edge.sha256}.bin`);
    const evaluationAttempt = edge.evaluationAttempt ?? 1;
    const expectedNonce = evaluationAttempt === 1
      ? `eval:${identities.runSha256}:e${edge.evalIndex}:${edge.cellKey}:${edge.dispatch}`
      : `eval:${identities.runSha256}:e${edge.evalIndex}:r${evaluationAttempt}:${edge.cellKey}:${edge.dispatch}`;
    if (
      submission.task.digest?.sha256 !== edge.evalTaskSha256
      || submission.nonce !== expectedNonce || submission.idempotencyKey !== expectedNonce
      || submission.requirements?.[EVALUATOR_REQUIREMENT_KEY] !== edge.evaluator
    ) refuse("record-integrity", "evidence-closure", `evaluation Submission ${edge.sha256} does not bind its Task/cell/evaluator`);
    evaluationSubmissionByDigest.set(edge.sha256, edge);
  }

  unique(assembly.header.graph.evaluations.map((edge) => `${edge.cellKey}:${edge.evalIndex}:${edge.evaluationAttempt ?? 1}`), "verification.graph.evaluations.coordinates");
  const evaluationsByVerdict = new Map<string, Array<(typeof assembly.header.graph.evaluations)[number]>>();
  const consumedEvaluationSubmissions = new Set<string>();
  const inspectEvaluationStrategy = deriveInspectEvaluationStrategy(run.policy.evaluation);
  for (const edge of assembly.header.graph.evaluations) {
    const cell = cellsByKey.get(edge.cellKey);
    if (cell === undefined) refuse("record-integrity", "evidence-closure", "evaluation graph names an unknown cell");
    if (edge.evalIndex < 1 || edge.evalIndex > minVerdicts) refuse("record-integrity", "evidence-closure", "evaluation graph index is outside Run policy");
    const successful = edge.verdictSha256 !== undefined;
    const embedded = edge.relationship === "same-execution-scorer";
    const separateInspectVerifier = edge.relationship === "separate-log-verifier";
    const inspectClosure = inspectClosureByCell.get(cell.cellKey);
    if (
      successful
      && inspectClosure !== undefined
      && inspectEvaluationStrategy === "separate-log-verification"
      && !separateInspectVerifier
    ) {
      refuse("record-integrity", "evidence-closure", "separate Inspect verdict omits its verifier relationship");
    }
    if (successful) {
      if (embedded) {
        if (inspectEvaluationStrategy !== "embedded") {
          refuse("record-integrity", "evidence-closure", "separate Inspect assurance contains an embedded Matrix vote");
        }
        if (
          edge.evaluator !== INSPECT_EMBEDDED_EVALUATOR_ID
          || edge.evalTaskSha256 !== undefined || edge.evalSubmissionSha256 !== undefined
          || edge.evalAttempt !== undefined || edge.evalDeliverySha256 !== undefined
          || edge.evaluationTerminal !== undefined
        ) refuse("record-integrity", "evidence-closure", "same-execution Inspect score carries false separate-evaluator lineage");
        // Binary Tasks (binary-instrument@1 and the two judge-family readouts that share its
        // execution) are runtime-neutral and carry no generic Inspect summary. `qualification.json`
        // is present only for binary-instrument@1's V4 bundle; pairwise-disagreement@1 and
        // paired-majority-delta@1 ride the same Binary Tasks without that file, so the
        // discriminator is the Task profile URI (with qualification.json as the V4 alias).
        const binaryJudgmentCell = qualification !== undefined
          || taskSpecs.get(cell.taskDigest)?.profile.uri === BINARY_JUDGMENT_PROFILE_URI;
        if (binaryJudgmentCell) {
          // The solve Delivery plus signed verdict are joined here; verifyReport is the sole
          // authority that replays its exact response/observation/instrument semantics below.
          if (solveDeliveryByCell.get(cell.cellKey) === undefined) {
            refuse("record-integrity", "evidence-closure", "binary same-execution verdict has no solve Delivery lineage");
          }
        } else {
          const closure = inspectClosureByCell.get(cell.cellKey);
          const summary = closure?.summary;
          const verdictOutput = closure?.verdictOutput;
          if (
            closure === undefined || summary === undefined
            || verdictOutput?.sha256 !== edge.verdictSha256
          ) refuse("record-integrity", "evidence-closure", "same-execution score is not bound to one Inspect Task/Delivery/log/summary/verdict closure");
          if (summary.terminal !== "scored") refuse("record-integrity", "evidence-closure", "Inspect verdict is attached to an unscorable summary");
          if (summary.schema === "jinn.network/benchmark-product/inspect-cell-summary/2") {
            const verdictBytes = verdictOutput === undefined ? undefined : records.get(verdictOutput.sha256);
            if (verdictBytes === undefined) {
              refuse("record-integrity", "evidence-closure", "Inspect Result Evaluation bytes are absent");
            }
            const verdictView = readVerdictEnvelope(verdictBytes);
            const expectedMeasurements = summary.measurements.map((measurement) => ({
              name: measurement.measurementName,
              value: measurement.value!,
            }));
            if (
              verdictView.verdict !== summary.verdict
              || !equalBytes(
                canonicalJsonBytes(readOrderedVerdictMeasurements(verdictBytes)),
                canonicalJsonBytes(expectedMeasurements),
              )
            ) {
              refuse("record-integrity", "evidence-closure", "Inspect Result Evaluation differs from its projected measurements");
            }
          }
        }
      } else if (
        edge.evaluator === undefined || edge.evalTaskSha256 === undefined
        || edge.evalSubmissionSha256 === undefined || edge.evalAttempt === undefined
        || edge.evalDeliverySha256 === undefined || edge.evaluationTerminal !== undefined
      ) refuse("record-integrity", "evidence-closure", "successful evaluation lacks its exact Task/Submission/attempt/Delivery closure");
      if (separateInspectVerifier) {
        const closure = inspectClosureByCell.get(cell.cellKey);
        if (
          inspectEvaluationStrategy !== "separate-log-verification"
          || closure === undefined
          || closure.verdictOutput !== undefined
          || closure.summary.terminal !== "scored"
          || edge.evaluator === INSPECT_EMBEDDED_EVALUATOR_ID
        ) {
          refuse("record-integrity", "evidence-closure", "separate Inspect verification is not bound to a scored solve-only native-log closure");
        }
      }
    } else if (
      edge.evaluationTerminal !== "could-not-grade"
      || cell.evaluationTerminal !== "could-not-grade"
      || cell.verdicts.some((verdict) => verdict.evalIndex === edge.evalIndex)
    ) refuse("record-integrity", "evidence-closure", "terminal evaluation is outside its exact cell/index lineage");

    const carriesLineage = edge.evalTaskSha256 !== undefined
      || edge.evalSubmissionSha256 !== undefined || edge.evalAttempt !== undefined
      || edge.evalDeliverySha256 !== undefined;
    if (!embedded && !carriesLineage && edge.evaluator !== undefined) {
      refuse("record-integrity", "evidence-closure", "pre-evaluation terminal cannot claim an evaluator identity");
    }
    if (carriesLineage && !embedded && (edge.evaluator === undefined || edge.evalTaskSha256 === undefined)) {
      refuse("record-integrity", "evidence-closure", "partial evaluation lineage must name its evaluator and exact Task");
    }
    if (edge.evalAttempt !== undefined && edge.evalSubmissionSha256 === undefined) {
      refuse("record-integrity", "evidence-closure", "evaluation attempt has no accepted Submission lineage");
    }
    if (edge.evalDeliverySha256 !== undefined && edge.evalAttempt === undefined) {
      refuse("record-integrity", "evidence-closure", "evaluation Delivery has no attempt lineage");
    }

    const submission = edge.evalSubmissionSha256 === undefined
      ? undefined
      : evaluationSubmissionByDigest.get(edge.evalSubmissionSha256);
    if (edge.evalSubmissionSha256 !== undefined && submission === undefined) {
      refuse("record-integrity", "evidence-closure", "evaluation graph names an unknown accepted Submission");
    }
    if (submission !== undefined) {
      if (
        submission.cellKey !== edge.cellKey || submission.evalIndex !== edge.evalIndex
        || (submission.evaluationAttempt ?? 1) !== (edge.evaluationAttempt ?? 1)
        || submission.evalTaskSha256 !== edge.evalTaskSha256 || submission.evaluator !== edge.evaluator
      ) refuse("record-integrity", "evidence-closure", "evaluation graph and Submission linkage disagree");
      consumedEvaluationSubmissions.add(submission.sha256);
      addRole(expectedRoles, submission.sha256, "evaluation-submission");
    }
    if (edge.evalTaskSha256 !== undefined) addRole(expectedRoles, edge.evalTaskSha256, "evaluation-task");
    if (edge.evalTaskSha256 !== undefined) {
      const solveDelivery = solveDeliveryByCell.get(cell.cellKey);
      if (solveDelivery === undefined || cell.evaluationSpecSha256 === undefined) {
        refuse("record-integrity", "evidence-closure", `evaluation Task ${edge.evalTaskSha256} has no solve artifacts/spec source`);
      }
      const derived = deriveEvaluationTask({
        subjectTask: { name: "subject-task.json", digest: `sha256:${cell.taskDigest}` },
        subjectDelivery: { name: "subject-delivery.json", digest: `sha256:${solveDelivery.sha256}` },
        subjectResults: solveDelivery.outputs.map((output) => ({ name: output.name, digest: `sha256:${output.sha256}` as const })),
        evaluationSpecDigest: `sha256:${cell.evaluationSpecSha256}`,
      });
      const carried = records.get(edge.evalTaskSha256);
      if (carried === undefined || !equalBytes(carried, derived.bytes) || derived.digest !== `sha256:${edge.evalTaskSha256}`) {
        refuse("record-integrity", "evidence-closure", `evaluation Task ${edge.evalTaskSha256} is not the exact derivation from solve artifacts/spec`);
      }
    }
    if (edge.evalDeliverySha256 !== undefined) {
      addRole(expectedRoles, edge.evalDeliverySha256, "evaluation-delivery");
      const bytes = records.get(edge.evalDeliverySha256);
      if (bytes === undefined) refuse("record-integrity", "evidence-closure", `evaluation Delivery ${edge.evalDeliverySha256} bytes are missing`);
      const delivery = parseRecord(bytes, DeliveryRecordSchema, `records/${edge.evalDeliverySha256}.bin`);
      const verdictOutput = delivery.outputs.find((output) => output.name === "verdict");
      if (
        delivery.task !== `sha256:${edge.evalTaskSha256}` || delivery.attempt !== edge.evalAttempt
        || (successful && verdictOutput?.digest?.sha256 !== edge.verdictSha256)
      ) refuse("record-integrity", "evidence-closure", `evaluation Delivery ${edge.evalDeliverySha256} does not bind Task/attempt/verdict`);
    }
    if (edge.verdictSha256 !== undefined) {
      addRole(expectedRoles, edge.verdictSha256, "verdict");
      const edges = evaluationsByVerdict.get(edge.verdictSha256) ?? [];
      edges.push(edge);
      evaluationsByVerdict.set(edge.verdictSha256, edges);
    }
  }

  const maxInfrastructureRetries = run.policy.evaluation?.maxInfrastructureRetries ?? 0;
  const retriesByLeg = new Map<string, number[]>();
  const evaluationTaskByLeg = new Map<string, string>();
  for (const retry of assembly.header.graph.evaluationRetries ?? []) {
    const cell = cellsByKey.get(retry.cellKey);
    if (cell === undefined || retry.dispatch < 1 || retry.dispatch > cell.dispatches
      || retry.evalIndex < 1 || retry.evalIndex > minVerdicts) {
      refuse("record-integrity", "evidence-closure", "evaluation retry names an unknown or out-of-domain leg");
    }
    if (retry.evaluationAttempt < 1 || retry.evaluationAttempt > maxInfrastructureRetries) {
      refuse("record-integrity", "evidence-closure", "evaluation retry exceeds the sealed infrastructure retry policy");
    }
    if (retry.failureCategory !== "backend-unavailable"
      && retry.failureCategory !== "dependency-unavailable"
      && retry.failureCategory !== "transport-failure") {
      refuse("record-integrity", "evidence-closure", "evaluation retry carries an ineligible failure category");
    }
    const key = `${retry.cellKey}:${retry.evalIndex}`;
    const attempts = retriesByLeg.get(key) ?? [];
    attempts.push(retry.evaluationAttempt);
    retriesByLeg.set(key, attempts);
    const submission = retry.evalSubmissionSha256 === undefined
      ? undefined
      : evaluationSubmissionByDigest.get(retry.evalSubmissionSha256);
    if (retry.evalSubmissionSha256 !== undefined && submission === undefined) {
      refuse("record-integrity", "evidence-closure", "evaluation retry names an unknown accepted Submission");
    }
    if (submission !== undefined) {
      if (submission.cellKey !== retry.cellKey || submission.dispatch !== retry.dispatch
        || submission.evalIndex !== retry.evalIndex
        || (submission.evaluationAttempt ?? 1) !== retry.evaluationAttempt
        || submission.evaluator !== retry.evaluator
        || submission.evalTaskSha256 !== retry.evalTaskSha256) {
        refuse("record-integrity", "evidence-closure", "evaluation retry and Submission lineage disagree");
      }
      consumedEvaluationSubmissions.add(submission.sha256);
      addRole(expectedRoles, submission.sha256, "evaluation-submission");
    }
    if (retry.evalTaskSha256 !== undefined) {
      const priorTask = evaluationTaskByLeg.get(key);
      if (priorTask !== undefined && priorTask !== retry.evalTaskSha256) {
        refuse("record-integrity", "evidence-closure", "evaluation retry substituted a different derived Task");
      }
      evaluationTaskByLeg.set(key, retry.evalTaskSha256);
      addRole(expectedRoles, retry.evalTaskSha256, "evaluation-task");
      const solveDelivery = solveDeliveryByCell.get(retry.cellKey);
      if (solveDelivery === undefined || cell.evaluationSpecSha256 === undefined) {
        refuse("record-integrity", "evidence-closure", "evaluation retry Task has no solve artifacts/spec source");
      }
      const derived = deriveEvaluationTask({
        subjectTask: { name: "subject-task.json", digest: `sha256:${cell.taskDigest}` },
        subjectDelivery: { name: "subject-delivery.json", digest: `sha256:${solveDelivery.sha256}` },
        subjectResults: solveDelivery.outputs.map((output) => ({ name: output.name, digest: `sha256:${output.sha256}` as const })),
        evaluationSpecDigest: `sha256:${cell.evaluationSpecSha256}`,
      });
      const carried = records.get(retry.evalTaskSha256);
      if (carried === undefined || !equalBytes(carried, derived.bytes) || derived.digest !== `sha256:${retry.evalTaskSha256}`) {
        refuse("record-integrity", "evidence-closure", "evaluation retry Task is not the exact solve-derived Task");
      }
    }
  }
  for (const [key, attempts] of retriesByLeg) {
    const ordered = [...attempts].sort((left, right) => left - right);
    if (ordered.some((attempt, index) => attempt !== index + 1)) {
      refuse("record-integrity", "evidence-closure", `evaluation retry sequence is non-contiguous for ${key}`);
    }
  }
  for (const edge of assembly.header.graph.evaluations) {
    const evaluationAttempt = edge.evaluationAttempt ?? 1;
    if (evaluationAttempt > maxInfrastructureRetries + 1) {
      refuse("record-integrity", "evidence-closure", "evaluation terminal exceeds the sealed infrastructure retry policy");
    }
    if (evaluationAttempt > 1) {
      const key = `${edge.cellKey}:${edge.evalIndex}`;
      const attempts = [...(retriesByLeg.get(key) ?? [])].sort((left, right) => left - right);
      if (attempts.length !== evaluationAttempt - 1
        || attempts.some((attempt, index) => attempt !== index + 1)) {
        refuse("record-integrity", "evidence-closure", "evaluation retry terminal lacks its complete failed-attempt lineage");
      }
      const priorTask = evaluationTaskByLeg.get(key);
      if (priorTask !== undefined && edge.evalTaskSha256 !== undefined && priorTask !== edge.evalTaskSha256) {
        refuse("record-integrity", "evidence-closure", "evaluation retry terminal substituted a different derived Task");
      }
    }
  }
  if (consumedEvaluationSubmissions.size !== evaluationSubmissionByDigest.size) {
    refuse("record-integrity", "evidence-closure", "evaluation graph does not consume every exact Submission lineage");
  }

  const receipts = new Map<string, LocalAdmissionReceiptFact>();
  const consumedSuccessfulEvaluations = new Set<string>();
  const inScopeCells: InScopeCell[] = expectedCoordinates.map((coord) => {
    const cell = cellsByKey.get(coord.cellKey);
    if (cell === undefined || cell.armId !== coord.armId || cell.replicate !== coord.replicate || cell.taskDigest !== coord.taskDigest) {
      refuse("record-integrity", "evidence-closure", `assembly coordinate mismatch for ${coord.cellKey}`);
    }
    const task = taskSpecs.get(cell.taskDigest)!;
    if (task.evaluation?.digest?.sha256 !== cell.evaluationSpecSha256) refuse("record-integrity", "evidence-closure", `${cell.cellKey} Task and EvaluationSpec identities disagree`);
    const admission = admissionByTask.get(cell.taskDigest);
    if (
      (admission === undefined) !== (cell.admission === undefined)
      || admission?.receiptSha256 !== cell.admissionReceiptSha256
      || (admission !== undefined && !equalBytes(canonicalJsonBytes(admission.fact), canonicalJsonBytes(cell.admission)))
    ) refuse("record-integrity", "evidence-closure", `${cell.cellKey} admission receipt/fact linkage disagrees`);
    if (admission !== undefined) receipts.set(cell.taskDigest, admission.fact);
    const finalSubmission = cell.submissionSha256 === undefined ? undefined : solveSubmissionByCoordinate.get(`${cell.cellKey}:${cell.dispatches}`);
    if ((cell.submissionSha256 === undefined) !== (finalSubmission === undefined)) refuse("record-integrity", "evidence-closure", `${cell.cellKey} final solve Submission linkage disagrees`);
    if (finalSubmission !== undefined && finalSubmission.sha256 !== cell.submissionSha256) refuse("record-integrity", "evidence-closure", `${cell.cellKey} final solve Submission digest disagrees`);
    if (finalSubmission?.pinningEvidenceSha256 !== cell.pinningEvidenceSha256) {
      refuse("record-integrity", "evidence-closure", `${cell.cellKey} final run-pinning evidence linkage disagrees`);
    }
    let pinningEvidence: RunPinningEvidence | undefined;
    if (cell.pinningEvidenceSha256 !== undefined) {
      pinningEvidence = pinningEvidenceByDigest.get(cell.pinningEvidenceSha256);
      if (pinningEvidence === undefined) refuse("record-integrity", "evidence-closure", `${cell.cellKey} run-pinning evidence bytes are missing or unreachable`);
    }
    const finalDelivery = solveDeliveryByCell.get(cell.cellKey);
    if ((cell.deliverySha256 === undefined) !== (finalDelivery === undefined)) refuse("record-integrity", "evidence-closure", `${cell.cellKey} final solve Delivery linkage disagrees`);
    if (finalDelivery !== undefined && (
      finalDelivery.cellKey !== cell.cellKey || finalDelivery.attempt !== cell.attempt
      || !equalBytes(canonicalJsonBytes(finalDelivery.outputs), canonicalJsonBytes(cell.solveOutputs ?? []))
    )) refuse("record-integrity", "evidence-closure", `${cell.cellKey} solve Delivery/output linkage disagrees`);
    const evaluationSpec = cell.evaluationSpecSha256 === undefined ? undefined : evaluationSpecs.get(cell.evaluationSpecSha256);
    const verdicts: InScopeVerdict[] = cell.verdicts.map((declared) => {
      const edges = evaluationsByVerdict.get(declared.sha256)?.filter((candidate) =>
        candidate.cellKey === cell.cellKey
        && candidate.evalIndex === declared.evalIndex
        && candidate.evaluator === declared.evaluator
        && candidate.relationship === declared.relationship
        && candidate.evalTaskSha256 === declared.evalTaskSha256
        && candidate.evalSubmissionSha256 === declared.evalSubmissionSha256
        && candidate.evalDeliverySha256 === declared.evalDeliverySha256
        && candidate.evalAttempt === declared.evalAttempt
      );
      const edge = edges?.[0];
      if (edges?.length !== 1 || edge === undefined || edge.relationship !== declared.relationship
        || edge.evalTaskSha256 !== declared.evalTaskSha256
        || edge.evalSubmissionSha256 !== declared.evalSubmissionSha256
        || edge.evalDeliverySha256 !== declared.evalDeliverySha256
        || edge.evalAttempt !== declared.evalAttempt || edge.evalIndex !== declared.evalIndex) {
        refuse("record-integrity", "evidence-closure", `verdict ${declared.sha256} evaluation graph linkage disagrees`);
      }
      consumedSuccessfulEvaluations.add(`${edge.cellKey}:${edge.evalIndex}`);
      const verdictBytes = records.get(declared.sha256);
      if (verdictBytes === undefined) refuse("record-integrity", "evidence-closure", `verdict ${declared.sha256} bytes are missing`);
      const view = readVerdictEnvelope(verdictBytes);
      const binaryJudgmentCell = qualification !== undefined
        || taskSpecs.get(cell.taskDigest)?.profile.uri === BINARY_JUDGMENT_PROFILE_URI;
      if (!binaryJudgmentCell && declared.relationship === "same-execution-scorer" && (
        view.evaluatorExtensions?.["jinn.network/relationship"] !== "same-execution-scorer"
        || !view.limitations?.includes("same-execution-scorer")
      )) {
        refuse("record-integrity", "evidence-closure", `verdict ${declared.sha256} does not disclose its same-execution scorer relationship`);
      }
      if (declared.relationship === "separate-log-verifier") {
        const closure = inspectClosureByCell.get(cell.cellKey);
        if (closure === undefined) {
          refuse("record-integrity", "evidence-closure", `verdict ${declared.sha256} has no Inspect solve closure`);
        }
        const requiredLimitations = [
          "score-source:same-execution-scorer",
          "verification-process:separate",
          "self-run-operator-custody",
          "not-independent-rescoring",
          "not-separate-real-world-party",
          "not-method-diversity",
        ];
        const expectedMethod = inspectLogVerifierMethod(closure.selection, closure.selectionSha256);
        const expectedMeasurements = closure.summary.schema === "jinn.network/benchmark-product/inspect-cell-summary/1"
          ? [{ name: "inspect-score-pass", value: closure.summary.measurement! }]
          : closure.summary.measurements.map((measurement) => ({
            name: measurement.measurementName,
            value: measurement.value!,
          }));
        if (
          closure.summary.verdict !== view.verdict
          || view.evaluatorId === INSPECT_EMBEDDED_EVALUATOR_ID
          || view.evaluationMethod?.name !== expectedMethod.name
          || view.evaluationMethod.sha256 !== expectedMethod.digest.sha256
          || requiredLimitations.some((limitation) => !view.limitations?.includes(limitation))
          || !equalBytes(
            canonicalJsonBytes(readOrderedVerdictMeasurements(verdictBytes)),
            canonicalJsonBytes(expectedMeasurements),
          )
          || !view.evidence?.some((evidence) =>
            evidence.name === "inspect-native-log"
            && evidence.sha256 === closure.nativeLog.sha256
            && evidence.mediaType === "application/vnd.inspect-ai.eval")
        ) {
          refuse("record-integrity", "evidence-closure", `verdict ${declared.sha256} is not the locked separate Inspect log verification claim`);
        }
      }
      if (
        view.evaluatorId !== declared.evaluator || view.verdict !== declared.verdict
        || view.evaluationSpecificationSha256 !== declared.evaluationSpecSha256
        || !equalBytes(canonicalJsonBytes(view.measurements), canonicalJsonBytes(declared.measurements))
      ) refuse("record-integrity", "evidence-closure", `assembly facts disagree with verdict ${declared.sha256}`);
      return {
        digest: `sha256:${declared.sha256}`,
        record: { evaluationSpecification: `sha256:${view.evaluationSpecificationSha256}`, evaluator: view.evaluatorId, verdict: view.verdict },
        measurements: view.measurements,
        ...(evaluationSpec === undefined ? {} : { evaluationSpec }),
      };
    });
    return {
      cellKey: cell.cellKey,
      armId: cell.armId,
      replicate: cell.replicate,
      taskDigest: cell.taskDigest,
      dispatches: cell.dispatches,
      ...(cell.accounted === undefined ? {} : { accounted: cell.accounted }),
      ...(cell.submissionSha256 === undefined ? {} : { submissionDigest: `sha256:${cell.submissionSha256}` as const }),
      ...(pinningEvidence === undefined ? {} : { evidenceRef: pinningEvidenceFacts(pinningEvidence) }),
      ...(cell.attempt === undefined ? {} : { attempt: cell.attempt }),
      ...(cell.deliverySha256 === undefined ? {} : { deliveryDigest: `sha256:${cell.deliverySha256}` as const, deliveryBytes: records.get(cell.deliverySha256) }),
      ...(cell.evaluationSpecSha256 === undefined ? {} : { evaluationSpecDigest: `sha256:${cell.evaluationSpecSha256}` }),
      ...(evaluationSpec === undefined ? {} : { evaluationSpec }),
      ...(cell.evaluationTerminal === undefined ? {} : { evaluationTerminal: cell.evaluationTerminal }),
      verdicts,
    };
  });

  const successfulEvaluationCount = assembly.header.graph.evaluations.filter((edge) => edge.verdictSha256 !== undefined).length;
  if (successfulEvaluationCount !== consumedSuccessfulEvaluations.size) {
    refuse("record-integrity", "evidence-closure", "evaluation graph contains a successful lineage not consumed by an exact cell verdict");
  }

  if (expectedRoles.size !== declaredRoles.size) refuse("record-integrity", "evidence-closure", "evidence catalog contains missing or unreachable records");
  for (const [digest, roles] of expectedRoles) {
    const declared = declaredRoles.get(digest);
    if (declared === undefined || !equalBytes(canonicalJsonBytes(sorted(roles)), canonicalJsonBytes(sorted(declared)))) {
      refuse("record-integrity", "evidence-closure", `record ${digest} roles do not equal its derived graph roles`);
    }
  }

  const verdictCatalogBytes = read("verdicts.json");
  const verdictCatalog = parseJson(verdictCatalogBytes, BundleVerdictCatalogSchema, "verdicts.json");
  requireCanonical(verdictCatalogBytes, verdictCatalog, "verdicts.json");
  unique(verdictCatalog.verdicts.map((verdict) => verdict.sha256), "verdicts.json.verdicts");
  const expectedVerdictCells = new Map<string, Set<string>>();
  for (const cell of matrix.cells) for (const digest of cell.verdicts) {
    const hex = digest.slice("sha256:".length);
    const set = expectedVerdictCells.get(hex) ?? new Set<string>();
    set.add(cell.cellKey);
    expectedVerdictCells.set(hex, set);
  }
  if (expectedVerdictCells.size !== verdictCatalog.verdicts.length) refuse("record-integrity", "verdicts.json", "verdict catalog does not match Matrix verdict closure");
  for (const verdict of verdictCatalog.verdicts) {
    const cells = expectedVerdictCells.get(verdict.sha256);
    if (cells === undefined || !equalBytes(canonicalJsonBytes([...cells].sort()), canonicalJsonBytes(verdict.cellKeys))) {
      refuse("record-integrity", "verdicts.json", `verdict ${verdict.sha256} cell references do not match Matrix`);
    }
    const bytes = records.get(verdict.sha256);
    if (bytes === undefined || readVerdictEnvelope(bytes).evaluatorId !== verdict.evaluator) refuse("record-integrity", "verdicts.json", `verdict ${verdict.sha256} evaluator mismatch`);
  }
  checks.push("evidence-closure");

  const derivedReportDid = didKeyFromEd25519PublicKey(reportKey);
  if (trust.report.author !== report.author || trust.report.keyId !== derivedReportDid || trust.report.didKey !== derivedReportDid) {
    refuse("record-integrity", "trust", "Report author/keyId/didKey are not derived from the bundled Report SPKI");
  }
  unique(trust.evaluators.map((entry) => entry.evaluator), "trust.evaluators.evaluator");
  const admissionReviewerEvaluators = qualification === undefined
    ? []
    : BundleV4TrustSchema.parse(trust).admission.reviewers.map((entry) => entry.evaluator);
  const referencedEvaluators = [...new Set([
    ...verdictCatalog.verdicts.map((verdict) => verdict.evaluator),
    ...admissionReviewerEvaluators,
  ])].sort();
  const trustedEvaluators = trust.evaluators.map((entry) => entry.evaluator).sort();
  if (!equalBytes(canonicalJsonBytes(referencedEvaluators), canonicalJsonBytes(trustedEvaluators))) {
    refuse("record-integrity", "trust", "evaluator trust set must exactly equal Matrix-referenced evaluators");
  }
  const evaluatorKeys = new Map<string, AssemblyPublicKeyRecord>();
  const spkiIdentities = new Set<string>([sha256(Buffer.from(trust.report.spkiDerBase64, "base64"))]);
  for (const entry of trust.evaluators) {
    const key = publicKey(entry.spkiDerBase64, `trust.evaluators.${entry.evaluator}`);
    const derivedKeyId = verdictKeyIdFromEd25519PublicKey(key);
    if (entry.keyId !== derivedKeyId) refuse("record-integrity", "trust", `evaluator ${entry.evaluator} keyId is not derived from its SPKI`);
    const spkiIdentity = sha256(Buffer.from(entry.spkiDerBase64, "base64"));
    if (spkiIdentities.has(spkiIdentity)) refuse("record-integrity", "trust", "one SPKI is reused under multiple bundled identities");
    spkiIdentities.add(spkiIdentity);
    evaluatorKeys.set(entry.evaluator, { keyId: entry.keyId, publicKey: key });
  }
  for (const verdict of verdictCatalog.verdicts) {
    const key = evaluatorKeys.get(verdict.evaluator);
    if (key === undefined || key.keyId !== verdict.keyId) refuse("record-integrity", "trust", `verdict ${verdict.sha256} keyId cross-validation failed`);
  }
  checks.push("trust");

  const resolveBytes = (digest: string): Uint8Array => {
    const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
    const bytes = records.get(hex)
      ?? (hex === identities.benchmarkSha256 ? benchmarkBytes : undefined)
      ?? (hex === identities.runSha256 ? runBytes : undefined)
      ?? (hex === identities.matrixSha256 ? matrixBytes : undefined)
      ?? (hex === identities.reportSha256 ? reportBytes : undefined)
      ?? (hex === identities.reportEnvelopeSha256 ? envelopeBytes : undefined);
    if (bytes === undefined) refuse("record-integrity", "evidence-closure", `bundle does not carry referenced record ${digest}`);
    return bytes;
  };
  const ports = buildAssemblyPortsFromFacts({
    runRecord: run,
    cells: inScopeCells,
    owner: run.owner,
    runCancelled: assembly.header.runCancelled,
    receiptsByTaskDigest: receipts,
    resolveBytes,
    evaluatorKeys: () => evaluatorKeys,
  });
  const verifiedMatrix = await verifyMatrix(matrix, benchmark, run, ports, undefined, matrixBytes);
  if (!verifiedMatrix.ok) refuse("record-integrity", "matrix-rederivation", `${verifiedMatrix.check}: ${verifiedMatrix.detail}`);
  checks.push("matrix-rederivation");

  const verifiedReport = await verifyReport(
    { envelopeBytes, subjects: [matrixBytes], effectiveTime: trust.report.validFrom },
    {
      ...buildMethodPortsFromResolver((digest) => {
        try { return resolveBytes(digest); } catch { return undefined; }
      }),
      trust: buildPublicReportTrustDeps({ report: trust.report, bindingEnvelopeBytes: trustBytes }),
    },
  );
  if (!verifiedReport.ok) refuse("record-integrity", "report-verification", `${verifiedReport.check}: ${verifiedReport.detail}`);
  if (!equalBytes(canonicalJsonBytes(verifiedReport.record), reportBytes)) refuse("record-integrity", "report-verification", "verified Report payload does not match report.json");
  checks.push("report-verification");
  // Task-selection provenance (#2980). Runs under the `claim-consistency` check because that is
  // exactly the question it answers -- does the claim's declared selection survive contact with
  // the records? -- and because the claim pins the check list byte-for-byte, so a new named check
  // would be a bundle-format bump rather than an addition. The `/10` capability `task-selection`
  // (issue #3416) keeps it here for the first reason, and appends no check of its own.
  assertTaskSelectionConsistency({ benchmarkRecord: benchmark, runRecord: run });
  assertClaimConsistency({
    claim,
    identities,
    benchmarkRecord: benchmark,
    runRecord: run,
    matrixRecord: matrix,
    reportRecord: verifiedReport.record,
    draftId: assembly.header.draftId,
    assurancePreset: assembly.header.assurancePreset,
    ...((inspectSelections.size > 0 || carriedSuite?.selection.kind === "inspect-eval")
      && inspectEvaluationStrategy === "separate-log-verification"
      ? { additionalLimitations: INSPECT_SEPARATE_ASSURANCE_LIMITATIONS }
      : {}),
    ...(assembly.header.rehearsal === undefined ? {} : { rehearsal: assembly.header.rehearsal }),
    ...(claimAnchors === undefined ? {} : { anchors: claimAnchors }),
    // A composed bundle's claim is derived from the vector its MANIFEST declares (issue #3403):
    // the claim-package id, the check list, the reader line, and which sections must be present.
    // Every pre-composition closure derives those from facts the rebuild already has.
    ...(composed === undefined ? {} : { composedCapabilities: composed.capabilities }),
    ...(claimDisclosure === undefined ? {} : { disclosure: claimDisclosure }),
    ...(claimExternalImport === undefined ? {} : { externalImport: claimExternalImport }),
    ...(carriedSuite === undefined ? {} : { suite: { comparability: carriedSuite.comparability, limitation: carriedSuite.limitation } }),
  });
  checks.push("claim-consistency");
  // Always present for the anchored closure versions, and never for any earlier one: an anchored
  // bundle whose anchors were stripped is a closure failure above, not a shorter check list here.
  if (carriesAnchors) checks.push("integrity-anchors");

  // ── disclosure-specification (issue #2839, design §7 steps 1-9) ────────────────────────────
  //
  // Runs after `claim-consistency` because step 10 — projection equality — is delivered BY that
  // check's existing whole-claim byte-compare rather than by a second comparison here. What is left
  // for this block is authenticating the record itself and pairing the two claim identifiers.
  let disclosureReport: DisclosureSpecificationReport | undefined;
  if (carriesDisclosure) {
    // Step 9: claim-id pairing. `qualification.json`'s `claimSchema` names WHICH PROJECTION SHAPE
    // the qualification graph was built for, and that shape is claim-package/2's on every binary
    // allocation — so the frozen literal does not move, while `claim-package.json` declares the
    // closure. Either field carrying the other's value refuses, so the two cannot drift together.
    const disclosedClaimSchema = composed === undefined
      ? DISCLOSED_CLAIM_PACKAGE_SCHEMA_ID
      : COMPOSED_CLAIM_PACKAGE_SCHEMA_ID;
    if (claim.claimSchema !== disclosedClaimSchema) {
      refuse(
        "record-integrity",
        "claim-package.json",
        `a ${checked.manifest.format} bundle's claim must declare ${disclosedClaimSchema}`,
      );
    }
    if (qualification?.claimSchema !== BINARY_QUALIFICATION_CLAIM_PACKAGE_SCHEMA_ID) {
      refuse(
        "record-integrity",
        "qualification.json",
        `a ${checked.manifest.format} bundle's qualification document must keep its frozen`
        + ` ${BINARY_QUALIFICATION_CLAIM_PACKAGE_SCHEMA_ID} projection literal`,
      );
    }
    disclosureReport = assertDisclosureSpecification({
      extensionDigestSha256: disclosureExtensionDigest!,
      catalogRoles: declaredRoles,
      recordBytes: records,
      matrixSha256: identities.matrixSha256,
      reportAuthor: verifiedReport.record.author,
      refuse: (path, message) => refuse("record-integrity", path, message),
    });
    checks.push("disclosure-specification");
  }
  if (composed !== undefined && composed.capabilities.includes(EXTERNAL_IMPORT_CAPABILITY)) {
    assertExternalImport({
      bytes: read(EXTERNAL_IMPORT_BUNDLE_MEMBER),
      claim,
      matrixCellKeys: matrix.cells.map((cell) => cell.cellKey),
    });
    checks.push("external-import");
  }
  // Design §6 step 4: the checks that actually ran are compared for exact equality against the
  // list the declared vector derives. A mismatch is a refusal, not a shorter list — it is what
  // makes registering a capability without implementing it here impossible to pass.
  if (composed !== undefined && !equalBytes(canonicalJsonBytes(checks), canonicalJsonBytes([...composed.checks]))) {
    refuse(
      "record-integrity",
      "bundle.manifest.capabilities",
      `this verifier ran ${JSON.stringify(checks)}, which is not the check list the declared capabilities derive`,
    );
  }

  const dissentCellKeys = assembly.cells
    .filter((cell) => new Set(cell.verdicts.map((verdict) => verdict.verdict)).size > 1)
    .map((cell) => cell.cellKey)
    .sort();
  const comparison = qualification === undefined
    ? derivePublicComparison({
      benchmark,
      matrix,
      assemblyCells: assembly.cells,
      recordBytes: records,
      // The Terminal-Bench 2.1 projector is keyed on the claim section `claim-consistency` has just
      // rebuilt from the verified Benchmark, so it is on exactly when the vector declares
      // `terminal-bench-2-1-comparability`. No earlier format's claim can carry the section.
      ...(claim.terminalBench21Comparability === undefined ? {} : { officialSuite: claim.terminalBench21Comparability }),
    })
    : undefined;
  const assetFacts = {
    // The bundle's own declared format, never a re-derivation: it is what `bundle.json` seals, and
    // it selects which presentation generation's page the byte-compare below expects.
    format: checked.manifest.format,
    claim,
    matrix,
    report: verifiedReport.record,
    reportSha256: identities.reportSha256,
    matrixSha256: identities.matrixSha256,
    recordSha256s: checked.manifest.files.flatMap((file) => {
      const match = /^records\/([a-f0-9]{64})\.bin$/u.exec(file.path);
      return match === null ? [] : [match[1]!];
    }),
    dissentCellKeys,
  };
  // The closure selects the presentation profile and the bundle must byte-match that one
  // profile completely — assets cannot be mixed, and there is no second profile to fall back
  // to (issue #2984). A qualification-projecting bundle (`/4`, `/7`) renders the
  // instrument-qualification graph; every other one renders the human comparison, which
  // `derivePublicComparison` above always produces. The comparison-absent rendering a
  // pre-comparison producer would have written is therefore no bundle's profile.
  let expectedAssets: ReturnType<typeof buildPublicAssets>;
  if (qualification !== undefined) {
    if (binaryAssetQualification === undefined) {
      // Unreachable: `binaryAssetQualification` is assigned unconditionally under this same
      // `qualification !== undefined` branch. Kept as a type narrowing for the one-profile
      // union, not a new runtime branch.
      refuse(
        "record-integrity",
        "bundle.presentation",
        "binary public assets require exactly one producer-verified admission/instrument projection",
      );
    }
    expectedAssets = buildPublicAssets({ ...assetFacts, binaryQualification: binaryAssetQualification });
  } else if (comparison !== undefined) {
    expectedAssets = buildPublicAssets({ ...assetFacts, comparison });
  } else {
    // Unreachable: `comparison` is defined exactly when `qualification === undefined`, so this
    // arm cannot be entered. Kept as a type narrowing for the one-profile union, not a new
    // runtime branch.
    refuse(
      "record-integrity",
      "bundle.presentation",
      "comparison public assets require the verifier-derived comparison projection",
    );
  }
  for (const [path, bytes] of Object.entries(expectedAssets)) {
    if (!equalBytes(read(path), bytes)) refuse("record-integrity", path, `${path} is not the exact projection of verified public facts`);
  }
  const bundledInspectSelections = [...inspectSelections.entries()];
  const bundledInspectSelection = bundledInspectSelections.length === 1
    ? bundledInspectSelections[0]
    : undefined;
  const runtimeMethod = bundledInspectSelection === undefined
    ? undefined
    : describeInspectRuntimeMethod(
      bundledInspectSelection[1],
      bundledInspectSelection[0],
      run.policy.evaluation,
    );
  return {
    verification: {
      ...(checked.manifest.format === BUNDLE_V10_FORMAT
        ? { format: checked.manifest.format, capabilities: checked.manifest.capabilities }
        : { format: checked.manifest.format }),
      identity: checked.identity,
      checks,
      signers: legacyBundleSigners(trust, new Set(verdictCatalog.verdicts.map((verdict) => verdict.evaluator))),
      ...identities,
      ...(runtimeMethod === undefined ? {} : { runtimeMethod }),
      ...(anchorReport === undefined ? {} : { anchors: anchorReport }),
      ...(disclosureReport === undefined ? {} : { disclosure: disclosureReport }),
      ...(qualification === undefined ? {} : {
        qualification: {
          publicationGrade: qualification.publicationGrade,
          truthAdmission: qualification.truthAdmission,
          candidateClasses: qualification.candidateClasses,
          strata: qualification.strata,
          // Derived, not declared (spec §1.6 rule 4): a count that is a constant is not a count.
          armCount: qualification.arms.length,
          itemCount: qualification.items.length,
          exclusionCount: qualification.exclusions.length,
        },
      }),
    },
    ...(comparison === undefined ? {} : { comparison }),
    snapshot: checked,
  };
}

/** Verifies a bundle without exposing its authenticated byte snapshot. */
export async function verifyPublicBundle(
  bundleDir: string,
  deps: VerifyPublicBundleDeps = {},
): Promise<PublicBundleVerificationResult> {
  return (await verifyPublicBundleSnapshot(bundleDir, deps)).verification;
}
