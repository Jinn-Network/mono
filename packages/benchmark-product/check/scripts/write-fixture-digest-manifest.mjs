#!/usr/bin/env node
// Rewrites fixtures/manifest.sha256.json through .github/scripts/fixture-manifest.mjs, the same
// module whose walk the fixture guard checks against. Existing errata are preserved.
//
// Fixtures are append-only: to correct one, add a new fixture, record a dated erratum in the
// manifest by hand, then run this.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { rewriteFixtureManifest } from "../../../../.github/scripts/fixture-manifest.mjs";

const { entries } = rewriteFixtureManifest(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
console.log(`wrote digest manifest for ${entries.length} fixture files`);
