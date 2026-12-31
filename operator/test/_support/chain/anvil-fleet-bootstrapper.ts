// SPDX-License-Identifier: Apache-2.0
import { FleetBootstrapper, type FleetBootstrapperOptions } from '../../../src/earning/bootstrap.js';
import { isLoopbackRpcUrl } from '../../../src/preflight/rpc-network.js';
import { jsonRpc } from './anvil.js';

/** Exercise the full staking flow on a local fork or the saved Base fixture only. */
export class AnvilFleetBootstrapper extends FleetBootstrapper {
  private readonly anvilUrl: string;

  constructor(options: FleetBootstrapperOptions & { rpcUrl: string }) {
    super(options);
    this.anvilUrl = options.rpcUrl;
  }

  protected override async allowsNewStakes(): Promise<boolean> {
    const url = this.anvilUrl;
    // The operator accepts comma-separated fallbacks. Never mix a local node
    // with an upstream provider, even if the primary answers anvil_nodeInfo.
    if (typeof url !== 'string' || url.includes(',') || !isLoopbackRpcUrl(url)) {
      throw new Error('Test bootstrap requires one loopback Anvil RPC.');
    }
    const info = await jsonRpc(url, 'anvil_nodeInfo') as {
      environment?: { chainId: number };
      forkConfig?: object;
    } | null;
    if (!info?.forkConfig || info.environment?.chainId !== 8453) {
      throw new Error('Test bootstrap requires Anvil with Base chain ID 8453.');
    }
    return true;
  }
}
