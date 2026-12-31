// SPDX-License-Identifier: Apache-2.0
import { FleetBootstrapper, type FleetBootstrapperOptions } from '../../../src/earning/bootstrap.js';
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
    // Match only the URL our fixture generates. A provider name in credentials,
    // a path or a query can otherwise affect Safe transport selection.
    const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url);
    if (!match || Number(match[1]) > 65535) {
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
