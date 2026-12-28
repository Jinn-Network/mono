// operator/src/native-drill/chain.ts
/**
 * The restart drill's chain port, backed by a real Anvil node (#2434).
 *
 * This is the delta over the in-process recovery matrix
 * (`operator/test/daemon/native-recovery-matrix.test.ts`), which injects chain facts as constants.
 * Here a broadcast is a real transaction and a recovery reads the real receipt and the node's real
 * `finalized` tag back. Anvil implements genuine finality semantics -- `finalized` trails `latest`
 * by 64 blocks -- so "execution starts only after canonical finality" is exercised, not asserted.
 *
 * The drill issues no call to the pinned BASE_SEPOLIA_TODAY contracts. It carries each operation's
 * digest as transaction calldata, because what a restart must reconcile is transaction identity,
 * receipt, replacement, and finality -- none of which needs a contract to be real.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseGwei,
  type Hex,
} from 'viem';
import { baseSepolia } from 'viem/chains';

/** Anvil's `finalized` tag trails `latest` by this many blocks. */
export const ANVIL_FINALITY_DEPTH = 64;

/** Automine includes a transaction in milliseconds; past this the node is not mining at all. */
const INCLUSION_TIMEOUT_MS = 30_000;

/**
 * Every drill transaction names its own fees. Left out, the node fills them from its current base
 * fee, which moves with the number of blocks mined and, on Anvil 1.10 and later with a Base chain
 * id, with the gas its per-block system deposits use. The fee is signed into the transaction, so a
 * node-chosen one gives the same operation a different hash on each run. The cap only has to stay
 * above any base fee the drill meets, on a fork included.
 */
const DRILL_FEES = {
  maxFeePerGas: parseGwei('100'),
  maxPriorityFeePerGas: parseGwei('1'),
} as const;

export interface DrillTransaction {
  readonly hash: `0x${string}`;
  readonly blockHash: `0x${string}`;
  readonly blockNumber: bigint;
}

export type DrillCanonicalRead =
  | { readonly kind: 'absent'; readonly checkedAtBlock: bigint }
  | ({ readonly kind: 'mined'; readonly finalized: boolean } & DrillTransaction);

export interface DrillChain {
  /**
   * Broadcast a real transaction carrying `digest` as calldata and return its hash once a block
   * includes it, so a canonical read that follows always sees it.
   */
  broadcast(digest: string): Promise<`0x${string}`>;
  /**
   * Reconcile canonical history for one operation: every transaction the drill sender broadcast
   * carrying `digest` as calldata, oldest first. A restarted process finds its lost broadcast this
   * way rather than being handed the hash, and a second entry is a real on-chain duplicate.
   */
  findByDigest(digest: string): Promise<readonly DrillTransaction[]>;
  /** Mine until `hash`'s block is finalized; the node's own tag decides, not a counter here. */
  awaitFinalized(hash: `0x${string}`): Promise<DrillTransaction>;
  /** Confirmed transaction count for the drill sender — the nonce history a posting recovery reads. */
  senderNonce(): Promise<number>;
  /** Current canonical head, for a reconciliation that must report where it looked. */
  latestBlock(): Promise<bigint>;
}

function digestToCalldata(digest: string): Hex {
  return `0x${Buffer.from(digest, 'utf8').toString('hex')}`;
}

/**
 * Wire a `DrillChain` to a running Anvil at `rpcUrl`. The node must report chain id 84532: the
 * native vertical refuses any other chain, and a drill on the wrong chain would prove nothing.
 */
