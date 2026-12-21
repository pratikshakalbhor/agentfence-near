// Offline unit tests: all network seams are replaced with mocks.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account, KeyPair, baseEncode } from 'near-api-js';
import {
  AgentFence,
  AgentFenceError,
  SqlitePaymentIntentStore,
  buildUnsignedEvmTx,
  assertEvmNonceConsistency,
  formatBroadcastObservation,
  normalizeDestination,
  validateClientRequestId,
  feeWithinCap,
  attachSignature,
  parseLosslessJson,
  toUintBigInt,
  buildInitCall,
  buildProposeRegisterAgentCall,
  buildProposeAddDestinationCall,
  buildProposeLimitIncreaseCall,
  buildProposeReactivateAgentCall,
  buildProposeTimelockDelayCall,
  buildExecuteProposalCall,
  buildCancelProposalCall,
  buildPruneInvalidatedCall,
  buildSetGuardianCall,
  buildEmergencyPauseGlobalCall,
  buildSetGlobalPausedCall,
  buildSetPolicyCall,
  buildRemoveDestinationCall,
  buildSetPausedCall,
  buildRevokeAgentCall,
  buildProposeOwnerCall,
  buildCancelOwnershipTransferCall,
  buildAcceptOwnershipCall,
  isProposalStale,
  evaluateRetrySafety,
  DEFAULT_TIMELOCK_DELAY_NANOS,
  MIN_TIMELOCK_DELAY_NANOS,
  MAX_TIMELOCK_DELAY_NANOS,
  GAS_LIMIT,
  MAX_FEE_WEI,
  type SpendContractResult,
  type GovernanceProposal,
  type GovernanceStatus,
} from '../src/index.js';

const TEST_FCK_KEY = KeyPair.fromRandom('ed25519').toString();

afterEach(() => {
  vi.restoreAllMocks();
});

const DERIVED = '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57' as const;
const OTHER = '0x1111111111111111111111111111111111111111' as const;

function tempIntentDbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'agentfence-client-')), 'intents.sqlite');
}

