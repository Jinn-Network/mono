// The Inspect selection grammar lives in the checker, which parses the exact selection a bundle
// carries (`@colophon-claims/check`, `profile/inspect-manifest.ts`, issue #5255). Re-exported here
// so every producer in this package keeps importing it from this module and seals only what the
// implementation the checker runs accepts.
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
} from "@colophon-claims/check";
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
} from "@colophon-claims/check";

const SECRETISH_KEY = /(?:^|[_-])(api[_-]?key|authorization|credential|password|private[_-]?key|secret|token)(?:$|[_-])/iu;
const SECRETISH_VALUES = [
  /(?:^|\s)sk-(?:proj-)?[A-Za-z0-9_-]{16,}(?:$|\s)/u,
  /(?:^|\s)(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?:$|\s)/u,
  /(?:^|\s)AKIA[A-Z0-9]{16}(?:$|\s)/u,
  /-----BEGIN (?:EC |OPENSSH |RSA )?PRIVATE KEY-----/u,
  /(?:^|\s)Bearer\s+[A-Za-z0-9._~-]{16,}(?:$|\s)/u,
  /(?:^|\s)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:$|\s)/u,
] as const;

/** Sealed runtime configuration is public-safe metadata, never a credential carrier. */
export function assertNoSecretLikeConfiguration(value: unknown, path = "selection"): void {
  if (typeof value === "string") {
    if (SECRETISH_VALUES.some((pattern) => pattern.test(value))) {
      throw new TypeError(`${path} contains a credential-shaped value and cannot be sealed into an Inspect selection`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoSecretLikeConfiguration(entry, `${path}.${index}`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRETISH_KEY.test(key)) {
      throw new TypeError(`${path}.${key} looks credential-bearing and cannot be sealed into an Inspect selection`);
    }
    assertNoSecretLikeConfiguration(entry, `${path}.${key}`);
  }
}
