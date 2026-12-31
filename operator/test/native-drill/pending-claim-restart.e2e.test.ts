/**
 * A restart while the claim transaction is sent and not mined yet (#5466, #5501).
 *
 * The six checkpoints in `restart-drill.e2e.test.ts` kill a process whose transaction is already in
 * a block, and they replace the broadcast port. This case stops the node from mining, kills the
 * process with its claim in the mempool, restarts it against the same state directory, and only
 * then lets the node mine. The coordinator, the claim reader and the broadcast port are the
 * production ones (see `pending-claim-host.ts`).
 *
 * What is not production: the node is a local Anvil, the Mech and Mech Marketplace are the
 * committed snapshot's stubs, admission is scripted, and the process under test is a host for the
 * claim coordinator rather than the whole daemon.
 *
 * Runs in the drill lane only: `yarn drill:native-restart:verify`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { JINN_ROUTER_V3_ABI } from '@jinn-network/marketplace-binding';
import Database from 'better-sqlite3';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  http,
  numberToHex,
  pad,
  parseAbi,
  parseEther,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { baseSepolia } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import {
  SAFE_PROXY_FACTORY_ABI,
  SAFE_PROXY_FACTORY_ADDRESS,
} from '../../src/adapters/mech/types.js';
import { deriveMasterAddress, encryptMnemonic } from '../../src/earning/wallet.js';
import { allocateAnvilPort } from '../_support/chain/port-allocator.js';
import {
  RESULT_MARKER,
  type PendingClaimHostResult,
  type PendingClaimHostSpec,
} from './pending-claim-host.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OPERATOR_DIR = dirname(dirname(HERE));
const HOST = join(HERE, 'pending-claim-host.ts');
const SNAPSHOT = join(OPERATOR_DIR, 'test/_support/fixtures/anvil-base-v3-state');

/** Anvil's published development mnemonic. Its accounts hold nothing outside a local node. */
const DEV_MNEMONIC = 'test test test test test test test test test test test junk';
const PASSWORD = 'pending-claim-drill';
const SAFE_SINGLETON: Address = '0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552';
const SAFE_SETUP_ABI = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
]);
/** `MockTaskMechWithDelivery.operator`, the Mech's third storage slot. */
const MECH_OPERATOR_SLOT = 2;

/**
 * How long the claim stays unmined after the recovery first looks for it. The killed process still
 * holds the venue's sender lock, so a recovery that broadcasts has to wait out that lease first.
 * The lease is cut from a minute to `LEASE_LEFT_MS` at that first look, to keep the wait short.
 */
const LEASE_LEFT_MS = 8_000;
const MINED_DURING_LEASE_MS = 2_000;
const MINED_AFTER_LEASE_MS = LEASE_LEFT_MS + 5_000;

/** Undone in reverse order when the case ends, whether it passed or not. */
type OnFinished = (cleanup: () => Promise<void> | void) => void;

async function rpc<T>(url: string, method: string, params: readonly unknown[] = []): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json() as { result?: T; error?: { message: string } };
  if (body.error !== undefined) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

async function waitFor(what: string, ready: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function killed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  child.kill('SIGKILL');
  await exited;
}

