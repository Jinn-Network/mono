import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';

import * as fixtureImmutability from './fixture-immutability.mjs';
import { assertMinorBump, compareFixtureManifests, readManifestAtRef, readManifestFromRegistry } from './fixture-immutability.mjs';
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

const catalogPath = 'architecture/platform-packages.v1.json';

// Runs `--base` over this checkout against a base commit that holds only the given files.
// The commit lives in a throwaway repository, so nothing is written to this one: the
// command reads the base from its working directory and the candidate from `--root`.
function runAgainstBase(files) {
  const cwd = mkdtempSync(join(tmpdir(), 'jinn-fixture-base-'));
  const git = (args, input) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', input });
    assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };
  try {
    git(['init', '--quiet']);
    for (const [path, contents] of Object.entries(files)) {
      const blob = git(['hash-object', '-w', '--stdin'], typeof contents === 'string' ? contents : JSON.stringify(contents));
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
    }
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

const manifestPath = (directory) => `${directory}/fixtures/${FIXTURE_MANIFEST_NAME}`;
const currentManifest = (directory) => readFixtureManifest(join(repoRoot, directory));
const withFirstEntryEdited = ({ entries: [first, ...rest], ...manifest }) => (
  { ...manifest, entries: [{ ...first, sha256: '0'.repeat(64) }, ...rest] }
);

// Guarded without being stack-published (#5465, #5490).
for (const directory of [
  checkerDirectory,
  'packages/benchmarking/evidence',
  'packages/benchmarking/interop',
  'packages/benchmarking/protocol',
  'packages/benchmarking/records',
  'packages/benchmarking/testing',
]) {
  test(`editing an existing fixture of ${directory} fails the gate`, () => {
    const current = currentManifest(directory);
    const result = runAgainstBase({ [manifestPath(directory)]: withFirstEntryEdited(current) });
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(`${directory}: ${current.entries[0].id} changed from`), result.stderr);
  });

  test(`removing an existing fixture of ${directory} fails the gate`, () => {
    const current = currentManifest(directory);
    const removed = { id: 'published-then-removed.json', sha256: '0'.repeat(64) };
    const result = runAgainstBase({ [manifestPath(directory)]: { ...current, entries: [...current.entries, removed] } });
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(`${directory}: ${removed.id} was removed`), result.stderr);
  });

  test(`adding a fixture to ${directory} passes the gate and is reported`, () => {
    const current = currentManifest(directory);
    const [added, ...rest] = current.entries;
    const result = runAgainstBase({ [manifestPath(directory)]: { ...current, entries: rest } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /holds across 1 packages/u);
    assert.ok(result.stdout.includes(`${directory}: +${added.id}`), result.stdout);
  });
}

test('deleting a whole fixtures directory is a removal, not a package with nothing to compare', () => {
  const bare = loadStackPublishedCatalogPackages(repoRoot)
    .find(({ directory }) => !existsSync(join(repoRoot, directory, 'fixtures')));
  assert.ok(bare, 'needs a guarded package without fixtures');
  const result = runAgainstBase({ [manifestPath(bare.directory)]: baseline });
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes(`${bare.directory}: golden/a.json was removed`), result.stderr);
});

// --- A baseline the command cannot find or read (#5488) ---

const formerDirectory = 'packages/former/check';
const catalogWithCheckerAt = (path) => ({ packages: [{ name: checkerName, path }] });

test('a package that moved is compared with its manifest at the old directory (#5488)', () => {
  const current = currentManifest(checkerDirectory);
  const result = runAgainstBase({
    [catalogPath]: catalogWithCheckerAt(formerDirectory),
    [manifestPath(formerDirectory)]: withFirstEntryEdited(current),
  });
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes(`${checkerDirectory}: ${current.entries[0].id} changed from`), result.stderr);
});

