// SPDX-License-Identifier: Apache-2.0

/**
 * Coverage for `verifyBinaryJudgmentAdmissionClosure`'s screened-operator-sampled admission path
 * (judge-path program packet P6, spec
 * `docs/superpowers/specs/2026-08-19-judge-path-delta-contracts.md` §6.4, §6.5). This is the
 * verifier's independent replay of the five §6.5 recomputations -- coverage, sample membership
 * (via S2's `screening-sample/1`), required hand checks, sample agreement rate, and per-row
 * admission plus ledger closure -- run from the sealed screening table plus the closure's own
 * accepted/excluded item sets, and nothing else.
 *
 * `BinaryJudgmentAdmissionClosurePorts` is the injected boundary (docs/runbooks/testing.md: "Wire
 * a fake"): `resolveExactRecord` reads from an in-memory content-addressed store this file builds,
 * and the two signature ports are permissive fakes that trust every keyId -- what this file tests
 * is the admission LOGIC, not the underlying DSSE/ed25519 machinery, which is exercised elsewhere.
 *
 * All digests are the REAL sha256 of REAL constructed bytes (`recordDigest`/`sealDocument`):
 * `resolve()` re-hashes every resolved record and refuses a mismatch, so placeholder digests
 * cannot be used here the way pure-schema tests use them. Every item id, seed, and string is
 * synthetic, per the spec's §0.3 license law.
 */

import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  BINARY_ACCEPT_REJECT_PARSER_IDENTITY,
  BINARY_JUDGMENT_ANALYSIS_CONTEXT_FORMAT_URI,
  BINARY_JUDGMENT_INSTRUMENT_FORMAT_URI,
  BINARY_JUDGMENT_LABEL_RESOLUTION_FORMAT_URI,
  BINARY_JUDGMENT_RESPONSE_MEDIA_TYPE,
  BinaryJudgmentAnalysisContextSchema,
  BinaryJudgmentLabelResolutionSchema,
  BinaryJudgmentPayloadSchema,
  binaryJudgmentPromptTemplateDigest,
  canonicalJsonBytes,
  compareCodeUnitStrings,
  recordDigest,
  sealBinaryJudgmentInstrument,
  sealDocument,
  type BinaryJudgmentAnalysisContext,
  type BinaryJudgmentLabelResolution,
  type BinaryJudgmentPayload,
} from "@jinn-network/task-execution-profiles";
import { sealDsseEnvelope } from "@jinn-network/trust-core";
import { BINARY_JUDGMENT_HUMAN_REVIEW_EVALUATION_SPEC_SEALED, HUMAN_REVIEW_FORM_SEALED } from "./application.js";
import {
  BINARY_JUDGMENT_ADMISSION_MANIFEST_PROTOCOL,
  HUMAN_REVIEW_OPERATOR_ASSERTION_MEDIA_TYPE,
  HUMAN_REVIEW_OPERATOR_ASSERTION_PROTOCOL,
  HUMAN_REVIEW_REPLACEMENT_LEDGER_PROTOCOL,
  SCREENING_REVEAL_RECEIPT_MEDIA_TYPE,
  SCREENING_REVEAL_RECEIPT_PROTOCOL,
  SCREENING_TABLE_MEDIA_TYPE,
  SCREENING_TABLE_V2_MEDIA_TYPE,
  SCREENING_TABLE_PROTOCOL,
  SCREENING_TABLE_V2_PROTOCOL,
  PROMPTED_SCREENING_PROCEDURE_PROTOCOL,
  PROMPTED_SCREENING_PROFILE,
  SCREENING_POOL_PROTOCOL,
  SCREENING_POOL_CANDIDATE_CLASSES,
  SCREENING_POOL_STRATA,
  SCREENING_SAMPLE_COMMITMENT_PROTOCOL,
  BinaryJudgmentAdmissionManifestSchema,
  HumanReviewOperatorAssertionSchema,
  HumanReviewReplacementLedgerSchema,
  ScreeningRevealReceiptSchema,
  ScreeningTableSchema,
  ScreeningTableV2Schema,
  PromptedScreeningProcedureV1Schema,
  ScreeningPoolV1Schema,
  ScreeningSampleCommitmentV1Schema,
  type HumanReviewReplacementLedgerEntrySchema,
  type ScreeningRow,
  type PromptedScreeningRowV2,
} from "./contracts.js";
import {
  BinaryJudgmentAdmissionClosureError,
  verifyBinaryJudgmentAdmissionClosure,
  type BinaryJudgmentAdmissionClosurePorts,
} from "./verification.js";
import { computeScreeningPoolDigest, computeScreeningSample } from "./screening-sample.js";

// --- fixture kit -------------------------------------------------------------------------------

const DRAFT_ID = "urn:uuid:11111111-1111-4111-8111-111111111111";
const ADMITTED_AT = "2026-08-20T09:00:00.000Z";
const OPERATOR_KEY = "urn:jinn:key:operator-truth-attestor-1";
const SCREENING_ATTESTOR_KEY = "urn:jinn:key:screening-reveal-attestor-1";

function itemId(seed: number): string {
  const hex = seed.toString(16).padStart(12, "0");
  return `urn:uuid:00000000-0000-4000-8000-${hex}`;
}

class Store {
  private readonly records = new Map<string, Uint8Array>();

  put(bytes: Uint8Array): `sha256:${string}` {
    const digest = recordDigest(bytes);
    this.records.set(digest, bytes);
    return digest;
  }

  seal<T>(schema: z.ZodType<T>, value: T): { readonly digest: `sha256:${string}`; readonly value: T } {
    const parsed = schema.parse(value);
    const sealed = sealDocument(parsed);
    this.records.set(sealed.digest, sealed.bytes);
    return { digest: sealed.digest, value: parsed };
  }

  sealDsse(payloadBytes: Uint8Array, payloadType: string, keyId: string): `sha256:${string}` {
    const envelopeBytes = sealDsseEnvelope({
      payloadType,
      payloadBytes,
      signatures: [{ keyid: keyId, signature: new Uint8Array([1]) }],
    });
    return this.put(envelopeBytes);
  }

  resolve(digest: `sha256:${string}`): Uint8Array {
    const bytes = this.records.get(digest);
    if (bytes === undefined) throw new Error(`test store: no record for ${digest}`);
    return bytes;
  }

  remove(digest: `sha256:${string}`): void {
    this.records.delete(digest);
  }

  replace(digest: `sha256:${string}`, bytes: Uint8Array): void {
    this.records.set(digest, bytes);
  }

