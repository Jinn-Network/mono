import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';

import * as fixtureImmutability from './fixture-immutability.mjs';
import { assertMinorBump, compareFixtureManifests } from './fixture-immutability.mjs';
import { FIXTURE_MANIFEST_NAME, readFixtureManifest } from './fixture-manifest.mjs';
import { loadLanePublishableCatalogPackages, loadStackPublishedCatalogPackages } from './platform-catalog.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');

const baseline = {
  version: 1,
  entries: [{ id: 'golden/a.json', sha256: 'aa' }, { id: 'adversarial/b.json', sha256: 'bb' }],
  errata: [],
};

test('an unchanged manifest adds nothing', () => {
  assert.deepEqual(compareFixtureManifests(baseline, baseline, { label: 'packages/trust/core' }), {
    added: [],
  });
});

test('an added fixture is allowed and reported', () => {
  const candidate = { ...baseline, entries: [...baseline.entries, { id: 'adversarial/c.json', sha256: 'cc' }] };
  assert.deepEqual(compareFixtureManifests(baseline, candidate, { label: 'packages/trust/core' }), {
    added: ['adversarial/c.json'],
  });
});

test('a changed fixture byte is refused', () => {
  const candidate = { ...baseline, entries: [{ id: 'golden/a.json', sha256: 'ZZ' }, baseline.entries[1]] };
  assert.throws(
    () => compareFixtureManifests(baseline, candidate, { label: 'packages/trust/core' }),
    /packages\/trust\/core: golden\/a\.json changed from aa to ZZ; a published fixture is never edited, it is superseded by a new fixture plus a dated erratum/,
  );
});

test('a removed fixture is refused', () => {
  const candidate = { ...baseline, entries: [baseline.entries[0]] };
  assert.throws(
    () => compareFixtureManifests(baseline, candidate, { label: 'packages/trust/core' }),
    /packages\/trust\/core: adversarial\/b\.json was removed; fixtures are append-only/,
  );
});

test('a correction is accepted as a new fixture plus a dated erratum', () => {
  const candidate = {
    version: 1,
    entries: [...baseline.entries, { id: 'golden/a-corrected.json', sha256: 'cc' }],
    errata: [{ id: 'golden/a.json', supersededBy: 'golden/a-corrected.json', date: '2026-07-30', reason: 'sealed the wrong outcome value' }],
  };
  assert.deepEqual(compareFixtureManifests(baseline, candidate, { label: 'packages/trust/core' }), {
    added: ['golden/a-corrected.json'],
  });
});

// --- DR-2026-08-04 re-seal carve-out: closed by component C2 ---

test('the re-seal carve-out is gone from the script and its workflow', () => {
  assert.equal(fixtureImmutability.RESEAL_DR_ID, undefined);
  assert.equal(fixtureImmutability.parseResealAuthorization, undefined);
  assert.doesNotMatch(
    readFileSync(join(repoRoot, '.github/scripts/fixture-immutability.mjs'), 'utf8'),
    /allow-reseal/u,
  );
  assert.doesNotMatch(
    readFileSync(join(repoRoot, '.github/workflows/stack-fixture-immutability.yml'), 'utf8'),
    /allow-reseal|reseal\//u,
  );
});

test('a stray allowReseal option cannot re-open the gate', () => {
  // The carve-out was an option on this function. Any caller still passing it -- a stale
  // branch, a copied invocation -- must get the strict answer, not a silent bypass. Both
  // halves the carve-out admitted are covered: the re-sealed digest and the renamed id.
  const edited = { ...baseline, entries: [{ id: 'golden/a.json', sha256: 'ZZ' }, baseline.entries[1]] };
  const renamed = { ...baseline, entries: [baseline.entries[0], { id: 'adversarial/b-renamed.json', sha256: 'bb' }] };
  for (const options of [
    { label: 'packages/trust/core' },
    { label: 'packages/trust/core', allowReseal: true },
  ]) {
    assert.throws(
      () => compareFixtureManifests(baseline, edited, options),
      /packages\/trust\/core: golden\/a\.json changed from aa to ZZ; a published fixture is never edited, it is superseded by a new fixture plus a dated erratum/,
    );
    assert.throws(
      () => compareFixtureManifests(baseline, renamed, options),
      /packages\/trust\/core: adversarial\/b\.json was removed; fixtures are append-only/,
    );
  }
});

