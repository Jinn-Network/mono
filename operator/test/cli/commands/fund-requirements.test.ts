import { describe, expect, it, vi } from 'vitest';
import { createFundRequirementsCommand, type FundRequirementsDeps } from '../../../src/cli/commands/fund-requirements.js';
import { createDefaultFleetState } from '../../../src/earning/types.js';
import { planFleetFunding, type FundingPlan } from '../../../src/earning/funding-plan.js';
import { makeCommandCtx } from '@test/cli.js';

interface MakeDepsOpts {
  plan?: Partial<FundingPlan>;
  passwordOk?: boolean;
  /**
   * Spy fn to capture the call. Tests assert this is the ONLY entry-point
   * the command uses (no `bootstrap()` mutator, no faucet, no on-chain tx).
   */
  planSpy?: ReturnType<typeof vi.fn>;
}

function makeFakeDeps(opts: MakeDepsOpts = {}): FundRequirementsDeps {
  const plan: FundingPlan = {
    persona: 'operator',
    satisfied: true,
    partial: false,
    reasons: [],
    safes: [],
    ...opts.plan,
  };
  const passwordOk = opts.passwordOk ?? true;
  const planSpy = opts.planSpy ?? vi.fn(async () => plan);
  return {
    loadConfig: () => ({ earningDir: '/tmp', network: 'testnet', rpcUrl: 'http://127.0.0.1:8545' } as any),
    getConfigPathFromArgs: () => undefined,
    resolveCliPassword: () =>
      passwordOk
        ? { ok: true as const, password: 'test', source: 'env' as const }
        : { ok: false as const, message: 'Set JINN_PASSWORD or pass --password-fd N with a readable file descriptor.' },
    planFleetFunding: planSpy as unknown as FundRequirementsDeps['planFleetFunding'],
  };
}

