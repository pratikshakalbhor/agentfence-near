// Transport-level tests for Phase 3B.1: zero hidden retries, explicit redirect
// rejection (real local HTTP 301/302/303/307/308), DB-failure pre-network block,
// receipt-outcome classification (Allowed/Blocked/mixed), and multi-RPC reconcile.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeyPair, baseEncode } from 'near-api-js';
import {
  AgentFence,
  SqlitePaymentIntentStore,
  buildIntentParamsHash,
  buildUnsignedEvmTx,
  makeNearKeyScope,
  type SpendContractArgs,
} from '../src/index.js';

const TEST_FCK_KEY = KeyPair.fromRandom('ed25519').toString();
const TEST_FCK_PUBLIC_KEY = KeyPair.fromString(TEST_FCK_KEY as never).getPublicKey().toString();
const TEST_NEAR_KEY_SCOPE = makeNearKeyScope('testnet', 'agent.testnet', TEST_FCK_PUBLIC_KEY);
const TEST_EVM_SENDER_SCOPE = 'evm_sender:11155111|0x44c8f698d9c2711925af1df0b9bb3d4b62e8ea57';
const BLOCK_HASH = baseEncode(new Uint8Array(32).fill(7));

const SPEND_ARGS: SpendContractArgs = {
  destination: 'evm:0x1111111111111111111111111111111111111111',
  amount: '100',
  nonce: 0,
  max_fee_per_gas: '1000000000',
  max_priority_fee_per_gas: '100000000',
  gas_limit: 21000,
  client_request_id: 'rpc-test-req-1',
};

let tmpDir: string;
let dbPath: string;
let store: SqlitePaymentIntentStore;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'agentfence-rpc-'));
  dbPath = join(tmpDir, 'intents.sqlite');
  store = new SqlitePaymentIntentStore(dbPath);
});

afterEach(() => {
  try {
    store.close();
  } catch {
    // Already closed in DB failure tests.
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeReadFetch(overrides?: {
  txStatusByUrl?: Record<string, () => Promise<Response>>;
  requestRecord?: unknown;
}) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.method === 'block') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: '1', result: { header: { hash: BLOCK_HASH } } }),
        { status: 200 },
      );
    }
    if (body.method === 'query' && body.params?.request_type === 'view_access_key') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: '1', result: { nonce: 42 } }),
        { status: 200 },
      );
    }
    if (body.method === 'query' && body.params?.method_name === 'get_request_by_client_id') {
      const bytes = Array.from(
        new TextEncoder().encode(JSON.stringify(overrides?.requestRecord ?? null)),
      );
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: '1', result: { result: bytes } }),
        { status: 200 },
      );
    }
    if (body.method === 'EXPERIMENTAL_tx_status') {
      const handler = overrides?.txStatusByUrl?.[url];
      if (handler) return handler();
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: {} }), { status: 200 });
  };
}

function makeFence(
  submissionFetch: typeof fetch,
  readFetch?: typeof fetch,
  submissionRpcUrl = 'https://submit.test',
) {
  return new AgentFence({
    network: 'testnet',
    contractAccount: 'contract.testnet',
    agentAccount: 'agent.testnet',
    agentKey: TEST_FCK_KEY,
    nearRpcUrls: ['https://rpc1.test', 'https://rpc2.test'],
    submissionRpcUrl,
    intentStore: store,
    submissionFetch,
    readFetch: (readFetch ?? makeReadFetch()) as typeof fetch,
  });
}

function prepareIntentCtx(intentId: string, clientRequestId: string) {
  const { record } = store.createOrLoadPrepared({
    network: 'testnet',
    contractAccount: 'contract.testnet',
    agentAccount: 'agent.testnet',
    intentId,
    clientRequestId,
    destination: SPEND_ARGS.destination,
    amountWei: SPEND_ARGS.amount,
    chainId: 11155111,
  });
  const { record: owned, ownerToken } = store.acquireExecutionLock({
    scopeKey: record.scopeKey,
    expectedVersion: record.version,
    lockScopes: [TEST_EVM_SENDER_SCOPE, TEST_NEAR_KEY_SCOPE],
    evmSenderScope: TEST_EVM_SENDER_SCOPE,
    nearKeyScope: TEST_NEAR_KEY_SCOPE,
  });
  return {
    scopeKey: owned.scopeKey,
    intentId: owned.intentId,
    ownerToken,
    expectedVersion: owned.version,
    evmSenderScope: TEST_EVM_SENDER_SCOPE,
    nearKeyScope: TEST_NEAR_KEY_SCOPE,
    paramsHash: buildIntentParamsHash({
      destination: SPEND_ARGS.destination,
      amountWei: SPEND_ARGS.amount,
      chainId: 11155111,
    }),
    payloadHash: buildUnsignedEvmTx(SPEND_ARGS).payloadHash,
    unsignedTx: buildUnsignedEvmTx(SPEND_ARGS).unsignedTx,
  };
}