  ports(): BinaryJudgmentAdmissionClosurePorts {
    return {
      resolveExactRecord: (digest) => this.resolve(digest),
      // Permissive fakes (docs/runbooks/testing.md): this suite tests admission LOGIC over an
      // authenticated-boundary interface, not DSSE/ed25519 signature verification itself.
      verifyReviewerSignature: () => true,
      verifyAuthoritySignature: () => true,
    };
  }
}

interface PoolItem {
  readonly itemSha256: `sha256:${string}`;
  readonly itemId: string;
  readonly truthLabel: "CORRECT" | "WRONG";
  readonly candidateClass: string;
  readonly stratum: string;
}

function sealItem(store: Store, seed: number, truthLabel: "CORRECT" | "WRONG"): PoolItem {
  const value: BinaryJudgmentPayload = {
    itemId: itemId(seed),
    question: `question ${seed}`,
    referenceAnswer: `reference ${seed}`,
    candidateAnswer: `candidate ${seed}`,
    provenance: {
      sourceCommitment: `sha256:${seed.toString(16).padStart(64, "0")}`,
      timestamp: "2026-08-01T00:00:00Z",
    },
    sources: [{ digest: { sha256: seed.toString(16).padStart(64, "0") } }],
  };
  const sealed = store.seal(BinaryJudgmentPayloadSchema, value);
  return {
    itemSha256: sealed.digest,
    itemId: sealed.value.itemId,
    truthLabel,
    candidateClass: "factual",
    stratum: "core",
  };
}

function sealAnalysisContext(store: Store, item: PoolItem, labelResolutionSha256: `sha256:${string}`): `sha256:${string}` {
  const value: BinaryJudgmentAnalysisContext = {
    protocol: BINARY_JUDGMENT_ANALYSIS_CONTEXT_FORMAT_URI,
    itemSha256: item.itemSha256,
    itemId: item.itemId,
    labelResolutionSha256,
    truthLabel: item.truthLabel,
    candidateClass: item.candidateClass,
    stratum: item.stratum,
  };
  return store.seal(BinaryJudgmentAnalysisContextSchema, value).digest;
}

function screeningReveal(store: Store, screeningTableSha256: `sha256:${string}`): `sha256:${string}` {
  const bytes = canonicalJsonBytes(ScreeningRevealReceiptSchema.parse({
    protocol: SCREENING_REVEAL_RECEIPT_PROTOCOL,
    draftId: DRAFT_ID,
    screeningTableSha256,
    truthFrozenAt: ADMITTED_AT,
    judgeExecutionState: "not-started",
    attestedBy: "did:key:zScreeningAttestor",
    attestorKeyId: SCREENING_ATTESTOR_KEY,
    attestorRole: "truth-reveal-attestor",
  }));
  return store.sealDsse(bytes, SCREENING_REVEAL_RECEIPT_MEDIA_TYPE, SCREENING_ATTESTOR_KEY);
}

function sealScreenedResolution(
  store: Store,
  item: PoolItem,
  screeningTableSha256: `sha256:${string}`,
  screeningRevealReceiptSha256: `sha256:${string}`,
): { readonly digest: `sha256:${string}`; readonly analysisContextSha256: `sha256:${string}` } {
  const value: BinaryJudgmentLabelResolution = {
    protocol: BINARY_JUDGMENT_LABEL_RESOLUTION_FORMAT_URI,
    itemSha256: item.itemSha256,
    itemId: item.itemId,
    truthLabel: item.truthLabel,
    candidateClass: item.candidateClass,
    stratum: item.stratum,
    resolvedAt: ADMITTED_AT,
    truthAdmission: "screened-operator-sampled",
    screeningTableSha256,
    screeningRevealReceiptSha256,
  };
  const resolution = store.seal(BinaryJudgmentLabelResolutionSchema, value);
  const analysisContextSha256 = sealAnalysisContext(store, item, resolution.digest);
  return { digest: resolution.digest, analysisContextSha256 };
}

function sealOperatorOnlyResolution(store: Store, item: PoolItem): { readonly digest: `sha256:${string}`; readonly analysisContextSha256: `sha256:${string}` } {
  const operatorAssertionSha256 = store.sealDsse(
    canonicalJsonBytes(HumanReviewOperatorAssertionSchema.parse({
      protocol: HUMAN_REVIEW_OPERATOR_ASSERTION_PROTOCOL,
      itemSha256: item.itemSha256,
      truthLabel: item.truthLabel,
      assertedBy: "did:key:zOperator",
      assertedAt: ADMITTED_AT,
      attestorKeyId: OPERATOR_KEY,
      attestorRole: "operator-truth-attestor",
      limitation: "operator-only-not-publication-grade",
    })),
    HUMAN_REVIEW_OPERATOR_ASSERTION_MEDIA_TYPE,
    OPERATOR_KEY,
  );
  const value: BinaryJudgmentLabelResolution = {
    protocol: BINARY_JUDGMENT_LABEL_RESOLUTION_FORMAT_URI,
    itemSha256: item.itemSha256,
    itemId: item.itemId,
    humanReviewEvaluationSpecSha256: BINARY_JUDGMENT_HUMAN_REVIEW_EVALUATION_SPEC_SEALED.digest,
    truthLabel: item.truthLabel,
    candidateClass: item.candidateClass,
    stratum: item.stratum,
    resolvedAt: ADMITTED_AT,
    truthAdmission: "operator-only",
    operatorAssertionSha256,
  };
  const resolution = store.seal(BinaryJudgmentLabelResolutionSchema, value);
  const analysisContextSha256 = sealAnalysisContext(store, item, resolution.digest);
  return { digest: resolution.digest, analysisContextSha256 };
}

function sealFrozenHumanReviewSpec(store: Store): void {
  store.put(BINARY_JUDGMENT_HUMAN_REVIEW_EVALUATION_SPEC_SEALED.bytes);
  store.put(HUMAN_REVIEW_FORM_SEALED.bytes);
}

