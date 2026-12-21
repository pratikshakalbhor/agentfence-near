// Offline unit, migration, CAS, and real multi-process tests for
// SqlitePaymentIntentStore (Phase 3B.1 F02, F03, F04, F06).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KeyPair } from 'near-api-js';
import {
  AgentFence,
  SqlitePaymentIntentStore,
  U64_MAX,
  buildUnsignedEvmTx,
  buildIntentParamsHash,
  makeIntentScopeKey,
} from '../src/index.js';

const DEST = 'evm:0x1111111111111111111111111111111111111111';
const OTHER_DEST = 'evm:0x2222222222222222222222222222222222222222';
const DERIVED = '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57' as const;
const EVM_LOCK = `evm_sender:11155111|${DERIVED.toLowerCase()}`;

let tmpDir: string;
let dbPath: string;
let store: SqlitePaymentIntentStore;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'agentfence-intents-'));
  dbPath = join(tmpDir, 'payment-intents.sqlite');
  store = new SqlitePaymentIntentStore(dbPath);
});

afterEach(() => {
  try {
    store.close();
  } catch {
    // Already closed in restart/corruption tests.
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

function createIntent(intentId: string, clientRequestId: string, destination = DEST, amountWei = '1000') {
  return store.createOrLoadPrepared({
    network: 'testnet',
    contractAccount: 'contract.testnet',
    agentAccount: 'agent.testnet',
    intentId,
    clientRequestId,
    destination,
    amountWei,
    chainId: 11155111,
  });
}

function runChild(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += String(c)));
    child.stderr.on('data', (c) => (stderr += String(c)));
    child.on('close', (code) => res({ code, stdout, stderr }));
  });
}

