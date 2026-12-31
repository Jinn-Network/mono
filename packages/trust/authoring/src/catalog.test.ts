// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  didPkh,
  dssePreAuthEncoding,
  parseExactDsseEnvelope,
  recordDigest,
  sealKeyBinding,
  sealRevocation,
  sealTrustPolicy,
  TRUST_KEY_BINDING_MEDIA_TYPE,
  TRUST_POLICY_MEDIA_TYPE,
  TRUST_REVOCATION_FORMAT,
  validateKeyBinding,
  validateTrustPolicy,
  type KeyBinding,
  type TrustPolicy,
} from "@jinn-network/trust-core";
import { describe, expect, it } from "vitest";

import { TrustAuthoringError } from "./errors.js";

import { NATIVE_ANCHOR_CHAIN_ID, NATIVE_ANCHOR_PROFILE, type AnchorDeclaration } from "./anchor.js";
import { authorRoleBinding, roleBindingTerms, type SealedBindingEntry } from "./binding.js";
import {
  appendOperator,
  assertNoRetiredKeyBound,
  authorCatalog,
  completePolicyPurposes,
  planRevocation,
  rebindRoles,
  REVOCATION_ANCHOR_PROTOCOL,
  retiredKeys,
  revocationAnchorDigest,
  revokeBinding,
  sealPolicySuccessor,
  voucherAccountSigner,
} from "./catalog.js";
import { performEoaCeremony } from "./ceremony.js";
import { openCatalogAuthority, openRoleSigners } from "./signers.js";
import type { NativeRoleIdentityRole } from "./roles.js";

const PASSWORD = "trust-authoring-catalog-password";
const EOA = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const SAFE = "0x8464135c8F25Da09e49BC8782676a84730C318bC" as const;
const AGENT_A = "urn:uuid:00000000-0000-4000-8000-00000000000a";
const AGENT_B = "urn:uuid:00000000-0000-4000-8000-00000000000b";
const ANCHOR_A = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as const;
const ANCHOR_B = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as const;
const ANCHOR_C = "sha256:3333333333333333333333333333333333333333333333333333333333333333" as const;
const TIME_A = "2026-08-07T12:00:00.000Z";
const TIME_B = "2026-08-08T12:00:00.000Z";
const TIME_C = "2026-08-09T12:00:00.000Z";
const REFRESH_BY = "2027-02-07T00:00:00.000Z";

const signer = {
  address: EOA,
  async signMessage(): Promise<`0x${string}`> { return `0x${"33".repeat(65)}`; },
};

function declaration(digest: `sha256:${string}`, hashByte: string): AnchorDeclaration {
  return {
    digest,
    locator: {
      profile: NATIVE_ANCHOR_PROFILE,
      chainId: NATIVE_ANCHOR_CHAIN_ID,
      transactionHash: `0x${hashByte.repeat(32)}`,
      contractAddress: `0x${hashByte.repeat(20)}`,
      inputByteOffset: 0,
    },
  };
}

async function bindingsFor(input: {
  readonly root: string;
  readonly label: string;
  readonly agent: string;
  readonly roles: readonly NativeRoleIdentityRole[];
  readonly anchorDigest: `sha256:${string}`;
  readonly validFrom: string;
}): Promise<readonly SealedBindingEntry[]> {
  const signers = await openRoleSigners({
    storePath: join(input.root, `${input.label}.enc.json`),
    password: PASSWORD,
    ownedRoles: input.roles,
    create: true,
  });
  const entries: SealedBindingEntry[] = [];
  for (const role of input.roles) {
    const roleSigner = signers.get(role)!;
    const settlement = role.endsWith("-settlement");
    const ceremony = await performEoaCeremony({
      signer,
      agent: input.agent,
      didKey: roleSigner.keyId,
      issuedAt: input.validFrom,
      terms: roleBindingTerms(role, input.validFrom),
      ...(settlement ? { settlementSafe: SAFE } : {}),
    });
    entries.push(await authorRoleBinding({
      role,
      signer: roleSigner,
      agent: input.agent,
      ceremonyAccount: EOA,
      ceremony,
      validFrom: input.validFrom,
      anchorDigest: input.anchorDigest,
    }));
  }
  return entries;
}

async function genesis(): Promise<{
  readonly root: string;
  readonly path: string;
  readonly authority: Awaited<ReturnType<typeof openCatalogAuthority>>;
  readonly bindings: readonly SealedBindingEntry[];
  readonly policyGenesisDigest: `sha256:${string}`;
}> {
  const root = await mkdtemp(join(tmpdir(), "trust-authoring-catalog-"));
  const authority = await openCatalogAuthority({
    storePath: join(root, "authority.enc.json"),
    password: PASSWORD,
    create: true,
  });
  const bindings = await bindingsFor({
    root,
    label: "a-solver",
    agent: AGENT_A,
    roles: ["solver-delivery", "solver-settlement", "solver-discovery"],
    anchorDigest: ANCHOR_A,
    validFrom: TIME_A,
  });
  const path = join(root, "trust.json");
  const { policyGenesisDigest } = await authorCatalog({
    path,
    authority,
    purposes: completePolicyPurposes({ roleAgents: bindings.map(({ role, agent }) => ({ role, agent })) }),
    refreshBy: REFRESH_BY,
    bindings,
    anchors: [declaration(ANCHOR_A, "ab")],
  });
  return { root, path, authority, bindings, policyGenesisDigest };
}

function newestPolicyOf(file: {
  policies: readonly { readonly envelope: string }[];
}): TrustPolicy {
  const parsed = file.policies.map((entry) => {
    const report = validateTrustPolicy(new Uint8Array(Buffer.from(entry.envelope, "base64")));
    return report.value!;
  });
  return parsed.reduce((newest, candidate) => (candidate.version > newest.version ? candidate : newest));
}

async function readCatalog(path: string): Promise<{
  policyGenesisDigest: string;
  policies: { digest: string; envelope: string }[];
  anchors: AnchorDeclaration[];
  bindings: { digest: string }[];
  revocations: unknown[];
}> {
  return JSON.parse(await readFile(path, "utf8"));
}

describe("completePolicyPurposes", () => {
  it("carries every native:<role>, BOTH admission spellings, and evaluator-eligibility (§6 law 3)", () => {
    const purposes = completePolicyPurposes({
      roleAgents: [
        { role: "solver-delivery", agent: AGENT_A },
        { role: "evaluator-verdict", agent: AGENT_A },
        { role: "admission", agent: "urn:uuid:admission-a" },
      ],
    });
    expect(Object.keys(purposes).sort()).toEqual([
      "admission-agent",
      "evaluator-eligibility",
      "native:admission",
      "native:evaluator-verdict",
      "native:solver-delivery",
    ]);
    expect(purposes["admission-agent"]!.accepted).toEqual(["urn:uuid:admission-a"]);
    expect(purposes["native:admission"]!.accepted).toEqual(["urn:uuid:admission-a"]);
    expect(purposes["evaluator-eligibility"]!.accepted).toEqual([AGENT_A]);
  });

  it("emits the admission and evaluator entries even when nobody owns those roles", () => {
    const purposes = completePolicyPurposes({ roleAgents: [{ role: "solver-delivery", agent: AGENT_A }] });
    expect(purposes["evaluator-eligibility"]).toEqual({ accepted: [], requiredStrength: "strong" });
    expect(purposes["admission-agent"]).toEqual({ accepted: [], requiredStrength: "strong" });
  });

  it("accepts every agent that owns a shared role rather than the last one written", () => {
    const purposes = completePolicyPurposes({
      roleAgents: [
        { role: "solver-delivery", agent: AGENT_A },
        { role: "solver-delivery", agent: AGENT_B },
      ],
    });
    expect(purposes["native:solver-delivery"]!.accepted).toEqual([AGENT_A, AGENT_B]);
  });
});

