// Structured host/operator-controlled payment grants (Phase 3B.1 F01).
//
// Distinguishes trusted *payment authorization* from bare intent *identity*.
// Autonomous callers (LLM/MCP/agent) may NOT create, modify, or broaden grants.
import { readFileSync } from 'node:fs';

export interface PaymentGrant {
  intent_id: string;
  network: 'testnet';
  contract_account: string;
  agent_account: string;
  /** Canonical lowercase `evm:0x` + 40 hex characters. */
  destination: string;
  /** Exact positive integer string in wei. */
  amount_wei: string;
  /** Exact positive safe integer EVM chain ID (Sepolia = 11155111). */
  chain_id: number;
  /** Mandatory fee ceiling (`max_fee_per_gas * gas_limit`) in wei. */
  max_fee_wei: string;
}

export type PaymentGrantRegistry = ReadonlyMap<string, PaymentGrant>;

const INTENT_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const NEAR_ACCOUNT_RE = /^[a-z0-9._-]{2,64}$/;
const POS_UINT_RE = /^[1-9]\d*$/;
const DEST_RE = /^(0x|evm:0x)[0-9a-fA-F]{40}$/;

const REQUIRED_FIELDS = [
  'intent_id',
  'network',
  'contract_account',
  'agent_account',
  'destination',
  'amount_wei',
  'chain_id',
  'max_fee_wei',
] as const;

export function makeGrantKey(
  network: string,
  contractAccount: string,
  agentAccount: string,
  intentId: string,
): string {
  return `${network}|${contractAccount}|${agentAccount}|${intentId}`;
}

function canonicalDest(raw: string): string {
  const body = raw.startsWith('evm:') ? raw.slice(4) : raw;
  return `evm:${body.toLowerCase()}`;
}

/** Validate a single structured payment grant strictly. */
export function validatePaymentGrant(raw: unknown): PaymentGrant {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('payment grant must be a JSON object (ID-only strings are rejected)');
  }
  const obj = raw as Record<string, unknown>;
  for (const field of REQUIRED_FIELDS) {
    if (!(field in obj) || obj[field] === undefined || obj[field] === null) {
      throw new Error(`payment grant missing required field "${field}"`);
    }
  }
  const intent_id = obj.intent_id;
  if (typeof intent_id !== 'string' || !INTENT_ID_RE.test(intent_id)) {
    throw new Error('payment grant "intent_id" has invalid format');
  }
  const network = obj.network;
  if (network !== 'testnet') {
    throw new Error('payment grant "network" must be "testnet"');
  }
  const contract_account = obj.contract_account;
  if (
    typeof contract_account !== 'string' ||
    !NEAR_ACCOUNT_RE.test(contract_account) ||
    contract_account.includes('..')
  ) {
    throw new Error('payment grant "contract_account" is not a valid NEAR account ID');
  }
  const agent_account = obj.agent_account;
  if (
    typeof agent_account !== 'string' ||
    !NEAR_ACCOUNT_RE.test(agent_account) ||
    agent_account.includes('..')
  ) {
    throw new Error('payment grant "agent_account" is not a valid NEAR account ID');
  }
  const destination = obj.destination;
  if (typeof destination !== 'string' || !DEST_RE.test(destination)) {
    throw new Error('payment grant "destination" must be a valid 0x or evm:0x address');
  }
  const amount_wei = obj.amount_wei;
  if (typeof amount_wei !== 'string' || !POS_UINT_RE.test(amount_wei)) {
    throw new Error('payment grant "amount_wei" must be a positive decimal integer string');
  }
  const chain_id = obj.chain_id;
  if (typeof chain_id !== 'number' || !Number.isSafeInteger(chain_id) || chain_id <= 0) {
    throw new Error('payment grant "chain_id" must be a positive safe integer');
  }
  const max_fee_wei = obj.max_fee_wei;
  if (typeof max_fee_wei !== 'string' || !POS_UINT_RE.test(max_fee_wei)) {
    throw new Error('payment grant "max_fee_wei" is mandatory and must be a positive decimal integer string');
  }
  return {
    intent_id,
    network,
    contract_account,
    agent_account,
    destination: canonicalDest(destination),
    amount_wei,
    chain_id,
    max_fee_wei,
  };
}

/** Parse and validate a registry JSON array; rejects bare IDs, duplicates, and conflicts. */
export function parsePaymentGrantRegistry(raw: unknown): PaymentGrantRegistry {
  if (!Array.isArray(raw)) {
    throw new Error('intent registry must be a JSON array of structured payment grants');
  }
  const map = new Map<string, PaymentGrant>();
  for (const item of raw) {
    const grant = validatePaymentGrant(item);
    const key = makeGrantKey(
      grant.network,
      grant.contract_account,
      grant.agent_account,
      grant.intent_id,
    );
    if (map.has(key)) {
      throw new Error(`duplicate or conflicting payment grant for intent_id ${JSON.stringify(grant.intent_id)}`);
    }
    map.set(key, grant);
  }
  return map;
}

export function loadPaymentGrantRegistryFile(filePath: string): PaymentGrantRegistry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    // Do not leak filesystem paths in public errors.
    throw new Error('failed to read or parse payment grant registry file');
  }
  return parsePaymentGrantRegistry(parsed);
}

/** Verify a requested payment matches a grant across ALL bound fields (pre-nonce/pre-signing). */
export function verifyPaymentAgainstGrant(
  grant: PaymentGrant,
  req: {
    intentId: string;
    network: string;
    contractAccount: string;
    agentAccount: string;
    destination: string;
    amountWei: bigint;
    chainId: number;
    maxFeeWei?: bigint;
  },
): void {
  if (grant.intent_id !== req.intentId) {
    throw new Error('grant mismatch: intent_id not authorized');
  }
  if (grant.network !== req.network) {
    throw new Error('grant mismatch: network not authorized');
  }
  if (grant.contract_account !== req.contractAccount) {
    throw new Error('grant mismatch: contract_account not authorized');
  }
  if (grant.agent_account !== req.agentAccount) {
    throw new Error('grant mismatch: agent_account not authorized');
  }
  if (grant.destination !== canonicalDest(req.destination)) {
    throw new Error('grant mismatch: destination not authorized');
  }
  if (BigInt(grant.amount_wei) !== req.amountWei) {
    throw new Error('grant mismatch: amount_wei not authorized');
  }
  if (grant.chain_id !== req.chainId) {
    throw new Error('grant mismatch: chain_id not authorized');
  }
  if (req.maxFeeWei !== undefined && req.maxFeeWei > BigInt(grant.max_fee_wei)) {
    throw new Error('grant mismatch: constructed transaction fee exceeds grant max_fee_wei');
  }
}

/** Look up and verify a grant inside a registry (fail-closed when absent). */
export function resolveAndVerifyGrant(
  registry: PaymentGrantRegistry | null | undefined,
  req: {
    intentId: string;
    network: string;
    contractAccount: string;
    agentAccount: string;
    destination: string;
    amountWei: bigint;
    chainId: number;
    maxFeeWei?: bigint;
  },
): PaymentGrant {
  if (!registry) {
    throw new Error('structured payment grant registry is required for autonomous execution');
  }
  const key = makeGrantKey(req.network, req.contractAccount, req.agentAccount, req.intentId);
  const grant = registry.get(key);
  if (!grant) {
    throw new Error(`no authorized payment grant found for intent_id ${JSON.stringify(req.intentId)}`);
  }
  verifyPaymentAgainstGrant(grant, req);
  return grant;
}