test('errata are append-only', () => {
  const withErratum = {
    ...baseline,
    errata: [{ id: 'golden/a.json', supersededBy: 'golden/a2.json', date: '2026-07-30', reason: 'wrong' }],
  };
  assert.throws(
    () => compareFixtureManifests(withErratum, baseline, { label: 'packages/trust/core' }),
    /packages\/trust\/core: erratum for golden\/a\.json was removed; errata are append-only/,
  );
});

test('a malformed erratum is refused', () => {
  const candidate = { ...baseline, errata: [{ id: 'golden/a.json', supersededBy: 'nope.json', date: '2026-07-30', reason: 'x' }] };
  assert.throws(
    () => compareFixtureManifests(baseline, candidate, { label: 'packages/trust/core' }),
    /packages\/trust\/core: erratum for golden\/a\.json names supersededBy nope\.json, which is not a fixture in this manifest/,
  );
  const undated = { ...baseline, errata: [{ id: 'golden/a.json', supersededBy: 'adversarial/b.json', date: 'soon', reason: 'x' }] };
  assert.throws(
    () => compareFixtureManifests(baseline, undated, { label: 'packages/trust/core' }),
    /packages\/trust\/core: erratum for golden\/a\.json needs an ISO date \(YYYY-MM-DD\), got soon/,
  );
  const unnamed = { ...baseline, errata: [{ id: 'ghost.json', supersededBy: 'adversarial/b.json', date: '2026-07-30', reason: 'x' }] };
  assert.throws(
    () => compareFixtureManifests(baseline, unnamed, { label: 'packages/trust/core' }),
    /packages\/trust\/core: erratum names ghost\.json, which is not a fixture in this manifest/,
  );
});

test('an addition against a published version requires a minor bump', () => {
  assert.doesNotThrow(() => assertMinorBump('0.1.0', '0.2.0', { label: 'packages/trust/core', added: ['a.json'] }));
  assert.doesNotThrow(() => assertMinorBump('0.1.0', '0.1.1', { label: 'packages/trust/core', added: [] }));
  assert.throws(
    () => assertMinorBump('0.1.0', '0.1.1', { label: 'packages/trust/core', added: ['a.json'] }),
    /packages\/trust\/core: 1 fixture added since 0\.1\.0 \(a\.json\); a fixture addition is at least a minor bump, but 0\.1\.1 keeps minor 1/,
  );
});

test('a major bump also satisfies the addition rule', () => {
  assert.doesNotThrow(() => assertMinorBump('0.9.0', '1.0.0', { label: 'packages/trust/core', added: ['a.json'] }));
});

test('a version that goes backwards is refused outright', () => {
  assert.throws(
    () => assertMinorBump('0.2.0', '0.1.0', { label: 'packages/trust/core', added: [] }),
    /packages\/trust\/core: candidate 0\.1\.0 is not ahead of the published 0\.2\.0/,
  );
});

test('re-publishing the exact published version is allowed when it adds no fixture (stable-lane recovery)', () => {
  // Regression: a half-published stack-v0.1.0 release re-run via workflow_dispatch
  // must not die on the packages already published at 0.1.0 -- runRegistryBaseline
  // compares candidateVersion (0.1.0) against each already-published package's
  // published.version (also 0.1.0), and re-publishing an identical version adds
  // no fixture and protects nothing.
  assert.doesNotThrow(() => assertMinorBump('0.1.0', '0.1.0', { label: 'packages/trust/core', added: [] }));
});

test('an identical version that somehow adds a fixture is still refused (no free minor bump)', () => {
  assert.throws(
    () => assertMinorBump('0.1.0', '0.1.0', { label: 'packages/trust/core', added: ['a.json'] }),
    /packages\/trust\/core: 1 fixture added since 0\.1\.0 \(a\.json\); a fixture addition is at least a minor bump, but 0\.1\.0 keeps minor 1/,
  );
});

// --- The command the required stack-fixture-gate runs, end to end ---

