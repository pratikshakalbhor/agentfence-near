#!/usr/bin/env node
// agentfence CLI: reads through agentfence-sdk; owner-signed writes go
// through the installed `near` CLI only (owner keystays in the keychain).
import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import readline from 'node:readline/promises';
import { AgentFence, formatBroadcastObservation } from 'agentfence-sdk';
import {
  loadPolicyFile,
  execOwnerCommand,
  type OwnerCommand,
  type PolicyFile,
} from './policy.js';
import { applyPolicy } from './apply.js';

const argv = process.argv.slice(2);
const program = new Command();
program
  .name('agentfence')
  .description('agentfence command-line tool (SDK for reads, near CLI for owner writes)');

function parseNearRpcUrls(): string[] {
  const urls = (process.env.NEAR_RPC_URLS || process.env.NEAR_RPC_URL || 'https://test.rpc.fastnear.com')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return urls.length ? Array.from(new Set(urls)) : ['https://test.rpc.fastnear.com'];
}

const config = {
  contractAccount: process.env.CONTRACT_ACCOUNT ?? '',
  agentAccount: process.env.AGENT_ACCOUNT ?? '',
  evmRpcUrl: process.env.SEPOLIA_RPC_URL ?? undefined,
  nearRpcUrls: parseNearRpcUrls(),
};

const nearRpcSkipUntil = new Map<string, number>();
const [firstNearRpcUrl] = config.nearRpcUrls;
if (!firstNearRpcUrl) {
  throw new Error(
    'no NEAR RPC URL configured: set NEAR_RPC_URL or NEAR_RPC_URLS (default: https://test.rpc.fastnear.com)',
  );
}
let nearRpcLastGood: string = firstNearRpcUrl;

function nearRpcOrder(): string[] {
  const now = Date.now();
  const available = config.nearRpcUrls.filter((u) => (nearRpcSkipUntil.get(u) || 0) <= now);
  const pool = available.length ? available : config.nearRpcUrls.slice();
  const ordered: string[] = [];
  if (pool.includes(nearRpcLastGood)) ordered.push(nearRpcLastGood);
  for (const u of pool) if (!ordered.includes(u)) ordered.push(u);
  return ordered;
}

async function nearRpcView(method: string, args: Record<string, unknown>): Promise<unknown> {
  const body = {
    jsonrpc: '2.0',
    id: 'dot',
    method: 'query',
    params: {
      request_type: 'call_function',
      account_id: config.contractAccount,
      method_name: method,
      args_base64: Buffer.from(JSON.stringify(args), 'utf8').toString('base64'),
      finality: 'final',
    },
  };
  let lastErr: unknown = null;
  for (const url of nearRpcOrder()) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status === 429) {
        nearRpcSkipUntil.set(url, Date.now() + 60000);
        lastErr = new Error(`RPC HTTP 429`);
        continue;
      }
      if (!res.ok) {
        nearRpcSkipUntil.set(url, Date.now() + 60000);
        lastErr = new Error(`RPC HTTP ${res.status}`);
        continue;
      }
      const json = (await res.json()) as { error?: { message?: string }; result?: { result: number[] } };
      if (json.error) {
        lastErr = new Error(json.error.message ?? 'view call failed');
        continue;
      }
      const resultBytes = json.result?.result;
      if (!resultBytes) {
        lastErr = new Error('RPC returned no result bytes');
        continue;
      }
      nearRpcLastGood = url;
      const text = new TextDecoder().decode(new Uint8Array(resultBytes));
      return JSON.parse(text);
    } catch (e) {
      nearRpcSkipUntil.set(url, Date.now() + 60000);
      lastErr = e;
      continue;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'RPC request failed'));
}

function fence(): AgentFence {
  const fckFile = process.env.AGENT_FCK_KEY_FILE;
  if (!fckFile) {
    throw new Error('AGENT_FCK_KEY_FILE is required (path outside the repo)');
  }
  return new AgentFence({
    network: 'testnet',
    contractAccount: config.contractAccount,
    agentAccount: config.agentAccount,
    agentKeyFile: fckFile,
    evmRpcUrl: config.evmRpcUrl,
    nearRpcUrls: config.nearRpcUrls,
  });
}

function requireApi(): AgentFence {
  if (!config.contractAccount || !config.agentAccount) {
    throw new Error('CONTRACT_ACCOUNT and AGENT_ACCOUNT env vars are required');
  }
  return fence();
}

