// Persistent payment-intent store backed by Node's built-in `node:sqlite`
// (`DatabaseSync`, WAL mode, FULL sync, atomic BEGIN IMMEDIATE transactions).
//
// Phase 3B.1 guarantees:
// - Single-flight cross-process execution locks across BOTH `evm_sender` and
//   `near_key` scopes (no SQLite write tx held during network I/O).
// - Persistent `owner_token` + monotonic `version` compare-and-set transitions
//   preventing stale writers from overwriting newer state.
// - No automatic startup recovery clobbering active `Submitting` processes.
// - Append-only `payment_attempts` table preserving immutable historical
//   transaction-attempt evidence across retries and migrations.
// - Safe schema migration (v1 -> v2) preserving existing intents & nonce history.
// - Zero private keys and zero raw signed transaction payloads stored.
// - Single-host shared-DB coordination only (separate DBs/hosts do NOT provide
//   global deduplication). Direct FCK compromise bypasses client-side storage.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export type PaymentIntentState =
  | 'Prepared'
  | 'SignedLocal'
  | 'Submitting'
  | 'Ambiguous'
  | 'FinalizedSigned'
  | 'FinalizedBlocked'
  | 'FinalizedFailure';

export type NearFinalityState = 'pending' | 'succeeded' | 'failed' | 'unknown';
export type ContractDecision = 'Allowed' | 'Blocked';
export type ContractSigningState = 'Signing' | 'Signed' | 'SigningAmbiguous';
export type AttemptOutcome =
  | 'signed_local'
  | 'submitting'
  | 'ambiguous'
  | 'tx_failed'
  | 'tx_succeeded_blocked'
  | 'tx_succeeded_allowed'
  | 'tx_succeeded_unknown';

export const U64_MAX = 18_446_744_073_709_551_615n;
export const SCHEMA_VERSION = 3;

/**
 * Shared persistent-SQLite path policy for durable payment execution.
 *
 * Accepts ordinary filesystem paths (absolute Windows/POSIX or relative).
 * Rejects empty/whitespace paths, `:memory:`, and every SQLite `file:` URI
 * configuration (including `file::memory:` and `?mode=memory` forms).
 * SQLite URI paths are intentionally unsupported for durable intent storage.
 * Path validation alone does not prove physical disk durability or protect
 * against untrusted filesystem configuration.
 */
export function validatePersistentSqlitePath(dbPath: string): string {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new Error('database path must be a non-empty persistent filesystem path');
  }
  const normalized = dbPath.trim().toLowerCase();
  if (
    normalized === ':memory:' ||
    normalized.startsWith('file:') ||
    normalized.includes('mode=memory')
  ) {
    throw new Error(
      'SQLite URI and in-memory database paths are not supported; use a persistent filesystem path',
    );
  }
  return dbPath;
}

