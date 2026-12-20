#!/usr/bin/env node
// agentfence CLI: reads through agentfence-sdk / read-only NEAR RPC;
// owner/guardian writes go through the installed `near` CLI only
// (signing keys stay in the user's keychain).
import { Command } from 'commander';
import readline from 'node:readline/promises';
import {
  AgentFence,
  defaultIntentDbPath,
  formatBroadcastObservation,
  loadPaymentGrantRegistryFile,
  makeIntentScopeKey,
  parseLosslessJson,
  isProposalStale,
  buildProposeRegisterAgentCall,
  buildProposeAddDestinationCall,
  buildProposeLimitIncreaseCall,
  buildProposeReactivateAgentCall,
  buildProposeTimelockDelayCall,
  buildExecuteProposalCall,
  buildCancelProposalCall,
  buildPruneInvalidatedCall,
  buildRevokeAgentCall,
  buildSetGuardianCall,
  buildEmergencyPauseGlobalCall,
  buildSetGlobalPausedCall,
  buildProposeOwnerCall,
  buildCancelOwnershipTransferCall,
  buildAcceptOwnershipCall,
  buildSetPausedCall,
  type GovernanceProposal,
  type GovernanceStatus,
  type RateWindow,
} from 'agentfence-sdk';
import {
  loadPolicyFile,
  execOwnerCommand,
  ownerCommandFromSpec,
  parseProposalId,
  validateAccountId,
  type PolicyFile,
} from './policy.js';
import { applyPolicy } from './apply.js';
import {
  parseGovernanceEventsFromTxStatus,
  classifyProposalLiveState,
  formatNanosAsIso,
  type NearTxStatusPayload,
} from './events.js';

const program = new Command();
program
  .name('agentfence')
  .description('agentfence V2 command-line tool (SDK/RPC for reads, near CLI for governance writes)');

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

async function nearRpcPost(body: Record<string, unknown>): Promise<unknown> {
  let lastErr: unknown = null;
  for (const url of nearRpcOrder()) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status === 429 || !res.ok) {
        nearRpcSkipUntil.set(url, Date.now() + 60000);
        lastErr = new Error(`RPC HTTP ${res.status}`);
        continue;
      }
      const json = (await res.json()) as { error?: { message?: string }; result?: unknown };
      if (json.error) {
        lastErr = new Error(json.error.message ?? JSON.stringify(json.error));
        continue;
      }
      nearRpcLastGood = url;
      return json.result;
    } catch (e) {
      nearRpcSkipUntil.set(url, Date.now() + 60000);
      lastErr = e;
      continue;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'RPC request failed'));
}

async function nearRpcView<T = unknown>(method: string, args: Record<string, unknown>): Promise<T> {
  const result = (await nearRpcPost({
    jsonrpc: '2.0',
    id: 'cli-view',
    method: 'query',
    params: {
      request_type: 'call_function',
      account_id: config.contractAccount,
      method_name: method,
      args_base64: Buffer.from(JSON.stringify(args), 'utf8').toString('base64'),
      finality: 'final',
    },
  })) as { result?: number[] } | undefined;
  const resultBytes = result?.result;
  if (!resultBytes) {
    throw new Error('RPC returned no result bytes');
  }
  const text = new TextDecoder().decode(new Uint8Array(resultBytes));
  return parseLosslessJson<T>(text);
}

async function nearRpcTxStatus(txHash: string, senderAccount: string): Promise<NearTxStatusPayload> {
  const result = await nearRpcPost({
    jsonrpc: '2.0',
    id: 'cli-tx',
    method: 'EXPERIMENTAL_tx_status',
    params: {
      tx_hash: txHash,
      sender_account_id: senderAccount,
      wait_until: 'FINAL',
    },
  });
  return result as NearTxStatusPayload;
}

function requireContractAccount(): string {
  if (!config.contractAccount) {
    throw new Error('CONTRACT_ACCOUNT env var is required');
  }
  return validateAccountId(config.contractAccount, 'CONTRACT_ACCOUNT');
}