test('a package that moved with its fixtures unchanged passes (#5488)', () => {
  const result = runAgainstBase({
    [catalogPath]: catalogWithCheckerAt(formerDirectory),
    [manifestPath(formerDirectory)]: currentManifest(checkerDirectory),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /holds across 1 packages/u);
  assert.doesNotMatch(result.stdout, /fixture additions/u);
});

test('a package that is new, and one that was retired, have nothing to compare (#5488)', () => {
  const result = runAgainstBase({
    [catalogPath]: { packages: [{ name: '@jinn-network/retired', path: 'packages/retired' }] },
    [manifestPath('packages/retired')]: baseline,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /holds across 0 packages/u);
});

test('a base manifest over 1 MiB is compared, not skipped (#5488)', () => {
  const padded = (manifest) => `${JSON.stringify(manifest)}${' '.repeat(2 * 1024 * 1024)}`;
  const current = currentManifest(checkerDirectory);
  const edited = runAgainstBase({ [manifestPath(checkerDirectory)]: padded(withFirstEntryEdited(current)) });
  assert.equal(edited.status, 1, edited.stdout);
  assert.ok(edited.stderr.includes(`${checkerDirectory}: ${current.entries[0].id} changed from`), edited.stderr);
  const unchanged = runAgainstBase({ [manifestPath(checkerDirectory)]: padded(current) });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /holds across 1 packages/u);
});

test('only a manifest absent from the base reads as no baseline (#5488)', () => {
  const read = (exec) => readManifestAtRef('base', checkerDirectory, { exec });
  const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
  const failed = { status: 128, stdout: '', stderr: 'fatal: broken object' };
  const listed = ok(`${manifestPath(checkerDirectory)}\n`);
  assert.equal(read(() => ok('')), null);
  assert.deepEqual(read(([command]) => (command === 'ls-tree' ? listed : ok(JSON.stringify(baseline)))), baseline);
  assert.throws(() => read(() => failed), /cannot read .*check\/fixtures\/manifest\.sha256\.json at base: fatal: broken object/u);
  assert.throws(() => read(([command]) => (command === 'ls-tree' ? listed : failed)), /cannot read .*: fatal: broken object/u);
  // A real unreachable ref, through the real git.
  assert.throws(() => readManifestAtRef('0'.repeat(40), checkerDirectory), /cannot read /u);
});

// --- The stable lane's registry baseline (#5504) ---

const fixturePackage = '@jinn-network/example';
const packOk = { status: 0, stdout: JSON.stringify([{ version: '0.1.0', filename: 'example.tgz' }]) };

function readPublishedFixture(unpack) {
  return readManifestFromRegistry(fixturePackage, {
    exec: (command, args, cwd) => {
      if (command === 'npm') {
        assert.deepEqual(args.slice(0, 3), ['pack', `${fixturePackage}@latest`, '--json']);
        return packOk;
      }
      assert.equal(command, 'tar');
      const fixtures = join(cwd, 'package', 'fixtures');
      mkdirSync(fixtures, { recursive: true });
      return unpack(join(fixtures, FIXTURE_MANIFEST_NAME)) ?? { status: 0 };
    },
  });
}

test('self-test: a registry error mentioning E404 is different from an npm E404 (#5504)', () => {
  const read = (code, summary) => readManifestFromRegistry(fixturePackage, {
    exec: () => ({ status: 1, stdout: JSON.stringify({ error: { code, summary } }), stderr: '' }),
  });
  assert.equal(read('E404', 'package not found'), null);
  assert.throws(
    () => read('E404', '404 Not Found - GET https://registry.example/example/-/example-0.1.0.tgz'),
    /@jinn-network\/example.*E404/u,
  );
  assert.throws(() => read('E503', 'expected E404'), /@jinn-network\/example.*E503/u);
});

test('a failed unpack stops the registry comparison (#5504)', () => {
  assert.throws(
    () => readPublishedFixture(() => ({ status: 2, stderr: 'tar: unexpected end of file' })),
    /@jinn-network\/example.*tar: unexpected end of file/u,
  );
});

test('self-test: only an absent published manifest can be skipped after unpacking (#5504)', () => {
  assert.equal(readPublishedFixture(() => {}), null);
  assert.deepEqual(readPublishedFixture((path) => writeFileSync(path, JSON.stringify(baseline))), {
    version: '0.1.0', manifest: baseline,
  });
  assert.throws(() => readPublishedFixture((path) => writeFileSync(path, '{}')), /@jinn-network\/example.*entries/u);
  assert.throws(() => readPublishedFixture((path) => mkdirSync(path)), /@jinn-network\/example.*EISDIR/u);
  assert.throws(() => readPublishedFixture((path) => writeFileSync(path, '{')), /@jinn-network\/example.*JSON/u);
});

// Being guarded is not being published. The checker is on neither lane; the benchmarking
// packages publish canaries but are never in a stable cut, so neither the stable lane nor the
// registry baseline it runs may pick any of them up.
test('the registry baseline checks only stable packages and stops on a failed lookup (#5465, #5490, #5504)', () => {
  const stackPublished = loadStackPublishedCatalogPackages(repoRoot);
  const groups = (packages) => [...new Set(packages.map(({ catalog }) => catalog.releaseGroup))].sort();
  const stable = ['implementations-v1', 'sealed-platform-v1'];
  assert.deepEqual(groups(stackPublished), stable);
  assert.deepEqual(groups(loadLanePublishableCatalogPackages(repoRoot, 'stable')), stable);
  assert.deepEqual(groups(loadLanePublishableCatalogPackages(repoRoot, 'canary')), ['benchmarking-product-v1', ...stable]);

  const dir = mkdtempSync(join(tmpdir(), 'jinn-fixture-npm-'));
  try {
    const log = join(dir, 'packed.txt');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$2" >> "$PACKED_LOG"\necho "npm error code $NPM_ERROR" >&2\nexit 1\n');
    chmodSync(join(bin, 'npm'), 0o755);
    const run = (code) => spawnSync(process.execPath, [
      immutabilityScript, '--root', repoRoot, '--registry-baseline', '--version', '9.9.9',
    ], {
      encoding: 'utf8',
      env: { ...process.env, PACKED_LOG: log, NPM_ERROR: code, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    const expected = stackPublished
      .filter(({ directory }) => readFixtureManifest(join(repoRoot, directory)) !== null)
      .map(({ name }) => `${name}@latest`);
    const result = run('E404');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), expected);

    writeFileSync(log, '');
    const outage = run('ECONNRESET');
    assert.equal(outage.status, 1, outage.stdout);
    assert.equal(readFileSync(log, 'utf8').trim(), expected[0]);
    assert.ok(outage.stderr.includes(expected[0]), outage.stderr);
    assert.match(outage.stderr, /ECONNRESET/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
