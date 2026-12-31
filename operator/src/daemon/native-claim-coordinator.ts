import type { ClaimPorts, MarketplaceChainConfig } from '@jinn-network/marketplace-binding';
import type { Hex } from 'viem';
import type { NativeDiscoveryQueuedCard } from './native-discovery.js';
import type { NativeClaimDecision } from './native-claim-policy.js';
import {
  NativeOperatorStateRepository,
  NativeWorkerLeaseError,
  type NativeClaimObservation,
  type NativeEngagementRow,
  type NativeOperationRow,
} from './native-operator-state.js';
import type { NativeOperationId } from './native-operation-identity.js';

export interface NativeSealedClaimDocuments {
  readonly taskBytes: Uint8Array;
  readonly submissionBytes: Uint8Array;
}

export interface NativeClaimAdmissionPort {
  evaluate(
    queued: NativeDiscoveryQueuedCard,
    documents: NativeSealedClaimDocuments,
  ): Promise<NativeClaimDecision>;
}

export interface NativeClaimBroadcastPort {
  readonly priorityMech: `0x${string}`;
  broadcast(input: {
    readonly operationId: NativeOperationId;
    readonly taskId: bigint;
    readonly priorityMech: `0x${string}`;
    /**
     * To be awaited immediately before a claim is signed. It reads the chain once more and throws
     * when the claim is already there.
     */
    readonly beforeSign: () => Promise<void>;
  }): Promise<{
    readonly txHash: Hex;
    readonly blockHash?: Hex;
    readonly blockNumber?: bigint;
    readonly attemptIndex: number;
    readonly requestId?: Hex;
  }>;
}

export function createNativeClaimBroadcastPort(
  ports: Pick<ClaimPorts, 'priorityMech' | 'claimTask'>,
): NativeClaimBroadcastPort {
  return {
    priorityMech: ports.priorityMech,
    broadcast: (claim) => ports.claimTask(claim),
  };
}

export type NativeClaimCanonicalFact =
  | { readonly kind: 'absent'; readonly checkedAtBlock: bigint }
  | ({ readonly kind: 'broadcast' } & Pick<NativeClaimObservation, 'txHash'>)
  | ({ readonly kind: 'observed-safe' | 'finalized' } & NativeClaimObservation)
  | { readonly kind: 'replaced'; readonly priorTxHash: Hex; readonly txHash: Hex }
  | { readonly kind: 'orphaned'; readonly txHash: Hex; readonly reason: string }
  | { readonly kind: 'lost'; readonly reason: string };

export interface NativeClaimCanonicalReader {
  read(input: {
    readonly operation: NativeOperationRow;
    readonly engagement: NativeEngagementRow;
  }): Promise<NativeClaimCanonicalFact>;
}

/** The claim turned up on chain between the coordinator's first look and the signature. */
class NativeClaimAlreadyOnChain extends Error {
  override readonly name = 'NativeClaimAlreadyOnChain';

  constructor(readonly fact: Exclude<NativeClaimCanonicalFact, { readonly kind: 'absent' }>) {
    super(`the claim is already on chain (${fact.kind})`);
  }
}

export type NativeClaimCoordinatorResult =
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'deferred'; readonly reason: string }
  | { readonly kind: 'claim-pending'; readonly operationId: NativeOperationId; readonly reason: string }
  | { readonly kind: 'claim-finalized'; readonly operationId: NativeOperationId; readonly engagementId: NativeOperationId }
  | { readonly kind: 'lost'; readonly operationId: NativeOperationId; readonly reason: string };

export class NativeClaimCoordinator {
  private workerStarted = false;

  constructor(private readonly input: {
    readonly state: NativeOperatorStateRepository;
    readonly chain: MarketplaceChainConfig;
    readonly operatorAgent: string;
    readonly admission: NativeClaimAdmissionPort;
    readonly claim: NativeClaimBroadcastPort;
    readonly canonical: NativeClaimCanonicalReader;
    readonly worker: { readonly ownerId: string; readonly ttlMs: number };
  }) {}

  startWorker(): void {
    this.input.state.acquireLease(this.leaseScope());
    this.workerStarted = true;
  }

  private leaseScope() {
    return {
      role: 'solver',
      chainId: this.input.chain.chainId,
      coordinator: this.input.chain.taskCoordinator,
      operatorAgent: this.input.operatorAgent,
      ownerId: this.input.worker.ownerId,
      ttlMs: this.input.worker.ttlMs,
    } as const;
  }

