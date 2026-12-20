// Offline unit tests: the SDK is mocked, no network.
import { describe, it, expect, vi } from 'vitest';
import { parsePaymentGrantRegistry } from 'agentfence-sdk';
import { EXPECTED_MCP_TOOLS, loadConfig, registerTools } from '../src/index.js';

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
      agent_id: 'agent.testnet',
      destination: 'evm:0x1111111111111111111111111111111111111111',
      amount: '1000',
      max_fee: '500',
      reserved: '1500',
      evm_nonce: 0,
      status: 'Signed',
      broadcast_status: 'Confirmed',
      observed_tx_hash: '0xabc',
      observed_by: 'agent.testnet',
      observation_verified: false,
      reason: null,
      day_index: 100,
      refunded: false,
      mpc_deposit_encumbered: false,
      audit_id: 0,
      payload_hash: 'deadbeef',
      unsigned_tx: '0x02f800SECRET_RAW_PAYLOAD',
      signature: { s: { scalar: 'SECRET_SCALAR' } },
      created_at: '1000000000',
      updated_at: '2000000000',
    })),
    deriveAddress: vi.fn(async () => ({
      address: '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57',
      publicKey: '04abc',
    })),
  };
}

function fakeServer(): { tools: Map<string, any>; names: string[]; registerTool: any } {
  const tools = new Map<string, any>();
  const names: string[] = [];
  return {
    tools,
    names,
    registerTool: (name: string, def: unknown, handler: unknown) => {
      names.push(name);
      tools.set(name, { ...((def ?? {}) as object), handler });
    },
  };
}

function getPay(server: ReturnType<typeof fakeServer>) {
  return server.tools.get('pay') as any;
}

const GRANT_SCOPE = {
  network: 'testnet' as const,
  contractAccount: 'contract.testnet',
  agentAccount: 'agent.testnet',
};

const GRANT_REGISTRY = parsePaymentGrantRegistry([
  {
    intent_id: 'invoice:0',
    network: 'testnet',
    contract_account: 'contract.testnet',
    agent_account: 'agent.testnet',
    destination: '0x2222222222222222222222222222222222222222',
    amount_wei: '50000000000000000',
    chain_id: 11155111,
    max_fee_wei: '5000000000000000',
  },
  {
    intent_id: 'invoice:1',
    network: 'testnet',
    contract_account: 'contract.testnet',
    agent_account: 'agent.testnet',
    destination: '0x1111111111111111111111111111111111111111',
    amount_wei: '100',
    chain_id: 11155111,
    max_fee_wei: '5000000000000000',
  },
  {
    intent_id: 'invoice:2',
    network: 'testnet',
    contract_account: 'contract.testnet',
    agent_account: 'agent.testnet',
    destination: '0x1111111111111111111111111111111111111111',
    amount_wei: '99999999999999999999999999999999999999999',
    chain_id: 11155111,
    max_fee_wei: '5000000000000000',
  },
  {
    intent_id: 'invoice:3',
    network: 'testnet',
    contract_account: 'contract.testnet',
    agent_account: 'agent.testnet',
    destination: '0x1111111111111111111111111111111111111111',
    amount_wei: '1000000000000000',
    chain_id: 11155111,
    max_fee_wei: '5000000000000000',
  },
]);