describe('SqlitePaymentIntentStore (Phase 3B.1)', () => {
  it('deduplicates identical intentId and rejects conflicting parameters', () => {
    const first = createIntent('invoice:100', 'req-100');
    expect(first.created).toBe(true);
    expect(first.record.state).toBe('Prepared');
    expect(first.record.version).toBe(0);

    const dup = createIntent('invoice:100', 'req-100');
    expect(dup.created).toBe(false);
    expect(dup.record.scopeKey).toBe(first.record.scopeKey);

    expect(() => createIntent('invoice:100', 'req-100', DEST, '9999')).toThrowError(/conflicting payment parameters/);
    expect(() => createIntent('invoice:100', 'req-100', OTHER_DEST, '1000')).toThrowError(/conflicting payment parameters/);
  });

  it('allows different legitimate intents with identical amount and destination', () => {
    const a = createIntent('invoice:2026-w1', 'req-w1', DEST, '5000');
    const b = createIntent('invoice:2026-w2', 'req-w2', DEST, '5000');
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.record.scopeKey).not.toBe(b.record.scopeKey);
  });

  it('allocates strictly monotonic NEAR access-key nonces and rejects u64::MAX overflow', () => {
    const pk = KeyPair.fromRandom('ed25519').getPublicKey().toString();
    const n1 = store.allocateNearKeyNonce('testnet', 'agent.testnet', pk, 10n);
    const n2 = store.allocateNearKeyNonce('testnet', 'agent.testnet', pk, 10n);
    const n3 = store.allocateNearKeyNonce('testnet', 'agent.testnet', pk, 5n);
    expect([n1, n2, n3]).toEqual([11n, 12n, 13n]);

    // External tx bumped chain nonce past local counter => picks max(chain, stored) + 1.
    const n4 = store.allocateNearKeyNonce('testnet', 'agent.testnet', pk, 50n);
    expect(n4).toBe(51n);

    // u64::MAX overflow rejected!
    expect(() => store.allocateNearKeyNonce('testnet', 'agent.testnet', pk, U64_MAX)).toThrowError(/u64 bounds/);
  });

  it('F02: enforces atomic dual-scope locks across evm_sender AND near_key with zero partial lock on conflict', () => {
    const a = createIntent('inv:lock-a', 'req-lock-a').record;
    const b = createIntent('inv:lock-b', 'req-lock-b').record;
    const c = createIntent('inv:lock-c', 'req-lock-c').record;
    const d = createIntent('inv:lock-d', 'req-lock-d').record;

    const acqA = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK, 'near_key:testnet|agent.testnet|pk1'],
      evmSenderScope: EVM_LOCK,
      nearKeyScope: 'near_key:testnet|agent.testnet|pk1',
    });
    expect(store.getExecutionLocks(a.scopeKey)).toHaveLength(2);

    // 1. Different intent & DIFFERENT NEAR key controlling SAME Ethereum sender => BLOCKED, ZERO partial lock!
    expect(() =>
      store.acquireExecutionLock({
        scopeKey: b.scopeKey,
        expectedVersion: b.version,
        lockScopes: [EVM_LOCK, 'near_key:testnet|agent.testnet|pk2'],
        evmSenderScope: EVM_LOCK,
        nearKeyScope: 'near_key:testnet|agent.testnet|pk2',
      }),
    ).toThrowError(/single-flight blocked/);
    expect(store.getExecutionLocks(b.scopeKey)).toEqual([]);

    // 2. Different intent & DIFFERENT Ethereum sender sharing SAME NEAR key => BLOCKED, ZERO partial lock!
    const otherEvmLock = 'evm_sender:11155111|0x9999999999999999999999999999999999999999';
    expect(() =>
      store.acquireExecutionLock({
        scopeKey: c.scopeKey,
        expectedVersion: c.version,
        lockScopes: [otherEvmLock, 'near_key:testnet|agent.testnet|pk1'],
        evmSenderScope: otherEvmLock,
        nearKeyScope: 'near_key:testnet|agent.testnet|pk1',
      }),
    ).toThrowError(/single-flight blocked/);
    expect(store.getExecutionLocks(c.scopeKey)).toEqual([]);

    // Even when A transitions to Ambiguous, BOTH locks stay HELD!
    const signedA = store.markSignedLocal({
      scopeKey: a.scopeKey,
      expectedVersion: acqA.record.version,
      ownerToken: acqA.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      nearPublicKey: 'pk1',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-lock-a',
      nearKeyScope: 'near_key:testnet|agent.testnet|pk1',
    });
    const subA = store.markSubmitting({
      scopeKey: a.scopeKey,
      expectedVersion: signedA.record.version,
      ownerToken: acqA.ownerToken,
      attemptId: signedA.attempt.attemptId,
    });
    const ambA = store.markAmbiguous({
      scopeKey: a.scopeKey,
      expectedVersion: subA.version,
      ownerToken: acqA.ownerToken,
      lastError: 'timeout',
      attemptId: signedA.attempt.attemptId,
    });

    expect(store.getExecutionLocks(a.scopeKey).map((l) => l.state)).toEqual(['ambiguous', 'ambiguous']);
    expect(() =>
      store.acquireExecutionLock({
        scopeKey: b.scopeKey,
        expectedVersion: b.version,
        lockScopes: [EVM_LOCK, 'near_key:testnet|agent.testnet|pk2'],
        evmSenderScope: EVM_LOCK,
      }),
    ).toThrowError(/ambiguous/);
    expect(store.getExecutionLocks(b.scopeKey)).toEqual([]);

    // Definitive terminal state (FinalizedSigned) releases BOTH locks safely!
    store.markFinalizedSigned({
      scopeKey: a.scopeKey,
      expectedVersion: ambA.version,
      ownerToken: acqA.ownerToken,
      contractDecision: 'Allowed',
      contractStatus: 'Signed',
      nearFinality: 'succeeded',
      attemptId: signedA.attempt.attemptId,
    });
    expect(store.getExecutionLocks(a.scopeKey)).toEqual([]);

    // Subsequent intent D can now acquire BOTH locks cleanly.
    const acqD = store.acquireExecutionLock({
      scopeKey: d.scopeKey,
      expectedVersion: d.version,
      lockScopes: [EVM_LOCK, 'near_key:testnet|agent.testnet|pk1'],
      evmSenderScope: EVM_LOCK,
      nearKeyScope: 'near_key:testnet|agent.testnet|pk1',
    });
    expect(store.getExecutionLocks(d.scopeKey)).toHaveLength(2);
    expect(acqD.ownerToken).toBeTruthy();
  });

  it('F02/F03: deterministic-barrier two-child-process concurrency (acquire, read, reconcile)', async () => {
    const a = createIntent('inv:2proc', 'req-2proc').record;
    const workerScript = join(tmpDir, 'worker.mjs');
    const storeDist = resolve(process.cwd(), 'dist', 'intent-store.js').replace(/\\/g, '/');
    writeFileSync(
      workerScript,
      `import { existsSync, writeFileSync } from 'node:fs';
       import { SqlitePaymentIntentStore } from 'file:///${storeDist}';
       const [dbPath, scopeKey, lockScope, mode, myReady, peerReady, targetVersion] = process.argv.slice(2);
       const s = new SqlitePaymentIntentStore(dbPath);
       function waitForPeer() {
         writeFileSync(myReady, 'ready');
         const deadline = Date.now() + 5000;
         while (!existsSync(peerReady)) {
           if (Date.now() > deadline) throw new Error('barrier timeout');
         }
       }
       try {
         if (mode === 'acquire') {
           const rec = s.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:2proc');
           waitForPeer();
           const out = s.acquireExecutionLock({ scopeKey, expectedVersion: rec.version, lockScopes: [lockScope] });
           console.log('WON:' + out.ownerToken);
         } else if (mode === 'read') {
           const rec = s.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:2proc');
           console.log('STATE:' + rec.state);
         } else if (mode === 'reconcile') {
           const ver = Number(targetVersion);
           waitForPeer();
           const out = s.reconcileUpdate({
             scopeKey,
             expectedVersion: ver,
             state: 'FinalizedSigned',
             contractDecision: 'Allowed',
             contractStatus: 'Signed',
             nearFinality: 'succeeded',
             releaseLocksIfTerminal: true,
           });
           console.log('RECONCILED:' + out.version);
         }
       } catch (e) {
         console.log('BLOCKED:' + (e instanceof Error ? e.message : String(e)));
       } finally {
         s.close();
       }`,
    );

    const readyA = join(tmpDir, 'acq-a.ready');
    const readyB = join(tmpDir, 'acq-b.ready');
    const [r1, r2] = await Promise.all([
      runChild(workerScript, [dbPath, a.scopeKey, EVM_LOCK, 'acquire', readyA, readyB]),
      runChild(workerScript, [dbPath, a.scopeKey, EVM_LOCK, 'acquire', readyB, readyA]),
    ]);
    const outputs = [r1.stdout.trim(), r2.stdout.trim()];
    const winners = outputs.filter((o) => o.startsWith('WON:'));
    const blocked = outputs.filter((o) => o.startsWith('BLOCKED:'));
    expect(winners).toHaveLength(1);
    expect(blocked).toHaveLength(1);

    // Move to Submitting, then have Process B open DB and read state => MUST remain Submitting!
    const winToken = winners[0]!.slice('WON:'.length);
    const cur = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:2proc')!;
    const signed = store.markSignedLocal({
      scopeKey: a.scopeKey,
      expectedVersion: cur.version,
      ownerToken: winToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-2proc-1',
      nearKeyScope: 'near_key:testnet|agent.testnet|pk',
    });
    const submitting = store.markSubmitting({
      scopeKey: a.scopeKey,
      expectedVersion: signed.record.version,
      ownerToken: winToken,
      attemptId: signed.attempt.attemptId,
    });
    const reader = await runChild(workerScript, [dbPath, a.scopeKey, EVM_LOCK, 'read']);
    expect(reader.stdout.trim()).toBe('STATE:Submitting');

    // Deterministic DB write failure after submission (stale version) keeps Submitting + nearTxHash intact!
    expect(() =>
      store.markAmbiguous({
        scopeKey: a.scopeKey,
        expectedVersion: submitting.version - 1,
        ownerToken: winToken,
        lastError: 'post-submit DB failure',
      }),
    ).toThrowError(/stale write rejected/);
    const stillSubmitting = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:2proc')!;
    expect(stillSubmitting.state).toBe('Submitting');
    expect(stillSubmitting.nearTxHash).toBe('tx-2proc-1');

    // Concurrent reconciliation from two processes with barrier => exactly 1 CAS winner!
    const amb = store.markAmbiguous({
      scopeKey: a.scopeKey,
      expectedVersion: stillSubmitting.version,
      ownerToken: winToken,
      lastError: 'timeout',
      attemptId: signed.attempt.attemptId,
    });
    const recReadyA = join(tmpDir, 'rec-a.ready');
    const recReadyB = join(tmpDir, 'rec-b.ready');
    const [rc1, rc2] = await Promise.all([
      runChild(workerScript, [dbPath, a.scopeKey, EVM_LOCK, 'reconcile', recReadyA, recReadyB, String(amb.version)]),
      runChild(workerScript, [dbPath, a.scopeKey, EVM_LOCK, 'reconcile', recReadyB, recReadyA, String(amb.version)]),
    ]);
    const recOuts = [rc1.stdout.trim(), rc2.stdout.trim()];
    expect(recOuts.filter((o) => o.startsWith('RECONCILED:'))).toHaveLength(1);
    expect(recOuts.filter((o) => o.startsWith('BLOCKED:') && o.includes('stale write'))).toHaveLength(1);
  });

  it('F03: crash recovery preserves state for Prepared, SignedLocal, and Submitting without auto-recovery', () => {
    // Before signing (Prepared): stays Prepared with null nearTxHash.
    const pre = createIntent('inv:crash-prep', 'req-crash-prep').record;
    // After signing (SignedLocal): retains nearTxHash.
    const postSign = createIntent('inv:crash-sign', 'req-crash-sign').record;
    const acqSign = store.acquireExecutionLock({
      scopeKey: postSign.scopeKey,
      expectedVersion: postSign.version,
      lockScopes: [EVM_LOCK],
    });
    store.markSignedLocal({
      scopeKey: postSign.scopeKey,
      expectedVersion: acqSign.record.version,
      ownerToken: acqSign.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: postSign.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-crash-sign',
      nearKeyScope: 'nk',
    });

    // Reopen simulates process restart: neither row may be auto-mutated!
    store.close();
    store = new SqlitePaymentIntentStore(dbPath);
    const rePre = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', pre.intentId)!;
    expect(rePre.state).toBe('Prepared');
    expect(rePre.nearTxHash).toBeNull();
    const reSign = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', postSign.intentId)!;
    expect(reSign.state).toBe('SignedLocal');
    expect(reSign.nearTxHash).toBe('tx-crash-sign');
    // Explicit recovery moves SignedLocal -> Ambiguous while keeping lock held.
    const recovered = store.recoverInterruptedSubmission(reSign.scopeKey, true);
    expect(recovered.state).toBe('Ambiguous');
    expect(recovered.nearTxHash).toBe('tx-crash-sign');
  });

  it('F03: rejects stale version and stale ownerToken CAS updates', () => {
    const a = createIntent('inv:cas', 'req-cas').record;
    const acq = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK],
    });
    expect(() =>
      store.markSignedLocal({
        scopeKey: a.scopeKey,
        expectedVersion: acq.record.version,
        ownerToken: 'wrong-token',
        evmNonce: 0,
        maxFeePerGas: '1000',
        maxPriorityFeePerGas: '100',
        gasLimit: 21000,
        paramsHash: a.intentParamsHash,
        nearPublicKey: 'pk',
        nearAccessKeyNonce: '1',
        nearTxHash: 'tx-cas',
        nearKeyScope: 'nk',
      }),
    ).toThrowError(/stale owner token/);

    expect(() =>
      store.reconcileUpdate({
        scopeKey: a.scopeKey,
        expectedVersion: 0, // stale version!
        state: 'Ambiguous',
      }),
    ).toThrowError(/stale write rejected/);
  });

  it('F02: deterministic-barrier two-child-process contention across shared NEAR key and shared EVM sender', async () => {
    const i1 = createIntent('inv:nk-1', 'req-nk-1').record;
    const i2 = createIntent('inv:nk-2', 'req-nk-2').record;
    const workerScript = join(tmpDir, 'dual-worker.mjs');
    const storeDist = resolve(process.cwd(), 'dist', 'intent-store.js').replace(/\\/g, '/');
    writeFileSync(
      workerScript,
      `import { existsSync, writeFileSync } from 'node:fs';
       import { SqlitePaymentIntentStore } from 'file:///${storeDist}';
       const [dbPath, intentId, scopeKey, lock1, lock2, myReady, peerReady] = process.argv.slice(2);
       const s = new SqlitePaymentIntentStore(dbPath);
       try {
         const rec = s.getByScope('testnet', 'contract.testnet', 'agent.testnet', intentId);
         writeFileSync(myReady, 'ready');
         const deadline = Date.now() + 5000;
         while (!existsSync(peerReady)) {
           if (Date.now() > deadline) throw new Error('barrier timeout');
         }
         s.acquireExecutionLock({ scopeKey, expectedVersion: rec.version, lockScopes: [lock1, lock2] });
         console.log('WON:' + intentId);
       } catch (e) {
         console.log('BLOCKED:' + intentId + ':' + (e instanceof Error ? e.message : String(e)));
       } finally {
         s.close();
       }`,
    );
    const rA = join(tmpDir, 'dual-a.ready');
    const rB = join(tmpDir, 'dual-b.ready');
    // Different intents, DIFFERENT EVM senders, SAME NEAR signing key => exactly 1 wins, loser holds 0 partial locks!
    const [p1, p2] = await Promise.all([
      runChild(workerScript, [dbPath, 'inv:nk-1', i1.scopeKey, 'evm_sender:11155111|0xaaaa', 'near_key:testnet|agent.testnet|shared', rA, rB]),
      runChild(workerScript, [dbPath, 'inv:nk-2', i2.scopeKey, 'evm_sender:11155111|0xbbbb', 'near_key:testnet|agent.testnet|shared', rB, rA]),
    ]);
    const outs = [p1.stdout.trim(), p2.stdout.trim()];
    const wonLine = outs.find((o) => o.startsWith('WON:'))!;
    expect(wonLine).toBeTruthy();
    expect(outs.filter((o) => o.startsWith('BLOCKED:'))).toHaveLength(1);
    const winnerKey = wonLine.endsWith('inv:nk-1') ? i1.scopeKey : i2.scopeKey;
    const loserKey = wonLine.endsWith('inv:nk-1') ? i2.scopeKey : i1.scopeKey;
    expect(store.getExecutionLocks(winnerKey)).toHaveLength(2);
    expect(store.getExecutionLocks(loserKey)).toEqual([]);
  });

  it('F04: disables manual retry transitions for FinalizedFailure while preserving historical attempts', () => {
    const a = createIntent('inv:hist', 'req-hist').record;
    const acq1 = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK],
    });
    const s1 = store.markSignedLocal({
      scopeKey: a.scopeKey,
      expectedVersion: acq1.record.version,
      ownerToken: acq1.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-attempt-1',
      nearKeyScope: 'nk',
    });
    const sub1 = store.markSubmitting({
      scopeKey: a.scopeKey,
      expectedVersion: s1.record.version,
      ownerToken: acq1.ownerToken,
      attemptId: s1.attempt.attemptId,
    });
    const failed = store.markFinalizedFailure({
      scopeKey: a.scopeKey,
      expectedVersion: sub1.version,
      ownerToken: acq1.ownerToken,
      lastError: 'tx failed cleanly',
      nearFinality: 'failed',
      attemptId: s1.attempt.attemptId,
      attemptOutcome: 'tx_failed',
    });
    expect(failed.state).toBe('FinalizedFailure');
    // Terminal FinalizedFailure releases execution locks safely.
    expect(store.getExecutionLocks(a.scopeKey)).toEqual([]);

    // Gate B-b: manual retry transitions are disabled for ALL terminal states (and Ambiguous).
    expect(() => store.authorizeManualRetry(a.scopeKey, false)).toThrowError(/disabled in this release/);
    expect(() => store.authorizeManualRetry(a.scopeKey, true)).toThrowError(/disabled in this release/);
    expect(() =>
      store.reconcileUpdate({
        scopeKey: a.scopeKey,
        expectedVersion: failed.version,
        state: 'Prepared',
      }),
    ).toThrowError(/illegal payment-intent state transition/);

    // Historical attempt row remains strictly preserved!
    const attempts = store.getAttempts(a.scopeKey);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.nearTxHash).toBe('tx-attempt-1');
    expect(attempts[0]?.outcome).toBe('tx_failed');
  });

  it('F04: enforces distinct terminal states (FinalizedSigned, FinalizedBlocked, FinalizedFailure) and rejects unauthorized retries', () => {
    // 1. FinalizedSigned requires Allowed + Signed and cannot be retried.
    const sIntent = createIntent('inv:term-signed', 'req-term-signed').record;
    const acqS = store.acquireExecutionLock({ scopeKey: sIntent.scopeKey, expectedVersion: sIntent.version, lockScopes: [EVM_LOCK] });
    const sigS = store.markSignedLocal({
      scopeKey: sIntent.scopeKey, expectedVersion: acqS.record.version, ownerToken: acqS.ownerToken,
      evmNonce: 0, maxFeePerGas: '1000', maxPriorityFeePerGas: '100', gasLimit: 21000,
      paramsHash: sIntent.intentParamsHash, nearPublicKey: 'pk', nearAccessKeyNonce: '1',
      nearTxHash: 'tx-term-signed', nearKeyScope: 'nk',
    });
    const subS = store.markSubmitting({ scopeKey: sIntent.scopeKey, expectedVersion: sigS.record.version, ownerToken: acqS.ownerToken, attemptId: sigS.attempt.attemptId });
    expect(() =>
      store.markFinalizedSigned({
        scopeKey: sIntent.scopeKey, expectedVersion: subS.version, ownerToken: acqS.ownerToken,
        contractDecision: 'Allowed', contractStatus: 'Signing', nearFinality: 'succeeded',
      }),
    ).toThrowError(/Allowed decision and Signed/);
    const doneS = store.markFinalizedSigned({
      scopeKey: sIntent.scopeKey, expectedVersion: subS.version, ownerToken: acqS.ownerToken,
      contractDecision: 'Allowed', contractStatus: 'Signed', nearFinality: 'succeeded',
      attemptId: sigS.attempt.attemptId,
    });
    expect(doneS.state).toBe('FinalizedSigned');
    expect(() => store.authorizeManualRetry(sIntent.scopeKey, true)).toThrowError(/disabled in this release/);

    // 2. FinalizedBlocked is strictly terminal and cannot be retried.
    const bIntent = createIntent('inv:term-blocked', 'req-term-blocked').record;
    const acqB = store.acquireExecutionLock({ scopeKey: bIntent.scopeKey, expectedVersion: bIntent.version, lockScopes: [EVM_LOCK] });
    const sigB = store.markSignedLocal({
      scopeKey: bIntent.scopeKey, expectedVersion: acqB.record.version, ownerToken: acqB.ownerToken,
      evmNonce: 1, maxFeePerGas: '1000', maxPriorityFeePerGas: '100', gasLimit: 21000,
      paramsHash: bIntent.intentParamsHash, nearPublicKey: 'pk', nearAccessKeyNonce: '2',
      nearTxHash: 'tx-term-blocked', nearKeyScope: 'nk',
    });
    const subB = store.markSubmitting({ scopeKey: bIntent.scopeKey, expectedVersion: sigB.record.version, ownerToken: acqB.ownerToken, attemptId: sigB.attempt.attemptId });
    const doneB = store.markFinalizedBlocked({
      scopeKey: bIntent.scopeKey, expectedVersion: subB.version, ownerToken: acqB.ownerToken,
      lastError: 'exceeds daily_cap', nearFinality: 'succeeded', attemptId: sigB.attempt.attemptId,
    });
    expect(doneB.state).toBe('FinalizedBlocked');
    expect(doneB.contractDecision).toBe('Blocked');
    expect(doneB.contractStatus).toBeNull();
    expect(() => store.authorizeManualRetry(bIntent.scopeKey, true)).toThrowError(/disabled in this release/);
  });

  it('F04: migrates checked-in synthetic v1 SQL fixture with WAL-safe backup, state mapping, and idempotent reopen', () => {
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'phase3b-v1-schema.sql');
    const fixtureSql = readFileSync(fixturePath, 'utf8');
    const v1Path = join(tmpDir, 'fixture-v1.sqlite');
    const raw = new DatabaseSync(v1Path);
    raw.exec(fixtureSql);
    raw.close();

    const migrated = new SqlitePaymentIntentStore(v1Path);
    try {
      // Pre-migration consistent backup created and still holds original v1 schema/data!
      const backups = readdirSync(tmpDir).filter((f) => f.startsWith('fixture-v1.sqlite.v1-backup'));
      expect(backups).toHaveLength(1);
      const bak = new DatabaseSync(join(tmpDir, backups[0]!));
      try {
        const bakVer = bak.prepare('PRAGMA user_version;').get() as { user_version: number };
        expect(bakVer.user_version).toBe(1);
        const bakRow = bak.prepare("SELECT state FROM payment_intents WHERE intent_id = 'legacy:success'").get() as { state: string };
        expect(bakRow.state).toBe('FinalizedSuccess');
      } finally {
        bak.close();
      }

      // Unresolved Submitting & Ambiguous preserved (NOT auto-recovered!).
      const sub = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:submitting')!;
      expect(sub.state).toBe('Submitting');
      expect(sub.nearTxHash).toBe('SYNTHETIC_TX_HASH_SUBMITTING');
      expect(migrated.getAttempts(sub.scopeKey)[0]?.nearTxHash).toBe('SYNTHETIC_TX_HASH_SUBMITTING');

      const amb = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:ambiguous')!;
      expect(amb.state).toBe('Ambiguous');
      expect(amb.nearTxHash).toBe('SYNTHETIC_TX_HASH_AMBIGUOUS');
      expect(migrated.getAttempts(amb.scopeKey)[0]?.nearTxHash).toBe('SYNTHETIC_TX_HASH_AMBIGUOUS');

      // FinalizedSuccess with consistent Signed + succeeded evidence mapped to FinalizedSigned.
      const suc = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:success')!;
      expect(suc.state).toBe('FinalizedSigned');
      expect(suc.contractDecision).toBe('Allowed');
      expect(suc.contractStatus).toBe('Signed');
      expect(migrated.getAttempts(suc.scopeKey)[0]?.outcome).toBe('tx_succeeded_allowed');

      // FinalizedSuccess WITHOUT signing evidence -> preserved as Ambiguous (never manufactured Signed!).
      const inc = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:success-incomplete')!;
      expect(inc.state).toBe('Ambiguous');
      expect(inc.contractDecision).toBeNull();
      expect(inc.contractStatus).toBeNull();
      expect(inc.lastError).toContain('lacked consistent Allowed/Signed evidence');
      expect(migrated.getAttempts(inc.scopeKey)[0]?.nearTxHash).toBe('SYNTHETIC_TX_HASH_SUCCESS_INC');

      // FinalizedSuccess WITH contradictory evidence (Signed + failed) -> preserved as Ambiguous!
      const contra = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:success-contradictory')!;
      expect(contra.state).toBe('Ambiguous');
      expect(contra.contractDecision).toBeNull();
      expect(contra.lastError).toContain('lacked consistent Allowed/Signed evidence');
      expect(migrated.getAttempts(contra.scopeKey)[0]?.nearTxHash).toBe('SYNTHETIC_TX_HASH_SUCCESS_CONTRA');

      // FinalizedFailure preserved.
      const fail = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:failure')!;
      expect(fail.state).toBe('FinalizedFailure');
      expect(migrated.getAttempts(fail.scopeKey)[0]?.outcome).toBe('tx_failed');

      // Nonce history preserved.
      expect(migrated.allocateNearKeyNonce('testnet', 'agent.testnet', 'ed25519:SYNTHETIC_FIXTURE_KEY', 5n)).toBe(103n);
    } finally {
      migrated.close();
    }

    // Reopening already-migrated v2 DB is a no-op (no duplicate backups or attempts).
    const reopened = new SqlitePaymentIntentStore(v1Path);
    try {
      const backupsAfter = readdirSync(tmpDir).filter((f) => f.startsWith('fixture-v1.sqlite.v1-backup'));
      expect(backupsAfter).toHaveLength(1);
      const suc2 = reopened.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy:success')!;
      expect(reopened.getAttempts(suc2.scopeKey)).toHaveLength(1);
    } finally {
      reopened.close();
    }

    // Verify rebuilt v2 CHECK constraint rejects legacy 'FinalizedSuccess' and accepts 'FinalizedBlocked'.
    const checkDb = new DatabaseSync(v1Path);
    try {
      expect(() =>
        checkDb.exec("UPDATE payment_intents SET state = 'FinalizedSuccess' WHERE intent_id = 'legacy:failure'"),
      ).toThrowError(/CHECK constraint/);
      const ver = checkDb.prepare('PRAGMA user_version;').get() as { user_version: number };
      expect(ver.user_version).toBe(3);
      const ev = checkDb
        .prepare('SELECT payload_hash, unsigned_tx FROM payment_attempts LIMIT 1')
        .get() as { payload_hash: unknown; unsigned_tx: unknown };
      expect(ev.payload_hash).toBeNull();
      expect(ev.unsigned_tx).toBeNull();
    } finally {
      checkDb.close();
    }
  });

  it('D3.1.3: genuine V2 -> V3 migration preserves records, NULLs new evidence columns, backs up, and is idempotent on reopen', () => {
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'phase3b-v2-schema.sql');
    const v2Sql = readFileSync(fixturePath, 'utf8');
    const v2Path = join(tmpDir, 'genuine-v2.sqlite');
    const scope = (intentId: string) =>
      makeIntentScopeKey('testnet', 'contract.testnet', 'agent.testnet', intentId);
    const signedScope = scope('legacy2:signed');
    const ambScope = scope('legacy2:ambiguous');
    const prepScope = scope('legacy2:prepared');
    const raw = new DatabaseSync(v2Path);
    try {
      raw.exec(v2Sql);
      const ver = raw.prepare('PRAGMA user_version;').get() as { user_version: number };
      expect(ver.user_version).toBe(2);
      const cols = (raw.prepare('PRAGMA table_info(payment_attempts);').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).not.toContain('payload_hash');
      expect(cols).not.toContain('unsigned_tx');

      const insIntent = raw.prepare(
        `INSERT INTO payment_intents (
           scope_key, network, contract_account, agent_account, intent_id, client_request_id,
           destination, amount_wei, chain_id, evm_nonce, max_fee_per_gas, max_priority_fee_per_gas,
           gas_limit, intent_params_hash, params_hash, state, version, owner_token,
           near_public_key, near_access_key_nonce, near_tx_hash, contract_decision,
           contract_status, near_finality, attempt_count, created_at_ms, updated_at_ms
         ) VALUES (?, 'testnet', 'contract.testnet', 'agent.testnet', ?, ?, ?, '1000', 11155111,
           0, '1000', '100', 21000, 'iph', 'ph', ?, ?, ?, 'pk-v2', '7', ?, ?, ?, ?, ?, 1000, 1000)`,
      );
      insIntent.run(signedScope, 'legacy2:signed', 'req-v2-signed', DEST, 'FinalizedSigned', 5, null, 'V2_TX_SIGNED', 'Allowed', 'Signed', 'succeeded', 1);
      insIntent.run(ambScope, 'legacy2:ambiguous', 'req-v2-amb', DEST, 'Ambiguous', 3, 'tok-v2', 'V2_TX_AMBIG', 'Allowed', 'SigningAmbiguous', 'unknown', 1);
      insIntent.run(prepScope, 'legacy2:prepared', 'req-v2-prep', DEST, 'Prepared', 0, 'tok-v2p', null, null, null, null, 0);

      const insAttempt = raw.prepare(
        `INSERT INTO payment_attempts (
           attempt_id, scope_key, attempt_number, near_tx_hash, near_access_key_nonce,
           near_public_key, near_finality, receipt_summary, outcome, created_at_ms, updated_at_ms
         ) VALUES (?, ?, 1, ?, '7', 'pk-v2', ?, NULL, ?, 1000, 1000)`,
      );
      insAttempt.run('att-v2-signed', signedScope, 'V2_TX_SIGNED', 'succeeded', 'tx_succeeded_allowed');
      insAttempt.run('att-v2-amb', ambScope, 'V2_TX_AMBIG', 'unknown', 'ambiguous');

      raw
        .prepare('INSERT INTO execution_locks (lock_scope, scope_key, owner_token, state, acquired_at_ms) VALUES (?, ?, ?, ?, 1000)')
        .run(EVM_LOCK, ambScope, 'tok-v2', 'ambiguous');
      raw
        .prepare('INSERT INTO near_key_nonces (key_scope, last_allocated_nonce, updated_at_ms) VALUES (?, ?, 1000)')
        .run('testnet|agent.testnet|ed25519:VPUB', '41');
    } finally {
      raw.close();
    }

    const migrated = new SqlitePaymentIntentStore(v2Path);
    try {
      // V2 backup created, still at user_version 2.
      const backups = readdirSync(tmpDir).filter((f) => f.startsWith('genuine-v2.sqlite.v2-backup'));
      expect(backups).toHaveLength(1);
      const bak = new DatabaseSync(join(tmpDir, backups[0]!));
      try {
        const bakVer = bak.prepare('PRAGMA user_version;').get() as { user_version: number };
        expect(bakVer.user_version).toBe(2);
      } finally {
        bak.close();
      }

      // Terminal + unresolved states and versions preserved verbatim.
      const signed = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy2:signed')!;
      expect(signed.state).toBe('FinalizedSigned');
      expect(signed.version).toBe(5);
      expect(signed.nearTxHash).toBe('V2_TX_SIGNED');
      const signedAtts = migrated.getAttempts(signedScope);
      expect(signedAtts).toHaveLength(1);
      expect(signedAtts[0]?.outcome).toBe('tx_succeeded_allowed');
      expect(signedAtts[0]?.payloadHash).toBeNull();
      expect(signedAtts[0]?.unsignedTx).toBeNull();

      const amb = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy2:ambiguous')!;
      expect(amb.state).toBe('Ambiguous');
      expect(amb.version).toBe(3);
      const ambAtts = migrated.getAttempts(ambScope);
      expect(ambAtts).toHaveLength(1);
      expect(ambAtts[0]?.payloadHash).toBeNull();
      expect(ambAtts[0]?.unsignedTx).toBeNull();

      const prep = migrated.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'legacy2:prepared')!;
      expect(prep.state).toBe('Prepared');
      expect(migrated.getAttempts(prepScope)).toHaveLength(0);

      // Lock + nonce allocation history preserved.
      const locks = migrated.getExecutionLocks(ambScope);
      expect(locks).toHaveLength(1);
      expect(locks[0]?.state).toBe('ambiguous');
      expect(migrated.allocateNearKeyNonce('testnet', 'agent.testnet', 'ed25519:VPUB', 40n)).toBe(42n);
    } finally {
      migrated.close();
    }

    const checkDb = new DatabaseSync(v2Path);
    try {
      const ver = checkDb.prepare('PRAGMA user_version;').get() as { user_version: number };
      expect(ver.user_version).toBe(3);
      const integrity = checkDb.prepare('PRAGMA integrity_check;').get() as Record<string, unknown>;
      expect(Object.values(integrity)).toContain('ok');
      const cols = (checkDb.prepare('PRAGMA table_info(payment_attempts);').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).toContain('payload_hash');
      expect(cols).toContain('unsigned_tx');
      const counts = checkDb
        .prepare(
          `SELECT (SELECT COUNT(*) FROM payment_intents) AS intents,
                  (SELECT COUNT(*) FROM payment_attempts) AS attempts,
                  (SELECT COUNT(*) FROM execution_locks) AS locks`,
        )
        .get() as { intents: number; attempts: number; locks: number };
      expect(counts).toEqual({ intents: 3, attempts: 2, locks: 1 });
    } finally {
      checkDb.close();
    }

    // Reopening V3: no duplicate records, no second V2 backup.
    const reopened = new SqlitePaymentIntentStore(v2Path);
    try {
      expect(reopened.getAttempts(signedScope)).toHaveLength(1);
      expect(reopened.getAttempts(ambScope)).toHaveLength(1);
      expect(
        readdirSync(tmpDir).filter((f) => f.startsWith('genuine-v2.sqlite.v2-backup')),
      ).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

  it('F04: rejects unsupported future schema version and rolls back failed migration leaving original DB intact', () => {
    const futurePath = join(tmpDir, 'future.sqlite');
    const fdb = new DatabaseSync(futurePath);
    fdb.exec('PRAGMA user_version = 99;');
    fdb.close();
    expect(() => new SqlitePaymentIntentStore(futurePath)).toThrowError(/newer than supported/);

    // Trigger rollback during migration via invalid state violating v2 CHECK constraint.
    const badMigPath = join(tmpDir, 'rollback-v1.sqlite');
    const bdb = new DatabaseSync(badMigPath);
    try {
      bdb.exec(`
        CREATE TABLE payment_intents (
          scope_key TEXT PRIMARY KEY, network TEXT NOT NULL, contract_account TEXT NOT NULL,
          agent_account TEXT NOT NULL, intent_id TEXT NOT NULL, client_request_id TEXT NOT NULL,
          destination TEXT NOT NULL, amount_wei TEXT NOT NULL, chain_id INTEGER NOT NULL,
          evm_nonce INTEGER, max_fee_per_gas TEXT, max_priority_fee_per_gas TEXT, gas_limit INTEGER,
          intent_params_hash TEXT NOT NULL, params_hash TEXT NOT NULL, state TEXT NOT NULL,
          near_public_key TEXT, near_access_key_nonce TEXT, near_tx_hash TEXT,
          contract_status TEXT, near_finality TEXT, evm_settlement TEXT NOT NULL DEFAULT 'unverified',
          last_error TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        );
        INSERT INTO payment_intents VALUES (
          'k1','testnet','c','a','i1','r1','${DEST}','1',11155111,0,'1','1',21000,'h','h',
          'InvalidLegacyState',NULL,NULL,NULL,NULL,NULL,'unverified',NULL,1,1
        );
        PRAGMA user_version = 1;
      `);
    } finally {
      bdb.close();
    }

    expect(() => new SqlitePaymentIntentStore(badMigPath)).toThrowError(/CHECK constraint/);

    // Verify original DB rolled back cleanly AND backup snapshot exists.
    const verify = new DatabaseSync(badMigPath);
    try {
      const ver = verify.prepare('PRAGMA user_version;').get() as { user_version: number };
      expect(ver.user_version).toBe(1);
      const row = verify.prepare("SELECT state FROM payment_intents WHERE scope_key = 'k1'").get() as { state: string };
      expect(row.state).toBe('InvalidLegacyState');
    } finally {
      verify.close();
    }
    expect(existsSync(`${badMigPath}.v1-backup.sqlite`)).toBe(true);
  });

  it('F03: explicit operator recoverInterruptedSubmission requires confirmation and preserves locks', () => {
    const a = createIntent('inv:rec', 'req-rec').record;
    const acq = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK],
    });
    const s = store.markSignedLocal({
      scopeKey: a.scopeKey,
      expectedVersion: acq.record.version,
      ownerToken: acq.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-rec',
      nearKeyScope: 'nk',
    });
    store.markSubmitting({
      scopeKey: a.scopeKey,
      expectedVersion: s.record.version,
      ownerToken: acq.ownerToken,
      attemptId: s.attempt.attemptId,
    });
    expect(() => store.recoverInterruptedSubmission(a.scopeKey, false)).toThrowError(/confirmation/);
    const recovered = store.recoverInterruptedSubmission(a.scopeKey, true);
    expect(recovered.state).toBe('Ambiguous');
    expect(recovered.nearTxHash).toBe('tx-rec');
    // Lock stays held in ambiguous state!
    const b = createIntent('inv:rec-b', 'req-rec-b').record;
    expect(() =>
      store.acquireExecutionLock({
        scopeKey: b.scopeKey,
        expectedVersion: b.version,
        lockScopes: [EVM_LOCK],
      }),
    ).toThrowError(/ambiguous/);
  });

  it('D3.2: crash after dual-lock + NEAR nonce allocation recovers Prepared intent only with confirmation, correct token/version, and no attempt evidence', () => {
    const a = createIntent('inv:crash', 'req-crash').record;
    const nearLock = 'near_key:testnet|agent.testnet|pk-crash';
    const acq = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK, nearLock],
      evmSenderScope: EVM_LOCK,
      nearKeyScope: nearLock,
    });
    // Crash window after NEAR nonce allocation, before signing persistence.
    expect(store.allocateNearKeyNonce('testnet', 'agent.testnet', 'pk-crash', 40n)).toBe(41n);
    // Unrelated intent holding a DIFFERENT lock scope.
    const b = createIntent('inv:crash-other', 'req-crash-other').record;
    const otherLock = 'evm_sender:11155111|0x9999999999999999999999999999999999999999';
    store.acquireExecutionLock({
      scopeKey: b.scopeKey,
      expectedVersion: b.version,
      lockScopes: [otherLock],
    });
    const crashedVersion = acq.record.version;
    const crashedToken = acq.ownerToken;

    // Deterministic crash + restart: close and reopen the same file-backed DB.
    store.close();
    const restarted = new SqlitePaymentIntentStore(dbPath);
    try {
      const rec = restarted.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:crash')!;
      expect(rec.state).toBe('Prepared');
      expect(rec.nearTxHash).toBeNull();
      expect(restarted.getAttempts(a.scopeKey)).toHaveLength(0);
      expect(restarted.getExecutionLocks(a.scopeKey)).toHaveLength(2);

      // Rejection: no operator confirmation.
      expect(() =>
        restarted.recoverPreparedIntent({
          scopeKey: a.scopeKey,
          expectedVersion: crashedVersion,
          ownerToken: crashedToken,
          operatorConfirmedProcessStopped: false,
        }),
      ).toThrow(/original execution process has stopped/);
      // Rejection: stale owner token.
      expect(() =>
        restarted.recoverPreparedIntent({
          scopeKey: a.scopeKey,
          expectedVersion: crashedVersion,
          ownerToken: 'not-the-owner',
          operatorConfirmedProcessStopped: true,
        }),
      ).toThrow(/owner token/);
      // Rejection: stale version.
      expect(() =>
        restarted.recoverPreparedIntent({
          scopeKey: a.scopeKey,
          expectedVersion: crashedVersion - 1,
          ownerToken: crashedToken,
          operatorConfirmedProcessStopped: true,
        }),
      ).toThrow(/version/);
      expect(restarted.getExecutionLocks(a.scopeKey)).toHaveLength(2);

      // Valid explicit recovery: terminal local abort, only A's locks released.
      const recovered = restarted.recoverPreparedIntent({
        scopeKey: a.scopeKey,
        expectedVersion: crashedVersion,
        ownerToken: crashedToken,
        operatorConfirmedProcessStopped: true,
      });
      expect(recovered.state).toBe('FinalizedFailure');
      expect(recovered.ownerToken).toBeNull();
      expect(restarted.getExecutionLocks(a.scopeKey)).toHaveLength(0);
      expect(restarted.getExecutionLocks(b.scopeKey)).toHaveLength(1);
      // Zero attempts created by recovery (no signing/submission evidence).
      expect(restarted.getAttempts(a.scopeKey)).toHaveLength(0);

      // Allocated NEAR nonce preserved, never rolled back.
      expect(restarted.allocateNearKeyNonce('testnet', 'agent.testnet', 'pk-crash', 40n)).toBe(42n);

      // Stale token/version can no longer sign against the recovered intent.
      expect(() =>
        restarted.markSignedLocal({
          scopeKey: a.scopeKey,
          expectedVersion: crashedVersion,
          ownerToken: crashedToken,
          evmNonce: 0,
          maxFeePerGas: '1000',
          maxPriorityFeePerGas: '100',
          gasLimit: 21000,
          paramsHash: a.intentParamsHash,
          nearPublicKey: 'pk',
          nearAccessKeyNonce: '42',
          nearTxHash: 'tx-after-recovery',
          nearKeyScope: nearLock,
        }),
      ).toThrow();

      // A subsequent legitimate new intent can acquire the released scopes.
      const c = restarted
        .createOrLoadPrepared({
          network: 'testnet',
          contractAccount: 'contract.testnet',
          agentAccount: 'agent.testnet',
          intentId: 'inv:crash-next',
          clientRequestId: 'req-crash-next',
          destination: DEST,
          amountWei: '1000',
          chainId: 11155111,
        })
        .record;
      const acqC = restarted.acquireExecutionLock({
        scopeKey: c.scopeKey,
        expectedVersion: c.version,
        lockScopes: [EVM_LOCK, nearLock],
        evmSenderScope: EVM_LOCK,
        nearKeyScope: nearLock,
      });
      expect(acqC.ownerToken).toBeTruthy();
      expect(restarted.getExecutionLocks(c.scopeKey)).toHaveLength(2);
    } finally {
      restarted.close();
    }
  });

  it('D3.2: recovery rejects SignedLocal/Submitting/Ambiguous/terminal intents (existing protections unchanged)', () => {
    const a = createIntent('inv:crash-signed', 'req-crash-signed').record;
    const acq = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK],
    });
    const s = store.markSignedLocal({
      scopeKey: a.scopeKey,
      expectedVersion: acq.record.version,
      ownerToken: acq.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-crash-signed',
      nearKeyScope: 'nk',
    });
    // SignedLocal (attempt evidence exists): Prepared recovery must refuse.
    expect(() =>
      store.recoverPreparedIntent({
        scopeKey: a.scopeKey,
        expectedVersion: s.record.version,
        ownerToken: acq.ownerToken,
        operatorConfirmedProcessStopped: true,
      }),
    ).toThrow(/only Prepared/);
    const sub = store.markSubmitting({
      scopeKey: a.scopeKey,
      expectedVersion: s.record.version,
      ownerToken: acq.ownerToken,
      attemptId: s.attempt.attemptId,
    });
    expect(() =>
      store.recoverPreparedIntent({
        scopeKey: a.scopeKey,
        expectedVersion: sub.version,
        ownerToken: acq.ownerToken,
        operatorConfirmedProcessStopped: true,
      }),
    ).toThrow(/only Prepared/);
    const amb = store.markAmbiguous({
      scopeKey: a.scopeKey,
      expectedVersion: sub.version,
      ownerToken: acq.ownerToken,
      lastError: 'test ambiguous',
      attemptId: s.attempt.attemptId,
    });
    expect(() =>
      store.recoverPreparedIntent({
        scopeKey: a.scopeKey,
        expectedVersion: amb.version,
        ownerToken: acq.ownerToken,
        operatorConfirmedProcessStopped: true,
      }),
    ).toThrow(/only Prepared/);
    // Locks remain held (ambiguous semantics unchanged).
    expect(store.getExecutionLocks(a.scopeKey).length).toBeGreaterThan(0);
  });

  it('D3.2.1: Prepared recovery requires exact dual-lock set; tampered/missing/mismatched locks reject with zero mutation', () => {
    type Tamper = (raw: DatabaseSync, s: { scopeKey: string; evm: string; near: string }) => void;
    const scenarios: Array<{ name: string; tamper: Tamper }> = [
      {
        name: 'valid',
        tamper: () => undefined,
      },
      {
        name: 'both-missing',
        tamper: (raw, s) => raw.prepare('DELETE FROM execution_locks WHERE scope_key = ?').run(s.scopeKey),
      },
      {
        name: 'missing-near',
        tamper: (raw, s) => raw.prepare('DELETE FROM execution_locks WHERE lock_scope = ?').run(s.near),
      },
      {
        name: 'missing-evm',
        tamper: (raw, s) => raw.prepare('DELETE FROM execution_locks WHERE lock_scope = ?').run(s.evm),
      },
      {
        name: 'token-mismatch',
        tamper: (raw, s) =>
          raw.prepare('UPDATE execution_locks SET owner_token = ? WHERE scope_key = ?').run('other-owner', s.scopeKey),
      },
      {
        name: 'scope-mismatch',
        tamper: (raw, s) =>
          raw.prepare('UPDATE execution_locks SET scope_key = ? WHERE lock_scope = ?').run('other-intent-scope', s.near),
      },
      {
        name: 'wrong-state',
        tamper: (raw, s) =>
          raw.prepare('UPDATE execution_locks SET state = ? WHERE lock_scope = ?').run('ambiguous', s.evm),
      },
      {
        name: 'unexpected-extra',
        tamper: (raw, s) =>
          raw
            .prepare('INSERT INTO execution_locks (lock_scope, scope_key, owner_token, state, acquired_at_ms) VALUES (?, ?, ?, ?, 1000)')
            .run('near_key:testnet|agent.testnet|pk-extra', s.scopeKey, 'tok', 'active'),
      },
    ];

    for (const sc of scenarios) {
      const intentId = `inv:lock-${sc.name}`;
      const evm = `evm_sender:11155111|0x${sc.name.padEnd(40, '7').slice(0, 40)}`;
      const near = `near_key:testnet|agent.testnet|pk-${sc.name}`;
      const created = store
        .createOrLoadPrepared({
          network: 'testnet',
          contractAccount: 'contract.testnet',
          agentAccount: 'agent.testnet',
          intentId,
          clientRequestId: `req-lock-${sc.name}`,
          destination: DEST,
          amountWei: '1000',
          chainId: 11155111,
        })
        .record;
      const acq = store.acquireExecutionLock({
        scopeKey: created.scopeKey,
        expectedVersion: created.version,
        lockScopes: [evm, near],
        evmSenderScope: evm,
        nearKeyScope: near,
      });
      expect(store.allocateNearKeyNonce('testnet', 'agent.testnet', `pk-${sc.name}`, 40n)).toBe(41n);
      store.close();

      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec('PRAGMA busy_timeout = 5000;');
        sc.tamper(raw, { scopeKey: created.scopeKey, evm, near });
      } finally {
        raw.close();
      }
      store = new SqlitePaymentIntentStore(dbPath);

      const before = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', intentId)!;
      const locksBefore = store.getExecutionLocks(created.scopeKey);
      const attemptsBefore = store.getAttempts(created.scopeKey).length;
      const attemptRecovery = () =>
        store.recoverPreparedIntent({
          scopeKey: created.scopeKey,
          expectedVersion: acq.record.version,
          ownerToken: acq.ownerToken,
          operatorConfirmedProcessStopped: true,
        });

      if (sc.name === 'valid') {
        const recovered = attemptRecovery();
        expect(recovered.state).toBe('FinalizedFailure');
        expect(store.getExecutionLocks(created.scopeKey)).toHaveLength(0);
        // Stale markSubmitting after successful recovery must fail.
        expect(() =>
          store.markSubmitting({
            scopeKey: created.scopeKey,
            expectedVersion: acq.record.version,
            ownerToken: acq.ownerToken,
            attemptId: 'att-does-not-exist',
          }),
        ).toThrow();
      } else {
        expect(attemptRecovery, sc.name).toThrow(/lock/i);
        const after = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', intentId)!;
        expect(after.state).toBe(before.state);
        expect(after.version).toBe(before.version);
        expect(after.ownerToken).toBe(before.ownerToken);
        expect(store.getExecutionLocks(created.scopeKey)).toEqual(locksBefore);
        expect(store.getAttempts(created.scopeKey)).toHaveLength(attemptsBefore);
      }
      // Nonce allocation preserved (41 allocated pre-crash; next is 42, never rolled back).
      expect(store.allocateNearKeyNonce('testnet', 'agent.testnet', `pk-${sc.name}`, 40n)).toBe(42n);
      store.close();
      store = new SqlitePaymentIntentStore(dbPath);
    }

    // Lockless unowned Prepared intent: recovery rejected without mutation.
    const unowned = store
      .createOrLoadPrepared({
        network: 'testnet',
        contractAccount: 'contract.testnet',
        agentAccount: 'agent.testnet',
        intentId: 'inv:lock-unowned',
        clientRequestId: 'req-lock-unowned',
        destination: DEST,
        amountWei: '1000',
        chainId: 11155111,
      })
      .record;
    expect(() =>
      store.recoverPreparedIntent({
        scopeKey: unowned.scopeKey,
        expectedVersion: unowned.version,
        ownerToken: 'some-token',
        operatorConfirmedProcessStopped: true,
      }),
    ).toThrow();
    const afterUnowned = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:lock-unowned')!;
    expect(afterUnowned.state).toBe('Prepared');
    expect(afterUnowned.version).toBe(unowned.version);
    expect(afterUnowned.ownerToken).toBeNull();
    expect(store.getExecutionLocks(unowned.scopeKey)).toHaveLength(0);
    expect(store.getAttempts(unowned.scopeKey)).toHaveLength(0);
  });

  it('F06: fails closed with redacted error on corrupted DB and reports platform permission status honestly', () => {
    const report = store.getPermissionReport();
    expect(report.platform).toBe(process.platform);
    if (process.platform === 'win32') {
      expect(report.warnings.some((w) => w.includes('Owner-only permissions not enforced on this platform.'))).toBe(true);
    }

    const badPath = join(tmpDir, 'secret-user-path-corrupt.sqlite');
    writeFileSync(badPath, 'NOT A SQLITE DATABASE FILE AT ALL');
    let errMsg = '';
    try {
      new SqlitePaymentIntentStore(badPath);
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg.length).toBeGreaterThan(0);
    expect(errMsg).not.toContain('secret-user-path-corrupt.sqlite');
  });

  it('D3.1.2: rejects :memory:, SQLite URI-memory, empty and whitespace paths; valid file path persists across reopen', () => {
    for (const p of [
      ':memory:',
      'file::memory:',
      'file::memory:?cache=shared',
      'file:memdb1?mode=memory&cache=shared',
      '',
      '   ',
    ]) {
      expect(() => new SqlitePaymentIntentStore(p), p).toThrow();
    }
    expect(
      () =>
        new AgentFence({
          network: 'testnet',
          contractAccount: 'contract.testnet',
          agentAccount: 'agent.testnet',
          intentDbPath: 'file::memory:?cache=shared',
        }),
    ).toThrowError(/URI|in-memory|persistent/);
    const valid = join(tmpDir, 'valid-reopen.sqlite');
    const s1 = new SqlitePaymentIntentStore(valid);
    const rec = s1.createOrLoadPrepared({
      network: 'testnet',
      contractAccount: 'contract.testnet',
      agentAccount: 'agent.testnet',
      intentId: 'inv:persist',
      clientRequestId: 'req-persist',
      destination: DEST,
      amountWei: '100',
      chainId: 11155111,
    }).record;
    s1.close();
    const s2 = new SqlitePaymentIntentStore(valid);
    try {
      expect(s2.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:persist')?.scopeKey).toBe(
        rec.scopeKey,
      );
    } finally {
      s2.close();
    }
  });

  it('D3.1.2: payload evidence persisted at markSignedLocal, survives reopen, stale version cannot overwrite', () => {
    const a = createIntent('inv:ev', 'req-ev').record;
    const acq = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK],
    });
    const payload = 'ab'.repeat(32);
    const signed = store.markSignedLocal({
      scopeKey: a.scopeKey,
      expectedVersion: acq.record.version,
      ownerToken: acq.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      payloadHash: payload,
      unsignedTx: '0x02deadbeef',
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-ev',
      nearKeyScope: 'nk',
    });
    expect(signed.attempt.payloadHash).toBe(payload);
    expect(signed.attempt.unsignedTx).toBe('0x02deadbeef');
    store.close();
    const reopened = new SqlitePaymentIntentStore(dbPath);
    try {
      const atts = reopened.getAttempts(a.scopeKey);
      expect(atts[0]?.payloadHash).toBe(payload);
      expect(atts[0]?.unsignedTx).toBe('0x02deadbeef');
    } finally {
      reopened.close();
    }
  });

  it('D3.1.2: invalid payload evidence rejected; stale-version markSignedLocal cannot overwrite evidence', () => {
    const a = createIntent('inv:ev2', 'req-ev2').record;
    const acq = store.acquireExecutionLock({
      scopeKey: a.scopeKey,
      expectedVersion: a.version,
      lockScopes: [EVM_LOCK],
    });
    const base = {
      scopeKey: a.scopeKey,
      ownerToken: acq.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000',
      maxPriorityFeePerGas: '100',
      gasLimit: 21000,
      paramsHash: a.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-ev2',
      nearKeyScope: 'nk',
    };
    expect(() =>
      store.markSignedLocal({ ...base, expectedVersion: acq.record.version, payloadHash: 'zz', unsignedTx: '0x02ff' }),
    ).toThrow(/payloadHash/);
    const okPayload = 'cd'.repeat(32);
    const signed = store.markSignedLocal({
      ...base,
      expectedVersion: acq.record.version,
      payloadHash: okPayload,
      unsignedTx: '0x02aabb',
    });
    expect(signed.attempt.payloadHash).toBe(okPayload);
    // Stale version (pre-sign version) cannot create/overwrite evidence.
    expect(() =>
      store.markSignedLocal({
        ...base,
        expectedVersion: acq.record.version,
        payloadHash: 'ef'.repeat(32),
        unsignedTx: '0x02ccdd',
      }),
    ).toThrow();
    expect(store.getAttempts(a.scopeKey)).toHaveLength(1);
    expect(store.getAttempts(a.scopeKey)[0]?.payloadHash).toBe(okPayload);
  });

  it('fails closed on closed database write failure', () => {
    store.close();
    expect(() => createIntent('inv:after-close', 'req-after-close')).toThrow();
  });
});