function screeningInstrumentBytes(): Uint8Array {
  const messages = [
    { role: "developer", segments: [{ literal: "Synthetic screening rubric. Judge only the supplied item. " }] },
    {
      role: "user",
      segments: [
        { literal: "Question: " }, { field: "question" },
        { literal: "\nReference: " }, { field: "referenceAnswer" },
        { literal: "\nCandidate: " }, { field: "candidateAnswer" },
        { literal: "\nEvidence: " }, { field: "evidence" },
      ],
    },
  ] as const;
  const descriptor = {
    uri: "https://fixtures.example.test/screening/prompt",
    digest: { sha256: "a".repeat(64) },
  };
  return sealBinaryJudgmentInstrument({
    protocol: BINARY_JUDGMENT_INSTRUMENT_FORMAT_URI,
    instrumentId: "screening-only",
    messages: messages as never,
    promptTemplateSha256: binaryJudgmentPromptTemplateDigest(messages as never),
    promptSource: descriptor,
    license: { ...descriptor, uri: "https://fixtures.example.test/licenses/synthetic" },
    attribution: { ...descriptor, uri: "https://fixtures.example.test/screening/attribution" },
    model: {
      adapter: "jinn-openai",
      requested: "gpt-5.6-luna",
      generation: {
        reasoningEffort: "low",
        maxOutputTokens: 128,
        store: false,
        background: false,
        stream: false,
        serviceTier: "default",
        tools: [],
        fallbackModels: [],
        retries: 0,
        persistedConversation: false,
        metadata: null,
        promptCacheIdentifier: null,
      },
    },
    response: {
      mediaType: BINARY_JUDGMENT_RESPONSE_MEDIA_TYPE,
      parser: BINARY_ACCEPT_REJECT_PARSER_IDENTITY,
      invalidOutputDecision: "REJECT",
    },
  }).bytes;
}

interface ScreenedFixtureOptions {
  /** One row per pool item; index-aligned with `items`. */
  readonly rows: readonly Pick<ScreeningRow, "screeningVerdict" | "handChecked" | "handVerdict">[];
  /** Which pool items are ADMITTED (get a label-resolution); the rest are excluded, each
   * replaced by `items[0]` (same class/stratum, so a two-item pool is the minimum viable shape). */
  readonly admittedIndices: readonly number[];
  readonly sampleSeed?: string;
  readonly sampleSize?: number;
  readonly ledgerReasonOverride?: string;
  /** Adds one extra, cleanly-admitted table row for an item that gets neither a label-resolution
   * nor a replacement-ledger entry -- a table naming an item outside the accepted+excluded
   * closure (spec §6.5 check (0)). */
  readonly extraUncoveredRow?: boolean;
  readonly screeningInstrumentBytes?: Uint8Array;
  readonly samplingScriptBytes?: Uint8Array;
  readonly rawOutputsBytes?: Uint8Array;
  readonly tableDraftId?: string;
  readonly tableSealedAt?: string;
}

/** Builds the smallest screened-operator-sampled closure that exercises all five §6.5 checks: two
 * pool items sharing one candidate class/stratum, one accepted (item 0, also the excluded item's
 * replacement) and by default one excluded (item 1). */
function buildScreenedClosure(options: ScreenedFixtureOptions): {
  readonly store: Store;
  readonly manifestSha256: `sha256:${string}`;
  /** The bare, parsed table -- exposed so a test can re-seal it under a different (e.g.
   * non-DSSE) mechanism without reconstructing the object from scratch. */
  readonly tableValue: z.infer<typeof ScreeningTableSchema>;
  readonly nestedDigests: {
    readonly instrument: `sha256:${string}`;
    readonly samplingScript: `sha256:${string}`;
    readonly rawOutputs: `sha256:${string}`;
  };
} {
  const store = new Store();
  sealFrozenHumanReviewSpec(store);

  const items = [sealItem(store, 1, "CORRECT"), sealItem(store, 2, "WRONG")];
  const rows: ScreeningRow[] = items.map((item, index) => ({
    itemSha256: item.itemSha256,
    intendedLabel: item.truthLabel,
    screeningVerdict: options.rows[index]!.screeningVerdict,
    handChecked: options.rows[index]!.handChecked,
    ...(options.rows[index]!.handVerdict === undefined ? {} : { handVerdict: options.rows[index]!.handVerdict }),
  }));
  if (options.extraUncoveredRow === true) {
    const uncovered = sealItem(store, 999, "CORRECT");
    rows.push({
      itemSha256: uncovered.itemSha256,
      intendedLabel: uncovered.truthLabel,
      screeningVerdict: "CORRECT",
      handChecked: true,
      handVerdict: "confirm",
    });
  }
  rows.sort((left, right) => (left.itemSha256 < right.itemSha256 ? -1 : left.itemSha256 > right.itemSha256 ? 1 : 0));

  const screeningInstrumentSha256 = store.put(options.screeningInstrumentBytes ?? screeningInstrumentBytes());
  const samplingScriptSha256 = store.put(options.samplingScriptBytes ?? new TextEncoder().encode("synthetic sampling script"));
  const rawOutputsSha256 = store.put(options.rawOutputsBytes ?? new TextEncoder().encode("synthetic raw screening outputs"));
  const tableValue = ScreeningTableSchema.parse({
    protocol: SCREENING_TABLE_PROTOCOL,
    draftId: options.tableDraftId ?? DRAFT_ID,
    screeningInstrumentSha256,
    sampleSeed: options.sampleSeed ?? "synthetic-seed-alpha",
    sampleSize: options.sampleSize ?? rows.length,
    samplingScriptSha256,
    rawOutputsSha256,
    rows,
    sealedAt: options.tableSealedAt ?? ADMITTED_AT,
  });
  // Signed once, DSSE-wrapped on the same sealing path as the other admission records (spec
  // §6.3, final sentence, verbatim; the table schema itself gains no attestorRole field --
  // `sealRoleEvidence` (core/src/operations/human-review.ts:218-233) wraps arbitrary bytes and
  // returns the ENVELOPE digest regardless of payload shape). `screeningTableSha256` therefore
  // names the envelope, exactly like `reviewerRosterSha256`/`revealReceiptSha256` already do.
  const tableDigest = store.sealDsse(canonicalJsonBytes(tableValue), SCREENING_TABLE_MEDIA_TYPE, SCREENING_ATTESTOR_KEY);

  const revealReceiptSha256 = screeningReveal(store, tableDigest);

  const labelResolutionSha256s: `sha256:${string}`[] = [];
  const analysisContextSha256s: `sha256:${string}`[] = [];
  const acceptedByIndex = new Map<number, PoolItem>();
  for (const index of options.admittedIndices) {
    const item = items[index]!;
    const sealed = sealScreenedResolution(store, item, tableDigest, revealReceiptSha256);
    labelResolutionSha256s.push(sealed.digest);
    analysisContextSha256s.push(sealed.analysisContextSha256);
    acceptedByIndex.set(index, item);
  }

  const excludedIndices = items.map((_, index) => index).filter((index) => !options.admittedIndices.includes(index));
  const replacement = acceptedByIndex.get(0) ?? items[0]!;
  const ledgerEntries = excludedIndices.map((index, position) => {
    const excluded = items[index]!;
    const row = rows.find((candidate) => candidate.itemSha256 === excluded.itemSha256)!;
    const agreed = row.screeningVerdict === row.intendedLabel;
    const admitted = row.handChecked ? row.handVerdict === "confirm" : agreed;
    // Flagged (screen disagreed/indeterminate) rows are ALWAYS hand-checked in a passing closure
    // (check 2), so a flagged row's exclusion reason names the screen's own finding regardless of
    // the hand check having run; "screening-hand-excluded" is reserved for the R-3 tie-break
    // alone -- a row the screen AGREED with that the hand check overrode to exclude.
    const derivedReason = admitted
      ? undefined
      : !agreed
        ? (row.screeningVerdict === "indeterminate" ? "screening-indeterminate" : "screening-disagreement")
        : "screening-hand-excluded";
    return {
      excludedItemSha256: excluded.itemSha256,
      replacementItemSha256: replacement.itemSha256,
      candidateClass: excluded.candidateClass,
      stratum: excluded.stratum,
      excludedPoolPosition: index + 1,
      replacementPoolPosition: items.length + position + 1,
      reason: options.ledgerReasonOverride ?? derivedReason ?? "screening-disagreement",
    };
  });

  const ledger = store.seal(HumanReviewReplacementLedgerSchema, {
    protocol: HUMAN_REVIEW_REPLACEMENT_LEDGER_PROTOCOL,
    draftId: DRAFT_ID,
    entries: ledgerEntries as unknown as z.infer<typeof HumanReviewReplacementLedgerEntrySchema>[],
    sealedAt: ADMITTED_AT,
  });

  const manifest = store.seal(BinaryJudgmentAdmissionManifestSchema, {
    protocol: BINARY_JUDGMENT_ADMISSION_MANIFEST_PROTOCOL,
    draftId: DRAFT_ID,
    truthAdmission: "screened-operator-sampled",
    labelResolutionSha256s: [...labelResolutionSha256s].sort(),
    analysisContextSha256s: [...analysisContextSha256s].sort(),
    excludedItemSha256s: excludedIndices.map((index) => items[index]!.itemSha256).sort(),
    replacementLedgerSha256: ledger.digest,
    screeningTableSha256: tableDigest,
    admittedAt: ADMITTED_AT,
  });

  return {
    store,
    manifestSha256: manifest.digest,
    tableValue,
    nestedDigests: {
      instrument: screeningInstrumentSha256,
      samplingScript: samplingScriptSha256,
      rawOutputs: rawOutputsSha256,
    },
  };
}

