# Base mainnet operator runbook

**New operators cannot join Base mainnet (chain ID 8453).** The
[December 31, 2026 decision](https://github.com/Jinn-Network/mono/issues/2335#issuecomment-8261098990)
closed new staking in both standard and self-bond mode. The task marketplace
is parked and the staking contract has had no rewards since November 27, 2026.

Do not fund a wallet to join, add a service or replace an unstaked service.
[Published builds](https://github.com/Jinn-Network/mono/blob/d851802efddd99a8be3646f516f8ed9e9796f8c3/operator/src/earning/bootstrap.ts#L582)
can ask for ETH before they reach staking. Sending ETH cannot resolve the
contract restrictions below.

If your service is already staked, this decision does not prevent you from
resuming it. Keep the existing keystore, fleet state and service ID. Successful
staking on a local fork applies only to that fork. The [Base Sepolia runbook](./operator-testnet.md) records how the
testnet marketplace ran before it was parked.

## Why a new stake fails

[Read-only checks at Base block 76492076](https://github.com/Jinn-Network/mono/issues/5475#issuecomment-8163035031)
on December 28, 2026 found four separate restrictions on the standard path.
A free staking slot alone is insufficient.

| Since | Block | Restriction |
| --- | ---: | --- |
| 2026-09-22 | 51655799 | The distributor restricts access. An unlisted new wallet gets `UnauthorizedAccount`. The [distributor owner is exempt](https://github.com/Jinn-Network/mono/issues/5475#issuecomment-8261348072). |
| 2026-11-18 | 58973592 | The service registry rejects the distributor's Safe implementation, `0x22bE6fDcd3e29851B29b512F714C328A00A96B83` (`UnauthorizedMultisig`). |
| 2026-11-27 | 63001776 | [Available staking rewards reached zero](https://github.com/Jinn-Network/mono/issues/5475#issuecomment-8261099530) (`NoRewardsAvailable`). |
| 2026-12-12 | 69487152 | The distributor had 0 OLAS and needed 10,000 OLAS to stake (`Overflow`). |

Self-bond uses a [different Safe implementation](../operator/src/earning/contracts.ts)
that the registry [stopped allowing on July 14, 2026](https://basescan.org/tx/0xde85c5175a7a51bb51956685ab181db986ce1bc8184fbf99b8f01493b80bb894).
The standard distributor moved off that implementation on September 19.

Reopening requires the staking restrictions to be lifted and rewards to be
available again. There is no scheduled reopening date.
