/**
 * The earning services `jinn ceremony rotate` can sign a revocation with (#5425), read from a real
 * earning directory under a mnemonic generated here. Nothing is sent: signing reaches no network.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverMessageAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listCeremonyChainCustodies, openCeremonyAnchorSession, readCeremonyChainCustody } from '../../src/earning/ceremony-custody.js';
import { FleetStateStore } from '../../src/earning/store.js';
import { createDefaultFleetState, createDefaultServiceState } from '../../src/earning/types.js';
import { deriveAgentAddress, encryptMnemonic, generateMnemonic } from '../../src/earning/wallet.js';

const SAFE = '0x8464135c8F25Da09e49BC8782676a84730C318bC';
const PASSWORD = 'ceremony-custody-test-password';

describe('listCeremonyChainCustodies', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ceremony-custody-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('lists every service with a Safe, whatever its step, each as readCeremonyChainCustody gives it and able to sign', async () => {
    const mnemonic = generateMnemonic();
    const store = new FleetStateStore(join(dir, 'earning'));
    await store.saveMnemonicKeystore(await encryptMnemonic(mnemonic, PASSWORD));
    const service = (index: number) => createDefaultServiceState(index, deriveAgentAddress(mnemonic, index));
    await store.save({
      ...createDefaultFleetState('base-sepolia'),
      services: [
        { ...service(1), safe_address: SAFE, step: 'complete' },
        // Not operational, so never the default, and still the only account that can revoke what it vouched for.
        { ...service(2), safe_address: SAFE },
        service(3),
      ],
    });

    const listed = await listCeremonyChainCustodies({ dir });

    expect(listed.map(({ serviceIndex }) => serviceIndex)).toEqual([1, 2]);
    for (const custody of listed) {
      const { serviceIndex, agentEoa } = custody;
      // eslint-disable-next-line no-await-in-loop -- one service after the other.
      expect(await readCeremonyChainCustody({ dir, serviceIndex })).toEqual(custody);
      // eslint-disable-next-line no-await-in-loop -- one service after the other.
      const session = await openCeremonyAnchorSession({ dir, serviceIndex, password: PASSWORD, anchorTarget: agentEoa });
      const message = { raw: new TextEncoder().encode('a revocation') };
      // eslint-disable-next-line no-await-in-loop -- one service after the other.
      const signature = await session.signMessage({ message });
      // eslint-disable-next-line no-await-in-loop -- one service after the other.
      expect(await recoverMessageAddress({ message, signature })).toBe(agentEoa);
    }
  });

  it('lists none where there is no earning state', async () => {
    expect(await listCeremonyChainCustodies({ dir })).toEqual([]);
  });
});