function refusal(fn: () => void): BinaryJudgmentAdmissionClosureError {
  try {
    fn();
  } catch (cause) {
    if (cause instanceof BinaryJudgmentAdmissionClosureError) return cause;
    throw cause;
  }
  throw new Error("expected verifyBinaryJudgmentAdmissionClosure to refuse");
}

interface PromptedFixture {
  readonly store: Store;
  readonly manifestSha256: `sha256:${string}`;
  readonly nestedDigests: readonly `sha256:${string}`[];
}

function buildPromptedClosure(options: {
  readonly omitRequiredRitsuCheck?: boolean;
  readonly ritsuDecisionAfterSeal?: boolean;
  readonly driftPoolIdentityCommitment?: boolean;
  readonly driftSampleCommitment?: boolean;
  /** Bytes stored as the sample commitment record in place of the well-formed one. */
  readonly sampleCommitmentBytes?: Uint8Array;
  readonly nondeterministicReplacement?: boolean;
} = {}): PromptedFixture {
  const store = new Store();
  sealFrozenHumanReviewSpec(store);
  type PromptedPoolItem = Omit<PoolItem, "candidateClass" | "stratum"> & {
    candidateClass: (typeof SCREENING_POOL_CANDIDATE_CLASSES)[number];
    stratum: (typeof SCREENING_POOL_STRATA)[number];
    slotId: string;
    poolPosition: number;
  };
  const mains: Array<PromptedPoolItem & { poolKind: "main" }> = [];
  let seed = 1000;
  let position = 1;
  let slot = 1;
  for (const candidateClass of SCREENING_POOL_CANDIDATE_CLASSES) for (const stratum of SCREENING_POOL_STRATA) for (let cellIndex = 0; cellIndex < 20; cellIndex += 1) {
    const truthLabel = candidateClass === "correct" ? "CORRECT" as const : "WRONG" as const;
    const base = sealItem(store, seed, truthLabel);
    mains.push({ ...base, candidateClass, stratum, slotId: `slot-${slot.toString().padStart(3, "0")}`, poolPosition: position, poolKind: "main" });
    seed += 1; position += 1; slot += 1;
  }
  const reserves: Array<PromptedPoolItem & { poolKind: "reserve"; reserveOrder: number }> = [];
  for (let reserveIndex = 0; reserveIndex < 424; reserveIndex += 1) {
    const main = mains[reserveIndex % mains.length]!;
    const base = sealItem(store, seed, main.truthLabel);
    reserves.push({ ...base, candidateClass: main.candidateClass, stratum: main.stratum, slotId: main.slotId, poolPosition: position, poolKind: "reserve", reserveOrder: reserveIndex < mains.length ? 1 : 2 });
    seed += 1; position += 1;
  }
  const poolItems = [
    ...mains.map((item) => ({
      itemSha256: item.itemSha256, intendedLabel: item.truthLabel, candidateClass: item.candidateClass,
      stratum: item.stratum, poolPosition: item.poolPosition, slotId: item.slotId, poolKind: "main" as const,
    })),
    ...reserves.map((item) => ({
      itemSha256: item.itemSha256, intendedLabel: item.truthLabel, candidateClass: item.candidateClass,
      stratum: item.stratum, poolPosition: item.poolPosition, slotId: item.slotId, poolKind: "reserve" as const,
      reserveOrder: item.reserveOrder,
    })),
  ];
  const pool = store.seal(ScreeningPoolV1Schema, {
    protocol: SCREENING_POOL_PROTOCOL,
    draftId: DRAFT_ID,
    identityCommitmentSha256: options.driftPoolIdentityCommitment === true
      ? `sha256:${"f".repeat(64)}`
      : computeScreeningPoolDigest(poolItems.map((item) => item.itemSha256)),
    items: poolItems,
    sealedAt: ADMITTED_AT,
  });
  const promptSha256 = store.put(new TextEncoder().encode("Synthetic opaque coordinator prompt.\n"));
  const transcriptSha256 = store.put(new TextEncoder().encode("Synthetic opaque transcript.\n"));
  const scriptSha256 = store.put(new TextEncoder().encode("Synthetic opaque public sampler.\n"));
  const procedure = store.seal(PromptedScreeningProcedureV1Schema, {
    protocol: PROMPTED_SCREENING_PROCEDURE_PROTOCOL,
    procedureId: PROMPTED_SCREENING_PROFILE,
    coordinatorPromptSha256: promptSha256,
    coordinator: { alias: "Sol", model: "gpt-5.6-sol", reasoningEffort: "high", mayOrchestrate: true },
    judgmentAgents: [
      { alias: "Luna", model: "gpt-5.6-luna", reasoningEffort: "medium", maxBatchSize: 32 },
      { alias: "Terra", model: "gpt-5.6-terra", reasoningEffort: "high", maxBatchSize: 16 },
      { alias: "Sol", model: "gpt-5.6-sol", reasoningEffort: "high", maxBatchSize: 8 },
    ],
    toolPolicy: { coordinator: "orchestration-only", judgmentAgents: { web: false, shell: false, repository: false, search: false } },
    output: { alphabet: ["CORRECT", "WRONG", "UNSURE"], invalidOutputDecision: "UNSURE" },
    retry: { maxRetries: 1, onlyWhen: "infrastructure-failure-with-no-model-output", prompt: "identical" },
    transcriptSha256,
    sealedAt: ADMITTED_AT,
  });
  const sample = computeScreeningSample({ itemSha256s: poolItems.map((item) => item.itemSha256), sampleSeed: "synthetic-public-seed", sampleSize: 72 });
  const committedSample = [...sample.sample];
  if (options.driftSampleCommitment === true) {
    const replacement = poolItems.find((item) => !committedSample.includes(item.itemSha256))!;
    committedSample[0] = replacement.itemSha256;
  }
  const commitment = store.seal(ScreeningSampleCommitmentV1Schema, {
    protocol: SCREENING_SAMPLE_COMMITMENT_PROTOCOL,
    draftId: DRAFT_ID,
    poolSha256: pool.digest,
    poolIdentityCommitmentSha256: pool.value.identityCommitmentSha256,
    samplingProcedure: "screening-sample/1",
    sampleSeed: "synthetic-public-seed",
    sampleSize: 72,
    sampleItemSha256s: committedSample.sort(compareCodeUnitStrings),
    committedAt: ADMITTED_AT,
  });
  const sampled = new Set(sample.sample);
  const rows: PromptedScreeningRowV2[] = poolItems.map((item) => ({
    itemSha256: item.itemSha256,
    intendedLabel: item.intendedLabel,
    screeningVerdict: item.intendedLabel,
    ritsuDecision: sampled.has(item.itemSha256)
      ? { checked: true as const, verdict: "confirm" as const, decidedAt: ADMITTED_AT }
      : { checked: false as const },
  })).sort((left, right) => compareCodeUnitStrings(left.itemSha256, right.itemSha256));
  if (options.omitRequiredRitsuCheck === true) {
    const requiredIndex = rows.findIndex((row) => sampled.has(row.itemSha256));
    rows[requiredIndex] = { ...rows[requiredIndex]!, ritsuDecision: { checked: false } };
  }
  if (options.ritsuDecisionAfterSeal === true) {
    const requiredIndex = rows.findIndex((row) => sampled.has(row.itemSha256));
    rows[requiredIndex] = { ...rows[requiredIndex]!, ritsuDecision: { checked: true, verdict: "confirm", decidedAt: "2026-08-20T09:00:01.000Z" } };
  }
  if (options.nondeterministicReplacement === true) {
    const mainIndex = rows.findIndex((row) => row.itemSha256 === mains[0]!.itemSha256);
    rows[mainIndex] = { ...rows[mainIndex]!, ritsuDecision: { checked: true, verdict: "exclude", decidedAt: ADMITTED_AT } };
  }
  const table = ScreeningTableV2Schema.parse({
    protocol: SCREENING_TABLE_V2_PROTOCOL,
    draftId: DRAFT_ID,
    procedureSha256: procedure.digest,
    coordinatorPromptSha256: promptSha256,
    poolSha256: pool.digest,
    sampleCommitmentSha256: options.sampleCommitmentBytes === undefined
      ? commitment.digest
      : store.put(options.sampleCommitmentBytes),
    samplingScriptSha256: scriptSha256,
    transcriptSha256,
    operator: "Ritsu",
    rows,
    sealedAt: ADMITTED_AT,
  });
  const tableSha256 = store.sealDsse(canonicalJsonBytes(table), SCREENING_TABLE_V2_MEDIA_TYPE, SCREENING_ATTESTOR_KEY);
  const revealReceiptSha256 = screeningReveal(store, tableSha256);
  const admittedItems = options.nondeterministicReplacement === true
    ? [...mains.slice(1), reserves[240]!]
    : mains;
  const resolutions = admittedItems.map((item) => sealScreenedResolution(store, item, tableSha256, revealReceiptSha256));
  const ledgerEntries = options.nondeterministicReplacement === true ? [{
    excludedItemSha256: mains[0]!.itemSha256,
    replacementItemSha256: reserves[240]!.itemSha256,
    candidateClass: mains[0]!.candidateClass,
    stratum: mains[0]!.stratum,
    excludedPoolPosition: mains[0]!.poolPosition,
    replacementPoolPosition: reserves[240]!.poolPosition,
    reason: "screening-hand-excluded" as const,
  }] : [];
  const ledger = store.seal(HumanReviewReplacementLedgerSchema, {
    protocol: HUMAN_REVIEW_REPLACEMENT_LEDGER_PROTOCOL,
    draftId: DRAFT_ID,
    entries: ledgerEntries,
    sealedAt: ADMITTED_AT,
  });
  const manifest = store.seal(BinaryJudgmentAdmissionManifestSchema, {
    protocol: BINARY_JUDGMENT_ADMISSION_MANIFEST_PROTOCOL,
    draftId: DRAFT_ID,
    truthAdmission: "screened-operator-sampled",
    labelResolutionSha256s: resolutions.map((entry) => entry.digest).sort(compareCodeUnitStrings),
    analysisContextSha256s: resolutions.map((entry) => entry.analysisContextSha256).sort(compareCodeUnitStrings),
    excludedItemSha256s: ledgerEntries.map((entry) => entry.excludedItemSha256),
    replacementLedgerSha256: ledger.digest,
    screeningTableSha256: tableSha256,
    admittedAt: ADMITTED_AT,
  });
  return {
    store,
    manifestSha256: manifest.digest,
    nestedDigests: [promptSha256, procedure.digest, pool.digest, commitment.digest, scriptSha256, transcriptSha256, tableSha256],
  };
}

