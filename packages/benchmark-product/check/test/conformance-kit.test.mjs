// The public conformance kit is the regression suite for the verifier and the
// self-test corpus for external implementations: the golden bundle must verify
// with all six checks, and every tampered variant must fail with the failure
// its kit manifest declares. Assertions are driven by manifest.json only —
// never by observed verifier output pasted back in.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const fixturesRoot = fileURLToPath(new URL("../fixtures", import.meta.url));
const kit = join(fixturesRoot, "public-bundle-conformance-v1");
const manifest = JSON.parse(readFileSync(join(kit, "manifest.json"), "utf8"));

async function verify(bundleDir) {
  try {
    const result = await exec(process.execPath, [bin, bundleDir, "--json"]);
    return { code: 0, output: JSON.parse(result.stdout) };
  } catch (error) {
    const failure = /** @type {{ code: number, stdout: string }} */ (error);
    return { code: failure.code, output: JSON.parse(failure.stdout) };
  }
}

test("kit manifest is sorted and covers exactly the tampered directories", () => {
  const ids = manifest.fixtures.map(({ id }) => id);
  assert.deepEqual(ids, [...ids].sort());
  assert.deepEqual(new Set(readdirSync(join(kit, "tampered"))), new Set(ids));
  assert.equal(manifest.format, "benchmark-product-conformance-kit/1");
  for (const fixture of manifest.fixtures) {
    assert.equal(fixture.path, `tampered/${fixture.id}`);
    assert.equal(fixture.expectedDisposition, "invalid");
    assert.equal(typeof fixture.expectedMessagePattern, "string");
    assert.equal(typeof fixture.externallyDetectable, "boolean");
    assert.ok(
      manifest.golden.expectedChecks.includes(fixture.expectedFailingCheck),
      `${fixture.id} names an unknown check ${fixture.expectedFailingCheck}`,
    );
  }
});

test("golden bundle verifies with the six checks in canonical order", async () => {
  const { code, output } = await verify(join(kit, manifest.golden.path));
  assert.equal(code, 0, JSON.stringify(output));
  assert.equal(output.ok, true);
  assert.deepEqual(output.checks, manifest.golden.expectedChecks);
});

for (const fixture of manifest.fixtures) {
  test(`tampered variant ${fixture.id} fails as its manifest declares`, async () => {
    const { code, output } = await verify(join(kit, fixture.path));
    assert.equal(code, 1, `${fixture.id} must exit 1`);
    assert.equal(output.ok, false);
    assert.equal(output.code, "record-integrity");
    assert.match(output.message, new RegExp(fixture.expectedMessagePattern), fixture.id);
  });
}

// By URL, not by specifier: the shared module is outside this package's typecheck project.
const { FIXTURE_MANIFEST_NAME, buildFixtureManifest, readFixtureManifest, writeFixtureManifest } = await import(
  new URL("../../../../.github/scripts/fixture-manifest.mjs", import.meta.url).href
);
const packageRoot = fileURLToPath(new URL("..", import.meta.url));

// Errata are hand-authored, so they are not compared here; the repository's fixture guard
// checks that each one is well formed.
function assertDigestManifestIsCurrent(root) {
  const stored = readFixtureManifest(root);
  assert.ok(stored, "fixtures/manifest.sha256.json is missing -- regenerate with: node scripts/write-fixture-digest-manifest.mjs");
  assert.deepEqual(
    { entries: stored.entries, version: stored.version },
    { entries: buildFixtureManifest(root).entries, version: 1 },
    "fixtures drifted -- regenerate with: node scripts/write-fixture-digest-manifest.mjs",
  );
}

test("fixtures digest manifest is current", () => {
  assertDigestManifestIsCurrent(packageRoot);
});

test("an erratum passes the manifest check and survives regeneration (#5489)", async () => {
  const directory = mkdtempSync(join(tmpdir(), "colophon-check-fixtures-"));
  try {
    // The writer finds its package and the shared module by relative path, so mirror both.
    const root = join(directory, "packages", "benchmark-product", "check");
    const writer = join("scripts", "write-fixture-digest-manifest.mjs");
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(packageRoot, writer), join(root, writer));
    cpSync(join(packageRoot, "..", "..", "..", ".github", "scripts"), join(directory, ".github", "scripts"), { recursive: true });
    cpSync(fixturesRoot, join(root, "fixtures"), { recursive: true });

    const before = readFixtureManifest(root);
    const [wrong, corrected] = before.entries;
    const erratum = { id: wrong.id, supersededBy: corrected.id, date: "2026-12-28", reason: "states the wrong refusal" };
    writeFixtureManifest(root, { ...before, errata: [erratum] });
    assertDigestManifestIsCurrent(root);

    // A nested file with the manifest's name is an ordinary fixture, as the guard reads it.
    mkdirSync(join(root, "fixtures", "nested"));
    writeFileSync(join(root, "fixtures", "nested", FIXTURE_MANIFEST_NAME), "{}\n");
    await exec(process.execPath, [join(root, writer)]);
    assertDigestManifestIsCurrent(root);
    const after = readFixtureManifest(root);
    assert.deepEqual(after.errata, [erratum]);
    const nested = `nested/${FIXTURE_MANIFEST_NAME}`;
    assert.deepEqual(after.entries.filter(({ id }) => id !== nested), before.entries);
    assert.ok(after.entries.some(({ id }) => id === nested));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