describe('agentfence-mcp tools', () => {
  it('registers the exact approved 6-tool set with no duplicates or governance/admin tools', () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });

    // No duplicate registrations
    expect(server.names).toHaveLength(6);
    expect(new Set(server.names).size).toBe(6);

    // Exact set equality
    const actualSorted = [...server.names].sort();
    const expectedSorted = [...EXPECTED_MCP_TOOLS].sort();
    expect(actualSorted).toEqual(expectedSorted);
    expect(expectedSorted).toEqual([
      'get_address',
      'get_audit_log',
      'get_policy',
      'get_request',
      'get_spent_today',
      'pay',
    ]);

    // Explicitly verify governance/admin tools are NOT exposed
    for (const forbidden of [
      'get_governance_status',
      'set_policy',
      'propose_register_agent',
      'propose_add_destination',
      'propose_limit_increase',
      'propose_timelock_delay',
      'execute_proposal',
      'cancel_proposal',
      'prune_invalidated',
      'set_guardian',
      'revoke_agent',
      'propose_owner',
      'accept_ownership',
      'set_global_paused',
      'emergency_pause_global',
    ]) {
      expect(server.tools.has(forbidden)).toBe(false);
    }
  });

  it('Blocked is returned as a normal result (not an MCP error)', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });
    const pay = getPay(server);
    const out = await pay.handler({
      to: '0x2222222222222222222222222222222222222222',
      amount_wei: '50000000000000000',
      client_request_id: 'mcp-req-0',
      intent_id: 'invoice:0',
    });
    expect(out.isError).toBeUndefined();
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.decision).toBe('Blocked');
    expect(parsed.reason).toBe('destination not allowlisted');
    expect(fence.pay).toHaveBeenCalledWith({
      to: '0x2222222222222222222222222222222222222222',
      amountWei: 50000000000000000n,
      clientRequestId: 'mcp-req-0',
      intentId: 'invoice:0',
      broadcast: false,
    });
  });

  it('rejects untrusted intent_id AND hijacked destination/amount against an approved grant', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });
    const pay = getPay(server);

    const untrusted = await pay.handler({
      to: '0x1111111111111111111111111111111111111111',
      amount_wei: '100',
      client_request_id: 'mcp-req-rogue',
      intent_id: 'llm-invented-id',
    });
    expect(untrusted.isError).toBe(true);
    expect(untrusted.content[0].text).toContain('unauthorized_payment_grant');

    // Approved intent_id 'invoice:0', but attacker swapped destination & amount!
    const hijackedDest = await pay.handler({
      to: '0x1111111111111111111111111111111111111111',
      amount_wei: '50000000000000000',
      client_request_id: 'mcp-req-hijack',
      intent_id: 'invoice:0',
    });
    expect(hijackedDest.isError).toBe(true);
    expect(hijackedDest.content[0].text).toContain('destination not authorized');

    const hijackedAmt = await pay.handler({
      to: '0x2222222222222222222222222222222222222222',
      amount_wei: '999999999999999999',
      client_request_id: 'mcp-req-hijack-amt',
      intent_id: 'invoice:0',
    });
    expect(hijackedAmt.isError).toBe(true);
    expect(hijackedAmt.content[0].text).toContain('amount_wei not authorized');
    expect(fence.pay).not.toHaveBeenCalled();
  });

  it('missing or invalid client_request_id is rejected by schema', () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });
    const pay = getPay(server);
    expect(() =>
      pay.inputSchema.parse({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: '100',
        intent_id: 'invoice:0',
      }),
    ).toThrowError();
    expect(() =>
      pay.inputSchema.parse({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: '100',
        client_request_id: 'bad|id',
        intent_id: 'invoice:0',
      }),
    ).toThrowError();
  });

  it('get_request separates signing and broadcast state, labels Confirmed unverified, and redacts raw payloads/signatures', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const getRequest = server.tools.get('get_request') as any;
    const out = await getRequest.handler({ request_id: 0 });
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.signing_status).toBe('Signed');
    expect(parsed.broadcast_status).toBe('Confirmed');
    expect(parsed.observation_verified).toBe(false);
    expect(parsed.broadcast_label).toContain('UNVERIFIED');
    expect(parsed.unsigned_tx).toBeUndefined();
    expect(parsed.signature).toBeUndefined();
    expect(out.content[0].text).not.toContain('SECRET_RAW_PAYLOAD');
    expect(out.content[0].text).not.toContain('SECRET_SCALAR');
  });

  it('get_request handles SigningAmbiguous + NotBroadcast distinctly', async () => {
    const fence = fakeFence({});
    fence.getRequest.mockResolvedValueOnce({
      id: 7,
      client_request_id: 'mcp-ambig-7',
      agent_id: 'agent.testnet',
      destination: 'evm:0x1111111111111111111111111111111111111111',
      amount: '1000',
      max_fee: '500',
      reserved: '1500',
      evm_nonce: 2,
      status: 'SigningAmbiguous',
      broadcast_status: 'NotBroadcast',
      observed_tx_hash: null,
      observed_by: null,
      observation_verified: false,
      reason: 'MPC outcome ambiguous',
      day_index: 100,
      refunded: false,
      mpc_deposit_encumbered: true,
      audit_id: 7,
      payload_hash: 'deadbeef',
      unsigned_tx: null,
      created_at: '1000000000',
      updated_at: '2000000000',
    } as never);
    const server = fakeServer();
    registerTools(server as never, { allowBroadcast: false, fence: fence as never });
    const out = await (server.tools.get('get_request') as any).handler({ request_id: 7 });
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.signing_status).toBe('SigningAmbiguous');
    expect(parsed.broadcast_status).toBe('NotBroadcast');
    expect(parsed.mpc_deposit_encumbered).toBe(true);
    expect(parsed.observation_verified).toBe(false);
  });

  it('non-numeric amount is rejected by schema validation (not the SDK)', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });
    const pay = getPay(server);
    await expect(
      pay.handler({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: 'not-a-number',
        client_request_id: 'mcp-req-1',
        intent_id: 'invoice:1',
      }),
    ).rejects.toThrowError();
  });

  it('bigint-overflow amount is rejected by the refine', async () => {
    const fence = fakeFence({});
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });
    const pay = getPay(server);
    expect(() =>
      pay.inputSchema.parse({
        to: '0x1111111111111111111111111111111111111111',
        amount_wei: '99999999999999999999999999999999999999999', // 10^39
        client_request_id: 'mcp-req-2',
        intent_id: 'invoice:2',
      }),
    ).toThrowError();
    expect(fence.pay).not.toHaveBeenCalled();
  });

  it('broadcast is refused without --allow-broadcast and signedTx is never returned', async () => {
    const fence = fakeFence({
      decision: 'Allowed',
      payloadHash: 'abc',
      signedTx: '0x02SECRET_SIGNED_TX',
    });
    const server = fakeServer();
    registerTools(server as never, {
      allowBroadcast: false,
      fence: fence as never,
      grantRegistry: GRANT_REGISTRY,
      ...GRANT_SCOPE,
    });
    const pay = getPay(server);
    const out = await pay.handler({
      to: '0x1111111111111111111111111111111111111111',
      amount_wei: '1000000000000000',
      client_request_id: 'mcp-req-3',
      intent_id: 'invoice:3',
      broadcast: true, // not a tool field; ignored by the tool
    });
    expect(fence.pay).toHaveBeenCalled();
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.txHash).toBeUndefined();
    expect(parsed.signedTx).toBeUndefined();
    expect(out.content[0].text).not.toContain('SECRET_SIGNED_TX');
  });
});

describe('loadConfig', () => {
  it('requires env keys only and rejects ID-only TRUSTED_INTENT_IDS', () => {
    expect(() =>
      loadConfig({
        CONTRACT_ACCOUNT: 'c',
        AGENT_ACCOUNT: 'a',
        AGENT_FCK_KEY_FILE: 'f',
      }),
    ).not.toThrow();
    expect(() =>
      loadConfig({
        CONTRACT_ACCOUNT: 'c',
        AGENT_ACCOUNT: 'a',
        AGENT_FCK_KEY_FILE: 'f',
        TRUSTED_INTENT_IDS: 'invoice:0',
      }),
    ).toThrowError(/ID-only authorization.*disabled/i);
    expect(() => loadConfig({})).toThrowError(
      expect.objectContaining({ message: expect.stringContaining('CONTRACT_ACCOUNT') }),
    );
  });
});
