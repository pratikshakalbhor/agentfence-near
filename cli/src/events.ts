// Pure NEP-297 governance event parser and live-state classifier.
// No network calls in this module; safe for offline unit testing.
import {
  isProposalStale,
  type GovernanceProposal,
  type GovernanceStatus,
} from 'agentfence-sdk';

export const GOVERNANCE_EVENT_STANDARD = 'agentfence-governance';
export const GOVERNANCE_EVENT_VERSION = '1.0.0';
export const FAILED_RECEIPT_LABEL = 'Receipt failed — event not applied.';

export interface NearReceiptOutcomeEntry {
  id?: string;
  outcome?: {
    executor_id?: string;
    logs?: string[];
    status?: Record<string, unknown> | string;
  };
}

export interface NearTxStatusPayload {
  transaction?: {
    hash?: string;
    signer_id?: string;
    receiver_id?: string;
  };
  transaction_outcome?: {
    id?: string;
  };
  status?: Record<string, unknown> | string;
  receipts_outcome?: NearReceiptOutcomeEntry[];
}

export interface ParsedGovernanceEvent {
  txHash: string | null;
  receiptId: string;
  logIndex: number;
  executorId: string;
  standard: string;
  version: string;
  event: string;
  data: Record<string, unknown>[];
  applied: boolean;
  statusLabel: string;
  proposalId: string | null;
  actionKind: string | null;
  agentId: string | null;
  executeAfterNanos: string | null;
  executeAfterIso: string | null;
}

export interface ParseGovernanceEventsResult {
  txHash: string | null;
  expectedContractId: string;
  events: ParsedGovernanceEvent[];
  malformedCount: number;
  malformedDetails: Array<{ receiptId: string; logIndex: number; reason: string }>;
  unrelatedContractCount: number;
  ignoredStandardOrVersionCount: number;
  duplicateCount: number;
}

