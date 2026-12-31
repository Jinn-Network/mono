// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '@test/cli.js';
import { withTempStore } from '@test/store.js';
import { assembleFleetV1 } from '@/api/fleet-build.js';
import { gatherGatheredStatusRaw } from '@/api/gather-status.js';
import { assembleStatusV1 } from '@/api/status-build.js';
import { assembleStatusRollupV1 } from '@/api/status-rollup-build.js';
import fleetCommand from '@/cli/commands/fleet.js';
import { BASE_ONBOARDING_CLOSED } from '@/earning/base-onboarding.js';
import { getChainConfig } from '@/earning/contracts.js';
import { FleetStateStore } from '@/earning/store.js';
import { createDefaultFleetState, createDefaultServiceState, type FleetState } from '@/earning/types.js';

const rpc = vi.hoisted(() => ({
  balance: 0n,
  chainId: undefined as number | undefined,
  stake: vi.fn<(id: bigint) => number>(),
}));
vi.mock('viem', async (importOriginal) => ({
  ...await importOriginal<typeof import('viem')>(),
  createPublicClient: ({ chain }: { chain: { id: number } }) => ({
    getBlockNumber: async () => 1n,
    getChainId: async () => rpc.chainId ?? chain.id,
    getBalance: async () => rpc.balance,
    readContract: async ({ functionName, args }: { functionName: string; args: [bigint] }) =>
      functionName === 'getStakingState' ? rpc.stake(args[0]) : functionName === 'getService' ? { state: 4 } : 0n,
    getCode: async () => '0x',
  }),
}));

const master = '0x1111111111111111111111111111111111111111';
const saved = (index: number) => ({
  ...createDefaultServiceState(index, master),
  step: 'complete' as const,
  service_id: index + 10,
});
const noFunding = /fund master|top (it )?up|run jinn bootstrap|re-run jinn run/i;

