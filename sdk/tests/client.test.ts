// Offline unit tests: all network seams are replaced with mocks.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Account, KeyPair } from 'near-api-js';
import {
  AgentFence,
  AgentFenceError,
  buildUnsignedEvmTx,
  formatBroadcastObservation,
  normalizeDestination,
  validateClientRequestId,
  feeWithinCap,
  attachSignature,
  GAS_LIMIT,
  MAX_FEE_WEI,
  type SpendContractResult,
} from '../src/index.js';

const TEST_FCK_KEY = KeyPair.fromRandom('ed25519').toString();

afterEach(() => {
  vi.restoreAllMocks();
});

const DERIVED = '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57' as const;
const OTHER = '0x1111111111111111111111111111111111111111' as const;

function makeClient(overrides: Partial<Record<string, unknown>> = {}) {
  const client = new AgentFence({
    network: 'testnet',
    contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
    agentAccount: 'agentfence-agent-9a9635f2.testnet',
    agentKey: 'ed25519:dummy',
  });
  const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
  Object.assign(deps, overrides);
  return { client, deps };
}

const DEFAULT_SPEND_ARGS = {
  destination: `evm:${OTHER}`,
  amount: '50',
  nonce: 0,
  max_fee_per_gas: '1000000000',
  max_priority_fee_per_gas: '100000000',
  gas_limit: 21000,
  client_request_id: 'test-req-0',
};
const LOCAL_TX = buildUnsignedEvmTx(DEFAULT_SPEND_ARGS);

const allowedResult = (overrides: Partial<SpendContractResult> = {}): SpendContractResult => ({
  decision: 'Allowed',
  reason: null,
  signature: {
    big_r: { affine_point: '03d7d9558b3d9f19ffddce530f86754b180bc96517547e126174bb24b94e0bcbb9' },
    s: { scalar: '20bb7e728ea91809eb332daa03750c9f7cc51525bddc43b2019f016904255974' },
    recovery_id: 1,
  },
  payload_hash: LOCAL_TX.payloadHash,
  unsigned_tx: LOCAL_TX.unsignedTx.slice(2),
  ...overrides,
});

const evmDeps: Record<string, unknown> = {
  deriveEvmAddress: async () => ({
    address: DERIVED,
    path: 'evm-sepolia-agentfence-agent-9a9635f2.testnet',
    publicKey: '04abc',
  }),
  getNonceAndFees: async () => ({
    nonce: 0,
    max_fee_per_gas: 1_000_000_000n,
    max_priority_fee_per_gas: 100_000_000n,
  }),
  nearCallView: async (method: string) => {
    if (method === 'preview_payload') return LOCAL_TX.payloadHash;
    return null;
  },
  broadcastSepolia: async () => ({
    hash: '0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash' as `0x${string}`,
    status: 'success',
    blockNumber: 1n,
  }),
};

describe('normalizeDestination', () => {
  it('normalizes 0x to evm:0x', () => {
    expect(normalizeDestination(OTHER)).toBe(`evm:${OTHER}`);
  });
  it('rejects bad input', () => {
    for (const bad of ['garbage', 'evm:0x123', `0x${'z'.repeat(40)}`]) {
      expect(() => normalizeDestination(bad)).toThrowError(
        expect.objectContaining({ code: 'ADDRESS_FORMAT' }),
      );
    }
  });
});

describe('feeWithinCap', () => {
  it('accepts small fees, rejects above cap', () => {
    expect(feeWithinCap(1_000_000_000n)).toBe(true);
    expect(feeWithinCap((MAX_FEE_WEI / GAS_LIMIT) + 1n)).toBe(false);
  });
});

