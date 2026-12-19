// agentfence MCP server (standard stdio MCP server).
//
// Authentication/config is env-only; server logs go to stderr (stdout is
// the MCP protocol channel). No key material is ever logged.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { AgentFence, formatBroadcastObservation } from 'agentfence-sdk';

const ALLOW_BROADCAST = process.argv.includes('--allow-broadcast');

const POLICY_NOTE =
  'Policy is enforced on-chain; a Blocked result is final for that request. Do not retry with a different destination to get around a block.';

function log(...args: unknown[]): void {
  console.error(...args);
}

interface Config {
  contractAccount: string;
  agentAccount: string;
  agentKeyFile: string;
  evmRpcUrl?: string;
  nearRpcUrls?: string[];
}

function requireEnvValue(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`missing required env vars: ${name}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const missing = [
    'CONTRACT_ACCOUNT',
    'AGENT_ACCOUNT',
    'AGENT_FCK_KEY_FILE',
  ].filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new Error(`missing required env vars: ${missing.join(', ')}`);
  }
  const contractAccount = requireEnvValue(env, 'CONTRACT_ACCOUNT');
  const agentAccount = requireEnvValue(env, 'AGENT_ACCOUNT');
  const agentKeyFile = requireEnvValue(env, 'AGENT_FCK_KEY_FILE');
  const nearRpcUrls = (env.NEAR_RPC_URLS || env.NEAR_RPC_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    contractAccount,
    agentAccount,
    agentKeyFile,
    evmRpcUrl: env.SEPOLIA_RPC_URL || undefined,
    ...(nearRpcUrls.length ? { nearRpcUrls } : {}),
  };
}

export const MAX_AMOUNT_WEI_EXPONENT = 38; // bigint-safe cap for range checks

export function makeFence(config: Config): AgentFence {
  return new AgentFence({
    network: 'testnet',
    contractAccount: config.contractAccount,
    agentAccount: config.agentAccount,
    agentKeyFile: config.agentKeyFile,
    evmRpcUrl: config.evmRpcUrl,
    ...(config.nearRpcUrls ? { nearRpcUrls: config.nearRpcUrls } : {}),
  });
}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true,
  };
}

const weiString = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, 'amount_wei must be a non-negative integer string');

const clientRequestIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9._:-]{1,128}$/,
    'client_request_id must match ^[A-Za-z0-9._:-]{1,128}$',
  );

export interface McpDeps {
  allowBroadcast: boolean;
  fence: AgentFence;
}

export function registerTools(
  server: McpServer,
  deps: McpDeps,
): void {
  const { fence, allowBroadcast } = deps;

  server.registerTool(
    'pay',
    {
      description:
        `Pay a destination using the agentfence V2 contract (function-call key only). ` +
        `Requires a unique client_request_id preserved across retries of the same logical payment. ` +
        `${POLICY_NOTE} Broadcast is ${allowBroadcast ? 'allowed' : 'NOT allowed'} on this server instance.`,
      inputSchema: z
        .object({
          to: z.string().describe('destination 0x address (no evm: prefix)'),
          amount_wei: weiString.describe('amount in wei as decimal string'),
          client_request_id: clientRequestIdSchema.describe(
            'mandatory unique idempotency key preserved across retries ([A-Za-z0-9._:-]{1,128})',
          ),
          reason: z.string().optional().describe('human-readable reason (not sent on-chain)'),
        })
        .refine(
          (v) => {
            const n = BigInt(v.amount_wei);
            return n <= 10n ** BigInt(MAX_AMOUNT_WEI_EXPONENT);
          },
          { message: `amount_wei exceeds bigint-safe range (max 10^${MAX_AMOUNT_WEI_EXPONENT})` },
        ),
    },
    async ({ to, amount_wei, client_request_id }) => {
      if (!allowBroadcast) {
        log('pay called without --allow-broadcast; broadcasting disabled');
      }
      const result = await fence.pay({
        to,
        amountWei: BigInt(amount_wei),
        clientRequestId: client_request_id,
        broadcast: allowBroadcast,
      });
      return textResult({
        decision: result.decision,
        clientRequestId: result.clientRequestId,
        reason: result.reason,
        payloadHash: result.payloadHash,
        txHash: result.txHash,
        receiptStatus: result.receiptStatus,
        blockNumber: result.blockNumber,
        etherscanUrl: result.etherscanUrl,
      });
    },
  );

  server.registerTool(
    'get_request',
    {
      description:
        `${POLICY_NOTE} Inspect a request record. Any broadcast_status value is an UNVERIFIED off-chain observation (observation_verified is always false), not proven Ethereum settlement.`,
      inputSchema: z.object({ request_id: z.number().int().min(0) }),
    },
    async ({ request_id }) => {
      const record = await fence.getRequest(request_id);
      if (!record) return textResult(null);
      const obs = formatBroadcastObservation(record);
      return textResult({
        ...record,
        observation_verified: false,
        broadcast_label: obs.label,
      });
    },
  );

  server.registerTool(
    'get_policy',
    { description: `${POLICY_NOTE} Returns the agent's policy (limits + paused).` },
    async () => {
      const policy = await fence.getPolicy();
      return textResult(policy);
    },
  );

  server.registerTool(
    'get_spent_today',
    { description: `${POLICY_NOTE} Returns spent today in wei and ETH.` },
    async () => {
      const spent = await fence.getSpentToday();
      const eth = Number(spent) / 1e18;
      return textResult({ spentWei: spent.toString(), spentEth: eth });
    },
  );

  server.registerTool(
    'get_audit_log',
    {
      description: `${POLICY_NOTE} Latest audit entries (limit capped at 50).`,
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    },
    async ({ limit }) => {
      const entries = await fence.getAuditLog({ from: 0, limit: limit ?? 50 });
      return textResult(entries);
    },
  );

  server.registerTool(
    'get_governance_status',
    {
      description:
        `${POLICY_NOTE} Read-only governance status (owner, pending owner, guardian, global pause, agent revocation, pending timelocked proposals). No admin or mutation privileges are exposed to the agent.`,
    },
    async () => {
      const [status, agentRevoked, pendingProposals] = await Promise.all([
        fence.getGovernanceStatus(),
        fence.isAgentRevoked(),
        fence.getPendingProposals({ from: 0, limit: 32 }),
      ]);
      return textResult({
        owner: status.owner,
        pending_owner: status.pending_owner,
        guardian: status.guardian,
        global_paused: status.global_paused,
        timelock_delay_seconds: Math.round(status.timelock_delay_nanos / 1e9),
        ownership_epoch: status.ownership_epoch,
        agent_revoked: agentRevoked,
        pending_proposals: pendingProposals.map((p) => ({
          id: p.id,
          action: p.action,
          execute_after_iso: new Date(p.execute_after / 1e6).toISOString(),
        })),
      });
    },
  );

  server.registerTool(
    'get_address',
    { description: `${POLICY_NOTE} The contract-controlled Sepolia address.` },
    async () => {
      const { address, publicKey } = await fence.deriveAddress();
      return textResult({ address, publicKey });
    },
  );
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const fence = makeFence(config);
  const server = new McpServer({
    name: 'agentfence-mcp',
    version: '0.1.0',
  });
  registerTools(server, { allowBroadcast: ALLOW_BROADCAST, fence });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Only run when executed directly (not when imported by tests).
if (process.argv[1] && import.meta.url.endsWith('/dist/index.js')) {
  main().catch((e) => {
    log('agentfence-mcp failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
