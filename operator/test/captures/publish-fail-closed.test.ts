import { registerHooks } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Store } from '../../src/store/store.js';
import { CapturesStore } from '../../src/store/captures.js';
import { publishCaptureEnvelope, type CapturePublishDeps } from '../../src/captures/publish.js';
import { buildScrubPipeline } from '../../src/trajectory/scrub/build.js';
import { maybeBuildPiiDetector, MlPiiUnavailableError } from '../../src/trajectory/scrub/pii-build.js';

const SAFE = `0x${'1'.repeat(40)}` as const;
const AGENT = `0x${'2'.repeat(40)}` as const;
const PLAINTEXT = 'this raw capture content must never reach IPFS';

type PublishedArtifact = { artifactType: string; payload: unknown };

function publishDeps(
  captures: CapturesStore,
  scrubPipeline: CapturePublishDeps['scrubPipeline'],
  publishedArtifacts: PublishedArtifact[],
): CapturePublishDeps {
  return {
    captures,
    participant: { safeAddress: SAFE, agentEoa: AGENT },
    signer: { address: AGENT },
    clientGitSha: 'abc1234',
    defaultArtifactEndpoint: 'https://operator.example/artifacts',
    scrubPipeline,
    publishArtifact: async ({ artifactType, payload }) => {
      publishedArtifacts.push({ artifactType, payload });
      return {
        cid: `bafy${artifactType.replace(/[^a-z0-9]/gi, '')}`,
        sha256: 'd'.repeat(64),
        endpoint: 'https://operator.example/artifacts',
        priceUsdc: '0',
      };
    },
    publishEnvelope: async () => ({ cid: 'bafyenvelope', sha256: 'e'.repeat(64) }),
    anchorEnvelope: async () => ({ txHash: `0x${'e'.repeat(64)}`, blockNumber: 1 }),
    signEnvelope: async () => ({
      algo: 'secp256k1',
      signer: AGENT,
      hash: `0x${'f'.repeat(64)}`,
      sig: `0x${'0'.repeat(130)}`,
    }),
    now: () => new Date('2026-05-08T00:00:02.000Z'),
  };
}

// B1 end-to-end: when ML PII is enabled but the model failed to load, the
// resulting pipeline's ML stage hard-throws on every scrub call. The publish
// path runs the scrub BEFORE any artifact upload, so the throw aborts the
// publish and NOTHING is published — fail closed, no raw leak. The daemon staying
// alive is covered by pii-build.test.ts (construction no longer throws); this
// proves the publish-altitude abort actually fires and does not leak.
describe('publishCaptureEnvelope fails closed when ML PII enabled but model failed to load', () => {
  let store: Store;
  let captures: CapturesStore;

  beforeEach(() => {
    store = new Store(':memory:');
    captures = new CapturesStore(store);
    captures.savePending({
      sessionId: 'fc-1',
      capturedAt: '2026-05-08T00:00:00.000Z',
      originatingTool: { name: 'claude-code', version: '1.0.0' },
      capturePath: 'A',
      status: 'pending',
      spanCount: 1,
      durationMs: 1000,
      redactedSpanCount: 0,
      repoRemoteUrl: 'git@example.com:repo.git',
      repoCommitHash: 'a'.repeat(40),
    });
    captures.appendSpan({
      sessionId: 'fc-1',
      spanId: 'b'.repeat(16),
      traceId: 'c'.repeat(32),
      parentSpanId: null,
      name: 'tool',
      startTimeUnixNano: '1',
      endTimeUnixNano: '2',
      attributes: { 'jinn.span.kind': 'tool', 'tool.output': PLAINTEXT },
      redactedKeys: [],
    });
  });

  afterEach(() => store.close());

  it('aborts the publish and uploads nothing (no raw trajectory)', async () => {
    const piiDetector = await maybeBuildPiiDetector(
      { enabled: true },
      () => {},
      {
        create() {
          return {
            async init() {
              throw new Error('model download failed');
            },
            async detect() {
              return [];
            },
          };
        },
      },
    );
    expect(piiDetector).toBeDefined(); // fail-closed detector, not undefined
    const scrubPipeline = buildScrubPipeline({ piiDetector });

    const publishedArtifacts: PublishedArtifact[] = [];
    const deps = publishDeps(captures, scrubPipeline, publishedArtifacts);

    // publish must reject with the fail-closed error...
    await expect(publishCaptureEnvelope('fc-1', deps)).rejects.toThrow(/failing closed|NOT published/i);
    // ...and crucially must NOT have uploaded any artifact (no raw leak to IPFS).
    expect(publishedArtifacts).toEqual([]);
  });

  it('refuses every capture when the GLiNER package is not installed, and says how to get it', async () => {
    // A capture whose only attributes are structural: no detector call sees it.
    captures.savePending({
      sessionId: 'fc-structural',
      capturedAt: '2026-05-08T00:00:00.000Z',
      originatingTool: { name: 'claude-code', version: '1.0.0' },
      capturePath: 'A',
      status: 'pending',
      spanCount: 1,
      durationMs: 1000,
      redactedSpanCount: 0,
      repoRemoteUrl: 'git@example.com:repo.git',
      repoCommitHash: 'a'.repeat(40),
    });
    captures.appendSpan({
      sessionId: 'fc-structural',
      spanId: 'd'.repeat(16),
      traceId: 'c'.repeat(32),
      parentSpanId: null,
      name: 'tool',
      startTimeUnixNano: '1',
      endTimeUnixNano: '2',
      attributes: { 'jinn.span.kind': 'tool' },
      redactedKeys: [],
    });

    // The state npm leaves when the optional package's install fails (#5402):
    // the detector's own `import()` finds nothing. The specifier is a resolved
    // file URL here, because vitest resolves the import before Node does.
    const absent = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (!specifier.includes('@lmoe/gliner-onnx')) return nextResolve(specifier, context);
        throw Object.assign(new Error("Cannot find package '@lmoe/gliner-onnx'"), { code: 'ERR_MODULE_NOT_FOUND' });
      },
    });
    const logs: string[] = [];
    const piiDetector = await maybeBuildPiiDetector({ enabled: true }, (message) => logs.push(message))
      .finally(() => absent.deregister());
    expect(logs.join('\n')).toContain("Cannot find package '@lmoe/gliner-onnx'");
    expect(logs.join('\n')).toContain('ONNXRUNTIME_NODE_INSTALL_CUDA=skip');

    const publishedArtifacts: PublishedArtifact[] = [];
    const deps = publishDeps(captures, buildScrubPipeline({ piiDetector }), publishedArtifacts);
    for (const sessionId of ['fc-1', 'fc-structural']) {
      const refusal = await publishCaptureEnvelope(sessionId, deps).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal, sessionId).toBeInstanceOf(MlPiiUnavailableError);
      expect((refusal as Error).message).toContain('ONNXRUNTIME_NODE_INSTALL_CUDA=skip');
    }
    expect(publishedArtifacts).toEqual([]);
  });
});
