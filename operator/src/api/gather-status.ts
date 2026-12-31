/**
 * Best-effort status collection for GET /v1/status (RPC + earning store + SQLite).
 */

import { createPublicClient, http, type PublicClient } from 'viem';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Narrow RPC surface for balance fan-out (avoids PublicClient / chain-specific getBlock incompatibilities). */
type StatusBalanceRpc = Pick<PublicClient, 'getBalance' | 'readContract'>;
import { base, baseSepolia, sepolia } from 'viem/chains';
import type { Store } from '../store/store.js';
import type { JinnConfig } from '../config.js';
import { getLastConfigMigrationReport } from '../config.js';
import type { CredentialId } from '../spend/credential.js';
import { isOverSpendCap } from '../spend/spend-cap.js';
import type { AiUnitsDaemonConfig } from '../spend/ai-units-config.js';
import {
  blockResetsAtUtc,
  classifyAiUnitsSpend,
  weekResetsAtUtc,
  GPT_5_4_MINI_USD_PER_BLOCK,
} from '../spend/ai-units.js';
import { FleetStateStore } from '../earning/store.js';
import {
  getChainConfig,
} from '../earning/contracts.js';
import { stage1MinMasterEth } from '../earning/bootstrap.js';
import { JINN_STAKING_ABI } from '../earning/stolas-staking.js';
import { isRequesterPersona, type FleetState } from '../earning/types.js';
import { BASE_ONBOARDING_CLOSED, hasSavedBaseStake } from '../earning/base-onboarding-guidance.js';
import { displayFleetServiceIndex } from '../earning/fleet-display-index.js';
import {
  assembleStatusV1,
  type AiUnitsPausedWindow,
  type GatheredStatusRaw,
  type ServiceBalanceErrorEntry,
  type StatusV1Response,
  resolveMasterDailyEstimateWei,
} from './status-build.js';
import { listStolasClaimTargets } from '../earning/stolas-claim.js';
import type { OperatorVerticalMode } from '../types/operator-vertical-mode.js';
import {
  gatherPortfolioV0Status,
  DEFAULT_ENGINE_WORKING_DIR_ROOT,
} from './portfolio-v0-build.js';
import {
  gatherPredictionV1Status,
  type PredictionOperatorStatusForApi,
  type PredictionV1Status,
} from './prediction-v1-build.js';
import { gatherTaskRunsStatus, applyOutcomes } from './task-runs-build.js';
import type { VerdictTally } from '../types/verdict-tally-read-model.js';
import { gatherLoopCompletion, gatherImplStateCadence } from './loop-completion-build.js';
import type { EvidenceIndexingSource } from '../types/evidence-indexing.js';
import { buildInfo } from '../build-info.js';
import type { BalanceCacheEntry } from '../store/store.js';
import {
  buildPredictionOperatorStatus,
  type PredictionOperatorStatus,
} from '../solver-nets/prediction-operator-ux.js';
import { findWiringByName } from '../config/participation.js';
import { buildHarnessRollup } from './status-harness-rollup.js';
import type {
  HarnessReadinessSnapshot,
  JoinedHarnessSpec,
} from '../harnesses/readiness-registry.js';
import { phaseDTransitionUsageDiagnostics } from '../compatibility/phase-d-transition-usage.js';
import { sanitizeErrorText } from '../rpc/transport.js';

const ERC20_BALANCE_OF_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

// The tokenless-OLAS configuration no longer carries an Ethereum-L1 RPC
// surface. The operator dashboard still needs the Sepolia master-gas runway on
// testnet, so this read uses the public endpoint directly; failures remain
// status-only and suppress runway severity rather than blocking the daemon.
const TESTNET_ETHEREUM_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';

function readDaemonRuntime(earningDir: string | undefined): GatheredStatusRaw['daemonRuntime'] | undefined {
  if (!earningDir) return undefined;
  const pidPath = join(earningDir, 'daemon.pid');
  if (!existsSync(pidPath)) {
    return { pidPath, pid: null, alive: false, stale: true };
  }
  const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
  if (!Number.isFinite(pid)) {
    return { pidPath, pid: null, alive: false, stale: true };
  }
  try {
    process.kill(pid, 0);
    return { pidPath, pid, alive: true, stale: false };
  } catch {
    return { pidPath, pid, alive: false, stale: true };
  }
}

/**
 * Resolve `security.lastPasswordRotationAt` from the password provenance
 * descriptor. File mtime is read at request time. Never throws: a missing,
 * unreadable, or env-sourced password yields `null` (issue #441).
 */
function resolvePasswordRotationAt(
  cfg: PasswordRotationConfig | undefined,
): string | null {
  if (!cfg || cfg.source === 'env' || !cfg.filePath) return null;
  try {
    return statSync(cfg.filePath).mtime.toISOString();
  } catch {
    return null;
  }
}

const predictionOperatorStatusCache = new WeakMap<JinnConfig, Map<string, Promise<PredictionOperatorStatus>>>();

/**
 * Drop any cached prediction operator status for `config`.
 *
 * The cache key is the live `JinnConfig` object reference. When the SPA
 * mutates `config.solverNets` in place via `onSolverNetsUpdated`
 * (see `main.ts`), the WeakMap still resolves to the previously-built
 * status — leaving Overview reading stale operator metadata
 * even though the operator just toggled it on. Invalidating here keeps
 * the Overview gating in sync with the latest config without a daemon
 * restart. (jinn-mono-l2zl.15.4.12)
 */
export function invalidatePredictionOperatorStatusCache(config: JinnConfig): void {
  predictionOperatorStatusCache.delete(config);
}

/**
 * Keystore-password provenance descriptor threaded from `main.ts`'s
 * `resolveOrGenerateKeystorePassword()` (issue #441). `gatherGatheredStatusRaw`
 * uses it to resolve `security.lastPasswordRotationAt`:
 *   - `source: 'file' | 'generated'` with a `filePath` → statSync(filePath).mtime ISO
 *   - `source: 'env'` (or no `filePath`) → null
 */
