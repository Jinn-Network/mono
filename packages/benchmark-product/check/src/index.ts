export { verifyPublicBundle, verifyPublicBundleSnapshot } from "./verify.js";
export type {
  PublicBundleVerificationCheck,
  PublicBundleVerificationResult,
  VerifiedPublicBundleSnapshot,
  VerifyPublicBundleDeps,
} from "./verify.js";
// Signer roles in reader terms. The verifier's human surface prints these; the identifiers they
// were derived from stay on the `--json` surface (issue #3024). The extractors themselves stay
// internal: each has an authenticated-bytes precondition its signature cannot express.
export type { PublicBundleSigner, PublicBundleSignerRole } from "./signers.js";
export { derivePublicComparison } from "./comparison.js";
export type {
  DerivePublicComparisonInput,
  PublicComparisonCell,
  PublicComparisonOutput,
  PublicComparisonTask,
  PublicComparisonVerdict,
  PublicComparisonView,
  PublicDescriptiveComparison,
} from "./comparison.js";
export { buildPublicAssets } from "./assets.js";
export {
  ClaimTaskSelectionSectionSchema,
  assertTaskSelectionConsistency,
  assertTaskSelectionDeclaration,
  deriveClaimTaskSelection,
  taskSelectionContradiction,
} from "./profile/task-selection.js";
export type { ClaimTaskSelectionSection } from "./profile/task-selection.js";
export type { PublicAssetBinaryQualification, PublicAssetInput } from "./assets.js";
// The three node:crypto ports the RFC 3161 anchor rule engine injects
// (anchor-evidence design §6.1 "Placement"). They live in `@jinn-network/verify`
// and are re-exported here for the product core, which reads them from this package.
export {
  anchorCertificateReader,
  anchorChainVerifier,
  anchorSignatureVerifier,
  nodeCryptoAnchorPorts,
} from "@jinn-network/verify";
// The `integrity-anchors` check (anchor-evidence design §8), shared by `bundle verify` and the
// workspace-side `run.verify` so the two cannot become two implementations.
export { evaluateIntegrityAnchors } from "./anchor/check.js";
export type {
  AnchorProofStatus,
  AnchorSubjectOutcome,
  AnchorSubjectReport,
  AnchorVerificationEntry,
  EvaluateIntegrityAnchorsInput,
  IntegrityAnchorsReport,
  PublicBundleAnchorTrustMaterial,
} from "./anchor/check.js";
export type {
  InspectRuntimeMethodDisclosure,
  InspectScoringProjectionDisclosure,
} from "./profile/inspect-disclosure.js";
// The anchored-closure projection (anchor-evidence design §7.4, §9.2). Single-sourced here rather
// than mirrored into the product core, so the producer's claim section and the verifier's rebuild
// of it cannot drift -- the byte-compare depends on them being one function.
export {
  ANCHORED_PRE_REGISTRATION,
  ANCHORED_TRUST_ROOT,
  ClaimAnchorProjectionError,
  ClaimAnchorSchema,
  SELF_RUN_TRUST_ROOT,
  STRUCTURAL_PRE_REGISTRATION,
  additionalLockAnchorLine,
  anchoredPreRegistration,
  anchoredPreRegistrationSentence,
  anchoredTrustRoot,
  anchoredVenueLimits,
  carriedMatrixAnchors,
  deriveClaimAnchors,
  governingLockAnchors,
  matrixAnchorLine,
} from "./profile/anchor-claims.js";
export type {
  CarriedAnchorRecord,
  ClaimAnchor,
  ClaimAnchorFacts,
  ClaimAnchorSubject,
  DeriveClaimAnchorsInput,
  OpenTimestampsClaimAnchorFacts,
  Rfc3161ClaimAnchorFacts,
} from "./profile/anchor-claims.js";
export {
  BUNDLE_FORMAT,
  BUNDLE_V4_FORMAT,
  BUNDLE_V6_FORMAT,
  BUNDLE_V7_FORMAT,
} from "./legacy-closures.js";
export {
  BUNDLE_V5_FORMAT,
  BUNDLE_V8_FORMAT,
  BUNDLE_V10_FORMAT,
  SUPPORTED_BUNDLE_FORMATS,
} from "./manifest.js";
// The capability registry and its derivations (bundle-capability-composition design §4, issue
// #3403). Single-sourced here for the reason the two projections around it are: the product core
// imports this package, so the vector a producer emits and the closure a verifier derives from it
// come from one registry rather than from two lists that must be kept in step.
export {
  ANCHORING_CAPABILITY,
  BINARY_QUALIFICATION_CAPABILITY,
  CAPABILITY_REGISTRY,
  CapabilityVectorSchema,
  DISCLOSURE_SPECIFICATION_CAPABILITY,
  EXTERNAL_IMPORT_CAPABILITY,
  OWNER_CONTROLLED_PUBLICATION_CAPABILITY,
  TASK_SELECTION_CAPABILITY,
  TERMINAL_BENCH_21_COMPARABILITY_CAPABILITY,
  SUITE_COMPARABILITY_CAPABILITY,
  activeCapabilityVector,
  composeClosure,
  expectedChecks,
  readerInstructions,
} from "./capabilities.js";
export type {
  CapabilityActivationFacts,
  CapabilityEntry,
  CapabilityToken,
  ComposedClosure,
} from "./capabilities.js";
// The disclosed-closure projection and check (disclosure-specification-record design §6.4/§6.6/§7,
// issue #2839). Single-sourced here for exactly the reason the anchored projection above is: the
// product core imports this package, so the producer's claim section and the verifier's rebuild of
// it are one function, and the byte-compare is a comparison of outputs rather than of guesses.
export {
  ClaimDisclosureSectionSchema,
  DISCLOSURE_ROLE_BINDING,
  DISCLOSURE_SPECIFICATION_BUNDLE_ROLE,
  DisclosureProjectionError,
  assertDisclosureSpecification,
  deriveDisclosureSpecification,
} from "./profile/disclosure.js";
export type {
  AssertDisclosureSpecificationInput,
  ClaimDisclosureSection,
  DisclosureSpecificationReport,
} from "./profile/disclosure.js";
export {
  ClaimExternalImportSectionSchema,
  EXTERNAL_IMPORT_BUNDLE_MEMBER,
  EXTERNAL_IMPORT_MARKER_PROTOCOL,
  ExternalImportMarkerSchema,
  IMPORTED_RUN_PINNING_LIMIT,
  assertExternalImport,
  buildExternalImportMarker,
  canonicalExternalImportMarkerBytes,
  deriveClaimExternalImport,
  dumpIdentityFromBytes,
  parseExternalImportMarker,
} from "./profile/external-import.js";
export type {
  ClaimExternalImportSection,
  ExternalImportMarker,
} from "./profile/external-import.js";
// The sixth sealed venue sentence (issue #3401). Single-sourced here so the producer's sealed copy
// and the verifier's rebuild are the same bytes.
export {
  ClaimOwnerControlledPublicationSectionSchema,
  OWNER_CONTROLLED_PUBLICATION_LIMIT,
  assertOwnerControlledPublicationLimitations,
} from "./profile/owner-controlled-publication.js";
export type { ClaimOwnerControlledPublicationSection } from "./profile/owner-controlled-publication.js";
// The Terminal-Bench 2.1 comparability sentence, its claim section, the pinned official slate, and
// the coverage rule (operator rulings of 2026-10-06). Single-sourced here so the producer's sealed
// copy and the verifier's rebuild are the same bytes, and so the producer can run the verifier's
// own assertion before it seals a Report.
export {
  ClaimTerminalBench21ComparabilitySectionSchema,
  OFFICIAL_SUITE_SLATE_EXTENSION,
  TERMINAL_BENCH_21_COMPARABILITY_LIMIT,
  TERMINAL_BENCH_21_IMPORT_HARNESS,
  assertTerminalBench21ComparabilityDeclaration,
  assertTerminalBench21ComparabilityLimitations,
  carriesOfficialTerminalBench21Slate,
  deriveClaimTerminalBench21Comparability,
  projectClaimTerminalBench21Comparability,
} from "./profile/terminal-bench-2-1-comparability.js";
export type {
  ClaimTerminalBench21ComparabilitySection,
  TerminalBench21ComparabilityInput,
  TerminalBench21ComparabilityProjection,
} from "./profile/terminal-bench-2-1-comparability.js";
export { TERMINAL_BENCH_21_PINS } from "./profile/terminal-bench-2-1-pins.js";
export { SUITE_COVERAGE, coverageFromSelectedNames, namedSliceTaskNames } from "./profile/suite-coverage.js";
export type { SuiteCoverage } from "./profile/suite-coverage.js";
// The suite-comparability rules, the suite-protocol selection grammar, and the carriage a bundle
// declaring `suite-comparability` re-derives them from (issues #4759, #4761, #4762). Single-sourced
// here for the reason the coverage rule above is: core's `report` and `materialize` run the
// implementation the checker re-derives with.
export {
  SUITE_PROTOCOL_IDS,
  SUITE_NOT_LEADERBOARD_READY_LIMITATION,
  SUITE_NOT_LEADERBOARD_READY_LIMITATION_3_0,
  SWE_BENCH_VERIFIED_NOT_LEADERBOARD_READY_LIMITATION,
  APEX_SWE_DEV_NOT_LEADERBOARD_READY_LIMITATION,
  DEEPSWE_NOT_LEADERBOARD_READY_LIMITATION,
  INSPECT_EVAL_NOT_LEADERBOARD_READY_LIMITATION,
  APEX_AGENTS_NOT_LEADERBOARD_READY_LIMITATION,
  INSPECT_EVAL_SUBMIT_CLOSED_SENTENCE,
  SUITE_LIMITATION_SENTENCES,
  matchesEarlierDeepSweLimitations,
  methodLeaderboardEligible,
  deriveSuiteComparability,
  suiteLeaderboardLimitation,
  officialHarborExecutionConformance,
  officialPierExecutionConformance,
  SWE_BENCH_HARNESS_ADAPTER_ID,
  SWE_BENCH_VERIFIED_DEFAULT_TIMEOUT_SECONDS,
  officialSwebenchHarnessConformance,
  ARCHIPELAGO_ADAPTER_ID,
  APEX_AGENTS_DEFAULT_MAX_STEPS,
  APEX_AGENTS_DEFAULT_TIMEOUT_SECONDS,
  APEX_AGENTS_JUDGE_MODEL,
  APEX_AGENTS_JUDGE_THINKING,
  APEX_AGENTS_REACT_AGENT_ID,
  ARCHIPELAGO_COMMIT_PIN,
  officialArchipelagoConformance,
  APEX_SWE_DEV_ADAPTER_ID,
  APEX_SWE_DEV_DEFAULT_TIMEOUT_SECONDS,
  officialApexSweDevConformance,
  officialInspectEvalConformance,
} from "./profile/suite-comparability.js";
export type { SuiteComparability, SuiteProtocolId, DeriveSuiteComparabilityInput } from "./profile/suite-comparability.js";
export {
  SUITE_PROTOCOL_PROFILE,
  SUITE_PROTOCOL_SELECTION_ROLE,
  SUITE_PROTOCOL_SELECTION_SCHEMA,
  TerminalBench21SuiteProtocolSelectionSchema,
  TerminalBench30SuiteProtocolSelectionSchema,
  SwebenchVerifiedSuiteProtocolSelectionSchema,
  ApexAgentsSuiteProtocolSelectionSchema,
  ApexSweDevSuiteProtocolSelectionSchema,
  DeepSweV11SuiteProtocolSelectionSchema,
  InspectEvalSuiteProtocolSelectionSchema,
  SuiteProtocolSelectionSchema,
} from "./profile/suite-protocol-selection.js";
export type {
  SuiteProtocolSelection,
  TerminalBench21SuiteProtocolSelection,
  TerminalBench30SuiteProtocolSelection,
  SwebenchVerifiedSuiteProtocolSelection,
  ApexAgentsSuiteProtocolSelection,
  ApexSweDevSuiteProtocolSelection,
  DeepSweV11SuiteProtocolSelection,
  InspectEvalSuiteProtocolSelection,
} from "./profile/suite-protocol-selection.js";
export {
  HARBOR_SELECTION_ROLE,
  SWE_BENCH_VERIFIED_SELECTION_ROLE,
  APEX_AGENTS_SELECTION_ROLE,
  APEX_SWE_DEV_SELECTION_ROLE,
  INSPECT_EVAL_SELECTION_SCHEMA,
  INSPECT_EVAL_IMPORTED_LOG_OUTPUT,
  TERMINAL_BENCH_2_1_LEADERBOARD_DATASET_REF,
  TERMINAL_BENCH_3_0_LEADERBOARD_DATASET_REF,
  DEEP_SWE_V11_LEADERBOARD_GIT_SHA,
  DEEP_SWE_V11_LEADERBOARD_TASKS_TREE_SHA,
  DEEP_SWE_V11_LEADERBOARD_TASK_COUNT,
  SWE_BENCH_VERIFIED_LEADERBOARD_DATASET_REVISION,
  SWE_BENCH_VERIFIED_LEADERBOARD_INSTANCE_COUNT,
  APEX_AGENTS_LEADERBOARD_DATASET_REVISION,
  APEX_AGENTS_LEADERBOARD_TASK_COUNT,
  SUITE_EVIDENCE_BUNDLE_MEMBER,
  SUITE_EVIDENCE_FORMAT,
  SUITE_EVIDENCE_ROLE,
  SUITE_PROTOCOL_SELECTION_BUNDLE_ROLE,
  SWE_BENCH_HARNESS_EVIDENCE_ROOT,
  ARCHIPELAGO_EVIDENCE_ROOT,
  SWE_BENCH_PREDICTIONS_PATH,
  SuiteEvidenceIndexSchema,
  accountSuiteArmCells,
  allArmsRunComplete,
  apexAgentsSuiteMethodFacts,
  apexSweDevSuiteMethodFacts,
  archipelagoGradeRelativePath,
  archipelagoGradesPresent,
  assessArmRunComplete,
  atifOnRetainedJob,
  buildSuiteEvidenceIndex,
  deriveSuiteComparabilityFromEvidence,
  harborJobEvidenceRoot,
  harborJobEvidenceTree,
  harborSuiteMethodFacts,
  harborTrialConfigProjection,
  harborTrialDirectory,
  inspectEvalSuiteMethodFacts,
  readRegisteredSuiteSelection,
  registeredSuiteRows,
  rewardJsonOnRetainedJob,
  suiteEvidenceTreeFromFiles,
  suiteSelectionBytes,
  swebenchHarnessReportRelativePath,
  swebenchHarnessReportsPresent,
  swebenchModelNameOrPath,
  swebenchRunId,
  swebenchSuiteMethodFacts,
} from "./profile/suite-evidence.js";
// The Inspect selection grammar (issue #5255). Single-sourced here for the reason the suite-protocol
// grammar above is: core seals a selection with the schemas the checker parses it with.
export {
  INSPECT_ADAPTER_ID,
  SUPPORTED_INSPECT_VERSION,
  SUPPORTED_INSPECT_WHEEL_SHA256,
  SUPPORTED_INSPECT_EVALS_VERSION,
  SUPPORTED_OPENAI_SDK_VERSION,
  SUPPORTED_OCI_PYTHON_VERSION,
  SUPPORTED_OCI_PLATFORM,
  INSPECT_SELECTION_SCHEMA,
  INSPECT_SANDBOX_SELECTION_SCHEMA,
  INSPECT_MULTI_SCORER_SELECTION_SCHEMA,
  INSPECT_MULTI_SCORER_SANDBOX_SELECTION_SCHEMA,
  INSPECT_SANDBOX_PROTOCOL,
  INSPECT_SANDBOX_PROVIDER,
  INSPECT_SANDBOX_PACKAGE_VERSION,
  INSPECT_ARM_REQUIREMENT_KEY,
  InspectScoreProjectionSchema,
  InspectScoringRequestSchema,
  InspectArmConfigurationSchema,
  InspectRunOptionsSchema,
  InspectSandboxPolicySchema,
  InspectOciRuntimeIdentitySchema,
  InspectSelectionManifestSchema,
  InspectSelectionTemplateSchema,
  isInspectMultiScorerSelection,
} from "./profile/inspect-manifest.js";
export type {
  InspectScoreProjection,
  InspectScoringRequest,
  InspectScoringSelectionRequest,
  InspectSelectionTemplate,
  InspectArmConfiguration,
  InspectRunOptions,
  InspectSelectionManifest,
  InspectMultiScorerSelectionManifest,
  InspectSandboxPolicy,
} from "./profile/inspect-manifest.js";
export { assignHarborTrialAttempt, harborTrialAttemptNumber, harborTrialTaskName } from "./profile/harbor-trial.js";
export type {
  ArmRunComplete,
  MatrixCellAccount,
  RegisteredSuiteSelection,
  SuiteDerivation,
  SuiteEvidenceIndex,
  SuiteEvidenceTree,
  SuiteMethodFacts,
} from "./profile/suite-evidence.js";
export type { BundleManifest, SupportedBundleFormat, VerifiedBundleSnapshot } from "./manifest.js";
export * from "./admission/index.js";
export * from "./schema.js";
export * from "./assembly-v3.js";
export * from "./profile/binary-judge-manifest.js";
export * from "./profile/binary-qualification.js";
export {
  COMPOSED_CLAIM_PACKAGE_SCHEMA_ID,
  ClaimPackageSchema,
  DISCLOSED_CLAIM_PACKAGE_SCHEMA_ID,
} from "./profile/claim.js";
export type { ClaimPackage } from "./profile/claim.js";
export { firstDifference } from "./profile/claim-consistency.js";
export {
  NOT_FETCHED_CHECK,
  bundleIdentityLabel,
  describeRecomputedChecks,
  isMetadataFirstBundle,
  summarizeVerificationOutcome,
} from "./outcome.js";
export type {
  VerificationCheckName,
  VerificationCheckOutcome,
  VerificationCheckState,
  VerificationOutcome,
} from "./outcome.js";
export { VERIFIER_VERSION, renderVerifiedBundle, runVerifierCli } from "./cli.js";
// The reader's own timestamp-proof wording, shared with the product's workspace `verify` so one
// claimant meets one name for each outcome on both surfaces (issue #5241), and for each record a
// proof covers (issue #5278).
export { renderTimestampCoverage, timestampProofEvaluationNote, timestampSubjectName } from "./cli.js";
export type { VerifierCliDeps, VerifierCliResult } from "./cli.js";
export {
  LEGACY_PROMPTED_BINARY_QUALIFICATION_VERIFICATION_COMMAND,
  PROMPTED_BINARY_QUALIFICATION_COMPATIBLE_VERIFICATION_COMMAND,
  PROMPTED_BINARY_QUALIFICATION_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_VERIFICATION_CHECKS,
  PUBLIC_BUNDLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V4_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V4_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V6_CHECKS,
  PUBLIC_BUNDLE_V6_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V6_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V7_CHECKS,
  PUBLIC_BUNDLE_V7_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V7_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_VERIFIER_MAJOR,
  PUBLIC_BUNDLE_V4_VERIFIER_MAJOR,
} from "./legacy-closures.js";
export {
  PUBLIC_BUNDLE_V5_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V5_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V8_CHECKS,
  PUBLIC_BUNDLE_V8_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V8_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V10_COMPATIBLE_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_V10_VERIFICATION_COMMAND,
  PUBLIC_BUNDLE_VERIFICATION_INSTRUCTIONS,
} from "./reader-instructions.js";
// The deterministic public-repository projection of a bundle's freeze artifacts (issue #2870).
// It lives in the standalone verifier because a third party holding only this package and a
// published bundle must be able to regenerate the tree and diff it -- one renderer, no second
// implementation for the producer to drift from.
export {
  FREEZE_REPO_BUNDLE_MEMBERS,
  FREEZE_REPO_BUNDLE_SUPPORT,
  FREEZE_REPO_FORMAT,
  FREEZE_REPO_MANIFEST_FILENAME,
  FREEZE_REPO_ROLES,
  exportFreezeRepo,
  freezeRepoCommitId,
  isSpdxLicenseExpression,
  renderFreezeRepo,
  spdxLicenseProblem,
  verifyFreezeRepo,
  verifyFreezeRepoSnapshot,
} from "./freeze-repo.js";
export type {
  FreezeRepoBundleSupport,
  FreezeRepoDifference,
  FreezeRepoDifferenceKind,
  FreezeRepoExportResult,
  FreezeRepoPublication,
  FreezeRepoSourceLicence,
  FreezeRepoTree,
  FreezeRepoVerificationResult,
  ExecutableBitSkipReason,
} from "./freeze-repo.js";
// `beacon-binding/1` (issue #2976): the post-seal public-randomness binding, and the report face
// that states which binding a run carries. Single-sourced here for the same reason the anchored
// projection is -- the product core imports this package, so producer and reader run one function.
export {
  BEACON_BINDING_PROCEDURE,
  BEACON_SOURCES,
  BEACON_SOURCE_IDS,
  MAX_BEACON_ROUND,
  BeaconReferenceSchema,
  BeaconSourceIdSchema,
  RunBindingError,
  RunBindingSchema,
  beaconIndexWord,
  beaconRoundInstant,
  computeBeaconOrder,
  requiredBeaconRound,
  verifyRunBinding,
} from "./binding/beacon-binding.js";
export type {
  BeaconOrderParams,
  BeaconOrderResult,
  BeaconPostSealBasis,
  BeaconReference,
  BeaconRoundBasis,
  BeaconSourceBasis,
  BeaconSourceDefinition,
  BeaconSourceId,
  BeaconSourceTimeBasis,
  RequiredBeaconRound,
  RunBinding,
  VerifiedRunBinding,
} from "./binding/beacon-binding.js";
export { runBindingClass, runBindingSentence, runBoundVenueLimits } from "./binding/report-face.js";
export type { RunBindingClass } from "./binding/report-face.js";
// Reader-legible publisher identity (issue #2983): a signing key bound to a domain by a proof the
// key holder serves themselves. The document is reader-supplied trust material, like an RFC 3161
// root -- no bundle format carries it -- and the sentences live here so the producer that mints a
// binding and the reader that checks one render the same words.
export {
  DOMAIN_BINDING_FORMAT,
  DOMAIN_BINDING_MECHANISMS,
  DOMAIN_BINDING_MECHANISM_NAMES,
  DomainBindingDocumentSchema,
  DomainBindingStatementSchema,
  domainBindingProof,
  domainBindingStatementBytes,
  verifyDomainBinding,
} from "./identity/domain-binding.js";
export type {
  DomainBindingDocument,
  DomainBindingMechanism,
  DomainBindingProof,
  DomainBindingStatement,
  VerifiedDomainBinding,
} from "./identity/domain-binding.js";
export {
  ed25519PublicKeyBytesFromDidKey,
  ed25519PublicKeyFromDidKey,
  keyFingerprintFromDidKey,
} from "./identity/did-key.js";
export {
  publisherIdentityClass,
  publisherIdentityLines,
  publisherIdentitySentence,
} from "./identity/report-face.js";
export type { PublisherIdentityClass } from "./identity/report-face.js";
// The declared denominator beside the strict all-slots one (issue #2977). Exported for the same
// single-sourcing reason as the binding report face above: the product core depends on this
// package, so every surface that shows the pair derives it from one function.
export { armDenominators } from "./denominators.js";
export type { ArmDenominators, PlannedSlotAccounting } from "./denominators.js";
