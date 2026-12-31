// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnvilFleetBootstrapper } from './anvil-fleet-bootstrapper.js';
import * as anvil from './anvil.js';

describe('Anvil test bootstrap', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    'https://rpc.example.org',
    'http://127.0.0.1:1,https://rpc.example.org',
    'http://localhost:8545',
    'http://127.0.0.1:8545/',
    'http://127.0.0.1:8545/tenderly.co',
    'http://127.0.0.1:8545?rpc=tenderly.co',
    'http://127.0.0.1:8545#tenderly.co',
    'http://tenderly.co@127.0.0.1:8545',
    'https://127.0.0.1:8545',
    'http://127.0.0.1:0',
  ])(
    'self-test: rejects anything except the generated Anvil URL before any requests (%s)', async rpcUrl => {
      const rpc = vi.spyOn(anvil, 'jsonRpc').mockResolvedValue({ forkConfig: {}, environment: { chainId: 8453 } });
      const bootstrapper = new AnvilFleetBootstrapper({ chain: 'base', rpcUrl });
      vi.spyOn(bootstrapper, 'ensureStage1').mockRejectedValue(new Error('unexpected wallet setup'));
      await expect(bootstrapper.bootstrap('unused')).rejects.toThrow('one loopback Anvil RPC');
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('refuses a loopback provider without Anvil node info', async () => {
    const rpcUrl = 'http://127.0.0.1:1';
    const rpc = vi.spyOn(anvil, 'jsonRpc').mockResolvedValue(null);
    const bootstrapper = new AnvilFleetBootstrapper({ chain: 'base', rpcUrl });
    vi.spyOn(bootstrapper, 'ensureStage1').mockRejectedValue(new Error('unexpected wallet setup'));
    await expect(bootstrapper.bootstrap('unused')).rejects.toThrow('requires Anvil');
    expect(rpc).toHaveBeenCalledWith(rpcUrl, 'anvil_nodeInfo');
  });
});
