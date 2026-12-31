// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { numberToHex, padHex, toFunctionSelector } from 'viem';
import type { AnvilHarness } from './anvil.js';
import { checkLiveBaseStaking, prepareStakingOnFork } from './base-staking.js';

const master = '0x3ed557c36db80848a16ad848d6d1ea41b958882c';
const stake = 'stake(address,uint256,uint256,bytes32,address)';
const revert = { code: 3, message: 'execution reverted', data: '0x32b2baa3' + padHex(master).slice(2) };
const config = 55150084872351935955935139862331107854504524647834825878392743936n;
const word = (n: bigint) => numberToHex(n, { size: 32 });

afterEach(() => vi.unstubAllGlobals());

// Recorded answers from #5475, with the replacement native factory from #5497.
function stubBase(overrides: Record<string, object> = {}) {
  const calls: Record<string, object> = {
    [stake]: { error: revert },
    'mapStakingProxyConfigs(address)': { result: word(config) },
    'balanceOf(address)': { result: word(0n) },
    'safeMultisig()': { result: padHex('0x22bE6fDcd3e29851B29b512F714C328A00A96B83') },
    'mapMultisigs(address)': { result: word(0n) },
    'availableRewards()': { result: word(0n) },
    'mapMechFactories(address)': { result: word(1n) },
    ...overrides,
  };
  const seen = new Set<string>();
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { method, params, id } = JSON.parse(String(init.body));
    if (method === 'eth_chainId') return Response.json({ id, result: '0x2105' });
    expect(method).toBe('eth_call');
    expect(params[1]).toBe('0x1234');
    const name = Object.keys(calls).find(key => toFunctionSelector(key) === params[0].data.slice(0, 10))!;
    if (name === stake) expect(params[0].from).toBe(master);
    seen.add(name);
    return Response.json({ id, ...calls[name] });
  });
  return seen;
}

describe('live Base staking comparison', () => {
  const probe = () => checkLiveBaseStaking('https://base.invalid', 0x1234n);
  it('self-test: checks the recorded refusal and all underlying conditions read-only at one block', async () => {
    const seen = stubBase();
    await probe();
    expect(seen.size).toBe(7);
  });

  it.each([
    [stake, { result: '0x' }],
    [stake, { error: { ...revert, data: '0xafb0be33' } }],
    [stake, { error: { ...revert, code: -32603 } }],
    [stake, { error: { ...revert, data: revert.data.slice(0, -1) + 'd' } }],
    ['mapStakingProxyConfigs(address)', { result: word(config | (1n << 216n)) }],
    ['mapStakingProxyConfigs(address)', { result: word(config ^ (1n << 56n)) }],
    ['balanceOf(address)', { result: word(1n) }],
    ['safeMultisig()', { result: word(1n) }],
    ['mapMultisigs(address)', { result: word(1n) }],
    ['availableRewards()', { result: word(1n) }],
    ['availableRewards()', { error: { code: -32001, message: 'block not found' } }],
    ['mapMechFactories(address)', { result: word(0n) }],
  ] as const)('rejects changed answers or RPC errors from %s (%j)', async (name, answer) => {
    stubBase({ [name]: answer });
    await expect(probe()).rejects.toThrow();
  });
});

describe('fork-only staking setup', () => {
  it('self-test: refuses a remote URL, a wrong chain or an unforked Anvil before setup', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const chain = { rpcUrl: 'https://base.invalid', port: 12345 } as AnvilHarness;
    await expect(prepareStakingOnFork(chain, master)).rejects.toThrow(/loopback/);
    expect(request).not.toHaveBeenCalled();
    chain.rpcUrl = 'http://127.0.0.1:' + chain.port;
    for (const [chainId, forkBlockNumber] of [[84532, 1], [8453, null]]) {
      request.mockResolvedValueOnce(Response.json({ result: { environment: { chainId }, forkConfig: { forkBlockNumber } } }));
      await expect(prepareStakingOnFork(chain, master)).rejects.toThrow(/Anvil/);
    }
    expect(request).toHaveBeenCalledTimes(2);
  });
});