function requireSignerEnv(signerEnvName = 'OWNER_ACCOUNT'): { contract: string; signer: string } {
  const contract = requireContractAccount();
  const signerRaw = process.env[signerEnvName] ?? '';
  if (!signerRaw) {
    throw new Error(`${signerEnvName} env var is required`);
  }
  return { contract, signer: validateAccountId(signerRaw, signerEnvName) };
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
    submissionRpcUrl: process.env.NEAR_SUBMISSION_RPC_URL || undefined,
    intentDbPath: process.env.AGENTFENCE_INTENT_DB || defaultIntentDbPath(),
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
  const microTotal = ((wei % w) * 1_000_000n + w / 2n) / w;
  const whole = wei / w + (microTotal >= 1_000_000n ? 1n : 0n);
  const micro = microTotal % 1_000_000n;
  const trimmed = micro ? micro.toString().padStart(6, '0').replace(/0+$/, '') : '';
  return trimmed ? `${whole}.${trimmed}` : `${whole}`;
}

async function checkDestinationAllowed(
  contract: string,
  agent: string,
  destination: string,
): Promise<boolean> {
  const prev = config.contractAccount;
  if (contract) config.contractAccount = contract;
  try {
    const result = await nearRpcView<boolean>('is_destination_allowed', {
      agent_id: agent,
      destination,
    });
    return result === true;
  } finally {
    config.contractAccount = prev;
  }
}

function proposalAgentId(action: GovernanceProposal['action']): string | null {
  if ('RegisterAgent' in action) return action.RegisterAgent.agent_id;
  if ('AddDestination' in action) return action.AddDestination.agent_id;
  if ('IncreaseLimits' in action) return action.IncreaseLimits.agent_id;
  if ('ReactivateAgent' in action) return action.ReactivateAgent.agent_id;
  return null;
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
    console.log(`paused: ${policy.paused} (badge: ${policy.paused ? 'PAUSED' : 'ACTIVE'})`);
    console.log(`per_tx_limit: ${policy.per_tx_limit} wei (${weiToEth(BigInt(policy.per_tx_limit))} ETH)`);
    console.log(`daily_cap: ${policy.daily_cap} wei (${weiToEth(BigInt(policy.daily_cap))} ETH)`);
    console.log(`spent today: ${spent} wei (${weiToEth(spent)} ETH)`);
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
      const when = formatNanosAsIso(e.timestamp) ?? String(e.timestamp);
      console.log(
        `#${e.id} ${when} ${e.agent_id} -> ${e.destination} ${e.amount} wei: ${decision}${e.reason ? ` (${e.reason})` : ''}`,
      );
    }
  });

program
  .command('apply <policyFile>')
  .description('Apply a policy file via the owner (near CLI, signed by keychain)')
  .option('--register', 'use propose_register_agent (timelocked) instead of set_policy for a new agent')
  .option('--dry-run', 'print commands without running them')
  .option('--yes', 'skip the confirmation prompt')
  .action(async (policyFile: string, options: { register?: boolean; dryRun?: boolean; yes?: boolean }) => {
    const policy = await loadPolicyFile(policyFile);
    console.log(
      `policy: contract=${policy.contract} owner=${policy.owner} agent=${policy.agent} perTx=${policy.perTxLimitWei} cap=${policy.dailyCapWei} paused=${policy.paused} destinations=${policy.allowlist.length} register=${Boolean(options.register)}`,
    );
    if (!options.dryRun && !options.yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question('Apply this policy on-chain? [y/N] ');
      rl.close();
      if (answer.trim().toLowerCase() !== 'y') {
        console.log('aborted.');
        return;
      }
    }
    await applyPolicy({
      policy,
      dryRun: Boolean(options.dryRun),
      register: Boolean(options.register),
      runCommand: async (command, p) => execOwnerCommand(p.contract, p.owner, command),
      checkAllowed: (c, a, dest) => checkDestinationAllowed(c, a, dest),
    });
    console.log('done.');
  });

program
  .command('pause')
  .description('Pause an agent (owner or guardian)')
  .option('--agent <account>', 'agent account (defaults to AGENT_ACCOUNT)')
  .option('--signer-env <name>', 'env var containing signer account', 'OWNER_ACCOUNT')
  .action((options: { agent?: string; signerEnv: string }) => {
    const { contract, signer } = requireSignerEnv(options.signerEnv);
    const agent = validateAccountId(options.agent ?? config.agentAccount, 'agent_id');
    const spec = buildSetPausedCall(agent, true);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `set_paused(agent=${agent}, paused=true)`));
    console.log('paused.');
  });