  private requireLiveWorker(): void {
    if (!this.workerStarted) throw new Error('native claim coordinator has not acquired its worker lease');
    const scope = this.leaseScope();
    try {
      this.input.state.renewLease(scope);
    } catch (error) {
      if (!(error instanceof NativeWorkerLeaseError)) throw error;
      // #37: a renew refusal means our own row lapsed — one work tick outran the lease TTL (a
      // stalled RPC fallback chain is enough) — and `renewLease`'s `expires_at > now` guard can
      // never match again. Without a re-acquire this worker is wedged for the life of the process:
      // `workerStarted` stays true, so every later tick takes this same branch and throws, and only
      // a daemon restart clears it. Live gate round 22 lost operator B for 320 consecutive ticks.
      //
      // This is NOT a weakening of mutual exclusion. `acquireLease` refuses whenever a LIVE lease is
      // held by a DIFFERENT owner, so a scope another worker legitimately took over during our lapse
      // still throws here and the tick still fails retryably, exactly as today. Only an expired
      // lease — or one still recorded under our own owner id — is resumed, and neither has another
      // writer behind it.
      this.input.state.acquireLease(scope);
    }
  }

  renewWorker(): void {
    this.requireLiveWorker();
  }

  async workerOwned(): Promise<boolean> {
    if (!this.workerStarted) return false;
    return this.input.state.ownsLease({
      role: 'solver',
      chainId: this.input.chain.chainId,
      coordinator: this.input.chain.taskCoordinator,
      operatorAgent: this.input.operatorAgent,
      ownerId: this.input.worker.ownerId,
    });
  }

  async stopWorker(): Promise<void> {
    if (!this.workerStarted) return;
    this.workerStarted = false;
    this.input.state.releaseLease({
      role: 'solver',
      chainId: this.input.chain.chainId,
      coordinator: this.input.chain.taskCoordinator,
      operatorAgent: this.input.operatorAgent,
      ownerId: this.input.worker.ownerId,
    });
  }

  async process(
    queued: NativeDiscoveryQueuedCard,
    documents: NativeSealedClaimDocuments,
  ): Promise<NativeClaimCoordinatorResult> {
    this.requireLiveWorker();
    const decision = await this.input.admission.evaluate(queued, documents);
    const source = queued.card.discovery;
    if (source === undefined) {
      throw new Error('native claim admission returned without signed discovery provenance');
    }
    const admission = {
      chainId: this.input.chain.chainId,
      coordinator: this.input.chain.taskCoordinator,
      taskId: queued.card.chain.taskId,
      operatorAgent: this.input.operatorAgent,
      taskDigest: queued.card.facts['taskDigest'] as `sha256:${string}`,
      submissionUri: queued.card.chain.submission,
      submissionDigest: queued.card.record.digest,
      source: {
        cardId: queued.id,
        agent: source.source.agent,
        name: source.source.name,
        sequence: source.sequence,
        entryDigest: source.entryDigest,
        announcementId: queued.announcementId,
      },
    } as const;

    if (!decision.ok && decision.retryable) {
      this.input.state.recordDeferral({
        ...admission,
        reason: decision.reason,
        detail: {
          capability: decision.capability as unknown as Readonly<Record<string, unknown>>,
          policy: decision.policy as unknown as Readonly<Record<string, unknown>>,
        },
      });
      return { kind: 'deferred', reason: decision.reason };
    }

    const recorded = this.input.state.recordDecision({
      ...admission,
      decision: decision.ok
        ? {
            ok: true,
            capability: decision.capability as unknown as Readonly<Record<string, unknown>>,
            policy: decision.policy as unknown as Readonly<Record<string, unknown>>,
          }
        : {
            ok: false,
            reason: decision.reason,
            capability: decision.capability as unknown as Readonly<Record<string, unknown>>,
            policy: decision.policy as unknown as Readonly<Record<string, unknown>>,
          },
    });
    if (recorded.kind === 'refused') return recorded;
    return this.drive(recorded.claimOperationId, true);
  }

  async reconcileStartup(): Promise<{ readonly reconciled: number; readonly finalized: number }> {
    this.requireLiveWorker();
    const operations = this.input.state.listNonterminalClaimOperations();
    let finalized = 0;
    for (const operation of operations) {
      const result = await this.drive(operation.operationId, true);
      if (result.kind === 'claim-finalized') finalized += 1;
    }
    return { reconciled: operations.length, finalized };
  }