export interface PasswordRotationConfig {
  source: 'env' | 'file' | 'generated';
  filePath?: string;
}

export interface StatusGatherConfig {
  earningDir: string;
  rpcUrl: string;
  /**
   * stOLAS L2 distributor address (`CHAIN_CONFIG.distributorAddress`). Used
   * solely to mirror `main.ts`'s `evictionCheck` predicate (issue #651).
   */
  stOlasDistributorAddress?: string;
  network: 'mainnet' | 'testnet';
  /**
   * The daemon's resolved product mode (#2380), computed once at boot by `main.ts` via
   * `resolveConfiguredOperatorVerticalMode` — threaded through rather than re-derived here.
   * Absent ⇒ `/v1/status` reports `'legacy'` (this gather function only ever runs on the legacy
   * entry point; native mode has no `/v1/status` — see `native-phase-d-observability.ts`).
   */
  effectiveMode?: OperatorVerticalMode;
  pollIntervalMs: number;
  masterEthDailyEstimateWei?: string;
  rewardClaimIntervalMs: number;
  testnetL2DeploymentPath?: string;
  testnetL2TokenDeploymentPath?: string;
  testnetMechDeploymentPath?: string;
  testnetStolasDeploymentPath?: string;
  /** Engine paths — used for portfolio.v0 Claude outcome scan, etc. */
  engine?: { workingDirRoot: string; implStateDirRoot: string };
  /** Full config enables SolverNet/plugin/Harness diagnostics in /v1/status. */
  config?: JinnConfig;
  configPath?: string;
  /** Per-credential daily caps; when present, /v1/status carries a `spend` block. */
  spendCaps?: Record<CredentialId, number>;
  /**
   * AI-units gate config (issue #815). When present, /v1/status carries an
   * `aiUnits` block keyed per credential — surfaces current spend/caps,
   * whether any known configured task projection is gated, the binding
   * window, and reset instants.
   */
  aiUnits?: AiUnitsDaemonConfig;
  /**
   * Optional getter that returns the live HarnessReadinessRegistry snapshot
   * + joinedHarnessesByCid map. Threaded by `server.ts` for the `/v1/status`
   * handler so the response carries a `harness` rollup. Returning `null`
   * means "registry not ready yet" — gather-status leaves `raw.harnessRollup`
   * unset and the assembler defaults to ready. Mirrors the holder pattern
   * already used for `harnessReadinessRegistry` in main.ts.
   */
  harnessReadiness?: () => {
    snapshot: HarnessReadinessSnapshot;
    joinedHarnessesByCid: Record<string, JoinedHarnessSpec>;
  } | null;
  /**
   * Keystore-password provenance — threaded from `main.ts`. Drives
   * `security.lastPasswordRotationAt` on `/v1/status`. Optional: test callers
   * and sqlite-only contexts omit it ⇒ `null` (issue #441).
   */
  passwordRotation?: PasswordRotationConfig;
  /**
   * Optional getter for the latest published `@jinn-network/operator` version
   * (issue #641). Threaded by `main.ts` as a holder deref so the start-time
   * npm-registry check can back-fill `/v1/status.latestVersion` once it
   * resolves. Best-effort: returning `null` (or throwing) leaves
   * `latestVersion` null — the SPA simply doesn't show the update banner.
   */
  latestVersion?: () => string | null;
  /**
   * Optional getter for the live `EvidenceDriverLoop` instance (Task 12's
   * composition root threads this through server.ts). When present,
   * `/v1/status` carries an `evidenceIndexing` block: the driver's cached
   * indexing-failure list and its cached count of announcements pending
   * indexing. Returning `null`/absent ⇒ no `evidenceIndexing` block.
   */
  evidenceDriver?: () => EvidenceIndexingSource | null;
}

function chainKey(network: 'mainnet' | 'testnet'): 'base' | 'base-sepolia' {
  return network === 'testnet' ? 'base-sepolia' : 'base';
}

/**
 * Derive the SolverNet name to use for the prediction operator diagnostic.
 *
 * Only a joined entry whose `contract.id === 'prediction'` names the
 * prediction SolverNet — returns its `name` (or, if unnamed, its manifestCid
 * map key). If the operator has joined no prediction SolverNet (the normal
 * case post-deprecation), returns the literal `'prediction'` rather than
 * mislabeling some other joined net (#446).
 *
 * Post-issue-#421 the legacy `solverNets` config block has been retired; the
 * operator's participation choices live in `joinedSolverNets` keyed by
 * manifestCid, with migrated-legacy entries carrying a populated `contract`.
 */
export function derivePredictionSolverNetName(config: JinnConfig): string {
  const entry = (config.executionWiring ?? []).find((candidate) =>
    candidate.workKind.startsWith('prediction.'),
  );
  return entry?.workKind ?? 'prediction';
}

function predictionOperatorCacheKey(configPath: string, name: string): string {
  return `${configPath}\0${name}`;
}

async function getCachedPredictionOperatorStatus(
  config: JinnConfig,
  configPath: string,
  name: string,
): Promise<PredictionOperatorStatus> {
  let byKey = predictionOperatorStatusCache.get(config);
  if (!byKey) {
    byKey = new Map();
    predictionOperatorStatusCache.set(config, byKey);
  }

  const key = predictionOperatorCacheKey(configPath, name);
  let cached = byKey.get(key);
  if (!cached) {
    // gather-status only runs inside a live daemon; the operator-status
    // surface should reflect that (Issue #86 §1: drop the vacuous
    // "start the daemon" copy when the daemon is already running).
    cached = buildPredictionOperatorStatus({ config, configPath, daemonRunning: true })
      .catch((error) => predictionOperatorUnavailable(config, configPath, name, errorMessage(error)));
    byKey.set(key, cached);
  }
  return cached;
}

