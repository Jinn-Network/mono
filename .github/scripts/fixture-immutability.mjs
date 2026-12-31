#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLATFORM_CATALOG_PATH, loadStackPublishedCatalogPackages } from './platform-catalog.mjs';
import { FIXTURE_MANIFEST_NAME, loadFixtureGuardedCatalogPackages, readFixtureManifest } from './fixture-manifest.mjs';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function compareFixtureManifests(baseline, candidate, { label }) {
  const candidateById = new Map(candidate.entries.map((entry) => [entry.id, entry.sha256]));
  for (const entry of baseline.entries) {
    if (!candidateById.has(entry.id)) {
      throw new Error(`${label}: ${entry.id} was removed; fixtures are append-only`);
    }
    const actual = candidateById.get(entry.id);
    if (actual !== entry.sha256) {
      throw new Error(
        `${label}: ${entry.id} changed from ${entry.sha256} to ${actual}; a published fixture is never edited, `
        + 'it is superseded by a new fixture plus a dated erratum',
      );
    }
  }
  const candidateErrata = new Map(candidate.errata.map((erratum) => [erratum.id, erratum]));
  for (const erratum of baseline.errata) {
    if (!candidateErrata.has(erratum.id)) {
      throw new Error(`${label}: erratum for ${erratum.id} was removed; errata are append-only`);
    }
  }
  for (const erratum of candidate.errata) {
    if (!candidateById.has(erratum.id)) {
      throw new Error(`${label}: erratum names ${erratum.id}, which is not a fixture in this manifest`);
    }
    if (!candidateById.has(erratum.supersededBy)) {
      throw new Error(`${label}: erratum for ${erratum.id} names supersededBy ${erratum.supersededBy}, which is not a fixture in this manifest`);
    }
    if (!ISO_DATE.test(String(erratum.date))) {
      throw new Error(`${label}: erratum for ${erratum.id} needs an ISO date (YYYY-MM-DD), got ${erratum.date}`);
    }
    if (typeof erratum.reason !== 'string' || erratum.reason.trim() === '') {
      throw new Error(`${label}: erratum for ${erratum.id} needs a non-empty reason`);
    }
  }
  const baselineIds = new Set(baseline.entries.map((entry) => entry.id));
  return {
    added: candidate.entries.map((entry) => entry.id).filter((id) => !baselineIds.has(id)),
  };
}

// Returns null only when the ref has no such file. Any other failed read is an error: read as
// "nothing there", it would skip the comparison and pass (#5488).
function readFileAtRef(ref, path, exec) {
  const git = (args) => {
    const result = exec(args);
    if (result.status !== 0) throw new Error(`cannot read ${path} at ${ref}: ${result.stderr.trim()}`);
    return result.stdout;
  };
  if (git(['ls-tree', '--full-tree', '--name-only', ref, '--', path]) === '') return null;
  return git(['show', `${ref}:${path}`]);
}

export function readManifestAtRef(ref, packageDirectory, { exec = defaultGit } = {}) {
  const text = readFileAtRef(ref, `${packageDirectory}/fixtures/${FIXTURE_MANIFEST_NAME}`, exec);
  if (text === null) return null;
  const manifest = JSON.parse(text);
  return { version: manifest.version ?? 1, entries: manifest.entries ?? [], errata: manifest.errata ?? [] };
}

// Where each package lived at the ref, by name, so a package that moved is compared with its
// own manifest at the old directory.
function readPackageDirectoriesAtRef(ref, exec = defaultGit) {
  const text = readFileAtRef(ref, PLATFORM_CATALOG_PATH, exec);
  return new Map((text === null ? [] : JSON.parse(text).packages).map(({ name, path }) => [name, path]));
}

function defaultGit(args) {
  // spawnSync's default output limit is 1 MiB, which a large manifest can pass.
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: Infinity });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.error?.message ?? result.stderr ?? '' };
}