/** Losslessly convert nanosecond timestamp strings/numbers/bigints to ISO-8601 UTC. */
export function formatNanosAsIso(nanos: string | number | bigint | null | undefined): string | null {
  if (nanos === null || nanos === undefined) return null;
  try {
    const raw =
      typeof nanos === 'bigint'
        ? nanos
        : typeof nanos === 'string' && /^\d+$/.test(nanos)
          ? BigInt(nanos)
          : typeof nanos === 'number' && Number.isInteger(nanos) && nanos >= 0
            ? BigInt(nanos)
            : null;
    if (raw === null) return null;
    const ms = Number(raw / 1_000_000n);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

export function isReceiptSuccessful(status: unknown): boolean {
  if (status === null || status === undefined) return false;
  if (typeof status === 'string') {
    return status === 'SuccessValue' || status === 'SuccessReceiptId';
  }
  if (typeof status === 'object') {
    const obj = status as Record<string, unknown>;
    if ('Failure' in obj) return false;
    return 'SuccessValue' in obj || 'SuccessReceiptId' in obj;
  }
  return false;
}

/**
 * Quote large unsigned integer fields inside EVENT_JSON payloads before JSON.parse
 * so u64 nanosecond timestamps and IDs are never rounded to IEEE-754 doubles.
 */
function parseEventJsonLossless(rawJson: string): unknown {
  const quoted = rawJson.replace(
    /"(execute_after|timestamp|created_at|delay_nanos|timelock_delay_nanos|proposal_id)"\s*:\s*(\d+)/g,
    '"$1":"$2"',
  );
  return JSON.parse(quoted);
}

/**
 * Parse and validate NEP-297 `EVENT_JSON:` governance logs from a finalized NEAR
 * transaction status payload (`EXPERIMENTAL_tx_status` or `tx` with outcomes).
 *
 * Events represent historical receipt activity, NOT authoritative current state.
 */
export function parseGovernanceEventsFromTxStatus(
  txStatus: NearTxStatusPayload,
  expectedContractId: string,
): ParseGovernanceEventsResult {
  const txHash = typeof txStatus?.transaction?.hash === 'string' ? txStatus.transaction.hash : null;
  const receipts = Array.isArray(txStatus?.receipts_outcome) ? txStatus.receipts_outcome : [];

  const events: ParsedGovernanceEvent[] = [];
  const seen = new Set<string>();
  const malformedDetails: Array<{ receiptId: string; logIndex: number; reason: string }> = [];
  let unrelatedContractCount = 0;
  let ignoredStandardOrVersionCount = 0;
  let duplicateCount = 0;

  for (const receipt of receipts) {
    const receiptId = typeof receipt?.id === 'string' ? receipt.id : '';
    const executorId = typeof receipt?.outcome?.executor_id === 'string' ? receipt.outcome.executor_id : '';
    const logs = Array.isArray(receipt?.outcome?.logs) ? receipt.outcome.logs : [];
    const applied = isReceiptSuccessful(receipt?.outcome?.status);

    if (executorId !== expectedContractId) {
      if (logs.some((l) => typeof l === 'string' && l.startsWith('EVENT_JSON:'))) {
        unrelatedContractCount += 1;
      }
      continue;
    }

    for (let logIndex = 0; logIndex < logs.length; logIndex += 1) {
      const line = logs[logIndex];
      if (typeof line !== 'string' || !line.startsWith('EVENT_JSON:')) continue;

      const dedupeKey = `${receiptId}:${logIndex}`;
      if (seen.has(dedupeKey)) {
        duplicateCount += 1;
        continue;
      }
      seen.add(dedupeKey);

      const jsonBody = line.slice('EVENT_JSON:'.length).trim();
      let parsed: unknown;
      try {
        parsed = parseEventJsonLossless(jsonBody);
      } catch (e) {
        malformedDetails.push({
          receiptId,
          logIndex,
          reason: `invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
        });
        continue;
      }

      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        malformedDetails.push({
          receiptId,
          logIndex,
          reason: 'EVENT_JSON payload must be an object',
        });
        continue;
      }

      const envelope = parsed as Record<string, unknown>;
      const standard = envelope.standard;
      const version = envelope.version;
      const event = envelope.event;
      const data = envelope.data;

      if (typeof standard !== 'string' || typeof version !== 'string') {
        malformedDetails.push({
          receiptId,
          logIndex,
          reason: 'missing string standard or version field',
        });
        continue;
      }

      if (standard !== GOVERNANCE_EVENT_STANDARD || version !== GOVERNANCE_EVENT_VERSION) {
        ignoredStandardOrVersionCount += 1;
        continue;
      }

      if (typeof event !== 'string' || event.length === 0) {
        malformedDetails.push({
          receiptId,
          logIndex,
          reason: 'missing or empty event name',
        });
        continue;
      }

      if (!Array.isArray(data) || data.some((d) => typeof d !== 'object' || d === null || Array.isArray(d))) {
        malformedDetails.push({
          receiptId,
          logIndex,
          reason: 'event data field must be an array of objects',
        });
        continue;
      }

      const first = (data[0] ?? {}) as Record<string, unknown>;
      const proposalId =
        first.proposal_id !== undefined && first.proposal_id !== null
          ? String(first.proposal_id)
          : null;
      const actionKind =
        typeof first.action_kind === 'string' ? first.action_kind : null;
      const agentId = typeof first.agent_id === 'string' ? first.agent_id : null;
      const executeAfterNanos =
        first.execute_after !== undefined && first.execute_after !== null
          ? String(first.execute_after)
          : null;

      events.push({
        txHash,
        receiptId,
        logIndex,
        executorId,
        standard,
        version,
        event,
        data: data as Record<string, unknown>[],
        applied,
        statusLabel: applied ? 'Applied' : FAILED_RECEIPT_LABEL,
        proposalId,
        actionKind,
        agentId,
        executeAfterNanos,
        executeAfterIso: formatNanosAsIso(executeAfterNanos),
      });
    }
  }

  return {
    txHash,
    expectedContractId,
    events,
    malformedCount: malformedDetails.length,
    malformedDetails,
    unrelatedContractCount,
    ignoredStandardOrVersionCount,
    duplicateCount,
  };
}

export interface LiveProposalClassification {
  proposalId: string;
  currentState:
    | 'not_retained'
    | 'pending_timelocked'
    | 'pending_executable'
    | 'stale_invalidated'
    | 'other';
  staleReason: string | null;
  executeAfterIso: string | null;
  summary: string;
}

/**
 * Compare a historical event's proposal ID against live on-chain views so users
 * never infer current proposal status from historical events alone.
 */
export function classifyProposalLiveState(params: {
  proposalId: string;
  liveProposal: GovernanceProposal | null;
  governanceStatus: Pick<GovernanceStatus, 'ownership_epoch' | 'global_config_version'>;
  agentPolicyVersion?: number;
  nowMs?: number;
}): LiveProposalClassification {
  const { proposalId, liveProposal, governanceStatus, agentPolicyVersion } = params;
  const nowMs = params.nowMs ?? Date.now();

  if (!liveProposal) {
    return {
      proposalId,
      currentState: 'not_retained',
      staleReason: null,
      executeAfterIso: null,
      summary:
        'Proposal record no longer retained on-chain (terminal: executed, cancelled, or pruned). Historical event is NOT proof that it is still pending.',
    };
  }

  const executeAfterIso = formatNanosAsIso(liveProposal.execute_after);
  if (liveProposal.status !== 'Pending') {
    return {
      proposalId,
      currentState: 'other',
      staleReason: null,
      executeAfterIso,
      summary: `Current contract status: ${liveProposal.status}`,
    };
  }

  const staleReason = isProposalStale(liveProposal, governanceStatus, agentPolicyVersion);
  if (staleReason) {
    return {
      proposalId,
      currentState: 'stale_invalidated',
      staleReason,
      executeAfterIso,
      summary: `Stale / invalidated on-chain (${staleReason}); cannot execute. Prune with prune_invalidated.`,
    };
  }

  const execMs = Number(BigInt(String(liveProposal.execute_after)) / 1_000_000n);
  if (nowMs >= execMs) {
    return {
      proposalId,
      currentState: 'pending_executable',
      staleReason: null,
      executeAfterIso,
      summary: `Pending and past informational countdown (${executeAfterIso ?? 'unknown'}). Contract block_timestamp is authoritative.`,
    };
  }

  return {
    proposalId,
    currentState: 'pending_timelocked',
    staleReason: null,
    executeAfterIso,
    summary: `Pending (timelocked until ${executeAfterIso ?? 'unknown'}). Contract block_timestamp is authoritative.`,
  };
}
