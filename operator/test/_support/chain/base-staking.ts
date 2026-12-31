// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import {
  createPublicClient, encodeErrorResult, encodeFunctionData, getAddress, http, numberToHex,
  parseAbi, parseEther, RpcRequestError, type Address, type Hex,
} from 'viem';
import { base } from 'viem/chains';
import {
  cidToBytes32, getChainConfig, MECH_MARKETPLACE_CREATE_ABI, STOLAS_DISTRIBUTOR_ABI,
} from '../../../src/earning/contracts.js';
import { jsonRpc, type AnvilHarness } from './anvil.js';

const config = getChainConfig('base');
const distributor = getAddress(config.distributorAddress!);
const staking = getAddress(config.stakingContract);
const token = getAddress(config.olasToken);
const registry = getAddress(config.serviceRegistry);
const marketplace = getAddress(config.mechMarketplace);
const factory = getAddress(config.mechFactory);
const abi = parseAbi([
  'function safeMultisig() view returns (address)',
  'function mapMultisigs(address) view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function availableRewards() view returns (uint256)',
  'function owner() view returns (address)',
  'function setCuratingAgents(address,address[],bool[])',
  'function changeMultisigPermission(address,bool)',
  'function approve(address,uint256)',
  'function deposit(uint256)',
]);

async function readStaking(rpcUrl: string, blockNumber?: bigint) {
  const client = createPublicClient({ chain: base, transport: http(rpcUrl) });
  assert.equal(await client.getChainId(), base.id, 'Expected Base mainnet chain ID');
  const [packed, multisig, balance, rewards, factoryAllowed] = await Promise.all([
    client.readContract({ address: distributor, abi: STOLAS_DISTRIBUTOR_ABI,
      functionName: 'mapStakingProxyConfigs', args: [staking], blockNumber }),
    client.readContract({ address: distributor, abi, functionName: 'safeMultisig', blockNumber }),
    client.readContract({ address: token, abi, functionName: 'balanceOf', args: [distributor], blockNumber }),
    client.readContract({ address: staking, abi, functionName: 'availableRewards', blockNumber }),
    client.readContract({ address: marketplace, abi: MECH_MARKETPLACE_CREATE_ABI,
      functionName: 'mapMechFactories', args: [factory], blockNumber }),
  ]);
  const multisigAllowed = await client.readContract({
    address: registry, abi, functionName: 'mapMultisigs', args: [multisig], blockNumber,
  });
  // ExternalStakingDistributor packs the guard into bits 56..215 and open access into bit 216.
  const guard = getAddress(numberToHex((packed >> 56n) & ((1n << 160n) - 1n), { size: 20 }));
  const open = (packed & (1n << 216n)) !== 0n;
  return { client, state: { guard, open, balance, multisig, multisigAllowed, rewards, factoryAllowed } };
}

/** Read the unmodified Base block directly. Only the exact refusal from #5475 is a match. */
export async function checkLiveBaseStaking(rpcUrl: string, blockNumber: bigint): Promise<void> {
  const { client, state } = await readStaking(rpcUrl, blockNumber);
  assert.deepEqual(state, {
    guard: '0x860FFb692cE3b4f2fd24aEe9bcc82357F863f88e',
    open: false,
    balance: 0n,
    multisig: '0x22bE6fDcd3e29851B29b512F714C328A00A96B83',
    multisigAllowed: false,
    rewards: 0n,
    factoryAllowed: true,
  });

  // Same unused addresses as the read-only reproduction in #5475. No keys or wallet client.
  const from = '0x3ed557c36db80848a16ad848d6d1ea41b958882c';
  const agent = '0x81eaE217892D67B651050862AbaEb4DEb053a4FA';
  const data = encodeFunctionData({
    abi: STOLAS_DISTRIBUTOR_ABI, functionName: 'stake',
    args: [staking, 0n, BigInt(config.agentId), cidToBytes32(config.serviceHash) as Hex, agent],
  });
  const expected = encodeErrorResult({
    abi: STOLAS_DISTRIBUTOR_ABI, errorName: 'UnauthorizedAccount', args: [from],
  });
  try {
    await client.request({ method: 'eth_call', params: [{ from, to: distributor, data }, numberToHex(blockNumber)] });
  } catch (error) {
    if (!(error instanceof RpcRequestError) || error.status || error.code !== 3) throw error;
    assert.equal(error.data, expected, 'Expected UnauthorizedAccount for the new wallet');
    return;
  }
  throw new Error('Live Base accepted stake() from a new wallet');
}

/**
 * #5498: the guard rejects new operators, the distributor lacks the bond, the registry
 * disallows its current Safe and there are no rewards. Simulate those prerequisites
 * for each new master on a local fork only. Never change marketplace permissions.
 */
export async function prepareStakingOnFork(chain: AnvilHarness, master: Address): Promise<void> {
  const { rpcUrl } = chain;
  assert.equal(rpcUrl, `http://127.0.0.1:${chain.port}`, 'Expected a loopback Anvil URL');
  const info = await jsonRpc(rpcUrl, 'anvil_nodeInfo') as {
    environment?: { chainId?: number };
    forkConfig?: { forkBlockNumber?: number };
  };
  assert(info?.environment?.chainId === base.id && Number(info.forkConfig?.forkBlockNumber) > 0,
    'Expected an Anvil fork of Base');
  const { client, state } = await readStaking(rpcUrl);
  assert(state.factoryAllowed, `Base marketplace does not allow the configured factory ${factory}`);
  const send = async (account: Address, to: Address, data: Hex) => {
    await chain.setBalance(account, parseEther('1'));
    const hash = await chain.impersonate(account, wallet =>
      wallet.sendTransaction({ account, chain: base, to, data }));
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', `Anvil staking setup reverted at ${to} (${hash})`);
  };

  if (!state.open) {
    await send(state.guard, distributor, encodeFunctionData({
      abi, functionName: 'setCuratingAgents', args: [staking, [master], [true]],
    }));
  }
  // The distributor supplies both the service deposit and the agent bond.
  const needed = 2n * config.bondAmount;
  if (state.balance < needed) {
    await jsonRpc(rpcUrl, 'anvil_dealERC20', [distributor, token, numberToHex(needed)]);
  }
  if (!state.multisigAllowed) {
    const owner = await client.readContract({ address: registry, abi, functionName: 'owner' });
    await send(owner, registry, encodeFunctionData({
      abi, functionName: 'changeMultisigPermission', args: [state.multisig, true],
    }));
  }
  if (state.rewards === 0n) {
    const amount = parseEther('1000');
    await jsonRpc(rpcUrl, 'anvil_dealERC20', [state.guard, token, numberToHex(amount)]);
    await send(state.guard, token, encodeFunctionData({ abi, functionName: 'approve', args: [staking, amount] }));
    await send(state.guard, staking, encodeFunctionData({ abi, functionName: 'deposit', args: [amount] }));
  }
}
