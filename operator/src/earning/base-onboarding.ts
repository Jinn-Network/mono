// SPDX-License-Identifier: Apache-2.0
import { getAddress, type PublicClient } from 'viem';
import { STAKING_ABI } from './contracts.js';
import { isStakedLikeServiceStep, type FleetState, type StakingMode } from './types.js';

/** Maintainer decision and dated contract evidence in #2335 and #5475. */
export const BASE_ONBOARDING_CLOSED =
  'Base mainnet onboarding is closed as of 2026-12-31. The task marketplace is parked, staking is restricted and rewards are exhausted. Do not fund a wallet to join. See #2335.';

/** Only existing stakes can resume. Apply the same rule before quoting or requesting funds. */
export async function baseOnboardingRefusal(
  state: FleetState | null,
  targetServices: number,
  stakingMode: StakingMode,
  client: Pick<PublicClient, 'readContract'>,
  stakingContract: string,
): Promise<string | null> {
  if (state?.chain !== 'base' || !state.services.length || state.services.length < targetServices) {
    return BASE_ONBOARDING_CLOSED;
  }
  for (const svc of state.services) {
    if (svc.service_id === null) return BASE_ONBOARDING_CLOSED;
    if (isStakedLikeServiceStep(svc.step) && svc.step !== 'service_staked') continue;

    // The self-bond marker service_staked means "ready to stake". Either
    // mode can crash after stake mined but before saving the staked marker.
    const pending = stakingMode === 'standard' ? 'awaiting_stake' : 'service_staked';
    if (svc.step !== pending) return BASE_ONBOARDING_CLOSED;
    try {
      const status = await client.readContract({
        address: getAddress(svc.staking_address ?? stakingContract),
        abi: STAKING_ABI,
        functionName: 'getStakingState',
        args: [BigInt(svc.service_id)],
      });
      if (Number(status) !== 1) return BASE_ONBOARDING_CLOSED;
    } catch {
      return 'Could not verify the existing Base mainnet stake. Check the RPC and retry.';
    }
  }
  return null;
}
