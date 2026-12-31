// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JinnConfig } from '../../src/config.js';
import { BalanceTopupLoop } from '../../src/daemon/balance-topup-loop.js';
import { CheckpointLoop } from '../../src/daemon/checkpoint-loop.js';
import { startDegradedRecoveryLoops } from '../../src/daemon/degraded-recovery.js';
import { EvictionLoop } from '../../src/daemon/eviction-loop.js';
import { RewardClaimLoop } from '../../src/daemon/reward-claim-loop.js';
import { isEconomicBootstrapHalt } from '../../src/earning/bootstrap-halt-classification.js';
import { runFleetBootstrap } from '../../src/earning/bootstrap-run.js';
import { FleetBootstrapper } from '../../src/earning/bootstrap.js';
import { getChainConfig } from '../../src/earning/contracts.js';
import { planFleetFunding } from '../../src/earning/funding-plan.js';
import { FleetStateStore } from '../../src/earning/store.js';
import { createDefaultFleetState, createDefaultServiceState } from '../../src/earning/types.js';
import * as clients from '../../src/earning/viem-clients.js';
import * as tx from '../../src/tx-retry.js';

const rpcUrl = 'http://127.0.0.1:1';
const agent = '0x1111111111111111111111111111111111111111';
const master = '0x2222222222222222222222222222222222222222';
const safe = '0x3333333333333333333333333333333333333333';
const activeSafe = '0x4444444444444444444444444444444444444444';
const activeProxy = '0x5555555555555555555555555555555555555555';
const activeAgent = '0x6666666666666666666666666666666666666666';
const chainConfig = getChainConfig('base');

