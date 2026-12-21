// Genuine cryptographic integration tests (D2-A.1).
//
// Unlike client.test.ts (mocked control flow), these tests use the REAL
// attachSignature / recoverSigner implementations with a synthetic, deterministic
// secp256k1 private key. Only network seams (NEAR views, derive, nonce/fees,
// MPC request, and broadcast) are mocked. Nothing is broadcast.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount, sign } from 'viem/accounts';
import {
  AgentFence,
  SqlitePaymentIntentStore,
  attachSignature,
  buildUnsignedEvmTx,
  recoverSigner,
  type SpendContractArgs,
  type SpendContractResult,
} from '../src/index.js';

// Synthetic test-only key material. NEVER a production credential.
const TEST_PRIVATE_KEY =
  '0x1111111111111111111111111111111111111111111111111111111111111111' as const;
const EXPECTED_ADDRESS = privateKeyToAccount(TEST_PRIVATE_KEY).address;
const OTHER_ADDRESS = '0x2222222222222222222222222222222222222222' as const;

const SPEND_ARGS: SpendContractArgs = {
  destination: 'evm:0x1111111111111111111111111111111111111111',
  amount: '50',
  nonce: 0,
  max_fee_per_gas: '1000000000',
  max_priority_fee_per_gas: '100000000',
  gas_limit: 21000,
  client_request_id: 'crypto-test-0',
};

async function genuineResultFor(args: SpendContractArgs): Promise<SpendContractResult> {
  const localTx = buildUnsignedEvmTx(args);
  const sig = await sign({
    hash: (`0x${localTx.payloadHash}`) as `0x${string}`,
    privateKey: TEST_PRIVATE_KEY,
  });
  // Convert a viem ECDSA signature over the raw payload hash into the MPC
  // flat shape the SDK consumes.
  // big_r compression: prefix (02/03 from yParity) + x coordinate (= r).
  const yParity = typeof sig.yParity === 'number' ? sig.yParity : (sig.v === 28n ? 1 : 0);
  return {
    decision: 'Allowed',
    reason: null,
    signature: {
      big_r: {
        affine_point: `${yParity === 1 ? '03' : '02'}${sig.r.slice(2)}`,
      },
      s: { scalar: sig.s.slice(2) },
      recovery_id: yParity,
    },
    payload_hash: localTx.payloadHash,
    unsigned_tx: localTx.unsignedTx.slice(2),
  };
}

function makeCryptoClient() {
  const client = new AgentFence({
    network: 'testnet',
    contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
    agentAccount: 'agentfence-agent-9a9635f2.testnet',
    agentKey: 'ed25519:dummy',
    intentStore: new SqlitePaymentIntentStore(
      join(mkdtempSync(join(tmpdir(), 'agentfence-crypto-')), 'intents.sqlite'),
    ),
  });
  const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
  return { client, deps };
}