describe('AgentFence.pay', () => {
  it('returns Blocked without throwing', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async (): Promise<SpendContractResult> => ({
        decision: 'Blocked',
        reason: 'destination not allowlisted',
        signature: null,
        payload_hash: null,
        unsigned_tx: null,
      }),
    });
    const result = await client.pay({
      to: OTHER,
      amountWei: 50n,
      clientRequestId: 'test-req-0',
    });
    expect(result).toEqual({
      decision: 'Blocked',
      reason: 'destination not allowlisted',
      clientRequestId: 'test-req-0',
    });
  });

  it('throws SIGNER_MISMATCH when recovered != derived', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async (): Promise<SpendContractResult> => allowedResult(),
      recoverSigner: async () => OTHER,
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0' }),
    ).rejects.toMatchObject({ code: 'SIGNER_MISMATCH' });
  });

  it('refuses fees above the cap locally before any NEAR call', async () => {
    const nearRequest = vi.fn(async () => allowedResult());
    const { client } = makeClient({
      ...evmDeps,
      getNonceAndFees: async () => ({
        nonce: 0,
        max_fee_per_gas: 10_000_000_000_000n,
        max_priority_fee_per_gas: 100_000_000n,
      }),
      nearRequestSpend: nearRequest,
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0' }),
    ).rejects.toMatchObject({ code: 'FEE_CAP' });
    expect(nearRequest).not.toHaveBeenCalled();
  });

  it('broadcasts when asked and returns receipt status and etherscan URL', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async (): Promise<SpendContractResult> => allowedResult(),
      recoverSigner: async () => DERIVED,
    });
    const result = await client.pay({
      to: OTHER,
      amountWei: 50n,
      clientRequestId: 'test-req-0',
      broadcast: true,
    });
    expect(result.decision).toBe('Allowed');
    expect(result.receiptStatus).toBe('success');
    expect(result.blockNumber).toBe('1');
    expect(result.txHash).toBe(
      '0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash',
    );
    expect(result.etherscanUrl).toBe(
      'https://sepolia.etherscan.io/tx/0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash',
    );
  });

  it('surfaces reverted receipt status instead of hiding it', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async (): Promise<SpendContractResult> => allowedResult(),
      recoverSigner: async () => DERIVED,
      broadcastSepolia: async () => ({
        hash: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' as `0x${string}`,
        status: 'reverted',
        blockNumber: 42n,
      }),
    });
    const result = await client.pay({
      to: OTHER,
      amountWei: 50n,
      clientRequestId: 'test-req-0',
      broadcast: true,
    });
    expect(result.receiptStatus).toBe('reverted');
    expect(result.blockNumber).toBe('42');
  });

  it('rejects tampered payload_hash even if preview_payload also returned it', async () => {
    const fakeHash = 'aa'.repeat(32);
    const { client } = makeClient({
      ...evmDeps,
      nearCallView: async () => fakeHash,
      nearRequestSpend: async () => allowedResult({ payload_hash: fakeHash }),
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0' }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
  });

  it('rejects mismatched unsigned_tx bytes', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async () => allowedResult({ unsigned_tx: '02deadbeef' }),
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0' }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
  });

  it('forwards mandatory clientRequestId and rejects invalid IDs', async () => {
    const nearRequestSpend = vi.fn(async () => allowedResult());
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend,
      recoverSigner: async () => DERIVED,
    });
    await client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'inv-1042' });
    expect(nearRequestSpend).toHaveBeenCalledWith(
      expect.objectContaining({ client_request_id: 'inv-1042' }),
    );
    expect(() => validateClientRequestId('bad|id')).toThrowError(
      expect.objectContaining({ code: 'CONFIG' }),
    );
    expect(() => validateClientRequestId('')).toThrowError(
      expect.objectContaining({ code: 'CONFIG' }),
    );
  });

  it('labels broadcast observations as unverified', () => {
    const label = formatBroadcastObservation({
      broadcast_status: 'Confirmed',
      observation_verified: false,
    });
    expect(label.observationVerified).toBe(false);
    expect(label.label).toContain('UNVERIFIED');
  });

  it('reads governance status, revocation status, and pending proposals', async () => {
    const nearCallView = vi.fn(async (method: string) => {
      if (method === 'get_governance_status') {
        return {
          owner: 'owner.testnet',
          pending_owner: 'next-owner.testnet',
          guardian: 'guardian.testnet',
          global_paused: true,
          timelock_delay_nanos: 3_600_000_000_000,
          ownership_epoch: 0,
          pending_proposal_count: 1,
          revoked_agents_count: 0,
        };
      }
      if (method === 'is_agent_revoked') return true;
      if (method === 'get_pending_proposals') {
        return [
          {
            id: 0,
            action: {
              AddDestination: {
                agent_id: 'agentfence-agent-9a9635f2.testnet',
                destination: `evm:${OTHER}`,
              },
            },
            status: 'Pending',
            proposer: 'owner.testnet',
            ownership_epoch: 0,
            agent_policy_version: 0,
            created_at: 1000,
            execute_after: 3_600_000_001_000,
            resolved_at: null,
            resolution_reason: null,
          },
        ];
      }
      return null;
    });
    const { client } = makeClient({ ...evmDeps, nearCallView });
    const status = await client.getGovernanceStatus();
    expect(status.owner).toBe('owner.testnet');
    expect(status.pending_owner).toBe('next-owner.testnet');
    expect(status.guardian).toBe('guardian.testnet');
    expect(status.global_paused).toBe(true);
    expect(await client.isAgentRevoked()).toBe(true);
    const proposals = await client.getPendingProposals();
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.execute_after).toBe(3_600_000_001_000);
  });

  it('genuine block: does not broadcast', async () => {
    const broadcastSepolia = vi.fn(async () => ({
      hash: '0xhash' as const,
      status: 'success',
      blockNumber: 1n,
    }));
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async (): Promise<SpendContractResult> => ({
        decision: 'Blocked',
        reason: 'fee exceeds max_fee_cap',
        signature: null,
        payload_hash: null,
        unsigned_tx: null,
      }),
      broadcastSepolia,
    });
    const result = await client.pay({
      to: OTHER,
      amountWei: 50n,
      clientRequestId: 'test-req-0',
      broadcast: true,
    });
    expect(result.decision).toBe('Blocked');
    expect(broadcastSepolia).not.toHaveBeenCalled();
  });
});

