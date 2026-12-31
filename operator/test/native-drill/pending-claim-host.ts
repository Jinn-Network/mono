/**
 * The solver process `pending-claim-restart.e2e.test.ts` kills and restarts (#5466).
 *
 * It drives the production `NativeClaimCoordinator` over the production solver infrastructure: the
 * claim reader and the claim broadcast port both come from `createNativeInfrastructure`, so the
 * broadcast is the venue's own Safe broadcaster with its own durable ledger. Only admission is
 * scripted, because the drill hands the process a claim it has already decided to make.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNativeInfrastructure } from '../../src/daemon/native-base-sepolia-infrastructure.js';
import { NativeClaimCoordinator } from '../../src/daemon/native-claim-coordinator.js';
import type { NativeInfrastructureFactoryInput } from '../../src/daemon/native-infrastructure-bundle.js';
import { NativeOperatorStateRepository } from '../../src/daemon/native-operator-state.js';
import {
  DRILL_OPERATOR,
  acceptedDecision,
  enqueueCard,
  queuedCard,
} from '../../src/native-drill/scenarios/claim.js';
import { Store } from '../../src/store/store.js';

export const RESULT_MARKER = '@@JINN-PENDING-CLAIM-RESULT';

export interface PendingClaimHostSpec {
  readonly mode: 'crash' | 'resume';
  readonly taskId: string;
  readonly password: string;
  readonly infrastructure: NativeInfrastructureFactoryInput & { readonly role: 'solver' };
}

export interface PendingClaimHostResult {
  readonly engagements: readonly string[];
  readonly operations: ReadonlyArray<{ readonly status: string; readonly txHash: string | null }>;
}

/** The recovery reconciles on a tick, as the daemon does; this bounds a recovery that never settles. */
const RECOVERY_DEADLINE_MS = 180_000;
const RECOVERY_TICK_MS = 250;

async function runHost(spec: PendingClaimHostSpec): Promise<PendingClaimHostResult> {
  const { infrastructure: config } = spec;
  const infrastructure = await createNativeInfrastructure(config);
  const session = await infrastructure.activateWrites({
    role: 'solver',
    password: spec.password,
    expectedOwnerAddress: config.evmCustody.expectedOwnerAddress as `0x${string}`,
    accountIndex: config.evmCustody.accountIndex,
    // Settlement and projection authority: a claim reaches neither.
    venueAuthority: {
      verifySettlementGrade: async () => { throw new Error('a claim does not settle'); },
      observations: async () => [],
      isAuthorizedMechOrigin: () => false,
    },
  });
  if (session.writes.role !== 'solver' || infrastructure.solver === undefined) {
    throw new Error('the pending-claim host needs solver infrastructure');
  }
  const store = new Store(join(config.stateDir, 'operator.sqlite'));
  try {
    const state = new NativeOperatorStateRepository(store);
    const coordinator = new NativeClaimCoordinator({
      state,
      chain: {
        chainId: config.chain.chainId,
        generation: config.chain.generation,
        ...config.chain.contracts,
      } as ConstructorParameters<typeof NativeClaimCoordinator>[0]['chain'],
      operatorAgent: DRILL_OPERATOR,
      admission: { evaluate: async () => acceptedDecision() },
      claim: session.writes.claim,
      canonical: infrastructure.solver.claimCanonical,
      worker: { ownerId: 'pending-claim-worker', ttlMs: 60_000 },
    });
    coordinator.startWorker();
    if (spec.mode === 'crash') {
      enqueueCard(store);
      const queued = queuedCard();
      await coordinator.process(
        { ...queued, card: { ...queued.card, chain: { ...queued.card.chain, taskId: BigInt(spec.taskId) } } },
        { taskBytes: new Uint8Array([1]), submissionBytes: new Uint8Array([2]) },
      );
      throw new Error('the crash run finished its claim instead of being killed while it was pending');
    }
    const deadline = Date.now() + RECOVERY_DEADLINE_MS;
    while (state.listNonterminalClaimOperations().length > 0 && Date.now() < deadline) {
      await coordinator.reconcileStartup();
      await sleep(RECOVERY_TICK_MS);
    }
    return {
      engagements: state.listEngagements().map((value) => value.state),
      operations: state.listOperations().map(({ status, txHash }) => ({ status, txHash })),
    };
  } finally {
    store.close();
    await infrastructure.close();
  }
}

const specPath = process.argv[2];
if (specPath !== undefined && process.argv[1]?.endsWith('pending-claim-host.ts')) {
  runHost(JSON.parse(readFileSync(specPath, 'utf8')) as PendingClaimHostSpec).then(
    (result) => { process.stdout.write(`${RESULT_MARKER} ${JSON.stringify(result)}\n`); },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