function parseSemver(version, label) {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(String(version));
  if (!match) throw new Error(`${label}: ${version} is not a semver`);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function assertMinorBump(publishedVersion, candidateVersion, { label, added }) {
  const published = parseSemver(publishedVersion, label);
  const candidate = parseSemver(candidateVersion, label);
  const publishedRank = [published.major, published.minor, published.patch];
  const candidateRank = [candidate.major, candidate.minor, candidate.patch];
  const identical = candidateRank.every((value, index) => value === publishedRank[index]);
  const ahead = candidateRank.some((value, index) => value > publishedRank[index]
    && candidateRank.slice(0, index).every((earlier, i) => earlier === publishedRank[i]));
  // A candidate re-publishing the exact version already on the registry is the
  // documented stable-lane recovery path (a failed multi-package publish is safe
  // to re-run; docs/runbooks/stack-npm-publishing.md #Recovery). It adds no
  // fixture and protects nothing, so the ahead-of-latest requirement does not
  // apply here. This is not a bypass of the append-only half: compareFixtureManifests
  // already ran against this same baseline and would have thrown on any digest
  // mismatch or removal before assertMinorBump is ever reached.
  if (!ahead && !identical) {
    throw new Error(`${label}: candidate ${candidateVersion} is not ahead of the published ${publishedVersion}`);
  }
  if (added.length === 0) return;
  const bumped = candidate.major > published.major || candidate.minor > published.minor;
  if (!bumped) {
    throw new Error(
      `${label}: ${added.length} fixture added since ${publishedVersion} (${added.join(', ')}); `
      + `a fixture addition is at least a minor bump, but ${candidateVersion} keeps minor ${published.minor}`,
    );
  }
}

// npm pack --json can report an error as JSON or as an npm diagnostic. A missing
// tarball for a published version is a failed download, even with code E404.
function packageNotFound({ stdout, stderr }) {
  if (/\.tgz\b/u.test(`${stdout}\n${stderr}`)) return false;
  for (const output of [stdout, stderr]) {
    if (!output?.trim().startsWith('{')) continue;
    const code = JSON.parse(output).error?.code;
    if (code) return code === 'E404';
  }
  return /^npm (?:error|ERR!) code E404$/mu.test(stderr);
}

function commandFailure(command, { status, stderr, stdout }) {
  const detail = [stderr, stdout].filter(Boolean).join('\n').trim();
  return new Error(`${command} failed: ${detail || `exit ${status}`}`);
}

export function readManifestFromRegistry(name, { exec = defaultNpm, npmCommand = 'npm' } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'jinn-fixture-registry-'));
  try {
    const packed = exec(npmCommand, ['pack', `${name}@latest`, '--json', '--pack-destination', workDir], workDir);
    if (packed.status !== 0) {
      if (packageNotFound(packed)) return null;
      throw commandFailure('npm pack', packed);
    }
    const [entry] = JSON.parse(packed.stdout);
    if (!entry?.filename || !entry.version) throw new Error('npm pack returned no filename or version');
    const extracted = exec('tar', ['-xzf', join(workDir, entry.filename), '-C', workDir], workDir);
    if (extracted.status !== 0) throw commandFailure('tar', extracted);
    let bytes;
    try {
      bytes = readFileSync(join(workDir, 'package', 'fixtures', FIXTURE_MANIFEST_NAME), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const manifest = JSON.parse(bytes);
    if (!Array.isArray(manifest?.entries) || !Array.isArray(manifest.errata ?? [])) {
      throw new Error(`${FIXTURE_MANIFEST_NAME} needs an entries array and an optional errata array`);
    }
    return {
      version: entry.version,
      manifest: { version: manifest.version ?? 1, entries: manifest.entries, errata: manifest.errata ?? [] },
    };
  } catch (error) {
    throw new Error(`cannot read fixture baseline for ${name}@latest: ${error.message}`, { cause: error });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function defaultNpm(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} stopped by ${result.signal}`);
  return result;
}

export function runRegistryBaseline(root, candidateVersion) {
  let checked = 0;
  for (const pkg of loadStackPublishedCatalogPackages(root)) {
    const candidate = readFixtureManifest(join(root, pkg.directory));
    if (candidate === null) continue;
    const published = readManifestFromRegistry(pkg.name);
    if (published === null) {
      console.log(`${pkg.directory}: no fixture manifest published at latest`);
      continue;
    }
    const { added } = compareFixtureManifests(published.manifest, candidate, { label: pkg.directory });
    assertMinorBump(published.version, candidateVersion, { label: pkg.directory, added });
    checked += 1;
  }
  console.log(`fixture immutability holds against the published registry set across ${checked} packages`);
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const args = process.argv.slice(2);
    const root = args.includes('--root') ? args[args.indexOf('--root') + 1] : process.cwd();
    if (args.includes('--registry-baseline')) {
      const version = args[args.indexOf('--version') + 1];
      if (!args.includes('--version') || !version) throw new Error('--version <candidate-version> is required');
      runRegistryBaseline(root, version);
    } else {
      const base = args[args.indexOf('--base') + 1];
      if (!args.includes('--base') || !base) throw new Error('--base <git-ref> is required');
      const baseDirectories = readPackageDirectoriesAtRef(base);
      let checked = 0;
      const additions = [];
      for (const pkg of loadFixtureGuardedCatalogPackages(root)) {
        const baseline = readManifestAtRef(base, baseDirectories.get(pkg.name) ?? pkg.directory);
        if (baseline === null) continue;
        // A missing manifest is compared as an empty one, so deleting it removes every entry.
        const candidate = readFixtureManifest(join(root, pkg.directory)) ?? { version: 1, entries: [], errata: [] };
        const { added } = compareFixtureManifests(baseline, candidate, { label: pkg.directory });
        checked += 1;
        if (added.length > 0) additions.push(`${pkg.directory}: +${added.join(', +')}`);
      }
      console.log(`fixture immutability holds across ${checked} packages against ${base}`);
      if (additions.length > 0) {
        console.log(`fixture additions in this change (each needs a minor bump and a changelog note):\n  ${additions.join('\n  ')}`);
      }
    }
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
