// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Repository structure runs before dependency installation. Ignore comments
// so examples of commands and triggers cannot satisfy the checks.
const workflow = readFileSync(new URL('../workflows/environment-suite.yml', import.meta.url), 'utf8')
  .replaceAll(/^[ \t]*#.*$/gmu, '');

test('the real testnet suite runs only on explicit dispatch', () => {
  const events = workflow.match(/^on:\n([\s\S]*?)(?=^\S)/mu)?.[1];
  assert.ok(events);
  assert.deepEqual(events.match(/^  \S.*$/gmu), ['  workflow_dispatch:']);
});

test('the full operator build precedes warm preflight and both release tiers', () => {
  // Partial sdk/plugin/core builds leave linked packages such as trust-core unbuilt.
  assert.match(workflow, /^defaults:\n  run:\n    working-directory: operator$/mu);
  const install = workflow.indexOf('run: yarn install --immutable');
  const build = workflow.search(/^ +(?:(?:- )?run: )?yarn build$/mu);
  assert.ok(install >= 0 && build > install, 'build the operator after installing its dependencies');
  for (const script of ['warm-operator-preflight', 'run-tier-2', 'run-tier-3']) {
    assert.ok(workflow.indexOf('yarn tsx scripts/release/' + script + '.ts') > build, 'build before ' + script);
  }
});
