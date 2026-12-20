// agentfence MCP server (standard stdio MCP server).
//
// Authentication/config is env-only; server logs go to stderr (stdout is
// the MCP protocol channel). No key material, signature scalars, or raw
// signed Ethereum tx payloads are ever returned or logged.
//
// Stage B2 least-privilege surface: EXACTLY 6 tools:
//   pay, get_policy, get_spent_today, get_audit_log, get_address, get_request
// No owner or guardian governance tools are exposed to autonomous agents.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import {
  AgentFence,
  defaultIntentDbPath,
  formatBroadcastObservation,
  loadPaymentGrantRegistryFile,
  resolveAndVerifyGrant,
  type PaymentGrantRegistry,
} from 'agentfence-sdk';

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
  submissionRpcUrl?: string;
  intentDbPath?: string;
  grantRegistryFile?: string;
  grantRegistry: PaymentGrantRegistry;
}

function loadGrantRegistry(env: NodeJS.ProcessEnv): PaymentGrantRegistry {
  // F01: Bare ID-only authorization is explicitly rejected.
  if (env.TRUSTED_INTENT_IDS && !env.INTENT_REGISTRY_FILE) {
    throw new Error(
      'TRUSTED_INTENT_IDS (ID-only authorization) is disabled in Phase 3B.1. ' +
        'Provide INTENT_REGISTRY_FILE containing structured payment grants with mandatory max_fee_wei.',
    );
  }
  if (!env.INTENT_REGISTRY_FILE) {
    return new Map();
  }
  return loadPaymentGrantRegistryFile(env.INTENT_REGISTRY_FILE);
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
    ...(env.NEAR_SUBMISSION_RPC_URL ? { submissionRpcUrl: env.NEAR_SUBMISSION_RPC_URL } : {}),
    intentDbPath: env.AGENTFENCE_INTENT_DB || defaultIntentDbPath(),
    ...(env.INTENT_REGISTRY_FILE ? { grantRegistryFile: env.INTENT_REGISTRY_FILE } : {}),
    grantRegistry: loadGrantRegistry(env),
  };
}

export const MAX_AMOUNT_WEI_EXPONENT = 38; // bigint-safe cap for range checks

export const EXPECTED_MCP_TOOLS = [
  'pay',
  'get_policy',
  'get_spent_today',
  'get_audit_log',
  'get_address',
  'get_request',
] as const;

export function makeFence(config: Config): AgentFence {
  return new AgentFence({
    network: 'testnet',
    contractAccount: config.contractAccount,
    agentAccount: config.agentAccount,
    agentKeyFile: config.agentKeyFile,
    evmRpcUrl: config.evmRpcUrl,
    ...(config.nearRpcUrls ? { nearRpcUrls: config.nearRpcUrls } : {}),
    ...(config.submissionRpcUrl ? { submissionRpcUrl: config.submissionRpcUrl } : {}),
    intentDbPath: config.intentDbPath ?? defaultIntentDbPath(),
    ...(config.grantRegistryFile ? { grantRegistryFile: config.grantRegistryFile } : {}),
    ...(config.grantRegistryFile ? {} : { grantRegistry: config.grantRegistry }),
    requireGrant: true,
  });
}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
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

const intentIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9._:/-]{1,128}$/,
    'intent_id must match ^[A-Za-z0-9._:/-]{1,128}$',
  );

export interface McpDeps {
  allowBroadcast: boolean;
  fence: AgentFence;
  /** Structured host/operator-issued payment grants (F01). LLM cannot create/modify. */
  grantRegistry?: PaymentGrantRegistry;
  /** Optional path to grant registry file reloaded on every `pay` invocation (F01). */
  grantRegistryFile?: string;
  network?: string;
  contractAccount?: string;
  agentAccount?: string;
}

