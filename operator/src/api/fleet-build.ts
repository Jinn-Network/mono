/**
 * Fleet response assembler.
 *
 * Contract: spec/2026-04-14-client-surface.md §4.2.
 * Slices GatheredStatusRaw (same source as /v1/status) into per-service detail.
 */

import { hasSavedBaseStake } from '../earning/base-onboarding-guidance.js';
import type { GatheredStatusRaw } from './status-build.js';
import { isOperationalServiceStep, isStakedLikeServiceStep, type ServiceState } from '../earning/types.js';
import { displayFleetServiceIndex } from '../earning/fleet-display-index.js';

type AttentionKind =
  | 'none'
  | 'low_gas'
  | 'identity_binding_pending'
  | 'stake_missing'
  | 'bond_insufficient'
  | 'reconcile_needed';

export interface FleetV1Service {
  index: number;
  step: string;
  serviceId: number | null;
  wallets: {
    agent: { address: string; balances: Array<{ asset: string; amountWei: string }> };
    multisig: { address: string; balances: Array<{ asset: string; amountWei: string }> };
  };
  staking: { staked: boolean; sinceBlock: number | null };
  activity: { lastEventAt: string | null; counts: Record<string, number> };
  attention: null | {
    kind: AttentionKind;
    hint: string;
    exampleCli: string;
    /** Machine-readable category for programmatic consumers (e.g. CLI tools). */
    category?: string;
    /**
     * Decoded contract revert reason when `category === 'safe_binding_failed'`.
     * Null when the revert had no reason data; absent for other attention kinds.
     */
    revertReason?: string | null;
  };
}

export interface FleetV1Response {
  schemaVersion: 1;
  generatedAt: string;
  network: 'testnet' | 'mainnet';
  networkMismatch?: string;
  master: {
    address: string;
    balances: Array<{ asset: string; amountWei: string }>;
  };
  services: FleetV1Service[];
}

function computeAttention(
  svc: ServiceState,
  raw: GatheredStatusRaw,
  isFirstService: boolean,
): FleetV1Service['attention'] {
  if (raw.networkMismatch) {
    return {
      kind: 'reconcile_needed',
      category: 'network_mismatch',
      hint: raw.networkMismatch.hint,
      exampleCli: 'jinn status --detail',
    };
  }
  const refusal = raw.baseStaking?.refusals[svc.index];
  if (refusal) {
    return {
      kind: raw.baseStaking?.stakingStates?.[svc.index] === 0 && hasSavedBaseStake(svc)
        ? 'stake_missing'
        : 'reconcile_needed',
      category: 'base_staking',
      hint: refusal,
      exampleCli: 'jinn status --detail',
    };
  }
  if (
    isFirstService &&
    raw.minMasterEthWei &&
    raw.master.balanceWei !== undefined &&
    BigInt(raw.master.balanceWei) < BigInt(raw.minMasterEthWei)
  ) {
    return {
      kind: 'low_gas',
      hint: raw.baseStaking
        ? 'Master wallet ETH is low for this existing service.'
        : 'Master wallet ETH below minimum. Top it up to continue.',
      exampleCli: raw.baseStaking ? 'jinn balance --json' : 'jinn fund-requirements --json',
    };
  }
  if (svc.error) {
    const hint = svc.error_short_message ?? svc.error;
    return {
      kind: 'reconcile_needed',
      hint,
      exampleCli: 'jinn status --detail',
      ...(svc.error?.startsWith('safe_binding_failed') ? { category: 'safe_binding_failed' as const } : {}),
      ...(svc.error_revert_reason !== undefined
        ? { revertReason: svc.error_revert_reason }
        : {}),
    };
  }
  if (svc.step === 'safe_binding_pending') {
    return {
      kind: 'identity_binding_pending',
      hint: 'Service is running; ERC-8004 Safe-to-agent binding is pending retry.',
      exampleCli: 'jinn bootstrap --json',
    };
  }
  if (!isOperationalServiceStep(svc.step)) {
    return {
      kind: 'reconcile_needed',
      hint: `Service ${displayFleetServiceIndex(svc)} is at step ${svc.step}. Run jinn bootstrap to advance.`,
      exampleCli: 'jinn bootstrap --json',
    };
  }
  return null;
}

export function assembleFleetV1(raw: GatheredStatusRaw): FleetV1Response {
  const fleet = raw.fleet;
  const network: 'testnet' | 'mainnet' =
    fleet ? (fleet.chain === 'base' ? 'mainnet' : 'testnet')
      : raw.networkMismatch?.configured ?? (raw.baseStaking ? 'mainnet' : 'testnet');
  const masterAddress = fleet?.master_address ?? raw.master.address ?? '0x';

  const firstEligible = fleet?.services.find(s => !raw.baseStaking?.refusals[s.index]);
  const services = (fleet?.services ?? []).map((svc) => {
    const di = displayFleetServiceIndex(svc);
    const per = raw.perServiceActivity?.[di];
    const stakingState = raw.baseStaking?.stakingStates?.[svc.index];
    const savedStake = raw.baseStaking ? hasSavedBaseStake(svc) : isStakedLikeServiceStep(svc.step);
    return {
    index: di,
    step: svc.step,
    serviceId: svc.service_id,
    wallets: {
      agent: {
        address: svc.agent_address || '0x',
        balances: raw.networkMismatch ? [] : [{ asset: 'native', amountWei: raw.serviceBalances?.[di]?.agentNativeWei ?? '0' }],
      },
      multisig: {
        address: svc.safe_address || '0x',
        balances: raw.networkMismatch ? [] : [
          { asset: 'native', amountWei: raw.serviceBalances?.[di]?.safeNativeWei ?? '0' },
          { asset: 'bond', amountWei: raw.serviceBalances?.[di]?.safeBondWei ?? '0' },
        ],
      },
    },
    staking: {
      // A mined stake can precede the local marker. On an inconclusive
      // read retain the saved value alongside the retry hint.
      staked: stakingState === undefined ? savedStake : stakingState === 1,
      sinceBlock: null,
    },
    activity: {
      lastEventAt: per?.lastEventAt ?? null,
      counts: per?.counts ?? {},
    },
    attention: computeAttention(svc, raw, svc === firstEligible),
  };
  });

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    network,
    ...(raw.networkMismatch && { networkMismatch: raw.networkMismatch.hint }),
    master: {
      address: masterAddress,
      balances: raw.networkMismatch ? [] : [{ asset: 'native', amountWei: raw.master.balanceWei ?? '0' }],
    },
    services,
  };
}