function makeClient(overrides: Partial<Record<string, unknown>> = {}) {
  const client = new AgentFence({
    network: 'testnet',
    contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
    agentAccount: 'agentfence-agent-9a9635f2.testnet',
    agentKey: 'ed25519:dummy',
    intentStore: new SqlitePaymentIntentStore(tempIntentDbPath()),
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
    if (method === 'get_next_nonce') return 0;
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
      intentId: 'test-intent-0',
    });
    expect(result).toEqual({
      decision: 'Blocked',
      reason: 'destination not allowlisted',
      clientRequestId: 'test-req-0',
      intentId: 'test-intent-0',
    });
  });

  it('throws SIGNER_MISMATCH when recovered != derived', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async (): Promise<SpendContractResult> => allowedResult(),
      recoverSigner: async () => OTHER,
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0', intentId: 'test-intent-0' }),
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
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0', intentId: 'test-intent-0' }),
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
      intentId: 'test-intent-0',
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
      intentId: 'test-intent-0',
      broadcast: true,
    });
    expect(result.receiptStatus).toBe('reverted');
    expect(result.blockNumber).toBe('42');
  });

  it('rejects tampered payload_hash even if preview_payload also returned it', async () => {
    const fakeHash = 'aa'.repeat(32);
    const { client } = makeClient({
      ...evmDeps,
      nearCallView: async (method: string) => (method === 'get_next_nonce' ? 0 : fakeHash),
      nearRequestSpend: async () => allowedResult({ payload_hash: fakeHash }),
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0', intentId: 'test-intent-0' }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
  });

  it('rejects mismatched unsigned_tx bytes', async () => {
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend: async () => allowedResult({ unsigned_tx: '02deadbeef' }),
    });
    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0', intentId: 'test-intent-0' }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
  });

  it('forwards mandatory clientRequestId and rejects invalid IDs', async () => {
    const nearRequestSpend = vi.fn(async () => allowedResult());
    const { client } = makeClient({
      ...evmDeps,
      nearRequestSpend,
      recoverSigner: async () => DERIVED,
    });
    await client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'inv-1042', intentId: 'test-intent-0' });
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
          timelock_delay_nanos: '3600000000000',
          ownership_epoch: 0,
          global_config_version: 1,
          pending_proposal_count: 1,
          retained_proposal_count: 2,
          agent_retained_proposal_count: 2,
          max_retained_proposals: 32,
          max_agent_retained_proposals: 28,
          max_pending_proposals_per_agent: 8,
          revoked_agents_count: 0,
        };
      }
      if (method === 'is_agent_revoked') return true;
      if (method === 'get_agent_policy_version') return 3;
      if (method === 'get_rate_window') {
        return {
          window_index: 100,
          request_count: 2,
          blocked_audit_count: 1,
          day_index: 20807,
          daily_request_count: 5,
        };
      }
      if (method === 'get_request_by_client_id') {
        return {
          id: 0,
          client_request_id: 'inv-1042',
          status: 'Signed',
          broadcast_status: 'NotBroadcast',
          observation_verified: false,
        };
      }
      if (method === 'get_pending_proposals' || method === 'get_proposal') {
        const prop: GovernanceProposal = {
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
          global_config_version: 1,
          created_at: '1797735617314638800',
          execute_after: '1797739217314638800',
        };
        return method === 'get_proposal' ? prop : [prop];
      }
      return null;
    });
    const { client } = makeClient({ ...evmDeps, nearCallView });
    const status = await client.getGovernanceStatus();
    expect(status.owner).toBe('owner.testnet');
    expect(status.pending_owner).toBe('next-owner.testnet');
    expect(status.guardian).toBe('guardian.testnet');
    expect(status.global_paused).toBe(true);
    expect(status.global_config_version).toBe(1);
    expect(status.retained_proposal_count).toBe(2);
    expect(status.max_agent_retained_proposals).toBe(28);
    expect(await client.isAgentRevoked()).toBe(true);
    expect(await client.getAgentPolicyVersion()).toBe(3);
    expect((await client.getRateWindow())?.daily_request_count).toBe(5);
    expect((await client.getRequestByClientId('inv-1042'))?.status).toBe('Signed');
    expect((await client.getProposal(0))?.id).toBe(0);
    const proposals = await client.getPendingProposals();
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.execute_after).toBe('1797739217314638800');
  });

  it('preserves large integer precision in JSON parsing and governance builders', () => {
    const raw =
      '{"created_at":1797735617314638800,"execute_after":1797739217314638819,"timelock_delay_nanos":604800000000000}';
    const parsed = parseLosslessJson<{
      created_at: string;
      execute_after: string;
      timelock_delay_nanos: string;
    }>(raw);
    expect(parsed.created_at).toBe('1797735617314638800');
    expect(parsed.execute_after).toBe('1797739217314638819');
    expect(parsed.timelock_delay_nanos).toBe('604800000000000');
    expect(toUintBigInt('340282366920938463463374607431768211455', 'amount')).toBe(
      340282366920938463463374607431768211455n,
    );
    expect(() => toUintBigInt(Number.MAX_SAFE_INTEGER + 1, 'unsafe')).toThrowError(
      AgentFenceError,
    );

    const initDefault = buildInitCall({
      owner: 'owner.testnet',
      mpcAccount: 'v1.signer-prod.testnet',
    });
    expect(initDefault.argsJson).toBe(
      `{"owner":"owner.testnet","mpc_account":"v1.signer-prod.testnet","initial_delay_nanos":${DEFAULT_TIMELOCK_DELAY_NANOS}}`,
    );
    expect(
      buildInitCall({
        owner: 'owner.testnet',
        mpcAccount: 'v1.signer-prod.testnet',
        initialDelayNanos: MIN_TIMELOCK_DELAY_NANOS,
      }).argsJson,
    ).toContain('"initial_delay_nanos":600000000000');
    expect(() =>
      buildInitCall({
        owner: 'owner.testnet',
        mpcAccount: 'v1.signer-prod.testnet',
        initialDelayNanos: MIN_TIMELOCK_DELAY_NANOS - 1n,
      }),
    ).toThrowError(AgentFenceError);
    expect(() =>
      buildInitCall({
        owner: 'owner.testnet',
        mpcAccount: 'v1.signer-prod.testnet',
        initialDelayNanos: MAX_TIMELOCK_DELAY_NANOS + 1n,
      }),
    ).toThrowError(AgentFenceError);

    expect(
      buildProposeRegisterAgentCall({
        agentId: 'agent.testnet',
        perTxLimitWei: '10000000000000000',
        dailyCapWei: '50000000000000000',
      }).method,
    ).toBe('propose_register_agent');
    expect(
      buildProposeAddDestinationCall({ agentId: 'agent.testnet', destination: OTHER }).argsJson,
    ).toContain(`evm:${OTHER.toLowerCase()}`);
    expect(
      buildProposeLimitIncreaseCall({
        agentId: 'agent.testnet',
        perTxLimitWei: 20n,
        dailyCapWei: 100n,
      }).method,
    ).toBe('propose_limit_increase');
    expect(buildProposeReactivateAgentCall('agent.testnet').method).toBe(
      'propose_reactivate_agent',
    );
    expect(buildProposeTimelockDelayCall(600_000_000_000n).argsJson).toBe(
      '{"delay_nanos":600000000000}',
    );
    expect(buildExecuteProposalCall(7).argsJson).toBe('{"proposal_id":7}');
    expect(buildCancelProposalCall(7).method).toBe('cancel_proposal');
    expect(buildPruneInvalidatedCall(16).argsJson).toBe('{"limit":16}');
    expect(buildSetGuardianCall('guard.testnet').method).toBe('set_guardian');
    expect(buildSetGuardianCall(null).argsJson).toBe('{"guardian":null}');
    expect(buildEmergencyPauseGlobalCall().method).toBe('emergency_pause_global');
    expect(buildSetGlobalPausedCall(false).argsJson).toBe('{"paused":false}');
    expect(
      buildSetPolicyCall({ agentId: 'agent.testnet', perTxLimitWei: 5n, dailyCapWei: 10n }).method,
    ).toBe('set_policy');
    expect(
      buildRemoveDestinationCall({ agentId: 'agent.testnet', destination: OTHER }).method,
    ).toBe('remove_destination');
    expect(buildSetPausedCall('agent.testnet', true).argsJson).toContain('"paused":true');
    expect(buildRevokeAgentCall('agent.testnet').method).toBe('revoke_agent');
    expect(buildProposeOwnerCall('new-owner.testnet').method).toBe('propose_owner');
    expect(buildCancelOwnershipTransferCall().method).toBe('cancel_ownership_transfer');
    expect(buildAcceptOwnershipCall().method).toBe('accept_ownership');
  });

  it('detects stale proposals across epoch, global config version, and agent policy version', () => {
    const baseProp: GovernanceProposal = {
      id: 1,
      action: { AddDestination: { agent_id: 'agent.testnet', destination: `evm:${OTHER}` } },
      status: 'Pending',
      proposer: 'owner.testnet',
      ownership_epoch: 0,
      agent_policy_version: 2,
      global_config_version: 1,
      created_at: '100',
      execute_after: '200',
    };
    const baseStatus: Pick<GovernanceStatus, 'ownership_epoch' | 'global_config_version'> = {
      ownership_epoch: 0,
      global_config_version: 1,
    };
    expect(isProposalStale(baseProp, baseStatus, 2)).toBeNull();
    expect(isProposalStale(baseProp, { ...baseStatus, ownership_epoch: 1 }, 2)).toBe(
      'ownership_epoch_changed',
    );
    expect(isProposalStale(baseProp, { ...baseStatus, global_config_version: 2 }, 2)).toBe(
      'global_config_version_changed',
    );
    expect(isProposalStale(baseProp, baseStatus, 3)).toBe('agent_policy_version_changed');
  });

  it('enforces ambiguous retry safety policy with stable clientRequestId', () => {
    expect(
      evaluateRetrySafety({
        clientRequestId: 'inv-1',
        originalTxFinality: 'succeeded',
        conflictingTxPending: false,
        requestRecord: { status: 'Signed', client_request_id: 'inv-1' },
      }),
    ).toMatchObject({ action: 'use_existing', allowManualRetry: false });

    expect(
      evaluateRetrySafety({
        clientRequestId: 'inv-1',
        originalTxFinality: 'pending',
        conflictingTxPending: false,
        requestRecord: { status: 'Signing', client_request_id: 'inv-1' },
      }),
    ).toMatchObject({ action: 'stop_in_flight', allowManualRetry: false });

    expect(
      evaluateRetrySafety({
        clientRequestId: 'inv-1',
        originalTxFinality: 'unknown',
        conflictingTxPending: false,
        requestRecord: { status: 'SigningAmbiguous', client_request_id: 'inv-1' },
      }),
    ).toMatchObject({ action: 'stop_ambiguous', allowManualRetry: false });

    // Missing record alone does NOT establish failure!
    expect(
      evaluateRetrySafety({
        clientRequestId: 'inv-1',
        originalTxFinality: 'unknown',
        conflictingTxPending: false,
        requestRecord: null,
      }),
    ).toMatchObject({ action: 'stop_unknown', allowManualRetry: false });

    // Conflicting tx pending blocks manual retry.
    expect(
      evaluateRetrySafety({
        clientRequestId: 'inv-1',
        originalTxFinality: 'failed',
        conflictingTxPending: true,
        requestRecord: null,
      }),
    ).toMatchObject({ action: 'stop_in_flight', allowManualRetry: false });

    // Only confirmed failed + no conflict + no record allows explicit manual retry with same ID.
    expect(
      evaluateRetrySafety({
        clientRequestId: 'inv-1',
        originalTxFinality: 'failed',
        conflictingTxPending: false,
        requestRecord: null,
      }),
    ).toMatchObject({
      action: 'allow_manual_retry_same_id',
      allowManualRetry: true,
      clientRequestId: 'inv-1',
    });
  });

  it('pay() enforces evaluateRetrySafety pre-flight for Signing, SigningAmbiguous, and Signed records', async () => {
    for (const [status, expectedAction] of [
      ['Signing', 'stop_in_flight'],
      ['SigningAmbiguous', 'stop_ambiguous'],
      ['Signed', 'use_existing'],
    ] as const) {
      const nearRequestSpend = vi.fn(async () => allowedResult());
      const { client } = makeClient({
        ...evmDeps,
        nearCallView: async (method: string) => {
          if (method === 'preview_payload') return LOCAL_TX.payloadHash;
          if (method === 'get_request_by_client_id') {
            return {
              id: 3,
              client_request_id: 'test-req-0',
              status,
            };
          }
          if (method === 'get_next_nonce') return 0;
          return null;
        },
        nearRequestSpend,
      });

      await expect(
        client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0', intentId: 'test-intent-0' }),
      ).rejects.toMatchObject({
        code: 'NETWORK',
        message: expect.stringContaining(`retry_safety=${expectedAction}`),
      });
      expect(nearRequestSpend).not.toHaveBeenCalled();
    }
  });

  it('pay() queries get_request_by_client_id after an ambiguous timeout error without retrying or replacing clientRequestId', async () => {
    let lookupCalls = 0;
    const seenIds: string[] = [];
    const nearRequestSpend = vi.fn(async () => {
      throw new AgentFenceError('NETWORK', 'request_spend failed (ETIMEDOUT)');
    });
    const { client } = makeClient({
      ...evmDeps,
      nearCallView: async (method: string, args: Record<string, unknown>) => {
        if (method === 'preview_payload') return LOCAL_TX.payloadHash;
        if (method === 'get_request_by_client_id') {
          lookupCalls += 1;
          seenIds.push(String(args.client_request_id));
          // First call (pre-flight): null. Second call (post-timeout): SigningAmbiguous.
          return lookupCalls === 1
            ? null
            : { id: 9, client_request_id: 'stable-id-99', status: 'SigningAmbiguous' };
        }
        if (method === 'get_next_nonce') return 0;
        return null;
      },
      nearRequestSpend,
    });

    await expect(
      client.pay({ to: OTHER, amountWei: 50n, clientRequestId: 'stable-id-99', intentId: 'stable-intent-99' }),
    ).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('retry_safety=stop_ambiguous'),
    });
    expect(nearRequestSpend).toHaveBeenCalledTimes(1);
    expect(seenIds).toEqual(['stable-id-99', 'stable-id-99']);
  });

  it('unresolved intent cannot be retried in the same DB, including after reopen', async () => {
    const capturedArgs: Array<Record<string, unknown>> = [];
    const nearRequestSpend = vi
      .fn()
      .mockRejectedValueOnce(new AgentFenceError('NETWORK', 'confirmed failed'))
      .mockResolvedValueOnce(allowedResult());
    const retryDeps = {
      ...evmDeps,
      recoverSigner: async () => DERIVED,
      nearCallView: async (method: string) => {
        if (method === 'preview_payload') return LOCAL_TX.payloadHash;
        if (method === 'get_next_nonce') return 0;
        return null; // No request record created
      },
      nearRequestSpend: async (args: Record<string, unknown>) => {
        capturedArgs.push({ ...args });
        return nearRequestSpend();
      },
    };
    const dbPath = tempIntentDbPath();
    const makeRestartClient = () => {
      const client = new AgentFence({
        network: 'testnet',
        contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
        agentAccount: 'agentfence-agent-9a9635f2.testnet',
        agentKey: 'ed25519:dummy',
        intentStore: new SqlitePaymentIntentStore(dbPath),
      });
      Object.assign(
        (client as unknown as { deps: Record<string, unknown> }).deps,
        retryDeps,
      );
      return client;
    };
    const client = makeRestartClient();

    // First attempt fails ambiguously -> stop_unknown (no auto-retry)
    await expect(
      client.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'manual-retry-1',
        intentId: 'manual-retry-intent',
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('retry_safety=stop_unknown'),
    });
    expect(capturedArgs).toHaveLength(1);

    // Same DB: the unresolved intent/lock blocks any retry signing/submission.
    await expect(
      client.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'manual-retry-1',
        intentId: 'manual-retry-intent',
      }),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(capturedArgs).toHaveLength(1);

    // Restart/reopen of the SAME file-backed DB must not bypass the block.
    client.closeIntentStore();
    const restarted = makeRestartClient();
    await expect(
      restarted.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'manual-retry-1',
        intentId: 'manual-retry-intent',
      }),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(capturedArgs).toHaveLength(1);
    restarted.closeIntentStore();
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
      intentId: 'test-intent-0',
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

