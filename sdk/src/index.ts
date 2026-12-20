// agentfence-sdk: minimal TypeScript client for the agentfence contract.
// The agent holds only a function-call key; the SDK never needs (or logs)
// anything beyond that key.
import { contracts, chainAdapters } from 'chainsig.js';
import { Account, JsonRpcProvider } from 'near-api-js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
}

export interface PayResult {
  decision: 'Allowed' | 'Blocked';
  reason?: string;
  clientRequestId: string;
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

function isSpendRetryableBeforeProcessing(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = (err as any)?.code ?? (err as any)?.cause?.code;
  // Clearly rejected before processing.
  if (/\b429\b|Too Many Requests/i.test(msg)) return true;
  if (/\b503\b|Service Unavailable/i.test(msg)) return true;

  // Timeouts/aborted connections after the request was sent are ambiguous: do not retry.
  if (/timeout|timed out|ETIMEDOUT|aborted|abort|ECONNRESET|socket hang up/i.test(msg)) return false;
  if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || code === 'ECONNRESET') return false;

  // Connection/DNS errors that occurred before any response.
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED') return true;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED/i.test(msg)) return true;
  return false;
}

function spendAmbiguousOrUnsafeError(err: unknown): Error {
  const base = err instanceof Error ? err.message : String(err ?? 'unknown error');
  return new AgentFenceError(
    'NETWORK',
    `request_spend failed (${base}). Do not retry blindly; check \`agentfence audit\` before trying again (or call \`get_request_by_client_id\`).`,
  );
}

export class AgentFence {
  private readonly opts: AgentFenceOptions;
  private readonly nearRpcUrls: string[];
  private readonly nearRpcSkipUntil = new Map<string, number>();
  private nearRpcLastGood: string;
  private readonly evmRpcUrl: string;
  private provider: JsonRpcProvider;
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
    this.evmRpcUrl = opts.evmRpcUrl ?? SEPOLIA_RPC_DEFAULT;
    // Secrets are loaded by the caller-provided key material; the key
    // string itself is never logged.
    if (!opts.agentKey && !opts.agentKeyFile) {
      throw new AgentFenceError(
        'CONFIG',
        'agentKeyFile or agentKey (function-call key) is required',
      );
    }
    this.provider = new JsonRpcProvider({ url: this.nearRpcLastGood });
    this.deps = {
      deriveEvmAddress: (c, a, rpc) => deriveEvmAddress(c, a, rpc),
      getNonceAndFees: (addr, rpc) => getNonceAndFees(addr, rpc),
      nearCallView: (method, args) => this.callViewRpc(method, args),
      nearRequestSpend: async (args) => this.requestSpendRpc(args),
      attachSignature: (result, args) => attachSignature(result, args),
      recoverSigner: (hash, attached) => recoverSigner(hash, attached),
      broadcastSepolia: async (signedTx) =>
        broadcastSepolia(signedTx, this.evmRpcUrl),
    };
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
        const res = await fetch(url, {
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
        this.provider = new JsonRpcProvider({ url });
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

  private async requestSpendRpc(args: SpendContractArgs): Promise<SpendContractResult> {
    let lastErr: unknown = null;
    const key = await this.resolveFckKey();
    for (const url of this.rpcOrder()) {
      try {
        this.provider = new JsonRpcProvider({ url });
        const account = new Account(this.opts.agentAccount, this.provider, key as never);
        const result = await account.callFunction({
          contractId: this.opts.contractAccount,
          methodName: 'request_spend',
          args: args as unknown as Record<string, unknown>,
          gas: '400000000000000',
          deposit: '0',
        });
        this.nearRpcLastGood = url;
        return result as unknown as SpendContractResult;
      } catch (e) {
        if (isSpendRetryableBeforeProcessing(e)) {
          this.nearRpcSkipUntil.set(url, Date.now() + 60000);
          lastErr = e;
          continue;
        }
        throw spendAmbiguousOrUnsafeError(e);
      }
    }
    // Only reached when every attempted endpoint clearly rejected before processing.
    throw spendAmbiguousOrUnsafeError(lastErr ?? new Error('RPC request failed'));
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
        `could not read agent key file ${file}`,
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
    const clientRequestId = validateClientRequestId(args.clientRequestId);
    const destination = normalizeDestination(args.to);
    const derived = await this.deps.deriveEvmAddress(
      this.opts.contractAccount,
      this.opts.agentAccount,
      this.evmRpcUrl,
    );
    const fees = await this.deps.getNonceAndFees(derived.address, this.evmRpcUrl);
    if (!feeWithinCap(fees.max_fee_per_gas)) {
      throw new AgentFenceError(
        'FEE_CAP',
        `fee ${fees.max_fee_per_gas * GAS_LIMIT} exceeds MAX_FEE_WEI ${MAX_FEE_WEI}`,
      );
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
      throw new AgentFenceError(
        'NETWORK',
        `retry_safety=${preCheck.action}: ${preCheck.reason}`,
      );
    }

    let result: SpendContractResult;
    try {
      result = await this.requestSpend(spendArgs);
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
      const base = e instanceof Error ? e.message : String(e ?? 'unknown error');
      throw new AgentFenceError(
        'NETWORK',
        `${base} | retry_safety=${postCheck.action}: ${postCheck.reason}`,
      );
    }

    if (result.decision === 'Blocked') {
      return {
        decision: 'Blocked',
        reason: result.reason ?? undefined,
        clientRequestId,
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

    if (
      result.unsigned_tx &&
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
    if (recovered.toLowerCase() !== derived.address.toLowerCase()) {
      throw new AgentFenceError(
        'SIGNER_MISMATCH',
        `signer mismatch: recovered ${recovered} != derived ${derived.address}`,
      );
    }

    const out: PayResult = {
      decision: 'Allowed',
      clientRequestId,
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