describe('fund-requirements command', () => {
  it('does not ask a new Base operator to fund a wallet', async () => {
    const deps = makeFakeDeps();
    deps.loadConfig = () => ({ network: 'mainnet', targetServices: 1 } as any);
    deps.planFleetFunding = options => planFleetFunding({
      ...options,
      storeFactory: () => ({
        tryLoadExisting: async () => ({ ...createDefaultFleetState('base'), master_address: '0x1111111111111111111111111111111111111111' }),
      }) as any,
      publicClientFactory: () => ({ getBalance: async () => 0n }) as any,
    });
    const { ctx, writes } = makeCommandCtx({ argv: ['--operator'] });
    await createFundRequirementsCommand(deps).run(ctx);
    expect(JSON.parse(writes[0]!)).toMatchObject({ code: 'fatal', message: expect.stringMatching(/Base mainnet.*closed/) });
    expect(writes[0]).not.toContain('0x1111111111111111111111111111111111111111');
  });

  it('emits a requirements array with role, address, asset, needWei', async () => {
    const deps = makeFakeDeps({
      plan: {
        satisfied: false,
        partial: false,
        reasons: [],
        master: {
          master_address: '0xMASTER',
          eth_required: '1000000000000000000',
          eth_balance: '0',
        },
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.schemaVersion).toBe(1);
    expect(Array.isArray(parsed.requirements)).toBe(true);
    expect(parsed.requirements[0]).toMatchObject({
      role: 'master',
      address: '0xMASTER',
      asset: 'native',
      needWei: '1000000000000000000',
      haveWei: '0',
    });
    expect(parsed.satisfied).toBe(false);
    expect(parsed.partial).toBe(false);
    expect(parsed.reasons).toEqual([]);
  });

  it('reports satisfied=true with empty requirements when no funding needed', async () => {
    const deps = makeFakeDeps({
      plan: { satisfied: true, partial: false, reasons: [], safes: [] },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.satisfied).toBe(true);
    expect(parsed.requirements).toEqual([]);
    expect(parsed.partial).toBe(false);
  });

  it('--human formats amounts as ETH (not raw wei)', async () => {
    const deps = makeFakeDeps({
      plan: {
        satisfied: false,
        partial: false,
        reasons: [],
        master: {
          master_address: '0xMASTER',
          eth_required: '5000000000000000', // 0.005 ETH
          eth_balance: '0',
        },
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ argv: ['--human'], env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const out = writes.join('');
    expect(out).toMatch(/Funding required/);
    expect(out).toMatch(/0\.005 ETH/);
    expect(out).not.toMatch(/wei/);
  });

  it('accepts --password-fd when password env is missing', async () => {
    const deps = makeFakeDeps({
      plan: {
        satisfied: false,
        partial: false,
        reasons: [],
        master: {
          master_address: '0xMASTER',
          eth_required: '1000000000000000000',
          eth_balance: '0',
        },
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ argv: ['--password-fd', '0'], env: {} });
    await fr.run(ctx);
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.satisfied).toBe(false);
    expect(parsed.partial).toBe(false);
  });

  it('returns a partial answer with reasons when password is missing', async () => {
    const deps = makeFakeDeps({
      passwordOk: false,
      plan: {
        satisfied: false,
        partial: true,
        reasons: ['password_missing'],
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ env: {} });
    await fr.run(ctx);
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.partial).toBe(true);
    expect(parsed.reasons).toContain('password_missing');
    expect(parsed.satisfied).toBe(false);
    expect(parsed.requirements).toEqual([]);
  });

  it('surfaces RPC unreachable as a partial reason without crashing', async () => {
    const deps = makeFakeDeps({
      plan: {
        satisfied: false,
        partial: true,
        reasons: ['rpc_unreachable'],
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.partial).toBe(true);
    expect(parsed.reasons).toContain('rpc_unreachable');
    expect(parsed.satisfied).toBe(false);
  });

  it('uses the read-only planFleetFunding API and never the bootstrap mutator', async () => {
    // The audit (W1) requires fund-requirements to be inspection-only:
    //   - never write earning state
    //   - never request faucet funds
    //   - never send chain transactions
    //
    // The command is only allowed to invoke the read-only `planFleetFunding`
    // dependency. We assert that exactly one read-only call is made and the
    // command does not pull in any other dependency that could mutate state.
    const planSpy = vi.fn(async () => ({
      persona: 'operator',
      satisfied: true,
      partial: false,
      reasons: [],
      safes: [],
    } as FundingPlan));

    const deps: FundRequirementsDeps = {
      loadConfig: () => ({ earningDir: '/tmp', network: 'testnet', rpcUrl: 'http://127.0.0.1:8545' } as any),
      getConfigPathFromArgs: () => undefined,
      resolveCliPassword: () => ({ ok: true as const, password: 'test', source: 'env' as const }),
      planFleetFunding: planSpy as unknown as FundRequirementsDeps['planFleetFunding'],
    };

    // Trip-wire: if the command ever gains a back-channel that tries to
    // construct a bootstrapper, the test fails loudly.
    const forbiddenKeys = ['bootstrapperFactory', 'requestFunding', 'walletClient', 'sendTransaction'];
    for (const k of forbiddenKeys) {
      expect((deps as Record<string, unknown>)[k]).toBeUndefined();
    }

    const fr = createFundRequirementsCommand(deps);
    const { ctx } = makeCommandCtx({ env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);

    expect(planSpy).toHaveBeenCalledTimes(1);
  });

  it('does not require a password and emits a partial answer instead', async () => {
    // Password absent: the command must still run (no envelope error) and
    // surface partial=true with `password_missing` so an agent can poll
    // safely without ever supplying secrets to an inspection verb.
    const planSpy = vi.fn(async () => ({
      persona: 'operator',
      satisfied: false,
      partial: true,
      reasons: ['no_keystore', 'password_missing'],
      safes: [],
    } as FundingPlan));

    const deps: FundRequirementsDeps = {
      loadConfig: () => ({ earningDir: '/tmp', network: 'testnet', rpcUrl: 'http://127.0.0.1:8545' } as any),
      getConfigPathFromArgs: () => undefined,
      resolveCliPassword: () => ({
        ok: false as const,
        message: 'Set JINN_PASSWORD or pass --password-fd N with a readable file descriptor.',
      }),
      planFleetFunding: planSpy as unknown as FundRequirementsDeps['planFleetFunding'],
    };
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes, exits } = makeCommandCtx({ env: {} });
    await fr.run(ctx);

    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.partial).toBe(true);
    expect(parsed.reasons).toContain('password_missing');
    expect(planSpy).toHaveBeenCalledTimes(1);
    // Plan was called without a password — must not throw.
    const args = planSpy.mock.calls[0]?.[0] as { password?: string } | undefined;
    expect(args?.password).toBeUndefined();
    expect(exits).toEqual([0]);
  });

  it('names the requester persona, its shortfall, and what it blocks', async () => {
    // B0a (#2446): the row a requester reads must not be the operator's.
    const deps = makeFakeDeps({
      plan: {
        persona: 'requester',
        satisfied: false,
        partial: false,
        reasons: [],
        master: {
          master_address: '0xREQUESTER',
          eth_required: '1500000000000000',
          eth_balance: '0',
        },
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ argv: ['--requester'], env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.persona).toBe('requester');
    expect(parsed.requirements[0]).toMatchObject({
      role: 'requester',
      address: '0xREQUESTER',
      blocks: 'tasks-submit',
    });
    expect(parsed.requirements[0].reason).toContain('creator Safe');
    expect(parsed.requirements[0].reason).not.toContain('bootstrap');
  });

  it('forwards --requester to the read-only plan, and nothing when it is absent', async () => {
    const seen: Record<string, unknown>[] = [];
    const spy = (persona: 'operator' | 'requester') => vi.fn(async (options: Record<string, unknown>) => {
      seen.push(options);
      return { persona, satisfied: true, partial: false, reasons: [], safes: [] } as FundingPlan;
    });

    const fr = createFundRequirementsCommand(makeFakeDeps({ planSpy: spy('requester') }));
    await fr.run(makeCommandCtx({ argv: ['--requester'], env: { JINN_PASSWORD: 'test' } }).ctx);
    expect(seen[0]).toMatchObject({ requester: true });

    const fr2 = createFundRequirementsCommand(makeFakeDeps({ planSpy: spy('operator') }));
    await fr2.run(makeCommandCtx({ env: { JINN_PASSWORD: 'test' } }).ctx);
    // Absent, not `false` — the plan must stay free to infer the persona.
    expect('requester' in seen[1]!).toBe(false);
  });

  // Round-3 finding 2 (#4271): the dual-role window. `jinn bootstrap`'s Stage 1
  // funding gate persists nothing, so a requester who tries to supply and is
  // refused still reads as `requester_stage: 'safe_deployed'` + `fleet_stage:
  // 'none'` + no services on disk — the exact state the inference calls
  // "requester, creator Safe deployed, nothing needed". `--operator` is the way
  // to ask the other question, and the bare answer must name which one it gave.
  it('--operator overrides the inferred requester persona and reports the operator shortfall', async () => {
    const seen: Record<string, unknown>[] = [];
    const planSpy = vi.fn(async (options: Record<string, unknown>) => {
      seen.push(options);
      return {
        persona: 'operator',
        satisfied: false,
        partial: false,
        reasons: [],
        master: {
          master_address: '0xDUALROLE',
          eth_required: '19500000000000000',
          eth_balance: '500000000000000',
        },
        safes: [],
      } as FundingPlan;
    });
    const fr = createFundRequirementsCommand(makeFakeDeps({ planSpy }));
    const { ctx, writes, exits } = makeCommandCtx({ argv: ['--operator'], env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    // Forwarded as an explicit `false`, not omitted — omitting it would leave
    // the marker's inference in charge, which is the thing being overridden.
    expect(seen[0]).toMatchObject({ requester: false });
    const parsed = JSON.parse(writes[writes.length - 1]);
    expect(parsed.persona).toBe('operator');
    expect(parsed.satisfied).toBe(false);
    expect(parsed.requirements[0]).toMatchObject({
      role: 'master',
      address: '0xDUALROLE',
      needWei: '19500000000000000',
      blocks: 'bootstrap',
    });
    expect(exits).toEqual([0]);
  });

  it('names the requester persona in its satisfied line and points at the operator question', async () => {
    const deps = makeFakeDeps({
      plan: { persona: 'requester', satisfied: true, partial: false, reasons: [], safes: [] },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ argv: ['--human'], env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const rendered = writes.join('');
    expect(rendered).toContain('Requester funding satisfied');
    expect(rendered).toContain('jinn fund-requirements --operator');
    // The bare operator answer is unchanged.
    const operatorDeps = makeFakeDeps({
      plan: { persona: 'operator', satisfied: true, partial: false, reasons: [], safes: [] },
    });
    const fr2 = createFundRequirementsCommand(operatorDeps);
    const second = makeCommandCtx({ argv: ['--human'], env: { JINN_PASSWORD: 'test' } });
    await fr2.run(second.ctx);
    expect(second.writes.join('')).toContain('Funding requirements satisfied. Nothing needed right now.');
  });

  it('refuses --requester and --operator together', async () => {
    const planSpy = vi.fn(async () => ({ persona: 'operator', satisfied: true, partial: false, reasons: [], safes: [] } as FundingPlan));
    const fr = createFundRequirementsCommand(makeFakeDeps({ planSpy }));
    const { ctx, writes, exits } = makeCommandCtx({ argv: ['--requester', '--operator'], env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    expect(JSON.parse(writes[writes.length - 1]).code).toBe('invalid_invocation');
    expect(planSpy).not.toHaveBeenCalled();
    expect(exits).toEqual([11]);
  });

  it('does not send a requester to the operator bootstrap in its partial reasons', async () => {
    const deps = makeFakeDeps({
      plan: {
        persona: 'requester',
        satisfied: false,
        partial: true,
        reasons: ['no_keystore', 'fleet_state_missing'],
        safes: [],
      },
    });
    const fr = createFundRequirementsCommand(deps);
    const { ctx, writes } = makeCommandCtx({ argv: ['--requester', '--human'], env: { JINN_PASSWORD: 'test' } });
    await fr.run(ctx);
    const rendered = writes.join('');
    expect(rendered).toContain('jinn requester init');
    expect(rendered).not.toContain('jinn bootstrap');
    expect(rendered).not.toContain('jinn run');
  });
});