function weiToEth(wei: bigint): string {
  const w = 10n ** 18n;
  // Round to at most 6 decimals (the exact wei value is always shown too).
  const microTotal = ((wei % w) * 1_000_000n + w / 2n) / w; // micro-ETH, rounded
  const whole = wei / w + (microTotal >= 1_000_000n ? 1n : 0n);
  const micro = microTotal % 1_000_000n;
  const trimmed = micro
    ? micro.toString().padStart(6, '0').replace(/0+$/, '')
    : '';
  return trimmed ? `${whole}.${trimmed}` : `${whole}`;
}

/** View-only check used to skip already-allowed destinations in `apply`.
 *  No signing is involved. Uses NEAR_RPC_URL/NEAR_RPC_URLS with fallbacks. */
async function checkDestinationAllowed(
  contract: string,
  agent: string,
  destination: string,
): Promise<boolean> {
  // override contract in case it differs (config.contractAccount is usually same)
  const prev = config.contractAccount;
  if (contract) config.contractAccount = contract;
  try {
    const result = await nearRpcView('is_destination_allowed', { agent_id: agent, destination });
    return result === true;
  } finally {
    config.contractAccount = prev;
  }
}

program
  .command('status')
  .description('Show policy, paused, spent today and the derived address')
  .action(async () => {
    const api = requireApi();
    const [policy, spent, { address }] = await Promise.all([
      api.getPolicy(),
      api.getSpentToday(),
      api.deriveAddress(),
    ]);
    if (!policy) {
      console.log('no policy for this agent');
      return;
    }
    console.log(
      `paused: ${policy.paused} (badge: ${policy.paused ? 'PAUSED' : 'ACTIVE'})`,
    );
    console.log(
      `per_tx_limit: ${policy.per_tx_limit} wei (${weiToEth(BigInt(policy.per_tx_limit))} ETH)`,
    );
    console.log(
      `daily_cap: ${policy.daily_cap} wei (${weiToEth(BigInt(policy.daily_cap))} ETH)`,
    );
    console.log(
      `spent today: ${spent} wei (${weiToEth(spent)} ETH)`,
    );
    console.log(`derived EVM address: ${address}`);
  });

program
  .command('audit')
  .description('Show the latest audit entries')
  .option('--limit <n>', 'limit', '5')
  .action(async (options: { limit: string }) => {
    const api = requireApi();
    const wanted = Math.min(Math.max(parseInt(options.limit, 10) || 5, 1), 50);
    const entries = await api.getAuditLog({ from: 0, limit: 50 });
    const rows = [...entries].reverse().slice(0, wanted);
    for (const e of rows) {
      const decision = e.decision === 'Allowed' ? 'Allowed' : 'Blocked';
      const when = new Date(e.timestamp / 1e6).toLocaleString();
      console.log(
        `#${e.id} ${when} ${e.agent_id} -> ${e.destination} ${e.amount} wei: ${decision}${e.reason ? ` (${e.reason})` : ''}`,
      );
    }
  });

program
  .command('apply <policyFile>')
  .description('Apply a policy file via the owner (near CLI, signed by keychain)')
  .option('--dry-run', 'print commands without running them')
  .option('--yes', 'skip the confirmation prompt')
  .action(async (policyFile: string, options: { dryRun?: boolean; yes?: boolean }) => {
    const policy = await loadPolicyFile(policyFile);
    console.log(
      `policy: contract=${policy.contract} owner=${policy.owner} agent=${policy.agent} perTx=${policy.perTxLimitWei} cap=${policy.dailyCapWei} paused=${policy.paused} destinations=${policy.allowlist.length}`,
    );
    if (!options.dryRun && !options.yes) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const answer = await rl.question(
        `Apply this policy on-chain? [y/N] `,
      );
      rl.close();
      if (answer.trim().toLowerCase() !== 'y') {
        console.log('aborted.');
        return;
      }
    }
    await applyPolicy({
      policy,
      dryRun: Boolean(options.dryRun),
      runCommand: async (command, p) =>
        execOwnerCommand(p.contract, p.owner, command),
      checkAllowed: (c, a, dest) => checkDestinationAllowed(c, a, dest),
    });
    console.log('done.');
  });