describe('genuine cryptographic verification (real attach/recover)', () => {
  it('attachSignature + recoverSigner recovers the synthetic signer', async () => {
    const result = await genuineResultFor(SPEND_ARGS);
    const attached = attachSignature(result, SPEND_ARGS);
    const recovered = await recoverSigner(result.payload_hash!, attached);
    expect(recovered.toLowerCase()).toBe(EXPECTED_ADDRESS.toLowerCase());
    expect(attached.signedTx).toMatch(/^0x02/);
  });

  it('signature for a different payload does not recover to the expected signer', async () => {
    const otherArgs: SpendContractArgs = { ...SPEND_ARGS, amount: '51' };
    const result = await genuineResultFor(otherArgs);
    // Force the result to claim the intended payload hash / unsigned tx.
    const localTx = buildUnsignedEvmTx(SPEND_ARGS);
    const forged: SpendContractResult = {
      ...result,
      payload_hash: localTx.payloadHash,
      unsigned_tx: localTx.unsignedTx.slice(2),
    };
    const attached = attachSignature(forged, SPEND_ARGS);
    const recovered = await recoverSigner(localTx.payloadHash, attached);
    expect(recovered.toLowerCase()).not.toBe(EXPECTED_ADDRESS.toLowerCase());
  });

  it('pay() verifies genuine signature and is broadcast-eligible', async () => {
    const { client, deps } = makeCryptoClient();
    const broadcastSepolia = vi.fn(async () => ({
      hash: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd' as `0x${string}`,
      status: 'success',
      blockNumber: 7n,
    }));

    deps.deriveEvmAddress = async () => ({
      address: EXPECTED_ADDRESS,
      path: 'evm-sepolia-agentfence-agent-9a9635f2.testnet',
      publicKey: '04abc',
    });
    deps.getNonceAndFees = async () => ({
      nonce: 0,
      max_fee_per_gas: 1_000_000_000n,
      max_priority_fee_per_gas: 100_000_000n,
    });
    deps.nearCallView = async (method: string) => {
      if (method === 'preview_payload') return buildUnsignedEvmTx(SPEND_ARGS).payloadHash;
      if (method === 'get_next_nonce') return 0;
      return null; // get_request_by_client_id: no prior record
    };
    deps.nearRequestSpend = async () => genuineResultFor(SPEND_ARGS);
    deps.broadcastSepolia = broadcastSepolia;
    // NOTE: attachSignature / recoverSigner intentionally NOT overridden.

    const result = await client.pay({
      to: '0x1111111111111111111111111111111111111111',
      amountWei: 50n,
      clientRequestId: 'crypto-test-0',
      intentId: 'crypto-intent-0',
      broadcast: true,
    });

    expect(result.decision).toBe('Allowed');
    expect(result.signedTx).toMatch(/^0x02/);
    expect(broadcastSepolia).toHaveBeenCalledTimes(1);
    expect(result.txHash).toBe('0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd');
  });

  it('pay() rejects a signature that recovers to a different signer and never broadcasts', async () => {
    const { client, deps } = makeCryptoClient();
    const broadcastSepolia = vi.fn(async () => ({
      hash: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd' as `0x${string}`,
      status: 'success',
      blockNumber: 7n,
    }));

    deps.deriveEvmAddress = async () => ({
      address: OTHER_ADDRESS, // expected address differs from genuine signer
      path: 'evm-sepolia-agentfence-agent-9a9635f2.testnet',
      publicKey: '04abc',
    });
    deps.getNonceAndFees = async () => ({
      nonce: 0,
      max_fee_per_gas: 1_000_000_000n,
      max_priority_fee_per_gas: 100_000_000n,
    });
    deps.nearCallView = async (method: string) => {
      if (method === 'preview_payload') return buildUnsignedEvmTx(SPEND_ARGS).payloadHash;
      if (method === 'get_next_nonce') return 0;
      return null;
    };
    deps.nearRequestSpend = async () => genuineResultFor(SPEND_ARGS);
    deps.broadcastSepolia = broadcastSepolia;

    await expect(
      client.pay({
        to: '0x1111111111111111111111111111111111111111',
        amountWei: 50n,
        clientRequestId: 'crypto-test-0',
      intentId: 'crypto-intent-0',
        broadcast: true,
      }),
    ).rejects.toMatchObject({ code: 'SIGNER_MISMATCH' });
    expect(broadcastSepolia).not.toHaveBeenCalled();
  });

  it('attachSignature defensively rejects malformed signature fields', async () => {
    const result = await genuineResultFor(SPEND_ARGS);
    expect(() =>
      attachSignature(
        {
          ...result,
          signature: {
            big_r: { affine_point: 'zz-not-hex' },
            s: { scalar: '12' },
            recovery_id: 0,
          },
        },
        SPEND_ARGS,
      ),
    ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));

    expect(() =>
      attachSignature(
        {
          ...result,
          signature: {
            big_r: { affine_point: '02' + 'aa'.repeat(32) },
            s: { scalar: '' },
            recovery_id: 0,
          },
        },
        SPEND_ARGS,
      ),
    ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
  });

  it('attachSignature defensively rejects out-of-range recovery_id', async () => {
    const result = await genuineResultFor(SPEND_ARGS);
    expect(() =>
      attachSignature(
        {
          ...result,
          signature: {
            ...result.signature!,
            recovery_id: 2 as unknown as 0 | 1,
          },
        },
        SPEND_ARGS,
      ),
    ).toThrowError(expect.objectContaining({ code: 'SIGNATURE_MISSING' }));
  });
});