// --- operator-only regression: proves the switch/authorityPayload refactor left this path intact

describe("verifyBinaryJudgmentAdmissionClosure: operator-only (regression for items C/E)", () => {
  test("an operator-only closure with one admitted item still verifies", () => {
    const store = new Store();
    sealFrozenHumanReviewSpec(store);
    const item = sealItem(store, 1, "CORRECT");
    const sealed = sealOperatorOnlyResolution(store, item);
    const ledger = store.seal(HumanReviewReplacementLedgerSchema, {
      protocol: HUMAN_REVIEW_REPLACEMENT_LEDGER_PROTOCOL,
      draftId: DRAFT_ID,
      entries: [],
      sealedAt: ADMITTED_AT,
    });
    const manifest = store.seal(BinaryJudgmentAdmissionManifestSchema, {
      protocol: BINARY_JUDGMENT_ADMISSION_MANIFEST_PROTOCOL,
      draftId: DRAFT_ID,
      truthAdmission: "operator-only",
      labelResolutionSha256s: [sealed.digest],
      analysisContextSha256s: [sealed.analysisContextSha256],
      excludedItemSha256s: [],
      replacementLedgerSha256: ledger.digest,
      admittedAt: ADMITTED_AT,
    });

    const result = verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifest.digest, expectedDraftId: DRAFT_ID },
      store.ports(),
    );
    expect(result.publicationGrade).toBe(false);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.truthAdmission).toBe("operator-only");
    expect(result.excluded).toHaveLength(0);
  });
});