program
  .command('pause')
  .description('Pause the agent (owner)')
  .option('--yes', 'skip the confirmation prompt')
  .action(async (options: { yes?: boolean }) => {
    const policy = {
      contract: config.contractAccount,
      owner: process.env.OWNER_ACCOUNT ?? '',
      agent: config.agentAccount,
    } as PolicyFile & { paused: boolean };
    if (!policy.contract || !policy.owner || !policy.agent) {
      throw new Error('CONTRACT_ACCOUNT, OWNER_ACCOUNT and AGENT_ACCOUNT are required');
    }
    execOwnerCommand(policy.contract, policy.owner, {
      method: 'set_paused',
      argsJson: JSON.stringify({ agent_id: policy.agent, paused: true }),
      description: `set_paused(agent=${policy.agent}, paused=true)`,
    });
    console.log('paused.');
  });

program
  .command('resume')
  .description('Resume the agent (owner)')
  .option('--yes', 'skip the confirmation prompt')
  .action(async (options: { yes?: boolean }) => {
    const policy = {
      contract: config.contractAccount,
      owner: process.env.OWNER_ACCOUNT ?? '',
      agent: config.agentAccount,
    } as PolicyFile & { paused: boolean };
    if (!policy.contract || !policy.owner || !policy.agent) {
      throw new Error('CONTRACT_ACCOUNT, OWNER_ACCOUNT and AGENT_ACCOUNT are required');
    }
    execOwnerCommand(policy.contract, policy.owner, {
      method: 'set_paused',
      argsJson: JSON.stringify({ agent_id: policy.agent, paused: false }),
      description: `set_paused(agent=${policy.agent}, paused=false)`,
    });
    console.log('resumed.');
  });

program
  .command('governance')
  .description('Show governance status (owner, pending owner, guardian, global pause, revocation, pending proposals)')
  .action(async () => {
    const api = requireApi();
    const [gov, revoked, proposals] = await Promise.all([
      api.getGovernanceStatus(),
      api.isAgentRevoked(),
      api.getPendingProposals({ from: 0, limit: 32 }),
    ]);
    console.log(
      JSON.stringify(
        {
          owner: gov.owner,
          pending_owner: gov.pending_owner,
          guardian: gov.guardian,
          global_paused: gov.global_paused,
          timelock_delay_seconds: Math.round(gov.timelock_delay_nanos / 1e9),
          ownership_epoch: gov.ownership_epoch,
          agent_revoked: revoked,
          pending_proposal_count: gov.pending_proposal_count,
          pending_proposals: proposals.map((p) => ({
            id: p.id,
            action: p.action,
            status: p.status,
            execute_after_iso: new Date(p.execute_after / 1e6).toISOString(),
          })),
        },
        null,
        2,
      ),
    );
  });

program
  .command('request <requestId>')
  .description('Show a request record and its unverified off-chain broadcast observation')
  .action(async (requestId: string) => {
    const id = Number.parseInt(requestId, 10);
    if (!Number.isInteger(id) || id < 0) {
      throw new Error('requestId must be a non-negative integer');
    }
    const api = requireApi();
    const record = await api.getRequest(id);
    if (!record) {
      console.log(`request #${id} not found`);
      return;
    }
    const obs = formatBroadcastObservation(record);
    console.log(
      JSON.stringify(
        {
          id: record.id,
          client_request_id: record.client_request_id,
          status: record.status,
          evm_nonce: record.evm_nonce,
          destination: record.destination,
          amount: record.amount,
          max_fee: record.max_fee,
          reserved: record.reserved,
          refunded: record.refunded,
          broadcast_status: obs.status,
          observation_verified: obs.observationVerified,
          broadcast_label: obs.label,
          observed_tx_hash: record.observed_tx_hash,
          reason: record.reason,
        },
        null,
        2,
      ),
    );
  });

program
  .command('pay <to> <amountWei>')
  .description('Pay a destination (SDK, function-call key only; V2 requires --request-id)')
  .requiredOption('--request-id <id>', 'mandatory unique client_request_id ([A-Za-z0-9._:-]{1,128})')
  .option('--broadcast', 'broadcast the signed Sepolia transaction')
  .action(
    async (
      to: string,
      amountWei: string,
      options: { requestId: string; broadcast?: boolean },
    ) => {
      const api = requireApi();
      const result = await api.pay({
        to,
        amountWei: BigInt(amountWei),
        clientRequestId: options.requestId,
        broadcast: options.broadcast === true,
      });
      console.log(
        JSON.stringify(
          {
            decision: result.decision,
            clientRequestId: result.clientRequestId,
            reason: result.reason,
            payloadHash: result.payloadHash,
            txHash: result.txHash,
            receiptStatus: result.receiptStatus,
            blockNumber: result.blockNumber,
            etherscanUrl: result.etherscanUrl,
          },
          null,
          2,
        ),
      );
    },
  );

await program.parseAsync(process.argv);