export interface PaymentIntentRecord {
  scopeKey: string;
  network: string;
  contractAccount: string;
  agentAccount: string;
  intentId: string;
  clientRequestId: string;
  destination: string;
  amountWei: string;
  chainId: number;
  evmNonce: number | null;
  maxFeePerGas: string | null;
  maxPriorityFeePerGas: string | null;
  gasLimit: number | null;
  intentParamsHash: string;
  paramsHash: string;
  state: PaymentIntentState;
  version: number;
  ownerToken: string | null;
  nearKeyScope: string | null;
  evmSenderScope: string | null;
  nearPublicKey: string | null;
  nearAccessKeyNonce: string | null;
  nearTxHash: string | null;
  contractDecision: ContractDecision | null;
  contractStatus: ContractSigningState | null;
  nearFinality: NearFinalityState | null;
  receiptSummary: string | null;
  evmSettlement: 'unverified';
  attemptCount: number;
  lastError: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PaymentAttemptRecord {
  attemptId: string;
  scopeKey: string;
  attemptNumber: number;
  nearTxHash: string;
  nearAccessKeyNonce: string;
  nearPublicKey: string;
  /** Locally computed payload hash (lowercase hex, no 0x); null for legacy attempts. */
  payloadHash: string | null;
  /** Locally generated unsigned EVM tx (lowercase hex with 0x); null for legacy attempts. */
  unsignedTx: string | null;
  nearFinality: NearFinalityState;
  receiptSummary: string | null;
  outcome: AttemptOutcome;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CreateOrLoadIntentParams {
  network: string;
  contractAccount: string;
  agentAccount: string;
  intentId: string;
  clientRequestId: string;
  destination: string;
  amountWei: string;
  chainId: number;
}

export interface CreateOrLoadIntentResult {
  record: PaymentIntentRecord;
  created: boolean;
}

export interface MarkSignedLocalParams {
  scopeKey: string;
  expectedVersion: number;
  ownerToken: string;
  evmNonce: number;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  gasLimit: number;
  paramsHash: string;
  /** Locally computed payload hash (hex, optional 0x). Required by the SDK payment path. */
  payloadHash?: string;
  /** Locally generated unsigned EVM transaction (hex, optional 0x). Required by the SDK payment path. */
  unsignedTx?: string;
  nearPublicKey: string;
  nearAccessKeyNonce: string;
  nearTxHash: string;
  nearKeyScope: string;
}

export interface StorePermissionsReport {
  platform: NodeJS.Platform;
  directoryMode: number | null;
  dbMode: number | null;
  walMode: number | null;
  shmMode: number | null;
  backupMode: number | null;
  posixEnforced: boolean;
  warnings: string[];
}

export interface ExecutionLockRecord {
  lockScope: string;
  scopeKey: string;
  ownerToken: string;
  state: 'active' | 'ambiguous';
  acquiredAtMs: number;
}

export interface PaymentIntentStore {
  createOrLoadPrepared(params: CreateOrLoadIntentParams): CreateOrLoadIntentResult;
  getByScope(
    network: string,
    contractAccount: string,
    agentAccount: string,
    intentId: string,
  ): PaymentIntentRecord | null;
  getByClientRequestId(
    network: string,
    contractAccount: string,
    agentAccount: string,
    clientRequestId: string,
  ): PaymentIntentRecord | null;
  getAttempts(scopeKey: string): PaymentAttemptRecord[];
  /** Read-only inspection of active/ambiguous execution locks for an intent. */
  getExecutionLocks(scopeKey: string): ExecutionLockRecord[];
  /** Verify required lock scopes are ALREADY held atomically by `ownerToken`. */
  assertLocksHeld(scopeKey: string, ownerToken: string, lockScopes: string[]): void;
  /** Atomically acquire execution ownership + single-flight scope locks (CAS). */
  acquireExecutionLock(params: {
    scopeKey: string;
    expectedVersion: number;
    lockScopes: string[];
    evmSenderScope?: string;
    nearKeyScope?: string;
  }): { record: PaymentIntentRecord; ownerToken: string };
  /** Add an additional lock scope (e.g. `near_key:...`) while holding ownership. */
  attachLockScope(params: {
    scopeKey: string;
    ownerToken: string;
    lockScope: string;
    nearKeyScope?: string;
  }): void;
  /** Release execution locks ONLY when definitively resolved (never on Ambiguous). */
  releaseExecutionLocks(scopeKey: string, ownerToken: string): void;
  /** Mark all locks for `scopeKey` as `ambiguous` so other intents remain blocked. */
  markLocksAmbiguous(scopeKey: string): void;
  /** Monotonic NEAR access-key nonce allocation with `u64::MAX` overflow guard. */
  allocateNearKeyNonce(
    network: string,
    agentAccount: string,
    publicKey: string,
    chainAccessKeyNonce: bigint,
  ): bigint;
  markSignedLocal(params: MarkSignedLocalParams): {
    record: PaymentIntentRecord;
    attempt: PaymentAttemptRecord;
  };
  markSubmitting(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken: string;
    attemptId: string;
  }): PaymentIntentRecord;
  markAmbiguous(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken?: string;
    lastError: string;
    contractDecision?: ContractDecision | null;
    contractStatus?: ContractSigningState | null;
    nearFinality?: NearFinalityState | null;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord;
  markFinalizedSigned(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken: string;
    contractDecision: ContractDecision;
    contractStatus: ContractSigningState | null;
    nearFinality: NearFinalityState;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord;
  markFinalizedBlocked(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken?: string;
    lastError: string;
    nearFinality: NearFinalityState;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord;
  markFinalizedFailure(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken?: string;
    lastError: string;
    contractDecision?: ContractDecision | null;
    contractStatus?: ContractSigningState | null;
    nearFinality?: NearFinalityState;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord;
  reconcileUpdate(params: {
    scopeKey: string;
    expectedVersion: number;
    state?: PaymentIntentState;
    contractDecision?: ContractDecision | null;
    contractStatus?: ContractSigningState | null;
    nearFinality?: NearFinalityState | null;
    receiptSummary?: string | null;
    lastError?: string | null;
    releaseLocksIfTerminal?: boolean;
  }): PaymentIntentRecord;
  /**
   * Manual retry transitions are DISABLED in this release.
   * Always throws while preserving all historical `payment_attempts`.
   */
  authorizeManualRetry(scopeKey: string, operatorConfirmedFailure: boolean): PaymentIntentRecord;
  /**
   * Explicit operator recovery for ONE stopped submission (no automatic startup
   * sweep and no timeout-based lock stealing). Keeps locks held & attempts intact.
   */
  recoverInterruptedSubmission(
    scopeKey: string,
    operatorConfirmedProcessStopped: boolean,
  ): PaymentIntentRecord;
  /**
   * Explicit operator recovery for an interrupted `Prepared` intent that holds
   * execution locks but has NO persisted attempt/submission evidence.
   *
   * Trust assumption: the operator confirms the original execution process has
   * stopped and that no supported execution path submitted this intent. In the
   * supported SDK transport, attempt evidence is persisted (markSignedLocal)
   * before any network submission, so `Prepared` + zero attempts + null tx
   * evidence proves no submission occurred via that transport.
   *
   * On success the intent moves irreversibly to `FinalizedFailure` (local
   * abort; never reused/retryable), ownership is invalidated, and ONLY this
   * intent's locks are deleted. Allocated NEAR nonces are preserved (never
   * rolled back). No signing, submission, or automatic retry occurs.
   */
  recoverPreparedIntent(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken: string;
    operatorConfirmedProcessStopped: boolean;
  }): PaymentIntentRecord;
  getPermissionReport(): StorePermissionsReport;
  close(): void;
}

const INTENT_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

export function validateIntentId(intentId: string): string {
  if (typeof intentId !== 'string' || !INTENT_ID_RE.test(intentId)) {
    throw new Error('invalid intent_id format');
  }
  return intentId;
}

/** Default SQLite path outside the repository (`~/.agentfence/payment-intents.sqlite`). */
export function defaultIntentDbPath(): string {
  return join(homedir(), '.agentfence', 'payment-intents.sqlite');
}

export function makeIntentScopeKey(
  network: string,
  contractAccount: string,
  agentAccount: string,
  intentId: string,
): string {
  return `${network}|${contractAccount}|${agentAccount}|${intentId}`;
}

export function makeNearKeyScope(
  network: string,
  agentAccount: string,
  publicKey: string,
): string {
  return `near_key:${network}|${agentAccount}|${publicKey}`;
}

export function makeEvmSenderScope(chainId: number, evmSenderAddress: string): string {
  return `evm_sender:${chainId}|${evmSenderAddress.toLowerCase()}`;
}

export function buildIntentParamsHash(params: {
  destination: string;
  amountWei: string;
  chainId: number;
}): string {
  const canonical = `${params.destination.toLowerCase()}|${params.amountWei}|${params.chainId}`;
  return createHash('sha256').update(canonical).digest('hex');
}

const ALLOWED_TRANSITIONS: Record<PaymentIntentState, ReadonlySet<PaymentIntentState>> = {
  Prepared: new Set(['SignedLocal', 'Ambiguous', 'FinalizedFailure']),
  SignedLocal: new Set(['Submitting', 'Ambiguous', 'FinalizedFailure']),
  Submitting: new Set(['Ambiguous', 'FinalizedSigned', 'FinalizedBlocked', 'FinalizedFailure']),
  Ambiguous: new Set(['FinalizedSigned', 'FinalizedBlocked', 'FinalizedFailure']),
  FinalizedSigned: new Set([]),
  FinalizedBlocked: new Set([]),
  // Gate B-b: manual retry transitions are disabled; all three terminal states are irreversible.
  FinalizedFailure: new Set([]),
};

export function assertValidIntentTransition(
  from: PaymentIntentState,
  to: PaymentIntentState,
): void {
  if (from === to) return;
  if (!ALLOWED_TRANSITIONS[from].has(to)) {
    throw new Error(`illegal payment-intent state transition: ${from} -> ${to}`);
  }
}

export const PAYMENT_INTENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS payment_intents (
  scope_key TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  contract_account TEXT NOT NULL,
  agent_account TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  amount_wei TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  evm_nonce INTEGER,
  max_fee_per_gas TEXT,
  max_priority_fee_per_gas TEXT,
  gas_limit INTEGER,
  intent_params_hash TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'Prepared',
    'SignedLocal',
    'Submitting',
    'Ambiguous',
    'FinalizedSigned',
    'FinalizedBlocked',
    'FinalizedFailure'
  )),
  version INTEGER NOT NULL DEFAULT 0,
  owner_token TEXT,
  near_key_scope TEXT,
  evm_sender_scope TEXT,
  near_public_key TEXT,
  near_access_key_nonce TEXT,
  near_tx_hash TEXT,
  contract_decision TEXT CHECK (contract_decision IS NULL OR contract_decision IN ('Allowed','Blocked')),
  contract_status TEXT CHECK (contract_status IS NULL OR contract_status IN ('Signing','Signed','SigningAmbiguous')),
  near_finality TEXT CHECK (near_finality IS NULL OR near_finality IN ('pending','succeeded','failed','unknown')),
  receipt_summary TEXT,
  evm_settlement TEXT NOT NULL DEFAULT 'unverified' CHECK (evm_settlement = 'unverified'),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (network, contract_account, agent_account, intent_id),
  UNIQUE (network, contract_account, agent_account, client_request_id)
);

CREATE TABLE IF NOT EXISTS payment_attempts (
  attempt_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  near_tx_hash TEXT NOT NULL UNIQUE,
  near_access_key_nonce TEXT NOT NULL,
  near_public_key TEXT NOT NULL,
  near_finality TEXT NOT NULL CHECK (near_finality IN ('pending','succeeded','failed','unknown')),
  receipt_summary TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN (
    'signed_local',
    'submitting',
    'ambiguous',
    'tx_failed',
    'tx_succeeded_blocked',
    'tx_succeeded_allowed',
    'tx_succeeded_unknown'
  )),
  payload_hash TEXT,
  unsigned_tx TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (scope_key, attempt_number)
);

CREATE TABLE IF NOT EXISTS execution_locks (
  lock_scope TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  owner_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','ambiguous')),
  acquired_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS near_key_nonces (
  key_scope TEXT PRIMARY KEY,
  last_allocated_nonce TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
`;

function rowToRecord(row: Record<string, unknown>): PaymentIntentRecord {
  return {
    scopeKey: String(row.scope_key),
    network: String(row.network),
    contractAccount: String(row.contract_account),
    agentAccount: String(row.agent_account),
    intentId: String(row.intent_id),
    clientRequestId: String(row.client_request_id),
    destination: String(row.destination),
    amountWei: String(row.amount_wei),
    chainId: Number(row.chain_id),
    evmNonce: row.evm_nonce === null || row.evm_nonce === undefined ? null : Number(row.evm_nonce),
    maxFeePerGas: row.max_fee_per_gas === null ? null : String(row.max_fee_per_gas),
    maxPriorityFeePerGas:
      row.max_priority_fee_per_gas === null ? null : String(row.max_priority_fee_per_gas),
    gasLimit: row.gas_limit === null || row.gas_limit === undefined ? null : Number(row.gas_limit),
    intentParamsHash: String(row.intent_params_hash),
    paramsHash: String(row.params_hash),
    state: String(row.state) as PaymentIntentState,
    version: Number(row.version ?? 0),
    ownerToken: row.owner_token === null || row.owner_token === undefined ? null : String(row.owner_token),
    nearKeyScope: row.near_key_scope === null || row.near_key_scope === undefined ? null : String(row.near_key_scope),
    evmSenderScope:
      row.evm_sender_scope === null || row.evm_sender_scope === undefined
        ? null
        : String(row.evm_sender_scope),
    nearPublicKey: row.near_public_key === null ? null : String(row.near_public_key),
    nearAccessKeyNonce:
      row.near_access_key_nonce === null ? null : String(row.near_access_key_nonce),
    nearTxHash: row.near_tx_hash === null ? null : String(row.near_tx_hash),
    contractDecision:
      row.contract_decision === null || row.contract_decision === undefined
        ? null
        : (String(row.contract_decision) as ContractDecision),
    contractStatus:
      row.contract_status === null ? null : (String(row.contract_status) as ContractSigningState),
    nearFinality:
      row.near_finality === null ? null : (String(row.near_finality) as NearFinalityState),
    receiptSummary:
      row.receipt_summary === null || row.receipt_summary === undefined
        ? null
        : String(row.receipt_summary),
    evmSettlement: 'unverified',
    attemptCount: Number(row.attempt_count ?? 0),
    lastError: row.last_error === null ? null : String(row.last_error),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function rowToAttempt(row: Record<string, unknown>): PaymentAttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    scopeKey: String(row.scope_key),
    attemptNumber: Number(row.attempt_number),
    nearTxHash: String(row.near_tx_hash),
    nearAccessKeyNonce: String(row.near_access_key_nonce),
    nearPublicKey: String(row.near_public_key),
    payloadHash:
      row.payload_hash === null || row.payload_hash === undefined
        ? null
        : String(row.payload_hash),
    unsignedTx:
      row.unsigned_tx === null || row.unsigned_tx === undefined
        ? null
        : String(row.unsigned_tx),
    nearFinality: String(row.near_finality) as NearFinalityState,
    receiptSummary:
      row.receipt_summary === null || row.receipt_summary === undefined
        ? null
        : String(row.receipt_summary),
    outcome: String(row.outcome) as AttemptOutcome,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function tryChmod600(filePath: string, warnings: string[], label: string): number | null {
  if (!existsSync(filePath)) return null;
  if (process.platform === 'win32') {
    warnings.push(`${label}: Owner-only permissions not enforced on this platform.`);
    try {
      return statSync(filePath).mode & 0o777;
    } catch {
      return null;
    }
  }
  try {
    chmodSync(filePath, 0o600);
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      warnings.push(`${label}: permission verification failed (expected 0600, got 0${mode.toString(8)})`);
    }
    return mode;
  } catch {
    warnings.push(`${label}: failed to enforce 0600 permissions`);
    return null;
  }
}

export class SqlitePaymentIntentStore implements PaymentIntentStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private permissionsReport: StorePermissionsReport;

  constructor(dbPath: string = defaultIntentDbPath()) {
    validatePersistentSqlitePath(dbPath);
    this.dbPath = dbPath;
    const warnings: string[] = [];
    let dirMode: number | null = null;
    if (dbPath !== ':memory:') {
      const parent = dirname(dbPath);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (process.platform === 'win32') {
        warnings.push('directory: Owner-only permissions not enforced on this platform.');
      } else {
        try {
          chmodSync(parent, 0o700);
          dirMode = statSync(parent).mode & 0o777;
          if ((dirMode & 0o077) !== 0) {
            warnings.push(`directory: permission verification failed (expected 0700, got 0${dirMode.toString(8)})`);
          }
        } catch {
          warnings.push('directory: failed to enforce 0700 permissions');
        }
        // POSIX: pre-create DB file with mode 0600 BEFORE SQLite opens it (no process.umask()).
        if (!existsSync(dbPath)) {
          let fd: number | null = null;
          try {
            fd = openSync(dbPath, constants.O_CREAT | constants.O_RDWR, 0o600);
          } catch {
            warnings.push('db: failed to pre-create database file with mode 0600');
          } finally {
            if (fd !== null) closeSync(fd);
          }
        }
      }
    }

    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = FULL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      // Run integrity check first (fails closed with redacted error on corrupt DB).
      const integrity = this.db.prepare('PRAGMA quick_check;').get() as
        | Record<string, unknown>
        | undefined;
      if (!integrity || Object.values(integrity)[0] !== 'ok') {
        throw new Error('payment-intent SQLite database failed integrity check');
      }
      const backupMode = this.migrateIfNeeded(warnings);
      const dbMode = dbPath === ':memory:' ? null : tryChmod600(dbPath, warnings, 'db');
      const walMode = dbPath === ':memory:' ? null : tryChmod600(`${dbPath}-wal`, warnings, 'wal');
      const shmMode = dbPath === ':memory:' ? null : tryChmod600(`${dbPath}-shm`, warnings, 'shm');
      this.permissionsReport = {
        platform: process.platform,
        directoryMode: dirMode,
        dbMode,
        walMode,
        shmMode,
        backupMode,
        posixEnforced: process.platform !== 'win32' && warnings.length === 0,
        warnings,
      };
    } catch (e) {
      try {
        this.db.close();
      } catch {
        // Ignore close failure during failed open cleanup.
      }
      throw e;
    }
  }

  /**
   * Safe atomic migration from Phase 3B (v1) to Phase 3B.1 (v2) preserving all history.
   * Creates a consistent SQLite snapshot backup via `VACUUM INTO` before mutating a
   * file-backed pre-v2 database so WAL state is captured atomically.
   * Never manufactures `Allowed`/`Signed` evidence from a legacy `FinalizedSuccess` label alone.
   */
  private migrateIfNeeded(warnings: string[]): number | null {
    const versionRow = this.db.prepare('PRAGMA user_version;').get() as
      | { user_version?: number }
      | undefined;
    const currentVersion = Number(versionRow?.user_version ?? 0);
    if (currentVersion > SCHEMA_VERSION) {
      throw new Error('payment-intent database schema version is newer than supported');
    }

    const existingTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payment_intents'")
      .get() as { name?: string } | undefined;

    const needsMigration = Boolean(existingTable) && currentVersion < SCHEMA_VERSION;

    // Fast path: already at v2 with existing table.
    if (existingTable && !needsMigration) {
      this.db.exec(PAYMENT_INTENT_SCHEMA_SQL);
      return null;
    }

    // Take a consistent pre-migration backup snapshot (WAL-safe via VACUUM INTO).
    let backupMode: number | null = null;
    if (needsMigration && this.dbPath !== ':memory:') {
      let backupPath = `${this.dbPath}.v${currentVersion}-backup.sqlite`;
      let suffix = 1;
      while (existsSync(backupPath)) {
        backupPath = `${this.dbPath}.v${currentVersion}-backup-${suffix}.sqlite`;
        suffix += 1;
      }
      this.db.prepare('VACUUM INTO ?').run(backupPath);
      backupMode = tryChmod600(backupPath, warnings, 'backup');
    }

    this.withImmediateTx(() => {
      if (!existingTable) {
        this.db.exec(PAYMENT_INTENT_SCHEMA_SQL);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
        return;
      }

      // Inspect legacy columns so missing v2 columns default cleanly during rebuild.
      const cols = this.db
        .prepare('PRAGMA table_info(payment_intents);')
        .all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      const colOr = (name: string, fallbackSql: string) =>
        colNames.has(name) ? name : fallbackSql;
      const decisionExpr = colOr('contract_decision', 'NULL');

      // Rebuild payment_intents so the v2 CHECK constraint (including FinalizedSigned,
      // FinalizedBlocked, FinalizedFailure) and UNIQUE constraints are strictly enforced.
      const v2TableSql = PAYMENT_INTENT_SCHEMA_SQL.replace(
        'CREATE TABLE IF NOT EXISTS payment_intents (',
        'CREATE TABLE payment_intents_v2 (',
      );
      this.db.exec('DROP TABLE IF EXISTS payment_intents_v2;');
      this.db.exec(
        v2TableSql.slice(0, v2TableSql.indexOf('CREATE TABLE IF NOT EXISTS payment_attempts')),
      );

      // Strict historical evidence rules (never manufacture Allowed/Signed):
      // - FinalizedSuccess -> FinalizedSigned ONLY when contract_status = 'Signed',
      //   near_finality = 'succeeded', and contract_decision is NULL or 'Allowed'.
      // - Incomplete or contradictory FinalizedSuccess -> Ambiguous.
      // - FinalizedFailure with contract_decision = 'Blocked' and NULL status -> FinalizedBlocked.
      // - Contradictory FinalizedFailure ('Blocked' with non-null status) -> Ambiguous.
      this.db.exec(`
        INSERT INTO payment_intents_v2 (
          scope_key, network, contract_account, agent_account, intent_id,
          client_request_id, destination, amount_wei, chain_id,
          evm_nonce, max_fee_per_gas, max_priority_fee_per_gas, gas_limit,
          intent_params_hash, params_hash, state, version, owner_token,
          near_key_scope, evm_sender_scope, near_public_key, near_access_key_nonce,
          near_tx_hash, contract_decision, contract_status, near_finality,
          receipt_summary, evm_settlement, attempt_count, last_error,
          created_at_ms, updated_at_ms
        )
        SELECT
          scope_key, network, contract_account, agent_account, intent_id,
          client_request_id, destination, amount_wei, chain_id,
          evm_nonce, max_fee_per_gas, max_priority_fee_per_gas, gas_limit,
          intent_params_hash, params_hash,
          CASE
            WHEN state = 'FinalizedSuccess'
              AND COALESCE(contract_status, '') = 'Signed'
              AND COALESCE(near_finality, '') = 'succeeded'
              AND (${decisionExpr} IS NULL OR ${decisionExpr} = 'Allowed')
              THEN 'FinalizedSigned'
            WHEN state = 'FinalizedSuccess'
              THEN 'Ambiguous'
            WHEN state = 'FinalizedFailure'
              AND COALESCE(${decisionExpr}, '') = 'Blocked'
              AND contract_status IS NULL
              THEN 'FinalizedBlocked'
            WHEN state = 'FinalizedFailure'
              AND COALESCE(${decisionExpr}, '') = 'Blocked'
              AND contract_status IS NOT NULL
              THEN 'Ambiguous'
            ELSE state
          END,
          ${colOr('version', '0')},
          ${colOr('owner_token', 'NULL')},
          ${colOr('near_key_scope', 'NULL')},
          ${colOr('evm_sender_scope', 'NULL')},
          near_public_key,
          near_access_key_nonce,
          near_tx_hash,
          CASE
            WHEN state = 'FinalizedSuccess'
              AND COALESCE(contract_status, '') = 'Signed'
              AND COALESCE(near_finality, '') = 'succeeded'
              AND (${decisionExpr} IS NULL OR ${decisionExpr} = 'Allowed')
              THEN 'Allowed'
            ELSE ${decisionExpr}
          END,
          contract_status,
          near_finality,
          ${colOr('receipt_summary', 'NULL')},
          evm_settlement,
          ${colOr('attempt_count', '0')},
          CASE
            WHEN state = 'FinalizedSuccess'
              AND NOT (
                COALESCE(contract_status, '') = 'Signed'
                AND COALESCE(near_finality, '') = 'succeeded'
                AND (${decisionExpr} IS NULL OR ${decisionExpr} = 'Allowed')
              )
              THEN COALESCE(last_error || '; ', '') || 'migrated legacy FinalizedSuccess lacked consistent Allowed/Signed evidence; preserved as Ambiguous'
            WHEN state = 'FinalizedFailure'
              AND COALESCE(${decisionExpr}, '') = 'Blocked'
              AND contract_status IS NOT NULL
              THEN COALESCE(last_error || '; ', '') || 'migrated legacy FinalizedFailure had contradictory Blocked+status evidence; preserved as Ambiguous'
            ELSE last_error
          END,
          created_at_ms,
          updated_at_ms
        FROM payment_intents;
      `);
      this.db.exec('DROP TABLE payment_intents;');
      this.db.exec('ALTER TABLE payment_intents_v2 RENAME TO payment_intents;');

      // Ensure auxiliary v2 tables exist.
      this.db.exec(PAYMENT_INTENT_SCHEMA_SQL);

      // Backfill existing v1 rows that already have a near_tx_hash into payment_attempts
      // so zero historical transaction-attempt evidence is ever lost on migration.
      const legacyRows = this.db
        .prepare(
          `SELECT * FROM payment_intents
           WHERE near_tx_hash IS NOT NULL AND attempt_count = 0`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of legacyRows) {
        const scopeKey = String(row.scope_key);
        const txHash = String(row.near_tx_hash);
        const state = String(row.state);
        const outcome: AttemptOutcome =
          state === 'FinalizedFailure'
            ? 'tx_failed'
            : state === 'FinalizedBlocked'
              ? 'tx_succeeded_blocked'
              : state === 'FinalizedSigned'
                ? String(row.contract_status) === 'Signed'
                  ? 'tx_succeeded_allowed'
                  : 'tx_succeeded_unknown'
                : state === 'Submitting'
                  ? 'submitting'
                  : state === 'SignedLocal'
                    ? 'signed_local'
                    : 'ambiguous';
        const now = Number(row.updated_at_ms ?? Date.now());
        this.db
          .prepare(
            `INSERT OR IGNORE INTO payment_attempts (
              attempt_id, scope_key, attempt_number, near_tx_hash,
              near_access_key_nonce, near_public_key, near_finality,
              receipt_summary, outcome, created_at_ms, updated_at_ms
            ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `migrated-${txHash}`,
            scopeKey,
            txHash,
            String(row.near_access_key_nonce ?? '0'),
            String(row.near_public_key ?? 'unknown'),
            String(row.near_finality ?? 'unknown'),
            row.receipt_summary === null || row.receipt_summary === undefined
              ? null
              : String(row.receipt_summary),
            outcome,
            Number(row.created_at_ms ?? now),
            now,
          );
        this.db
          .prepare('UPDATE payment_intents SET attempt_count = 1 WHERE scope_key = ?')
          .run(scopeKey);
      }

      // v3: add nullable payload-evidence columns to historical attempts.
      // Legacy rows keep NULL evidence and must stay unresolved -- never invented.
      const attemptCols = this.db
        .prepare("PRAGMA table_info(payment_attempts);")
        .all() as Array<{ name?: string }>;
      const attemptColNames = new Set(attemptCols.map((c) => String(c.name)));
      if (!attemptColNames.has('payload_hash')) {
        this.db.exec('ALTER TABLE payment_attempts ADD COLUMN payload_hash TEXT;');
      }
      if (!attemptColNames.has('unsigned_tx')) {
        this.db.exec('ALTER TABLE payment_attempts ADD COLUMN unsigned_tx TEXT;');
      }

      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
    return backupMode;
  }