describe('AgentFence.pay() intent-identity enforcement across LLM turns', () => {
  it('blocks a new LLM turn from bypassing an unresolved intent with a replacement clientRequestId', async () => {
    const spendArgs = {
      destination: DEST,
      amount: '50',
      nonce: 0,
      max_fee_per_gas: '1000000000',
      max_priority_fee_per_gas: '100000000',
      gas_limit: 21000,
      client_request_id: 'turn-1-id',
    };
    const localTx = buildUnsignedEvmTx(spendArgs);
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'contract.testnet',
      agentAccount: 'agent.testnet',
      agentKey: 'ed25519:dummy',
      intentStore: store,
    });
    const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
    Object.assign(deps, {
      deriveEvmAddress: async () => ({ address: DERIVED, path: 'p', publicKey: 'pk' }),
      getNonceAndFees: async () => ({
        nonce: 0,
        max_fee_per_gas: 1_000_000_000n,
        max_priority_fee_per_gas: 100_000_000n,
      }),
      nearCallView: async (m: string) => (m === 'preview_payload' ? localTx.payloadHash : null),
      nearRequestSpend: async () => {
        throw new Error('timeout');
      },
    });

    const created = createIntent('invoice:999', 'turn-1-id', DEST, '50').record;
    const acq = store.acquireExecutionLock({
      scopeKey: created.scopeKey,
      expectedVersion: created.version,
      lockScopes: [EVM_LOCK],
    });
    const s = store.markSignedLocal({
      scopeKey: created.scopeKey,
      expectedVersion: acq.record.version,
      ownerToken: acq.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000000000',
      maxPriorityFeePerGas: '100000000',
      gasLimit: 21000,
      paramsHash: created.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-turn-1',
      nearKeyScope: 'nk',
    });
    const sub = store.markSubmitting({
      scopeKey: created.scopeKey,
      expectedVersion: s.record.version,
      ownerToken: acq.ownerToken,
      attemptId: s.attempt.attemptId,
    });
    store.markAmbiguous({
      scopeKey: created.scopeKey,
      expectedVersion: sub.version,
      ownerToken: acq.ownerToken,
      lastError: 'timeout',
      attemptId: s.attempt.attemptId,
    });

    await expect(
      client.pay({
        to: '0x1111111111111111111111111111111111111111',
        amountWei: 50n,
        intentId: 'invoice:999',
        clientRequestId: 'turn-2-replacement-id',
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('replacement authorization rejected'),
    });

    await expect(
      client.pay({
        to: '0x1111111111111111111111111111111111111111',
        amountWei: 50n,
        intentId: 'invoice:999',
        clientRequestId: 'turn-1-id',
      }),
    ).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('zero automatic retries'),
    });
  });
});