const immutabilityScript = join(repoRoot, '.github/scripts/fixture-immutability.mjs');
const checkerDirectory = 'packages/benchmark-product/check';
const checkerName = '@colophon-claims/check';

// Runs `--base` over this checkout against a base commit that holds only the given
// manifest. The commit lives in a throwaway repository, so nothing is written to this one:
// the command reads the base from its working directory and the candidate from `--root`.
function runAgainstBase(packageDirectory, manifest) {
  const cwd = mkdtempSync(join(tmpdir(), 'jinn-fixture-base-'));
  const git = (args, input) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', input });
    assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };
  try {
    git(['init', '--quiet']);
    const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(manifest));
    const path = `${packageDirectory}/fixtures/${FIXTURE_MANIFEST_NAME}`;
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
    const base = git([
      '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
      'commit-tree', git(['write-tree']), '-m', 'base',
    ]);
    return spawnSync(process.execPath, [immutabilityScript, '--root', repoRoot, '--base', base], {
      cwd,
      encoding: 'utf8',
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('editing an existing checker fixture fails the gate (#5465)', () => {
  const current = readFixtureManifest(join(repoRoot, checkerDirectory));
  const [first, ...rest] = current.entries;
  const result = runAgainstBase(checkerDirectory, { ...current, entries: [{ ...first, sha256: '0'.repeat(64) }, ...rest] });
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes(`${checkerDirectory}: ${first.id} changed from`), result.stderr);
});

test('removing an existing checker fixture fails the gate (#5465)', () => {
  const current = readFixtureManifest(join(repoRoot, checkerDirectory));
  const removed = { id: 'published-then-removed.json', sha256: '0'.repeat(64) };
  const result = runAgainstBase(checkerDirectory, { ...current, entries: [...current.entries, removed] });
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes(`${checkerDirectory}: ${removed.id} was removed`), result.stderr);
});

test('adding a checker fixture passes the gate and is reported (#5465)', () => {
  const current = readFixtureManifest(join(repoRoot, checkerDirectory));
  const [added, ...rest] = current.entries;
  const result = runAgainstBase(checkerDirectory, { ...current, entries: rest });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /holds across 1 packages/u);
  assert.ok(result.stdout.includes(`${checkerDirectory}: +${added.id}`), result.stdout);
});

test('deleting a whole fixtures directory is a removal, not a package with nothing to compare', () => {
  const bare = loadStackPublishedCatalogPackages(repoRoot)
    .find(({ directory }) => !existsSync(join(repoRoot, directory, 'fixtures')));
  assert.ok(bare, 'needs a guarded package without fixtures');
  const result = runAgainstBase(bare.directory, baseline);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes(`${bare.directory}: golden/a.json was removed`), result.stderr);
});

// The checker is guarded without being stack-published. It ships on its own version, so the
// stack's publish lanes, and the registry baseline the stable lane runs, must not pick it up.
test('guarding the checker does not add it to an npm publish lane (#5465)', () => {
  const stackPublished = loadStackPublishedCatalogPackages(repoRoot);
  for (const packages of [
    stackPublished,
    loadLanePublishableCatalogPackages(repoRoot, 'canary'),
    loadLanePublishableCatalogPackages(repoRoot, 'stable'),
  ]) {
    assert.ok(packages.length > 0);
    assert.ok(!packages.some(({ name }) => name === checkerName));
  }

  const dir = mkdtempSync(join(tmpdir(), 'jinn-fixture-npm-'));
  try {
    const log = join(dir, 'packed.txt');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$2" >> "$PACKED_LOG"\nexit 1\n');
    chmodSync(join(bin, 'npm'), 0o755);
    const result = spawnSync(process.execPath, [
      immutabilityScript, '--root', repoRoot, '--registry-baseline', '--version', '9.9.9',
    ], { encoding: 'utf8', env: { ...process.env, PACKED_LOG: log, PATH: `${bin}${delimiter}${process.env.PATH}` } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      readFileSync(log, 'utf8').trim().split('\n'),
      stackPublished
        .filter(({ directory }) => readFixtureManifest(join(repoRoot, directory)) !== null)
        .map(({ name }) => `${name}@latest`),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