/** A blank local Anvil. It mines from block 0, which the claim reader's block search needs. */
async function startAnvil(onFinished: OnFinished): Promise<string> {
  const port = await allocateAnvilPort();
  const child = spawn('anvil', ['--port', String(port), '--silent', '--chain-id', '84532'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let spawnError: Error | undefined;
  child.on('error', (error) => { spawnError = error; });
  onFinished(() => (spawnError === undefined ? killed(child) : undefined));
  const url = `http://127.0.0.1:${port}`;
  await waitFor('anvil', async () => {
    if (spawnError !== undefined) throw spawnError;
    if (child.exitCode !== null) throw new Error('anvil exited before becoming ready');
    return rpc(url, 'eth_chainId').then(() => true, () => false);
  });
  return url;
}

/** Copy the committed V3 contracts onto the node, mint the solver's Safe, and post one task. */
async function deployMarketplace(node: string, owner: Address) {
  const addresses = JSON.parse(readFileSync(join(SNAPSHOT, 'addresses.json'), 'utf8')) as
    Record<'coordinator' | 'marketplace' | 'activityChecker' | 'router' | 'mockMech', Address>;
  const { accounts } = JSON.parse(readFileSync(join(SNAPSHOT, 'state.json'), 'utf8')) as {
    accounts: Record<string, { code: Hex; storage: Record<Hex, Hex> }>;
  };
  for (const address of [
    addresses.coordinator, addresses.marketplace, addresses.activityChecker, addresses.router,
    addresses.mockMech, SAFE_SINGLETON, SAFE_PROXY_FACTORY_ADDRESS,
  ]) {
    const account = accounts[address.toLowerCase()];
    if (account === undefined) throw new Error(`the committed snapshot has no account ${address}`);
    await rpc(node, 'anvil_setCode', [address, account.code]);
    for (const [slot, value] of Object.entries(account.storage)) {
      await rpc(node, 'anvil_setStorageAt', [address, slot, value]);
    }
  }

  const publicClient = createPublicClient({ chain: baseSepolia, transport: http(node), pollingInterval: 50 });
  const wallet = createWalletClient({ chain: baseSepolia, transport: http(node) });
  // Setup is sent by a second account, so the solver's key signs nothing but its own claim.
  const requester = (await wallet.getAddresses()).find((address) => address !== owner)!;

  const minted = await publicClient.waitForTransactionReceipt({
    hash: await wallet.writeContract({
      account: requester,
      address: SAFE_PROXY_FACTORY_ADDRESS,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: 'createProxyWithNonce',
      args: [SAFE_SINGLETON, encodeFunctionData({
        abi: SAFE_SETUP_ABI,
        functionName: 'setup',
        args: [[owner], 1n, zeroAddress, '0x', zeroAddress, zeroAddress, 0n, zeroAddress],
      }), 0n],
    } as never),
  });
  const creation = minted.logs.find((log) => log.address.toLowerCase() === SAFE_PROXY_FACTORY_ADDRESS.toLowerCase());
  if (creation === undefined) throw new Error('the Safe factory emitted no ProxyCreation');
  // Safe 1.3.0 leaves both event arguments unindexed: the proxy is the first data word.
  const safe = `0x${creation.data.slice(26, 66)}` as Address;
  await rpc(node, 'anvil_setStorageAt', [addresses.mockMech, numberToHex(MECH_OPERATOR_SLOT, { size: 32 }), pad(safe)]);

  // Two claim slots: the contract then accepts a repeated claim, so nothing on chain hides one.
  const rate = parseEther('0.0001');
  const posted = await publicClient.waitForTransactionReceipt({
    hash: await wallet.writeContract({
      account: requester,
      address: addresses.router,
      abi: JINN_ROUTER_V3_ABI,
      functionName: 'createTask',
      args: [`0x${'1'.repeat(64)}`, `0x${'2'.repeat(64)}`, { maxClaims: 2, allowSolverSelfEvaluation: false }, rate, rate, 60n],
      value: rate * 4n,
    } as never),
  });
  const created = posted.logs
    .filter((log) => log.address.toLowerCase() === addresses.router.toLowerCase())
    .map((log) => decodeEventLog({ abi: JINN_ROUTER_V3_ABI, data: log.data, topics: log.topics }))
    .find(({ eventName }) => eventName === 'TaskCreated');
  const { taskId } = created!.args as unknown as { taskId: bigint };
  return { addresses, publicClient, safe, taskId };
}

/** Which answer the solver never receives. The kill lands while it is waiting for it. */
type HeldAnswer = 'eth_sendRawTransaction' | 'eth_getTransactionReceipt';

/**
 * A pass-through in front of the node. It lets the parent stop the solver at an exact point
 * without touching the solver's code: the request reaches the node, its answer never comes back.
 */
async function startProxy(node: string, poolHidden: boolean, onFinished: OnFinished) {
  const seen: string[] = [];
  const sent: Hex[] = [];
  const control: { hold?: HeldAnswer; held: boolean } = { held: false };
  const server: Server = createServer((request, response) => {
    void (async () => {
      let raw = '';
      for await (const chunk of request) raw += String(chunk);
      const call = JSON.parse(raw) as { id: number; method: string; params?: unknown[] };
      const { method } = call;
      seen.push(method);
      // Gas is where Anvil hides this case. Asked without a block, geth and reth estimate on the
      // latest block; Anvil estimates on top of its mempool, so it refuses a second send that those
      // nodes let through. Name the block, and decline `eth_fillTransaction`, which has the same
      // difference and no block to name; viem then falls back to `eth_estimateGas`.
      if (method === 'eth_fillTransaction') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'method not found' },
        }));
        return;
      }
      if (method === 'eth_estimateGas' && call.params?.length === 1) {
        raw = JSON.stringify({ ...call, params: [...call.params, 'latest'] });
      }
      // Public Base endpoints answer `pending` from the block being built, which a transaction
      // that is still queued is not in.
      if (poolHidden && method === 'eth_getTransactionCount') {
        raw = JSON.stringify({ ...call, params: [call.params![0], 'latest'] });
      }
      const answer = await (await fetch(node, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
      })).text();
      if (method === 'eth_sendRawTransaction') {
        const { result } = JSON.parse(answer) as { result?: Hex };
        if (result !== undefined) sent.push(result);
      }
      if (method === control.hold) {
        control.held = true;
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(answer);
    })().catch(() => response.destroy());
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  onFinished(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, sent, control };
}