export function registerTools(
  server: McpServer,
  deps: McpDeps,
): void {
  const { fence, allowBroadcast, grantRegistry } = deps;
  const grantScope = {
    network: deps.network ?? 'testnet',
    contractAccount: deps.contractAccount ?? (fence as any)?.opts?.contractAccount ?? '',
    agentAccount: deps.agentAccount ?? (fence as any)?.opts?.agentAccount ?? '',
  };

  server.registerTool(
    'pay',
    {
      description:
        `Pay a destination using the agentfence V2 contract (function-call key only). ` +
        `Requires a unique client_request_id AND a host/operator-issued structured payment grant matching intent_id, destination, amount_wei, chain_id, network, contract, agent, and mandatory max_fee_wei. ` +
        `${POLICY_NOTE} Broadcast is ${allowBroadcast ? 'allowed' : 'NOT allowed'} on this server instance.`,
      inputSchema: z
        .object({
          to: z.string().describe('destination 0x address (no evm: prefix)'),
          amount_wei: weiString.describe('amount in wei as decimal string'),
          client_request_id: clientRequestIdSchema.describe(
            'mandatory unique idempotency key preserved across retries ([A-Za-z0-9._:-]{1,128})',
          ),
          intent_id: intentIdSchema.describe(
            'mandatory trusted business payment-intent ID bound to a structured host payment grant',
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
    async ({ to, amount_wei, client_request_id, intent_id }) => {
      const amountBigInt = BigInt(amount_wei);
      // Fail-closed: reload grant registry file on EVERY `pay` invocation when configured,
      // and verify full structured grant BEFORE calling fence.pay() (SDK also enforces independently).
      try {
        const activeRegistry = deps.grantRegistryFile
          ? loadPaymentGrantRegistryFile(deps.grantRegistryFile)
          : grantRegistry;
        resolveAndVerifyGrant(activeRegistry, {
          intentId: intent_id,
          network: grantScope.network,
          contractAccount: grantScope.contractAccount,
          agentAccount: grantScope.agentAccount,
          destination: to,
          amountWei: amountBigInt,
          chainId: 11155111,
        });
      } catch (e) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                error: 'unauthorized_payment_grant',
                message: e instanceof Error ? e.message : String(e),
              }),
            },
          ],
          isError: true,
        };
      }
      if (!allowBroadcast) {
        log('pay called without --allow-broadcast; broadcasting disabled');
      }
      const result = await fence.pay({
        to,
        amountWei: BigInt(amount_wei),
        clientRequestId: client_request_id,
        intentId: intent_id,
        broadcast: allowBroadcast,
      });
      // Never return signedTx, signature scalars, or private key material.
      return textResult({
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
      });
    },
  );

  server.registerTool(
    'get_request',
    {
      description:
        `${POLICY_NOTE} Inspect a request record. Signing status (Signing, Signed, SigningAmbiguous) is separate from broadcast status (NotBroadcast, BroadcastPending, Confirmed, Unknown). Any broadcast_status is an UNVERIFIED off-chain observation (observation_verified is always false), not proven Ethereum settlement.`,
      inputSchema: z.object({ request_id: z.number().int().min(0) }),
    },
    async ({ request_id }) => {
      const record = await fence.getRequest(request_id);
      if (!record) return textResult(null);
      const obs = formatBroadcastObservation(record);
      // Explicitly omit unsigned_tx and any signature fields from MCP output.
      return textResult({
        id: record.id,
        client_request_id: record.client_request_id,
        agent_id: record.agent_id,
        destination: record.destination,
        amount: record.amount,
        max_fee: record.max_fee,
        reserved: record.reserved,
        evm_nonce: record.evm_nonce,
        signing_status: record.status,
        status: record.status,
        broadcast_status: obs.status,
        observation_verified: false,
        broadcast_label: obs.label,
        observed_tx_hash: record.observed_tx_hash,
        observed_by: record.observed_by,
        reason: record.reason,
        day_index: record.day_index,
        refunded: record.refunded,
        mpc_deposit_encumbered: record.mpc_deposit_encumbered,
        audit_id: record.audit_id,
        payload_hash: record.payload_hash,
        created_at: record.created_at,
        updated_at: record.updated_at,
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
  registerTools(server, {
    allowBroadcast: ALLOW_BROADCAST,
    fence,
    grantRegistry: config.grantRegistry,
    network: 'testnet',
    contractAccount: config.contractAccount,
    agentAccount: config.agentAccount,
  });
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