function predictionOperatorUnavailable(
  config: JinnConfig,
  configPath: string,
  name: string,
  message: string,
): PredictionOperatorStatus {
  // Resolve the matching joined entry by display name (or manifestCid) so
  // the diagnostic can still surface the operator's configured roles when
  // possible.
  const wiring = findWiringByName(config.executionWiring, name);
  const diagnostic = {
    code: 'prediction_operator_status_unavailable',
    severity: 'error' as const,
    message,
    nextAction: {
      description: 'Inspect Prediction SolverNet configuration via Operator > Claim policy and restart the daemon after fixing it.',
      url: '/operator/claim-policy',
    },
  };

  const solverType = wiring?.workKind ?? 'prediction.v1';

  return {
    kind: 'prediction.v1.operatorStatus',
    ok: false,
    configPath,
    solverNet: {
      name,
      enabled: wiring !== undefined,
      solverType,
      roles: wiring ? ['solving'] : [],
      harness: wiring?.harness,
      taskGeneratorEnabled: false,
    },
    runtimePlugins: [],
    diagnostics: [diagnostic],
    nextAction: diagnostic.nextAction,
  };
}

/**
 * Project the daemon-side `PredictionOperatorStatus` (full role typing) into
 * the API-facing variant. With Task 22 of
 * spec/2026-05-05-solvernet-creation-and-launch.md the operator role enum
 * is `'solving' | 'evaluating'` everywhere; this projection is structural
 * (no narrowing required), retained as a thin boundary for clarity and to
 * keep the `PredictionOperatorStatusForApi` type stable.
 */
function narrowOperatorStatusForApi(
  status: PredictionOperatorStatus,
): PredictionOperatorStatusForApi {
  const roles = status.solverNet.roles.filter(
    (r): r is 'solving' | 'evaluating' => r === 'solving' || r === 'evaluating',
  );
  const hasOperatorRole = roles.length > 0;
  const diagnostics = hasOperatorRole
    ? status.diagnostics.filter((d) => d.code !== 'prediction_solvernet_disabled')
    : status.diagnostics;
  const disabledNextAction =
    status.nextAction?.description === 'Enable the Prediction SolverNet before participating.';
  const nextDiagnosticAction = diagnostics.find(
    (d) => (d.severity === 'error' || d.severity === 'warning') && d.nextAction,
  )?.nextAction;

  return {
    ...status,
    ok: diagnostics.every((diagnostic) => diagnostic.severity !== 'error'),
    diagnostics,
    nextAction: hasOperatorRole && disabledNextAction
      ? (nextDiagnosticAction ?? {
          description: 'Waiting for Tasks. SolverNet active, Harness loaded; no incoming Tasks since startup.',
        })
      : status.nextAction,
    solverNet: {
      ...status.solverNet,
      // `roles[]` is canonical for operator participation. Preserve the
      // legacy field for older consumers, but derive it from operator-visible
      // roles so stale `enabled: false` configs do not hide active operators.
      enabled: hasOperatorRole,
      roles,
    },
  };
}

function predictionV1Unavailable(
  operator: PredictionOperatorStatusForApi | null,
  operatorError: string,
): PredictionV1Status {
  return {
    operator,
    operatorError,
    totals: {
      observedTasks: 0,
      activeTaskRuns: 0,
      solutions: 0,
      verdicts: 0,
      failed: 0,
      settledFailed: 0,
      localErrors: 0,
      raceLost: 0,
    },
    latest: {
      taskAt: null,
      solutionAt: null,
      verdictAt: null,
    },
    recentTasks: [],
    recentSolutions: [],
    recentVerdicts: [],
  };
}

/**
 * Sole choke point for turning a caught error into a string on the
 * response/receipt path (spec §14.2 item 2, issue #2402). A failing RPC call
 * (`client.getBlockNumber`, `readContract`, …) throws a viem
 * `HttpRequestError` whose message embeds the full request URL — for an
 * operator-configured paid primary that's a key-in-path secret. Routing
 * through `sanitizeErrorText` walks `Error.cause`, so a nested transport
 * URL cannot bypass the host-only redaction. Every other call site in this
 * file inherits that walk by construction.
 */
function errorMessage(error: unknown): string {
  return sanitizeErrorText(error);
}

export async function sumPendingStakingRewards(
  rpcUrl: string,
  network: 'mainnet' | 'testnet',
  fleet: FleetState,
): Promise<{ sum: string; pendingByService: Record<number, string>; nextCheckpointAt?: string } | { error: string }> {
  const targets = listStolasClaimTargets(fleet.services);
  if (targets.length === 0) {
    return { sum: '0', pendingByService: {} };
  }

  const chain = network === 'testnet' ? baseSepolia : base;
  const client = createPublicClient({
    chain,
    transport: http(rpcUrl),
  });

  let total = 0n;
  const pendingByService: Record<number, string> = {};
  let nextCheckpointAt: string | undefined;
  try {
    for (const t of targets) {
      const pending = await client.readContract({
        address: t.stakingProxy as `0x${string}`,
        abi: JINN_STAKING_ABI,
        functionName: 'calculateStakingReward',
        args: [BigInt(t.serviceId)],
      });
      total += pending;
      const svc = fleet.services.find((s) => s.service_id === t.serviceId);
      if (svc) {
        pendingByService[displayFleetServiceIndex(svc)] = pending.toString();
      }
    }
    // All staked services in a Phase 1b fleet share the same staking proxy;
    // a single read of the earliest checkpoint timestamp is sufficient.
    try {
      const nextTs = await client.readContract({
        address: targets[0]!.stakingProxy as `0x${string}`,
        abi: JINN_STAKING_ABI,
        functionName: 'getNextRewardCheckpointTimestamp',
      });
      if (nextTs > 0n) {
        nextCheckpointAt = new Date(Number(nextTs) * 1000).toISOString();
      }
    } catch {
      // Non-fatal: older staking proxy deploys may not expose this function;
      // rewards-build keeps nextCheckpointAt as null in that case.
    }
    return nextCheckpointAt
      ? { sum: total.toString(), pendingByService, nextCheckpointAt }
      : { sum: total.toString(), pendingByService };
  } catch (e) {
    return { error: errorMessage(e) };
  }
}

