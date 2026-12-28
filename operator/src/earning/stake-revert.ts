import {
  BaseError,
  ContractFunctionRevertedError,
  formatUnits,
  isHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { STOLAS_DISTRIBUTOR_ABI } from './contracts.js';

export interface StakeCall {
  distributor: Address;
  master: Address;
  /** Arguments of `ExternalStakingDistributor.stake()`, in order. */
  args: readonly [stakingProxy: Address, serviceId: bigint, agentId: bigint, configHash: Hex, agentInstance: Address];
  gas: bigint;
}

/**
 * Run `distributor.stake()` as an `eth_call` and say why it reverts.
 *
 * Returns `null` when the call does not revert, and also when the RPC could not
 * answer: a node that is down is not evidence that staking would fail.
 */
export async function findStakeRevertReason(
  publicClient: PublicClient,
  call: StakeCall,
  blockNumber?: bigint,
): Promise<string | null> {
  try {
    await publicClient.simulateContract({
      address: call.distributor,
      abi: STOLAS_DISTRIBUTOR_ABI,
      functionName: 'stake',
      args: call.args,
      account: call.master,
      gas: call.gas,
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
    return null;
  } catch (err) {
    if (!(err instanceof BaseError)) return null;
    // viem raises ContractFunctionRevertedError for a node's own internal error
    // (-32603) too, so the class alone proves nothing. Revert data does: at
    // least an error selector.
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (
      reverted instanceof ContractFunctionRevertedError &&
      isHex(reverted.raw) && reverted.raw.length >= 10
    ) {
      return describe(reverted, reverted.raw, call);
    }
    // A revert without data comes under different codes, but in these words.
    return /^execution reverted\b/i.test(err.details) ? 'execution reverted, no reason given' : null;
  }
}

function describe(reverted: ContractFunctionRevertedError, raw: Hex, call: StakeCall): string {
  const { data } = reverted;
  // Selector only, never the full revert data: callers pull a transaction hash
  // out of bootstrap messages by looking for 32 bytes of hex.
  if (!data) return raw.slice(0, 10);

  const args = (data.args ?? []) as readonly unknown[];
  const name = `${data.errorName}(${args.map(String).join(', ')})`;
  switch (data.errorName) {
    case 'UnauthorizedAccount':
      return `${name}: the stOLAS distributor does not allow master wallet ${call.master} to stake on ` +
        `${call.args[0]}. Its staking guard for that contract, or its owner, decides who may.`;
    case 'Overflow':
      return `${name}: the stOLAS distributor needs ${formatUnits(args[0] as bigint, 18)} OLAS to stake a ` +
        `service and holds ${formatUnits(args[1] as bigint, 18)}.`;
    case 'UnauthorizedMultisig':
      return `${name}: the OLAS service registry no longer allows the Safe implementation the stOLAS ` +
        'distributor deploys services with.';
    case 'NoRewardsAvailable':
      return `${name}: staking contract ${call.args[0]} has no rewards left to distribute.`;
    default:
      return data.errorName === 'Error' ? String(args[0]) : name;
  }
}