describe('attachSignature', () => {
  it('serializes an EIP-1559 tx without a signature field', () => {
    const attached = attachSignature(allowedResult(), DEFAULT_SPEND_ARGS);
    expect(attached.signedTx).toMatch(/^0x02/);
    expect(attached.lowSApplied).toBe(false);
  });

  it('normalizes high-s signatures and rejects malformed recovery_id', () => {
    const highS = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140';
    const attached = attachSignature(
      allowedResult({
        signature: {
          big_r: { affine_point: '03d7d9558b3d9f19ffddce530f86754b180bc96517547e126174bb24b94e0bcbb9' },
          s: { scalar: highS },
          recovery_id: 0,
        },
      }),
      DEFAULT_SPEND_ARGS,
    );
    expect(attached.lowSApplied).toBe(true);
    expect(attached.s).toBe(1n);
    expect(attached.yParity).toBe(1);
    expect(attached.signedTx).toMatch(/^0x02/);

    expect(() =>
      attachSignature(
        allowedResult({
          signature: {
            big_r: { affine_point: '03d7d9558b3d9f19ffddce530f86754b180bc96517547e126174bb24b94e0bcbb9' },
            s: { scalar: '01' },
            recovery_id: 2,
          },
        }),
        DEFAULT_SPEND_ARGS,
      ),
    ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
  });
});

describe('request_spend failover', () => {
  const spendArgs = {
    destination: `evm:${OTHER}`,
    amount: '50',
    nonce: 0,
    max_fee_per_gas: '1000000000',
    max_priority_fee_per_gas: '100000000',
    gas_limit: 21000,
    client_request_id: 'retry-req-0',
  };

  function makeRpcClient() {
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: TEST_FCK_KEY,
      nearRpcUrls: ['https://rpc1.example', 'https://rpc2.example'],
    });
    return client as unknown as {
      requestSpendRpc: (args: typeof spendArgs) => Promise<SpendContractResult>;
      provider: { connection?: { url?: string } };
    };
  }

  it('retries on HTTP 429 before processing and uses the next endpoint', async () => {
    const client = makeRpcClient();
    const call = vi
      .spyOn(Account.prototype, 'callFunction')
      .mockRejectedValueOnce(new Error('RPC HTTP 429 Too Many Requests'))
      .mockResolvedValueOnce(allowedResult() as never);

    const result = await client.requestSpendRpc(spendArgs);

    expect(result.decision).toBe('Allowed');
    expect(call).toHaveBeenCalledTimes(2);
    expect((client.provider as any).connection?.url).toBe('https://rpc2.example');
  });

  it('does not retry on timeout after sending and surfaces audit guidance', async () => {
    const client = makeRpcClient();
    const call = vi
      .spyOn(Account.prototype, 'callFunction')
      .mockRejectedValueOnce(new Error('request timed out'));

    await expect(client.requestSpendRpc(spendArgs)).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('check `agentfence audit` before trying again'),
    });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