describe("verifyBinaryJudgmentAdmissionClosure: prompted screening v2", () => {
  test("verifies the sealed 664-candidate pool, 72-item sample, and balanced 240-item final bank", () => {
    const fixture = buildPromptedClosure();
    const result = verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: fixture.manifestSha256, expectedDraftId: DRAFT_ID },
      fixture.store.ports(),
    );
    expect(result.accepted).toHaveLength(240);
    expect(result.excluded).toHaveLength(0);
    expect(result.screening).toBeUndefined();
    expect(result.promptedScreening?.profile).toBe(PROMPTED_SCREENING_PROFILE);
    expect(result.promptedScreening?.capabilityBoundary).toEqual({
      status: "not-machine-verified",
      machineVerified: ["sealed-pool", "sealed-sample", "signed-table", "operator-decisions", "artifact-integrity"],
      notMachineVerified: [
        "prompt-compliance-not-machine-verified",
        "provider-execution-not-machine-verified",
        "transcript-provenance-not-machine-verified",
        "mutable-model-alias-weights-not-machine-verified",
      ],
    });
    for (const role of ["screening-prompt", "screening-procedure", "screening-pool", "screening-sample-commitment", "screening-transcript"] as const) {
      expect(result.reachableRecords.some((record) => record.roles.includes(role))).toBe(true);
    }
    expect(result.reachableRecords.filter((record) => record.roles.includes("source-item"))).toHaveLength(664);
  });

  test("fails closed when any exact prompted artifact bytes are tampered", () => {
    const fixture = buildPromptedClosure();
    for (const digest of fixture.nestedDigests) {
      const original = fixture.store.resolve(digest);
      fixture.store.replace(digest, new Uint8Array([...original, 0]));
      const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
        { admissionManifestSha256: fixture.manifestSha256, expectedDraftId: DRAFT_ID },
        fixture.store.ports(),
      ));
      expect(error.message).toContain("resolved bytes do not hash");
      fixture.store.replace(digest, original);
    }
  });

  test("fails closed when a sampled item lacks Ritsu's decision", () => {
    const fixture = buildPromptedClosure({ omitRequiredRitsuCheck: true });
    expect(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: fixture.manifestSha256, expectedDraftId: DRAFT_ID },
      fixture.store.ports(),
    )).toThrow(/flagged or sampled but was never hand-checked/u);
  });

  test.each([
    ["pool identity commitment", { driftPoolIdentityCommitment: true }, /identity commitment does not match/u],
    ["public sample membership", { driftSampleCommitment: true }, /public sample membership differs/u],
    ["Ritsu decision timestamp", { ritsuDecisionAfterSeal: true }, /outside the committed-sample-to-table interval/u],
    ["first-admissible reserve", { nondeterministicReplacement: true }, /first admissible candidate/u],
  ] as const)("fails closed on semantic %s drift after canonical resealing", (_name, options, expected) => {
    const fixture = buildPromptedClosure(options);
    expect(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: fixture.manifestSha256, expectedDraftId: DRAFT_ID },
      fixture.store.ports(),
    )).toThrow(expected);
  });

  // #5456: the reader prints this message, so it carries no schema issue list.
  test.each([
    ["the internal form, with a sample size its schema does not admit", { protocol: SCREENING_SAMPLE_COMMITMENT_PROTOCOL, sampleSize: 71 }],
    ["neither form", { note: "not a commitment" }],
  ])("a sample commitment its schema refuses (%s) is refused in one worded line", (_name, record) => {
    const fixture = buildPromptedClosure({ sampleCommitmentBytes: canonicalJsonBytes(record) });
    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: fixture.manifestSha256, expectedDraftId: DRAFT_ID },
      fixture.store.ports(),
    ));
    expect(error.path).toBe("screeningSampleCommitment");
    expect(error.message).toBe("screeningSampleCommitment: screening sample commitment matches neither of its two accepted record forms");
  });
});

// --- screened-operator-sampled: item A's five checks --------------------------------------------