describe('Base onboarding guidance (#5527)', () => {
  let earningDir: string;
  beforeEach(() => {
    earningDir = mkdtempSync(join(tmpdir(), 'jinn-status-base-'));
    rpc.balance = 0n;
    rpc.chainId = undefined;
    rpc.stake.mockReset().mockReturnValue(0);
    vi.stubEnv('JINN_NETWORK', 'mainnet');
    vi.stubEnv('JINN_DB_PATH', ':memory:');
    vi.stubEnv('JINN_EARNING_DIR', earningDir);
    vi.stubEnv('JINN_STAKING_MODE', 'standard');
    vi.stubEnv('JINN_TARGET_SERVICES', '1');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(earningDir, { recursive: true, force: true });
  });

  async function gather(
    overrides: Partial<FleetState> | null = {},
    network: 'testnet' | 'mainnet' = 'mainnet',
  ) {
    vi.stubEnv('JINN_NETWORK', network);
    if (overrides) {
      await new FleetStateStore(earningDir).save({
        ...createDefaultFleetState(), master_address: master, ...overrides,
      });
    }
    const raw = await withTempStore(store => gatherGatheredStatusRaw(store, {
      earningDir, network, rpcUrl: 'http://127.0.0.1:0', pollIntervalMs: 5000, rewardClaimIntervalMs: 0,
    }));
    return {
      status: assembleStatusV1(raw),
      rollup: assembleStatusRollupV1(raw, { includeDetail: true }),
      fleet: assembleFleetV1(raw),
    };
  }

  async function fleet(human = false) {
    const path = join(earningDir, 'config.json');
    writeFileSync(path, JSON.stringify({
      network: 'mainnet', earningDir, dbPath: ':memory:', rpcUrl: 'http://127.0.0.1:0',
    }));
    return runCommand(fleetCommand, { argv: ['--config', path, human ? '--human' : '--json'] });
  }

  it.each([null, {}, { services: [createDefaultServiceState(1, master)] }])(
    'reports closure instead of quoting bootstrap gas before staking (%j)', async state => {
      const { status, rollup, fleet } = await gather(state);
      expect(rollup.daemon.network).toBe('mainnet');
      expect(rollup.exit.hint).toBe(BASE_ONBOARDING_CLOSED);
      expect(rollup.detail?.nextActions).toEqual([BASE_ONBOARDING_CLOSED]);
      expect(status.nextActions).toEqual([BASE_ONBOARDING_CLOSED]);
      expect(status.masterGas.minEthWei).toBeUndefined();
      expect(status.masterGas.runwayDaysExcess).toBeUndefined();
      if (state) expect(status.masterGas.balanceWei).toBe('0');
      if (state?.services) expect(fleet.services[0]?.attention).toMatchObject({
        kind: 'reconcile_needed', category: 'base_staking', hint: BASE_ONBOARDING_CLOSED,
      });
      expect(rpc.stake).not.toHaveBeenCalled();
    },
  );

  it.each([
    { chain: 'base', network: 'testnet', rpcChain: 84532, savedName: 'Base mainnet', selected: 'Base Sepolia' },
    { chain: 'base-sepolia', network: 'mainnet', rpcChain: 8453, savedName: 'Base Sepolia', selected: 'Base mainnet' },
  ] as const)('rejects saved $chain under $network even when RPC matches config', async ({
    chain, network, rpcChain, savedName, selected,
  }) => {
    rpc.chainId = rpcChain;
    for (const services of [[], [createDefaultServiceState(1, master), saved(2)]]) {
      const { status, rollup } = await gather({ chain, services }, network);
      const cli = await fleet();
      expect(status.rpc.chainId).toBe(rpcChain);
      expect(JSON.stringify({ status, rollup, cli })).not.toMatch(noFunding);
      expect(rollup.daemon.network).toBe(network);
      expect(rollup.exit.blocking).toBe(true);
      const hint = rollup.exit.hint;
      expect(hint).toContain(savedName);
      expect(hint).toContain(selected);
      expect(hint).toMatch(/earning directory/i);
      expect(status.nextActions).toEqual([hint]);
      expect(rollup.detail?.nextActions).toEqual([hint]);
      expect(status.masterGas.minEthWei).toBeUndefined();
      expect(status.masterGas.balanceWei).toBeUndefined();
      expect(status.l1MasterGas).toBeUndefined();
      expect(cli.raw.join('')).toContain(hint);
      expect((await fleet(true)).raw.join('')).toContain(hint);
      if (services.length) {
        expect(cli.envelopes[0]).toMatchObject({
          services: services.map(() => ({ attention: { kind: 'reconcile_needed', hint } })),
        });
      }
      const unchanged = await new FleetStateStore(earningDir).tryLoadExisting();
      expect(unchanged?.chain).toBe(chain);
      expect(unchanged?.services).toHaveLength(services.length);
      expect(rpc.stake).not.toHaveBeenCalled();
    }
  });

  it('does not suggest Sepolia funding when the RPC answers on Base mainnet', async () => {
    rpc.chainId = 8453;
    const { status, rollup } = await gather({ chain: 'base-sepolia', services: [saved(1)] }, 'testnet');
    expect(status.nextActions.join(' ')).toMatch(/RPC/);
    expect(rollup.exit.hint).toMatch(/RPC/);
    expect((await fleet()).raw.join('')).not.toMatch(noFunding);
    expect(rpc.stake).not.toHaveBeenCalled();
  });

  it('preserves the matched Sepolia low-gas hint', async () => {
    rpc.chainId = 84532;
    await gather({ chain: 'base-sepolia', services: [saved(1)] }, 'testnet');
    expect((await fleet()).envelopes[0]).toMatchObject({
      network: 'testnet', services: [{ attention: { kind: 'low_gas' } }],
    });
    expect(rpc.stake).not.toHaveBeenCalled();
  });

  it('reports a partial service without a saved stake as needing reconciliation', async () => {
    await gather({ services: [createDefaultServiceState(1, master)] });
    expect((await fleet()).envelopes[0]).toMatchObject({
      services: [{ attention: { kind: 'reconcile_needed', category: 'base_staking', hint: BASE_ONBOARDING_CLOSED } }],
    });
    expect(rpc.stake).not.toHaveBeenCalled();
  });

  it('distinguishes a pending self-bond stake from a lost stake', async () => {
    vi.stubEnv('JINN_STAKING_MODE', 'self-bond');
    await gather({ staking_mode: 'self-bond', services: [{ ...saved(1), step: 'service_staked' }] });
    expect((await fleet()).envelopes[0]).toMatchObject({
      services: [{ staking: { staked: false }, attention: { kind: 'reconcile_needed', hint: BASE_ONBOARDING_CLOSED } }],
    });
    expect(rpc.stake).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed self-bond stake visible when the Safe is missing', async () => {
    vi.stubEnv('JINN_STAKING_MODE', 'self-bond');
    rpc.stake.mockReturnValue(1);
    await gather({ staking_mode: 'self-bond', services: [{ ...saved(1), safe_address: master }] });
    expect((await fleet()).envelopes[0]).toMatchObject({
      services: [{ staking: { staked: true }, attention: { kind: 'reconcile_needed', hint: BASE_ONBOARDING_CLOSED } }],
    });
    expect(rpc.stake).toHaveBeenCalledTimes(1);
  });

  it('checks stale completed services only on explicit fleet inspection and keeps the active gas warning', async () => {
    rpc.stake.mockImplementation(id => id === 12n ? 1 : 0);
    const { status, rollup } = await gather({ fleet_stage: 'stage1_and_2', services: [saved(1), saved(2)] });
    expect(rpc.stake).not.toHaveBeenCalled();
    expect(status.nextActions.join(' ')).toMatch(/low/i);
    expect(JSON.stringify({ rollup, status })).not.toMatch(noFunding);
    const result = await fleet();
    expect(result.envelopes[0]).toMatchObject({
      services: [
        { attention: { kind: 'stake_missing', hint: BASE_ONBOARDING_CLOSED }, staking: { staked: false } },
        { attention: { kind: 'low_gas' }, staking: { staked: true } },
      ],
    });
    expect((await fleet(true)).raw.join('')).toContain(BASE_ONBOARDING_CLOSED);
  });

  it('keeps the active gas floor when a second target cannot stake', async () => {
    vi.stubEnv('JINN_TARGET_SERVICES', '2');
    rpc.stake.mockImplementation(id => id === 11n ? 1 : 0);
    rpc.balance = getChainConfig('base').minEoaGasEth;
    const { status } = await gather({
      services: [saved(1), createDefaultServiceState(2, master)],
    });
    expect(status.nextActions).toContain(BASE_ONBOARDING_CLOSED);
    expect((await fleet()).envelopes[0]).toMatchObject({
      services: [{ attention: null }, { attention: { hint: BASE_ONBOARDING_CLOSED } }],
    });
  });

  it('gives retry guidance instead of a funding instruction when the stake read fails', async () => {
    rpc.stake.mockImplementation(() => { throw new Error('RPC failed'); });
    await gather({ services: [saved(1)] });
    const output = (await fleet()).raw.join('');
    expect(output).toMatch(/check the RPC and retry/i);
    expect(output).not.toMatch(noFunding);
    expect(output).not.toContain(BASE_ONBOARDING_CLOSED);
  });

  it('does not trust an apparent active stake from the wrong network', async () => {
    rpc.chainId = 1;
    rpc.stake.mockReturnValue(1);
    await gather({ services: [saved(1)] });
    const output = (await fleet()).raw.join('');
    expect(output).toMatch(/RPC/);
    expect(output).not.toContain('low_gas');
    expect(rpc.stake).not.toHaveBeenCalled();
  });

  it('keeps gas warnings when a stake mined before its local marker was saved', async () => {
    rpc.stake.mockReturnValue(1);
    await gather({ services: [{ ...saved(1), step: 'awaiting_stake' }] });
    expect((await fleet()).envelopes[0]).toMatchObject({
      services: [{ attention: { kind: 'low_gas' }, staking: { staked: true } }],
    });
  });

  it('warns below the existing gas floor, including at the one wei boundary', async () => {
    const floor = getChainConfig('base').minEoaGasEth;
    rpc.stake.mockReturnValue(1);
    await gather({ services: [saved(1)] });
    rpc.balance = floor - 1n;
    expect((await fleet()).raw.join('')).toContain('low_gas');
    rpc.balance = floor;
    expect((await fleet()).raw.join('')).not.toContain('low_gas');
  });

  it.each([
    { requester_stage: 'safe_deployed' as const },
    { fleet_stage: 'stage1' as const },
    { chain: 'base-sepolia' as const },
  ])('preserves gas advice outside new Base staking (%j)', async state => {
    const { status, rollup } = await gather(state, state.chain === 'base-sepolia' ? 'testnet' : 'mainnet');
    expect(status.nextActions.join(' ')).toMatch(/Fund master/);
    expect(rollup.detail?.nextActions.join(' ')).toMatch(/Fund master/);
    expect(rpc.stake).not.toHaveBeenCalled();
  });
});
