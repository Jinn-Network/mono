// The packed operator installs the way an operator installs it, and stays fail-closed without the
// optional GLiNER runtime (#5402).
//
// `@lmoe/gliner-onnx` 0.1.0 reaches onnxruntime-node 1.21.0, whose Linux x64 postinstall fetches
// optional CUDA libraries and fails the install when it cannot. From 2026-11-17 the file it asks
// for returned 404, and a global install of the operator failed with it. Every lane sets both
// ONNXRUNTIME_NODE_INSTALL variables to `skip` (`workflow-onnxruntime-skip.test.mjs`), so none of
// them could see that. This test sets neither.
//
// The file is served again, so waiting for a 404 would prove nothing. The same postinstall also
// throws on a host whose `nvcc` reports CUDA 11, so a stub `nvcc` makes it fail on every run. The
// newer onnxruntime-node under the required `@huggingface/transformers` 4 does not consult `nvcc`
// by default and downloads from NuGet as it does for any operator.
//
// Off Linux x64 the 1.21.0 postinstall does nothing by default. To run this check there, set
// `npm_config_onnxruntime_node_install_cuda=true npm_config_onnxruntime_node_install=skip`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';

const operatorRoot = resolve(import.meta.dirname, '../../operator');

// Runs inside the installed package: the daemon's own detector, scrub pipeline and publish path.
const PUBLISH_PROBE = `
import { Store } from './dist/store/store.js';
import { CapturesStore } from './dist/store/captures.js';
import { publishCaptureEnvelope } from './dist/captures/publish.js';
import { buildScrubPipeline } from './dist/trajectory/scrub/build.js';
import { maybeBuildPiiDetector } from './dist/trajectory/scrub/pii-build.js';

const store = new Store(':memory:');
const captures = new CapturesStore(store);
const contents = { content: { 'tool.output': 'raw capture content' }, structural: { 'jinn.span.kind': 'tool' } };
for (const [sessionId, attributes] of Object.entries(contents)) {
  captures.savePending({
    sessionId, capturedAt: '2026-05-08T00:00:00.000Z', originatingTool: { name: 'claude-code', version: '1.0.0' },
    capturePath: 'A', status: 'pending', spanCount: 1, durationMs: 1000, redactedSpanCount: 0,
  });
  captures.appendSpan({
    sessionId, spanId: 'b'.repeat(16), traceId: 'c'.repeat(32), parentSpanId: null, name: 'tool',
    startTimeUnixNano: '1', endTimeUnixNano: '2', attributes, redactedKeys: [],
  });
}

const boot = [];
const piiDetector = await maybeBuildPiiDetector({ enabled: true }, (message) => boot.push(message));
const uploads = [];
const upload = async (value) => {
  uploads.push(value);
  throw new Error('reached an upload');
};
const refusals = {};
for (const sessionId of Object.keys(contents)) {
  refusals[sessionId] = await publishCaptureEnvelope(sessionId, {
    captures,
    participant: { safeAddress: '0x' + '1'.repeat(40), agentEoa: '0x' + '2'.repeat(40) },
    signer: { address: '0x' + '2'.repeat(40) },
    clientGitSha: 'abc1234',
    scrubPipeline: buildScrubPipeline({ piiDetector }),
    publishArtifact: upload,
    publishEnvelope: upload,
    anchorEnvelope: upload,
  }).then(() => null, (error) => ({ name: error.name, message: error.message }));
}
store.close();
process.stdout.write(JSON.stringify({ boot: boot.join('\\n'), refusals, uploads: uploads.length }));
`;

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed:\n${result.error ?? ''}\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

test('a global install of the packed operator survives a failed GLiNER install and refuses to publish', (t) => {
  assert.ok(
    existsSync(join(operatorRoot, 'dist/bin/jinn.js')),
    'run `cd operator && yarn install && yarn build` before this check',
  );
  const scratch = mkdtempSync(join(tmpdir(), 'jinn-operator-stock-install-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  run('npm', ['pack', '--silent', '--pack-destination', scratch], { cwd: operatorRoot });
  const [archive] = readdirSync(scratch).filter((name) => name.endsWith('.tgz'));
  assert.ok(archive, 'npm pack produced no tarball');

  const prefix = join(scratch, 'prefix');
  const home = join(scratch, 'home');
  mkdirSync(home);
  const installed = join(prefix, 'lib/node_modules/@jinn-network/operator');
  const gliner = join(installed, 'node_modules/@lmoe/gliner-onnx');
  const stubs = join(scratch, 'stubs');
  mkdirSync(stubs);
  writeFileSync(join(stubs, 'nvcc'), '#!/bin/sh\necho "Cuda compilation tools, release 11.8, V11.8.89"\n', { mode: 0o755 });
  const operatorEnv = { ...process.env, PATH: `${stubs}${delimiter}${process.env.PATH}` };
  delete operatorEnv.ONNXRUNTIME_NODE_INSTALL;
  delete operatorEnv.ONNXRUNTIME_NODE_INSTALL_CUDA;
  const install = (env) => run(
    'npm',
    ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', join(scratch, archive)],
    { cwd: scratch, env },
  );

  install(operatorEnv);
  assert.ok(!existsSync(gliner), 'the onnxruntime-node postinstall was meant to fail, so npm should have left @lmoe/gliner-onnx out');
  run(join(prefix, 'bin/jinn'), ['version', '--json'], { cwd: scratch, env: { ...process.env, HOME: home } });

  const probe = join(installed, 'stock-install-probe.mjs');
  writeFileSync(probe, PUBLISH_PROBE);
  const report = JSON.parse(run(process.execPath, [probe], { cwd: scratch, env: { ...process.env, HOME: home } }));
  assert.equal(report.uploads, 0, 'a capture reached an upload without the ML PII tier');
  assert.match(report.boot, /ONNXRUNTIME_NODE_INSTALL_CUDA=skip/u);
  for (const [sessionId, refusal] of Object.entries(report.refusals)) {
    assert.equal(refusal?.name, 'MlPiiUnavailableError', `${sessionId}: ${JSON.stringify(refusal)}`);
    assert.match(refusal.message, /ONNXRUNTIME_NODE_INSTALL_CUDA=skip/u);
  }

  // The remedy the refusal names, on the same host.
  install({ ...operatorEnv, ONNXRUNTIME_NODE_INSTALL_CUDA: 'skip' });
  assert.ok(existsSync(gliner), 'reinstalling with ONNXRUNTIME_NODE_INSTALL_CUDA=skip should bring the package back');
  writeFileSync(probe, "const { GLiNER1ONNXRuntime } = await import('@lmoe/gliner-onnx');\nprocess.stdout.write(typeof GLiNER1ONNXRuntime.fromPretrained);\n");
  assert.equal(run(process.execPath, [probe], { cwd: scratch, env: { ...process.env, HOME: home } }), 'function');
});