describe('request_spend single-attempt conservative submission', () => {
  const spendArgs = {
    destination: `evm:${OTHER}`,
    amount: '50',
    nonce: 0,
    max_fee_per_gas: '1000000000',
    max_priority_fee_per_gas: '100000000',
    gas_limit: 21000,
    client_request_id: 'retry-req-0',
  };
  const fakeBlockHash = baseEncode(new Uint8Array(32).fill(9));

  function makeRpcClient(submissionFetch: typeof fetch) {
    const readFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.method === 'block') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: '1', result: { header: { hash: fakeBlockHash } } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: '1', result: { nonce: 1 } }),
        { status: 200 },
      );
    };
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: TEST_FCK_KEY,
      nearRpcUrls: ['https://rpc1.example', 'https://rpc2.example'],
      submissionRpcUrl: 'https://submit.example',
      readFetch,
      submissionFetch,
    });
    return client as unknown as {
      requestSpendRpc: (args: typeof spendArgs) => Promise<SpendContractResult>;
      getSubmissionRetryConfig: () => { url: string; retries: number };
    };
  }

  it('does NOT retry on HTTP 429 during submission (Phase 3B conservative rule)', async () => {
    const submissionFetch = vi.fn(async () => new Response('Too Many Requests', { status: 429 }));
    const client = makeRpcClient(submissionFetch as unknown as typeof fetch);

    expect(client.getSubmissionRetryConfig().retries).toBe(0);
    await expect(client.requestSpendRpc(spendArgs)).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('check `agentfence audit` before trying again'),
    });
    expect(submissionFetch).toHaveBeenCalledTimes(1);
    expect(Account.prototype.callFunction).toBeDefined();
  });

  it('does not retry on timeout after sending and surfaces audit guidance', async () => {
    const submissionFetch = vi.fn(async () => {
      throw new Error('request timed out');
    });
    const client = makeRpcClient(submissionFetch as unknown as typeof fetch);

    await expect(client.requestSpendRpc(spendArgs)).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('check `agentfence audit` before trying again'),
    });
    expect(submissionFetch).toHaveBeenCalledTimes(1);
  });
});