program
  .command('resume')
  .description('Resume an agent (owner only)')
  .option('--agent <account>', 'agent account (defaults to AGENT_ACCOUNT)')
  .action((options: { agent?: string }) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const agent = validateAccountId(options.agent ?? config.agentAccount, 'agent_id');
    const spec = buildSetPausedCall(agent, false);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `set_paused(agent=${agent}, paused=false)`));
    console.log('resumed.');
  });

program
  .command('governance')
  .description('Show full V2 read-only governance status, versions, caps, and pending proposals')
  .option('--agent <account>', 'optional agent account (defaults to AGENT_ACCOUNT)')
  .action(async (options: { agent?: string }) => {
    requireContractAccount();
    const agent = options.agent || config.agentAccount || null;
    const [gov, proposals, revoked, agentPolicyVersion, rateWindow] = await Promise.all([
      nearRpcView<GovernanceStatus>('get_governance_status', {}),
      nearRpcView<GovernanceProposal[]>('get_pending_proposals', { from_id: 0, limit: 32 }),
      agent ? nearRpcView<boolean>('is_agent_revoked', { agent_id: agent }) : Promise.resolve(null),
      agent ? nearRpcView<number>('get_agent_policy_version', { agent_id: agent }) : Promise.resolve(null),
      agent ? nearRpcView<RateWindow | null>('get_rate_window', { agent_id: agent }) : Promise.resolve(null),
    ]);
    const list = Array.isArray(proposals) ? proposals : [];
    const delaySeconds = Number(BigInt(String(gov.timelock_delay_nanos)) / 1_000_000_000n);
    const enriched = await Promise.all(
      list.map(async (p) => {
        const target = proposalAgentId(p.action);
        const ver =
          target && target === agent && agentPolicyVersion !== null
            ? agentPolicyVersion
            : target
              ? await nearRpcView<number>('get_agent_policy_version', { agent_id: target })
              : undefined;
        const staleReason = isProposalStale(p, gov, ver);
        return {
          id: p.id,
          action: p.action,
          status: p.status,
          ownership_epoch: p.ownership_epoch,
          agent_policy_version: p.agent_policy_version,
          global_config_version: p.global_config_version,
          created_at: String(p.created_at),
          execute_after: String(p.execute_after),
          execute_after_iso: formatNanosAsIso(p.execute_after),
          stale: staleReason !== null,
          stale_reason: staleReason,
        };
      }),
    );
    console.log(
      JSON.stringify(
        {
          owner: gov.owner,
          pending_owner: gov.pending_owner,
          guardian: gov.guardian,
          global_paused: gov.global_paused,
          timelock_delay_nanos: String(gov.timelock_delay_nanos),
          timelock_delay_seconds: delaySeconds,
          ownership_epoch: gov.ownership_epoch,
          global_config_version: gov.global_config_version,
          pending_proposal_count: gov.pending_proposal_count,
          retained_proposal_count: gov.retained_proposal_count,
          agent_retained_proposal_count: gov.agent_retained_proposal_count,
          max_retained_proposals: gov.max_retained_proposals,
          max_agent_retained_proposals: gov.max_agent_retained_proposals,
          max_pending_proposals_per_agent: gov.max_pending_proposals_per_agent,
          revoked_agents_count: gov.revoked_agents_count,
          agent,
          agent_revoked: revoked,
          agent_policy_version: agentPolicyVersion,
          rate_window: rateWindow,
          pending_proposals: enriched,
        },
        null,
        2,
      ),
    );
  });

