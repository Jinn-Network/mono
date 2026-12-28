import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnvilDrillChain } from '../../src/native-drill/chain.js';

const SENDER = `0x${'1'.repeat(40)}`;
const SINK = `0x${'2'.repeat(40)}`;
const TX_HASH = `0x${'a'.repeat(64)}`;
const ZERO_HASH = `0x${'0'.repeat(64)}`;

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

/**
 * A node that behaves as Anvil's automine does: `eth_sendTransaction` answers as soon as the
 * transaction is in the pool, and the block that includes it lands `mineDelayMs` later.
 */
async function lateMiningNode({ baseFeePerGas, mineDelayMs }: {
  readonly baseFeePerGas: bigint;
  readonly mineDelayMs: number;
}): Promise<{ readonly rpcUrl: string; readonly sent: Array<Record<string, string>> }> {
  const sent: Array<Record<string, string>> = [];
  let mined: Record<string, string> | undefined;
  const height = (): string => (mined === undefined ? '0x0' : '0x1');
  const blockHash = (number: string): string => `0x${number.slice(2).padStart(64, 'b')}`;

  const respond = (method: string, params: readonly unknown[]): unknown => {
    switch (method) {
      case 'eth_chainId': return '0x14a34';
      case 'anvil_nodeInfo': return { forkConfig: {} };
      case 'eth_accounts': return [SENDER, SINK];
      case 'eth_blockNumber': return height();
      case 'eth_gasPrice': return `0x${(baseFeePerGas + 1_000_000_000n).toString(16)}`;
      case 'eth_maxPriorityFeePerGas': return '0x3b9aca00';
      case 'eth_sendTransaction': {
        const request = params[0] as Record<string, string>;
        sent.push(request);
        setTimeout(() => { mined = request; }, mineDelayMs);
        return TX_HASH;
      }
      case 'eth_getTransactionReceipt':
        return mined === undefined ? null : {
          transactionHash: TX_HASH, transactionIndex: '0x0', blockHash: blockHash('0x1'),
          blockNumber: '0x1', from: SENDER, to: SINK, status: '0x1', type: '0x2', logs: [],
          logsBloom: '0x', cumulativeGasUsed: '0x5208', gasUsed: '0x5208',
          effectiveGasPrice: '0x3b9aca00', contractAddress: null,
        };
      case 'eth_getTransactionByHash': return null;
      case 'eth_getBlockByNumber': {
        const number = params[0] === 'finalized' ? '0x0' : params[0] as string;
        const included = number === '0x1' && mined !== undefined;
        return {
          number, hash: blockHash(number), parentHash: ZERO_HASH, timestamp: '0x0',
          gasLimit: '0x1c9c380', gasUsed: '0x0', baseFeePerGas: `0x${baseFeePerGas.toString(16)}`,
          transactions: included
            ? [{
                hash: TX_HASH, from: SENDER, to: SINK, input: mined?.['data'], type: '0x2',
                blockHash: blockHash(number), blockNumber: number, transactionIndex: '0x0',
                nonce: '0x0', value: '0x0', gas: '0x5208', chainId: '0x14a34',
              }]
            : [],
        };
      }
      default: throw new Error(`stub node received unexpected ${method}`);
    }
  };

  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const { id, method, params } = JSON.parse(body) as {
        id: number; method: string; params?: readonly unknown[];
      };
      response.setHeader('content-type', 'application/json');
      try {
        response.end(JSON.stringify({ jsonrpc: '2.0', id, result: respond(method, params ?? []) }));
      } catch (error) {
        response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: String(error) } }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return { rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent };
}

describe('createAnvilDrillChain().broadcast', () => {
  it('resolves only once the transaction is in canonical history', async () => {
    const node = await lateMiningNode({ baseFeePerGas: 1_000_000_000n, mineDelayMs: 150 });
    const chain = await createAnvilDrillChain(node.rpcUrl);

    const hash = await chain.broadcast('B811-claim:claim');

    expect((await chain.findByDigest('B811-claim:claim')).map((found) => found.hash)).toEqual([hash]);
  });

  it('sends the same transaction whatever the node currently charges', async () => {
    const requests = [];
    for (const baseFeePerGas of [1_000_000_000n, 767_581_036n]) {
      const node = await lateMiningNode({ baseFeePerGas, mineDelayMs: 0 });
      const chain = await createAnvilDrillChain(node.rpcUrl);
      await chain.broadcast('B815-verdict-settlement:verdict-settlement');
      requests.push(node.sent[0]);
    }

    expect(requests[0]).toMatchObject({
      maxFeePerGas: expect.stringMatching(/^0x/u),
      maxPriorityFeePerGas: expect.stringMatching(/^0x/u),
    });
    expect(requests[1]).toEqual(requests[0]);
  });
});