describe("verifyBinaryJudgmentAdmissionClosure: screened-operator-sampled (§6.4, §6.5)", () => {
  test("happy path: one admitted, one excluded-and-replaced (R-3 tie-break), full sample, all hand-checked", () => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" }, // item 0 (intended CORRECT): admitted
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" }, // item 1 (intended WRONG): screen agreed, hand excluded (R-3)
      ],
      admittedIndices: [0],
    });

    const result = verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    );

    expect(result.publicationGrade).toBe(true); // Group A fix (item B)
    expect(result.manifest.truthAdmission).toBe("screened-operator-sampled");
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.truthAdmission).toBe("screened-operator-sampled");
    expect(result.excluded).toHaveLength(1);
    expect(result.excluded[0]!.reason).toBe("screening-hand-excluded"); // R-3 tie-break
    expect(result.reachableRecords.some((record) => record.roles.includes("screening-table"))).toBe(true);
    expect(result.reachableRecords.some((record) => record.roles.includes("screening-reveal-receipt"))).toBe(true);
    expect(result.reachableRecords.some((record) => record.roles.includes("screening-instrument"))).toBe(true);
    expect(result.reachableRecords.some((record) => record.roles.includes("screening-sampling-script"))).toBe(true);
    expect(result.reachableRecords.some((record) => record.roles.includes("screening-raw-outputs"))).toBe(true);
    expect(result.screening?.instrumentSha256).toBeDefined();
  });

  test.each([
    ["instrument", "screeningInstrumentSha256"],
    ["samplingScript", "samplingScriptSha256"],
    ["rawOutputs", "rawOutputsSha256"],
  ] as const)("missing nested %s record refuses closed", (record, expectedPath) => {
    const { store, manifestSha256, nestedDigests } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
    });
    store.remove(nestedDigests[record]);
    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.path).toContain(expectedPath);
    expect(error.message).toMatch(/cannot resolve/);
  });

  test.each([
    ["instrument", "screeningInstrumentSha256"],
    ["samplingScript", "samplingScriptSha256"],
    ["rawOutputs", "rawOutputsSha256"],
  ] as const)("substituted nested %s bytes refuse their table digest", (record, expectedPath) => {
    const { store, manifestSha256, nestedDigests } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
    });
    store.replace(nestedDigests[record], new Uint8Array([0, 255, 1]));
    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.path).toContain(expectedPath);
    expect(error.message).toMatch(/do not hash/);
  });

  test("sampling script and raw outputs remain opaque exact bytes", () => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
      samplingScriptBytes: new Uint8Array([0, 255, 1, 254]),
      rawOutputsBytes: new Uint8Array([255, 0, 253, 2]),
    });
    expect(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    )).not.toThrow();
  });

  test.each([
    ["invalid schema", new TextEncoder().encode("synthetic screening instrument")],
    ["noncanonical JSON", new TextEncoder().encode(JSON.stringify(JSON.parse(new TextDecoder().decode(screeningInstrumentBytes())), null, 2))],
    ["model/profile mismatch", canonicalJsonBytes({
      ...(JSON.parse(new TextDecoder().decode(screeningInstrumentBytes())) as Record<string, unknown>),
      model: {
        ...((JSON.parse(new TextDecoder().decode(screeningInstrumentBytes())) as { model: Record<string, unknown> }).model),
        requested: "gpt-4o-mini-2024-07-18",
      },
    })],
  ] as const)("screening instrument %s refuses under its own valid digest", (_caseName, bytes) => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
      screeningInstrumentBytes: bytes,
    });
    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.path).toBe("screeningTable.screeningInstrumentSha256");
  });

  test.each([
    ["draftId", { tableDraftId: "urn:uuid:22222222-2222-4222-8222-222222222222" }],
    ["sealedAt", { tableSealedAt: "2026-08-20T09:00:01.000Z" }],
  ] as const)("screening table %s must join the admission manifest", (_field, tableOverride) => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
      ...tableOverride,
    });
    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.path).toBe("screeningTable");
    expect(error.message).toMatch(/draft\/time/);
  });

  test("the table is DSSE-sealed (spec §6.3, final sentence): bare canonical table bytes at screeningTableSha256 refuse", () => {
    // §6.9's argument for dropping 240 per-item signatures ("one signature on the whole table")
    // only holds if the table is actually signed once. A bare-canonical-JSON table -- no DSSE
    // envelope, no signature -- is a content commitment, not a signature, and must refuse exactly
    // like a malformed roster or reveal receipt would.
    const { store, manifestSha256, tableValue } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
    });
    const manifestValue = BinaryJudgmentAdmissionManifestSchema.parse(
      JSON.parse(new TextDecoder().decode(store.resolve(manifestSha256))),
    );
    const bareDigest = store.put(canonicalJsonBytes(tableValue));
    const retampered = store.seal(BinaryJudgmentAdmissionManifestSchema, {
      ...manifestValue,
      screeningTableSha256: bareDigest,
    });

    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: retampered.digest, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.message).toMatch(/DSSE/);
  });

  test("check 0 (coverage): a table row naming an item outside accepted+excluded refuses", () => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
      ],
      admittedIndices: [0, 1],
      extraUncoveredRow: true,
    });

    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.message).toMatch(/cover/);
  });

  test("check 2 (required hand checks): a fully-sampled row left un-hand-checked refuses", () => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: false }, // sampleSize === rows.length, so this row IS in-sample
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
      ],
      admittedIndices: [0, 1],
    });

    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.message).toMatch(/hand-checked/);
  });

  // Item 5 (S4): §6.5(1)'s recomputation is the verifier's OWN independent belief about who is
  // sampled -- R-4 rules that the recomputation is authoritative and the operator's sealed script
  // is never executed. This test proves the recomputation actually DRIVES the refusal, not merely
  // that check 2 refuses SOME shape: a five-item pool (bigger than sampleSize) makes membership
  // genuinely non-trivial, `computeScreeningSample` is called with the SAME table inputs the
  // closure itself would use to determine the real two-item sample, and the row left unchecked is
  // deliberately chosen to be a real sample member and NOTHING else (not flagged, agreement is
  // clean) -- so the refusal can only be explained by the recomputed sample, never by an operator
  // claim the table never even makes (there is no "declared sample" field to disagree with).
  test("check 1/2 (sample membership): the recomputed sample, not any operator claim, decides which row needed a hand check", () => {
    const store = new Store();
    sealFrozenHumanReviewSpec(store);
    const poolItems = [1, 2, 3, 4, 5].map((seed) => sealItem(store, seed, "CORRECT"));
    const sampleSeed = "synthetic-membership-disagreement-seed";
    const sampleSize = 2;
    const { sample } = computeScreeningSample({
      itemSha256s: poolItems.map((item) => item.itemSha256),
      sampleSeed,
      sampleSize,
    });
    expect(sample).toHaveLength(sampleSize);
    const sampleSet = new Set(sample);

    // Every row agrees with its own intended label (screeningVerdict === intendedLabel), so
    // nothing is flagged -- ONLY the recomputed sample can require a hand check here. Every row
    // OUTSIDE the sample is hand-checked; every row INSIDE it is deliberately left unchecked.
    const rows = poolItems
      .map((item) => ({
        itemSha256: item.itemSha256,
        intendedLabel: item.truthLabel,
        screeningVerdict: item.truthLabel,
        handChecked: !sampleSet.has(item.itemSha256),
        ...(sampleSet.has(item.itemSha256) ? {} : { handVerdict: "confirm" as const }),
      }))
      .sort((left, right) => (left.itemSha256 < right.itemSha256 ? -1 : left.itemSha256 > right.itemSha256 ? 1 : 0));

    const tableValue = ScreeningTableSchema.parse({
      protocol: SCREENING_TABLE_PROTOCOL,
      draftId: DRAFT_ID,
      screeningInstrumentSha256: store.put(screeningInstrumentBytes()),
      sampleSeed,
      sampleSize,
      samplingScriptSha256: store.put(new TextEncoder().encode("synthetic sampling script")),
      rawOutputsSha256: store.put(new TextEncoder().encode("synthetic raw screening outputs")),
      rows,
      sealedAt: ADMITTED_AT,
    });
    const tableDigest = store.sealDsse(canonicalJsonBytes(tableValue), SCREENING_TABLE_MEDIA_TYPE, SCREENING_ATTESTOR_KEY);
    const ledger = store.seal(HumanReviewReplacementLedgerSchema, {
      protocol: HUMAN_REVIEW_REPLACEMENT_LEDGER_PROTOCOL,
      draftId: DRAFT_ID,
      entries: [],
      sealedAt: ADMITTED_AT,
    });
    const manifest = store.seal(BinaryJudgmentAdmissionManifestSchema, {
      protocol: BINARY_JUDGMENT_ADMISSION_MANIFEST_PROTOCOL,
      draftId: DRAFT_ID,
      truthAdmission: "screened-operator-sampled",
      labelResolutionSha256s: [],
      analysisContextSha256s: [],
      excludedItemSha256s: [],
      replacementLedgerSha256: ledger.digest,
      screeningTableSha256: tableDigest,
      admittedAt: ADMITTED_AT,
    });

    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifest.digest, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.message).toMatch(/hand-checked/);
    // The refused row is a REAL member of the recomputed sample -- not an arbitrary row, and not
    // something the table itself declared (it has no "sampled" field at all).
    const refusedItemSha256 = /row (sha256:[0-9a-f]{64}) is flagged or sampled/.exec(error.message)?.[1];
    expect(refusedItemSha256).toBeDefined();
    expect(sampleSet.has(refusedItemSha256 as `sha256:${string}`)).toBe(true);
  });

  test("check 3 (sample agreement rate): a mixed sample computes the documented symmetric rate", () => {
    // Item 0: screen CORRECT, intended CORRECT (agreed), hand confirms -> agreed === confirm: match.
    // Item 1: screen CORRECT, intended WRONG (disagreed/flagged), hand confirms -> a screen error
    // (a flagged row the hand confirms): agreed(false) !== confirm(true): NOT a match.
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
      ],
      admittedIndices: [0, 1],
    });

    const result = verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    );
    expect(result.screening?.sampleAgreementRate).toBeCloseTo(0.5, 10);
  });

  test("check 4 (per-row admission): an admitted item whose row is not itself admitted refuses", () => {
    // Item 0 is accepted (has a label-resolution) but its row's hand check excludes it --
    // contradiction between the closure's own admitted set and the table's admission rule.
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "exclude" },
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
      ],
      admittedIndices: [0, 1],
    });

    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.message).toMatch(/admitted/);
  });

  test("check 4 (ledger closure): a ledger reason that does not derive from the row refuses", () => {
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "WRONG", handChecked: true, handVerdict: "exclude" }, // R-3 -> screening-hand-excluded
      ],
      admittedIndices: [0],
      ledgerReasonOverride: "screening-disagreement", // wrong: the row's actual reason is hand-excluded (R-3)
    });

    const error = refusal(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    ));
    expect(error.message).toMatch(/reason/);
  });

  test("screeningVerdict indeterminate never agrees: an indeterminate flagged row excludes with reason screening-indeterminate, not screening-hand-excluded", () => {
    // §6.5: "screeningVerdict === 'indeterminate' never agrees", so this row is flagged and (per
    // check 2) must be hand-checked -- but the reason names the screen's own finding
    // (indeterminate), not the mechanical fact that a hand check ran.
    const { store, manifestSha256 } = buildScreenedClosure({
      rows: [
        { screeningVerdict: "CORRECT", handChecked: true, handVerdict: "confirm" },
        { screeningVerdict: "indeterminate", handChecked: true, handVerdict: "exclude" },
      ],
      admittedIndices: [0],
    });
    const result = verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifestSha256, expectedDraftId: DRAFT_ID },
      store.ports(),
    );
    expect(result.excluded[0]!.reason).toBe("screening-indeterminate");
  });

  test("byte-compat: two-human-unanimous and operator-only ledger reasons are untouched by the screened branching", () => {
    // The ledger loop now branches on manifest.truthAdmission; operator-only with zero entries
    // (the only reachable operator-only ledger shape, guarded earlier in the closure) must still
    // verify cleanly through the SAME branch as the regression test above.
    const store = new Store();
    sealFrozenHumanReviewSpec(store);
    const item = sealItem(store, 5, "WRONG");
    const sealed = sealOperatorOnlyResolution(store, item);
    const ledger = store.seal(HumanReviewReplacementLedgerSchema, {
      protocol: HUMAN_REVIEW_REPLACEMENT_LEDGER_PROTOCOL,
      draftId: DRAFT_ID,
      entries: [],
      sealedAt: ADMITTED_AT,
    });
    const manifest = store.seal(BinaryJudgmentAdmissionManifestSchema, {
      protocol: BINARY_JUDGMENT_ADMISSION_MANIFEST_PROTOCOL,
      draftId: DRAFT_ID,
      truthAdmission: "operator-only",
      labelResolutionSha256s: [sealed.digest],
      analysisContextSha256s: [sealed.analysisContextSha256],
      excludedItemSha256s: [],
      replacementLedgerSha256: ledger.digest,
      admittedAt: ADMITTED_AT,
    });
    expect(() => verifyBinaryJudgmentAdmissionClosure(
      { admissionManifestSha256: manifest.digest, expectedDraftId: DRAFT_ID },
      store.ports(),
    )).not.toThrow();
  });
});