function chainReads(status: number | 'unknown', masterEth = 0n) {
  return {
    getCode: vi.fn(async () => '0x01'),
    getBalance: vi.fn(async ({ address }) => address === master ? masterEth : 0n),
    readContract: vi.fn(async ({ functionName, args }) => {
      if (functionName === 'getService') return { state: 4, multisig: args[0] === 8n ? activeSafe : safe };
      if (functionName === 'calculateStakingReward') return 0n;
      if (functionName !== 'getStakingState') throw new Error('unexpected read');
      if (args[0] === 8n) return 1;
      if (status === 'unknown') throw new Error('RPC timeout');
      return status;
    }),
  };
}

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

  it.each([
    { stakingMode: 'self-bond', step: 'complete' },
    { stakingMode: 'standard', step: 'staked' },
    { stakingMode: 'standard', step: 'complete' },
  ] as const)('checks a saved $stakingMode $step before bootstrap or a zero-balance quote', async ({ stakingMode, step }) => {
    const store = new FleetStateStore(earningDir);
    const service = { ...createDefaultServiceState(1, agent), step, service_id: 7, safe_address: safe };
    await store.save({
      ...createDefaultFleetState('base'), master_address: master, fleet_stage: 'stage1',
      staking_mode: stakingMode, services: [service],
    });
    const options = { chain: 'base' as const, earningDir, rpcUrl, stakingMode };
    for (const status of [0, 'unknown', 1] as const) {
      const client = chainReads(status);
      vi.spyOn(clients, 'createJinnPublicClient').mockReturnValue(client as any);
      const bootstrapper = new FleetBootstrapper(options);
      vi.spyOn(bootstrapper as any, 'loadExistingMnemonic').mockResolvedValue('unused');
      const result = await bootstrapper.ensureStage1And2('unused');
      const plan = planFleetFunding(options);
      if (status !== 1) {
        const expected = status === 0 ? /Base mainnet.*closed/ : /RPC.*retry/;
        await expect.soft(plan).rejects.toThrow(expected);
        expect.soft(result).toMatchObject({ ok: false, message: expect.stringMatching(expected) });
        expect.soft(result.funding).toBeUndefined();
        expect(client.getBalance).not.toHaveBeenCalled();
      } else if (stakingMode === 'standard' && step === 'complete') {
        expect(result.ok).toBe(true);
        expect((await plan).safes).toHaveLength(1);
      } else {
        expect(result.funding?.master_address).toBe(master);
        expect((await plan).master).toEqual(result.funding);
      }
    }
  });

  it.each([
    { stakingMode: 'standard', step: 'complete', status: 0 },
    { stakingMode: 'standard', step: 'safe_binding_pending', status: 'unknown' },
    { stakingMode: 'self-bond', step: 'safe_binding_pending', status: 0 },
  ] as const)('recovers only the active sibling after a $stakingMode halt at $step', async ({ stakingMode, step, status }) => {
    vi.stubEnv('JINN_NO_UI', '0');
    vi.stubEnv('JINN_NO_DAEMON', '0');
    const store = new FleetStateStore(earningDir);
    const services = [
      { ...createDefaultServiceState(1, agent), step, service_id: 7, safe_address: safe, staking_address: chainConfig.stakingContract },
      { ...createDefaultServiceState(2, activeAgent), step: 'complete' as const, service_id: 8, safe_address: activeSafe, staking_address: activeProxy },
    ];
    await store.save({
      ...createDefaultFleetState('base'), master_address: master, fleet_stage: 'stage1_and_2',
      staking_mode: stakingMode, services,
    });
    const client = chainReads(status, 10n ** 18n);
    vi.spyOn(clients, 'createJinnPublicClient').mockReturnValue(client as any);
    vi.spyOn(FleetBootstrapper.prototype as any, 'loadExistingMnemonic').mockResolvedValue('unused');
    const halted = await runFleetBootstrap({
      config: { earningDir, rpcUrl, stakingMode, targetServices: 2 } as JinnConfig,
      network: 'base', password: 'unused', emitProgress: vi.fn(),
    }).catch(err => err);
    const expected = status === 0 ? /Base mainnet.*closed/ : /RPC.*retry/;
    expect(halted.envelope).toMatchObject({ code: 'fatal', message: expect.stringMatching(expected) });
    expect(isEconomicBootstrapHalt(halted.envelope)).toBe(true);

    // Drive exactly one real tick per loop, with no background timers or signer.
    vi.spyOn(BalanceTopupLoop.prototype, 'run').mockImplementation(BalanceTopupLoop.prototype.runOnce);
    vi.spyOn(CheckpointLoop.prototype, 'run').mockImplementation(CheckpointLoop.prototype.runOnce);
    vi.spyOn(EvictionLoop.prototype, 'run').mockImplementation(EvictionLoop.prototype.runOnce);
    vi.spyOn(RewardClaimLoop.prototype, 'run').mockImplementation(RewardClaimLoop.prototype.runOnce);
    const send = vi.spyOn(tx, 'viemSendTransactionWithRetry').mockResolvedValue('0x01');
    vi.spyOn(tx, 'waitForTransactionReceiptWithRetry').mockResolvedValue({} as any);
    const checkpoint = vi.fn(async (_request: { address: string }) => '0x02');
    const recovery = startDegradedRecoveryLoops({
      network: 'base', earningDir, rpcUrl, stakingMode, chainConfig, mnemonic: 'unused',
      publicClient: client as any, masterWallet: { account: { address: master }, writeContract: checkpoint } as any,
      intervals: {
        balanceTopupIntervalMs: 1000, checkpointIntervalMs: 1000,
        evictionCheckIntervalMs: 1000, rewardClaimIntervalMs: 1000,
      },
    });
    await recovery.stop();
    expect.soft(send.mock.calls.map(([, , request]) => request.to)).toEqual([activeAgent, activeSafe]);
    const proxies = stakingMode === 'standard' ? [activeProxy] : [];
    expect(checkpoint.mock.calls.map(([request]) => request.address)).toEqual(proxies);
    const claimReads = client.readContract.mock.calls.filter(([read]) => read.functionName === 'calculateStakingReward');
    expect(claimReads.map(([read]) => read.address)).toEqual(proxies);
    expect((await store.load()).services).toEqual(services);
  });

  it.each(['missing Safe', 'registry rewind', 'eviction'])('refuses self-bond funding on %s', async reason => {
    const store = new FleetStateStore(earningDir);
    const service = { ...createDefaultServiceState(1, agent), step: 'complete' as const, service_id: 7, safe_address: safe };
    await store.save({
      ...createDefaultFleetState('base'), master_address: master, fleet_stage: 'stage1_and_2',
      staking_mode: 'self-bond', services: [service],
    });
    const client = chainReads(reason === 'eviction' ? 2 : 1);
    if (reason === 'missing Safe') client.getCode.mockResolvedValue('0x');
    if (reason === 'registry rewind') {
      client.readContract.mockResolvedValueOnce(1).mockResolvedValueOnce({ state: 3, multisig: safe });
    }
    vi.spyOn(clients, 'createJinnPublicClient').mockReturnValue(client as any);
    await expect(planFleetFunding({ chain: 'base', stakingMode: 'self-bond', earningDir, rpcUrl }))
      .rejects.toThrow(/Base mainnet.*closed/);
    expect(client.getBalance).not.toHaveBeenCalled();
  });

  it('reads the saved proxy and leaves standard eviction recovery available', async () => {
    const store = new FleetStateStore(earningDir);
    const service = {
      ...createDefaultServiceState(1, agent), step: 'complete' as const,
      service_id: 7, safe_address: safe, staking_address: activeProxy,
    };
    await store.save({
      ...createDefaultFleetState('base'), master_address: master, fleet_stage: 'stage1_and_2', services: [service],
    });
    const client = chainReads(2);
    vi.spyOn(clients, 'createJinnPublicClient').mockReturnValue(client as any);
    const plan = await planFleetFunding({ chain: 'base', earningDir, rpcUrl });
    expect(client.readContract).toHaveBeenCalledWith(expect.objectContaining({ address: activeProxy }));
    expect(plan.safes).toHaveLength(1);
    expect((await store.load()).services).toEqual([service]);
  });

  it('uses the verified proxy when resuming an existing self-bond stake', async () => {
    const store = new FleetStateStore(earningDir);
    const service = {
      ...createDefaultServiceState(1, agent), step: 'service_staked' as const,
      service_id: 7, safe_address: safe, staking_address: activeProxy,
    };
    await store.save({
      ...createDefaultFleetState('base'), master_address: master, fleet_stage: 'stage1',
      staking_mode: 'self-bond', services: [service],
    });
    const client = chainReads(1, 10n ** 18n);
    vi.spyOn(clients, 'createJinnPublicClient').mockReturnValue(client as any);
    const bootstrapper = new FleetBootstrapper({ chain: 'base', stakingMode: 'self-bond', earningDir, rpcUrl });
    vi.spyOn(bootstrapper as any, 'loadExistingMnemonic').mockResolvedValue('unused');
    vi.spyOn(bootstrapper as any, 'stepDeployMech').mockImplementation(() => store.updateService(1, { step: 'complete' }));

    const result = await bootstrapper.ensureStage1And2('unused');

    expect(result.ok).toBe(true);
    const reads = client.readContract.mock.calls.filter(([read]) => read.functionName === 'getStakingState');
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every(([read]) => read.address === activeProxy)).toBe(true);
  });

  it('keeps the existing Safe and service ID if reconciliation would force a fresh stake', async () => {
    const store = new FleetStateStore(earningDir);
    const service = { ...createDefaultServiceState(1, agent), step: 'complete' as const, service_id: 7, safe_address: agent };
    await store.save({ ...createDefaultFleetState('base'), master_address: agent, services: [service] });
    const bootstrapper = new FleetBootstrapper({ chain: 'base', earningDir, rpcUrl });
    vi.spyOn((bootstrapper as any).publicClient, 'getBalance').mockResolvedValue(0n);
    vi.spyOn(bootstrapper as any, 'loadExistingMnemonic').mockResolvedValue('unused');
    // The stake can change between the preflight and reconciliation.
    vi.spyOn((bootstrapper as any).publicClient, 'readContract').mockResolvedValue(1);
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
    vi.spyOn(clients, 'createJinnPublicClient').mockReturnValue(chainReads(1) as any);
    const bootstrapper = new FleetBootstrapper({ chain: 'base', earningDir, rpcUrl, stakingMode });

    const result = await bootstrapper.ensureStage1And2('test-password');

    expect(result.funding?.master_address).toBe(agent);
  });
});
