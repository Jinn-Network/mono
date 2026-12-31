// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JinnConfig } from '../../src/config.js';
import { runFleetBootstrap } from '../../src/earning/bootstrap-run.js';
import { FleetBootstrapper } from '../../src/earning/bootstrap.js';
import { planFleetFunding } from '../../src/earning/funding-plan.js';
import { FleetStateStore } from '../../src/earning/store.js';
import { createDefaultFleetState, createDefaultServiceState } from '../../src/earning/types.js';

const rpcUrl = 'http://127.0.0.1:1';
const agent = '0x1111111111111111111111111111111111111111';

describe('Base mainnet operator onboarding (#2335)', () => {
  let earningDir: string;

  beforeEach(async () => {
    earningDir = await mkdtemp(join(tmpdir(), 'jinn-base-onboarding-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(earningDir, { recursive: true, force: true });
  });

  it.each(['standard', 'self-bond'] as const)('refuses fresh %s before creating a wallet or asking for ETH', async stakingMode => {
    const bootstrapper = new FleetBootstrapper({ chain: 'base', stakingMode, earningDir, rpcUrl });
    const balance = vi.spyOn((bootstrapper as any).publicClient, 'getBalance').mockResolvedValue(0n);

    const result = await bootstrapper.bootstrap('test-password');

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Base mainnet.*closed.*2026-12-31/);
    expect(result.message).toMatch(/rewards/);
    expect(result.funding).toBeUndefined();
    expect(balance).not.toHaveBeenCalled();
    expect(new FleetStateStore(earningDir).hasMnemonicKeystore()).toBe(false);
  });

  it('halts the daemon without polling for funds and clears any old funding prompt', async () => {
    vi.stubEnv('JINN_NO_UI', '0');
    vi.stubEnv('JINN_NO_DAEMON', '0');
    const gate = join(earningDir, 'bootstrap-funding.json');
    await writeFile(gate, '{}');
    const emitProgress = vi.fn();
    await expect(runFleetBootstrap({
      config: { earningDir, rpcUrl } as JinnConfig,
      network: 'base',
      password: 'unused',
      emitProgress,
    })).rejects.toMatchObject({
      envelope: { code: 'fatal', message: expect.stringMatching(/Base mainnet.*closed/) },
    });
    expect(emitProgress).not.toHaveBeenCalledWith(expect.objectContaining({ step: 'awaiting_funding' }));
    await expect(readFile(gate)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    { step: 'awaiting_stake', service_id: null, targetServices: 1, stakingMode: 'standard' },
    { step: 'awaiting_stake', service_id: 7, targetServices: 1, stakingMode: 'standard' },
    { step: 'service_deployed', service_id: 7, targetServices: 1, stakingMode: 'self-bond' },
    { step: 'service_staked', service_id: 7, targetServices: 1, stakingMode: 'self-bond' },
    { step: 'complete', service_id: 7, targetServices: 2, stakingMode: 'standard' },
  ] as const)('refuses a new stake at $step with target $targetServices before funding', async ({
    step, service_id, targetServices, stakingMode,
  }) => {
    const store = new FleetStateStore(earningDir);
    await store.save({
      ...createDefaultFleetState('base'),
      fleet_stage: 'stage1',
      master_address: agent,
      services: [{ ...createDefaultServiceState(1, agent), step, service_id }],
    });
    const bootstrapper = new FleetBootstrapper({ chain: 'base', earningDir, rpcUrl, targetServices, stakingMode });
    vi.spyOn((bootstrapper as any).publicClient, 'readContract').mockResolvedValue(0);
    const balance = vi.spyOn((bootstrapper as any).publicClient, 'getBalance').mockResolvedValue(0n);

    const result = await bootstrapper.ensureStage1And2('test-password');

    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/Base mainnet.*closed/) });
    expect(result.funding).toBeUndefined();
    expect(balance).not.toHaveBeenCalled();
  });

  it('does not recommend funding a self-bond service that has yet to stake', async () => {
    await new FleetStateStore(earningDir).save({
      ...createDefaultFleetState('base'),
      master_address: agent,
      fleet_stage: 'stage1',
      services: [{ ...createDefaultServiceState(1, agent), step: 'service_staked', service_id: 7 }],
    });
    const getBalance = vi.fn(async () => 0n);
    const plan = planFleetFunding({
      chain: 'base', stakingMode: 'self-bond', earningDir, rpcUrl,
      publicClientFactory: () => ({ getBalance, readContract: async () => 0 }) as any,
    });
    await expect(plan).rejects.toThrow(/Base mainnet.*closed/);
    expect(getBalance).not.toHaveBeenCalled();
  });

  it('keeps the Base requester funding path available', async () => {
    await new FleetStateStore(earningDir).save({ ...createDefaultFleetState('base'), master_address: agent });
    const plan = await planFleetFunding({
      chain: 'base', requester: true, earningDir, rpcUrl,
      publicClientFactory: () => ({ getBalance: async () => 0n }) as any,
    });
    expect(plan.persona).toBe('requester');
    expect(plan.master?.master_address).toBe(agent);
  });

  it('keeps the existing Safe and service ID if reconciliation would force a fresh stake', async () => {
    const store = new FleetStateStore(earningDir);
    const service = { ...createDefaultServiceState(1, agent), step: 'complete' as const, service_id: 7, safe_address: agent };
    await store.save({ ...createDefaultFleetState('base'), master_address: agent, services: [service] });
    const bootstrapper = new FleetBootstrapper({ chain: 'base', earningDir, rpcUrl });
    vi.spyOn((bootstrapper as any).publicClient, 'getBalance').mockResolvedValue(0n);
    vi.spyOn(bootstrapper as any, 'loadExistingMnemonic').mockResolvedValue('unused');
    vi.spyOn(bootstrapper as any, 'gatherChainSignals').mockResolvedValue({ stakingState: 0, registryState: 4 });
    const sweep = vi.spyOn(bootstrapper as any, 'sweepAbandonedSafeForService').mockResolvedValue(undefined);
    const stake = vi.spyOn(bootstrapper as any, 'stepStolasStake').mockRejectedValue(new Error('unexpected stake'));

    const result = await bootstrapper.bootstrap('test-password');

    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/Base mainnet.*closed/) });
    expect(sweep).not.toHaveBeenCalled();
    expect(stake).not.toHaveBeenCalled();
    expect((await store.load()).services).toEqual([service]);
  });

  it.each(['awaiting_stake', 'service_staked'] as const)('lets an already mined stake resume at %s', async step => {
    const store = new FleetStateStore(earningDir);
    await store.save({
      ...createDefaultFleetState('base'),
      fleet_stage: 'stage1',
      master_address: agent,
      services: [{ ...createDefaultServiceState(1, agent), step, service_id: 7 }],
    });
    const stakingMode = step === 'service_staked' ? 'self-bond' : 'standard';
    const bootstrapper = new FleetBootstrapper({ chain: 'base', earningDir, rpcUrl, stakingMode });
    vi.spyOn((bootstrapper as any).publicClient, 'readContract').mockResolvedValue(1);
    vi.spyOn((bootstrapper as any).publicClient, 'getBalance').mockResolvedValue(0n);

    const result = await bootstrapper.ensureStage1And2('test-password');

    expect(result.funding?.master_address).toBe(agent);
  });
});
