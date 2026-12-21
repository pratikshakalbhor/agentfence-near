// agentfence-sdk: minimal TypeScript client for the agentfence contract.
// The agent holds only a function-call key; the SDK never needs (or logs)
// anything beyond that key.
import { contracts, chainAdapters } from 'chainsig.js';
import {
  actions,
  baseDecode,
  baseEncode,
  createTransaction,
  encodeTransaction,
  JsonRpcProvider,
  KeyPair,
  KeyPairSigner,
} from 'near-api-js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  SqlitePaymentIntentStore,
  validateIntentId,
  validatePersistentSqlitePath,
  defaultIntentDbPath,
  makeIntentScopeKey,
  makeNearKeyScope,
  makeEvmSenderScope,
  buildIntentParamsHash,
  type PaymentIntentStore,
  type PaymentIntentRecord,
  type PaymentIntentState,
  type ContractDecision,
  type ContractSigningState,
  type NearFinalityState,
  type AttemptOutcome,
  type PaymentAttemptRecord,
  type StorePermissionsReport,
} from './intent-store.js';
import {
  loadPaymentGrantRegistryFile,
  resolveAndVerifyGrant,
  verifyPaymentAgainstGrant,
  type PaymentGrant,
  type PaymentGrantRegistry,
} from './payment-grants.js';

export {
  SqlitePaymentIntentStore,
  validateIntentId,
  validatePersistentSqlitePath,
  defaultIntentDbPath,
  makeIntentScopeKey,
  makeNearKeyScope,
  makeEvmSenderScope,
  buildIntentParamsHash,
  PAYMENT_INTENT_SCHEMA_SQL,
  SCHEMA_VERSION,
  U64_MAX,
  assertValidIntentTransition,
  type PaymentIntentStore,
  type PaymentIntentRecord,
  type PaymentAttemptRecord,
  type PaymentIntentState,
  type ContractDecision,
  type ContractSigningState,
  type NearFinalityState,
  type AttemptOutcome,
  type StorePermissionsReport,
  type CreateOrLoadIntentParams,
  type CreateOrLoadIntentResult,
  type MarkSignedLocalParams,
} from './intent-store.js';
export {
  validatePaymentGrant,
  parsePaymentGrantRegistry,
  loadPaymentGrantRegistryFile,
  verifyPaymentAgainstGrant,
  resolveAndVerifyGrant,
  makeGrantKey,
  type PaymentGrant,
  type PaymentGrantRegistry,
} from './payment-grants.js';
import {
  createPublicClient,
  http,
  serializeTransaction,
  keccak256,
  recoverAddress,
  getAddress,
  toHex,
  type Hex,
} from 'viem';
import { sepolia } from 'viem/chains';
import type { PublicClient } from 'viem';

export const MAX_FEE_WEI = 5_000_000_000_000_000n;
export const GAS_LIMIT = 21000n;
export const MIN_MAX_FEE_PER_GAS = 1_000_000_000n; // 1 gwei
export const MIN_MAX_PRIORITY_FEE_PER_GAS = 100_000_000n; // 0.1 gwei
export const MIN_TIMELOCK_DELAY_NANOS = 600_000_000_000n; // 10 minutes
export const DEFAULT_TIMELOCK_DELAY_NANOS = 3_600_000_000_000n; // 1 hour
export const MAX_TIMELOCK_DELAY_NANOS = 604_800_000_000_000n; // 7 days
export const SEPOLIA_RPC_DEFAULT = 'https://ethereum-sepolia-rpc.publicnode.com';
export const NEAR_RPC_DEFAULT = 'https://test.rpc.fastnear.com';

const LOSSLESS_UINT_FIELDS = new Set([
  'created_at',
  'execute_after',
  'updated_at',
  'timestamp',
  'timelock_delay_nanos',
  'delay_nanos',
]);

/**
 * Parse JSON while preserving large integer fields (nanosecond timestamps,
 * delays) as exact decimal strings so JS IEEE-754 `Number` never rounds them.
 */
export function parseLosslessJson<T = unknown>(rawJson: string): T {
  const quoted = rawJson.replace(
    /"([a-z_]+)"\s*:\s*(\d+)/g,
    (match, key: string, digits: string) =>
      LOSSLESS_UINT_FIELDS.has(key) ? `"${key}":"${digits}"` : match,
  );
  return JSON.parse(quoted) as T;
}

/** Validate a non-negative integer without silent JS Number precision loss. */
export function toUintBigInt(value: bigint | string | number, fieldName: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new AgentFenceError('CONFIG', `${fieldName} must be non-negative`);
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0) {
      throw new AgentFenceError(
        'CONFIG',
        `${fieldName} must be a safe non-negative integer (use string or bigint for large values)`,
      );
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    return BigInt(value);
  }
  throw new AgentFenceError('CONFIG', `${fieldName} must be a non-negative integer string or bigint`);
}

export type AgentFenceErrorCode =
  | 'CONFIG'
  | 'ADDRESS_FORMAT'
  | 'FEE_CAP'
  | 'PAYLOAD_MISMATCH'
  | 'SIGNATURE_MISSING'
  | 'SIGNER_MISMATCH'
  | 'NONCE_MISMATCH'
  | 'NETWORK';

export class AgentFenceError extends Error {
  readonly code: AgentFenceErrorCode;
  constructor(code: AgentFenceErrorCode, message: string) {
    super(message);
    this.name = 'AgentFenceError';
    this.code = code;
  }
}

export interface Policy {
  per_tx_limit: string;
  daily_cap: string;
  paused: boolean;
}

export interface AuditEntry {
  id: number;
  timestamp: number;
  agent_id: string;
  destination: string;
  amount: string;
  decision: 'Allowed' | 'Blocked';
  reason: string | null;
}

export type RequestStatus = 'Signing' | 'Signed' | 'SigningAmbiguous';
export type BroadcastStatus =
  | 'NotBroadcast'
  | 'BroadcastPending'
  | 'Confirmed'
  | 'Unknown';

export interface RequestRecord {
  id: number;
  client_request_id: string;
  agent_id: string;
  destination: string;
  amount: string;
  max_fee: string;
  reserved: string;
  evm_nonce: number;
  status: RequestStatus;
  broadcast_status: BroadcastStatus;
  observed_tx_hash: string | null;
  observed_by: string | null;
  observation_verified: false;
  reason: string | null;
  day_index: number;
  refunded: boolean;
  mpc_deposit_encumbered: boolean;
  audit_id: number;
  payload_hash: string | null;
  unsigned_tx: string | null;
  created_at: string | number;
  updated_at: string | number;
}

export interface RateWindow {
  window_index: number;
  request_count: number;
  blocked_audit_count: number;
  day_index: number;
  daily_request_count: number;
}

export interface BroadcastObservationLabel {
  status: BroadcastStatus;
  observationVerified: false;
  label: string;
}

export type ProposalStatus = 'Pending' | 'Executed' | 'Cancelled';

export type GovernanceAction =
  | { RegisterAgent: { agent_id: string; per_tx_limit: string; daily_cap: string } }
  | { AddDestination: { agent_id: string; destination: string } }
  | { IncreaseLimits: { agent_id: string; per_tx_limit: string; daily_cap: string } }
  | { ReactivateAgent: { agent_id: string } }
  | { SetTimelockDelay: { delay_nanos: string | number } };

export interface GovernanceProposal {
  id: number;
  action: GovernanceAction;
  status: ProposalStatus;
  proposer: string;
  ownership_epoch: number;
  agent_policy_version: number | null;
  global_config_version: number;
  created_at: string | number;
  execute_after: string | number;
}

export interface GovernanceStatus {
  owner: string;
  pending_owner: string | null;
  guardian: string | null;
  global_paused: boolean;
  timelock_delay_nanos: string | number;
  ownership_epoch: number;
  global_config_version: number;
  pending_proposal_count: number;
  retained_proposal_count: number;
  agent_retained_proposal_count: number;
  max_retained_proposals: number;
  max_agent_retained_proposals: number;
  max_pending_proposals_per_agent: number;
  revoked_agents_count: number;
}

export interface GovernanceCallSpec {
  method: string;
  /** Exact JSON string with lossless numeric encoding for u64 fields (like delays). */
  argsJson: string;
  gas: string;
  deposit: string;
}

const NEAR_ACCOUNT_ID_RE = /^[a-z0-9._-]{2,64}$/;

export function validateNearAccountId(accountId: string, fieldName = 'account_id'): string {
  if (typeof accountId !== 'string' || !NEAR_ACCOUNT_ID_RE.test(accountId) || accountId.includes('..')) {
    throw new AgentFenceError('CONFIG', `invalid NEAR ${fieldName}: ${JSON.stringify(accountId)}`);
  }
  return accountId;
}

/** Validate a timelock delay in nanoseconds ([10 minutes, 7 days]). */
export function validateTimelockDelayNanos(delay: bigint | string | number): bigint {
  const value = toUintBigInt(delay, 'delay_nanos');
  if (value < MIN_TIMELOCK_DELAY_NANOS || value > MAX_TIMELOCK_DELAY_NANOS) {
    throw new AgentFenceError(
      'CONFIG',
      `timelock delay ${value} must be within [${MIN_TIMELOCK_DELAY_NANOS}, ${MAX_TIMELOCK_DELAY_NANOS}] nanos`,
    );
  }
  return value;
}

/** Check whether a retained proposal is stale against live governance/policy versions. */
export function isProposalStale(
  proposal: GovernanceProposal,
  status: Pick<GovernanceStatus, 'ownership_epoch' | 'global_config_version'>,
  currentAgentPolicyVersion?: number,
): string | null {
  if (proposal.ownership_epoch !== status.ownership_epoch) {
    return 'ownership_epoch_changed';
  }
  if (proposal.global_config_version !== status.global_config_version) {
    return 'global_config_version_changed';
  }
  const hasAgentTarget =
    'RegisterAgent' in proposal.action ||
    'AddDestination' in proposal.action ||
    'IncreaseLimits' in proposal.action ||
    'ReactivateAgent' in proposal.action;
  if (hasAgentTarget && currentAgentPolicyVersion !== undefined) {
    if (proposal.agent_policy_version !== currentAgentPolicyVersion) {
      return 'agent_policy_version_changed';
    }
  }
  return null;
}

/** Build an atomic `new` initialization call with explicit `initial_delay_nanos` (defaults to 1 hour). */
export function buildInitCall(params: {
  owner: string;
  mpcAccount: string;
  initialDelayNanos?: bigint | string | number;
}): GovernanceCallSpec {
  const owner = validateNearAccountId(params.owner, 'owner');
  const mpcAccount = validateNearAccountId(params.mpcAccount, 'mpc_account');
  const delay = validateTimelockDelayNanos(
    params.initialDelayNanos ?? DEFAULT_TIMELOCK_DELAY_NANOS,
  );
  // Emit exact integer literal for Rust u64 without JS Number rounding.
  const argsJson = `{"owner":${JSON.stringify(owner)},"mpc_account":${JSON.stringify(mpcAccount)},"initial_delay_nanos":${delay.toString()}}`;
  return { method: 'new', argsJson, gas: '100000000000000', deposit: '0' };
}