function startHost(workspace: string, spec: PendingClaimHostSpec, onFinished: OnFinished) {
  const specPath = join(workspace, `${spec.mode}.json`);
  writeFileSync(specPath, JSON.stringify(spec), 'utf8');
  const child = spawn(process.execPath, ['--import', 'tsx', HOST, specPath], {
    cwd: OPERATOR_DIR, stdio: ['ignore', 'pipe', 'pipe'],
  });
  onFinished(() => killed(child));
  const output = { text: '' };
  child.stdout.on('data', (chunk: Buffer) => { output.text += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { output.text += chunk.toString('utf8'); });
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  return { child, output, running };
}

describe('a solver restarted while its claim transaction is still pending', () => {
  // Concurrent because each case spends most of its time waiting out the sender lock's lease.
  it.concurrent.for<{
    readonly killed: string; readonly hold: HeldAnswer; readonly mined: string; readonly pendingMs: number;
    readonly poolHidden?: true; readonly unrecorded?: true;
  }>([
    { killed: 'while sending', hold: 'eth_sendRawTransaction', mined: 'during', pendingMs: MINED_DURING_LEASE_MS },
    { killed: 'while sending', hold: 'eth_sendRawTransaction', mined: 'after', pendingMs: MINED_AFTER_LEASE_MS },
    // The ledger alone knows of the claim.
    { killed: 'while awaiting the receipt', hold: 'eth_getTransactionReceipt', mined: 'during', pendingMs: MINED_DURING_LEASE_MS, poolHidden: true },
    { killed: 'while awaiting the receipt', hold: 'eth_getTransactionReceipt', mined: 'after', pendingMs: MINED_AFTER_LEASE_MS, poolHidden: true },
    // The chain alone knows of it, as when an older version died before it wrote the hash down.
    { killed: 'without a ledger row', hold: 'eth_sendRawTransaction', mined: 'during', pendingMs: MINED_DURING_LEASE_MS, unrecorded: true },
    { killed: 'without a ledger row', hold: 'eth_sendRawTransaction', mined: 'after', pendingMs: MINED_AFTER_LEASE_MS, unrecorded: true },
  ])('puts one claim on chain: killed $killed, mined $mined the lock lease', { timeout: 240_000 }, async ({ hold, pendingMs, poolHidden, unrecorded }, { onTestFinished }) => {
    const workspace = mkdtempSync(join(tmpdir(), 'jinn-pending-claim-'));
    onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
    const stateDir = join(workspace, 'state');
    mkdirSync(stateDir);
    const owner = deriveMasterAddress(DEV_MNEMONIC) as Address;
    const keystorePath = join(workspace, 'keystore.json');
    writeFileSync(keystorePath, await encryptMnemonic(DEV_MNEMONIC, PASSWORD), 'utf8');

    const node = await startAnvil(onTestFinished);
    const { addresses, publicClient, safe, taskId } = await deployMarketplace(node, owner);
    const proxy = await startProxy(node, poolHidden === true, onTestFinished);
    const minedFromOwner = (): Promise<number> => (
      publicClient.getTransactionCount({ address: owner, blockTag: 'latest' })
    );
    const spec = (mode: PendingClaimHostSpec['mode']): PendingClaimHostSpec => ({
      mode,
      taskId: taskId.toString(),
      password: PASSWORD,
      infrastructure: {
        network: 'testnet',
        rpcUrl: proxy.url,
        role: 'solver',
        safeAddress: safe,
        marketplaceAgentAddress: addresses.mockMech,
        evmCustody: { keystorePath, expectedOwnerAddress: owner, accountIndex: 0 },
        publicBaseUrl: 'https://solver.example.invalid',
        recordSources: [],
        publicListen: { host: '127.0.0.1', port: 1 },
        ipfs: { apiUrl: 'https://ipfs.example.invalid' },
        chain: {
          chainId: 84532,
          generation: 'today',
          contracts: {
            taskCoordinator: addresses.coordinator,
            jinnRouter: addresses.router,
            mechMarketplace: addresses.marketplace,
            activityChecker: addresses.activityChecker,
          },
        },
        transactionCaps: {
          createTaskMaxWei: '1',
          claimMaxWei: parseEther('1').toString(),
          solutionSettlementMaxWei: '1',
          evaluationClaimMaxWei: '1',
          verdictSettlementMaxWei: '1',
          escrowMaxWei: '1',
        },
        stateDir,
        finality: { confirmations: 1 },
      },
    });

    await rpc(node, 'evm_setAutomine', [false]);
    proxy.control.hold = hold;
    const crashed = startHost(workspace, spec('crash'), onTestFinished);
    await waitFor('the claim to be sent', () => {
      if (!crashed.running()) throw new Error(`the crash run ended early:\n${crashed.output.text}`);
      return proxy.control.held;
    });
    await killed(crashed.child);
    const [claim] = proxy.sent;
    expect(proxy.sent).toHaveLength(1);
    expect(await rpc(node, 'txpool_status')).toMatchObject({ pending: '0x1' });
    const venueState = new Database(join(stateDir, 'venue.sqlite'), { timeout: 5_000 });
    onTestFinished(() => { venueState.close(); });
    if (unrecorded === true) expect(venueState.prepare('DELETE FROM tx_submissions').run().changes).toBe(1);

    proxy.control.hold = undefined;
    proxy.seen.length = 0;
    const recovery = startHost(workspace, spec('resume'), onTestFinished);
    await waitFor('the recovery to read the chain for its claim', () => {
      if (!recovery.running()) throw new Error(`the recovery ended early:\n${recovery.output.text}`);
      return proxy.seen.includes('eth_getLogs');
    });
    expect(venueState.prepare('UPDATE broadcast_locks SET expires_at_ms = ?').run(Date.now() + LEASE_LEFT_MS).changes)
      .toBe(1);
    await sleep(pendingMs);
    expect(await minedFromOwner(), 'the claim must still be unmined here').toBe(0);

    await rpc(node, 'evm_setAutomine', [true]);
    while (recovery.running()) {
      // Every pass adds blocks, so whatever the recovery sent is included and becomes final.
      await rpc(node, 'anvil_mine', ['0x10']);
      await sleep(250);
    }

    const claims = await publicClient.getContractEvents({
      address: addresses.router, abi: JINN_ROUTER_V3_ABI, eventName: 'TaskAttemptCreated',
      args: { taskId }, fromBlock: 0n, toBlock: 'latest',
    });
    const receipt = await publicClient.getTransactionReceipt({ hash: claim! }).catch(() => undefined);
    expect({
      transactionsFromSolver: await minedFromOwner(),
      originalTransaction: receipt?.status ?? 'not on chain',
      claims: claims.map(({ transactionHash }) => transactionHash),
    }, recovery.output.text).toEqual({
      transactionsFromSolver: 1,
      originalTransaction: 'success',
      claims: [claim],
    });

    const line = recovery.output.text.split('\n').find((text) => text.startsWith(RESULT_MARKER));
    expect(line, recovery.output.text).toBeDefined();
    expect(JSON.parse(line!.slice(RESULT_MARKER.length)) as PendingClaimHostResult).toEqual({
      engagements: ['claim-finalized'],
      operations: [{ status: 'finalized', txHash: claim }],
    });
  });
});
