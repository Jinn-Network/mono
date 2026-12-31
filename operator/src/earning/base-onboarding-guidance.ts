// SPDX-License-Identifier: Apache-2.0
// Status and fleet builders need this guidance without importing the contract reader.
import { isStakedLikeServiceStep, type ServiceState } from './types.js';

/** Maintainer decision and dated contract evidence in #2335 and #5475. */
export const BASE_ONBOARDING_CLOSED =
  'Base mainnet onboarding is closed as of 2026-12-31. The task marketplace is parked, staking is restricted and rewards are exhausted. Do not fund a wallet to join. See #2335.';

// In self-bond mode service_staked is saved after deployment, before staking.
export function hasSavedBaseStake(svc: ServiceState): boolean {
  return svc.service_id !== null && isStakedLikeServiceStep(svc.step) && svc.step !== 'service_staked';
}