export function buildProposeRegisterAgentCall(params: {
  agentId: string;
  perTxLimitWei: bigint | string;
  dailyCapWei: bigint | string;
}): GovernanceCallSpec {
  const agentId = validateNearAccountId(params.agentId, 'agent_id');
  const perTx = toUintBigInt(params.perTxLimitWei, 'per_tx_limit');
  const daily = toUintBigInt(params.dailyCapWei, 'daily_cap');
  if (perTx <= 0n || perTx > daily) {
    throw new AgentFenceError('CONFIG', 'require 0 < per_tx_limit <= daily_cap');
  }
  return {
    method: 'propose_register_agent',
    argsJson: JSON.stringify({
      agent_id: agentId,
      per_tx_limit: perTx.toString(),
      daily_cap: daily.toString(),
    }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildProposeAddDestinationCall(params: {
  agentId: string;
  destination: string;
}): GovernanceCallSpec {
  const agentId = validateNearAccountId(params.agentId, 'agent_id');
  const destination = normalizeDestination(params.destination);
  return {
    method: 'propose_add_destination',
    argsJson: JSON.stringify({ agent_id: agentId, destination }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildProposeLimitIncreaseCall(params: {
  agentId: string;
  perTxLimitWei: bigint | string;
  dailyCapWei: bigint | string;
}): GovernanceCallSpec {
  const agentId = validateNearAccountId(params.agentId, 'agent_id');
  const perTx = toUintBigInt(params.perTxLimitWei, 'per_tx_limit');
  const daily = toUintBigInt(params.dailyCapWei, 'daily_cap');
  if (perTx <= 0n || perTx > daily) {
    throw new AgentFenceError('CONFIG', 'require 0 < per_tx_limit <= daily_cap');
  }
  return {
    method: 'propose_limit_increase',
    argsJson: JSON.stringify({
      agent_id: agentId,
      per_tx_limit: perTx.toString(),
      daily_cap: daily.toString(),
    }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildProposeReactivateAgentCall(agentId: string): GovernanceCallSpec {
  return {
    method: 'propose_reactivate_agent',
    argsJson: JSON.stringify({ agent_id: validateNearAccountId(agentId, 'agent_id') }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildProposeTimelockDelayCall(delayNanos: bigint | string | number): GovernanceCallSpec {
  const delay = validateTimelockDelayNanos(delayNanos);
  return {
    method: 'propose_timelock_delay',
    argsJson: `{"delay_nanos":${delay.toString()}}`,
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildExecuteProposalCall(proposalId: bigint | string | number): GovernanceCallSpec {
  const id = toUintBigInt(proposalId, 'proposal_id');
  return {
    method: 'execute_proposal',
    argsJson: `{"proposal_id":${id.toString()}}`,
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildCancelProposalCall(proposalId: bigint | string | number): GovernanceCallSpec {
  const id = toUintBigInt(proposalId, 'proposal_id');
  return {
    method: 'cancel_proposal',
    argsJson: `{"proposal_id":${id.toString()}}`,
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildPruneInvalidatedCall(limit: bigint | string | number = 32): GovernanceCallSpec {
  const n = toUintBigInt(limit, 'limit');
  return {
    method: 'prune_invalidated',
    argsJson: `{"limit":${n.toString()}}`,
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildSetGuardianCall(guardian: string | null): GovernanceCallSpec {
  return {
    method: 'set_guardian',
    argsJson: JSON.stringify({
      guardian: guardian === null ? null : validateNearAccountId(guardian, 'guardian'),
    }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildEmergencyPauseGlobalCall(): GovernanceCallSpec {
  return {
    method: 'emergency_pause_global',
    argsJson: '{}',
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildSetGlobalPausedCall(paused: boolean): GovernanceCallSpec {
  return {
    method: 'set_global_paused',
    argsJson: JSON.stringify({ paused }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildSetPolicyCall(params: {
  agentId: string;
  perTxLimitWei: bigint | string;
  dailyCapWei: bigint | string;
}): GovernanceCallSpec {
  const agentId = validateNearAccountId(params.agentId, 'agent_id');
  const perTx = toUintBigInt(params.perTxLimitWei, 'per_tx_limit');
  const daily = toUintBigInt(params.dailyCapWei, 'daily_cap');
  if (perTx <= 0n || perTx > daily) {
    throw new AgentFenceError('CONFIG', 'require 0 < per_tx_limit <= daily_cap');
  }
  return {
    method: 'set_policy',
    argsJson: JSON.stringify({
      agent_id: agentId,
      per_tx_limit: perTx.toString(),
      daily_cap: daily.toString(),
    }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildRemoveDestinationCall(params: {
  agentId: string;
  destination: string;
}): GovernanceCallSpec {
  return {
    method: 'remove_destination',
    argsJson: JSON.stringify({
      agent_id: validateNearAccountId(params.agentId, 'agent_id'),
      destination: normalizeDestination(params.destination),
    }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildSetPausedCall(agentId: string, paused: boolean): GovernanceCallSpec {
  return {
    method: 'set_paused',
    argsJson: JSON.stringify({
      agent_id: validateNearAccountId(agentId, 'agent_id'),
      paused,
    }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildRevokeAgentCall(agentId: string): GovernanceCallSpec {
  return {
    method: 'revoke_agent',
    argsJson: JSON.stringify({ agent_id: validateNearAccountId(agentId, 'agent_id') }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildProposeOwnerCall(newOwner: string): GovernanceCallSpec {
  return {
    method: 'propose_owner',
    argsJson: JSON.stringify({ new_owner: validateNearAccountId(newOwner, 'new_owner') }),
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildCancelOwnershipTransferCall(): GovernanceCallSpec {
  return {
    method: 'cancel_ownership_transfer',
    argsJson: '{}',
    gas: '100000000000000',
    deposit: '0',
  };
}

export function buildAcceptOwnershipCall(): GovernanceCallSpec {
  return {
    method: 'accept_ownership',
    argsJson: '{}',
    gas: '100000000000000',
    deposit: '0',
  };
}

export type RetrySafetyDecision =
  | {
      action: 'stop_in_flight' | 'stop_ambiguous' | 'stop_unknown';
      allowManualRetry: false;
      reason: string;
      requestStatus: RequestStatus | null;
    }
  | {
      action: 'use_existing';
      allowManualRetry: false;
      reason: string;
      requestStatus: 'Signed';
    }
  | {
      action: 'allow_manual_retry_same_id';
      allowManualRetry: true;
      reason: string;
      requestStatus: null;
      clientRequestId: string;
    };

/**
 * Evaluate whether retrying an ambiguous `request_spend` is safe after a timeout or RPC error.
 *
 * Rules:
 * - Never auto-retry an ambiguous signing operation or generate a new ID.
 * - `Signing` / `SigningAmbiguous` -> STOP.
 * - `Signed` -> reuse existing result; do NOT re-sign.
 * - Missing request record alone does NOT prove the original tx failed.
 * - Manual retry (same clientRequestId, nonce, and params) is permitted ONLY when
 *   original tx finality is confirmed `failed`, no conflicting tx is pending, and
 *   no request record exists.
 */
export function evaluateRetrySafety(params: {
  clientRequestId: string;
  originalTxFinality: 'succeeded' | 'failed' | 'pending' | 'unknown';
  conflictingTxPending: boolean;
  requestRecord: Pick<RequestRecord, 'status' | 'client_request_id'> | null;
}): RetrySafetyDecision {
  const clientRequestId = validateClientRequestId(params.clientRequestId);
  if (params.requestRecord) {
    if (params.requestRecord.status === 'Signed') {
      return {
        action: 'use_existing',
        allowManualRetry: false,
        reason: 'request is already Signed; reuse existing result instead of re-signing',
        requestStatus: 'Signed',
      };
    }
    if (params.requestRecord.status === 'Signing') {
      return {
        action: 'stop_in_flight',
        allowManualRetry: false,
        reason: 'request is currently Signing; STOP and wait for callback or timeout marking',
        requestStatus: 'Signing',
      };
    }
    return {
      action: 'stop_ambiguous',
      allowManualRetry: false,
      reason: 'request is SigningAmbiguous; STOP (reservation and nonce remain conservatively locked)',
      requestStatus: 'SigningAmbiguous',
    };
  }
  if (params.conflictingTxPending) {
    return {
      action: 'stop_in_flight',
      allowManualRetry: false,
      reason: 'a conflicting transaction is still pending; STOP',
      requestStatus: null,
    };
  }
  if (params.originalTxFinality !== 'failed') {
    return {
      action: 'stop_unknown',
      allowManualRetry: false,
      reason:
        'missing request record alone does not prove failure; verify finalized original transaction status first',
      requestStatus: null,
    };
  }
  return {
    action: 'allow_manual_retry_same_id',
    allowManualRetry: true,
    reason:
      'original transaction is confirmed failed, no conflicting tx is pending, and no request record exists; explicit manual retry allowed with the SAME clientRequestId, nonce, and parameters',
    requestStatus: null,
    clientRequestId,
  };
}

/** Explicitly label off-chain broadcast observations as unverified (never proven settlement). */
export function formatBroadcastObservation(record: Pick<RequestRecord, 'broadcast_status' | 'observation_verified'>): BroadcastObservationLabel {
  return {
    status: record.broadcast_status,
    observationVerified: false,
    label: `${record.broadcast_status} (UNVERIFIED off-chain observation — not proven settlement)`,
  };
}

export interface PayArgs {
  to: string; // plain 0x… address; SDK adds "evm:" prefix
  amountWei: bigint;
  broadcast?: boolean; // default false
  clientRequestId: string; // mandatory V2 idempotency key ([A-Za-z0-9._:-]{1,128})
  /**
   * Trusted business payment-intent ID (invoice/order/operator reference).
   * Mandatory for `pay()`: durable intent execution is fail-closed without it.
   */
  intentId: string;
}

export interface PayResult {
  decision: 'Allowed' | 'Blocked';
  reason?: string;
  clientRequestId: string;
  intentId?: string;
  nearTxHash?: string;
  payloadHash?: string;
  signedTx?: string;
  txHash?: string;
  receiptStatus?: 'success' | 'reverted';
  blockNumber?: string;
  etherscanUrl?: string;
}

export interface AgentFenceOptions {
  network: 'testnet';
  contractAccount: string;
  agentAccount: string;
  agentKeyFile?: string;
  agentKey?: string;
  evmRpcUrl?: string;
  nearRpcUrl?: string;
  nearRpcUrls?: string[];
  /** Dedicated transaction-submission RPC URL (zero automatic retries). */
  submissionRpcUrl?: string;
  /**
   * Persistent payment-intent store. Required for `pay()` (which can initiate
   * signing/submission); read-only methods remain available without it.
   * Defaults to none unless `intentDbPath` is provided.
   */
  intentStore?: PaymentIntentStore;
  /** Path to SQLite payment-intent DB outside the repo. Required (with intentStore unset) for `pay()`. */
  intentDbPath?: string;
  /** Structured host/operator-issued payment grant registry (F01). */
  grantRegistry?: PaymentGrantRegistry;
  /** Optional path to structured grant registry JSON reloaded on EVERY `pay()` call (F01). */
  grantRegistryFile?: string;
  /** Enforce mandatory structured payment grant validation inside `pay()` (true for autonomous paths). */
  requireGrant?: boolean;
  /** Optional fetch implementation override for submission transport testing. */
  submissionFetch?: typeof fetch;
  /** Optional fetch implementation override for read-only RPC testing. */
  readFetch?: typeof fetch;
}

export interface ReconcileIntentResult {
  intentId: string;
  clientRequestId: string;
  state: PaymentIntentState;
  nearTxHash: string | null;
  nearFinality: NearFinalityState | 'disagreement';
  contractDecision: ContractDecision | null;
  contractStatus: ContractSigningState | null;
  receiptSummary: string | null;
  rpcDisagreement: boolean;
  summary: string;
}

export interface SpendContractResult {
  decision: 'Allowed' | 'Blocked';
  reason: string | null;
  signature: {
    big_r: { affine_point: string };
    s: { scalar: string };
    recovery_id: number;
  } | null;
  payload_hash: string | null;
  unsigned_tx: string | null;
}

export interface SpendContractArgs {
  destination: string;
  amount: string;
  nonce: number;
  max_fee_per_gas: string;
  max_priority_fee_per_gas: string;
  gas_limit: number;
  client_request_id: string;
}

const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Validate mandatory V2 client_request_id format before calling NEAR. */
export function validateClientRequestId(id: string): string {
  if (typeof id !== 'string' || !CLIENT_REQUEST_ID_RE.test(id)) {
    throw new AgentFenceError(
      'CONFIG',
      `clientRequestId ${JSON.stringify(id)} must match ^[A-Za-z0-9._:-]{1,128}$`,
    );
  }
  return id;
}

/** Normalize "0x…" (or bare-hex) to the contract's "evm:0x…" form. */
export function normalizeDestination(to: string): string {
  const raw = to.startsWith('evm:') ? to.slice(4) : to;
  const hexBody = raw.startsWith('0x') ? raw.slice(2) : raw;
  if (
    !(raw.startsWith('0x') || to.startsWith('evm:')) ||
    hexBody.length !== 40 ||
    ![...hexBody].every((c) => /[0-9a-fA-F]/.test(c))
  ) {
    throw new AgentFenceError(
      'ADDRESS_FORMAT',
      `destination ${JSON.stringify(to)} is not a valid 0x address`,
    );
  }
  return `evm:0x${hexBody.toLowerCase()}`;
}

/** Expand a leading "~" (bare, "~/" or "~\") to os.homedir(). */
function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

export function publicClientFor(rpcUrl: string = SEPOLIA_RPC_DEFAULT): PublicClient {
  return createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
}

export async function deriveEvmAddress(
  contractAccount: string,
  agentAccount: string,
  rpcUrl: string = SEPOLIA_RPC_DEFAULT,
): Promise<{ address: `0x${string}`; path: string; publicKey: string }> {
  const path = `evm-sepolia-${agentAccount}`;
  const mpcContract = new contracts.ChainSignatureContract({
    networkId: 'testnet',
    contractId: 'v1.signer-prod.testnet',
  });
  const evmChain = new chainAdapters.evm.EVM({
    publicClient: publicClientFor(rpcUrl),
    contract: mpcContract,
  });
  const { address, publicKey } =
    await evmChain.deriveAddressAndPublicKey(contractAccount, path);
  return { address: address as `0x${string}`, path, publicKey };
}

export async function getNonceAndFees(
  address: `0x${string}`,
  rpcUrl: string = SEPOLIA_RPC_DEFAULT,
): Promise<{
  nonce: number;
  max_fee_per_gas: bigint;
  max_priority_fee_per_gas: bigint;
}> {
  const publicClient = publicClientFor(rpcUrl);
  const nonce = await publicClient.getTransactionCount({ address, blockTag: 'pending' });
  const feeData = await publicClient.estimateFeesPerGas();
  if (feeData.maxFeePerGas == null || feeData.maxPriorityFeePerGas == null) {
    throw new AgentFenceError('NETWORK', 'EVM RPC returned incomplete EIP-1559 fee data');
  }
  const { maxFeePerGas, maxPriorityFeePerGas } = feeData;
  const bump = (x: bigint) => (x * 110n) / 100n; // round up ~10%
  const max_fee_per_gas = bump(maxFeePerGas) > MIN_MAX_FEE_PER_GAS
    ? bump(maxFeePerGas)
    : MIN_MAX_FEE_PER_GAS;
  const max_priority_fee_per_gas =
    bump(maxPriorityFeePerGas) > MIN_MAX_PRIORITY_FEE_PER_GAS
      ? bump(maxPriorityFeePerGas)
      : MIN_MAX_PRIORITY_FEE_PER_GAS;
  return { nonce, max_fee_per_gas, max_priority_fee_per_gas };
}

const U64_MAX_NONCE = 18_446_744_073_709_551_615n;

function parseNonceObservation(value: unknown, label: string): bigint {
  let out: bigint;
  if (typeof value === 'bigint' && value >= 0n) {
    out = value;
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    out = BigInt(value);
  } else if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value.trim())) {
    out = BigInt(value.trim());
  } else {
    throw new AgentFenceError(
      'NONCE_MISMATCH',
      `malformed ${label} nonce observation: ${JSON.stringify(value)} (no signing or submission performed)`,
    );
  }
  if (out > U64_MAX_NONCE) {
    throw new AgentFenceError(
      'NONCE_MISMATCH',
      `${label} nonce observation out of u64 range: ${out.toString()} (no signing or submission performed)`,
    );
  }
  return out;
}

/**
 * Conservative EVM nonce consistency: the contract's expected nonce
 * (`get_next_nonce`, policy-authoritative, accounts for in-flight Signing
 * requests) must exactly equal Ethereum's pending account nonce for the
 * derived address. Matching observations do NOT prove settlement, inclusion,
 * or globally exclusive account control; the contract remains the final
 * authoritative admission check at `request_spend` time.
 */
export function assertEvmNonceConsistency(contractNonce: unknown, ethPendingNonce: unknown): bigint {
  const expected = parseNonceObservation(contractNonce, 'contract expected');
  const pending = parseNonceObservation(ethPendingNonce, 'Ethereum pending');
  if (pending < expected) {
    throw new AgentFenceError(
      'NONCE_MISMATCH',
      `Ethereum pending nonce ${pending.toString()} is behind contract expected nonce ${expected.toString()}; refusing to sign or submit (nonce mismatch)`,
    );
  }
  if (pending > expected) {
    throw new AgentFenceError(
      'NONCE_MISMATCH',
      `Ethereum pending nonce ${pending.toString()} is ahead of contract expected nonce ${expected.toString()}; refusing to sign or submit (nonce mismatch)`,
    );
  }
  return expected;
}

export function feeWithinCap(max_fee_per_gas: bigint, gas_limit = 21000): boolean {
  return max_fee_per_gas * BigInt(gas_limit) <= MAX_FEE_WEI;
}

export interface AttachedTx {
  signedTx: Hex;
  lowSApplied: boolean;
  r: bigint;
  s: bigint;
  yParity: number;
}

/** Serialize the unsigned EIP-1559 transaction locally and compute its keccak256 hash. */
export function buildUnsignedEvmTx(args: SpendContractArgs): {
  unsignedTx: Hex;
  payloadHash: string;
} {
  const unsignedTx = serializeTransaction({
    type: 'eip1559',
    chainId: 11155111,
    nonce: args.nonce,
    to: (args.destination.replace('evm:', '') as `0x${string}`),
    value: BigInt(args.amount),
    data: '0x',
    maxFeePerGas: BigInt(args.max_fee_per_gas),
    maxPriorityFeePerGas: BigInt(args.max_priority_fee_per_gas),
    gas: BigInt(args.gas_limit),
  });
  return {
    unsignedTx,
    payloadHash: keccak256(unsignedTx).slice(2).toLowerCase(),
  };
}

export function attachSignature(
  spendResult: SpendContractResult,
  args: SpendContractArgs,
): AttachedTx {
  if (!spendResult.signature)
    throw new AgentFenceError(
      'SIGNATURE_MISSING',
      'Allowed result without signature',
    );
  const sig = spendResult.signature;
  const point = sig.big_r?.affine_point ?? '';
  if (!/^(02|03)[0-9a-fA-F]{64}$/.test(point)) {
    throw new AgentFenceError('SIGNATURE_MISSING', 'invalid big_r.affine_point format');
  }
  const sHex = sig.s?.scalar ?? '';
  if (!/^[0-9a-fA-F]{1,64}$/.test(sHex)) {
    throw new AgentFenceError('SIGNATURE_MISSING', 'invalid s.scalar format');
  }
  if (sig.recovery_id !== 0 && sig.recovery_id !== 1) {
    throw new AgentFenceError('SIGNATURE_MISSING', 'invalid recovery_id (expected 0 or 1)');
  }
  const r = BigInt(`0x${point.slice(2)}`);
  const SECP256K1N =
    BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
  if (r === 0n || r >= SECP256K1N) {
    throw new AgentFenceError('SIGNATURE_MISSING', 'signature r out of curve range');
  }
  let s = BigInt(`0x${sHex}`);
  if (s === 0n || s >= SECP256K1N) {
    throw new AgentFenceError('SIGNATURE_MISSING', 'signature s out of curve range');
  }
  let yParity = sig.recovery_id;
  let lowSApplied = false;
  if (s > SECP256K1N / 2n) {
    s = SECP256K1N - s;
    yParity ^= 1;
    lowSApplied = true;
  }
  const signedTx = serializeTransaction(
    {
      type: 'eip1559',
      chainId: 11155111,
      nonce: args.nonce,
      to: (args.destination.replace('evm:', '') as `0x${string}`),
      value: BigInt(args.amount),
      data: '0x',
      maxFeePerGas: BigInt(args.max_fee_per_gas),
      maxPriorityFeePerGas: BigInt(args.max_priority_fee_per_gas),
      gas: BigInt(args.gas_limit),
    },
    { r: toHex(r, { size: 32 }), s: toHex(s, { size: 32 }), yParity },
  );
  return { signedTx, lowSApplied, r, s, yParity };
}

export async function recoverSigner(
  hash32: string,
  attached: AttachedTx,
): Promise<`0x${string}`> {
  const hash = (hash32.startsWith('0x') ? hash32 : `0x${hash32}`) as Hex;
  return getAddress(
    await recoverAddress({
      hash,
      signature: {
        r: toHex(attached.r, { size: 32 }),
        s: toHex(attached.s, { size: 32 }),
        yParity: attached.yParity,
      },
    }),
  );
}

type Deps = {
  deriveEvmAddress: (
    contractAccount: string,
    agentAccount: string,
    rpcUrl: string,
  ) => Promise<{ address: `0x${string}`; path: string; publicKey: string }>;
  getNonceAndFees: (
    address: `0x${string}`,
    rpcUrl: string,
  ) => Promise<{
    nonce: number;
    max_fee_per_gas: bigint;
    max_priority_fee_per_gas: bigint;
  }>;
  nearCallView: (
    method: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  nearRequestSpend: (
    args: SpendContractArgs,
  ) => Promise<SpendContractResult>;
  attachSignature: (
    result: SpendContractResult,
    args: SpendContractArgs,
  ) => AttachedTx;
  recoverSigner: (
    hash32: string,
    attached: AttachedTx,
  ) => Promise<`0x${string}`>;
  broadcastSepolia: (
    signedTx: Hex,
  ) => Promise<{ hash: `0x${string}`; status: string; blockNumber: bigint }>;
};

function parseNearRpcUrls(opts: AgentFenceOptions): string[] {
  const envUrls = (typeof process !== 'undefined' && process.env?.NEAR_RPC_URLS)
    ? process.env.NEAR_RPC_URLS.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const envUrl = (typeof process !== 'undefined' && process.env?.NEAR_RPC_URL)
    ? process.env.NEAR_RPC_URL.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const optUrls = Array.isArray(opts.nearRpcUrls) && opts.nearRpcUrls.length
    ? opts.nearRpcUrls.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const optUrl = opts.nearRpcUrl
    ? String(opts.nearRpcUrl).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const list = optUrls.length ? optUrls : (optUrl.length ? optUrl : (envUrls.length ? envUrls : (envUrl.length ? envUrl : [NEAR_RPC_DEFAULT])));
  const unique = Array.from(new Set(list));
  if (unique.length === 0) {
    throw new AgentFenceError(
      'CONFIG',
      'no NEAR RPC URL configured: set nearRpcUrl/nearRpcUrls or NEAR_RPC_URL/NEAR_RPC_URLS',
    );
  }
  return unique;
}

  /**
   * Read-only JSON-RPC retry policy: safe for `query` / `block` / tx-status views ONLY.
   * Transaction submission (`send_tx`) NEVER retries automatically in Phase 3B.
   */

function spendAmbiguousOrUnsafeError(
  err: unknown,
  context?: { intentId?: string; clientRequestId?: string; nearTxHash?: string | null },
): Error {
  const base = err instanceof Error ? err.message : String(err ?? 'unknown error');
  const meta = context?.nearTxHash
    ? ` (near_tx_hash=${context.nearTxHash}, intent_id=${context.intentId ?? 'n/a'}, client_request_id=${context.clientRequestId ?? 'n/a'})`
    : '';
  return new AgentFenceError(
    'NETWORK',
    `request_spend failed (${base})${meta}. Zero automatic retries performed; do not retry blindly — check \`agentfence audit\` before trying again (or call \`get_request_by_client_id\` / \`reconcileIntent\`).`,
  );
}

export class AgentFence {
  private readonly opts: AgentFenceOptions;
  private readonly nearRpcUrls: string[];
  private readonly submissionRpcUrl: string;
  private readonly nearRpcSkipUntil = new Map<string, number>();
  private nearRpcLastGood: string;
  private readonly evmRpcUrl: string;
  /** Read-only RPC provider (failover allowed across endpoints). */
  private provider: JsonRpcProvider;
  /** Dedicated transaction-submission provider with hidden retries DISABLED (`retries: 0`). */
  private readonly submissionProvider: JsonRpcProvider;
  private readonly intentStore: PaymentIntentStore | null;
  private readonly grantRegistry: PaymentGrantRegistry | null;
  private readonly grantRegistryFile: string | null;
  private readonly requireGrant: boolean;
  private readonly submissionFetch: typeof fetch;
  private readonly readFetch: typeof fetch;
  private lastRetainedNearTxHash: string | null = null;
  private readonly defaultNearRequestSpend: Deps['nearRequestSpend'];
  private readonly deps: Deps;

  constructor(opts: AgentFenceOptions) {
    if (opts.network !== 'testnet') {
      throw new AgentFenceError(
        'CONFIG',
        `network ${JSON.stringify(opts.network)} not supported (testnet only)`,
      );
    }
    if (!opts.contractAccount || !opts.agentAccount) {
      throw new AgentFenceError('CONFIG', 'contractAccount and agentAccount are required');
    }
    this.opts = opts;
    this.nearRpcUrls = parseNearRpcUrls(opts);
    const [firstNearRpcUrl] = this.nearRpcUrls;
    if (!firstNearRpcUrl) {
      throw new AgentFenceError(
        'CONFIG',
        'no NEAR RPC URL configured: set nearRpcUrl/nearRpcUrls or NEAR_RPC_URL/NEAR_RPC_URLS',
      );
    }
    this.nearRpcLastGood = firstNearRpcUrl;
    if (opts.intentDbPath !== undefined) {
      try {
        validatePersistentSqlitePath(opts.intentDbPath);
      } catch (e) {
        throw new AgentFenceError(
          'CONFIG',
          e instanceof Error ? e.message : 'intentDbPath must be a persistent filesystem path',
        );
      }
    }
    if (opts.intentStore !== undefined) {
      const requiredIntentStoreMethods = [
        'createOrLoadPrepared',
        'getByScope',
        'getByClientRequestId',
        'getAttempts',
        'getExecutionLocks',
        'assertLocksHeld',
        'acquireExecutionLock',
        'attachLockScope',
        'releaseExecutionLocks',
        'markLocksAmbiguous',
        'allocateNearKeyNonce',
        'markSignedLocal',
        'markSubmitting',
        'markAmbiguous',
        'markFinalizedSigned',
        'markFinalizedBlocked',
        'markFinalizedFailure',
        'reconcileUpdate',
        'authorizeManualRetry',
        'recoverInterruptedSubmission',
        'recoverPreparedIntent',
        'getPermissionReport',
        'close',
      ] as const;
      const candidate = opts.intentStore as unknown as Record<string, unknown>;
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        requiredIntentStoreMethods.some((method) => typeof candidate[method] !== 'function')
      ) {
        throw new AgentFenceError(
          'CONFIG',
          'intentStore must implement the complete PaymentIntentStore interface',
        );
      }
    }
    this.submissionRpcUrl = opts.submissionRpcUrl ?? firstNearRpcUrl;
    this.evmRpcUrl = opts.evmRpcUrl ?? SEPOLIA_RPC_DEFAULT;
    // Secrets are loaded by the caller-provided key material; the key
    // string itself is never logged.
    if (!opts.agentKey && !opts.agentKeyFile) {
      throw new AgentFenceError(
        'CONFIG',
        'agentKeyFile or agentKey (function-call key) is required',
      );
    }
    this.provider = new JsonRpcProvider(
      { url: this.nearRpcLastGood },
      { retries: 0, wait: 0, backoff: 1 },
    );
    this.submissionProvider = new JsonRpcProvider(
      { url: this.submissionRpcUrl },
      { retries: 0, wait: 0, backoff: 1 },
    );
    this.intentStore =
      opts.intentStore ??
      (opts.intentDbPath ? new SqlitePaymentIntentStore(opts.intentDbPath) : null);
    this.grantRegistry = opts.grantRegistry ?? null;
    this.grantRegistryFile = opts.grantRegistryFile ?? null;
    this.requireGrant = opts.requireGrant === true;
    this.submissionFetch = opts.submissionFetch ?? globalThis.fetch.bind(globalThis);
    this.readFetch = opts.readFetch ?? globalThis.fetch.bind(globalThis);
    this.defaultNearRequestSpend = async (args) => this.requestSpendRpc(args);
    this.deps = {
      deriveEvmAddress: (c, a, rpc) => deriveEvmAddress(c, a, rpc),
      getNonceAndFees: (addr, rpc) => getNonceAndFees(addr, rpc),
      nearCallView: (method, args) => this.callViewRpc(method, args),
      nearRequestSpend: this.defaultNearRequestSpend,
      attachSignature: (result, args) => attachSignature(result, args),
      recoverSigner: (hash, attached) => recoverSigner(hash, attached),
      broadcastSepolia: async (signedTx) =>
        broadcastSepolia(signedTx, this.evmRpcUrl),
    };
  }

  /** Expose the dedicated submission provider's retry config (must always be `retries: 0`). */
  getSubmissionRetryConfig(): { url: string; retries: number } {
    const opts = (this.submissionProvider as unknown as { options?: { retries?: number } }).options;
    return { url: this.submissionRpcUrl, retries: opts?.retries ?? -1 };
  }

  /** Return the configured persistent payment-intent store, if any. */
  getIntentStore(): PaymentIntentStore | null {
    return this.intentStore;
  }

  /** Explicitly allow callers to close the underlying SQLite connection. */
  closeIntentStore(): void {
    this.intentStore?.close();
  }

  /** Summarize individual `receipts_outcome` entries for the target contract account (F04). */
  private summarizeReceiptsOutcome(receiptsOutcome: unknown): {
    total: number;
    succeeded: number;
    failed: number;
    contractSucceeded: number;
    contractFailed: number;
    mixed: boolean;
    hasRequestCreatingSuccess: boolean;
    json: string;
  } {
    const receipts = Array.isArray(receiptsOutcome) ? receiptsOutcome : [];
    let succeeded = 0;
    let failed = 0;
    let contractSucceeded = 0;
    let contractFailed = 0;
    for (const r of receipts) {
      const outcome = (r as any)?.outcome;
      const executorId = typeof outcome?.executor_id === 'string' ? outcome.executor_id : '';
      const st = outcome?.status;
      const ok = st && typeof st === 'object' && ('SuccessValue' in st || 'SuccessReceiptId' in st);
      const isFail = st && typeof st === 'object' && 'Failure' in st;
      if (ok) {
        succeeded += 1;
        if (executorId === this.opts.contractAccount) contractSucceeded += 1;
      } else if (isFail) {
        failed += 1;
        if (executorId === this.opts.contractAccount) contractFailed += 1;
      }
    }
    const mixed = succeeded > 0 && failed > 0;
    const hasRequestCreatingSuccess = contractSucceeded > 0;
    const summary = {
      total: receipts.length,
      succeeded,
      failed,
      contractSucceeded,
      contractFailed,
      mixed,
      hasRequestCreatingSuccess,
    };
    return { ...summary, json: JSON.stringify(summary) };
  }

  private rpcOrder(): string[] {
    const now = Date.now();
    const available = this.nearRpcUrls.filter((u) => (this.nearRpcSkipUntil.get(u) || 0) <= now);
    const pool = available.length ? available : this.nearRpcUrls.slice();
    const ordered: string[] = [];
    if (pool.includes(this.nearRpcLastGood)) ordered.push(this.nearRpcLastGood);
    for (const u of pool) if (!ordered.includes(u)) ordered.push(u);
    return ordered;
  }

  private async callViewRpc(method: string, args: Record<string, unknown>): Promise<unknown> {
    const body = {
      jsonrpc: '2.0',
      id: 'sdk',
      method: 'query',
      params: {
        request_type: 'call_function',
        account_id: this.opts.contractAccount,
        method_name: method,
        args_base64: Buffer.from(JSON.stringify(args)).toString('base64'),
        finality: 'final',
      },
    };
    let lastErr: unknown = null;
    for (const url of this.rpcOrder()) {
      try {
        const res = await this.readFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (res.status === 429) {
          this.nearRpcSkipUntil.set(url, Date.now() + 60000);
          lastErr = new Error('RPC HTTP 429');
          continue;
        }
        if (!res.ok) {
          this.nearRpcSkipUntil.set(url, Date.now() + 60000);
          lastErr = new Error(`RPC HTTP ${res.status}`);
          continue;
        }
        const json = await res.json() as any;
        if (json.error) {
          lastErr = new Error(json.error.message || JSON.stringify(json.error));
          continue;
        }
        const resultBytes = json.result?.result;
        if (!resultBytes) {
          lastErr = new Error('RPC returned no result bytes');
          continue;
        }
        this.nearRpcLastGood = url;
        this.provider = new JsonRpcProvider({ url }, { retries: 0, wait: 0, backoff: 1 });
        const text = new TextDecoder().decode(new Uint8Array(resultBytes));
        return parseLosslessJson(text);
      } catch (e) {
        this.nearRpcSkipUntil.set(url, Date.now() + 60000);
        lastErr = e;
        continue;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'RPC request failed'));
  }

  /** Read-only JSON-RPC helper with failover (never used for `send_tx`). */
  private async readJsonRpc(method: string, params: Record<string, unknown>): Promise<any> {
    let lastErr: unknown = null;
    for (const url of this.rpcOrder()) {
      try {
        const res = await this.readFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'sdk-read', method, params }),
        });
        if (!res.ok) {
          this.nearRpcSkipUntil.set(url, Date.now() + 60000);
          lastErr = new Error(`RPC HTTP ${res.status}`);
          continue;
        }
        const json = (await res.json()) as any;
        if (json.error) {
          lastErr = new Error(json.error.message || JSON.stringify(json.error));
          continue;
        }
        if (!('result' in json)) {
          lastErr = new Error('RPC response missing result');
          continue;
        }
        this.nearRpcLastGood = url;
        return json.result;
      } catch (e) {
        this.nearRpcSkipUntil.set(url, Date.now() + 60000);
        lastErr = e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'read RPC failed'));
  }

  /**
   * Sign `request_spend` exactly once, retain its deterministic NEAR transaction
   * hash BEFORE submission, persist `SignedLocal` -> `Submitting`, and submit
   * via the dedicated zero-retry submission transport.
   *
   * Zero automatic retries on ANY error (including HTTP 429, 500, 503, 408, DNS,
   * ECONNREFUSED, ECONNRESET, timeout, abort, or malformed response).
   */
  private async requestSpendRpc(
    args: SpendContractArgs,
    intentCtx?: {
      scopeKey: string;
      intentId: string;
      paramsHash: string;
      ownerToken: string;
      expectedVersion: number;
      nearKeyScope?: string;
      evmSenderScope?: string;
      /** Locally computed payload hash + unsigned tx (persisted pre-submission). */
      payloadHash?: string;
      unsignedTx?: string;
    },
  ): Promise<SpendContractResult> {
    this.lastRetainedNearTxHash = null;

    const keyStr = await this.resolveFckKey();
    const keyPair = KeyPair.fromString(keyStr as never);
    const signer = new KeyPairSigner(keyPair);
    const publicKey = await signer.getPublicKey();
    const nearKeyScope = makeNearKeyScope(
      this.opts.network,
      this.opts.agentAccount,
      publicKey.toString(),
    );

    // F02: Assert BOTH execution lock scopes (near_key + evm_sender) were ALREADY
    // acquired atomically before nonce selection, fee selection, or signing.
    if (this.intentStore && intentCtx) {
      if (intentCtx.nearKeyScope && intentCtx.nearKeyScope !== nearKeyScope) {
        throw spendAmbiguousOrUnsafeError(
          new Error('signing public key does not match atomically locked near_key scope'),
        );
      }
      const requiredScopes = intentCtx.evmSenderScope
        ? [intentCtx.evmSenderScope, nearKeyScope]
        : [nearKeyScope];
      this.intentStore.assertLocksHeld(intentCtx.scopeKey, intentCtx.ownerToken, requiredScopes);
      if (!intentCtx.payloadHash || !intentCtx.unsignedTx) {
        throw spendAmbiguousOrUnsafeError(
          new Error('local payload evidence missing; refusing submission without durable evidence'),
        );
      }
    }

    // 1. Read finalized block hash + access key nonce via read-only failover RPC.
    const [blockRes, accessKeyRes] = await Promise.all([
      this.readJsonRpc('block', { finality: 'final' }),
      this.readJsonRpc('query', {
        request_type: 'view_access_key',
        finality: 'final',
        account_id: this.opts.agentAccount,
        public_key: publicKey.toString(),
      }),
    ]);
    const recentBlockHash: string | undefined = blockRes?.header?.hash;
    if (!recentBlockHash) {
      throw spendAmbiguousOrUnsafeError(new Error('read RPC returned no finalized block hash'));
    }
    const chainAccessKeyNonce = BigInt(accessKeyRes?.nonce ?? 0);

    // 2. Allocate NEAR access-key nonce atomically with u64::MAX guard (distinct from evm_nonce).
    const nearAccessKeyNonce = this.intentStore
      ? this.intentStore.allocateNearKeyNonce(
          this.opts.network,
          this.opts.agentAccount,
          publicKey.toString(),
          chainAccessKeyNonce,
        )
      : chainAccessKeyNonce + 1n;

    // 3. Construct & sign transaction EXACTLY ONCE (no Account.callFunction / retries=10).
    const tx = createTransaction(
      this.opts.agentAccount,
      publicKey,
      this.opts.contractAccount,
      nearAccessKeyNonce,
      [
        actions.functionCall(
          'request_spend',
          args as unknown as Record<string, unknown>,
          400_000_000_000_000n,
          0n,
        ),
      ],
      baseDecode(recentBlockHash),
    );
    const { txHash, signedTransaction } = await signer.signTransaction(tx);
    const nearTxHash = baseEncode(txHash);
    const signedTxBase64 = Buffer.from(encodeTransaction(signedTransaction)).toString('base64');
    this.lastRetainedNearTxHash = nearTxHash;

    // 4. Persist SignedLocal -> Submitting (append-only payment_attempts + CAS) BEFORE network I/O.
    //    No raw signed transaction bytes are stored in SQLite or logged.
    let currentVersion = intentCtx?.expectedVersion ?? 0;
    let attemptId: string | undefined;
    if (this.intentStore && intentCtx) {
      const signed = this.intentStore.markSignedLocal({
        scopeKey: intentCtx.scopeKey,
        expectedVersion: currentVersion,
        ownerToken: intentCtx.ownerToken,
        evmNonce: args.nonce,
        maxFeePerGas: args.max_fee_per_gas,
        maxPriorityFeePerGas: args.max_priority_fee_per_gas,
        gasLimit: args.gas_limit,
        paramsHash: intentCtx.paramsHash,
        ...(intentCtx.payloadHash ? { payloadHash: intentCtx.payloadHash } : {}),
        ...(intentCtx.unsignedTx ? { unsignedTx: intentCtx.unsignedTx } : {}),
        nearPublicKey: publicKey.toString(),
        nearAccessKeyNonce: nearAccessKeyNonce.toString(),
        nearTxHash,
        nearKeyScope,
      });
      currentVersion = signed.record.version;
      attemptId = signed.attempt.attemptId;
      const submitting = this.intentStore.markSubmitting({
        scopeKey: intentCtx.scopeKey,
        expectedVersion: currentVersion,
        ownerToken: intentCtx.ownerToken,
        attemptId,
      });
      currentVersion = submitting.version;
    }

    // 5. Submit ONCE with ZERO automatic retries AND explicit `redirect: 'error'` (F05).
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 'sdk-send',
      method: 'send_tx',
      params: {
        signed_tx_base64: signedTxBase64,
        wait_until: 'FINAL',
      },
    });
    const ctxMeta = {
      intentId: intentCtx?.intentId,
      clientRequestId: args.client_request_id,
      nearTxHash,
    };

    let res: Response;
    try {
      res = await this.submissionFetch(this.submissionRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        body,
      });
    } catch (e) {
      if (this.intentStore && intentCtx) {
        this.intentStore.markAmbiguous({
          scopeKey: intentCtx.scopeKey,
          expectedVersion: currentVersion,
          ownerToken: intentCtx.ownerToken,
          lastError: e instanceof Error ? e.message : String(e),
          nearFinality: 'unknown',
          attemptId,
          attemptOutcome: 'ambiguous',
        });
      }
      throw spendAmbiguousOrUnsafeError(e, ctxMeta);
    }

    // Explicitly reject redirects (301/302/303/307/308) even if a custom fetch didn't throw.
    if (res.status >= 300 && res.status < 400) {
      const msg = `submission redirect rejected (HTTP ${res.status})`;
      if (this.intentStore && intentCtx) {
        this.intentStore.markAmbiguous({
          scopeKey: intentCtx.scopeKey,
          expectedVersion: currentVersion,
          ownerToken: intentCtx.ownerToken,
          lastError: msg,
          nearFinality: 'unknown',
          attemptId,
          attemptOutcome: 'ambiguous',
        });
      }
      throw spendAmbiguousOrUnsafeError(new Error(msg), ctxMeta);
    }

    if (!res.ok) {
      const msg = `RPC HTTP ${res.status}`;
      if (this.intentStore && intentCtx) {
        this.intentStore.markAmbiguous({
          scopeKey: intentCtx.scopeKey,
          expectedVersion: currentVersion,
          ownerToken: intentCtx.ownerToken,
          lastError: msg,
          nearFinality: 'unknown',
          attemptId,
          attemptOutcome: 'ambiguous',
        });
      }
      throw spendAmbiguousOrUnsafeError(new Error(msg), ctxMeta);
    }

    let json: any;
    try {
      json = await res.json();
    } catch (e) {
      const msg = `malformed JSON RPC response: ${e instanceof Error ? e.message : String(e)}`;
      if (this.intentStore && intentCtx) {
        this.intentStore.markAmbiguous({
          scopeKey: intentCtx.scopeKey,
          expectedVersion: currentVersion,
          ownerToken: intentCtx.ownerToken,
          lastError: msg,
          nearFinality: 'unknown',
          attemptId,
          attemptOutcome: 'ambiguous',
        });
      }
      throw spendAmbiguousOrUnsafeError(new Error(msg), ctxMeta);
    }

    if (!json || typeof json !== 'object' || json.error || !json.result) {
      const msg = json?.error?.message ?? 'RPC returned error or missing result';
      if (this.intentStore && intentCtx) {
        this.intentStore.markAmbiguous({
          scopeKey: intentCtx.scopeKey,
          expectedVersion: currentVersion,
          ownerToken: intentCtx.ownerToken,
          lastError: msg,
          nearFinality: 'unknown',
          attemptId,
          attemptOutcome: 'ambiguous',
        });
      }
      throw spendAmbiguousOrUnsafeError(new Error(msg), ctxMeta);
    }

    const receiptSummary = this.summarizeReceiptsOutcome(json.result.receipts_outcome);
    const status = json.result.status;
    if (status && typeof status === 'object' && 'Failure' in status) {
      const msg = `transaction finalized with Failure: ${JSON.stringify(status.Failure)}`;
      if (this.intentStore && intentCtx) {
        // If any receipt for our contract succeeded alongside failure, stay Ambiguous!
        if (receiptSummary.hasRequestCreatingSuccess || receiptSummary.mixed) {
          this.intentStore.markAmbiguous({
            scopeKey: intentCtx.scopeKey,
            expectedVersion: currentVersion,
            ownerToken: intentCtx.ownerToken,
            lastError: `${msg} (mixed receipt outcome)`,
            nearFinality: 'failed',
            receiptSummary: receiptSummary.json,
            attemptId,
            attemptOutcome: 'ambiguous',
          });
        } else {
          this.intentStore.markFinalizedFailure({
            scopeKey: intentCtx.scopeKey,
            expectedVersion: currentVersion,
            ownerToken: intentCtx.ownerToken,
            lastError: msg,
            nearFinality: 'failed',
            receiptSummary: receiptSummary.json,
            attemptId,
            attemptOutcome: 'tx_failed',
          });
        }
      }
      throw new AgentFenceError('NETWORK', `${msg} (near_tx_hash=${nearTxHash})`);
    }

    if (status && typeof status === 'object' && typeof status.SuccessValue === 'string') {
      let decoded: SpendContractResult;
      try {
        const text = Buffer.from(status.SuccessValue, 'base64').toString('utf8');
        decoded = JSON.parse(text) as SpendContractResult;
      } catch (e) {
        const msg = `malformed SuccessValue payload: ${e instanceof Error ? e.message : String(e)}`;
        if (this.intentStore && intentCtx) {
          this.intentStore.markAmbiguous({
            scopeKey: intentCtx.scopeKey,
            expectedVersion: currentVersion,
            ownerToken: intentCtx.ownerToken,
            lastError: msg,
            nearFinality: 'succeeded',
            receiptSummary: receiptSummary.json,
            attemptId,
            attemptOutcome: 'tx_succeeded_unknown',
          });
        }
        throw spendAmbiguousOrUnsafeError(new Error(msg), ctxMeta);
      }

      if (this.intentStore && intentCtx) {
        if (decoded.decision === 'Blocked') {
          // A NEAR tx succeeded, NOT a payment authorization or MPC signing!
          this.intentStore.markFinalizedBlocked({
            scopeKey: intentCtx.scopeKey,
            expectedVersion: currentVersion,
            ownerToken: intentCtx.ownerToken,
            lastError: decoded.reason ?? 'contract returned Blocked',
            nearFinality: 'succeeded',
            receiptSummary: receiptSummary.json,
            attemptId,
            attemptOutcome: 'tx_succeeded_blocked',
          });
        } else if (decoded.decision === 'Allowed' && decoded.signature) {
          this.intentStore.markFinalizedSigned({
            scopeKey: intentCtx.scopeKey,
            expectedVersion: currentVersion,
            ownerToken: intentCtx.ownerToken,
            contractDecision: 'Allowed',
            contractStatus: 'Signed',
            nearFinality: 'succeeded',
            receiptSummary: receiptSummary.json,
            attemptId,
            attemptOutcome: 'tx_succeeded_allowed',
          });
        } else {
          // Allowed without signature or unknown decision => stay Ambiguous!
          this.intentStore.markAmbiguous({
            scopeKey: intentCtx.scopeKey,
            expectedVersion: currentVersion,
            ownerToken: intentCtx.ownerToken,
            lastError: 'NEAR tx succeeded without definitive Signed evidence',
            contractDecision: decoded.decision === 'Allowed' ? 'Allowed' : null,
            contractStatus: null,
            nearFinality: 'succeeded',
            receiptSummary: receiptSummary.json,
            attemptId,
            attemptOutcome: 'tx_succeeded_unknown',
          });
        }
      }
      return decoded;
    }

    const msg = 'RPC returned unrecognized transaction status';
    if (this.intentStore && intentCtx) {
      this.intentStore.markAmbiguous({
        scopeKey: intentCtx.scopeKey,
        expectedVersion: currentVersion,
        ownerToken: intentCtx.ownerToken,
        lastError: msg,
        nearFinality: 'unknown',
        receiptSummary: receiptSummary.json,
        attemptId,
        attemptOutcome: 'ambiguous',
      });
    }
    throw spendAmbiguousOrUnsafeError(new Error(msg), ctxMeta);
  }

  /**
   * Read-only CAS reconciliation of a persisted payment intent across all configured
   * read-only RPC endpoints (detecting endpoint disagreement), receipt outcomes,
   * and `get_request_by_client_id`. Never resubmits or re-signs.
   */
  async reconcileIntent(intentId: string): Promise<ReconcileIntentResult> {
    if (!this.intentStore) {
      throw new AgentFenceError('CONFIG', 'intentStore is not configured on this AgentFence instance');
    }
    if (!(this.intentStore instanceof SqlitePaymentIntentStore)) {
      throw new AgentFenceError(
        'CONFIG',
        'reconcileIntent requires the built-in persistent SQLite intent store',
      );
    }
    const record = this.intentStore.getByScope(
      this.opts.network,
      this.opts.contractAccount,
      this.opts.agentAccount,
      intentId,
    );
    if (!record) {
      throw new AgentFenceError('CONFIG', 'payment intent not found');
    }

    let contractRecord: RequestRecord | null = null;
    try {
      contractRecord = await this.getRequestByClientId(record.clientRequestId);
    } catch {
      contractRecord = null;
    }

    const observedFinalities: NearFinalityState[] = [];
    let lastReceiptSummary: ReturnType<AgentFence['summarizeReceiptsOutcome']> | null = null;
    let decodedDecision: ContractDecision | null = record.contractDecision;
    let decodedResult: Partial<SpendContractResult> | null = null;

    if (record.nearTxHash) {
      for (const url of this.nearRpcUrls) {
        try {
          const res = await this.readFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 'sdk-reconcile',
              method: 'EXPERIMENTAL_tx_status',
              params: {
                tx_hash: record.nearTxHash,
                sender_account_id: this.opts.agentAccount,
                wait_until: 'FINAL',
              },
            }),
          });
          if (!res.ok) continue;
          const json = (await res.json()) as any;
          const st = json?.result?.status;
          if (json?.result?.receipts_outcome) {
            lastReceiptSummary = this.summarizeReceiptsOutcome(json.result.receipts_outcome);
          }
          if (st && typeof st === 'object' && typeof st.SuccessValue === 'string') {
            observedFinalities.push('succeeded');
            if (st.SuccessValue.length > 0) {
              try {
                const dec = JSON.parse(Buffer.from(st.SuccessValue, 'base64').toString('utf8')) as Partial<SpendContractResult>;
                if (dec.decision === 'Allowed' || dec.decision === 'Blocked') {
                  decodedDecision = dec.decision;
                  decodedResult = dec;
                }
              } catch {
                // Ignore unparseable SuccessValue; handled conservatively below.
              }
            }
          } else if (st && typeof st === 'object' && 'Failure' in st) {
            observedFinalities.push('failed');
          }
        } catch {
          // Ignore single endpoint error during multi-RPC check.
        }
      }
    }

    const distinct = Array.from(new Set(observedFinalities));
    const rpcDisagreement = distinct.length > 1;
    const contractStatus: ContractSigningState | null = contractRecord?.status ?? null;
    const receiptJson = lastReceiptSummary?.json ?? record.receiptSummary;

    if (rpcDisagreement) {
      const updated = this.intentStore.reconcileUpdate({
        scopeKey: record.scopeKey,
        expectedVersion: record.version,
        state: 'Ambiguous',
        contractDecision: decodedDecision,
        contractStatus,
        nearFinality: 'unknown',
        receiptSummary: receiptJson,
        lastError: `RPC endpoint disagreement on near_tx_hash=${record.nearTxHash}: ${distinct.join(' vs ')}`,
        releaseLocksIfTerminal: false,
      });
      return {
        intentId: updated.intentId,
        clientRequestId: updated.clientRequestId,
        state: updated.state,
        nearTxHash: updated.nearTxHash,
        nearFinality: 'disagreement',
        contractDecision: updated.contractDecision,
        contractStatus,
        receiptSummary: updated.receiptSummary,
        rpcDisagreement: true,
        summary: 'RPC endpoints disagreed on transaction finality; staying Ambiguous (manual inspection required).',
      };
    }

    const nearFinality: NearFinalityState = distinct[0] ?? (record.nearFinality ?? 'unknown');

    if (contractStatus === 'Signed') {
      if (decodedDecision === 'Blocked') {
        const updated = this.intentStore.reconcileUpdate({
          scopeKey: record.scopeKey,
          expectedVersion: record.version,
          state: 'Ambiguous',
          contractDecision: decodedDecision,
          contractStatus,
          nearFinality,
          receiptSummary: receiptJson,
          lastError: 'conflicting evidence: tx decoded Blocked while contract record is Signed',
          releaseLocksIfTerminal: false,
        });
        return {
          intentId: updated.intentId,
          clientRequestId: updated.clientRequestId,
          state: updated.state,
          nearTxHash: updated.nearTxHash,
          nearFinality,
          contractDecision: decodedDecision,
          contractStatus,
          receiptSummary: updated.receiptSummary,
          rpcDisagreement: false,
          summary: 'Conflicting evidence (decoded Blocked vs contract Signed); staying Ambiguous.',
        };
      }
      // Finalization requires observed (not inferred) unanimous tx success,
      // a decoded Allowed result, a legally finalizable local state, and full
      // immutable binding between the contract record, decoded tx result, and
      // the locally persisted intent evidence. Anything missing stays Ambiguous.
      const observedSucceeded = distinct.length === 1 && distinct[0] === 'succeeded';
      // Independent durable local evidence: persisted at markSignedLocal from
      // local tx construction, bound to the attempt for this nearTxHash.
      // NEVER substitute RPC/contract-response values for missing local evidence.
      const attempts = this.intentStore.getAttempts(record.scopeKey);
      const localAttempt =
        attempts.find((a) => record.nearTxHash !== null && a.nearTxHash === record.nearTxHash) ??
        null;
      const localPayloadHash = localAttempt?.payloadHash ?? null;
      const localUnsignedTx = localAttempt?.unsignedTx ?? null;
      const normHex = (v: string | null | undefined) =>
        v ? v.toLowerCase().replace(/^0x/, '') : null;
      const decodedMatchesLocal =
        !!decodedResult &&
        !!localPayloadHash &&
        !!localUnsignedTx &&
        normHex(decodedResult.payload_hash ?? undefined) === normHex(localPayloadHash) &&
        normHex(decodedResult.unsigned_tx ?? undefined) === normHex(localUnsignedTx);
      const bindingOk =
        !!decodedResult &&
        decodedDecision === 'Allowed' &&
        decodedMatchesLocal &&
        this.contractRecordMatches(contractRecord, {
          clientRequestId: record.clientRequestId,
          destination: record.destination,
          amountWei: record.amountWei,
          evmNonce: record.evmNonce,
          maxFeeWei:
            record.maxFeePerGas !== null && record.gasLimit !== null
              ? BigInt(record.maxFeePerGas) * BigInt(record.gasLimit)
              : null,
          payloadHash: localPayloadHash,
          unsignedHex: localUnsignedTx ? normHex(localUnsignedTx) : null,
        });
      const canFinalize =
        observedSucceeded &&
        bindingOk &&
        (record.state === 'Submitting' || record.state === 'Ambiguous');
      if (!canFinalize) {
        const updated = this.intentStore.reconcileUpdate({
          scopeKey: record.scopeKey,
          expectedVersion: record.version,
          state: record.state === 'Prepared' ? 'Prepared' : 'Ambiguous',
          contractDecision: decodedDecision,
          contractStatus,
          nearFinality,
          receiptSummary: receiptJson,
          lastError:
            'Signed contract record without complete verified finality/binding evidence; staying unresolved (manual inspection required)',
          releaseLocksIfTerminal: false,
        });
        return {
          intentId: updated.intentId,
          clientRequestId: updated.clientRequestId,
          state: updated.state,
          nearTxHash: updated.nearTxHash,
          nearFinality,
          contractDecision: updated.contractDecision,
          contractStatus,
          receiptSummary: updated.receiptSummary,
          rpcDisagreement: false,
          summary:
            'Contract record is Signed but local finality/binding evidence is incomplete; staying unresolved.',
        };
      }
      const updated = this.intentStore.reconcileUpdate({
        scopeKey: record.scopeKey,
        expectedVersion: record.version,
        state: 'FinalizedSigned',
        contractDecision: 'Allowed',
        contractStatus: 'Signed',
        nearFinality: 'succeeded',
        receiptSummary: receiptJson,
        releaseLocksIfTerminal: true,
      });
      return {
        intentId: updated.intentId,
        clientRequestId: updated.clientRequestId,
        state: updated.state,
        nearTxHash: updated.nearTxHash,
        nearFinality,
        contractDecision: 'Allowed',
        contractStatus: 'Signed',
        receiptSummary: updated.receiptSummary,
        rpcDisagreement: false,
        summary: 'Reconciled as FinalizedSigned (Allowed + Signed; signing does NOT prove Ethereum settlement).',
      };
    }

    if (contractStatus === 'Signing' || contractStatus === 'SigningAmbiguous') {
      const updated = this.intentStore.reconcileUpdate({
        scopeKey: record.scopeKey,
        expectedVersion: record.version,
        state: 'Ambiguous',
        contractDecision: 'Allowed',
        contractStatus,
        nearFinality,
        receiptSummary: receiptJson,
        lastError: `contract request status is ${contractStatus}`,
        releaseLocksIfTerminal: false,
      });
      return {
        intentId: updated.intentId,
        clientRequestId: updated.clientRequestId,
        state: updated.state,
        nearTxHash: updated.nearTxHash,
        nearFinality,
        contractDecision: 'Allowed',
        contractStatus,
        receiptSummary: updated.receiptSummary,
        rpcDisagreement: false,
        summary: `Contract request is ${contractStatus}; STOP (no automatic retry; lock stays held).`,
      };
    }

    // Explicit Blocked contract decision with no request record => FinalizedBlocked (distinct terminal state).
    if (nearFinality === 'succeeded' && decodedDecision === 'Blocked' && !contractRecord) {
      const updated = this.intentStore.reconcileUpdate({
        scopeKey: record.scopeKey,
        expectedVersion: record.version,
        state: 'FinalizedBlocked',
        contractDecision: 'Blocked',
        contractStatus: null,
        nearFinality: 'succeeded',
        receiptSummary: receiptJson,
        lastError: 'contract returned Blocked (no signature issued)',
        releaseLocksIfTerminal: true,
      });
      return {
        intentId: updated.intentId,
        clientRequestId: updated.clientRequestId,
        state: updated.state,
        nearTxHash: updated.nearTxHash,
        nearFinality: 'succeeded',
        contractDecision: 'Blocked',
        contractStatus: null,
        receiptSummary: updated.receiptSummary,
        rpcDisagreement: false,
        summary: 'NEAR tx succeeded with contract decision Blocked (FinalizedBlocked; no payment authorization or MPC signing).',
      };
    }

    // Only definitive tx failure + zero contract record + no mixed/successful contract receipt => FinalizedFailure.
    if (
      nearFinality === 'failed' &&
      !contractRecord &&
      !lastReceiptSummary?.hasRequestCreatingSuccess &&
      !lastReceiptSummary?.mixed
    ) {
      const updated = this.intentStore.reconcileUpdate({
        scopeKey: record.scopeKey,
        expectedVersion: record.version,
        state: 'FinalizedFailure',
        contractDecision: null,
        contractStatus: null,
        nearFinality: 'failed',
        receiptSummary: receiptJson,
        lastError: 'NEAR tx finalized Failure and no contract request record exists',
        releaseLocksIfTerminal: true,
      });
      return {
        intentId: updated.intentId,
        clientRequestId: updated.clientRequestId,
        state: updated.state,
        nearTxHash: updated.nearTxHash,
        nearFinality: 'failed',
        contractDecision: null,
        contractStatus: null,
        receiptSummary: updated.receiptSummary,
        rpcDisagreement: false,
        summary: 'FinalizedFailure confirmed with no contract record or mixed receipts. Manual retry requires explicit operator authorization.',
      };
    }

    // Missing contract record, succeeded tx without Signed evidence, or mixed receipts ALWAYS stay Ambiguous!
    const reason =
      lastReceiptSummary?.mixed || lastReceiptSummary?.hasRequestCreatingSuccess
        ? 'mixed or incomplete receipt evidence; staying Ambiguous (manual inspection required).'
        : nearFinality === 'succeeded'
          ? 'NEAR tx succeeded without Allowed/Signed evidence; staying Ambiguous.'
          : 'Outcome remains unresolved/unknown (missing record alone never proves failure). Do NOT retry automatically.';
    const updated = this.intentStore.reconcileUpdate({
      scopeKey: record.scopeKey,
      expectedVersion: record.version,
      state: record.state === 'Prepared' ? 'Prepared' : 'Ambiguous',
      contractDecision: decodedDecision,
      contractStatus,
      nearFinality,
      receiptSummary: receiptJson,
      lastError: reason,
      releaseLocksIfTerminal: false,
    });
    return {
      intentId: updated.intentId,
      clientRequestId: updated.clientRequestId,
      state: updated.state,
      nearTxHash: updated.nearTxHash,
      nearFinality,
      contractDecision: updated.contractDecision,
      contractStatus,
      receiptSummary: updated.receiptSummary,
      rpcDisagreement: false,
      summary: reason,
    };
  }

  private async resolveFckKey(): Promise<string> {
    if (this.opts.agentKey) return this.opts.agentKey;
    // agentKeyFile (often AGENT_FCK_KEY_FILE=~/…) may use a leading "~".
    const file = expandHome(this.opts.agentKeyFile!);
    try {
      const raw = await readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as { secret_key?: string };
      if (parsed?.secret_key) return parsed.secret_key;
      // allow bare "ed25519:…" file contents
      const t = raw.trim();
      if (t.startsWith('ed25519:')) return t;
      throw new AgentFenceError('CONFIG', 'key file has no secret_key field');
    } catch (e) {
      if (e instanceof AgentFenceError) throw e;
      throw new AgentFenceError(
        'CONFIG',
        'could not read agent key file',
      );
    }
  }

  private async callView(
    method: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return this.deps.nearCallView(method, args);
  }

  private async requestSpend(
    args: SpendContractArgs,
  ): Promise<SpendContractResult> {
    return this.deps.nearRequestSpend(args);
  }

  async deriveAddress(): Promise<{ address: string; publicKey: string }> {
    const { address, publicKey } = await this.deps.deriveEvmAddress(
      this.opts.contractAccount,
      this.opts.agentAccount,
      this.evmRpcUrl,
    );
    return { address, publicKey };
  }

  async getPolicy(): Promise<Policy | null> {
    const result = await this.callView('get_policy', {
      agent_id: this.opts.agentAccount,
    });
    return (result as Policy) ?? null;
  }

  async getSpentToday(): Promise<bigint> {
    const result = await this.callView('get_spent_today', {
      agent_id: this.opts.agentAccount,
    });
    return BigInt((result as string) ?? '0');
  }

  async getAuditLog(opts?: { from?: number; limit?: number }): Promise<AuditEntry[]> {
    const result = await this.callView('get_audit_log', {
      from_index: opts?.from ?? 0,
      limit: opts?.limit ?? 50,
    });
    return result as AuditEntry[];
  }

  async getRequest(requestId: number): Promise<RequestRecord | null> {
    const result = await this.callView('get_request', { request_id: requestId });
    return (result as RequestRecord | null) ?? null;
  }

  /**
   * Verify an on-chain contract record against trusted local payment evidence.
   * Returns false on any missing/mismatched immutable field; callers must fail
   * closed (Ambiguous) rather than finalizing from incomplete evidence.
   */
  private contractRecordMatches(
    record: RequestRecord | null,
    expected: {
      clientRequestId: string;
      destination: string;
      amountWei: string;
      evmNonce: number | null;
      maxFeeWei: bigint | null;
      payloadHash?: string | null;
      unsignedHex?: string | null;
    },
  ): boolean {
    if (!record) return false;
    if (record.agent_id !== this.opts.agentAccount) return false;
    if (record.client_request_id !== expected.clientRequestId) return false;
    if (!record.destination || record.destination.toLowerCase() !== expected.destination.toLowerCase()) return false;
    if (String(record.amount) !== expected.amountWei) return false;
    if (expected.evmNonce === null || record.evm_nonce !== expected.evmNonce) return false;
    if (expected.maxFeeWei === null) return false;
    if (String(record.max_fee) !== expected.maxFeeWei.toString()) return false;
    const expectedReserved = BigInt(expected.amountWei) + expected.maxFeeWei;
    if (String(record.reserved) !== expectedReserved.toString()) return false;
    if (expected.payloadHash !== undefined) {
      if (!record.payload_hash || record.payload_hash.toLowerCase() !== expected.payloadHash?.toLowerCase()) return false;
    }
    if (expected.unsignedHex !== undefined) {
      if (
        !record.unsigned_tx ||
        record.unsigned_tx.toLowerCase().replace(/^0x/, '') !== expected.unsignedHex?.toLowerCase()
      ) return false;
    }
    return true;
  }

  /** Look up a request record by `(agent_id, client_request_id)` for ambiguous-retry verification. */
  async getRequestByClientId(
    clientRequestId: string,
    agentAccount?: string,
  ): Promise<RequestRecord | null> {
    const result = await this.callView('get_request_by_client_id', {
      agent_id: agentAccount ?? this.opts.agentAccount,
      client_request_id: validateClientRequestId(clientRequestId),
    });
    return (result as RequestRecord | null) ?? null;
  }

  async getNextNonce(): Promise<number> {
    const result = await this.callView('get_next_nonce', {
      agent_id: this.opts.agentAccount,
    });
    return Number(result ?? 0);
  }

  /** Read-only snapshot of contract governance state (owner, pending owner, guardian, pause, timelock, caps, versions). */
  async getGovernanceStatus(): Promise<GovernanceStatus> {
    return (await this.callView('get_governance_status', {})) as GovernanceStatus;
  }

  /** Read-only check whether the agent is revoked at the contract policy level. */
  async isAgentRevoked(agentAccount?: string): Promise<boolean> {
    const result = await this.callView('is_agent_revoked', {
      agent_id: agentAccount ?? this.opts.agentAccount,
    });
    return result === true;
  }

  /** Read-only view of the agent's strict monotonic policy_version. */
  async getAgentPolicyVersion(agentAccount?: string): Promise<number> {
    const result = await this.callView('get_agent_policy_version', {
      agent_id: agentAccount ?? this.opts.agentAccount,
    });
    return Number(result ?? 0);
  }

  /** Read-only view of the agent's fixed-size minute + daily rate limiter state. */
  async getRateWindow(agentAccount?: string): Promise<RateWindow | null> {
    const result = await this.callView('get_rate_window', {
      agent_id: agentAccount ?? this.opts.agentAccount,
    });
    return (result as RateWindow | null) ?? null;
  }

  /** Read-only lookup of a retained governance proposal (`null` after execution/cancel/prune). */
  async getProposal(proposalId: number): Promise<GovernanceProposal | null> {
    const result = await this.callView('get_proposal', { proposal_id: proposalId });
    return (result as GovernanceProposal | null) ?? null;
  }

  /** Read-only list of valid pending governance proposals (`O(retained)`, max 32). */
  async getPendingProposals(opts?: { from?: number; limit?: number }): Promise<GovernanceProposal[]> {
    const result = await this.callView('get_pending_proposals', {
      from_id: opts?.from ?? 0,
      limit: opts?.limit ?? 32,
    });
    return (result as GovernanceProposal[] | null) ?? [];
  }

  async preview(args: Omit<PayArgs, 'clientRequestId'> & { clientRequestId?: string }): Promise<{ payloadHash: string } | null> {
    const derived = await this.deps.deriveEvmAddress(
      this.opts.contractAccount,
      this.opts.agentAccount,
      this.evmRpcUrl,
    );
    const fees = await this.deps.getNonceAndFees(derived.address, this.evmRpcUrl);
    if (!feeWithinCap(fees.max_fee_per_gas)) return null;
    const spendArgs = buildSpendArgs(
      normalizeDestination(args.to),
      args.amountWei.toString(),
      fees.nonce,
      fees.max_fee_per_gas,
      fees.max_priority_fee_per_gas,
      args.clientRequestId ?? 'preview',
    );
    const previewHash = (await this.callView(
      'preview_payload',
      spendArgs as unknown as Record<string, unknown>,
    )) as string;
    return { payloadHash: previewHash };
  }

  async pay(args: PayArgs): Promise<PayResult> {
    // D3.1 fail-closed durable execution gate: `pay()` can initiate signing
    // and submission, so it requires both a configured durable intent store
    // and an explicit intent ID before derivation, nonce selection, signing,
    // or any network submission. Read-only methods remain store-free.
    if (!this.intentStore) {
      throw new AgentFenceError(
        'CONFIG',
        'durable payment-intent store is required for pay(); configure intentStore or intentDbPath',
      );
    }
    if (!(this.intentStore instanceof SqlitePaymentIntentStore)) {
      throw new AgentFenceError(
        'CONFIG',
        'pay() requires the built-in persistent SQLite intent store; custom or non-persistent stores are not supported for payment execution',
      );
    }
    try {
      // Probe the underlying DB before any signing/submission so a closed
      // store fails closed here rather than mid-payment.
      this.intentStore.getByScope(
        this.opts.network,
        this.opts.contractAccount,
        this.opts.agentAccount,
        '__d31_probe__',
      );
    } catch {
      throw new AgentFenceError(
        'CONFIG',
        'intent store is closed or unavailable; durable payment execution fails closed',
      );
    }
    if (!args.intentId) {
      throw new AgentFenceError(
        'CONFIG',
        'intentId is required for pay(); durable payment execution fails closed without it',
      );
    }
    const clientRequestId = validateClientRequestId(args.clientRequestId);
    const destination = normalizeDestination(args.to);
    const intentId = validateIntentId(args.intentId);

    // F01: Reload grant registry on EVERY `pay()` call when file-backed, and freeze
    // ONE immutable validated grant snapshot for the entire execution.
    let activeGrant: Readonly<PaymentGrant> | null = null;
    if (this.requireGrant || this.grantRegistry || this.grantRegistryFile) {
      if (!intentId) {
        throw new AgentFenceError('CONFIG', 'structured payment grant requires an explicit intentId');
      }
      try {
        const registrySnapshot = this.grantRegistryFile
          ? loadPaymentGrantRegistryFile(this.grantRegistryFile)
          : this.grantRegistry;
        const resolved = resolveAndVerifyGrant(registrySnapshot, {
          intentId,
          network: this.opts.network,
          contractAccount: this.opts.contractAccount,
          agentAccount: this.opts.agentAccount,
          destination,
          amountWei: args.amountWei,
          chainId: 11155111,
        });
        activeGrant = Object.freeze({ ...resolved });
      } catch (e) {
        throw new AgentFenceError('CONFIG', e instanceof Error ? e.message : String(e));
      }
    }

    // Persistent business-level payment-intent enforcement (when store configured).
    let intentRecord: PaymentIntentRecord | null = null;
    if (this.intentStore && intentId) {
      let created: boolean;
      try {
        const res = this.intentStore.createOrLoadPrepared({
          network: this.opts.network,
          contractAccount: this.opts.contractAccount,
          agentAccount: this.opts.agentAccount,
          intentId,
          clientRequestId,
          destination,
          amountWei: args.amountWei.toString(),
          chainId: 11155111,
        });
        intentRecord = res.record;
        created = res.created;
      } catch (e) {
        throw new AgentFenceError('CONFIG', e instanceof Error ? e.message : String(e));
      }
      if (!created) {
        // Block replacement authorization for any existing/unresolved/finalized intent,
        // even if a caller/LLM supplied a different clientRequestId or toolUse.id!
        if (intentRecord.clientRequestId !== clientRequestId) {
          throw new AgentFenceError(
            'CONFIG',
            `intent_id already bound to a different client_request_id (state=${intentRecord.state}); replacement authorization rejected`,
          );
        }
        if (intentRecord.state === 'FinalizedSigned') {
          throw new AgentFenceError(
            'NETWORK',
            `intent is already FinalizedSigned (near_tx_hash=${intentRecord.nearTxHash ?? 'n/a'}); refusing duplicate signing`,
          );
        }
        if (intentRecord.state === 'FinalizedBlocked') {
          throw new AgentFenceError(
            'NETWORK',
            `intent is terminal FinalizedBlocked (near_tx_hash=${intentRecord.nearTxHash ?? 'n/a'}); refusing automatic or silent retry`,
          );
        }
        if (intentRecord.state === 'SignedLocal' || intentRecord.state === 'Submitting' || intentRecord.state === 'Ambiguous') {
          throw new AgentFenceError(
            'NETWORK',
            `intent is unresolved in state=${intentRecord.state} (near_tx_hash=${intentRecord.nearTxHash ?? 'n/a'}); manual reconciliation required — zero automatic retries`,
          );
        }
        if (intentRecord.state === 'FinalizedFailure') {
          throw new AgentFenceError(
            'NETWORK',
            'intent is terminal FinalizedFailure; manual retry transitions are disabled in this release (historical payment_attempts preserved)',
          );
        }
      }
    }

    const derived = await this.deps.deriveEvmAddress(
      this.opts.contractAccount,
      this.opts.agentAccount,
      this.evmRpcUrl,
    );

    // F02/F03: Resolve BOTH scopes read-only first, then acquire BOTH locks
    // (`evm_sender` + `near_key`) ATOMICALLY in ONE SQLite transaction BEFORE
    // Ethereum nonce selection, fee selection, NEAR nonce allocation, or signing.
    let ownerToken: string | undefined;
    let currentVersion = intentRecord?.version ?? 0;
    let submittedToTransport = false;
    const evmSenderScope = makeEvmSenderScope(11155111, derived.address);
    let nearKeyScope: string | undefined;
    if (this.intentStore && intentRecord) {
      if (this.deps.nearRequestSpend === this.defaultNearRequestSpend) {
        const keyStr = await this.resolveFckKey();
        const keyPair = KeyPair.fromString(keyStr as never);
        const publicKey = await new KeyPairSigner(keyPair).getPublicKey();
        nearKeyScope = makeNearKeyScope(
          this.opts.network,
          this.opts.agentAccount,
          publicKey.toString(),
        );
      }
      const lockScopes = nearKeyScope ? [evmSenderScope, nearKeyScope] : [evmSenderScope];
      try {
        const acquired = this.intentStore.acquireExecutionLock({
          scopeKey: intentRecord.scopeKey,
          expectedVersion: currentVersion,
          lockScopes,
          evmSenderScope,
          ...(nearKeyScope ? { nearKeyScope } : {}),
        });
        ownerToken = acquired.ownerToken;
        currentVersion = acquired.record.version;
      } catch (e) {
        throw new AgentFenceError('NETWORK', e instanceof Error ? e.message : String(e));
      }
    }

    try {
      const fees = await this.deps.getNonceAndFees(derived.address, this.evmRpcUrl);
      const actualMaxFeeWei = fees.max_fee_per_gas * GAS_LIMIT;
      if (activeGrant) {
        try {
          verifyPaymentAgainstGrant(activeGrant, {
            intentId: intentId!,
            network: this.opts.network,
            contractAccount: this.opts.contractAccount,
            agentAccount: this.opts.agentAccount,
            destination,
            amountWei: args.amountWei,
            chainId: 11155111,
            maxFeeWei: actualMaxFeeWei,
          });
        } catch (e) {
          if (this.intentStore && intentRecord && ownerToken) {
            this.intentStore.releaseExecutionLocks(intentRecord.scopeKey, ownerToken);
          }
          throw new AgentFenceError('FEE_CAP', e instanceof Error ? e.message : String(e));
        }
      }
      if (!feeWithinCap(fees.max_fee_per_gas)) {
        if (this.intentStore && intentRecord && ownerToken) {
          this.intentStore.markFinalizedFailure({
            scopeKey: intentRecord.scopeKey,
            expectedVersion: currentVersion,
            ownerToken,
            lastError: `fee ${actualMaxFeeWei} exceeds MAX_FEE_WEI ${MAX_FEE_WEI}`,
            nearFinality: 'failed',
          });
        }
        throw new AgentFenceError(
          'FEE_CAP',
          `fee ${actualMaxFeeWei} exceeds MAX_FEE_WEI ${MAX_FEE_WEI}`,
        );
      }
      // D3.3: EVM nonce consistency, while holding dual execution locks and
      // BEFORE local transaction construction/signing, NEAR nonce allocation,
      // or network submission. Contract expected nonce (policy-authoritative)
      // must exactly equal Ethereum pending nonce for the derived address.
      // Rejection happens pre-submission, so locks are safely released via the
      // existing mechanism. (Grant/fee-cap checks above operate only on fees.)
      let contractNonceRaw: unknown;
      try {
        contractNonceRaw = await this.callView('get_next_nonce', {
          agent_id: this.opts.agentAccount,
        });
      } catch (e) {
        if (this.intentStore && intentRecord && ownerToken) {
          this.intentStore.releaseExecutionLocks(intentRecord.scopeKey, ownerToken);
        }
        throw new AgentFenceError(
          'NETWORK',
          `failed to fetch contract expected EVM nonce (RPC failure): ${e instanceof Error ? e.message : String(e)}; no signing or submission performed`,
        );
      }
      try {
        assertEvmNonceConsistency(contractNonceRaw, fees.nonce);
      } catch (e) {
        if (this.intentStore && intentRecord && ownerToken) {
          this.intentStore.releaseExecutionLocks(intentRecord.scopeKey, ownerToken);
        }
        throw e;
      }
      const spendArgs = buildSpendArgs(
        destination,
        args.amountWei.toString(),
        fees.nonce,
        fees.max_fee_per_gas,
        fees.max_priority_fee_per_gas,
        clientRequestId,
      );

      // Independently compute the unsigned EIP-1559 tx bytes and keccak256 hash
      // locally so a rogue RPC or contract cannot substitute a different payload.
      const localTx = buildUnsignedEvmTx(spendArgs);
      const localUnsignedHex = localTx.unsignedTx.slice(2).toLowerCase();

      const previewHash = (await this.callView(
        'preview_payload',
        spendArgs as unknown as Record<string, unknown>,
      )) as string;

      if (!previewHash || previewHash.toLowerCase() !== localTx.payloadHash) {
        if (this.intentStore && intentRecord && ownerToken) {
          this.intentStore.releaseExecutionLocks(intentRecord.scopeKey, ownerToken);
        }
        throw new AgentFenceError(
          'PAYLOAD_MISMATCH',
          `preview payload mismatch: preview ${previewHash} != local ${localTx.payloadHash}`,
        );
      }

      // Check on-chain request record by stable client_request_id BEFORE signing so
      // duplicate/in-flight/ambiguous requests are never re-submitted.
      const existingRecord = await this.getRequestByClientId(clientRequestId);
      if (existingRecord) {
        const preCheck = evaluateRetrySafety({
          clientRequestId,
          originalTxFinality: 'unknown',
          conflictingTxPending: false,
          requestRecord: existingRecord,
        });
        if (this.intentStore && intentRecord && ownerToken) {
          // Never finalize from Prepared on preflight evidence alone. Verify
          // immutable binding against locally computed payment evidence; any
          // mismatch/missing field fail-closes to Ambiguous (locks preserved
          // by markAmbiguous semantics) and the throw below prevents signing.
          const bindingOk = this.contractRecordMatches(existingRecord, {
            clientRequestId,
            destination,
            amountWei: args.amountWei.toString(),
            evmNonce: fees.nonce,
            maxFeeWei: fees.max_fee_per_gas * BigInt(spendArgs.gas_limit),
            payloadHash: localTx.payloadHash,
            unsignedHex: localUnsignedHex,
          });
          this.intentStore.markAmbiguous({
            scopeKey: intentRecord.scopeKey,
            expectedVersion: currentVersion,
            ownerToken,
            lastError: bindingOk
              ? `existing contract record verified (${preCheck.reason}); local intent has no submission attempt/finality evidence, manual reconciliation required`
              : `existing contract record evidence missing or mismatched immutable parameters; ${preCheck.reason}`,
            contractDecision: 'Allowed',
            contractStatus: existingRecord.status,
            nearFinality: 'unknown',
          });
        }
        throw new AgentFenceError(
          'NETWORK',
          `retry_safety=${preCheck.action}: ${preCheck.reason}`,
        );
      }

      let result: SpendContractResult;
      try {
        submittedToTransport = true;
        const intentCtx =
          this.intentStore && intentRecord && ownerToken
            ? {
                scopeKey: intentRecord.scopeKey,
                intentId: intentRecord.intentId,
                ownerToken,
                expectedVersion: currentVersion,
                evmSenderScope,
                ...(nearKeyScope ? { nearKeyScope } : {}),
                paramsHash: buildIntentParamsHash({
                  destination,
                  amountWei: args.amountWei.toString(),
                  chainId: 11155111,
                }),
                payloadHash: localTx.payloadHash,
                unsignedTx: localTx.unsignedTx,
              }
            : undefined;
        result =
          this.deps.nearRequestSpend === this.defaultNearRequestSpend
            ? await this.requestSpendRpc(spendArgs, intentCtx)
            : await this.requestSpend(spendArgs);
      } catch (e) {
        // After an ambiguous RPC error or timeout, perform a read-only lookup and
        // evaluate retry safety. Never auto-retry or generate a replacement ID.
        let postRecord: RequestRecord | null = null;
        try {
          postRecord = await this.getRequestByClientId(clientRequestId);
        } catch {
          postRecord = null;
        }
        const postCheck = evaluateRetrySafety({
          clientRequestId,
          originalTxFinality: 'unknown',
          conflictingTxPending: false,
          requestRecord: postRecord,
        });
        if (this.intentStore && intentRecord) {
          const current = this.intentStore.getByScope(
            this.opts.network,
            this.opts.contractAccount,
            this.opts.agentAccount,
            intentRecord.intentId,
          );
          if (current && (current.state === 'SignedLocal' || current.state === 'Submitting' || current.state === 'Ambiguous')) {
            try {
              this.intentStore.markAmbiguous({
                scopeKey: intentRecord.scopeKey,
                expectedVersion: current.version,
                lastError: e instanceof Error ? e.message : String(e),
                contractDecision: postRecord ? 'Allowed' : current.contractDecision,
                contractStatus: postRecord?.status ?? current.contractStatus,
                nearFinality: current.nearFinality ?? 'unknown',
              });
            } catch {
              // CAS conflict: newer reconciliation/writer already won; do not overwrite.
            }
          }
        }
        const base = e instanceof Error ? e.message : String(e ?? 'unknown error');
        const txNote = this.lastRetainedNearTxHash ? ` [near_tx_hash=${this.lastRetainedNearTxHash}]` : '';
        throw new AgentFenceError(
          'NETWORK',
          `${base}${txNote} | retry_safety=${postCheck.action}: ${postCheck.reason}`,
        );
      }

      if (result.decision === 'Blocked') {
        return {
          decision: 'Blocked',
          reason: result.reason ?? undefined,
          clientRequestId,
          intentId,
          nearTxHash: this.lastRetainedNearTxHash ?? undefined,
        };
      }

      if (
        !result.payload_hash ||
        result.payload_hash.toLowerCase() !== localTx.payloadHash
      ) {
        throw new AgentFenceError(
          'PAYLOAD_MISMATCH',
          `payload mismatch: on-chain ${result.payload_hash} != local ${localTx.payloadHash}`,
        );
      }

      if (!result.unsigned_tx || typeof result.unsigned_tx !== 'string') {
        throw new AgentFenceError(
          'PAYLOAD_MISMATCH',
          'Allowed result missing unsigned_tx required for local EIP-1559 transaction binding check',
        );
      }

      if (
        result.unsigned_tx.toLowerCase().replace(/^0x/, '') !== localUnsignedHex
      ) {
        throw new AgentFenceError(
          'PAYLOAD_MISMATCH',
          'unsigned_tx mismatch between contract and locally reconstructed EIP-1559 tx',
        );
      }

      const attached = this.deps.attachSignature(result, spendArgs);
      const recovered = await this.deps.recoverSigner(
        localTx.payloadHash,
        attached,
      );
      // SECURITY: recovered-signer verification is only as trustworthy as the
      // expected signer address (`derived.address`). That address is produced by
      // the off-chain MPC/RPC derivation path (`deriveEvmAddress`), so the SDK
      // trusts that derivation to be authentic. If an attacker can substitute a
      // different expected address, signer comparison no longer binds the
      // signature to the intended agent. This is an explicit trust assumption,
      // not something the SDK can verify on-chain.
      if (recovered.toLowerCase() !== derived.address.toLowerCase()) {
        throw new AgentFenceError(
          'SIGNER_MISMATCH',
          `signer mismatch: recovered ${recovered} != derived ${derived.address}`,
        );
      }

      const out: PayResult = {
        decision: 'Allowed',
        clientRequestId,
        intentId,
        nearTxHash: this.lastRetainedNearTxHash ?? undefined,
        payloadHash: localTx.payloadHash,
        signedTx: attached.signedTx,
      };
      if (args.broadcast) {
        const { hash, status, blockNumber } = await this.deps.broadcastSepolia(
          attached.signedTx,
        );
        out.txHash = hash;
        out.receiptStatus = status === 'success' ? 'success' : 'reverted';
        out.blockNumber = blockNumber.toString();
        out.etherscanUrl = `https://sepolia.etherscan.io/tx/${hash}`;
      }
      return out;
    } catch (err) {
      // Only release ownership if we have NOT handed off to signing/submission.
      if (!submittedToTransport && this.intentStore && intentRecord && ownerToken) {
        try {
          this.intentStore.releaseExecutionLocks(intentRecord.scopeKey, ownerToken);
        } catch {
          // Ignore if already released by a specific error path above.
        }
      }
      throw err;
    }
  }
}

function buildSpendArgs(
  destination: string,
  amount: string,
  nonce: number,
  max_fee_per_gas: bigint,
  max_priority_fee_per_gas: bigint,
  client_request_id: string,
): SpendContractArgs {
  return {
    destination,
    amount,
    nonce,
    max_fee_per_gas: max_fee_per_gas.toString(),
    max_priority_fee_per_gas: max_priority_fee_per_gas.toString(),
    gas_limit: 21000,
    client_request_id,
  };
}

async function broadcastSepolia(
  signedTx: Hex,
  rpcUrl: string,
): Promise<{ hash: `0x${string}`; status: string; blockNumber: bigint }> {
  const publicClient = publicClientFor(rpcUrl);
  const hash = await publicClient.sendRawTransaction({
    serializedTransaction: signedTx,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  return { hash, status: receipt.status, blockNumber: receipt.blockNumber };
}