describe("authorCatalog", () => {
  it("writes a jinn.native-trust-catalog/2 file whose genesis digest is the sealed policy's", async () => {
    const { path, policyGenesisDigest } = await genesis();
    const file = await readCatalog(path);
    expect(file.policyGenesisDigest).toBe(policyGenesisDigest);
    expect(file.policies).toHaveLength(1);
    expect(file.policies[0]!.digest).toBe(policyGenesisDigest);
    expect(file.bindings).toHaveLength(3);
    expect(file.anchors).toHaveLength(1);
    expect(file.revocations).toEqual([]);
    expect(newestPolicyOf(file).version).toBe(1);
    expect(newestPolicyOf(file).predecessor).toBeUndefined();
  });

  it("refuses to overwrite an existing catalog", async () => {
    const { path, authority, bindings } = await genesis();
    await expect(authorCatalog({
      path,
      authority,
      purposes: completePolicyPurposes({ roleAgents: bindings.map(({ role, agent }) => ({ role, agent })) }),
      refreshBy: REFRESH_BY,
      bindings,
      anchors: [declaration(ANCHOR_A, "ab")],
    })).rejects.toThrow(/already exists/u);
  });

  it("refuses a policy whose purposes do not accept a bound agent", async () => {
    const { root, authority, bindings } = await genesis();
    await expect(authorCatalog({
      path: join(root, "other.json"),
      authority,
      purposes: completePolicyPurposes({ roleAgents: [{ role: "solver-delivery", agent: AGENT_B }] }),
      refreshBy: REFRESH_BY,
      bindings,
      anchors: [declaration(ANCHOR_A, "ab")],
    })).rejects.toThrow(/does not accept|has no native:/u);
  });

  /**
   * §6 law 3's three purposes are bound to NO key, so `assertPurposesCoverBindings` cannot see them
   * missing. A catalog without `evaluator-eligibility` authors cleanly, boots solver and requester,
   * and then refuses the evaluator at `createVerdictGate` — the exact LEG 6 gate leg. Until this
   * assertion, law 3 was enforced only by the CONVENTION of calling `completePolicyPurposes`.
   */
  it.each([
    ["evaluator-eligibility"],
    ["admission-agent"],
    ["native:admission"],
  ])("refuses a policy missing the mandatory %s purpose (§6 law 3)", async (purpose) => {
    const root = await mkdtemp(join(tmpdir(), "trust-authoring-law3-"));
    const bindings = await bindingsFor({
      root,
      label: "a-solver",
      agent: AGENT_A,
      roles: ["solver-delivery"],
      anchorDigest: ANCHOR_A,
      validFrom: TIME_A,
    });
    const purposes = completePolicyPurposes({
      roleAgents: bindings.map(({ role, agent }) => ({ role, agent })),
    });
    delete purposes[purpose];

    await expect(authorCatalog({
      path: join(root, "trust.json"),
      authority: await openCatalogAuthority({
        storePath: join(root, "authority.enc.json"),
        password: PASSWORD,
        create: true,
      }),
      purposes,
      refreshBy: REFRESH_BY,
      bindings,
      anchors: [declaration(ANCHOR_A, "ab")],
    })).rejects.toThrow(new RegExp(`missing the mandatory ${purpose} purpose entry \\(§6 law 3\\)`, "u"));
  });

  it("refuses a binding whose anchor is not declared", async () => {
    const { root, authority, bindings } = await genesis();
    await expect(authorCatalog({
      path: join(root, "unanchored.json"),
      authority,
      purposes: completePolicyPurposes({ roleAgents: bindings.map(({ role, agent }) => ({ role, agent })) }),
      refreshBy: REFRESH_BY,
      bindings,
      anchors: [declaration(ANCHOR_B, "cd")],
    })).rejects.toThrow(/undeclared anchor/u);
  });

  /** The catalog holds the envelope, so an entry's own `agent` and `keyId` must be the envelope's (#5411). */
  it.each([
    ["keyId", (entry: SealedBindingEntry, other: SealedBindingEntry) => ({ ...entry, keyId: other.keyId })],
    ["agent", (entry: SealedBindingEntry) => ({ ...entry, agent: AGENT_B })],
  ] as const)("refuses an entry whose %s is not its sealed envelope's, and writes nothing", async (_field, tamper) => {
    const { root, authority, bindings } = await genesis();
    const entries = [tamper(bindings[0]!, bindings[1]!), ...bindings.slice(1)];
    const path = join(root, "misnamed.json");

    await expect(authorCatalog({
      path,
      authority,
      purposes: completePolicyPurposes({ roleAgents: entries.map(({ role, agent }) => ({ role, agent })) }),
      refreshBy: REFRESH_BY,
      bindings: entries,
      anchors: [declaration(ANCHOR_A, "ab")],
    })).rejects.toThrow(new RegExp(`binding ${bindings[0]!.digest} names key .* but its sealed envelope binds key`, "u"));
    await expect(stat(path)).rejects.toThrow();
  });
});

