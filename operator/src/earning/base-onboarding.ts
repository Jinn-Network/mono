// SPDX-License-Identifier: Apache-2.0
import { getAddress, type PublicClient } from 'viem';
import { SERVICE_REGISTRY_L2_ABI, STAKING_ABI, type ChainConfig } from './contracts.js';
import { isStakedLikeServiceStep, type FleetState, type ServiceState, type StakingMode } from './types.js';

/** Maintainer decision and dated contract evidence in #2335 and #5475. */
export const BASE_ONBOARDING_CLOSED =
  'Base mainnet onboarding is closed as of 2026-12-31. The task marketplace is parked, staking is restricted and rewards are exhausted. Do not fund a wallet to join. See #2335.';

const VERIFY_STAKE = 'Could not verify the existing Base mainnet stake. Check the RPC and retry.';

type StakeReader = Pick<PublicClient, 'readContract' | 'getCode'>;
type StakeContracts = Pick<ChainConfig, 'stakingContract' | 'serviceRegistry'>;

/** Saved steps survive a halt. Check the recorded stake on its own proxy before spending. */
export async function baseServiceRefusal(
  svc: ServiceState,
  stakingMode: StakingMode,
  client: StakeReader,
  config: StakeContracts,
): Promise<string | null> {
  if (svc.service_id === null) return BASE_ONBOARDING_CLOSED;

  // A crash can leave a mined stake at its pre-stake marker in either mode.
  const pending = stakingMode === 'standard' ? 'awaiting_stake' : 'service_staked';
  const afterStake = isStakedLikeServiceStep(svc.step) && svc.step !== 'service_staked';
  if (!afterStake && svc.step !== pending) return BASE_ONBOARDING_CLOSED;

  try {
    const status = await client.readContract({
      address: getAddress(svc.staking_address ?? config.stakingContract),
      abi: STAKING_ABI,
      functionName: 'getStakingState',
      args: [BigInt(svc.service_id)],
    });
    // The standard eviction loop recovers an existing stake. Self-bond
    // reconciliation would rewind to a new stake instead.
    if (status === 2 && stakingMode === 'standard' && afterStake) return null;
    if (status === 0 || status === 2) return BASE_ONBOARDING_CLOSED;
    if (status !== 1) return VERIFY_STAKE;

    // A missing Safe or a pre-deployment registry state would also cause
    // self-bond reconciliation to rewind past the stake.
    if (stakingMode === 'self-bond') {
      const service = await client.readContract({
        address: getAddress(config.serviceRegistry),
        abi: SERVICE_REGISTRY_L2_ABI,
        functionName: 'getService',
        args: [BigInt(svc.service_id)],
      });
      if (typeof service.state !== 'number') return VERIFY_STAKE;
      if (service.state < 4) return BASE_ONBOARDING_CLOSED;
      if (svc.safe_address) {
        const code = await client.getCode({ address: getAddress(svc.safe_address) });
        if (!code || code === '0x') return BASE_ONBOARDING_CLOSED;
      }
    }
    return null;
  } catch {
    return VERIFY_STAKE;
  }
}

/** Only existing stakes can resume. Apply the same rule before quoting or requesting funds. */
export async function baseOnboardingRefusal(
  state: FleetState | null,
  targetServices: number,
  stakingMode: StakingMode,
  client: StakeReader,
  config: StakeContracts,
): Promise<string | null> {
  if (state?.chain !== 'base' || !state.services.length || state.services.length < targetServices) {
    return BASE_ONBOARDING_CLOSED;
  }
  for (const svc of state.services) {
    const refusal = await baseServiceRefusal(svc, stakingMode, client, config);
    if (refusal) return refusal;
  }
  return null;
}
