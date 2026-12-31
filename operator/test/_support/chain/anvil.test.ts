import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { baseSnapshotMechFactory, spawnAnvilFork, jsonRpc } from '@test/chain/anvil.js';
import type { ChainTestHarness } from '@test/chain/interface.js';

it('uses the historical native factory only for Base snapshots before the marketplace upgrade', () => {
  expect(baseSnapshotMechFactory(58_973_591)).toBe('0x2E008211f34b25A7d7c102403c6C2C3B665a1abe');
  expect(baseSnapshotMechFactory(58_973_592n)).toBeUndefined();
});

// This test requires Foundry (anvil) on PATH and internet connectivity for the fork.
const RUN_ANVIL = process.env['JINN_TEST_SKIP_ANVIL'] !== '1';
const describeMaybe = RUN_ANVIL ? describe : describe.skip;

describeMaybe('spawnAnvilFork', () => {
  let harness: (ChainTestHarness & { port: number; pid: number }) | undefined;

  afterEach(async () => {
    if (harness) { await harness.teardown(); harness = undefined; }
  });

  it('spawns an anvil fork on a dynamically allocated port', async () => {
    harness = await spawnAnvilFork({ silent: true });
    expect(harness.port).toBeGreaterThan(1024);
    expect(harness.rpcUrl).toBe(`http://127.0.0.1:${harness.port}`);
    const block = await harness.now();
    expect(block).toBeGreaterThan(0);
  }, 30_000);

  it('can set balance and mine blocks', async () => {
    harness = await spawnAnvilFork({ silent: true });
    const addr = '0x000000000000000000000000000000000000dEaD' as const;
    await harness.setBalance(addr, 10n ** 18n);
    const before = await harness.now();
    await harness.mineBlocks(3);
    const after = await harness.now();
    expect(after).toBeGreaterThanOrEqual(before);
  }, 30_000);
});

const STUB_HEAD = 1_000_000;

/**
 * A fork source that reports `STUB_HEAD` but answers state reads above
 * `servedUpTo` with the error a lagging node behind mainnet.base.org gives.
 */
async function startLaggingRpc(servedUpTo: number): Promise<{ url: string; close: () => Promise<void> }> {
  const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const block = (n: number) => ({
    number: `0x${n.toString(16)}`,
    hash: hash(n),
    parentHash: hash(n - 1),
    sha3Uncles: hash(0),
    miner: `0x${'0'.repeat(40)}`,
    stateRoot: hash(0),
    transactionsRoot: hash(0),
    receiptsRoot: hash(0),
    logsBloom: `0x${'0'.repeat(512)}`,
    difficulty: '0x0',
    gasLimit: '0x1c9c380',
    gasUsed: '0x0',
    timestamp: `0x${(1_700_000_000 + n * 2).toString(16)}`,
    extraData: '0x',
    mixHash: hash(0),
    nonce: '0x0000000000000000',
    baseFeePerGas: '0x3b9aca00',
    size: '0x200',
    transactions: [],
    uncles: [],
  });
  const toNumber = (tag: unknown): number =>
    typeof tag === 'string' && tag.startsWith('0x') ? Number(tag) : STUB_HEAD;

  const answer = (method: string, params: unknown[]): { result: unknown } | { error: unknown } => {
    const stateAt = (tag: unknown, result: string) => {
      const n = toNumber(tag);
      return n > servedUpTo
        ? { error: { code: -32001, message: `block not found: 0x${n.toString(16)}` } }
        : { result };
    };
    switch (method) {
      case 'eth_chainId': return { result: '0x2105' };
      case 'net_version': return { result: '8453' };
      case 'eth_blockNumber': return { result: `0x${STUB_HEAD.toString(16)}` };
      case 'eth_gasPrice': return { result: '0x3b9aca00' };
      case 'eth_getBlockByNumber': {
        const n = toNumber(params[0]);
        return { result: n > STUB_HEAD ? null : block(n) };
      }
      case 'eth_getBalance': return stateAt(params[1], '0x0');
      case 'eth_getTransactionCount': return stateAt(params[1], '0x0');
      case 'eth_getCode': return stateAt(params[1], '0x');
      case 'eth_getStorageAt': return stateAt(params[2], hash(0));
      default: return { error: { code: -32601, message: `method not found: ${method}` } };
    }
  };

  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const reply = (call: { id: unknown; method: string; params?: unknown[] }) =>
        ({ jsonrpc: '2.0', id: call.id, ...answer(call.method, call.params ?? []) });
      const body = JSON.parse(raw);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

describeMaybe('spawnAnvilFork against a stub fork source', () => {
  let rpc: Awaited<ReturnType<typeof startLaggingRpc>> | undefined;
  let harness: Awaited<ReturnType<typeof spawnAnvilFork>> | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await harness?.teardown();
    harness = undefined;
    await rpc?.close();
    rpc = undefined;
  });

  it('forks when the nodes behind the RPC do not serve the reported head yet', async () => {
    rpc = await startLaggingRpc(STUB_HEAD - 2);
    harness = await spawnAnvilFork({ forkUrl: rpc.url });
    const forkedAt = Number(await jsonRpc(harness.rpcUrl, 'eth_blockNumber'));
    expect(forkedAt).toBeLessThanOrEqual(STUB_HEAD - 2);
    expect(forkedAt).toBeGreaterThan(STUB_HEAD - 20);
  });

  it('forks at exactly the pinned block', async () => {
    rpc = await startLaggingRpc(STUB_HEAD);
    harness = await spawnAnvilFork({ forkUrl: rpc.url, forkBlock: STUB_HEAD - 100 });
    expect(Number(await jsonRpc(harness.rpcUrl, 'eth_blockNumber'))).toBe(STUB_HEAD - 100);
  });

  it('still fails with the RPC reason when a pinned block is not served', async () => {
    rpc = await startLaggingRpc(STUB_HEAD - 2);
    await expect(spawnAnvilFork({ forkUrl: rpc.url, forkBlock: STUB_HEAD }))
      .rejects.toThrow(/anvil exited before becoming ready[^]*block not found/);
  });

  it('still fails with the real reason when a pinned block does not exist', async () => {
    rpc = await startLaggingRpc(STUB_HEAD);
    await expect(spawnAnvilFork({ forkUrl: rpc.url, forkBlock: STUB_HEAD + 1_000 }))
      .rejects.toThrow(/anvil exited before becoming ready[^]*1001000/);
  });

  it('still fails with the real reason when the fork URL is wrong', async () => {
    rpc = await startLaggingRpc(STUB_HEAD);
    const { url } = rpc;
    await rpc.close();
    rpc = undefined;
    await expect(spawnAnvilFork({ forkUrl: url }))
      .rejects.toThrow(/anvil exited before becoming ready[^]*127\.0\.0\.1/);
  });

  it('still fails with the real reason when the anvil binary is missing', async () => {
    vi.stubEnv('PATH', '');
    await expect(spawnAnvilFork({ forkUrl: 'http://127.0.0.1:1' }))
      .rejects.toThrow(/anvil failed to spawn: .*ENOENT/);
  });
});
