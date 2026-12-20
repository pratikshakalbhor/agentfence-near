// Offline unit tests for NEP-297 governance event parsing, live-state
// classification, and V2 CLI command builders/validators. No network.
import { describe, it, expect } from 'vitest';
import {
  GOVERNANCE_EVENT_STANDARD,
  GOVERNANCE_EVENT_VERSION,
  FAILED_RECEIPT_LABEL,
  parseGovernanceEventsFromTxStatus,
  classifyProposalLiveState,
  formatNanosAsIso,
  type NearTxStatusPayload,
} from '../src/events.js';
import {
  buildOwnerCommands,
  parseProposalId,
  renderAtomicDeployInitCommand,
  validateAccountId,
} from '../src/policy.js';
import {
  DEFAULT_TIMELOCK_DELAY_NANOS,
  buildProposeTimelockDelayCall,
  type GovernanceProposal,
} from 'agentfence-sdk';

const CONTRACT = 'af-b11-c.testnet';

function makeEventLine(
  event: string,
  data: Record<string, unknown>[],
  standard = GOVERNANCE_EVENT_STANDARD,
  version = GOVERNANCE_EVENT_VERSION,
): string {
  return `EVENT_JSON:${JSON.stringify({ standard, version, event, data })}`;
}

describe('parseGovernanceEventsFromTxStatus', () => {
  it('parses valid NEP-297 events for the expected contract with lossless nanosecond timestamps', () => {
    const rawNs = '1797734763889000001'; // loses precision as JS Number
    const txStatus: NearTxStatusPayload = {
      transaction: { hash: 'TxHash123' },
      receipts_outcome: [
        {
          id: 'rcpt-1',
          outcome: {
            executor_id: CONTRACT,
            status: { SuccessValue: '' },
            logs: [
              `EVENT_JSON:{"standard":"${GOVERNANCE_EVENT_STANDARD}","version":"${GOVERNANCE_EVENT_VERSION}","event":"proposal_created","data":[{"proposal_id":0,"action_kind":"RegisterAgent","agent_id":"agent.testnet","execute_after":${rawNs}}]}`,
            ],
          },
        },
      ],
    };

    const parsed = parseGovernanceEventsFromTxStatus(txStatus, CONTRACT);
    expect(parsed.malformedCount).toBe(0);
    expect(parsed.events).toHaveLength(1);
    const ev = parsed.events[0]!;
    expect(ev.txHash).toBe('TxHash123');
    expect(ev.receiptId).toBe('rcpt-1');
    expect(ev.logIndex).toBe(0);
    expect(ev.event).toBe('proposal_created');
    expect(ev.applied).toBe(true);
    expect(ev.statusLabel).toBe('Applied');
    expect(ev.proposalId).toBe('0');
    expect(ev.actionKind).toBe('RegisterAgent');
    expect(ev.agentId).toBe('agent.testnet');
    expect(ev.executeAfterNanos).toBe(rawNs);
    expect(ev.executeAfterIso).toBe(formatNanosAsIso(rawNs));
  });

  it('ignores unrelated contracts and unsupported standards or versions', () => {
    const txStatus: NearTxStatusPayload = {
      receipts_outcome: [
        {
          id: 'rcpt-other',
          outcome: {
            executor_id: 'other-contract.testnet',
            status: { SuccessValue: '' },
            logs: [makeEventLine('proposal_created', [{ proposal_id: 99 }])],
          },
        },
        {
          id: 'rcpt-std',
          outcome: {
            executor_id: CONTRACT,
            status: { SuccessValue: '' },
            logs: [
              makeEventLine('ft_transfer', [{}], 'nep141', '1.0.0'),
              makeEventLine('proposal_created', [{ proposal_id: 1 }], GOVERNANCE_EVENT_STANDARD, '2.0.0'),
            ],
          },
        },
      ],
    };

    const parsed = parseGovernanceEventsFromTxStatus(txStatus, CONTRACT);
    expect(parsed.events).toHaveLength(0);
    expect(parsed.unrelatedContractCount).toBe(1);
    expect(parsed.ignoredStandardOrVersionCount).toBe(2);
    expect(parsed.malformedCount).toBe(0);
  });

  it('handles malformed EVENT_JSON payloads safely without throwing', () => {
    const txStatus: NearTxStatusPayload = {
      receipts_outcome: [
        {
          id: 'rcpt-bad',
          outcome: {
            executor_id: CONTRACT,
            status: { SuccessValue: '' },
            logs: [
              'EVENT_JSON:{not-json',
              'EVENT_JSON:[1,2,3]',
              `EVENT_JSON:${JSON.stringify({ standard: GOVERNANCE_EVENT_STANDARD, version: GOVERNANCE_EVENT_VERSION, event: 'proposal_created', data: 'not-array' })}`,
            ],
          },
        },
      ],
    };

    const parsed = parseGovernanceEventsFromTxStatus(txStatus, CONTRACT);
    expect(parsed.events).toHaveLength(0);
    expect(parsed.malformedCount).toBe(3);
  });

  it('deduplicates repeated receipt_id + log_index entries', () => {
    const log = makeEventLine('proposal_executed', [{ proposal_id: 0 }]);
    const txStatus: NearTxStatusPayload = {
      receipts_outcome: [
        {
          id: 'rcpt-dup',
          outcome: {
            executor_id: CONTRACT,
            status: { SuccessValue: '' },
            logs: [log],
          },
        },
        {
          id: 'rcpt-dup',
          outcome: {
            executor_id: CONTRACT,
            status: { SuccessValue: '' },
            logs: [log],
          },
        },
      ],
    };

    const parsed = parseGovernanceEventsFromTxStatus(txStatus, CONTRACT);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.duplicateCount).toBe(1);
  });

  it('labels logs from failed receipts explicitly as not applied', () => {
    const txStatus: NearTxStatusPayload = {
      receipts_outcome: [
        {
          id: 'rcpt-fail',
          outcome: {
            executor_id: CONTRACT,
            status: { Failure: { ActionError: { index: 0, kind: 'FunctionCallError' } } },
            logs: [makeEventLine('proposal_executed', [{ proposal_id: 4 }])],
          },
        },
      ],
    };

    const parsed = parseGovernanceEventsFromTxStatus(txStatus, CONTRACT);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]!.applied).toBe(false);
    expect(parsed.events[0]!.statusLabel).toBe(FAILED_RECEIPT_LABEL);
    expect(parsed.events[0]!.statusLabel).toBe('Receipt failed — event not applied.');
  });
});