function hasUsefulCacheValues(entry: BalanceCacheEntry, isAgentRole: boolean): boolean {
  if (isAgentRole) return entry.nativeWei != null;
  return entry.nativeWei != null || entry.bondWei != null;
}

async function gatherServiceBalances(
  store: Store,
  rpcClient: StatusBalanceRpc,
  fleet: FleetState,
  chainCfg: ReturnType<typeof getChainConfig>,
): Promise<{
  byDisplay: Record<
    number,
    { agentNativeWei: string; safeNativeWei: string; safeBondWei: string }
  >;
  errorsByDisplay: Record<number, ServiceBalanceErrorEntry>;
}> {
  const ttlMs = 30_000;
  const now = Date.now();
  const cache = new Map(store.getBalanceCache().map((e) => [e.role, e]));
  const out: Record<
    number,
    { agentNativeWei: string; safeNativeWei: string; safeBondWei: string }
  > = {};
  const errorsByDisplay: Record<number, ServiceBalanceErrorEntry> = {};

  async function getCachedOrFetch(
    role: string,
    address: string,
    isAgentRole: boolean,
    fetcher: () => Promise<{ nativeWei?: string; bondWei?: string; assetExtraJson?: string }>,
  ): Promise<BalanceCacheEntry> {
    const cached = cache.get(role);
    if (cached && cached.address.toLowerCase() === address.toLowerCase()) {
      const age = now - Date.parse(cached.fetchedAt);
      const canUseTtl =
        Number.isFinite(age) && age <= ttlMs && (!cached.error || hasUsefulCacheValues(cached, isAgentRole));
      if (canUseTtl) return cached;
    }
    try {
      const fresh = await fetcher();
      const entry: BalanceCacheEntry = {
        role,
        address,
        nativeWei: fresh.nativeWei ?? null,
        bondWei: fresh.bondWei ?? null,
        assetExtraJson: fresh.assetExtraJson ?? null,
        fetchedAt: new Date(now).toISOString(),
        error: null,
      };
      store.upsertBalanceCache(entry);
      cache.set(role, entry);
      return entry;
    } catch (error) {
      const errMsg = errorMessage(error);
      const keepTs =
        cached &&
        hasUsefulCacheValues(cached, isAgentRole) &&
        cached.fetchedAt;
      const entry: BalanceCacheEntry = {
        role,
        address,
        nativeWei: cached?.nativeWei ?? null,
        bondWei: cached?.bondWei ?? null,
        assetExtraJson: cached?.assetExtraJson ?? null,
        fetchedAt: (keepTs ? keepTs : new Date(now).toISOString()) as string,
        error: errMsg,
      };
      store.upsertBalanceCache(entry);
      cache.set(role, entry);
      return entry;
    }
  }

  await Promise.all(
    fleet.services.map(async (svc) => {
      const displayIndex = displayFleetServiceIndex(svc);
      const agentAddr = svc.agent_address;
      const safeAddr = svc.safe_address;
      if (!agentAddr && !safeAddr) return;

      const agentRole = `service.${displayIndex}.agent`;
      const safeRole = `service.${displayIndex}.multisig`;
      const [agent, safe] = await Promise.all([
        agentAddr
          ? getCachedOrFetch(agentRole, agentAddr, true, async () => {
              const native = await rpcClient.getBalance({ address: agentAddr as `0x${string}` });
              return { nativeWei: native.toString() };
            })
          : Promise.resolve<BalanceCacheEntry>({
              role: agentRole, address: '0x', nativeWei: '0', bondWei: '0', fetchedAt: new Date(now).toISOString(),
            }),
        safeAddr
          ? getCachedOrFetch(safeRole, safeAddr, false, async () => {
              const [native, bond] = await Promise.all([
                rpcClient.getBalance({ address: safeAddr as `0x${string}` }),
                rpcClient.readContract({
                  address: chainCfg.olasToken as `0x${string}`,
                  abi: ERC20_BALANCE_OF_ABI,
                  functionName: 'balanceOf',
                  args: [safeAddr as `0x${string}`],
                }),
              ]);
              return { nativeWei: native.toString(), bondWei: bond.toString() };
            })
          : Promise.resolve<BalanceCacheEntry>({
              role: safeRole, address: '0x', nativeWei: '0', bondWei: '0', fetchedAt: new Date(now).toISOString(),
            }),
      ]);
      const agentWei = agent.nativeWei ?? '0';
      const safeNWei = safe.nativeWei ?? '0';
      const safeBWei = safe.bondWei ?? '0';
      const rowErr: ServiceBalanceErrorEntry = {};
      if (agent.error) rowErr.agent = agent.error;
      if (safe.error) rowErr.multisig = safe.error;
      if (Object.keys(rowErr).length) errorsByDisplay[displayIndex] = rowErr;
      out[displayIndex] = {
        agentNativeWei: agentWei,
        safeNativeWei: safeNWei,
        safeBondWei: safeBWei,
      };
    }),
  );
  return { byDisplay: out, errorsByDisplay };
}

/**
 * Which read-plane source `Store.taskRunReadModel()` sits behind. Stage 5
 * deleted the engine table; native aggregates are the only source.
 */
function readPlaneMode(_status: StatusGatherConfig | undefined): 'legacy' | 'native' {
  return 'native';
}