export async function createAnvilDrillChain(rpcUrl: string): Promise<DrillChain> {
  // Client types are inferred deliberately: the portal-linked workspace resolves more than one
  // copy of viem's types, and an explicit annotation binds this file to whichever copy it names.
  //
  // `cacheTime: 0` is load-bearing. viem caches the block height for 4s by default, and the drill
  // broadcasts and then immediately rescans canonical history — with the default a scan issued
  // seconds after a broadcast walks up to a stale head and reports the transaction absent, which
  // reads exactly like a lost operation.
  const publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(rpcUrl),
    cacheTime: 0,
  });
  const chainId = await publicClient.getChainId();
  if (chainId !== baseSepolia.id) {
    throw new Error(`restart drill requires an Anvil reporting chain id ${baseSepolia.id}, got ${chainId}`);
  }
  // On a fork, blocks below the fork point live on the remote chain: scanning into them would be
  // both pointless (the drill wrote none of them) and ruinously slow. The floor is the first block
  // this node produced itself, and it is read from the node rather than passed in, so every role
  // host derives the same floor without the driver having to thread it through.
  const nodeInfo = await publicClient.request({
    method: 'anvil_nodeInfo' as never,
    params: [] as never,
  }) as { forkConfig?: { forkBlockNumber?: number | string | null } };
  const forkBlock = nodeInfo.forkConfig?.forkBlockNumber;
  const scanFloor = forkBlock === undefined || forkBlock === null ? 0n : BigInt(forkBlock) + 1n;

  // Custody stays on the node. Anvil's development accounts are unlocked, so the drill signs
  // through `eth_sendTransaction` and carries no private key of its own — nothing key-shaped ends
  // up in the operator package this module compiles into. Signing is still deterministic, so with
  // `DRILL_FEES` two lanes broadcasting the same operation produce the same transaction hash.
  const walletClient = createWalletClient({ chain: baseSepolia, transport: http(rpcUrl) });
  const accounts = await walletClient.getAddresses();
  const sender = accounts[0];
  const sink = accounts[1] ?? accounts[0];
  if (sender === undefined || sink === undefined) {
    throw new Error('restart drill requires an Anvil exposing its unlocked development accounts');
  }

  const testClient = createTestClient({ chain: baseSepolia, mode: 'anvil', transport: http(rpcUrl) });
  const mine = (blocks: number): Promise<void> => testClient.mine({ blocks });

  const readHash = async (hash: `0x${string}`): Promise<DrillCanonicalRead> => {
    const latest = await publicClient.getBlockNumber();
    let receipt;
    try {
      receipt = await publicClient.getTransactionReceipt({ hash });
    } catch {
      return { kind: 'absent', checkedAtBlock: latest };
    }
    if (receipt.status !== 'success') return { kind: 'absent', checkedAtBlock: latest };
    const finalizedBlock = await publicClient.getBlock({ blockTag: 'finalized' });
    return {
      kind: 'mined',
      hash,
      blockHash: receipt.blockHash,
      blockNumber: receipt.blockNumber,
      finalized: receipt.blockNumber <= finalizedBlock.number,
    };
  };

  return {
    async broadcast(digest) {
      const hash = await walletClient.sendTransaction({
        account: sender,
        chain: baseSepolia,
        to: sink,
        value: 0n,
        data: digestToCalldata(digest),
        ...DRILL_FEES,
      });
      // Anvil answers `eth_sendTransaction` from the pool and mines on a separate task. Returning
      // at the answer lets the next read race that block: the claim lane then reads "absent" and
      // reads again, and `awaitFinalized` mines one block more or fewer. The receipt is polled
      // directly because viem's `waitForTransactionReceipt` re-checks only on a new block, and an
      // automining node produces no further block to wake it if it misses this one.
      const deadline = Date.now() + INCLUSION_TIMEOUT_MS;
      while ((await readHash(hash)).kind !== 'mined') {
        if (Date.now() > deadline) {
          throw new Error(`restart drill transaction ${hash} was not mined within ${INCLUSION_TIMEOUT_MS}ms`);
        }
        await sleep(10);
      }
      return hash;
    },
    async findByDigest(digest) {
      const calldata = digestToCalldata(digest).toLowerCase();
      const latest = await publicClient.getBlockNumber();
      const found: DrillTransaction[] = [];
      // Anvil mines one transaction per block here, and the drill's chains are tens of blocks
      // long, so an exhaustive scan is both cheap and exact — no log filter to get wrong.
      for (let height = scanFloor; height <= latest; height += 1n) {
        const block = await publicClient.getBlock({ blockNumber: height, includeTransactions: true });
        for (const transaction of block.transactions) {
          if (typeof transaction === 'string') continue;
          if (transaction.from.toLowerCase() !== sender.toLowerCase()) continue;
          if ((transaction.input ?? '0x').toLowerCase() !== calldata) continue;
          found.push({
            hash: transaction.hash,
            blockHash: block.hash as `0x${string}`,
            blockNumber: block.number as bigint,
          });
        }
      }
      return found;
    },
    async awaitFinalized(hash) {
      // Advance past Anvil's finality depth only when the node does not already consider the
      // transaction final. Mining unconditionally would grow the chain on every reconciliation
      // read and make the canonical-history scan quadratic across a drill.
      const current = await readHash(hash);
      if (current.kind === 'mined' && current.finalized) {
        return { hash, blockHash: current.blockHash, blockNumber: current.blockNumber };
      }
      await mine(ANVIL_FINALITY_DEPTH + 1);
      const read = await readHash(hash);
      if (read.kind !== 'mined') {
        throw new Error(`restart drill transaction ${hash} is not mined and cannot finalize`);
      }
      if (!read.finalized) {
        throw new Error(`restart drill transaction ${hash} did not reach the node's finalized tag`);
      }
      return { hash, blockHash: read.blockHash, blockNumber: read.blockNumber };
    },
    async senderNonce() {
      return publicClient.getTransactionCount({ address: sender, blockTag: 'latest' });
    },
    async latestBlock() {
      return publicClient.getBlockNumber();
    },
  };
}