  private current(id: NativeOperationId): { readonly operation: NativeOperationRow; readonly engagement: NativeEngagementRow } {
    const operation = this.input.state.getOperation(id);
    if (operation === undefined) throw new Error(`native claim operation ${id} disappeared`);
    const engagement = this.input.state.getEngagement(operation.engagementId);
    if (engagement === undefined) throw new Error(`native claim engagement ${operation.engagementId} disappeared`);
    return { operation, engagement };
  }

  private async applyCanonical(
    id: NativeOperationId,
    fact: NativeClaimCanonicalFact,
  ): Promise<NativeClaimCoordinatorResult | undefined> {
    switch (fact.kind) {
      case 'absent':
        this.input.state.recordClaimAbsent(id, fact);
        return undefined;
      case 'broadcast':
        this.input.state.recordClaimBroadcast(id, fact.txHash);
        return { kind: 'claim-pending', operationId: id, reason: 'broadcast' };
      case 'replaced':
        this.input.state.recordClaimReplacement(id, fact.priorTxHash, fact.txHash);
        return { kind: 'claim-pending', operationId: id, reason: 'replaced' };
      case 'observed-safe':
        // A claim sent by a process that died before it noted the hash is found here first.
        if (this.current(id).operation.status === 'intent') this.input.state.recordClaimBroadcast(id, fact.txHash);
        this.input.state.recordClaimObservedSafe(id, fact);
        return { kind: 'claim-pending', operationId: id, reason: 'observed-safe' };
      case 'finalized': {
        this.input.state.recordClaimFinalized(id, fact);
        const operation = this.input.state.getOperation(id)!;
        return { kind: 'claim-finalized', operationId: id, engagementId: operation.engagementId };
      }
      case 'orphaned':
        this.input.state.recordClaimOrphaned(id, fact);
        return { kind: 'claim-pending', operationId: id, reason: 'orphaned' };
      case 'lost':
        this.input.state.recordClaimLost(id, fact);
        return { kind: 'lost', operationId: id, reason: fact.reason };
    }
  }

  private async drive(id: NativeOperationId, allowBroadcast: boolean): Promise<NativeClaimCoordinatorResult> {
    let current = this.current(id);
    if (current.operation.status === 'finalized') {
      return { kind: 'claim-finalized', operationId: id, engagementId: current.operation.engagementId };
    }
    if (current.operation.status === 'failed-terminal') {
      return { kind: 'lost', operationId: id, reason: 'failed-terminal' };
    }
    if (current.operation.status === 'orphaned') {
      this.input.state.prepareClaimRetry(id);
      current = this.current(id);
    }

    const fact = await this.input.canonical.read(current);
    const reconciled = await this.applyCanonical(id, fact);
    if (reconciled !== undefined || !allowBroadcast) return reconciled ?? {
      kind: 'claim-pending', operationId: id, reason: 'absence-confirmed',
    };

    current = this.current(id);
    if (current.operation.status !== 'intent') {
      return { kind: 'claim-pending', operationId: id, reason: current.operation.status };
    }
    let receipt;
    try {
      this.requireLiveWorker();
      receipt = await this.input.claim.broadcast({
        operationId: id,
        taskId: current.engagement.taskId,
        priorityMech: this.input.claim.priorityMech,
        // The broadcast can wait minutes for the sender: a killed process keeps its lock until the
        // lease ends, and the claim it sent may be mined in the meantime.
        beforeSign: async () => {
          const latest = await this.input.canonical.read(this.current(id));
          if (latest.kind !== 'absent') throw new NativeClaimAlreadyOnChain(latest);
        },
      });
    } catch (error) {
      if (error instanceof NativeClaimAlreadyOnChain) return (await this.applyCanonical(id, error.fact))!;
      this.input.state.recordClaimBroadcast(id, undefined, {
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: 'claim-pending', operationId: id, reason: 'broadcast-uncertain' };
    }

    // A wallet/broadcaster receipt is transaction identity, not canonical safe-chain truth.
    // Only `canonical.read` below may advance Attempt facts to observed-safe/finalized.
    this.input.state.recordClaimBroadcast(id, receipt.txHash, {
      attemptIndex: receipt.attemptIndex,
      ...(receipt.requestId === undefined ? {} : { requestId: receipt.requestId }),
      ...(receipt.blockHash === undefined ? {} : { receiptBlockHash: receipt.blockHash }),
      ...(receipt.blockNumber === undefined ? {} : { receiptBlockNumber: receipt.blockNumber }),
    });

    const afterBroadcast = this.current(id);
    const afterFact = await this.input.canonical.read(afterBroadcast);
    return (await this.applyCanonical(id, afterFact)) ?? {
      kind: 'claim-pending', operationId: id, reason: 'absence-after-broadcast',
    };
  }
}