  getPermissionReport(): StorePermissionsReport {
    return { ...this.permissionsReport, warnings: [...this.permissionsReport.warnings] };
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure when already rolled back.
      }
      throw e;
    }
  }

  private selectByScopeKey(scopeKey: string): PaymentIntentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM payment_intents WHERE scope_key = ?')
      .get(scopeKey) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  }

  private requireCasUpdate(
    scopeKey: string,
    expectedVersion: number,
    changes: number | bigint,
  ): PaymentIntentRecord {
    if (Number(changes) !== 1) {
      throw new Error(
        `stale write rejected (CAS conflict on version ${expectedVersion} for intent)`,
      );
    }
    const updated = this.selectByScopeKey(scopeKey);
    if (!updated) throw new Error('payment intent missing after update');
    return updated;
  }

  private updateAttemptOutcome(
    attemptId: string | undefined,
    nearFinality: NearFinalityState | null | undefined,
    receiptSummary: string | null | undefined,
    outcome: AttemptOutcome | undefined,
    now: number,
  ): void {
    if (!attemptId) return;
    this.db
      .prepare(
        `UPDATE payment_attempts SET
          near_finality = COALESCE(?, near_finality),
          receipt_summary = COALESCE(?, receipt_summary),
          outcome = COALESCE(?, outcome),
          updated_at_ms = ?
         WHERE attempt_id = ?`,
      )
      .run(nearFinality ?? null, receiptSummary ?? null, outcome ?? null, now, attemptId);
  }

  createOrLoadPrepared(params: CreateOrLoadIntentParams): CreateOrLoadIntentResult {
    const intentId = validateIntentId(params.intentId);
    const scopeKey = makeIntentScopeKey(
      params.network,
      params.contractAccount,
      params.agentAccount,
      intentId,
    );
    const canonicalDest = params.destination.toLowerCase();
    const intentParamsHash = buildIntentParamsHash({
      destination: canonicalDest,
      amountWei: params.amountWei,
      chainId: params.chainId,
    });
    const now = Date.now();

    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(scopeKey);
      if (existing) {
        if (existing.intentParamsHash !== intentParamsHash) {
          throw new Error('intent_id reused with conflicting payment parameters');
        }
        return { record: existing, created: false };
      }

      const byClientId = this.db
        .prepare(
          `SELECT * FROM payment_intents
           WHERE network = ? AND contract_account = ? AND agent_account = ? AND client_request_id = ?`,
        )
        .get(
          params.network,
          params.contractAccount,
          params.agentAccount,
          params.clientRequestId,
        ) as Record<string, unknown> | undefined;
      if (byClientId) {
        throw new Error('client_request_id is already bound to a different payment intent');
      }

      this.db
        .prepare(
          `INSERT INTO payment_intents (
            scope_key, network, contract_account, agent_account, intent_id,
            client_request_id, destination, amount_wei, chain_id,
            intent_params_hash, params_hash, state, version,
            evm_settlement, attempt_count, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Prepared', 0, 'unverified', 0, ?, ?)`,
        )
        .run(
          scopeKey,
          params.network,
          params.contractAccount,
          params.agentAccount,
          intentId,
          params.clientRequestId,
          canonicalDest,
          params.amountWei,
          params.chainId,
          intentParamsHash,
          intentParamsHash,
          now,
          now,
        );

      const created = this.selectByScopeKey(scopeKey);
      if (!created) throw new Error('failed to read back newly inserted payment intent');
      return { record: created, created: true };
    });
  }

  getByScope(
    network: string,
    contractAccount: string,
    agentAccount: string,
    intentId: string,
  ): PaymentIntentRecord | null {
    return this.selectByScopeKey(
      makeIntentScopeKey(network, contractAccount, agentAccount, intentId),
    );
  }

  getByClientRequestId(
    network: string,
    contractAccount: string,
    agentAccount: string,
    clientRequestId: string,
  ): PaymentIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM payment_intents
         WHERE network = ? AND contract_account = ? AND agent_account = ? AND client_request_id = ?`,
      )
      .get(network, contractAccount, agentAccount, clientRequestId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  }

  getAttempts(scopeKey: string): PaymentAttemptRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM payment_attempts WHERE scope_key = ? ORDER BY attempt_number ASC')
      .all(scopeKey) as Array<Record<string, unknown>>;
    return rows.map(rowToAttempt);
  }

  getExecutionLocks(scopeKey: string): ExecutionLockRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM execution_locks WHERE scope_key = ? ORDER BY lock_scope ASC')
      .all(scopeKey) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      lockScope: String(row.lock_scope),
      scopeKey: String(row.scope_key),
      ownerToken: String(row.owner_token),
      state: String(row.state) as 'active' | 'ambiguous',
      acquiredAtMs: Number(row.acquired_at_ms),
    }));
  }

  assertLocksHeld(scopeKey: string, ownerToken: string, lockScopes: string[]): void {
    for (const lockScope of lockScopes) {
      const row = this.db
        .prepare('SELECT scope_key, owner_token FROM execution_locks WHERE lock_scope = ?')
        .get(lockScope) as { scope_key?: string; owner_token?: string } | undefined;
      if (!row || row.scope_key !== scopeKey || row.owner_token !== ownerToken) {
        throw new Error(
          `required execution lock not held atomically (${lockScope.split(':')[0]}); aborting before signing`,
        );
      }
    }
  }

  acquireExecutionLock(params: {
    scopeKey: string;
    expectedVersion: number;
    lockScopes: string[];
    evmSenderScope?: string;
    nearKeyScope?: string;
  }): { record: PaymentIntentRecord; ownerToken: string } {
    const ownerToken = randomUUID();
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (existing.version !== params.expectedVersion) {
        throw new Error('stale write rejected during execution lock acquisition');
      }
      if (existing.state !== 'Prepared') {
        throw new Error(`cannot acquire execution ownership from state ${existing.state}`);
      }
      if (existing.ownerToken !== null) {
        throw new Error('payment intent is already owned by an active execution');
      }
      for (const lockScope of params.lockScopes) {
        const holder = this.db
          .prepare('SELECT scope_key, state FROM execution_locks WHERE lock_scope = ?')
          .get(lockScope) as { scope_key?: string; state?: string } | undefined;
        if (holder && holder.scope_key !== params.scopeKey) {
          throw new Error(
            `conflicting unresolved execution holds lock (${holder.state}); single-flight blocked`,
          );
        }
      }
      for (const lockScope of params.lockScopes) {
        this.db
          .prepare(
            `INSERT INTO execution_locks (lock_scope, scope_key, owner_token, state, acquired_at_ms)
             VALUES (?, ?, ?, 'active', ?)
             ON CONFLICT(lock_scope) DO UPDATE SET
               owner_token = excluded.owner_token,
               state = 'active',
               acquired_at_ms = excluded.acquired_at_ms
             WHERE execution_locks.scope_key = excluded.scope_key`,
          )
          .run(lockScope, params.scopeKey, ownerToken, now);
      }
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            owner_token = ?,
            evm_sender_scope = COALESCE(?, evm_sender_scope),
            near_key_scope = COALESCE(?, near_key_scope),
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = 'Prepared' AND owner_token IS NULL`,
        )
        .run(
          ownerToken,
          params.evmSenderScope ?? null,
          params.nearKeyScope ?? null,
          now,
          params.scopeKey,
          params.expectedVersion,
        );
      return {
        record: this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes),
        ownerToken,
      };
    });
  }

  attachLockScope(params: {
    scopeKey: string;
    ownerToken: string;
    lockScope: string;
    nearKeyScope?: string;
  }): void {
    const now = Date.now();
    this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing || existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected while attaching lock scope');
      }
      const holder = this.db
        .prepare('SELECT scope_key, state FROM execution_locks WHERE lock_scope = ?')
        .get(params.lockScope) as { scope_key?: string; state?: string } | undefined;
      if (holder && holder.scope_key !== params.scopeKey) {
        throw new Error(
          `conflicting unresolved execution holds signing-key lock (${holder.state}); single-flight blocked`,
        );
      }
      this.db
        .prepare(
          `INSERT INTO execution_locks (lock_scope, scope_key, owner_token, state, acquired_at_ms)
           VALUES (?, ?, ?, 'active', ?)
           ON CONFLICT(lock_scope) DO UPDATE SET
             owner_token = excluded.owner_token,
             state = 'active',
             acquired_at_ms = excluded.acquired_at_ms
           WHERE execution_locks.scope_key = excluded.scope_key`,
        )
        .run(params.lockScope, params.scopeKey, params.ownerToken, now);
      if (params.nearKeyScope) {
        this.db
          .prepare('UPDATE payment_intents SET near_key_scope = ?, updated_at_ms = ? WHERE scope_key = ? AND owner_token = ?')
          .run(params.nearKeyScope, now, params.scopeKey, params.ownerToken);
      }
    });
  }

  releaseExecutionLocks(scopeKey: string, ownerToken: string): void {
    this.withImmediateTx(() => {
      this.db
        .prepare('DELETE FROM execution_locks WHERE scope_key = ? AND owner_token = ?')
        .run(scopeKey, ownerToken);
      this.db
        .prepare('UPDATE payment_intents SET owner_token = NULL WHERE scope_key = ? AND owner_token = ?')
        .run(scopeKey, ownerToken);
    });
  }

  markLocksAmbiguous(scopeKey: string): void {
    this.withImmediateTx(() => {
      this.db
        .prepare("UPDATE execution_locks SET state = 'ambiguous' WHERE scope_key = ?")
        .run(scopeKey);
    });
  }

  allocateNearKeyNonce(
    network: string,
    agentAccount: string,
    publicKey: string,
    chainAccessKeyNonce: bigint,
  ): bigint {
    if (chainAccessKeyNonce < 0n || chainAccessKeyNonce >= U64_MAX) {
      throw new Error('NEAR access-key nonce out of valid u64 bounds');
    }
    const keyScope = `${network}|${agentAccount}|${publicKey}`;
    const now = Date.now();
    return this.withImmediateTx(() => {
      const row = this.db
        .prepare('SELECT last_allocated_nonce FROM near_key_nonces WHERE key_scope = ?')
        .get(keyScope) as { last_allocated_nonce?: string } | undefined;
      const stored = row?.last_allocated_nonce ? BigInt(row.last_allocated_nonce) : 0n;
      const base = chainAccessKeyNonce > stored ? chainAccessKeyNonce : stored;
      if (base >= U64_MAX) {
        throw new Error('NEAR access-key nonce overflow (reached u64::MAX)');
      }
      const next = base + 1n;
      this.db
        .prepare(
          `INSERT INTO near_key_nonces (key_scope, last_allocated_nonce, updated_at_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(key_scope) DO UPDATE SET
             last_allocated_nonce = excluded.last_allocated_nonce,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(keyScope, next.toString(), now);
      return next;
    });
  }

  markSignedLocal(params: MarkSignedLocalParams): {
    record: PaymentIntentRecord;
    attempt: PaymentAttemptRecord;
  } {
    const now = Date.now();
    const attemptId = randomUUID();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in markSignedLocal');
      }
      assertValidIntentTransition(existing.state, 'SignedLocal');
      const attemptNumber = existing.attemptCount + 1;

      // Immutable local payment evidence (when supplied by the SDK payment
      // path). Legacy direct store calls may omit it (stored NULL); such
      // attempts can never finalize via reconciliation.
      let payloadHash: string | null = null;
      let unsignedTx: string | null = null;
      if (params.payloadHash !== undefined || params.unsignedTx !== undefined) {
        const rawPayload = (params.payloadHash ?? '').replace(/^0x/, '').toLowerCase();
        const rawUnsigned = (params.unsignedTx ?? '').replace(/^0x/, '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(rawPayload)) {
          throw new Error('markSignedLocal requires a valid 64-hex payloadHash');
        }
        if (!/^[0-9a-f]+$/.test(rawUnsigned) || rawUnsigned.length % 2 !== 0) {
          throw new Error('markSignedLocal requires valid even-length unsignedTx hex');
        }
        payloadHash = rawPayload;
        unsignedTx = `0x${rawUnsigned}`;
      }

      this.db
        .prepare(
          `INSERT INTO payment_attempts (
            attempt_id, scope_key, attempt_number, near_tx_hash,
            near_access_key_nonce, near_public_key, near_finality,
            receipt_summary, outcome, payload_hash, unsigned_tx,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, 'signed_local', ?, ?, ?, ?)`,
        )
        .run(
          attemptId,
          params.scopeKey,
          attemptNumber,
          params.nearTxHash,
          params.nearAccessKeyNonce,
          params.nearPublicKey,
          payloadHash,
          unsignedTx,
          now,
          now,
        );

      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            evm_nonce = ?, max_fee_per_gas = ?, max_priority_fee_per_gas = ?, gas_limit = ?,
            params_hash = ?, near_key_scope = ?, near_public_key = ?, near_access_key_nonce = ?,
            near_tx_hash = ?, attempt_count = ?, state = 'SignedLocal',
            version = version + 1, updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = 'Prepared' AND owner_token = ?`,
        )
        .run(
          params.evmNonce,
          params.maxFeePerGas,
          params.maxPriorityFeePerGas,
          params.gasLimit,
          params.paramsHash,
          params.nearKeyScope,
          params.nearPublicKey,
          params.nearAccessKeyNonce,
          params.nearTxHash,
          attemptNumber,
          now,
          params.scopeKey,
          params.expectedVersion,
          params.ownerToken,
        );
      const record = this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
      const attemptRow = this.db
        .prepare('SELECT * FROM payment_attempts WHERE attempt_id = ?')
        .get(attemptId) as Record<string, unknown>;
      return { record, attempt: rowToAttempt(attemptRow) };
    });
  }

  markSubmitting(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken: string;
    attemptId: string;
  }): PaymentIntentRecord {
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in markSubmitting');
      }
      if (existing.state !== 'SignedLocal') {
        throw new Error(`cannot enter Submitting from state ${existing.state}`);
      }
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'Submitting', near_finality = 'pending',
            version = version + 1, updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = 'SignedLocal' AND owner_token = ?`,
        )
        .run(now, params.scopeKey, params.expectedVersion, params.ownerToken);
      this.updateAttemptOutcome(params.attemptId, 'pending', null, 'submitting', now);
      return this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
    });
  }

  markAmbiguous(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken?: string;
    lastError: string;
    contractDecision?: ContractDecision | null;
    contractStatus?: ContractSigningState | null;
    nearFinality?: NearFinalityState | null;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord {
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (params.ownerToken !== undefined && existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in markAmbiguous');
      }
      assertValidIntentTransition(existing.state, 'Ambiguous');
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'Ambiguous',
            contract_decision = COALESCE(?, contract_decision),
            contract_status = COALESCE(?, contract_status),
            near_finality = COALESCE(?, near_finality),
            receipt_summary = COALESCE(?, receipt_summary),
            last_error = ?,
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = ?`,
        )
        .run(
          params.contractDecision ?? null,
          params.contractStatus ?? null,
          params.nearFinality ?? 'unknown',
          params.receiptSummary ?? null,
          params.lastError,
          now,
          params.scopeKey,
          params.expectedVersion,
          existing.state,
        );
      this.db
        .prepare("UPDATE execution_locks SET state = 'ambiguous' WHERE scope_key = ?")
        .run(params.scopeKey);
      this.updateAttemptOutcome(
        params.attemptId,
        params.nearFinality ?? 'unknown',
        params.receiptSummary ?? null,
        params.attemptOutcome ?? 'ambiguous',
        now,
      );
      return this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
    });
  }

  markFinalizedSigned(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken: string;
    contractDecision: ContractDecision;
    contractStatus: ContractSigningState | null;
    nearFinality: NearFinalityState;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord {
    if (params.contractDecision !== 'Allowed' || params.contractStatus !== 'Signed') {
      throw new Error(
        'cannot mark FinalizedSigned without Allowed decision and Signed contract status',
      );
    }
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (!params.ownerToken || existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in markFinalizedSigned');
      }
      assertValidIntentTransition(existing.state, 'FinalizedSigned');
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'FinalizedSigned',
            owner_token = NULL,
            contract_decision = ?,
            contract_status = ?,
            near_finality = ?,
            receipt_summary = COALESCE(?, receipt_summary),
            last_error = NULL,
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = ?`,
        )
        .run(
          params.contractDecision,
          params.contractStatus,
          params.nearFinality,
          params.receiptSummary ?? null,
          now,
          params.scopeKey,
          params.expectedVersion,
          existing.state,
        );
      this.db.prepare('DELETE FROM execution_locks WHERE scope_key = ?').run(params.scopeKey);
      this.updateAttemptOutcome(
        params.attemptId,
        params.nearFinality,
        params.receiptSummary ?? null,
        params.attemptOutcome ?? 'tx_succeeded_allowed',
        now,
      );
      return this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
    });
  }

  markFinalizedBlocked(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken?: string;
    lastError: string;
    nearFinality: NearFinalityState;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord {
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (params.ownerToken !== undefined && existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in markFinalizedBlocked');
      }
      assertValidIntentTransition(existing.state, 'FinalizedBlocked');
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'FinalizedBlocked',
            owner_token = NULL,
            contract_decision = 'Blocked',
            contract_status = NULL,
            near_finality = ?,
            receipt_summary = COALESCE(?, receipt_summary),
            last_error = ?,
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = ?`,
        )
        .run(
          params.nearFinality,
          params.receiptSummary ?? null,
          params.lastError,
          now,
          params.scopeKey,
          params.expectedVersion,
          existing.state,
        );
      this.db.prepare('DELETE FROM execution_locks WHERE scope_key = ?').run(params.scopeKey);
      this.updateAttemptOutcome(
        params.attemptId,
        params.nearFinality,
        params.receiptSummary ?? null,
        params.attemptOutcome ?? 'tx_succeeded_blocked',
        now,
      );
      return this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
    });
  }

  markFinalizedFailure(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken?: string;
    lastError: string;
    contractDecision?: ContractDecision | null;
    contractStatus?: ContractSigningState | null;
    nearFinality?: NearFinalityState;
    receiptSummary?: string | null;
    attemptId?: string;
    attemptOutcome?: AttemptOutcome;
  }): PaymentIntentRecord {
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (params.ownerToken !== undefined && existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in markFinalizedFailure');
      }
      assertValidIntentTransition(existing.state, 'FinalizedFailure');
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'FinalizedFailure',
            owner_token = NULL,
            contract_decision = COALESCE(?, contract_decision),
            contract_status = COALESCE(?, contract_status),
            near_finality = ?,
            receipt_summary = COALESCE(?, receipt_summary),
            last_error = ?,
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = ?`,
        )
        .run(
          params.contractDecision ?? null,
          params.contractStatus ?? null,
          params.nearFinality ?? 'failed',
          params.receiptSummary ?? null,
          params.lastError,
          now,
          params.scopeKey,
          params.expectedVersion,
          existing.state,
        );
      this.db.prepare('DELETE FROM execution_locks WHERE scope_key = ?').run(params.scopeKey);
      this.updateAttemptOutcome(
        params.attemptId,
        params.nearFinality ?? 'failed',
        params.receiptSummary ?? null,
        params.attemptOutcome ?? 'tx_failed',
        now,
      );
      return this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
    });
  }

  reconcileUpdate(params: {
    scopeKey: string;
    expectedVersion: number;
    state?: PaymentIntentState;
    contractDecision?: ContractDecision | null;
    contractStatus?: ContractSigningState | null;
    nearFinality?: NearFinalityState | null;
    receiptSummary?: string | null;
    lastError?: string | null;
    releaseLocksIfTerminal?: boolean;
  }): PaymentIntentRecord {
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (existing.version !== params.expectedVersion) {
        throw new Error('stale write rejected during reconciliation');
      }
      const nextState = params.state ?? existing.state;
      assertValidIntentTransition(existing.state, nextState);
      if (nextState === 'FinalizedSigned') {
        if (params.contractDecision !== 'Allowed' || params.contractStatus !== 'Signed') {
          throw new Error(
            'cannot reconcile to FinalizedSigned without Allowed decision and Signed contract status',
          );
        }
      }
      if (nextState === 'FinalizedBlocked') {
        if (params.contractDecision !== 'Blocked' || (params.contractStatus ?? null) !== null) {
          throw new Error(
            'cannot reconcile to FinalizedBlocked without Blocked decision and null contract status',
          );
        }
      }
      const isTerminal =
        nextState === 'FinalizedSigned' ||
        nextState === 'FinalizedBlocked' ||
        nextState === 'FinalizedFailure';
      const clearOwner = isTerminal && params.releaseLocksIfTerminal !== false;
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = ?,
            owner_token = CASE WHEN ? THEN NULL ELSE owner_token END,
            contract_decision = COALESCE(?, contract_decision),
            contract_status = COALESCE(?, contract_status),
            near_finality = COALESCE(?, near_finality),
            receipt_summary = COALESCE(?, receipt_summary),
            last_error = COALESCE(?, last_error),
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = ?`,
        )
        .run(
          nextState,
          clearOwner ? 1 : 0,
          params.contractDecision ?? null,
          params.contractStatus ?? null,
          params.nearFinality ?? null,
          params.receiptSummary ?? null,
          params.lastError ?? null,
          now,
          params.scopeKey,
          params.expectedVersion,
          existing.state,
        );
      if (clearOwner) {
        this.db.prepare('DELETE FROM execution_locks WHERE scope_key = ?').run(params.scopeKey);
      } else if (nextState === 'Ambiguous') {
        this.db
          .prepare("UPDATE execution_locks SET state = 'ambiguous' WHERE scope_key = ?")
          .run(params.scopeKey);
      }
      return this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
    });
  }

  authorizeManualRetry(_scopeKey: string, _operatorConfirmedFailure: boolean): PaymentIntentRecord {
    // Gate B-b: manual retry transitions are explicitly disabled in this release.
    // All terminal states (FinalizedSigned, FinalizedBlocked, FinalizedFailure) are
    // strictly irreversible, and all historical payment_attempts remain preserved.
    throw new Error(
      'manual retry transitions are disabled in this release; terminal intents cannot be reopened (historical payment_attempts preserved)',
    );
  }

  recoverInterruptedSubmission(
    scopeKey: string,
    operatorConfirmedProcessStopped: boolean,
  ): PaymentIntentRecord {
    if (!operatorConfirmedProcessStopped) {
      throw new Error(
        'explicit recovery requires confirmation that the original execution process has stopped',
      );
    }
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (existing.state !== 'Submitting' && existing.state !== 'SignedLocal') {
        throw new Error(
          `cannot recover intent in state ${existing.state} (only SignedLocal or Submitting)`,
        );
      }
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'Ambiguous',
            owner_token = NULL,
            near_finality = 'unknown',
            last_error = 'explicit operator recovery after stopped process; manual reconciliation required',
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = ?`,
        )
        .run(now, scopeKey, existing.version, existing.state);
      // Keep locks held in `ambiguous` state so no conflicting intent bypasses recovery!
      this.db
        .prepare("UPDATE execution_locks SET state = 'ambiguous' WHERE scope_key = ?")
        .run(scopeKey);
      return this.requireCasUpdate(scopeKey, existing.version, res.changes);
    });
  }

  recoverPreparedIntent(params: {
    scopeKey: string;
    expectedVersion: number;
    ownerToken: string;
    operatorConfirmedProcessStopped: boolean;
  }): PaymentIntentRecord {
    if (!params.operatorConfirmedProcessStopped) {
      throw new Error(
        'explicit Prepared recovery requires confirmation that the original execution process has stopped',
      );
    }
    if (!params.ownerToken) {
      throw new Error('stale owner token rejected in recoverPreparedIntent');
    }
    const now = Date.now();
    return this.withImmediateTx(() => {
      const existing = this.selectByScopeKey(params.scopeKey);
      if (!existing) throw new Error('payment intent not found');
      if (existing.state !== 'Prepared') {
        throw new Error(
          `cannot recover Prepared intent in state ${existing.state} (only Prepared with no attempt evidence is eligible)`,
        );
      }
      if (existing.version !== params.expectedVersion) {
        throw new Error('stale version rejected in recoverPreparedIntent');
      }
      if (existing.ownerToken !== params.ownerToken) {
        throw new Error('stale owner token rejected in recoverPreparedIntent');
      }
      // Pre-submission safety: no persisted attempt and no submission evidence.
      // Any attempt row, NEAR tx hash, or signed-local fields mean the intent
      // progressed beyond this recovery point and must NOT be lock-released.
      const attemptRow = this.db
        .prepare('SELECT COUNT(*) AS n FROM payment_attempts WHERE scope_key = ?')
        .get(params.scopeKey) as { n?: number } | undefined;
      if (Number(attemptRow?.n ?? 0) > 0) {
        throw new Error('refusing Prepared recovery: persisted attempt evidence exists');
      }
      if (
        existing.nearTxHash !== null ||
        existing.evmNonce !== null ||
        existing.nearAccessKeyNonce !== null ||
        existing.nearPublicKey !== null
      ) {
        throw new Error('refusing Prepared recovery: submission/signing evidence exists on intent');
      }
      // Exact lock-set validation (before any mutation): the intent's recorded
      // evmSenderScope + nearKeyScope must be present, distinct, and held by
      // lock rows belonging to THIS intent with the current owner token in
      // 'active' state. Any missing/partial/mismatched/unexpected lock fails
      // closed and rolls back the whole transaction.
      const expectedScopes = [existing.evmSenderScope, existing.nearKeyScope];
      if (
        expectedScopes.some((s) => typeof s !== 'string' || s.trim() === '') ||
        expectedScopes[0] === expectedScopes[1]
      ) {
        throw new Error('refusing Prepared recovery: recorded execution lock scopes missing or inconsistent');
      }
      const lockRows = this.db
        .prepare('SELECT lock_scope, scope_key, owner_token, state FROM execution_locks WHERE scope_key = ?')
        .all(params.scopeKey) as Array<Record<string, unknown>>;
      if (lockRows.length !== expectedScopes.length) {
        throw new Error('refusing Prepared recovery: execution lock set does not exactly match recorded scopes');
      }
      for (const lockScope of expectedScopes) {
        const byScope = this.db
          .prepare('SELECT scope_key, owner_token, state FROM execution_locks WHERE lock_scope = ?')
          .get(lockScope) as { scope_key?: string; owner_token?: string; state?: string } | undefined;
        if (!byScope || byScope.scope_key !== params.scopeKey) {
          throw new Error('refusing Prepared recovery: expected lock held by another intent or missing');
        }
        if (byScope.owner_token !== existing.ownerToken) {
          throw new Error('refusing Prepared recovery: lock owner token mismatch');
        }
        if (byScope.state !== 'active') {
          throw new Error('refusing Prepared recovery: lock state is not active');
        }
        const mine = lockRows.find((r) => String(r.lock_scope) === lockScope);
        if (!mine || String(mine.owner_token) !== existing.ownerToken || String(mine.state) !== 'active') {
          throw new Error('refusing Prepared recovery: inconsistent lock record for scope');
        }
      }
      assertValidIntentTransition(existing.state, 'FinalizedFailure');
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET
            state = 'FinalizedFailure',
            owner_token = NULL,
            near_finality = 'unknown',
            last_error = 'explicit operator recovery of interrupted Prepared intent (original process confirmed stopped, no attempt evidence); local abort, manual review required',
            version = version + 1,
            updated_at_ms = ?
           WHERE scope_key = ? AND version = ? AND state = 'Prepared' AND owner_token = ?`,
        )
        .run(now, params.scopeKey, params.expectedVersion, params.ownerToken);
      const record = this.requireCasUpdate(params.scopeKey, params.expectedVersion, res.changes);
      // CAS succeeded: release ONLY this intent's locks, verifying the delete
      // affected exactly the validated lock set. NEAR nonce allocation history
      // (near_key_nonces) is intentionally preserved, never rolled back.
      const del = this.db.prepare('DELETE FROM execution_locks WHERE scope_key = ?').run(params.scopeKey);
      if (Number(del.changes) !== expectedScopes.length) {
        throw new Error('refusing Prepared recovery: lock deletion did not affect exactly the validated lock set');
      }
      return record;
    });
  }

  close(): void {
    this.db.close();
  }
}
