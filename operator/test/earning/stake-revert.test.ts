/**
 * A failing stOLAS `stake()` must say why (issue #5475).
 *
 * Runs the real bootstrap step and the real viem client against a stub JSON-RPC
 * server, so the revert travels the same path it does from a Base node.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { encodeErrorResult, parseAbi, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FleetBootstrapper } from '../../src/earning/bootstrap.js';
import { createDefaultFleetState, createDefaultServiceState, type FleetState } from '../../src/earning/types.js';
import { deriveAgentAddress, deriveMasterAddress, generateMnemonic } from '../../src/earning/wallet.js';

const ERRORS = parseAbi([
  'error UnauthorizedAccount(address account)',
  'error Overflow(uint256 provided, uint256 max)',
  'error UnauthorizedMultisig(address multisig)',
  'error NoRewardsAvailable()',
  'error SomethingElse(uint256 value)',
]);
const MULTISIG = '0x22bE6fDcd3e29851B29b512F714C328A00A96B83';
const MINED_BLOCK = '0x64';
const HASH = `0x${'ab'.repeat(32)}`;

type Reply = { result: unknown } | { error: { code: number; message: string; data?: Hex } };
const revert = (data: Hex): Reply => ({ error: { code: 3, message: 'execution reverted', data } });

describe('stOLAS stake() revert reporting', () => {
  let server: Server;
  let bootstrapper: FleetBootstrapper;
  let earningDir: string;
  let state: FleetState;
  let onCall: (block: string) => Reply;
  let sent: number;
  const mnemonic = generateMnemonic();
  const master = deriveMasterAddress(mnemonic);

  function reply(method: string, params: any[]): Reply {
    switch (method) {
      case 'eth_call': return onCall(params[1] ?? 'latest');
      case 'eth_chainId': return { result: '0x2105' };
      case 'eth_blockNumber': return { result: MINED_BLOCK };
      case 'eth_getTransactionCount': return { result: '0x0' };
      case 'eth_gasPrice':
      case 'eth_maxPriorityFeePerGas': return { result: '0x1' };
      case 'eth_getBlockByNumber':
        return { result: { number: MINED_BLOCK, baseFeePerGas: '0x1', timestamp: '0x1', gasLimit: '0x1', gasUsed: '0x1', transactions: [] } };
      case 'eth_sendRawTransaction': sent += 1; return { result: HASH };
      case 'eth_getTransactionReceipt':
        return { result: { transactionHash: HASH, status: '0x0', blockNumber: MINED_BLOCK, gasUsed: '0x9cae', logs: [], type: '0x2' } };
      default: return { error: { code: -32601, message: `stub has no ${method}` } };
    }
  }

  beforeEach(async () => {
    sent = 0;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const { id, method, params } = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply(method, params ?? []) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    earningDir = await mkdtemp(path.join(os.tmpdir(), 'jinn-stake-revert-'));
    bootstrapper = new FleetBootstrapper({
      earningDir,
      chain: 'base',
      rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      stakingMode: 'standard',
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(bootstrapper as any, 'stolasPreflightCheck').mockResolvedValue(undefined);
    state = {
      ...createDefaultFleetState('base'),
      master_address: master,
      services: [{ ...createDefaultServiceState(1), agent_address: deriveAgentAddress(mnemonic, 1) }],
    };
    // The "agent already registered" read before stake() has its own tests.
    vi.spyOn((bootstrapper as any).publicClient, 'readContract')
      .mockResolvedValue('0x0000000000000000000000000000000000000000');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
    await rm(earningDir, { recursive: true, force: true });
  });

  const stake = (): Promise<unknown> => (bootstrapper as any).stepStolasStake(state, mnemonic, 1);

  it.each([
    ['access list', encodeErrorResult({ abi: ERRORS, errorName: 'UnauthorizedAccount', args: [master as Hex] }),
      [`UnauthorizedAccount(${master})`, 'does not allow master wallet']],
    ['empty distributor', encodeErrorResult({ abi: ERRORS, errorName: 'Overflow', args: [10_000n * 10n ** 18n, 0n] }),
      ['Overflow(10000000000000000000000, 0)', 'needs 10000 OLAS', 'holds 0']],
    ['de-listed Safe implementation', encodeErrorResult({ abi: ERRORS, errorName: 'UnauthorizedMultisig', args: [MULTISIG] }),
      [`UnauthorizedMultisig(${MULTISIG})`, 'service registry no longer allows']],
    ['no rewards', encodeErrorResult({ abi: ERRORS, errorName: 'NoRewardsAvailable' }),
      ['NoRewardsAvailable()', 'no rewards left']],
    ['an error it does not know', encodeErrorResult({ abi: ERRORS, errorName: 'SomethingElse', args: [7n] }),
      [encodeErrorResult({ abi: ERRORS, errorName: 'SomethingElse', args: [7n] }).slice(0, 10)]],
  ])('reports the reason before sending: %s', async (_name, data, expected) => {
    onCall = () => revert(data);
    const error = await stake().then(() => null, (err: Error) => err);
    expect(error?.message).toMatch(/^stOLAS stake\(\) would revert for service 1: /);
    for (const text of expected) expect(error?.message).toContain(text);
    expect(sent).toBe(0);
  });

  it('reports the reason when the transaction was mined and reverted', async () => {
    const data = encodeErrorResult({ abi: ERRORS, errorName: 'NoRewardsAvailable' });
    onCall = (block) => (block === MINED_BLOCK ? revert(data) : { result: '0x' });
    await expect(stake()).rejects.toThrow(
      new RegExp(`^stOLAS stake\\(\\) tx failed for service 1: ${HASH} \\(reason: NoRewardsAvailable\\(\\)`),
    );
    expect(sent).toBe(1);
  });

  it('says the reason is unavailable when the replay does not revert', async () => {
    onCall = () => ({ result: '0x' });
    await expect(stake()).rejects.toThrow('(reason: unavailable, used 40110 of 2500000 gas)');
  });

  it('still sends when the RPC cannot answer the check', async () => {
    onCall = () => ({ error: { code: -32601, message: 'method not available' } });
    await expect(stake()).rejects.toThrow('stOLAS stake() tx failed for service 1');
    expect(sent).toBe(1);
  });
});