describe('classifyProposalLiveState', () => {
  const baseProposal: GovernanceProposal = {
    id: 0,
    action: { AddDestination: { agent_id: 'agent.testnet', destination: 'evm:0x1111111111111111111111111111111111111111' } },
    status: 'Pending',
    proposer: 'owner.testnet',
    ownership_epoch: 0,
    agent_policy_version: 1,
    global_config_version: 0,
    created_at: '1000000000',
    execute_after: '3600000000000',
  };

  it('distinguishes deleted terminal records from live pending proposals', () => {
    const res = classifyProposalLiveState({
      proposalId: '0',
      liveProposal: null,
      governanceStatus: { ownership_epoch: 0, global_config_version: 0 },
    });
    expect(res.currentState).toBe('not_retained');
    expect(res.summary).toContain('no longer retained');
  });

  it('flags stale proposals when policy_version, global_config_version, or epoch changes', () => {
    const stale = classifyProposalLiveState({
      proposalId: '0',
      liveProposal: baseProposal,
      governanceStatus: { ownership_epoch: 0, global_config_version: 0 },
      agentPolicyVersion: 2,
    });
    expect(stale.currentState).toBe('stale_invalidated');
    expect(stale.staleReason).toBe('agent_policy_version_changed');
  });

  it('classifies pending timelocked vs executable proposals', () => {
    const locked = classifyProposalLiveState({
      proposalId: '0',
      liveProposal: baseProposal,
      governanceStatus: { ownership_epoch: 0, global_config_version: 0 },
      agentPolicyVersion: 1,
      nowMs: 1_000,
    });
    expect(locked.currentState).toBe('pending_timelocked');

    const ready = classifyProposalLiveState({
      proposalId: '0',
      liveProposal: baseProposal,
      governanceStatus: { ownership_epoch: 0, global_config_version: 0 },
      agentPolicyVersion: 1,
      nowMs: 4_000_000,
    });
    expect(ready.currentState).toBe('pending_executable');
  });
});

describe('V2 CLI governance helpers and validation', () => {
  it('supports timelocked registration mode in buildOwnerCommands', () => {
    const cmds = buildOwnerCommands(
      {
        contract: CONTRACT,
        owner: 'owner.testnet',
        agent: 'agent.testnet',
        perTxLimitWei: '100',
        dailyCapWei: '500',
        allowlist: ['evm:0x1111111111111111111111111111111111111111'],
        paused: false,
      },
      ['evm:0x1111111111111111111111111111111111111111'],
      { register: true },
    );
    expect(cmds.map((c) => c.method)).toEqual([
      'propose_register_agent',
      'propose_add_destination',
      'set_paused',
    ]);
  });

  it('always emits explicit initial_delay_nanos in atomic deploy+init helper', () => {
    const cmd = renderAtomicDeployInitCommand({
      contract: CONTRACT,
      wasmPath: 'contract/target/wasm32-unknown-unknown/release/agentfence.wasm',
      owner: 'owner.testnet',
      mpcAccount: 'v1.signer-prod.testnet',
    });
    expect(cmd).toContain(`"initial_delay_nanos":${DEFAULT_TIMELOCK_DELAY_NANOS.toString()}`);
    expect(cmd).not.toContain('set_timelock_delay');
    expect(cmd).not.toContain('add_destination');
  });

  it('rejects invalid proposal IDs, account IDs, and out-of-range delays', () => {
    expect(() => parseProposalId('-1')).toThrowError(/non-negative integer/);
    expect(() => parseProposalId('12;rm')).toThrowError(/non-negative integer/);
    expect(() => validateAccountId('bad account;')).toThrowError(/invalid NEAR/);
    expect(() => buildProposeTimelockDelayCall(599_999_999_999n)).toThrowError(/timelock delay/);
  });
});