// The gas floor is for existing services only. Never include an unfilled
// target slot or an inactive sibling in the budget for a closed network.
export function baseStakingHints(
  fleet: FleetState | null,
  target: number,
  minGas: bigint,
  refusals: Record<number, string>,
  stakingStates?: Record<number, number>,
): Pick<GatheredStatusRaw, 'baseStaking' | 'minMasterEthWei'> {
  const size = fleet?.services.length ?? 0;
  const eligible = size - Object.keys(refusals).length;
  return {
    baseStaking: { closed: eligible < target || eligible < size, refusals, stakingStates },
    minMasterEthWei: eligible ? (minGas * BigInt(Math.min(eligible, target))).toString() : undefined,
  };
}

/** Collect status inputs without assembling the legacy mega-response. */
export async function gatherGatheredStatusRaw(
  store: Store,
  status: StatusGatherConfig | undefined,
): Promise<GatheredStatusRaw> {
  const shutdownState = store.getShutdownState();
  const daemonStartedAt = store.getDaemonStartedAt();
  const activityCounts = store.getActivityCountsByKind();
  const recentActivity = store.getRecentActivityEvents(12).map((row) => ({
    id: row.id,
    ts: row.ts,
    kind: row.kind,
    requestId: row.requestId,
    serviceIndex: row.serviceIndex,
    txHash: row.txHash,
    solverType: row.solverType,
    outcome: row.outcome,
  }));
  const lastRewardClaimTickAt = store.getConfigValue('last_reward_claim_tick_at');
  const taskRunReadModel = store.taskRunReadModel(readPlaneMode(status));
  const daily = resolveMasterDailyEstimateWei(
    status?.masterEthDailyEstimateWei,
    status?.pollIntervalMs ?? 5000,
  );

  // portfolio.v0 lifecycle data — best-effort, never throws
  let portfolioV0: ReturnType<typeof gatherPortfolioV0Status> | undefined;
  try {
    portfolioV0 = gatherPortfolioV0Status(
      taskRunReadModel,
      store,
      status?.engine?.workingDirRoot ?? DEFAULT_ENGINE_WORKING_DIR_ROOT,
    );
  } catch {
    portfolioV0 = undefined;
  }

  let taskRuns: ReturnType<typeof gatherTaskRunsStatus> | undefined;
  try {
    taskRuns = gatherTaskRunsStatus(taskRunReadModel);
  } catch {
    taskRuns = undefined;
  }

  // Enrich task-relative outcomes from the native projector's verdict
  // tally read model (spec/2026-05-22-run-outcome.md). DISPLAY signal —
  // degrade silently to null on any failure; never surface a wrong 'fail'.
  // Wave-4 D4 dropped the legacy `DiscoveryAPI.getVerdictTallies` path.
  if (taskRuns) {
    try {
      const solveTaskIds = [
        ...new Set(
          [...taskRuns.recentTasks, ...taskRuns.inFlight]
            .filter((r) => r.taskRole !== 'evaluation' && r.state === 'COMPLETE' && r.taskId)
            .map((r) => r.taskId as string),
        ),
      ];
      const tallies: Map<string, VerdictTally> =
        solveTaskIds.length === 0
          ? new Map()
          : store.verdictTallyReadModel().getVerdictTallies({ taskIds: solveTaskIds });
      applyOutcomes(taskRuns.recentTasks, tallies);
      applyOutcomes(taskRuns.inFlight, tallies);
    } catch {
      // Outcomes stay null → SPA renders '—'/'awaiting'.
    }
  }

  // One-time shape-v2 config migration report (Task 3's `migrateConfigShapeV2`,
  // read via `getLastConfigMigrationReport`). Present only on the boot where
  // this operator's legacy config was auto-migrated this process start.
  //
  // Coordinator amendment 1 (F7 reversed — no claim-nothing migration):
  // `capsUnset` is computed from the migrated `claimPolicy`'s cap fields
  // being ABSENT (the schema makes them optional), not from a synthesized
  // zero. It drives message copy only — the host's USD spend gates (spec
  // §6.5) remain the operative bound either way.
  const migrationReport = getLastConfigMigrationReport();
  const configMigration =
    migrationReport === undefined || !migrationReport.migrated
      ? undefined
      : {
          shapeVersion: 2 as const,
          wiringEntries: migrationReport.wiringEntries,
          postingEntries: migrationReport.postingEntries,
          ...(migrationReport.backupPath === undefined
            ? {}
            : { backupPath: migrationReport.backupPath }),
          capsUnset:
            status?.config?.claimPolicy === undefined ||
            status.config.claimPolicy.spendCapWei === undefined ||
            status.config.claimPolicy.aiUnitCap === undefined,
        };

  let harnessRollup: ReturnType<typeof buildHarnessRollup> | undefined;
  try {
    const hr = status?.harnessReadiness?.();
    if (hr) {
      harnessRollup = buildHarnessRollup(hr.snapshot, hr.joinedHarnessesByCid);
    }
  } catch {
    // Best-effort: leave harnessRollup unset so assembleStatusV1 falls
    // through to the default-ready posture.
  }

  let predictionOperator: PredictionOperatorStatusForApi | null = null;
  let predictionOperatorError: string | undefined;
  if (status?.config) {
    try {
      const solverNetName = derivePredictionSolverNetName(status.config);
      const raw = await getCachedPredictionOperatorStatus(
        status.config,
        status.configPath ?? '<default>',
        solverNetName,
      );
      predictionOperator = narrowOperatorStatusForApi(raw);
    } catch (error) {
      predictionOperatorError = errorMessage(error);
    }
  }

  let predictionV1: PredictionV1Status | undefined;
  try {
    predictionV1 = gatherPredictionV1Status(taskRunReadModel, {
      operator: predictionOperator,
      operatorError: predictionOperatorError,
    });
  } catch (error) {
    const lifecycleError = errorMessage(error);
    predictionV1 = predictionV1Unavailable(
      predictionOperator,
      predictionOperatorError
        ? `${predictionOperatorError}; prediction lifecycle unavailable: ${lifecycleError}`
        : `Prediction lifecycle unavailable: ${lifecycleError}`,
    );
  }

  // Version-check surface (issue #641). `version` is always this build's
  // implVersion; `latestVersion` is a best-effort deref of the npm-registry
  // getter — any failure degrades to null (no banner), never throws.
  let latestVersion: string | null = null;
  try {
    latestVersion = status?.latestVersion?.() ?? null;
  } catch {
    latestVersion = null;
  }

  const baseRaw: GatheredStatusRaw = {
    shutdownState,
    version: buildInfo.implVersion,
    effectiveMode: status?.effectiveMode,
    latestVersion,
    daemonRuntime: readDaemonRuntime(status?.earningDir),
    daemonStartedAt,
    phaseDTransitionUsage: phaseDTransitionUsageDiagnostics(),
    passwordRotationAt: resolvePasswordRotationAt(status?.passwordRotation),
    dbPath: store.path,
    earningDir: status?.earningDir,
    activityCounts,
    recentActivity,
    lastRewardClaimTickAt,
    rewardClaimIntervalMs: status?.rewardClaimIntervalMs ?? 0,
    fleet: null,
    rpc: { ok: true },
    master: { address: null },
    pollIntervalMs: status?.pollIntervalMs ?? 5000,
    masterDailyEstimateWei: daily.toString(),
    portfolioV0,
    predictionV1,
    taskRuns,
    serviceBalances: {},
    pendingByService: {},
    claimedByService: store.getClaimedRewardsByService(),
    claimedStakingRewardsLast24hWei: store.getClaimedRewardsLast24hWei(),
    harnessRollup,
    configMigration,
  };

  if (!status) {
    return { ...baseRaw, hintsScope: 'sqlite_only' };
  }

  const earningStore = new FleetStateStore(status.earningDir);
  const fleet = await earningStore.tryLoadExisting();
  const migrationArchive = await earningStore.loadMigrationArchive();

  const vk = chainKey(status.network);
  const chainCfg = getChainConfig(vk, {
    testnetL2DeploymentPath: status.testnetL2DeploymentPath,
    testnetL2TokenDeploymentPath: status.testnetL2TokenDeploymentPath,
    testnetMechDeploymentPath: status.testnetMechDeploymentPath,
    testnetStolasDeploymentPath: status.testnetStolasDeploymentPath,
  });

  const raw: GatheredStatusRaw = {
    ...baseRaw,
    fleet,
    migrationArchive: migrationArchive.entries.length > 0 ? migrationArchive : undefined,
    rpc: { ok: false, error: undefined },
    // Pre-Stage-1 (fleet state missing or fleet_stage === 'none'):
    // stage1MinMasterEth returns the FULL bootstrap budget — Stage 1 transfer
    // + Stage 2 reserve + per-extra-service top-ups — so the operator funds
    // ONCE and the daemon doesn't re-prompt at the Stage 2 gate. See
    // jinn-mono-u34i (gate-vs-transfer parity) and the one-shot-funding
    // follow-up.
    // Post-Stage-1, fall back to the existing 1× / 2× minEoaGasEth heuristic
    // (the operator already funded Stage 1; this gate only needs to cover
    // what's left).
    minMasterEthWei: (
      !fleet || fleet.fleet_stage === 'none'
        ? stage1MinMasterEth(chainCfg, status?.config?.targetServices ?? 1)
        : // Stage 2 master gas budget — minEoaGasEth (stake gas) + per-extra-
          // service transfers. The historic `× 2` for fresh fleets was wrong:
          // it double-counted a service-1 transfer that doesn't fire (HD-1
          // carries Stage 1 leftover). Dropped in jinn-mono-u34i so the
          // operator-facing 0.020 ETH budget actually clears Stage 2's gate.
          chainCfg.minEoaGasEth +
            chainCfg.minEoaGasEth *
              BigInt(Math.max(0, (status?.config?.targetServices ?? 1) - 1))
    ).toString(),
    master: {
      address: fleet?.master_address ?? null,
    },
    rewardClaimIntervalMs: status.rewardClaimIntervalMs,
  };

  // A requester Safe or a standalone Stage 1 builder identity needs no stake.
  // Never poll staking contracts here (#992). A saved post-stake step is a
  // reason to show gas levels, not proof the service can resume.
  const builderOnly = fleet?.fleet_stage === 'stage1' && fleet.services.length === 0;
  if (vk === 'base' && !isRequesterPersona(fleet) && !builderOnly) {
    const refusals: Record<number, string> = {};
    for (const service of fleet?.services ?? []) {
      if (!hasSavedBaseStake(service)) {
        refusals[service.index] = BASE_ONBOARDING_CLOSED;
      }
    }
    Object.assign(raw, baseStakingHints(fleet, status.config?.targetServices ?? 1, chainCfg.minEoaGasEth, refusals));
  }

  // Auto-restake gating (issue #651). Must mirror main.ts:~2520-2523 — when
  // that predicate changes (evictionCheckIntervalMs > 0 && stakingMode ===
  // 'standard' && !!CHAIN_CONFIG.distributorAddress), this one must change
  // too. `stOlasDistributorAddress` is the same on-chain artifact threaded
  // through `StatusGatherConfig`.
  const evictionIntervalMs = status.config?.evictionCheckIntervalMs ?? 0;
  raw.evictionCheckIntervalMs = evictionIntervalMs;
  raw.autoRestakeEnabled =
    evictionIntervalMs > 0 &&
    status.config?.stakingMode === 'standard' &&
    !!status.stOlasDistributorAddress;

  const viemChain = status.network === 'testnet' ? baseSepolia : base;
  const client = createPublicClient({
    chain: viemChain,
    transport: http(status.rpcUrl),
  });

  try {
    const [blockNumber, chainId] = await Promise.all([
      client.getBlockNumber(),
      client.getChainId(),
    ]);
    raw.rpc = {
      ok: true,
      chainId,
      blockNumber: blockNumber.toString(),
    };
  } catch (e) {
    raw.rpc = {
      ok: false,
      error: errorMessage(e),
    };
  }

  // CLI status can open an earning directory last used on another network.
  // Never query or cache that fleet's wallet balances against the wrong chain.
  const networkName = vk === 'base' ? 'Base mainnet' : 'Base Sepolia';
  if (fleet && fleet.chain !== vk) {
    const saved = fleet.chain === 'base' ? 'Base mainnet' : 'Base Sepolia';
    raw.networkMismatch = {
      configured: status.network,
      hint: `The saved fleet uses ${saved}. The configuration selects ${networkName}. Choose a matching configuration or earning directory.`,
    };
  } else if (raw.rpc.ok && raw.rpc.chainId !== viemChain.id) {
    raw.networkMismatch = {
      configured: status.network,
      hint: `The RPC returned chain ${raw.rpc.chainId}. Check the RPC for ${networkName} and retry.`,
    };
  }
  if (raw.networkMismatch) {
    raw.minMasterEthWei = undefined;
    raw.baseStaking = undefined;
    return raw;
  }

  if (fleet?.master_address) {
    try {
      const bal = await client.getBalance({
        address: fleet.master_address as `0x${string}`,
      });
      raw.master = {
        address: fleet.master_address,
        balanceWei: bal.toString(),
      };
    } catch (e) {
      raw.master = {
        address: fleet.master_address,
        error: errorMessage(e),
      };
    }
  }

  // L1 (Ethereum Sepolia) master gas runway (#1296). Same master key as L2;
  // balance read on the L1 chain. Testnet-only — mainnet has no L1 gas surface
  // here. Error-safe: a failed L1 read sets `error`, it never throws the
  // endpoint. The L1 daily estimate reuses the resolved `daily` (env
  // JINN_MASTER_ETH_DAILY_WEI — no new config key); the L1 floor reuses the
  // per-chain `minEoaGasEth`, the same EOA gas floor that sizes the L2 master
  // gate above.
  if (
    status.network === 'testnet' &&
    fleet?.master_address
  ) {
    raw.l1MasterDailyEstimateWei = daily.toString();
    raw.minL1MasterEthWei = chainCfg.minEoaGasEth.toString();
    try {
      const l1Client = createPublicClient({
        chain: sepolia,
        transport: http(TESTNET_ETHEREUM_RPC_URL),
      });
      const l1Bal = await l1Client.getBalance({
        address: fleet.master_address as `0x${string}`,
      });
      raw.l1Master = { address: fleet.master_address, balanceWei: l1Bal.toString() };
    } catch (e) {
      raw.l1Master = {
        address: fleet.master_address,
        error: errorMessage(e),
      };
    }
  }

  if (fleet) {
    const per: Record<
      number,
      { counts: Record<string, number>; lastEventAt: string | null }
    > = {};
    for (const svc of fleet.services) {
      const di = displayFleetServiceIndex(svc);
      per[di] = {
        counts: store.getActivityCountsForService(di),
        lastEventAt: store.getLastEventAtForService(di),
      };
    }
    raw.perServiceActivity = per;
    const bal = await gatherServiceBalances(store, client, fleet, chainCfg);
    raw.serviceBalances = bal.byDisplay;
    if (Object.keys(bal.errorsByDisplay).length > 0) {
      raw.serviceBalanceErrors = bal.errorsByDisplay;
    }
  }

  return raw;
}

