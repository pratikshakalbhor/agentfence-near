// Offline unit tests: the SDK is mocked, no network.
import { describe, it, expect, vi } from 'vitest';
import { loadConfig, registerTools } from '../src/index.js';

function fakeFence(result: Record<string, unknown>) {
  return {
    pay: vi.fn(async () => ({
      decision: 'Blocked',
      reason: 'destination not allowlisted',
      ...result,
    })),
    getPolicy: vi.fn(async () => ({
      per_tx_limit: '10000000000000000',
      daily_cap: '50000000000000000',
      paused: false,
    })),
    getSpentToday: vi.fn(async () => 8000000000000100n),
    getAuditLog: vi.fn(async () => []),
    getRequest: vi.fn(async () => ({
      id: 0,
      client_request_id: 'mcp-req-0',
      status: 'Signed',
      broadcast_status: 'Confirmed',
      observation_verified: false,
    })),
    getGovernanceStatus: vi.fn(async () => ({
      owner: 'owner.testnet',
      pending_owner: null,
      guardian: 'guardian.testnet',
      global_paused: false,
      timelock_delay_nanos: 3_600_000_000_000,
      ownership_epoch: 0,
      pending_proposal_count: 1,
      revoked_agents_count: 0,
    })),
    isAgentRevoked: vi.fn(async () => false),
    getPendingProposals: vi.fn(async () => [
      {
        id: 0,
        action: { ReactivateAgent: { agent_id: 'agent.testnet' } },
        execute_after: 3_600_000_000_000,
      },
    ]),
    deriveAddress: vi.fn(async () => ({
      address: '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57',
      publicKey: '04abc',
    })),
  };
}

function fakeServer(): { tools: Map<string, any>; registerTool: any } {
  const tools = new Map<string, any>();
  return {
    tools,
    registerTool: (name: string, def: unknown, handler: unknown) =>
      tools.set(name, { ...((def ?? {}) as object), handler }),
  };
}

function getPay(server: ReturnType<typeof fakeServer>) {
  return server.tools.get('pay') as any;
}

describe('agentfence-mcp tools', () => {
  it('Blocked is returned as a normal result (not an MCP error)', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const pay = getPay(server);
    const out = await pay.handler({
      to: '0x2222222222222222222222222222222222222222',
      amount_wei: '50000000000000000',
      client_request_id: 'mcp-req-0',
    });
    expect(out.isError).toBeUndefined();
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.decision).toBe('Blocked');
    expect(parsed.reason).toBe('destination not allowlisted');
    expect(fence.pay).toHaveBeenCalledWith({
      to: '0x2222222222222222222222222222222222222222',
      amountWei: 50000000000000000n,
      clientRequestId: 'mcp-req-0',
      broadcast: false,
    });
  });

  it('missing or invalid client_request_id is rejected by schema', () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const pay = getPay(server);
    expect(() =>
      pay.inputSchema.parse({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: '100',
      }),
    ).toThrowError();
    expect(() =>
      pay.inputSchema.parse({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: '100',
        client_request_id: 'bad|id',
      }),
    ).toThrowError();
  });

  it('get_request labels Confirmed broadcast observations as unverified', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const getRequest = server.tools.get('get_request') as any;
    const out = await getRequest.handler({ request_id: 0 });
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.observation_verified).toBe(false);
    expect(parsed.broadcast_label).toContain('UNVERIFIED');
  });

  it('exposes read-only governance status without any admin mutation tools', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const govTool = server.tools.get('get_governance_status') as any;
    expect(govTool).toBeDefined();
    const out = await govTool.handler({});
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.owner).toBe('owner.testnet');
    expect(parsed.guardian).toBe('guardian.testnet');
    expect(parsed.agent_revoked).toBe(false);
    expect(parsed.pending_proposals).toHaveLength(1);
    for (const forbidden of [
      'set_policy',
      'propose_add_destination',
      'execute_proposal',
      'set_guardian',
      'revoke_agent',
      'propose_owner',
      'accept_ownership',
      'set_global_paused',
    ]) {
      expect(server.tools.has(forbidden)).toBe(false);
    }
  });

  it('non-numeric amount is rejected by schema validation (not the SDK)', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const pay = getPay(server);
    await expect(
      pay.handler({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: 'not-a-number',
        client_request_id: 'mcp-req-1',
      }),
    ).rejects.toThrowError();
  });

  it('bigint-overflow amount is rejected by the refine', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const pay = getPay(server);
    expect(() =>
      pay.inputSchema.parse({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: '99999999999999999999999999999999999999999', // 10^39
        client_request_id: 'mcp-req-2',
      }),
    ).toThrowError();
    expect(fence.pay).not.toHaveBeenCalled();
  });

  it('broadcast is refused without --allow-broadcast', async () => {
    const fence = fakeFence({
      decision: 'Allowed',
      payloadHash: 'abc',
      signedTx: '0x02',
    });
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const pay = getPay(server);
    const out = await pay.handler({
      to: '0x1111111111111111111111111111111111111111',
      amount_wei: '1000000000000000',
      client_request_id: 'mcp-req-3',
      broadcast: true, // not a tool field; ignored by the tool
    });
    expect(fence.pay).toHaveBeenCalled();
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.txHash).toBeUndefined();
  });
});

describe('loadConfig', () => {
  it('requires env keys only', () => {
    expect(() =>
      loadConfig({
        CONTRACT_ACCOUNT: 'c',
        AGENT_ACCOUNT: 'a',
        AGENT_FCK_KEY_FILE: 'f',
      }),
    ).not.toThrow();
    expect(() => loadConfig({})).toThrowError(
      expect.objectContaining({ message: expect.stringContaining('CONTRACT_ACCOUNT') }),
    );
  });
});