program
  .command('governance-events')
  .description('Inspect NEP-297 governance events in a finalized NEAR transaction (historical, NOT continuous monitoring)')
  .requiredOption('--tx <hash>', 'finalized NEAR transaction hash')
  .requiredOption('--sender <account>', 'NEAR transaction sender account')
  .action(async (options: { tx: string; sender: string }) => {
    const contract = requireContractAccount();
    const sender = validateAccountId(options.sender, '--sender');
    const txHash = options.tx.trim();
    if (!/^[A-Za-z0-9]{20,80}$/.test(txHash)) {
      throw new Error(`invalid transaction hash: ${JSON.stringify(txHash)}`);
    }

    const txStatus = await nearRpcTxStatus(txHash, sender);
    const parsed = parseGovernanceEventsFromTxStatus(txStatus, contract);

    const uniqueProposalIds = Array.from(
      new Set(parsed.events.map((e) => e.proposalId).filter((v): v is string => v !== null)),
    );
    const govStatus = await nearRpcView<GovernanceStatus>('get_governance_status', {});
    const liveProposalStates = await Promise.all(
      uniqueProposalIds.map(async (idStr) => {
        const liveProposal = await nearRpcView<GovernanceProposal | null>('get_proposal', {
          proposal_id: Number(idStr),
        });
        const target = liveProposal ? proposalAgentId(liveProposal.action) : null;
        const ver = target
          ? await nearRpcView<number>('get_agent_policy_version', { agent_id: target })
          : undefined;
        return classifyProposalLiveState({
          proposalId: idStr,
          liveProposal,
          governanceStatus: govStatus,
          agentPolicyVersion: ver,
        });
      }),
    );

    console.log(
      JSON.stringify(
        {
          notice:
            'Transaction-based event inspection only (NOT continuous monitoring or automatic guardian alerting). Events are historical activity; live contract views are authoritative.',
          tx_hash: parsed.txHash ?? txHash,
          expected_contract: contract,
          events: parsed.events.map((e) => ({
            tx_hash: e.txHash ?? txHash,
            receipt_id: e.receiptId,
            log_index: e.logIndex,
            event: e.event,
            applied: e.applied,
            receipt_status: e.statusLabel,
            proposal_id: e.proposalId,
            action_kind: e.actionKind,
            agent_id: e.agentId,
            execute_after_nanos: e.executeAfterNanos,
            execute_after_iso: e.executeAfterIso,
            data: e.data,
          })),
          live_proposal_states: liveProposalStates,
          diagnostics: {
            malformed_count: parsed.malformedCount,
            malformed_details: parsed.malformedDetails,
            unrelated_contract_count: parsed.unrelatedContractCount,
            ignored_standard_or_version_count: parsed.ignoredStandardOrVersionCount,
            duplicate_count: parsed.duplicateCount,
          },
        },
        null,
        2,
      ),
    );
  });

program
  .command('propose-register <agentId> <perTxWei> <dailyCapWei>')
  .description('Queue timelocked agent registration proposal (owner)')
  .action((agentId: string, perTxWei: string, dailyCapWei: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildProposeRegisterAgentCall({
      agentId,
      perTxLimitWei: perTxWei,
      dailyCapWei,
    });
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `propose_register_agent(${agentId})`));
  });

program
  .command('propose-dest <agentId> <destination>')
  .description('Queue timelocked destination allowlist proposal (owner)')
  .action((agentId: string, destination: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildProposeAddDestinationCall({ agentId, destination });
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `propose_add_destination(${agentId}, ${destination})`));
  });

program
  .command('propose-limits <agentId> <perTxWei> <dailyCapWei>')
  .description('Queue timelocked spending limit increase proposal (owner)')
  .action((agentId: string, perTxWei: string, dailyCapWei: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildProposeLimitIncreaseCall({
      agentId,
      perTxLimitWei: perTxWei,
      dailyCapWei,
    });
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `propose_limit_increase(${agentId})`));
  });

program
  .command('propose-reactivate <agentId>')
  .description('Queue timelocked agent reactivation proposal (owner)')
  .action((agentId: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildProposeReactivateAgentCall(agentId);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `propose_reactivate_agent(${agentId})`));
  });

program
  .command('propose-delay <delayNanos>')
  .description('Queue timelocked governance delay change ([600000000000, 604800000000000] nanos, owner)')
  .action((delayNanos: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildProposeTimelockDelayCall(delayNanos);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `propose_timelock_delay(${delayNanos})`));
  });

program
  .command('execute-proposal <proposalId>')
  .description('Execute a matured, non-stale governance proposal (owner)')
  .action((proposalId: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const id = parseProposalId(proposalId);
    const spec = buildExecuteProposalCall(id);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `execute_proposal(${id})`));
  });