describe('Phase 3B.1 zero-retry submission transport', () => {
  it('disables hidden near-api-js submission retries (retries === 0)', () => {
    const client = makeFence(async () => new Response('{}', { status: 503 }));
    expect(client.getSubmissionRetryConfig()).toEqual({
      url: 'https://submit.test',
      retries: 0,
    });
  });

  it('persists nearTxHash and Submitting state BEFORE hitting submissionFetch', async () => {
    let midFlightState: string | null = null;
    let midFlightHash: string | null = null;
    let submitCount = 0;
    const ctx = prepareIntentCtx('inv:preflight', 'req-preflight');

    const client = makeFence(async (_url, init) => {
      submitCount += 1;
      expect(init?.redirect).toBe('error');
      const rec = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:preflight');
      midFlightState = rec?.state ?? null;
      midFlightHash = rec?.nearTxHash ?? null;
      return new Response('rate limited', { status: 429 });
    });

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-preflight' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });

    expect(submitCount).toBe(1);
    expect(midFlightState).toBe('Submitting');
    expect(midFlightHash).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,64}$/);
    // D3.1.2: local payload evidence persisted BEFORE submission.
    const rec2 = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:preflight')!;
    const atts = store.getAttempts(rec2.scopeKey);
    expect(atts[0]?.payloadHash).toBe(buildUnsignedEvmTx(SPEND_ARGS).payloadHash);
    expect(atts[0]?.unsignedTx?.toLowerCase()).toBe(
      buildUnsignedEvmTx(SPEND_ARGS).unsignedTx.toLowerCase(),
    );
  });

  it.each([301, 302, 303, 307, 308])(
    'rejects HTTP %i redirect via real local HTTP server: 1 initial POST, 0 redirect target hits, Ambiguous state',
    async (statusCode) => {
      let initialHits = 0;
      let targetHits = 0;
      const server = http.createServer((req, res) => {
        if (req.url === '/target') {
          targetHits += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: '1', result: {} }));
          return;
        }
        initialHits += 1;
        res.writeHead(statusCode, { Location: `/target` });
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const ctx = prepareIntentCtx(`inv:redir-${statusCode}`, `req-redir-${statusCode}`);

      try {
        const client = makeFence(
          globalThis.fetch.bind(globalThis),
          undefined,
          `http://127.0.0.1:${port}/send`,
        );
        await expect(
          (client as any).requestSpendRpc(
            { ...SPEND_ARGS, client_request_id: `req-redir-${statusCode}` },
            ctx,
          ),
        ).rejects.toMatchObject({ code: 'NETWORK' });
      } finally {
        server.close();
      }

      const rec = store.getByScope(
        'testnet',
        'contract.testnet',
        'agent.testnet',
        `inv:redir-${statusCode}`,
      );
      expect(rec?.state).toBe('Ambiguous');
      expect(rec?.nearTxHash).toBeTruthy();
      expect(initialHits).toBe(1);
      expect(targetHits).toBe(0);
    },
  );

  it('F02: fails closed before signing when near_key lock was not atomically acquired', async () => {
    let submitCount = 0;
    const { record } = store.createOrLoadPrepared({
      network: 'testnet',
      contractAccount: 'contract.testnet',
      agentAccount: 'agent.testnet',
      intentId: 'inv:no-near-lock',
      clientRequestId: 'req-no-near-lock',
      destination: SPEND_ARGS.destination,
      amountWei: SPEND_ARGS.amount,
      chainId: 11155111,
    });
    const { record: owned, ownerToken } = store.acquireExecutionLock({
      scopeKey: record.scopeKey,
      expectedVersion: record.version,
      lockScopes: [TEST_EVM_SENDER_SCOPE], // missing TEST_NEAR_KEY_SCOPE!
      evmSenderScope: TEST_EVM_SENDER_SCOPE,
    });
    const client = makeFence(async () => {
      submitCount += 1;
      return new Response('{}', { status: 200 });
    });
    await expect(
      (client as any).requestSpendRpc(
        { ...SPEND_ARGS, client_request_id: 'req-no-near-lock' },
        {
          scopeKey: owned.scopeKey,
          intentId: owned.intentId,
          ownerToken,
          expectedVersion: owned.version,
          evmSenderScope: TEST_EVM_SENDER_SCOPE,
          paramsHash: owned.intentParamsHash,
        },
      ),
    ).rejects.toThrowError(/required execution lock not held atomically/);
    expect(submitCount).toBe(0);
  });

  it('prevents any network submission if SQLite fails before send_tx', async () => {
    let submitCount = 0;
    const ctx = prepareIntentCtx('inv:db-fail', 'req-db-fail');
    const client = makeFence(async () => {
      submitCount += 1;
      return new Response('{}', { status: 200 });
    });
    // Force DB write failure right before submission by passing a stale expectedVersion.
    await expect(
      (client as any).requestSpendRpc(
        { ...SPEND_ARGS, client_request_id: 'req-db-fail' },
        { ...ctx, expectedVersion: 999 },
      ),
    ).rejects.toThrowError(/stale write rejected|CAS conflict/);
    expect(submitCount).toBe(0);
  });

  it.each([429, 500, 503, 408])(
    'treats HTTP %i conservatively: 1 attempt, Ambiguous state, retained nearTxHash, zero retry',
    async (status) => {
      let submitCount = 0;
      const ctx = prepareIntentCtx(`inv:http-${status}`, `req-http-${status}`);
      const client = makeFence(async () => {
        submitCount += 1;
        return new Response(`http ${status}`, { status });
      });

      await expect(
        (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: `req-http-${status}` }, ctx),
      ).rejects.toMatchObject({
        code: 'NETWORK',
        message: expect.stringContaining('Zero automatic retries performed'),
      });

      expect(submitCount).toBe(1);
      const rec = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', `inv:http-${status}`);
      expect(rec?.state).toBe('Ambiguous');
      expect(rec?.nearTxHash).toBeTruthy();
      expect(rec?.nearFinality).toBe('unknown');
    },
  );

  it.each([
    ['DNS ENOTFOUND', Object.assign(new Error('getaddrinfo ENOTFOUND submit.test'), { code: 'ENOTFOUND' })],
    ['ECONNREFUSED', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['ECONNRESET', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['timeout ETIMEDOUT', Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' })],
    ['AbortError', Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })],
  ])('treats %s conservatively with exactly 1 submission attempt and Ambiguous state', async (_label, err) => {
    let submitCount = 0;
    const id = `inv:err-${Math.random().toString(36).slice(2, 8)}`;
    const reqId = `req-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = prepareIntentCtx(id, reqId);
    const client = makeFence(async () => {
      submitCount += 1;
      throw err;
    });

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: reqId }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });

    expect(submitCount).toBe(1);
    const rec = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', id);
    expect(rec?.state).toBe('Ambiguous');
    expect(rec?.nearTxHash).toBeTruthy();
  });

  it('handles malformed JSON response conservatively with 1 attempt', async () => {
    let submitCount = 0;
    const ctx1 = prepareIntentCtx('inv:bad-json', 'req-bad-json');
    const client1 = makeFence(async () => {
      submitCount += 1;
      return new Response('{not-valid-json', { status: 200 });
    });
    await expect(
      (client1 as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-bad-json' }, ctx1),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(submitCount).toBe(1);
    expect(store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:bad-json')?.state).toBe('Ambiguous');
  });

  it('handles missing result response conservatively with 1 attempt', async () => {
    let submitCount2 = 0;
    const ctx2 = prepareIntentCtx('inv:empty-res', 'req-empty-res');
    const client2 = makeFence(async () => {
      submitCount2 += 1;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1' }), { status: 200 });
    });
    await expect(
      (client2 as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-empty-res' }, ctx2),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(submitCount2).toBe(1);
    expect(store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:empty-res')?.state).toBe('Ambiguous');
  });

  it('F04: classifies Blocked contract result on a succeeded NEAR tx as FinalizedBlocked (distinct terminal state)', async () => {
    const ctx = prepareIntentCtx('inv:blocked', 'req-blocked');
    const blockedPayload = Buffer.from(
      JSON.stringify({ decision: 'Blocked', reason: 'exceeds daily_cap', signature: null, payload_hash: null, unsigned_tx: null }),
    ).toString('base64');
    const client = makeFence(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: '1',
            result: {
              status: { SuccessValue: blockedPayload },
              receipts_outcome: [
                { outcome: { executor_id: 'contract.testnet', status: { SuccessValue: blockedPayload } } },
              ],
            },
          }),
          { status: 200 },
        ),
    );

    const out = await (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-blocked' }, ctx);
    expect(out.decision).toBe('Blocked');
    const rec = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:blocked');
    expect(rec?.state).toBe('FinalizedBlocked');
    expect(rec?.contractDecision).toBe('Blocked');
    expect(rec?.contractStatus).toBeNull();
    expect(rec?.nearFinality).toBe('succeeded');
    expect(store.getAttempts(rec!.scopeKey)[0]?.outcome).toBe('tx_succeeded_blocked');
  });

  it('F04: stays Ambiguous on failed tx with mixed/successful contract receipt', async () => {
    const ctx = prepareIntentCtx('inv:mixed-rcpt', 'req-mixed-rcpt');
    const client = makeFence(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: '1',
            result: {
              status: { Failure: { ActionError: {} } },
              receipts_outcome: [
                { outcome: { executor_id: 'contract.testnet', status: { SuccessValue: '' } } },
                { outcome: { executor_id: 'mpc.testnet', status: { Failure: {} } } },
              ],
            },
          }),
          { status: 200 },
        ),
    );

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-mixed-rcpt' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    const rec = store.getByScope('testnet', 'contract.testnet', 'agent.testnet', 'inv:mixed-rcpt');
    expect(rec?.state).toBe('Ambiguous');
  });

  it('reconciles tx-accepted-but-response-lost to FinalizedSigned ONLY when contract is Signed', async () => {
    let submitCount = 0;
    const ctx = prepareIntentCtx('inv:lost-resp', 'req-lost-resp');
    const localTx = buildUnsignedEvmTx(SPEND_ARGS);
    const allowedValue = Buffer.from(
      JSON.stringify({
        decision: 'Allowed',
        reason: null,
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      }),
    ).toString('base64');
    const readFetch = makeReadFetch({
      requestRecord: {
        id: 1,
        client_request_id: 'req-lost-resp',
        agent_id: 'agent.testnet',
        destination: SPEND_ARGS.destination,
        amount: SPEND_ARGS.amount,
        max_fee: (BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        reserved: (BigInt(SPEND_ARGS.amount) + BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        evm_nonce: SPEND_ARGS.nonce,
        status: 'Signed',
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      },
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }),
            { status: 200 },
          ),
        'https://rpc2.test': async () =>
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }),
            { status: 200 },
          ),
      },
    });
    const client = makeFence(
      async () => {
        submitCount += 1;
        throw new Error('socket hang up');
      },
      readFetch as typeof fetch,
    );

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-lost-resp' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(submitCount).toBe(1);

    const rec = await client.reconcileIntent('inv:lost-resp');
    expect(rec.state).toBe('FinalizedSigned');
    expect(rec.contractDecision).toBe('Allowed');
    expect(rec.contractStatus).toBe('Signed');
    expect(rec.rpcDisagreement).toBe(false);
    expect(submitCount).toBe(1);
  });

  it('D3.1.1: Signed record with mismatched immutable parameters stays Ambiguous', async () => {
    const ctx = prepareIntentCtx('inv:lost-mismatch', 'req-lost-mismatch');
    const localTx = buildUnsignedEvmTx(SPEND_ARGS);
    const allowedValue = Buffer.from(
      JSON.stringify({
        decision: 'Allowed',
        reason: null,
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      }),
    ).toString('base64');
    const readFetch = makeReadFetch({
      requestRecord: {
        id: 1,
        client_request_id: 'req-lost-mismatch',
        agent_id: 'agent.testnet',
        destination: SPEND_ARGS.destination,
        amount: '999',
        max_fee: (BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        reserved: (999n + BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        evm_nonce: SPEND_ARGS.nonce,
        status: 'Signed',
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      },
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }), { status: 200 }),
        'https://rpc2.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }), { status: 200 }),
      },
    });
    let submitCount = 0;
    const client = makeFence(
      async () => { submitCount += 1; throw new Error('socket hang up'); },
      readFetch as typeof fetch,
    );
    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-lost-mismatch' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(submitCount).toBe(1);
    const rec = await client.reconcileIntent('inv:lost-mismatch');
    expect(rec.state).toBe('Ambiguous');
    expect(submitCount).toBe(1);
  });

  it('D3.1.1: Signed record with unknown tx finality stays Ambiguous', async () => {
    const ctx = prepareIntentCtx('inv:lost-unknown', 'req-lost-unknown');
    const localTx = buildUnsignedEvmTx(SPEND_ARGS);
    const readFetch = makeReadFetch({
      requestRecord: {
        id: 1,
        client_request_id: 'req-lost-unknown',
        agent_id: 'agent.testnet',
        destination: SPEND_ARGS.destination,
        amount: SPEND_ARGS.amount,
        max_fee: (BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        reserved: (BigInt(SPEND_ARGS.amount) + BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        evm_nonce: SPEND_ARGS.nonce,
        status: 'Signed',
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      },
      // No tx_status handlers: default {} result => no observed finality.
    });
    let submitCount = 0;
    const client = makeFence(
      async () => { submitCount += 1; throw new Error('socket hang up'); },
      readFetch as typeof fetch,
    );
    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-lost-unknown' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(submitCount).toBe(1);
    const rec = await client.reconcileIntent('inv:lost-unknown');
    expect(rec.state).toBe('Ambiguous');
    expect(submitCount).toBe(1);
  });

  it('F04: reconciles Blocked tx without contract record to FinalizedBlocked with zero resubmission', async () => {
    let submitCount = 0;
    const ctx = prepareIntentCtx('inv:rec-blocked', 'req-rec-blocked');
    const blockedVal = Buffer.from(JSON.stringify({ decision: 'Blocked', reason: 'paused' })).toString('base64');
    const readFetch = makeReadFetch({
      requestRecord: null,
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: blockedVal } } }), { status: 200 }),
        'https://rpc2.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: blockedVal } } }), { status: 200 }),
      },
    });
    const client = makeFence(async () => {
      submitCount += 1;
      return new Response('503', { status: 503 });
    }, readFetch as typeof fetch);

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-rec-blocked' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    const rec = await client.reconcileIntent('inv:rec-blocked');
    expect(rec.state).toBe('FinalizedBlocked');
    expect(rec.contractDecision).toBe('Blocked');
    expect(rec.contractStatus).toBeNull();
    expect(submitCount).toBe(1);
  });

  it('F04: stays Ambiguous when NEAR receipt failed but contract record exists (SigningAmbiguous)', async () => {
    let submitCount = 0;
    const ctx = prepareIntentCtx('inv:fail-with-rec', 'req-fail-with-rec');
    const readFetch = makeReadFetch({
      requestRecord: { id: 9, client_request_id: 'req-fail-with-rec', status: 'SigningAmbiguous' },
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { Failure: { ActionError: {} } } } }), { status: 200 }),
        'https://rpc2.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { Failure: { ActionError: {} } } } }), { status: 200 }),
      },
    });
    const client = makeFence(async () => {
      submitCount += 1;
      return new Response('503', { status: 503 });
    }, readFetch as typeof fetch);

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-fail-with-rec' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    const rec = await client.reconcileIntent('inv:fail-with-rec');
    expect(rec.state).toBe('Ambiguous');
    expect(rec.contractStatus).toBe('SigningAmbiguous');
    expect(submitCount).toBe(1);
  });

  it('F04: reconciles definitive NEAR tx failure with no contract record to FinalizedFailure (attempts preserved)', async () => {
    let submitCount = 0;
    const ctx = prepareIntentCtx('inv:rec-fail', 'req-rec-fail');
    const readFetch = makeReadFetch({
      requestRecord: null,
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { Failure: { ActionError: {} } } } }), { status: 200 }),
        'https://rpc2.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { Failure: { ActionError: {} } } } }), { status: 200 }),
      },
    });
    const client = makeFence(async () => {
      submitCount += 1;
      return new Response('503', { status: 503 });
    }, readFetch as typeof fetch);

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-rec-fail' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    const rec = await client.reconcileIntent('inv:rec-fail');
    expect(rec.state).toBe('FinalizedFailure');
    expect(submitCount).toBe(1);
    expect(store.getAttempts(ctx.scopeKey)).toHaveLength(1);
  });

  it('F04: stays Ambiguous on conflicting decoded Blocked vs contract Signed evidence', async () => {
    const ctx = prepareIntentCtx('inv:conflict', 'req-conflict');
    const blockedVal = Buffer.from(JSON.stringify({ decision: 'Blocked', reason: 'weird' })).toString('base64');
    const readFetch = makeReadFetch({
      requestRecord: { id: 10, client_request_id: 'req-conflict', status: 'Signed' },
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: blockedVal } } }), { status: 200 }),
      },
    });
    const client = makeFence(async () => new Response('503', { status: 503 }), readFetch as typeof fetch);
    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-conflict' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    const rec = await client.reconcileIntent('inv:conflict');
    expect(rec.state).toBe('Ambiguous');
    expect(rec.summary).toContain('Conflicting evidence');
  });

  it('F04: stays Ambiguous when NEAR tx succeeded but contract record is missing (never implies signing)', async () => {
    const ctx = prepareIntentCtx('inv:succ-missing', 'req-succ-missing');
    const readFetch = makeReadFetch({
      requestRecord: null,
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: '' } } }),
            { status: 200 },
          ),
      },
    });
    const client = makeFence(async () => new Response('503', { status: 503 }), readFetch as typeof fetch);
    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-succ-missing' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });

    const rec = await client.reconcileIntent('inv:succ-missing');
    expect(rec.state).toBe('Ambiguous');
    expect(rec.contractStatus).toBeNull();
  });

  it('detects RPC endpoint disagreement during reconcileIntent and stays Ambiguous', async () => {
    const ctx = prepareIntentCtx('inv:disagree', 'req-disagree');
    const readFetch = makeReadFetch({
      requestRecord: null,
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: '' } } }),
            { status: 200 },
          ),
        'https://rpc2.test': async () =>
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { Failure: { ActionError: {} } } } }),
            { status: 200 },
          ),
      },
    });
    const client = makeFence(
      async () => new Response('503', { status: 503 }),
      readFetch as typeof fetch,
    );

    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-disagree' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });

    const rec = await client.reconcileIntent('inv:disagree');
    expect(rec.state).toBe('Ambiguous');
    expect(rec.rpcDisagreement).toBe(true);
    expect(rec.nearFinality).toBe('disagreement');
  });

  it('does not allow retry when tx status is unknown and contract request record is missing', async () => {
    const ctx = prepareIntentCtx('inv:missing', 'req-missing');
    const client = makeFence(async () => new Response('503', { status: 503 }));
    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-missing' }, ctx),
    ).rejects.toMatchObject({ code: 'NETWORK' });

    const rec = await client.reconcileIntent('inv:missing');
    expect(rec.state).toBe('Ambiguous');
    expect(rec.summary).toContain('missing record alone never proves failure');
  });

  it('D3.1.2: legacy attempt without local payload evidence cannot finalize even when RPC+contract agree', async () => {
    const localTx = buildUnsignedEvmTx(SPEND_ARGS);
    const { record } = store.createOrLoadPrepared({
      network: 'testnet',
      contractAccount: 'contract.testnet',
      agentAccount: 'agent.testnet',
      intentId: 'inv:legacy-ev',
      clientRequestId: 'req-legacy-ev',
      destination: SPEND_ARGS.destination,
      amountWei: SPEND_ARGS.amount,
      chainId: 11155111,
    });
    const acq = store.acquireExecutionLock({
      scopeKey: record.scopeKey,
      expectedVersion: record.version,
      lockScopes: [TEST_EVM_SENDER_SCOPE, TEST_NEAR_KEY_SCOPE],
      evmSenderScope: TEST_EVM_SENDER_SCOPE,
      nearKeyScope: TEST_NEAR_KEY_SCOPE,
    });
    const signed = store.markSignedLocal({
      scopeKey: record.scopeKey,
      expectedVersion: acq.record.version,
      ownerToken: acq.ownerToken,
      evmNonce: SPEND_ARGS.nonce,
      maxFeePerGas: SPEND_ARGS.max_fee_per_gas,
      maxPriorityFeePerGas: SPEND_ARGS.max_priority_fee_per_gas,
      gasLimit: SPEND_ARGS.gas_limit,
      paramsHash: buildIntentParamsHash({
        destination: SPEND_ARGS.destination,
        amountWei: SPEND_ARGS.amount,
        chainId: 11155111,
      }),
      // legacy: no payloadHash/unsignedTx
      nearPublicKey: TEST_FCK_PUBLIC_KEY,
      nearAccessKeyNonce: '42',
      nearTxHash: 'tx-legacy-ev',
      nearKeyScope: TEST_NEAR_KEY_SCOPE,
    });
    store.markSubmitting({
      scopeKey: record.scopeKey,
      expectedVersion: signed.record.version,
      ownerToken: acq.ownerToken,
      attemptId: signed.attempt.attemptId,
    });
    const allowedValue = Buffer.from(
      JSON.stringify({
        decision: 'Allowed',
        reason: null,
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      }),
    ).toString('base64');
    const readFetch = makeReadFetch({
      requestRecord: {
        id: 1,
        client_request_id: 'req-legacy-ev',
        agent_id: 'agent.testnet',
        destination: SPEND_ARGS.destination,
        amount: SPEND_ARGS.amount,
        max_fee: (BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        reserved: (BigInt(SPEND_ARGS.amount) + BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        evm_nonce: SPEND_ARGS.nonce,
        status: 'Signed',
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      },
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }), { status: 200 }),
        'https://rpc2.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }), { status: 200 }),
      },
    });
    let submitCount = 0;
    const client = makeFence(
      async () => { submitCount += 1; throw new Error('must not submit'); },
      readFetch as typeof fetch,
    );
    const rec = await client.reconcileIntent('inv:legacy-ev');
    expect(rec.state).toBe('Ambiguous');
    expect(submitCount).toBe(0);
  });

  it('D3.1.2: mismatched persisted local evidence cannot finalize despite matching RPC+contract', async () => {
    const ctx = prepareIntentCtx('inv:ev-mismatch', 'req-ev-mismatch');
    const badCtx = { ...ctx, payloadHash: 'ff'.repeat(32), unsignedTx: '0x02ffff' };
    const localTx = buildUnsignedEvmTx(SPEND_ARGS);
    const allowedValue = Buffer.from(
      JSON.stringify({
        decision: 'Allowed',
        reason: null,
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      }),
    ).toString('base64');
    const readFetch = makeReadFetch({
      requestRecord: {
        id: 1,
        client_request_id: 'req-ev-mismatch',
        agent_id: 'agent.testnet',
        destination: SPEND_ARGS.destination,
        amount: SPEND_ARGS.amount,
        max_fee: (BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        reserved: (BigInt(SPEND_ARGS.amount) + BigInt(SPEND_ARGS.max_fee_per_gas) * 21000n).toString(),
        evm_nonce: SPEND_ARGS.nonce,
        status: 'Signed',
        payload_hash: localTx.payloadHash,
        unsigned_tx: localTx.unsignedTx.slice(2),
      },
      txStatusByUrl: {
        'https://rpc1.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }), { status: 200 }),
        'https://rpc2.test': async () =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: { SuccessValue: allowedValue } } }), { status: 200 }),
      },
    });
    let submitCount = 0;
    const client = makeFence(
      async () => { submitCount += 1; throw new Error('socket hang up'); },
      readFetch as typeof fetch,
    );
    await expect(
      (client as any).requestSpendRpc({ ...SPEND_ARGS, client_request_id: 'req-ev-mismatch' }, badCtx),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(submitCount).toBe(1);
    const rec = await client.reconcileIntent('inv:ev-mismatch');
    expect(rec.state).toBe('Ambiguous');
    expect(submitCount).toBe(1);
  });
});