/**
 * The cheap, read-only-over-already-gathered-data tail that `gatherStatusForApi` appends onto
 * `assembleStatusV1`'s output: loop-completion, impl-state cadence, evidence-indexing rollup,
 * spend, and AI-units. None of this re-reads chain state — it's all derived from `raw`/`store`.
 * Split out (issue #2408 review finding F3) so `server.ts`'s `/v1/status` handler can run it
 * against a shared-TTL-cached `{ raw, assembled }` pair (`gathered-status-cache.ts`) without
 * `gather-status.ts` importing that cache module itself (which would be circular — the cache
 * module imports FROM here). `gatherStatusForApi` below is unchanged in behavior; it just calls
 * this helper instead of inlining it, so every existing (uncached) caller keeps its exact prior
 * fresh-every-call semantics.
 */
export async function enrichStatusV1Tail(
  store: Store,
  status: StatusGatherConfig | undefined,
  raw: GatheredStatusRaw,
  body: StatusV1Response,
): Promise<StatusV1Response> {
  // Loop-completion + impl-state commit cadence (#959). Both are read-only and
  // degrade to zeroes / an empty list — they never throw the status endpoint.
  //
  // The `as StatusV1Response[...]` casts below bridge a real TS-only friction, not a
  // runtime one: the contract schemas use z.looseObject (§8 artifact 4's B1 fix — an
  // additive-minor contract must not silently strip fields it doesn't know about), whose
  // inferred type carries a `[x: string]: unknown` index signature that a plain
  // `export interface` from these owning modules doesn't declare. The values are
  // identical; only the two types' declared shape differs.
  body.loopCompletion = gatherLoopCompletion(store.taskRunReadModel(readPlaneMode(status)), {
    cacheKey: store.db,
  }) as StatusV1Response['loopCompletion'];
  if (status?.engine?.implStateDirRoot) {
    body.implStateCadence = gatherImplStateCadence(status.engine.implStateDirRoot) as StatusV1Response['implStateCadence'];
  }
  // Evidence indexing-failure rollup (Task 11). Best-effort: absent driver ⇒
  // no evidenceIndexing block; never blocks the status endpoint.
  const evidenceDriver = status?.evidenceDriver?.();
  if (evidenceDriver) {
    body.evidenceIndexing = {
      failures: await evidenceDriver.failures(),
      pending: evidenceDriver.pending(),
    } as StatusV1Response['evidenceIndexing'];
  }
  const caps = status?.spendCaps;
  if (caps && Object.keys(caps).length > 0) {
    const now = new Date();
    const resetsAt = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    ).toISOString();
    body.spend = {
      credentials: Object.entries(caps).map(([credentialId, capUsd]) => {
        const spentTodayUsd = store.spentTodayMicros(credentialId, now) / 1_000_000;
        return { credentialId, capUsd, spentTodayUsd, paused: isOverSpendCap(spentTodayUsd, capUsd), resetsAt };
      }),
    };
  }
  const aiUnitsCfg = status?.aiUnits;
  if (aiUnitsCfg) {
    const now = new Date();
    const blockResetsAt = blockResetsAtUtc(now).toISOString();
    const weekResetsAtFallback = weekResetsAtUtc(now).toISOString();
    // Group every configured task projection by credential. Multiple
    // SolverNets can share one credential but carry different models/costs;
    // status must report paused when any known prospective task would be
    // blocked by the same classifier the daemon gate uses. Unknown
    // projections remain fail-open individually.
    const projectionsByCredential = new Map<CredentialId, Array<number | null>>();
    for (const [manifestCid, credentialId] of Object.entries(
      aiUnitsCfg.manifestCredentials,
    )) {
      const projections = projectionsByCredential.get(credentialId) ?? [];
      projections.push(aiUnitsCfg.manifestProjectedUsdMicros[manifestCid] ?? null);
      projectionsByCredential.set(credentialId, projections);
    }
    // Peg: usd_micros = units / 100 * GPT_5_4_MINI_USD_PER_BLOCK * 1e6.
    // Inverse (USD micros -> units) for the legacy unit surface (#1006).
    const usdMicrosToUnits = (usdMicros: number): number =>
      (usdMicros / 1_000_000 / GPT_5_4_MINI_USD_PER_BLOCK) * 100;
    body.aiUnits = {
      credentials: [...projectionsByCredential].map(([credentialId, projections]) => {
        const block = store.usdMicrosThisBlock(credentialId, now);
        const week = store.usdMicrosThisWeek(credentialId, now);
        const blockedWindows = projections.flatMap((projectedUsdMicros) => {
          const decision = classifyAiUnitsSpend({
            projectedUsdMicros,
            usdMicrosThisBlock: block.usdMicros,
            usdMicrosThisWeek: week.usdMicros,
            capPerBlockUsdMicros: aiUnitsCfg.capPerBlockUsdMicros,
            capPerWeekUsdMicros: aiUnitsCfg.capPerWeekUsdMicros,
          });
          return decision.proceed ? [] : [decision.window];
        });
        // Credential-level block preference: if any configured task is
        // block-gated, surface block; otherwise surface week when any task is
        // week-gated. Null projections contribute no blocked decision.
        const pausedWindow: AiUnitsPausedWindow = blockedWindows.includes('block')
          ? 'block'
          : blockedWindows.includes('week')
            ? 'week'
            : null;
        const paused = pausedWindow !== null;
        const maximumKnownProjection = projections.reduce<number>(
          (maximum, projection) =>
            projection == null ? maximum : Math.max(maximum, projection),
          0,
        );
        // The true "claims resume at" instant for the week window (issue
        // #830, item 1) — only computed when the reported binding window is
        // week. Use the largest known configured debit so the reported
        // instant is safe for every known task sharing this credential.
        const weekResetsAt =
          pausedWindow === 'week'
            ? store.weekWindowResumeAt(
                credentialId,
                aiUnitsCfg.capPerWeekUsdMicros,
                now,
                maximumKnownProjection,
              )
            : weekResetsAtFallback;
        return {
          credentialId,
          // #1006: legacy unit fields, derived from USD via the peg.
          unitsThisBlock: usdMicrosToUnits(block.usdMicros),
          unitsThisWeek: usdMicrosToUnits(week.usdMicros),
          capPerBlock: aiUnitsCfg.capPerBlock,
          capPerWeek: aiUnitsCfg.capPerWeek,
          // USD fields (issue #1004).
          usdMicrosThisBlock: block.usdMicros,
          usdMicrosThisWeek: week.usdMicros,
          capPerBlockUsdMicros: aiUnitsCfg.capPerBlockUsdMicros,
          capPerWeekUsdMicros: aiUnitsCfg.capPerWeekUsdMicros,
          // estimated = the summed figure includes any estimate-backed cost
          // (a telemetry-less/heuristic harness such as Hermes, or an
          // in-flight claimed row not yet harvested); false only when every
          // contributing row is harvested actual telemetry (issue #1004 AC4).
          estimated: block.estimated || week.estimated,
          paused,
          // active = this credential has spend in the current 7d window, so it
          // is the one actually being worked against (distinguishes a
          // configured-but-idle credential from the live one — issue #891).
          // Cold-start caveat: a working harness reads active=false until its
          // first cost row lands in the window (fresh node or just-reset 7d
          // window), so this can transiently under-report the live credential.
          active: week.usdMicros > 0,
          pausedWindow,
          blockResetsAt,
          weekResetsAt,
        };
      }),
    };
  }
  return body;
}

export async function gatherStatusForApi(
  store: Store,
  status: StatusGatherConfig | undefined,
): Promise<StatusV1Response> {
  const raw = await gatherGatheredStatusRaw(store, status);
  const body = assembleStatusV1(raw);
  return enrichStatusV1Tail(store, status, raw, body);
}
