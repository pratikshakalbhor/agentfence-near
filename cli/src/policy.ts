// Policy file parsing/validation and owner-command construction.
// No network access in this module: pure functions, testable offline.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_TIMELOCK_DELAY_NANOS,
  buildInitCall,
  validateNearAccountId,
  toUintBigInt,
  type GovernanceCallSpec,
} from 'agentfence-sdk';

export interface PolicyFile {
  contract: string;
  owner: string;
  agent: string;
  perTxLimitWei: string;
  dailyCapWei: string;
  allowlist: string[];
  paused: boolean;
}

function error(message: string): Error {
  return new Error(message);
}

export function validatePolicy(raw: unknown): PolicyFile {
  if (typeof raw !== 'object' || raw === null) {
    throw error('policy must be a JSON object');
  }
  const p = raw as Record<string, unknown>;
  for (const key of ['contract', 'owner', 'agent', 'perTxLimitWei', 'dailyCapWei', 'allowlist', 'paused']) {
    if (p[key] === undefined) throw error(`policy is missing "${key}"`);
  }
  for (const key of ['contract', 'owner', 'agent'] as const) {
    if (typeof p[key] !== 'string' || p[key].length === 0) {
      throw error(`policy "${key}" must be a non-empty string`);
    }
  }
  for (const key of ['perTxLimitWei', 'dailyCapWei'] as const) {
    const v = p[key];
    if (typeof v !== 'string' || !/^(0|[1-9]\d*)$/.test(v)) {
      throw error(`policy "${key}" must be a positive integer string (wei)`);
    }
    if (BigInt(v) <= 0n) throw error(`policy "${key}" must be > 0`);
  }
  if (BigInt(p.perTxLimitWei as string) > BigInt(p.dailyCapWei as string)) {
    throw error('policy perTxLimitWei must be <= dailyCapWei');
  }
  if (!Array.isArray(p.allowlist)) {
    throw error('policy "allowlist" must be an array of 0x addresses');
  }
  for (const dest of p.allowlist as unknown[]) {
    if (typeof dest !== 'string' || !/^(0x|evm:0x)[0-9a-fA-F]{40}$/.test(dest)) {
      throw error(
        `allowlist item ${JSON.stringify(dest)} is not a valid 0x or evm:0x address`,
      );
    }
  }
  if (typeof p.paused !== 'boolean') {
    throw error('policy "paused" must be a boolean');
  }
  return {
    contract: p.contract as string,
    owner: p.owner as string,
    agent: p.agent as string,
    perTxLimitWei: p.perTxLimitWei as string,
    dailyCapWei: p.dailyCapWei as string,
    allowlist: (p.allowlist as string[]).map(normalizeAllowlistItem),
    paused: p.paused as boolean,
  };
}

/** "0x…" and "evm:0x…" both normalize to the contract's canonical lowercase "evm:0x…" form. */
export function normalizeAllowlistItem(destination: string): string {
  const raw = destination.startsWith('evm:') ? destination.slice(4) : destination;
  return `evm:${raw.toLowerCase()}`;
}