program
  .command('cancel-proposal <proposalId>')
  .description('Cancel a pending governance proposal (owner or guardian)')
  .option('--signer-env <name>', 'env var containing signer account', 'OWNER_ACCOUNT')
  .action((proposalId: string, options: { signerEnv: string }) => {
    const { contract, signer } = requireSignerEnv(options.signerEnv);
    const id = parseProposalId(proposalId);
    const spec = buildCancelProposalCall(id);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `cancel_proposal(${id})`));
  });

program
  .command('prune-invalidated')
  .description('Permissionlessly remove provably invalidated stale proposals (maintenance only)')
  .option('--limit <n>', 'max proposals to scan/prune (1..32)', '32')
  .option('--signer-env <name>', 'env var containing signer account', 'OWNER_ACCOUNT')
  .action((options: { limit: string; signerEnv: string }) => {
    const { contract, signer } = requireSignerEnv(options.signerEnv);
    const limit = parseProposalId(options.limit);
    if (limit < 1n || limit > 32n) {
      throw new Error('--limit must be between 1 and 32');
    }
    const spec = buildPruneInvalidatedCall(limit);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `prune_invalidated(${limit})`));
  });

program
  .command('revoke <agentId>')
  .description('Immediately revoke an agent at contract policy level (owner or guardian)')
  .option('--signer-env <name>', 'env var containing signer account', 'OWNER_ACCOUNT')
  .action((agentId: string, options: { signerEnv: string }) => {
    const { contract, signer } = requireSignerEnv(options.signerEnv);
    const spec = buildRevokeAgentCall(agentId);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `revoke_agent(${agentId})`));
  });

program
  .command('set-guardian <guardianOrNone>')
  .description('Set or clear the pause-only guardian account (pass "none" to clear; owner only)')
  .action((guardianOrNone: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const guardian = guardianOrNone.toLowerCase() === 'none' ? null : guardianOrNone;
    const spec = buildSetGuardianCall(guardian);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `set_guardian(${guardian ?? 'null'})`));
  });

program
  .command('pause-global')
  .description('Immediately activate global emergency pause (owner or guardian)')
  .option('--signer-env <name>', 'env var containing signer account', 'OWNER_ACCOUNT')
  .action((options: { signerEnv: string }) => {
    const { contract, signer } = requireSignerEnv(options.signerEnv);
    const spec = buildEmergencyPauseGlobalCall();
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, 'emergency_pause_global()'));
  });

program
  .command('resume-global')
  .description('Lift global pause (owner only)')
  .action(() => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildSetGlobalPausedCall(false);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, 'set_global_paused(false)'));
  });

program
  .command('propose-owner <newOwner>')
  .description('Start two-step ownership transfer (owner only)')
  .action((newOwner: string) => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildProposeOwnerCall(newOwner);
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, `propose_owner(${newOwner})`));
  });

program
  .command('cancel-owner')
  .description('Cancel pending ownership transfer (owner only)')
  .action(() => {
    const { contract, signer } = requireSignerEnv('OWNER_ACCOUNT');
    const spec = buildCancelOwnershipTransferCall();
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, 'cancel_ownership_transfer()'));
  });

program
  .command('accept-owner')
  .description('Accept pending ownership transfer (pending owner only)')
  .option('--signer-env <name>', 'env var containing pending owner account', 'OWNER_ACCOUNT')
  .action((options: { signerEnv: string }) => {
    const { contract, signer } = requireSignerEnv(options.signerEnv);
    const spec = buildAcceptOwnershipCall();
    execOwnerCommand(contract, signer, ownerCommandFromSpec(spec, 'accept_ownership()'));
  });

