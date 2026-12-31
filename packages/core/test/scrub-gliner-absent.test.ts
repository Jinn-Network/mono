import { describe, expect, it, vi } from 'vitest';
import {
  buildScrubPipeline,
  maybeBuildPiiDetector,
  MlPiiUnavailableError,
  scrubSpansForEmit,
} from '../src/scrub/index.js';
import type { Span } from '../src/trajectory/schema.js';

// npm leaves `@lmoe/gliner-onnx` out when its install fails, because it is an
// optional dependency (#5395, #5402). Importing it then rejects.
vi.mock('@lmoe/gliner-onnx', () => {
  throw Object.assign(new Error("Cannot find package '@lmoe/gliner-onnx' imported from gliner-detector.js"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
});

describe('ML PII detection enabled, GLiNER runtime not installed (#5402)', () => {
  it('names the missing package and how to get it, at boot and on each refusal', async () => {
    const logs: string[] = [];
    const detector = await maybeBuildPiiDetector({ enabled: true }, (message) => logs.push(message));
    const refusal = await detector!.detect('Ada Lovelace').then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(MlPiiUnavailableError);
    for (const text of [logs.join('\n'), (refusal as Error).message]) {
      expect(text).toContain('@lmoe/gliner-onnx');
      expect(text).toContain('ONNXRUNTIME_NODE_INSTALL_CUDA=skip');
      expect(text).toContain('npm install -g @jinn-network/operator');
      expect(text).toContain('restart the daemon');
    }
  });

  it('refuses before any scrub, so attributes the detector never reads cannot pass', async () => {
    const piiDetector = await maybeBuildPiiDetector({ enabled: true }, () => {});
    const pipeline = buildScrubPipeline({ piiDetector });

    await expect(pipeline.assertReady()).rejects.toBeInstanceOf(MlPiiUnavailableError);
  });

  it.each<[string, Span[]]>([
    ['a trajectory holding only structural attributes', [{
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      parentSpanId: null,
      name: 'test',
      kind: 'INTERNAL',
      startTimeUnixNano: '0',
      endTimeUnixNano: '1',
      attributes: { 'jinn.span.kind': 'tool' },
      events: [],
      status: { code: 'OK' },
    } as Span]],
    ['an empty trajectory', []],
  ])('refuses to scrub %s for emit (#5483)', async (_name, spans) => {
    const piiDetector = await maybeBuildPiiDetector({ enabled: true }, () => {});
    const pipeline = buildScrubPipeline({ piiDetector });

    await expect(scrubSpansForEmit(spans, pipeline, 'task-cid')).rejects.toBeInstanceOf(MlPiiUnavailableError);
  });

  it('is ready when ML PII detection is disabled', async () => {
    const piiDetector = await maybeBuildPiiDetector({ enabled: false }, () => {});
    expect(piiDetector).toBeUndefined();
    await expect(buildScrubPipeline({ piiDetector }).assertReady()).resolves.toBeUndefined();
  });
});