export async function loadPolicyFile(path: string): Promise<PolicyFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    throw error(
      `could not read/parse policy file ${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return validatePolicy(parsed);
}

export interface OwnerCommand {
  method: string;
  argsJson: string;
  description: string;
}

export function ownerCommandFromSpec(spec: GovernanceCallSpec, description: string): OwnerCommand {
  return {
    method: spec.method,
    argsJson: spec.argsJson,
    description,
  };
}

export function parseProposalId(raw: string): bigint {
  if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw)) {
    throw error(`proposalId ${JSON.stringify(raw)} must be a non-negative integer`);
  }
  return toUintBigInt(raw, 'proposal_id');
}

export function validateAccountId(accountId: string, fieldName = 'account_id'): string {
  return validateNearAccountId(accountId, fieldName);
}

/** Render an atomic deploy + init command always supplying explicit initial_delay_nanos (1h default). */
export function renderAtomicDeployInitCommand(params: {
  contract: string;
  wasmPath: string;
  owner: string;
  mpcAccount: string;
  initialDelayNanos?: bigint | string | number;
}): string {
  const contract = validateNearAccountId(params.contract, 'contract');
  const initSpec = buildInitCall({
    owner: params.owner,
    mpcAccount: params.mpcAccount,
    initialDelayNanos: params.initialDelayNanos ?? DEFAULT_TIMELOCK_DELAY_NANOS,
  });
  return [
    'near',
    'contract',
    'deploy',
    contract,
    'use-file',
    params.wasmPath,
    'with-init-call',
    initSpec.method,
    'json-args',
    `'${initSpec.argsJson}'`,
    'prepaid-gas',
    "'100 TeraGas'",
    'attached-deposit',
    "'0 NEAR'",
    'network-config',
    'testnet',
    'sign-with-keychain',
    'send',
  ].join(' ');
}

/** Owner commands, in apply order: set_policy (or propose_register_agent if opts.register),
 *  propose_add_destination*, set_paused.
 *  V2 Phase 2.1: registration and destination additions require timelocked proposals (no direct bypass). */
export function buildOwnerCommands(
  policy: PolicyFile,
  destinationsToAdd: string[],
  opts?: { register?: boolean },
): OwnerCommand[] {
  const commands: OwnerCommand[] = [
    opts?.register
      ? {
          method: 'propose_register_agent',
          argsJson: JSON.stringify({
            agent_id: policy.agent,
            per_tx_limit: policy.perTxLimitWei,
            daily_cap: policy.dailyCapWei,
          }),
          description: `propose_register_agent(agent=${policy.agent}, per_tx_limit=${policy.perTxLimitWei}, daily_cap=${policy.dailyCapWei}) [timelocked]`,
        }
      : {
          method: 'set_policy',
          argsJson: JSON.stringify({
            agent_id: policy.agent,
            per_tx_limit: policy.perTxLimitWei,
            daily_cap: policy.dailyCapWei,
          }),
          description: `set_policy(agent=${policy.agent}, per_tx_limit=${policy.perTxLimitWei}, daily_cap=${policy.dailyCapWei})`,
        },
  ];
  for (const dest of destinationsToAdd) {
    commands.push({
      method: 'propose_add_destination',
      argsJson: JSON.stringify({
        agent_id: policy.agent,
        destination: dest,
      }),
      description: `propose_add_destination(agent=${policy.agent}, destination=${dest}) [timelocked]`,
    });
  }
  commands.push({
    method: 'set_paused',
    argsJson: JSON.stringify({
      agent_id: policy.agent,
      paused: policy.paused,
    }),
    description: `set_paused(agent=${policy.agent}, paused=${policy.paused})`,
  });
  return commands;
}

/** Render the exact near command (json-args form) for display. */
export function renderNearCommand(
  contract: string,
  owner: string,
  command: OwnerCommand,
): string {
  return [
    'near',
    'contract',
    'call-function',
    'as-transaction',
    contract,
    command.method,
    'json-args',
    `'${command.argsJson}'`,
    'prepaid-gas',
    "'100 TeraGas'",
    'attached-deposit',
    "'0 NEAR'",
    `sign-as ${owner}`,
    'network-config',
    'testnet',
    'sign-with-keychain',
    'send',
  ].join(' ');
}

/** Owner signed calls go ONLY through the installed near CLI; the owner
 *  key stays in the user's keychain (the CLI signs with sign-with-keychain).
 *  No key material is read by this tool. */
export function execOwnerCommand(
  contract: string,
  owner: string,
  command: OwnerCommand,
): void {
  execFileSync(
    'near',
    [
      'contract',
      'call-function',
      'as-transaction',
      contract,
      command.method,
      'json-args',
      command.argsJson,
      'prepaid-gas',
      '100 TeraGas',
      'attached-deposit',
      '0 NEAR',
      'sign-as',
      owner,
      'network-config',
      'testnet',
      'sign-with-keychain',
      'send',
    ],
    { stdio: 'inherit' },
  );
}