describe('SDK defensive signature verification (Phase 3D.2-A)', () => {
  const SECP256K1N =
    BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

  const validSig = {
    big_r: {
      affine_point: '03d7d9558b3d9f19ffddce530f86754b180bc96517547e126174bb24b94e0bcbb9',
    },
    s: { scalar: '20bb7e728ea91809eb332daa03750c9f7cc51525bddc43b2019f016904255974' },
    recovery_id: 1,
  };

  function sig(overrides: Record<string, unknown> = {}) {
    return { ...validSig, ...overrides };
  }

  describe('attachSignature format and scalar boundary validation', () => {
    it('serializes a valid EIP-1559 tx without an embedded signature field', () => {
      const attached = attachSignature(
        allowedResult({ signature: sig() }),
        DEFAULT_SPEND_ARGS,
      );
      expect(attached.signedTx).toMatch(/^0x02/);
      expect(attached.lowSApplied).toBe(false);
    });

    it('throws SIGNATURE_MISSING when signature is null', () => {
      expect(() =>
        attachSignature(allowedResult({ signature: null }), DEFAULT_SPEND_ARGS),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING when big_r.affine_point is missing', () => {
      expect(() =>
        attachSignature(
          allowedResult({ signature: sig({ big_r: undefined }) }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING for big_r with wrong curve-point prefix', () => {
      expect(() =>
        attachSignature(
          allowedResult({
            signature: sig({ big_r: { affine_point: '04deadbeef'.repeat(8) } }),
          }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING for big_r with invalid hex characters', () => {
      expect(() =>
        attachSignature(
          allowedResult({
            signature: sig({ big_r: { affine_point: '03' + 'z'.repeat(64) } }),
          }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING for big_r with wrong length', () => {
      expect(() =>
        attachSignature(
          allowedResult({
            signature: sig({ big_r: { affine_point: '03' + 'a'.repeat(63) } }),
          }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING when s.scalar is missing', () => {
      expect(() =>
        attachSignature(
          allowedResult({ signature: sig({ s: undefined }) }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING for s.scalar with invalid hex characters', () => {
      expect(() =>
        attachSignature(
          allowedResult({ signature: sig({ s: { scalar: 'zz' } }) }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING for s.scalar longer than 64 hex chars', () => {
      expect(() =>
        attachSignature(
          allowedResult({ signature: sig({ s: { scalar: 'a'.repeat(65) } }) }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING for recovery_id other than 0 or 1', () => {
      expect(() =>
        attachSignature(
          allowedResult({ signature: sig({ recovery_id: 2 }) }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING when r is zero', () => {
      expect(() =>
        attachSignature(
          allowedResult({
            signature: sig({ big_r: { affine_point: '02' + '0'.repeat(64) } }),
          }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING when r is at or above the curve order n', () => {
      expect(() =>
        attachSignature(
          allowedResult({
            signature: sig({
              big_r: { affine_point: '03' + SECP256K1N.toString(16) },
            }),
          }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING when s is zero', () => {
      expect(() =>
        attachSignature(
          allowedResult({ signature: sig({ s: { scalar: '0' } }) }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('throws SIGNATURE_MISSING when s is at or above the curve order n', () => {
      expect(() =>
        attachSignature(
          allowedResult({
            signature: sig({ s: { scalar: SECP256K1N.toString(16) } }),
          }),
          DEFAULT_SPEND_ARGS,
        ),
      ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
    });

    it('keeps s unchanged when s is below n/2 (no low-s normalization)', () => {
      const attached = attachSignature(
        allowedResult({ signature: sig({ s: { scalar: '1' } }) }),
        DEFAULT_SPEND_ARGS,
      );
      expect(attached.lowSApplied).toBe(false);
      expect(attached.s).toBe(1n);
    });

    it('applies low-s normalization and flips yParity when s is above n/2', () => {
      const attached = attachSignature(
        allowedResult({
          signature: sig({ s: { scalar: (SECP256K1N - 1n).toString(16) } }),
        }),
        DEFAULT_SPEND_ARGS,
      );
      expect(attached.lowSApplied).toBe(true);
      expect(attached.s).toBe(1n);
      expect(attached.yParity).toBe(0);
    });

    it('accepts recovery_id 0 and produces a valid signedTx prefix', () => {
      const attached = attachSignature(
        allowedResult({ signature: sig({ recovery_id: 0 }) }),
        DEFAULT_SPEND_ARGS,
      );
      expect(attached.signedTx).toMatch(/^0x02/);
      expect(attached.yParity).toBe(0);
    });
  });

  describe('pay gates broadcast eligibility on tx binding and signature', () => {
    function makeBroadcastClient(nearRequestSpend: () => Promise<SpendContractResult>) {
      const broadcastSepolia = vi.fn(async () => ({
        hash: '0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash' as `0x${string}`,
        status: 'success',
        blockNumber: 1n,
      }));
      const { client } = makeClient({
        ...evmDeps,
        nearRequestSpend,
        recoverSigner: async () => DERIVED,
        broadcastSepolia,
      });
      return { client, broadcastSepolia };
    }

    it('rejects Allowed result missing signature before broadcast (SIGNATURE_MISSING)', async () => {
      const { client, broadcastSepolia } = makeBroadcastClient(() =>
        Promise.resolve(allowedResult({ signature: null })),
      );
      await expect(
        client.pay({
          to: OTHER,
          amountWei: 50n,
          clientRequestId: 'def-missing-sig',
          intentId: 'defense-intent',
          broadcast: true,
        }),
      ).rejects.toMatchObject({ code: 'SIGNATURE_MISSING' });
      expect(broadcastSepolia).not.toHaveBeenCalled();
    });

    it('rejects Allowed result missing unsigned_tx before broadcast (PAYLOAD_MISMATCH)', async () => {
      const { client, broadcastSepolia } = makeBroadcastClient(() =>
        Promise.resolve(allowedResult({ unsigned_tx: null })),
      );
      await expect(
        client.pay({
          to: OTHER,
          amountWei: 50n,
          clientRequestId: 'def-missing-unsigned-tx',
          intentId: 'defense-intent',
          broadcast: true,
        }),
      ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
      expect(broadcastSepolia).not.toHaveBeenCalled();
    });

    it('rejects Allowed result missing payload_hash before broadcast (PAYLOAD_MISMATCH)', async () => {
      const { client, broadcastSepolia } = makeBroadcastClient(() =>
        Promise.resolve(allowedResult({ payload_hash: null })),
      );
      await expect(
        client.pay({
          to: OTHER,
          amountWei: 50n,
          clientRequestId: 'def-missing-payload-hash',
          intentId: 'defense-intent',
          broadcast: true,
        }),
      ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
      expect(broadcastSepolia).not.toHaveBeenCalled();
    });

    it('rejects tampered unsigned_tx bytes before broadcast (PAYLOAD_MISMATCH)', async () => {
      const { client, broadcastSepolia } = makeBroadcastClient(() =>
        Promise.resolve(allowedResult({ unsigned_tx: '02deadbeef' })),
      );
      await expect(
        client.pay({
          to: OTHER,
          amountWei: 50n,
          clientRequestId: 'def-tampered-unsigned-tx',
          intentId: 'defense-intent',
          broadcast: true,
        }),
      ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
      expect(broadcastSepolia).not.toHaveBeenCalled();
    });

    it('rejects tampered payload_hash before broadcast (PAYLOAD_MISMATCH)', async () => {
      const fakeHash = 'aa'.repeat(32);
      const broadcastSepolia = vi.fn(async () => ({
        hash: '0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash' as `0x${string}`,
        status: 'success',
        blockNumber: 1n,
      }));
      const { client } = makeClient({
        ...evmDeps,
        nearCallView: async (method: string) => (method === 'get_next_nonce' ? 0 : fakeHash),
        nearRequestSpend: async () => allowedResult({ payload_hash: fakeHash }),
        recoverSigner: async () => DERIVED,
        broadcastSepolia,
      });
      await expect(
        client.pay({
          to: OTHER,
          amountWei: 50n,
          clientRequestId: 'def-tampered-payload-hash',
          intentId: 'defense-intent',
          broadcast: true,
        }),
      ).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
      expect(broadcastSepolia).not.toHaveBeenCalled();
    });

    it('rejects signer mismatch before broadcast (SIGNER_MISMATCH)', async () => {
      const { client } = makeBroadcastClient(() =>
        Promise.resolve(allowedResult()),
      );
      // Override recoverSigner to return a different address.
      const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
      deps.recoverSigner = async () => OTHER;
      await expect(
        client.pay({
          to: OTHER,
          amountWei: 50n,
          clientRequestId: 'def-signer-mismatch',
          intentId: 'defense-intent',
          broadcast: true,
        }),
      ).rejects.toMatchObject({ code: 'SIGNER_MISMATCH' });
    });

    it('allows broadcast only when signature, tx binding, payload hash and signer all pass', async () => {
      const broadcastSepolia = vi.fn(async () => ({
        hash: '0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash' as `0x${string}`,
        status: 'success',
        blockNumber: 1n,
      }));
      const { client } = makeClient({
        ...evmDeps,
        nearRequestSpend: async () => allowedResult(),
        recoverSigner: async () => DERIVED,
        broadcastSepolia,
      });
      const result = await client.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'def-fully-valid',
        intentId: 'defense-intent',
        broadcast: true,
      });
      expect(result.decision).toBe('Allowed');
      expect(result.signedTx).toBeDefined();
      expect(broadcastSepolia).toHaveBeenCalledTimes(1);
      expect(result.txHash).toBeDefined();
    });
  });
});

describe('D3.3 EVM nonce consistency', () => {
  function nonceClient(opts: {
    contractNonce: unknown;
    ethNonce: number;
    previewHash?: string;
    spendImpl?: () => Promise<SpendContractResult>;
    contractNonceThrows?: boolean;
    ethNonceThrows?: boolean;
  }) {
    const nearRequestSpend = vi.fn(async () => allowedResult());
    const { client } = makeClient({
      ...evmDeps,
      getNonceAndFees: async () => {
        if (opts.ethNonceThrows) throw new Error('eth pending nonce RPC down');
        return {
          nonce: opts.ethNonce,
          max_fee_per_gas: 1_000_000_000n,
          max_priority_fee_per_gas: 100_000_000n,
        };
      },
      nearCallView: async (method: string) => {
        if (method === 'preview_payload') return opts.previewHash ?? LOCAL_TX.payloadHash;
        if (method === 'get_next_nonce') {
          if (opts.contractNonceThrows) throw new Error('contract nonce RPC down');
          return opts.contractNonce;
        }
        return null;
      },
      nearRequestSpend: opts.spendImpl ?? nearRequestSpend,
      recoverSigner: async () => DERIVED,
    });
    return { client, nearRequestSpend };
  }

  const payArgs = { to: OTHER, amountWei: 50n, clientRequestId: 'test-req-0', intentId: 'test-intent-0' };

  it('matching contract and Ethereum nonce permits normal execution', async () => {
    const { client, nearRequestSpend } = nonceClient({ contractNonce: 0, ethNonce: 0 });
    const result = await client.pay(payArgs);
    expect(result.decision).toBe('Allowed');
    expect(nearRequestSpend).toHaveBeenCalledTimes(1);
  });

  it('rejects Ethereum pending nonce behind contract nonce with zero signing/submission and safe lock release', async () => {
    const { client, nearRequestSpend } = nonceClient({ contractNonce: 1, ethNonce: 0 });
    await expect(client.pay(payArgs)).rejects.toMatchObject({
      code: 'NONCE_MISMATCH',
      message: expect.stringContaining('behind contract expected nonce'),
    });
    expect(nearRequestSpend).not.toHaveBeenCalled();
    const store = client.getIntentStore() as SqlitePaymentIntentStore;
    const rec = store.getByScope('testnet', 'agentfence-contract-evm-0b497ae1.testnet', 'agentfence-agent-9a9635f2.testnet', 'test-intent-0')!;
    expect(rec.state).toBe('Prepared');
    expect(rec.ownerToken).toBeNull();
    expect(store.getExecutionLocks(rec.scopeKey)).toHaveLength(0);
    expect(store.getAttempts(rec.scopeKey)).toHaveLength(0);
  });

  it('rejects Ethereum pending nonce ahead of contract nonce with zero signing/submission', async () => {
    const previewHash = buildUnsignedEvmTx({ ...DEFAULT_SPEND_ARGS, nonce: 1 }).payloadHash;
    const { client, nearRequestSpend } = nonceClient({
      contractNonce: 0,
      ethNonce: 1,
      previewHash,
    });
    await expect(client.pay(payArgs)).rejects.toMatchObject({
      code: 'NONCE_MISMATCH',
      message: expect.stringContaining('ahead of contract expected nonce'),
    });
    expect(nearRequestSpend).not.toHaveBeenCalled();
  });

  it.each([null, 'abc', -1, 1.5, 2 ** 53, '18446744073709551616'])(
    'rejects malformed contract nonce observation %s',
    async (bad) => {
      const { client, nearRequestSpend } = nonceClient({ contractNonce: bad, ethNonce: 0 });
      await expect(client.pay(payArgs)).rejects.toMatchObject({ code: 'NONCE_MISMATCH' });
      expect(nearRequestSpend).not.toHaveBeenCalled();
    },
  );

  it.each([-1, 1.5])('rejects malformed Ethereum nonce observation %s', async (bad) => {
    const { client, nearRequestSpend } = nonceClient({ contractNonce: 0, ethNonce: bad as never });
    await expect(client.pay(payArgs)).rejects.toMatchObject({ code: 'NONCE_MISMATCH' });
    expect(nearRequestSpend).not.toHaveBeenCalled();
  });

  it('lossless integer handling: exact u64 boundary passes, unsafe/malformed rejected', () => {
    expect(assertEvmNonceConsistency('18446744073709551615', '18446744073709551615')).toBe(
      18446744073709551615n,
    );
    expect(assertEvmNonceConsistency(9007199254740991, 9007199254740991n)).toBe(9007199254740991n);
    expect(assertEvmNonceConsistency('9007199254740993', '9007199254740993')).toBe(9007199254740993n);
    expect(() => assertEvmNonceConsistency(9007199254740993, 0)).toThrow(
      expect.objectContaining({ code: 'NONCE_MISMATCH' }),
    );
    expect(() => assertEvmNonceConsistency('18446744073709551616', 0)).toThrow(/out of u64 range/);
    expect(() => assertEvmNonceConsistency(0, 'x')).toThrow(/malformed Ethereum pending/);
    expect(() => assertEvmNonceConsistency(undefined, 0)).toThrow(/malformed contract expected/);
  });

  it('previously signed-but-not-broadcast intent remains protected (no new signing/submission)', async () => {
    const { client, nearRequestSpend } = nonceClient({ contractNonce: 0, ethNonce: 0 });
    const store = client.getIntentStore() as SqlitePaymentIntentStore;
    const created = store.createOrLoadPrepared({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      intentId: 'test-intent-0',
      clientRequestId: 'test-req-0',
      destination: `evm:${OTHER}`,
      amountWei: '50',
      chainId: 11155111,
    }).record;
    const evmScope = `evm_sender:11155111|${DERIVED.toLowerCase()}`;
    const acq = store.acquireExecutionLock({
      scopeKey: created.scopeKey,
      expectedVersion: created.version,
      lockScopes: [evmScope],
      evmSenderScope: evmScope,
    });
    store.markSignedLocal({
      scopeKey: created.scopeKey,
      expectedVersion: acq.record.version,
      ownerToken: acq.ownerToken,
      evmNonce: 0,
      maxFeePerGas: '1000000000',
      maxPriorityFeePerGas: '100000000',
      gasLimit: 21000,
      paramsHash: created.intentParamsHash,
      nearPublicKey: 'pk',
      nearAccessKeyNonce: '1',
      nearTxHash: 'tx-signed-not-broadcast',
      nearKeyScope: 'nk',
    });
    await expect(client.pay(payArgs)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(nearRequestSpend).not.toHaveBeenCalled();
    expect(store.getExecutionLocks(created.scopeKey)).toHaveLength(1);
  });

  it('nonce mismatch leaves unrelated intent locks unaffected', async () => {
    const { client } = nonceClient({ contractNonce: 3, ethNonce: 0 });
    const store = client.getIntentStore() as SqlitePaymentIntentStore;
    const other = store.createOrLoadPrepared({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      intentId: 'other-intent',
      clientRequestId: 'other-req',
      destination: `evm:${OTHER}`,
      amountWei: '50',
      chainId: 11155111,
    }).record;
    store.acquireExecutionLock({
      scopeKey: other.scopeKey,
      expectedVersion: other.version,
      lockScopes: ['evm_sender:11155111|0x9999999999999999999999999999999999999999'],
    });
    await expect(client.pay(payArgs)).rejects.toMatchObject({ code: 'NONCE_MISMATCH' });
    expect(store.getExecutionLocks(other.scopeKey)).toHaveLength(1);
  });

  it('contract-side rejection after matching observations is handled once, without retry or lock release', async () => {
    const spend = vi.fn(async (): Promise<SpendContractResult> => {
      throw new Error('contract rejected nonce');
    });
    const { client } = nonceClient({ contractNonce: 0, ethNonce: 0, spendImpl: spend });
    await expect(client.pay(payArgs)).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('retry_safety='),
    });
    expect(spend).toHaveBeenCalledTimes(1);
    const store = client.getIntentStore() as SqlitePaymentIntentStore;
    const rec = store.getByScope('testnet', 'agentfence-contract-evm-0b497ae1.testnet', 'agentfence-agent-9a9635f2.testnet', 'test-intent-0')!;
    expect(store.getExecutionLocks(rec.scopeKey).length).toBeGreaterThan(0);
  });

  it.each([
    { name: 'contract nonce RPC failure', opts: { contractNonce: 0, ethNonce: 0, contractNonceThrows: true } },
    { name: 'Ethereum pending nonce RPC failure', opts: { contractNonce: 0, ethNonce: 0, ethNonceThrows: true } },
  ])('D3.3.1: $name rejects safely with zero signing/allocation/submission/attempts and only target locks released', async ({ opts }) => {
    const { client, nearRequestSpend } = nonceClient(opts);
    const store = client.getIntentStore() as SqlitePaymentIntentStore;
    const allocSpy = vi.spyOn(store, 'allocateNearKeyNonce');
    // Unrelated intent holding a distinct lock.
    const other = store.createOrLoadPrepared({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      intentId: 'other-intent-rpc',
      clientRequestId: 'other-req-rpc',
      destination: `evm:${OTHER}`,
      amountWei: '50',
      chainId: 11155111,
    }).record;
    store.acquireExecutionLock({
      scopeKey: other.scopeKey,
      expectedVersion: other.version,
      lockScopes: ['evm_sender:11155111|0x8888888888888888888888888888888888888888'],
    });

    if (opts.contractNonceThrows) {
      await expect(client.pay(payArgs)).rejects.toMatchObject({
        code: 'NETWORK',
        message: expect.stringContaining('RPC failure'),
      });
    } else {
      await expect(client.pay(payArgs)).rejects.toThrow('eth pending nonce RPC down');
    }

    expect(nearRequestSpend).not.toHaveBeenCalled();
    expect(allocSpy).not.toHaveBeenCalled();
    const rec = store.getByScope('testnet', 'agentfence-contract-evm-0b497ae1.testnet', 'agentfence-agent-9a9635f2.testnet', 'test-intent-0')!;
    expect(rec.state).toBe('Prepared');
    expect(rec.ownerToken).toBeNull();
    expect(rec.destination.toLowerCase()).toBe(`evm:${OTHER}`.toLowerCase());
    expect(rec.amountWei).toBe('50');
    expect(rec.clientRequestId).toBe('test-req-0');
    expect(store.getAttempts(rec.scopeKey)).toHaveLength(0);
    expect(store.getExecutionLocks(rec.scopeKey)).toHaveLength(0);
    expect(store.getExecutionLocks(other.scopeKey)).toHaveLength(1);
  });
});

describe('D3.1 mandatory durable execution for pay()', () => {
  function assertNoPaymentSideEffects(mocks: {
    deriveEvmAddress: ReturnType<typeof vi.fn>;
    getNonceAndFees: ReturnType<typeof vi.fn>;
    nearRequestSpend: ReturnType<typeof vi.fn>;
    broadcastSepolia: ReturnType<typeof vi.fn>;
  }) {
    expect(mocks.deriveEvmAddress).not.toHaveBeenCalled();
    expect(mocks.getNonceAndFees).not.toHaveBeenCalled();
    expect(mocks.nearRequestSpend).not.toHaveBeenCalled();
    expect(mocks.broadcastSepolia).not.toHaveBeenCalled();
  }

  function paymentMocks() {
    return {
      deriveEvmAddress: vi.fn(async () => ({
        address: DERIVED,
        path: 'evm-sepolia-agentfence-agent-9a9635f2.testnet',
        publicKey: '04abc',
      })),
      getNonceAndFees: vi.fn(async () => ({
        nonce: 0,
        max_fee_per_gas: 1_000_000_000n,
        max_priority_fee_per_gas: 100_000_000n,
      })),
      nearRequestSpend: vi.fn(async () => allowedResult()),
      broadcastSepolia: vi.fn(async () => ({
        hash: '0xhashhashhashhashhashhashhashhashhashhashhashhashhashhashhashhash' as `0x${string}`,
        status: 'success',
        blockNumber: 1n,
      })),
    };
  }

  it('fails closed with no signing or submission when intent storage is missing', async () => {
    const mocks = paymentMocks();
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: 'ed25519:dummy',
    });
    Object.assign(
      (client as unknown as { deps: Record<string, unknown> }).deps,
      mocks,
    );

    await expect(
      client.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'd31-no-store',
        intentId: 'd31-intent',
        broadcast: true,
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('durable payment-intent store is required'),
    });
    assertNoPaymentSideEffects(mocks);
  });

  it('fails closed with no signing or submission when intentId is missing', async () => {
    const mocks = paymentMocks();
    const { client } = makeClient(mocks);

    await expect(
      client.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'd31-no-intent',
        broadcast: true,
      } as never),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('intentId is required'),
    });
    assertNoPaymentSideEffects(mocks);
  });

  it('fails closed on invalid durable configuration', () => {
    expect(
      () =>
        new AgentFence({
          network: 'testnet',
          contractAccount: 'contract.testnet',
          agentAccount: 'agent.testnet',
          agentKey: 'ed25519:dummy',
          intentStore: {} as never,
        }),
    ).toThrowError(
      expect.objectContaining({
        code: 'CONFIG',
        message: expect.stringContaining('complete PaymentIntentStore interface'),
      }),
    );

    expect(
      () =>
        new AgentFence({
          network: 'testnet',
          contractAccount: 'contract.testnet',
          agentAccount: 'agent.testnet',
          agentKey: 'ed25519:dummy',
          intentDbPath: '   ',
        }),
    ).toThrowError(
      expect.objectContaining({
        code: 'CONFIG',
        message: expect.stringContaining('non-empty persistent filesystem path'),
      }),
    );

    expect(() => new SqlitePaymentIntentStore(':memory:')).toThrowError(/in-memory|URI/);
    expect(
      () =>
        new AgentFence({
          network: 'testnet',
          contractAccount: 'contract.testnet',
          agentAccount: 'agent.testnet',
          agentKey: 'ed25519:dummy',
          intentDbPath: ':memory:',
        }),
    ).toThrowError(
      expect.objectContaining({
        code: 'CONFIG',
        message: expect.stringContaining('SQLite URI and in-memory database paths are not supported'),
      }),
    );
  });

  it('rejects non-persistent custom stores and closed stores before signing', async () => {
    const mocks = paymentMocks();
    const requiredMethods = [
      'createOrLoadPrepared', 'getByScope', 'getByClientRequestId', 'getAttempts',
      'getExecutionLocks', 'assertLocksHeld', 'acquireExecutionLock', 'attachLockScope',
      'releaseExecutionLocks', 'markLocksAmbiguous', 'allocateNearKeyNonce',
      'markSignedLocal', 'markSubmitting', 'markAmbiguous', 'markFinalizedSigned',
      'markFinalizedBlocked', 'markFinalizedFailure', 'reconcileUpdate',
      'authorizeManualRetry', 'recoverInterruptedSubmission', 'recoverPreparedIntent', 'getPermissionReport', 'close',
    ] as const;
    const customStore = Object.fromEntries(
      requiredMethods.map((method) => [method, vi.fn()]),
    ) as never;
    const customClient = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: 'ed25519:dummy',
      intentStore: customStore,
    });
    Object.assign(
      (customClient as unknown as { deps: Record<string, unknown> }).deps,
      mocks,
    );
    await expect(
      customClient.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'd31-custom-store',
        intentId: 'd31-intent',
        broadcast: true,
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('built-in persistent SQLite intent store'),
    });
    assertNoPaymentSideEffects(mocks);

    const closedStore = new SqlitePaymentIntentStore(tempIntentDbPath());
    closedStore.close();
    const closedClient = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: 'ed25519:dummy',
      intentStore: closedStore,
    });
    Object.assign(
      (closedClient as unknown as { deps: Record<string, unknown> }).deps,
      mocks,
    );
    await expect(
      closedClient.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'd31-closed-store',
        intentId: 'd31-intent',
        broadcast: true,
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('closed or unavailable'),
    });
    assertNoPaymentSideEffects(mocks);
  });

  it('preflight Signed record with mismatched immutable parameters cannot finalize or sign', async () => {
    const mocks = paymentMocks();
    const store = new SqlitePaymentIntentStore(tempIntentDbPath());
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: 'ed25519:dummy',
      intentStore: store,
    });
    const mismatchedRecord = {
      id: 7,
      client_request_id: 'd31-mismatch',
      agent_id: 'agentfence-agent-9a9635f2.testnet',
      destination: `evm:${OTHER}`,
      amount: '999',
      max_fee: '21000000000000',
      reserved: '21000000000999',
      evm_nonce: 0,
      status: 'Signed',
      broadcast_status: 'NotBroadcast',
      observed_tx_hash: null,
      observed_by: null,
      observation_verified: false,
      reason: null,
      day_index: 3,
      refunded: false,
      mpc_deposit_encumbered: false,
      audit_id: 7,
      payload_hash: LOCAL_TX.payloadHash,
      unsigned_tx: LOCAL_TX.unsignedTx.slice(2),
      created_at: 0,
      updated_at: 0,
    };
    Object.assign(
      (client as unknown as { deps: Record<string, unknown> }).deps,
      {
        ...mocks,
        nearCallView: async (method: string) => {
          if (method === 'preview_payload') return LOCAL_TX.payloadHash;
          if (method === 'get_request_by_client_id') return mismatchedRecord;
          if (method === 'get_next_nonce') return 0;
          return null;
        },
      },
    );

    await expect(
      client.pay({
        to: OTHER,
        amountWei: 50n,
        clientRequestId: 'd31-mismatch',
        intentId: 'd31-mismatch-intent',
        broadcast: true,
      }),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(mocks.nearRequestSpend).not.toHaveBeenCalled();
    expect(mocks.broadcastSepolia).not.toHaveBeenCalled();
    const rec = store.getByScope(
      'testnet',
      'agentfence-contract-evm-0b497ae1.testnet',
      'agentfence-agent-9a9635f2.testnet',
      'd31-mismatch-intent',
    );
    expect(rec?.state).toBe('Ambiguous');
    store.close();
  });

  it('preserves read-only operations without an intent store', async () => {
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
      agentAccount: 'agentfence-agent-9a9635f2.testnet',
      agentKey: 'ed25519:dummy',
    });
    const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
    deps.nearCallView = async (method: string) => {
      if (method === 'get_policy') {
        return { per_tx_limit: '100', daily_cap: '200', paused: false };
      }
      return null;
    };

    await expect(client.getPolicy()).resolves.toEqual({
      per_tx_limit: '100',
      daily_cap: '200',
      paused: false,
    });
  });

  it('retains correctly configured payment behavior', async () => {
    const mocks = paymentMocks();
    const { client } = makeClient({
      ...mocks,
      nearCallView: async (method: string) =>
        method === 'preview_payload'
          ? LOCAL_TX.payloadHash
          : method === 'get_next_nonce'
            ? 0
            : null,
      recoverSigner: async () => DERIVED,
    });

    const result = await client.pay({
      to: OTHER,
      amountWei: 50n,
      clientRequestId: 'd31-configured',
      intentId: 'd31-intent',
    });

    expect(result.decision).toBe('Allowed');
    expect(result.intentId).toBe('d31-intent');
    expect(mocks.deriveEvmAddress).toHaveBeenCalledTimes(1);
    expect(mocks.getNonceAndFees).toHaveBeenCalledTimes(1);
    expect(mocks.nearRequestSpend).toHaveBeenCalledTimes(1);
  });
});