program
  .command('request <requestId>')
  .description('Show a request record, separating signing status from unverified off-chain broadcast observations')
  .action(async (requestId: string) => {
    const id = parseProposalId(requestId);
    const api = requireApi();
    const record = await api.getRequest(Number(id));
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
          signing_status: record.status,
          evm_nonce: record.evm_nonce,
          destination: record.destination,
          amount: record.amount,
          max_fee: record.max_fee,
          reserved: record.reserved,
          refunded: record.refunded,
          mpc_deposit_encumbered: record.mpc_deposit_encumbered,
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
  .description('Pay a destination (trusted operator CLI; V2 requires --request-id and --intent-id; optional --grant-file)')
  .requiredOption('--request-id <id>', 'mandatory unique client_request_id ([A-Za-z0-9._:-]{1,128})')
  .requiredOption('--intent-id <id>', 'mandatory trusted business payment-intent ID (e.g. invoice:1042)')
  .option('--grant-file <path>', 'optional structured payment-grant registry JSON (enforces max_fee_wei & parameter binding)')
  .option('--broadcast', 'broadcast the signed Sepolia transaction')
  .action(
    async (
      to: string,
      amountWei: string,
      options: { requestId: string; intentId: string; grantFile?: string; broadcast?: boolean },
    ) => {
      const fckFile = process.env.AGENT_FCK_KEY_FILE;
      if (!fckFile) throw new Error('AGENT_FCK_KEY_FILE is required (path outside the repo)');
      if (!config.contractAccount || !config.agentAccount) {
        throw new Error('CONTRACT_ACCOUNT and AGENT_ACCOUNT env vars are required');
      }
      const grantFile = options.grantFile ?? process.env.INTENT_REGISTRY_FILE;
      const grantRegistry = grantFile ? loadPaymentGrantRegistryFile(grantFile) : undefined;
      const api = new AgentFence({
        network: 'testnet',
        contractAccount: config.contractAccount,
        agentAccount: config.agentAccount,
        agentKeyFile: fckFile,
        evmRpcUrl: config.evmRpcUrl,
        nearRpcUrls: config.nearRpcUrls,
        submissionRpcUrl: process.env.NEAR_SUBMISSION_RPC_URL || undefined,
        intentDbPath: process.env.AGENTFENCE_INTENT_DB || defaultIntentDbPath(),
        ...(grantRegistry ? { grantRegistry, requireGrant: true } : {}),
      });
      try {
        const result = await api.pay({
          to,
          amountWei: BigInt(amountWei),
          clientRequestId: options.requestId,
          intentId: options.intentId,
          broadcast: options.broadcast === true,
        });
        console.log(
          JSON.stringify(
            {
              decision: result.decision,
              intentId: result.intentId,
              clientRequestId: result.clientRequestId,
              nearTxHash: result.nearTxHash,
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
      } finally {
        api.closeIntentStore();
      }
    },
  );

program
  .command('intent-status <intentId>')
  .description('Read local SQLite payment-intent state and immutable attempt history (never mutates active submissions)')
  .action((intentId: string) => {
    const api = requireApi();
    try {
      const store = api.getIntentStore();
      const scopeKey = makeIntentScopeKey('testnet', config.contractAccount, config.agentAccount, intentId);
      const rec = store?.getByScope('testnet', config.contractAccount, config.agentAccount, intentId) ?? null;
      const attempts = rec && store ? store.getAttempts(scopeKey) : [];
      console.log(JSON.stringify({ intent: rec, attempts }, null, 2));
    } finally {
      api.closeIntentStore();
    }
  });

program
  .command('recover-intent <intentId>')
  .description('Explicit operator recovery for one stopped SignedLocal/Submitting intent (keeps locks held; never authorizes resubmit)')
  .requiredOption('--confirm-stopped', 'confirm that the original execution process has completely stopped')
  .action((intentId: string, options: { confirmStopped: boolean }) => {
    const api = requireApi();
    try {
      const store = api.getIntentStore();
      if (!store) throw new Error('intent store is not configured');
      const scopeKey = makeIntentScopeKey('testnet', config.contractAccount, config.agentAccount, intentId);
      const recovered = store.recoverInterruptedSubmission(scopeKey, options.confirmStopped === true);
      console.log(JSON.stringify(recovered, null, 2));
    } finally {
      api.closeIntentStore();
    }
  });

program
  .command('reconcile <intentId>')
  .description('Read-only multi-RPC reconciliation for an unresolved payment intent (never resubmits)')
  .action(async (intentId: string) => {
    const api = requireApi();
    try {
      const result = await api.reconcileIntent(intentId);
      console.log(JSON.stringify(result, null, 2));
    } finally {
      api.closeIntentStore();
    }
  });

await program.parseAsync(process.argv);