describe("appendOperator", () => {
  it("appends the joiner and seals a successor without moving the genesis digest", async () => {
    const { root, path, authority, policyGenesisDigest, bindings: aBindings } = await genesis();
    const before = await readCatalog(path);

    const bBindings = await bindingsFor({
      root,
      label: "b-solver",
      agent: AGENT_B,
      roles: ["solver-delivery", "solver-settlement"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });
    const result = await appendOperator({
      catalogPath: path,
      authority,
      newBindings: bBindings,
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    });
    expect(result.newestPolicyVersion).toBe(2);
    expect(result.policyGenesisDigest).toBe(policyGenesisDigest);

    const after = await readCatalog(path);
    expect(after.policyGenesisDigest).toBe(policyGenesisDigest);
    expect(after.policies[0]).toEqual(before.policies[0]);
    expect(after.policies).toHaveLength(2);
    expect(after.anchors).toHaveLength(2);
    // Operator A's bindings are untouched, byte for byte.
    expect(after.bindings.slice(0, 3)).toEqual(before.bindings);
    expect(after.bindings).toHaveLength(5);
    expect(after.bindings.map(({ digest }) => digest))
      .toEqual([...aBindings, ...bBindings].map(({ digest }) => digest));

    const newest = newestPolicyOf(after);
    expect(newest.version).toBe(2);
    expect(newest.predecessor).toBe(policyGenesisDigest);
    expect(newest.purposes["native:solver-delivery"]!.accepted.sort()).toEqual([AGENT_A, AGENT_B].sort());
    // A-only roles survive the extension.
    expect(newest.purposes["native:solver-discovery"]!.accepted).toEqual([AGENT_A]);
    expect(newest.signerSet.keys).toEqual([authority.keyId]);
  });

  it("dedupes bindings by digest and never re-appends an already-present binding", async () => {
    const { root, path, authority } = await genesis();
    const bBindings = await bindingsFor({
      root,
      label: "b-solver",
      agent: AGENT_B,
      roles: ["solver-delivery"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });
    await appendOperator({
      catalogPath: path,
      authority,
      newBindings: [...bBindings, ...bBindings],
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    });
    const first = await readCatalog(path);
    expect(first.bindings).toHaveLength(4);

    // Re-running the same join appends no binding and no duplicate anchor; only the policy advances.
    await appendOperator({
      catalogPath: path,
      authority,
      newBindings: bBindings,
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    });
    const second = await readCatalog(path);
    expect(second.bindings).toHaveLength(4);
    expect(second.anchors).toHaveLength(2);
    expect(newestPolicyOf(second).version).toBe(3);
  });

  /**
   * The lock serializes joins that go THROUGH this package; the digest compare is what still
   * catches a writer that did not — an operator hand-edit, or the §4.2 file-copy distribution
   * landing a newer catalog from another host while a join is mid-flight.
   *
   * The competing write is driven from the authority's own signer, which `sealSuccessor` awaits
   * strictly between `loadCatalog` and `rewriteAtomically`. That makes the interleaving exact
   * rather than a bet on microtask ordering — which is what it was before the lock added await
   * points and quietly stopped reproducing.
   */
  it("refuses loudly when the catalog changed on disk since it was read", async () => {
    const { root, path, authority } = await genesis();
    const bBindings = await bindingsFor({
      root,
      label: "b-solver",
      agent: AGENT_B,
      roles: ["solver-delivery"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });
    const racingAuthority = {
      keyId: authority.keyId,
      dsseSigner: async (input: Parameters<typeof authority.dsseSigner>[0]) => {
        const current = await readFile(path, "utf8");
        await writeFile(path, `${current} `);
        return authority.dsseSigner(input);
      },
    };

    await expect(appendOperator({
      catalogPath: path,
      authority: racingAuthority,
      newBindings: bBindings,
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    })).rejects.toThrow(/changed on disk/u);
  });

  /**
   * The digest compare alone is TOCTOU — two joins that both read version N can both seal a
   * successor, and the loser's write lands last. That is a LOST UPDATE (a join silently dropped),
   * not the loud refusal §7 promises. The lock spans read-check-rewrite, so exactly one of two
   * genuinely concurrent joins proceeds and the other refuses before it reads anything.
   */
  it("lets exactly one of two concurrent joins proceed and refuses the other loudly", async () => {
    const { root, path, authority } = await genesis();
    const bBindings = await bindingsFor({
      root,
      label: "b-solver",
      agent: AGENT_B,
      roles: ["solver-delivery"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });
    const cBindings = await bindingsFor({
      root,
      label: "c-solver",
      agent: "urn:uuid:00000000-0000-4000-8000-00000000000c",
      roles: ["solver-delivery"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });

    const results = await Promise.allSettled([
      appendOperator({
        catalogPath: path,
        authority,
        newBindings: bBindings,
        newAnchor: declaration(ANCHOR_B, "cd"),
        refreshBy: REFRESH_BY,
      }),
      appendOperator({
        catalogPath: path,
        authority,
        newBindings: cBindings,
        newAnchor: declaration(ANCHOR_B, "cd"),
        refreshBy: REFRESH_BY,
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(TrustAuthoringError);
    expect(String((rejected as PromiseRejectedResult).reason)).toMatch(/holds .*\.lock/u);
    // The winner's successor is intact — a lost update would have left version 2 with the loser's
    // membership, or version 2 with the winner's write clobbered.
    expect(newestPolicyOf(await readCatalog(path)).version).toBe(2);
  });

  it("releases the lock on success, so the next join is not blocked by its predecessor", async () => {
    const { root, path, authority } = await genesis();
    const bBindings = await bindingsFor({
      root,
      label: "b-solver",
      agent: AGENT_B,
      roles: ["solver-delivery"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });
    await appendOperator({
      catalogPath: path,
      authority,
      newBindings: bBindings,
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    });
    await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(sealPolicySuccessor({ catalogPath: path, authority, refreshBy: REFRESH_BY }))
      .resolves.toMatchObject({ newestPolicyVersion: 3 });
  });

  it("releases the lock when the join refuses, so a corrected re-run is not blocked", async () => {
    const { path, authority } = await genesis();
    await expect(appendOperator({
      catalogPath: path,
      authority,
      newBindings: [],
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    })).rejects.toBeInstanceOf(TrustAuthoringError);
    await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  /** The catalog holds the envelope, so an entry's own `agent` and `keyId` must be the envelope's (#5411). */
  it.each([
    ["keyId", (entry: SealedBindingEntry, other: SealedBindingEntry) => ({ ...entry, keyId: other.keyId })],
    ["agent", (entry: SealedBindingEntry) => ({ ...entry, agent: AGENT_A })],
  ] as const)("refuses an entry whose %s is not its sealed envelope's, and writes nothing", async (_field, tamper) => {
    const { root, path, authority } = await genesis();
    const bBindings = await bindingsFor({
      root,
      label: "b-solver",
      agent: AGENT_B,
      roles: ["solver-delivery", "solver-settlement"],
      anchorDigest: ANCHOR_B,
      validFrom: TIME_B,
    });
    const before = await readFile(path);

    await expect(appendOperator({
      catalogPath: path,
      authority,
      newBindings: [tamper(bBindings[0]!, bBindings[1]!), bBindings[1]!],
      newAnchor: declaration(ANCHOR_B, "cd"),
      refreshBy: REFRESH_BY,
    })).rejects.toThrow(new RegExp(`binding ${bBindings[0]!.digest} names key .* but its sealed envelope binds key`, "u"));
    expect(await readFile(path)).toEqual(before);
    await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("sealPolicySuccessor", () => {
  it("refreshes without membership change and can rotate the signer set", async () => {
    const { root, path, authority } = await genesis();
    const successorAuthority = await openCatalogAuthority({
      storePath: join(root, "authority-2.enc.json"),
      password: PASSWORD,
      create: true,
    });
    const result = await sealPolicySuccessor({
      catalogPath: path,
      authority,
      refreshBy: "2027-08-07T00:00:00.000Z",
      signerSet: { keys: [authority.keyId, successorAuthority.keyId], threshold: 1 },
    });
    expect(result.newestPolicyVersion).toBe(2);
    const newest = newestPolicyOf(await readCatalog(path));
    expect(newest.refreshBy).toBe("2027-08-07T00:00:00.000Z");
    expect(newest.signerSet.keys).toEqual([authority.keyId, successorAuthority.keyId]);
    expect(newest.purposes["native:solver-delivery"]!.accepted).toEqual([AGENT_A]);
  });

  /**
   * `TrustPolicy` is a `z.looseObject`, so a policy legitimately carries fields this package has
   * never heard of. Reconstructing the successor from a fixed field list silently dropped them —
   * a successor that quietly deletes a term its predecessor carried is a governance change nobody
   * authored, and it is invisible until whoever reads that field notices it is gone.
   */
  it("carries unknown predecessor fields forward instead of silently dropping them", async () => {
    const { path, authority } = await genesis();
    const file = await readCatalog(path);
    const genesisPolicy = newestPolicyOf(file);
    // Re-seal the genesis carrying loose fields the authoring package does not model, and put it
    // back as the catalog's only policy — the shape a policy authored by a later schema has.
    const resealed = await sealTrustPolicy(
      {
        ...genesisPolicy,
        creditRegime: { "native:solver": "loop-completion" },
        jurisdiction: "testnet-only",
        contactOfRecord: "urn:uuid:00000000-0000-4000-8000-00000000000f",
      } as unknown as TrustPolicy,
      authority.dsseSigner,
    );
    await writeFile(path, JSON.stringify({
      ...file,
      policyGenesisDigest: resealed.recordDigest,
      policies: [{ digest: resealed.recordDigest, envelope: Buffer.from(resealed.envelopeBytes).toString("base64") }],
    }));

    await sealPolicySuccessor({ catalogPath: path, authority, refreshBy: "2027-08-07T00:00:00.000Z" });

    const successor = newestPolicyOf(await readCatalog(path)) as unknown as Record<string, unknown>;
    expect(successor.jurisdiction).toBe("testnet-only");
    expect(successor.contactOfRecord).toBe("urn:uuid:00000000-0000-4000-8000-00000000000f");
    expect(successor.creditRegime).toEqual({ "native:solver": "loop-completion" });
    // Succession still owns its own fields.
    expect(successor.version).toBe(2);
    expect(successor.predecessor).toBe(resealed.recordDigest);
    expect(successor.refreshBy).toBe("2027-08-07T00:00:00.000Z");
  });
});

/**
 * Fixtures for the voucher account's signature (key authority section 8). This package carries no
 * secp256k1 signer, so the one real signature it checks is precomputed: account 0x11…11 (address
 * `FIXTURE_ACCOUNT`) signing, with EIP-191 `personal_sign`, the DSSE pre-authentication encoding of
 * `FIXTURE_REVOCATION`. It depends on the revocation record format alone. `FOREIGN_SIGNATURE` is a
 * well-formed signature by another account over unrelated bytes.
 */
const FIXTURE_ACCOUNT = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A" as const;
const FIXTURE_SIGNATURE = "0x5450ac565bba6f1a9e5344a647be896a58e56f73b3cf35905a86388dd1d4aa1b214d6085a238ad1c9123aceaf1e9276116b58e747e7572530606b51419296d6f1b" as const;
const FOREIGN_SIGNATURE = "0x477479927650b311720f632b6de61d09af8332e9cba307dd1a12cf3bfe277d6561663d28900ed9ab87d6f51c9e5e0314e755edda0b1bef679e2e40498367776d1b" as const;
const FIXTURE_REVOCATION = {
  protocol: TRUST_REVOCATION_FORMAT,
  target: ANCHOR_A,
  revokedBy: didPkh(84532, FIXTURE_ACCOUNT),
  anchors: [{ digest: ANCHOR_B }],
  effectiveFrom: TIME_B,
};

/** A voucher that answers every request with `signature` and records what it was asked to sign. */
function recordingVoucher(address: `0x${string}`, signature: `0x${string}`) {
  const asked: Uint8Array[] = [];
  return {
    asked,
    voucher: {
      address,
      async signMessage(input: { readonly message: { readonly raw: Uint8Array } }): Promise<`0x${string}`> {
        asked.push(input.message.raw);
        return signature;
      },
    },
  };
}

describe("voucherAccountSigner", () => {
  it("names the binding's voucher: its keyId is the did:pkh authorRoleBinding wrote", async () => {
    const { bindings } = await genesis();
    // Key authority section 8, "The voucher account": `revokedBy` is the did:pkh of the binding's voucher.
    expect(validateKeyBinding(bindings[0]!.envelopeBytes).value!.voucher).toEqual({
      kind: "account",
      did: voucherAccountSigner(signer).keyId,
      contractAccount: false,
    });
  });

  it("signs a revocation with EIP-191 over the DSSE pre-authentication encoding", async () => {
    const { asked, voucher } = recordingVoucher(FIXTURE_ACCOUNT, FIXTURE_SIGNATURE);
    const account = voucherAccountSigner(voucher);

    const sealed = await sealRevocation(FIXTURE_REVOCATION, account.dsseSigner);
    const envelope = parseExactDsseEnvelope(sealed.envelopeBytes);
    expect(envelope.signatures).toEqual([
      { keyid: account.keyId, sig: Buffer.from(FIXTURE_SIGNATURE.slice(2), "hex").toString("base64") },
    ]);
    // "An account's signature": over the pre-authentication encoding, never the bare payload.
    expect(asked).toEqual([dssePreAuthEncoding(envelope.payloadType, envelope.payloadBytes)]);
  });

  it("refuses a signature that does not recover to the voucher's address", async () => {
    const { voucher } = recordingVoucher(FIXTURE_ACCOUNT, FOREIGN_SIGNATURE);
    await expect(sealRevocation(FIXTURE_REVOCATION, voucherAccountSigner(voucher).dsseSigner))
      .rejects.toThrow(/does not recover to/u);
  });

  it("refuses an account signature that is not 65 bytes", async () => {
    const { voucher } = recordingVoucher(FIXTURE_ACCOUNT, `0x${"44".repeat(64)}`);
    await expect(sealRevocation(FIXTURE_REVOCATION, voucherAccountSigner(voucher).dsseSigner))
      .rejects.toThrow(/65 bytes/u);
  });

  it("signs nothing but revocations, and never asks the account to", async () => {
    const { asked, voucher } = recordingVoucher(FIXTURE_ACCOUNT, FIXTURE_SIGNATURE);
    const { dsseSigner } = voucherAccountSigner(voucher);
    const payloadBytes = new TextEncoder().encode("{}");
    for (const payloadType of [TRUST_KEY_BINDING_MEDIA_TYPE, TRUST_POLICY_MEDIA_TYPE, "application/json"]) {
      await expect(dsseSigner({
        payloadType,
        payloadBytes,
        preAuthEncoding: dssePreAuthEncoding(payloadType, payloadBytes),
      })).rejects.toThrow(/signs only revocations/u);
    }
    expect(asked).toEqual([]);
  });
});

describe("revocationAnchorDigest", () => {
  const revokedBy = didPkh(84532, EOA);

  it("is the sha256 of the revocation-anchor/v1 preimage: protocol, sorted targets, revokedBy (§3.2b)", () => {
    const preimage = JSON.stringify({
      protocol: "https://spec.jinn.network/trust/revocation-anchor/v1",
      targets: [ANCHOR_A, ANCHOR_B],
      revokedBy,
    });
    const expected = recordDigest(new TextEncoder().encode(preimage));
    expect(REVOCATION_ANCHOR_PROTOCOL).toBe("https://spec.jinn.network/trust/revocation-anchor/v1");
    expect(revocationAnchorDigest({ targets: [ANCHOR_B, ANCHOR_A], revokedBy })).toBe(expected);
    expect(revocationAnchorDigest({ targets: [ANCHOR_A, ANCHOR_B], revokedBy })).toBe(expected);
  });

  it("refuses an empty, duplicated or misspelled target set, and a revoker that is not ASCII", () => {
    expect(() => revocationAnchorDigest({ targets: [], revokedBy })).toThrow(/at least one/u);
    expect(() => revocationAnchorDigest({ targets: [ANCHOR_A, ANCHOR_A], revokedBy })).toThrow(/more than once/u);
    expect(() => revocationAnchorDigest({
      targets: [ANCHOR_A.toUpperCase() as `sha256:${string}`],
      revokedBy,
    })).toThrow(/lowercase sha256/u);
    expect(() => revocationAnchorDigest({ targets: [ANCHOR_A], revokedBy: `${revokedBy}é` })).toThrow(/ASCII/u);
  });
});

describe("planRevocation", () => {
  it("names the anchor digest to submit once the voucher is shown to be every target's voucher", async () => {
    const { path, bindings } = await genesis();
    const targets = [bindings[1]!.digest, bindings[0]!.digest];
    const plan = await planRevocation({ catalogPath: path, voucher: signer, targets });
    expect(plan.revokedBy).toBe(didPkh(84532, EOA));
    expect(plan.targets).toEqual([...targets].sort());
    expect(plan.anchorDigest).toBe(revocationAnchorDigest({ targets, revokedBy: plan.revokedBy }));
  });

  it("refuses a voucher that did not vouch for a target, before any anchor exists", async () => {
    const { path, bindings } = await genesis();
    const other = { address: FIXTURE_ACCOUNT, async signMessage(): Promise<`0x${string}`> { throw new Error("must not sign"); } };
    await expect(planRevocation({ catalogPath: path, voucher: other, targets: [bindings[0]!.digest] }))
      .rejects.toThrow(/is not the voucher of binding/u);
  });

  it("refuses a target vouched by a contract account, and asks the account to sign nothing", async () => {
    const { path, bindings } = await genesis();
    const catalog = JSON.parse(await readFile(path, "utf8")) as { bindings: Record<string, unknown>[] };
    // authorRoleBinding always writes `contractAccount: false`, so only a hand-made catalog reaches
    // this: the same binding, re-sealed with its voucher marked a contract account.
    const original = validateKeyBinding(bindings[0]!.envelopeBytes).value!;
    const sealed = await sealKeyBinding(
      { ...original, voucher: { kind: "account", did: didPkh(84532, EOA), contractAccount: true } },
      async () => [{ keyid: original.key.keyid, signature: new Uint8Array(64) }],
    );
    catalog.bindings[0] = {
      ...catalog.bindings[0],
      digest: sealed.recordDigest,
      envelope: Buffer.from(sealed.envelopeBytes).toString("base64"),
    };
    await writeFile(path, JSON.stringify(catalog));
    const { asked, voucher } = recordingVoucher(EOA, FIXTURE_SIGNATURE);

    await expect(planRevocation({ catalogPath: path, voucher, targets: [sealed.recordDigest] }))
      .rejects.toThrow(/is vouched by a contract account, which cannot revoke/u);
    expect(asked).toEqual([]);
  });

  it("refuses a target this voucher has already revoked", async () => {
    const { path, bindings } = await genesis();
    const catalog = JSON.parse(await readFile(path, "utf8")) as { revocations: Record<string, unknown>[] };
    const revokedBy = didPkh(84532, EOA);
    const revocation = await sealRevocation({
      protocol: TRUST_REVOCATION_FORMAT,
      target: bindings[0]!.digest,
      revokedBy,
      anchors: [{ digest: ANCHOR_B }],
      effectiveFrom: TIME_B,
    }, async () => [{ keyid: revokedBy, signature: new Uint8Array(65) }]);
    catalog.revocations.push({
      digest: revocation.recordDigest,
      envelope: Buffer.from(revocation.envelopeBytes).toString("base64"),
    });
    await writeFile(path, JSON.stringify(catalog));

    await expect(planRevocation({ catalogPath: path, voucher: signer, targets: [bindings[0]!.digest] }))
      .rejects.toThrow(new RegExp(`binding ${bindings[0]!.digest} is already revoked by ${revokedBy}`, "u"));
  });
});

describe("revokeBinding", () => {
  async function revocationInput(override: Partial<Parameters<typeof revokeBinding>[0]> = {}) {
    const { path, bindings } = await genesis();
    const targets = [bindings[0]!.digest];
    const anchorDigest = revocationAnchorDigest({ targets, revokedBy: didPkh(84532, EOA) });
    const { asked, voucher } = recordingVoucher(EOA, FOREIGN_SIGNATURE);
    const before = await readFile(path);
    return {
      path,
      bindings,
      asked,
      before,
      input: {
        catalogPath: path,
        voucher,
        targets,
        effectiveTime: TIME_B,
        anchor: declaration(anchorDigest, "cd"),
        ...override,
      },
    };
  }

  it("refuses, before signing, a voucher that is not the target binding's voucher", async () => {
    const other = recordingVoucher(FIXTURE_ACCOUNT, FIXTURE_SIGNATURE);
    const { path, before, input } = await revocationInput();
    await expect(revokeBinding({ ...input, voucher: other.voucher })).rejects.toThrow(/is not the voucher of binding/u);
    expect(other.asked).toEqual([]);
    expect(await readFile(path)).toEqual(before);
  });

  it("refuses a target the catalog does not carry", async () => {
    const { input, asked } = await revocationInput();
    await expect(revokeBinding({ ...input, targets: [ANCHOR_B] })).rejects.toThrow(/carries no binding/u);
    expect(asked).toEqual([]);
  });

  it("refuses an anchor whose digest is not the revocation-anchor/v1 preimage of the act (law 6)", async () => {
    const { input, asked } = await revocationInput();
    // The binding's own anchor: referencing it would date the revocation back to the binding's birth.
    await expect(revokeBinding({ ...input, anchor: declaration(ANCHOR_A, "ab") }))
      .rejects.toThrow(/revocation-anchor\/v1/u);
    expect(asked).toEqual([]);
  });

  it("refuses an effective time that is not the millisecond ISO UTC form (law 6)", async () => {
    const { input, asked } = await revocationInput();
    await expect(revokeBinding({ ...input, effectiveTime: "2026-08-08T12:00:00Z" })).rejects.toThrow(/millisecond/u);
    expect(asked).toEqual([]);
  });

  it("writes nothing when the voucher's signature does not recover to its address", async () => {
    const { path, before, input, asked } = await revocationInput();
    await expect(revokeBinding(input)).rejects.toThrow(/does not recover to/u);
    expect(asked).toHaveLength(1);
    expect(await readFile(path)).toEqual(before);
  });
});

describe("rebindRoles", () => {
  const SOLVER_ROLES = ["solver-delivery", "solver-settlement", "solver-discovery"] as const;

  it("appends the replacement bindings and their fresh anchor, with no policy successor", async () => {
    const { root, path, bindings, policyGenesisDigest } = await genesis();
    const replacements = await bindingsFor({
      root, label: "a-solver-rotated", agent: AGENT_A, roles: SOLVER_ROLES, anchorDigest: ANCHOR_B, validFrom: TIME_B,
    });
    const before = await readCatalog(path);

    const result = await rebindRoles({ catalogPath: path, replacements, anchor: declaration(ANCHOR_B, "cd") });

    expect(result.bindings.map(({ digest }) => digest)).toEqual(replacements.map(({ digest }) => digest));
    const after = await readCatalog(path);
    expect(after.policyGenesisDigest).toBe(policyGenesisDigest);
    expect(after.policies).toEqual(before.policies);
    expect(after.anchors.map(({ digest }) => digest)).toEqual([ANCHOR_A, ANCHOR_B]);
    expect(after.bindings.map(({ digest }) => digest)).toEqual(
      [...bindings, ...replacements].map(({ digest }) => digest),
    );
    expect(after.revocations).toEqual([]);
  });

  it("refuses an anchor the catalog already declares: a rebind's anchor is always fresh (law 1)", async () => {
    const { root, path } = await genesis();
    const replacements = await bindingsFor({
      root, label: "a-solver-reused", agent: AGENT_A, roles: SOLVER_ROLES, anchorDigest: ANCHOR_A, validFrom: TIME_B,
    });
    await expect(rebindRoles({ catalogPath: path, replacements, anchor: declaration(ANCHOR_A, "ab") }))
      .rejects.toThrow(/already declares anchor/u);
  });

  it("refuses a replacement whose role the Agent does not hold under that voucher", async () => {
    const { root, path } = await genesis();
    const replacements = await bindingsFor({
      root, label: "a-evaluator", agent: AGENT_A, roles: ["evaluator-verdict"], anchorDigest: ANCHOR_B, validFrom: TIME_B,
    });
    await expect(rebindRoles({ catalogPath: path, replacements, anchor: declaration(ANCHOR_B, "cd") }))
      .rejects.toThrow(/replaces no binding/u);
  });

  it("refuses to bind a key the Agent already holds: rotating to the same key is no rotation", async () => {
    const { root, path } = await genesis();
    // The genesis store, opened again: the same keys, re-authored under a new anchor.
    const replacements = await bindingsFor({
      root, label: "a-solver", agent: AGENT_A, roles: SOLVER_ROLES, anchorDigest: ANCHOR_B, validFrom: TIME_B,
    });
    await expect(rebindRoles({ catalogPath: path, replacements, anchor: declaration(ANCHOR_B, "cd") }))
      .rejects.toThrow(/already binds key/u);
  });

  it("refuses once every binding under the voucher is revoked: the successor would have no authority", async () => {
    const { root, path, bindings } = await genesis();
    const catalog = await readCatalog(path) as Awaited<ReturnType<typeof readCatalog>> & {
      revocations: { digest: string; envelope: string }[];
    };
    const revokedBy = didPkh(84532, EOA);
    for (const binding of bindings) {
      const revocation = await sealRevocation({
        protocol: TRUST_REVOCATION_FORMAT,
        target: binding.digest,
        revokedBy,
        anchors: [{ digest: ANCHOR_B }],
        effectiveFrom: TIME_B,
      }, async () => [{ keyid: revokedBy, signature: new Uint8Array(65) }]);
      catalog.revocations.push({
        digest: revocation.recordDigest,
        envelope: Buffer.from(revocation.envelopeBytes).toString("base64"),
      });
    }
    await writeFile(path, JSON.stringify(catalog));
    const replacements = await bindingsFor({
      root, label: "a-solver-late", agent: AGENT_A, roles: SOLVER_ROLES, anchorDigest: ANCHOR_C, validFrom: TIME_B,
    });
    await expect(rebindRoles({ catalogPath: path, replacements, anchor: declaration(ANCHOR_C, "ef") }))
      .rejects.toThrow(/rebind before revoking/u);
  });
});

/**
 * Re-authoring (the operator's re-author runbook): the catalog is moved aside and `jinn ceremony init`
 * seals a new one through `authorCatalog`. Before #5308 that wrote `revocations: []`, so every key a
 * rotation had retired bound again. The catalog the rotation leaves is built as `jinn ceremony rotate`
 * builds it: `rebindRoles`, then one revocation per retired binding under the act's
 * `revocation-anchor/v1` anchor, sealed as `revokeBinding` seals it. This package carries no
 * secp256k1 signer and nothing here reads the signature, so the voucher's is a placeholder.
 */
describe("authorCatalog re-authoring a catalog that holds revocations", () => {
  const SOLVER_ROLES = ["solver-delivery", "solver-settlement", "solver-discovery"] as const;
  const REQUESTER_ROLES = ["requester-submission", "requester-discovery"] as const;

  /** Agent A's solver and requester families on one anchor, then its solver keys rotated. */
  async function rotated() {
    const root = await mkdtemp(join(tmpdir(), "trust-authoring-reauthor-"));
    const authority = await openCatalogAuthority({ storePath: join(root, "authority.enc.json"), password: PASSWORD, create: true });
    const family = (label: string, roles: readonly NativeRoleIdentityRole[]) => bindingsFor({
      root, label, agent: AGENT_A, roles, anchorDigest: ANCHOR_A, validFrom: TIME_A,
    });
    const solver = await family("a-solver", SOLVER_ROLES);
    const requester = await family("a-requester", REQUESTER_ROLES);
    const path = join(root, "trust.json");
    await authorCatalog({
      path,
      authority,
      purposes: completePolicyPurposes({ roleAgents: [...solver, ...requester].map(({ role, agent }) => ({ role, agent })) }),
      refreshBy: REFRESH_BY,
      bindings: [...solver, ...requester],
      anchors: [declaration(ANCHOR_A, "ab")],
    });

    const replacements = await bindingsFor({
      root, label: "a-solver-rotated", agent: AGENT_A, roles: SOLVER_ROLES, anchorDigest: ANCHOR_B, validFrom: TIME_B,
    });
    await rebindRoles({ catalogPath: path, replacements, anchor: declaration(ANCHOR_B, "cd") });
    const revokedBy = didPkh(84532, EOA);
    const targets = solver.map(({ digest }) => digest);
    const revocationAnchor = declaration(revocationAnchorDigest({ targets, revokedBy }), "ef");
    const catalog = await readCatalog(path);
    for (const target of [...targets].sort()) {
      const revocation = await sealRevocation({
        protocol: TRUST_REVOCATION_FORMAT,
        target,
        revokedBy,
        anchors: [{ digest: revocationAnchor.digest }],
        effectiveFrom: TIME_C,
      }, async () => [{ keyid: revokedBy, signature: new Uint8Array(65) }]);
      catalog.revocations.push({
        digest: revocation.recordDigest,
        envelope: Buffer.from(revocation.envelopeBytes).toString("base64"),
      });
    }
    catalog.anchors.push(revocationAnchor);
    await writeFile(path, JSON.stringify(catalog));

    const previousPath = join(root, "trust.previous.json");
    await rename(path, previousPath);
    const previous = await readCatalog(previousPath);
    return {
      root,
      path,
      authority,
      solver,
      previousPath,
      previous,
      revocations: previous.revocations as { digest: string; envelope: string }[],
      revocationAnchor,
    };
  }

  /** What `jinn ceremony init` re-authors over the same directory: the named stores' keys, again. */
  async function reauthor(
    operator: Awaited<ReturnType<typeof rotated>>,
    options: {
      readonly labels?: readonly string[];
      readonly anchor?: AnchorDeclaration;
      readonly previous?: boolean;
      /** The Agent the keys are bound to: a re-author that minted a new Agent IRI binds them to that. */
      readonly agent?: string;
    } = {},
  ) {
    const anchor = options.anchor ?? declaration(ANCHOR_A, "ab");
    const bindings: SealedBindingEntry[] = [];
    for (const label of options.labels ?? ["a-requester"]) {
      bindings.push(...await bindingsFor({
        root: operator.root,
        label,
        agent: options.agent ?? AGENT_A,
        roles: label === "a-solver" ? SOLVER_ROLES : REQUESTER_ROLES,
        anchorDigest: anchor.digest,
        validFrom: TIME_A,
      }));
    }
    return authorCatalog({
      path: operator.path,
      authority: operator.authority,
      purposes: completePolicyPurposes({ roleAgents: bindings.map(({ role, agent }) => ({ role, agent })) }),
      refreshBy: REFRESH_BY,
      bindings,
      anchors: [anchor],
      ...(options.previous === false ? {} : { previousCatalogPath: operator.previousPath }),
    });
  }

  it("carries every revocation, its anchor and the binding it names, byte for byte, so the retired keys stay revoked", async () => {
    const operator = await rotated();
    expect(operator.revocations).toHaveLength(SOLVER_ROLES.length);

    const result = await reauthor(operator);

    const after = await readCatalog(operator.path);
    // Not re-signed: the same records, so the same signatures and the same effective time.
    expect(after.revocations).toEqual(operator.revocations);
    expect(result.carriedRevocations).toEqual(operator.revocations.map(({ digest }) => digest));
    expect(after.anchors).toContainEqual(operator.revocationAnchor);
    for (const { digest } of operator.solver) {
      const entry = operator.previous.bindings.find((binding) => binding.digest === digest);
      expect(entry).toBeDefined();
      expect(after.bindings).toContainEqual(entry);
    }
    // Read back the way rotation reads it: every retired binding is already revoked by its voucher.
    await expect(planRevocation({
      catalogPath: operator.path,
      voucher: signer,
      targets: operator.solver.map(({ digest }) => digest),
    })).rejects.toThrow(/already revoked/u);
  });

  it("refuses, naming the revocation, a re-author that binds a retired key again, and writes nothing", async () => {
    const operator = await rotated();
    const named = new RegExp(
      `revocation (${operator.revocations.map(({ digest }) => digest).join("|")}) retired key did:key:`,
      "u",
    );

    // `jinn ceremony init` opens the stores at their original paths, which hold the retired keys.
    await expect(reauthor(operator, { labels: ["a-solver", "a-requester"] })).rejects.toThrow(named);
    await expect(stat(operator.path)).rejects.toThrow();
  });

  it("refuses, naming the revocation, a re-author that binds a retired key to another Agent, and writes nothing (#5372)", async () => {
    const operator = await rotated();
    const named = new RegExp(
      `revocation (${operator.revocations.map(({ digest }) => digest).join("|")}) retired key did:key:`,
      "u",
    );

    // An init whose config and run receipt are gone mints a new Agent IRI and binds the same stores to it.
    await expect(reauthor(operator, { labels: ["a-solver", "a-requester"], agent: AGENT_B })).rejects.toThrow(named);
    await expect(stat(operator.path)).rejects.toThrow();
  });

  /**
   * Entries whose sealed envelopes bind the keys the rotation retired, to `agent`, while each entry's
   * own `keyId` names a fresh key. The catalog holds the envelope, and a verifier reads the key and
   * Agent from it, not from the entry.
   */
  async function misnamed(
    operator: Awaited<ReturnType<typeof rotated>>,
    agent: string,
    anchorDigest: `sha256:${string}`,
    validFrom: string,
  ): Promise<readonly SealedBindingEntry[]> {
    const family = (label: string) => bindingsFor({
      root: operator.root, label, agent, roles: SOLVER_ROLES, anchorDigest, validFrom,
    });
    // The rotation's retiring store, opened again: the keys its revocations retired.
    const retired = await family("a-solver");
    const fresh = await family("fresh-solver");
    return retired.map((entry, index) => ({ ...entry, keyId: fresh[index]!.keyId }));
  }

  it("refuses, naming the revocation, a binding whose envelope binds a retired key while its entry names a fresh one, whichever Agent, and writes nothing (#5411)", async () => {
    const operator = await rotated();
    const named = new RegExp(
      `revocation (${operator.revocations.map(({ digest }) => digest).join("|")}) retired key did:key:`,
      "u",
    );

    for (const agent of [AGENT_A, AGENT_B]) {
      // eslint-disable-next-line no-await-in-loop -- each refusal is checked before the next.
      const bindings = await misnamed(operator, agent, ANCHOR_A, TIME_A);
      await expect(authorCatalog({
        path: operator.path,
        authority: operator.authority,
        purposes: completePolicyPurposes({ roleAgents: bindings.map(({ role, agent }) => ({ role, agent })) }),
        refreshBy: REFRESH_BY,
        bindings,
        anchors: [declaration(ANCHOR_A, "ab")],
        previousCatalogPath: operator.previousPath,
      })).rejects.toThrow(named);
      await expect(stat(operator.path)).rejects.toThrow();
    }
  });

  it("names the keys a catalog's revocations retire, which assertNoRetiredKeyBound refuses for any Agent (#5372)", async () => {
    const operator = await rotated();

    const retired = await retiredKeys(operator.previousPath);

    expect(retired.retired.map(({ keyId }) => keyId).sort()).toEqual(operator.solver.map(({ keyId }) => keyId).sort());
    for (const agent of [AGENT_A, AGENT_B]) {
      expect(() => assertNoRetiredKeyBound(retired, operator.solver.map(({ keyId }) => ({ agent, keyId }))))
        .toThrow(/retired key did:key:/u);
    }
    // A key no revocation retired passes, for any Agent.
    const fresh = await bindingsFor({
      root: operator.root, label: "b-solver", agent: AGENT_B, roles: SOLVER_ROLES, anchorDigest: ANCHOR_C, validFrom: TIME_C,
    });
    expect(() => assertNoRetiredKeyBound(retired, fresh)).not.toThrow();
  });

  /**
   * `jinn ceremony join` appends to a catalog that may hold revocations: its own, after a rotation,
   * or another operator's. The catalog the rotation left is joined where `rotated` moved it.
   */
  describe("appendOperator joining it", () => {
    async function join(operator: Awaited<ReturnType<typeof rotated>>, label: string, agent: string) {
      const bindings = await bindingsFor({
        root: operator.root, label, agent, roles: SOLVER_ROLES, anchorDigest: ANCHOR_C, validFrom: TIME_C,
      });
      return appendOperator({
        catalogPath: operator.previousPath,
        authority: operator.authority,
        newBindings: bindings,
        newAnchor: declaration(ANCHOR_C, "77"),
        refreshBy: REFRESH_BY,
      });
    }

    it("refuses, naming the revocation, to bind a key a revocation in the catalog retired, whichever Agent, and writes nothing (#5372)", async () => {
      const operator = await rotated();
      const named = new RegExp(
        `revocation (${operator.revocations.map(({ digest }) => digest).join("|")}) retired key did:key:`,
        "u",
      );
      const before = await readFile(operator.previousPath);

      for (const agent of [AGENT_A, AGENT_B]) {
        // eslint-disable-next-line no-await-in-loop -- each refusal is checked before the next.
        await expect(join(operator, "a-solver", agent)).rejects.toThrow(named);
      }

      expect(await readFile(operator.previousPath)).toEqual(before);
      await expect(stat(`${operator.previousPath}.lock`)).rejects.toThrow();
    });

    it("refuses, naming the revocation, a binding whose envelope binds a retired key while its entry names a fresh one, whichever Agent, and writes nothing (#5411)", async () => {
      const operator = await rotated();
      const named = new RegExp(
        `revocation (${operator.revocations.map(({ digest }) => digest).join("|")}) retired key did:key:`,
        "u",
      );
      const before = await readFile(operator.previousPath);

      for (const agent of [AGENT_A, AGENT_B]) {
        // eslint-disable-next-line no-await-in-loop -- each refusal is checked before the next.
        const newBindings = await misnamed(operator, agent, ANCHOR_C, TIME_C);
        await expect(appendOperator({
          catalogPath: operator.previousPath,
          authority: operator.authority,
          newBindings,
          newAnchor: declaration(ANCHOR_C, "77"),
          refreshBy: REFRESH_BY,
        })).rejects.toThrow(named);
      }

      expect(await readFile(operator.previousPath)).toEqual(before);
      await expect(stat(`${operator.previousPath}.lock`)).rejects.toThrow();
    });

    it("still appends keys no revocation retired, beside the revocations the catalog holds", async () => {
      const operator = await rotated();

      await join(operator, "b-solver", AGENT_B);

      const after = await readCatalog(operator.previousPath);
      expect(after.revocations).toEqual(operator.revocations);
      expect(after.bindings).toHaveLength(operator.previous.bindings.length + SOLVER_ROLES.length);
    });

    /**
     * A rebind into the catalog the rotation left, once Agent B has joined it under the same voucher.
     * Agent B's bindings and the policy successor that accepts it pass every other rebind check, so
     * only the retired-key check stands between the retired keys and Agent B.
     */
    describe("rebindRoles into it", () => {
      const ANCHOR_D = "sha256:4444444444444444444444444444444444444444444444444444444444444444" as const;

      async function rebind(operator: Awaited<ReturnType<typeof rotated>>, label: string, agent: string) {
        const replacements = await bindingsFor({
          root: operator.root, label, agent, roles: SOLVER_ROLES, anchorDigest: ANCHOR_D, validFrom: TIME_C,
        });
        return rebindRoles({ catalogPath: operator.previousPath, replacements, anchor: declaration(ANCHOR_D, "88") });
      }

      it("refuses, naming the revocation, a replacement whose key a revocation in the catalog retired, whichever Agent, and writes nothing (#5387)", async () => {
        const operator = await rotated();
        await join(operator, "b-solver", AGENT_B);
        const named = new RegExp(
          `revocation (${operator.revocations.map(({ digest }) => digest).join("|")}) retired key did:key:`,
          "u",
        );
        const before = await readFile(operator.previousPath);

        for (const agent of [AGENT_B, AGENT_A]) {
          // The rotation's retiring store, opened again: the keys its revocations retired.
          // eslint-disable-next-line no-await-in-loop -- each refusal is checked before the next.
          await expect(rebind(operator, "a-solver", agent)).rejects.toThrow(named);
        }

        expect(await readFile(operator.previousPath)).toEqual(before);
        await expect(stat(`${operator.previousPath}.lock`)).rejects.toThrow();
      });

      it("still rebinds Agent B to keys no revocation retired, beside the revocations the catalog holds", async () => {
        const operator = await rotated();
        await join(operator, "b-solver", AGENT_B);
        const joined = await readCatalog(operator.previousPath);

        const result = await rebind(operator, "b-solver-rotated", AGENT_B);

        const after = await readCatalog(operator.previousPath);
        expect(after.revocations).toEqual(operator.revocations);
        expect(after.bindings.map(({ digest }) => digest)).toEqual(
          [...joined.bindings.map(({ digest }) => digest), ...result.bindings.map(({ digest }) => digest)],
        );
      });
    });
  });

  it("refuses, naming it, a revocation whose anchor the previous catalog does not declare, and writes nothing", async () => {
    const operator = await rotated();
    await writeFile(operator.previousPath, JSON.stringify({
      ...operator.previous,
      anchors: operator.previous.anchors.filter(({ digest }) => digest !== operator.revocationAnchor.digest),
    }));

    await expect(reauthor(operator)).rejects.toThrow(
      new RegExp(`revocation ${operator.revocations[0]!.digest} .*relies on anchor ${operator.revocationAnchor.digest}`, "u"),
    );
    await expect(stat(operator.path)).rejects.toThrow();
  });

  it("refuses an anchor declared differently from the previous catalog: it would move a carried record's time", async () => {
    const operator = await rotated();

    await expect(reauthor(operator, { anchor: declaration(ANCHOR_A, "98") })).rejects.toThrow(/declared differently/u);
    await expect(stat(operator.path)).rejects.toThrow();
  });

  it("still writes no revocations for a genesis that replaces no catalog", async () => {
    const operator = await rotated();

    const result = await reauthor(operator, { previous: false });

    expect((await readCatalog(operator.path)).revocations).toEqual([]);
    expect(result.carriedRevocations).toEqual([]);
  });
});

/**
 * The catalog holds each entry's digest and sealed envelope, and a verifier reads the key, Agent and
 * anchors from the envelope. Every writer must therefore refuse an entry whose own fields say
 * otherwise (#5419). Each case starts from entries the writer accepts.
 */
describe.each(["authorCatalog", "appendOperator", "rebindRoles"] as const)("%s reads each entry from its sealed envelope", (writer) => {
  const ROLES = ["solver-delivery", "solver-settlement"] as const;
  const AGENT = writer === "appendOperator" ? AGENT_B : AGENT_A;
  /** The anchor the write declares; genesis declared ANCHOR_A, and for a rebind Agent B's join ANCHOR_C. */
  const ANCHOR = ANCHOR_B;

  async function setup() {
    const { root, path: catalogPath, authority } = await genesis();
    if (writer === "rebindRoles") {
      // Agent B joins first, so the policy accepts both Agents and only the envelope tells them apart.
      await appendOperator({
        catalogPath,
        authority,
        newBindings: await bindingsFor({
          root, label: "b-solver", agent: AGENT_B, roles: ROLES, anchorDigest: ANCHOR_C, validFrom: TIME_B,
        }),
        newAnchor: declaration(ANCHOR_C, "ef"),
        refreshBy: REFRESH_BY,
      });
    }
    const authored = (anchorDigest: `sha256:${string}`) => bindingsFor({
      root, label: "written", agent: AGENT, roles: ROLES, anchorDigest, validFrom: TIME_B,
    });
    const path = writer === "authorCatalog" ? join(root, "written.json") : catalogPath;
    const anchor = declaration(ANCHOR, "cd");
    const write = (entries: readonly SealedBindingEntry[]): Promise<unknown> => {
      switch (writer) {
        case "authorCatalog":
          return authorCatalog({
            path,
            authority,
            purposes: completePolicyPurposes({ roleAgents: entries.map(({ role, agent }) => ({ role, agent })) }),
            refreshBy: REFRESH_BY,
            bindings: entries,
            anchors: [anchor],
          });
        case "appendOperator":
          return appendOperator({ catalogPath: path, authority, newBindings: entries, newAnchor: anchor, refreshBy: REFRESH_BY });
        case "rebindRoles":
          return rebindRoles({ catalogPath: path, replacements: entries, anchor });
      }
    };
    const contents = () => readFile(path).catch(() => undefined);
    const before = await contents();
    const refuses = async (entries: readonly SealedBindingEntry[], reason: RegExp): Promise<void> => {
      await expect(write(entries)).rejects.toThrow(reason);
      expect(await contents()).toEqual(before);
      await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    };
    const signers = await openRoleSigners({
      storePath: join(root, "written.enc.json"), password: PASSWORD, ownedRoles: ROLES, create: true,
    });
    /** Change the sealed record and update its digest, leaving the entry's other fields alone. */
    const resealed = async (entry: SealedBindingEntry, patch: Partial<KeyBinding>): Promise<SealedBindingEntry> => {
      const { value } = validateKeyBinding(entry.envelopeBytes);
      const { envelopeBytes } = await sealKeyBinding(
        { ...value!, ...patch },
        signers.get(entry.role)!.dsseSigner,
      );
      return { ...entry, envelopeBytes, digest: recordDigest(envelopeBytes) };
    };
    return { authored, entries: await authored(ANCHOR), write, refuses, resealed };
  }

  it("writes the entries every case below starts from", async () => {
    const { entries, write } = await setup();
    await expect(write(entries)).resolves.toBeDefined();
  });

  it("refuses an entry whose digest is not its envelope's record digest, and writes nothing", async () => {
    const { entries: [first, second], refuses } = await setup();
    await refuses([{ ...first!, digest: ANCHOR_C }, second!], /is not the record digest of its sealed envelope/u);
  });

  it("refuses, rather than drops, an entry that repeats another entry's digest over a different envelope", async () => {
    const { entries: [first, second], refuses } = await setup();
    await refuses([first!, { ...second!, digest: first!.digest }], /is not the record digest of its sealed envelope/u);
  });

  it("refuses a non-EOA ceremony in the envelope and writes nothing", async () => {
    const { entries: [first, second], refuses, resealed } = await setup();
    const { ceremony } = validateKeyBinding(first!.envelopeBytes).value!;
    const changed = await resealed(first!, { ceremony: { ...ceremony, type: "safe" } });
    await refuses([changed, second!], /ceremony type "safe"/u);
  });

  it("refuses ceremony evidence from another binding and writes nothing", async () => {
    const { entries: [first, second], refuses } = await setup();
    await refuses([{ ...first!, ceremony: second!.ceremony }, second!], /ceremony evidence/u);
  });

  it("refuses a role with another scope and writes nothing", async () => {
    const { entries: [first, second], refuses } = await setup();
    await refuses([{ ...first!, role: second!.role }, second!], /scope/u);
  });

  it("refuses an entry whose anchorDigest its envelope does not reference, and writes nothing", async () => {
    const { authored, entries: [, second], refuses } = await setup();
    const [elsewhere] = await authored(ANCHOR_A);
    await refuses([{ ...elsewhere!, anchorDigest: ANCHOR }, second!], new RegExp(`names anchor ${ANCHOR}, which its sealed`, "u"));
  });

  it("refuses an envelope that references an anchor beside the write's own, and writes nothing", async () => {
    const { entries: [first, second], refuses, resealed } = await setup();
    await refuses([await resealed(first!, { anchors: [{ digest: ANCHOR }, { digest: ANCHOR_C }] }), second!], new RegExp(`undeclared anchor ${ANCHOR_C}`, "u"));
  });

  it("refuses an entry whose envelope is not a conforming sealed KeyBinding, and writes nothing", async () => {
    const { entries: [first, second], refuses } = await setup();
    const envelopeBytes = new TextEncoder().encode("not an envelope");
    const reason = /is not a conforming sealed KeyBinding/u;
    await refuses([{ ...first!, envelopeBytes, digest: recordDigest(envelopeBytes) }, second!], reason);
    // Under a digest another entry holds, it is refused rather than dropped as a repeat.
    await refuses([first!, { ...second!, envelopeBytes, digest: first!.digest }], reason);
  });

  it.each([
    ["keyId", (entry: SealedBindingEntry, other: SealedBindingEntry) => ({ ...entry, keyId: other.keyId })],
    ["agent", (entry: SealedBindingEntry) => ({ ...entry, agent: AGENT === AGENT_A ? AGENT_B : AGENT_A })],
  ] as const)("refuses an entry whose %s is not its envelope's, and writes nothing", async (_field, tamper) => {
    const { entries: [first, second], refuses } = await setup();
    await refuses([tamper(first!, second!), second!], /names key .* but its sealed envelope binds key/u);
  });
});
