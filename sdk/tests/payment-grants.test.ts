// Offline tests for Phase 3B.1 F01 structured host/operator payment grants.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentFence,
  SqlitePaymentIntentStore,
  loadPaymentGrantRegistryFile,
  parsePaymentGrantRegistry,
  validatePaymentGrant,
  verifyPaymentAgainstGrant,
  buildUnsignedEvmTx,
} from '../src/index.js';

const DEST = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const DERIVED = '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57' as const;

const VALID_GRANT = {
  intent_id: 'invoice:1042',
  network: 'testnet',
  contract_account: 'contract.testnet',
  agent_account: 'agent.testnet',
  destination: DEST,
  amount_wei: '1000000000000000',
  chain_id: 11155111,
  max_fee_wei: '50000000000000',
};

describe('F01 structured payment grants', () => {
  it('validates all required fields and rejects ID-only arrays, missing max_fee_wei, and duplicates', () => {
    const g = validatePaymentGrant(VALID_GRANT);
    expect(g.destination).toBe(`evm:${DEST.toLowerCase()}`);
    expect(g.max_fee_wei).toBe('50000000000000');

    expect(() => parsePaymentGrantRegistry(['invoice:1042'])).toThrowError(/ID-only strings are rejected/);
    const { max_fee_wei: _, ...noFee } = VALID_GRANT;
    void _;
    expect(() => validatePaymentGrant(noFee)).toThrowError(/max_fee_wei/);
    expect(() => validatePaymentGrant({ ...VALID_GRANT, amount_wei: 1000 })).toThrowError(/string/);
    expect(() => validatePaymentGrant({ ...VALID_GRANT, max_fee_wei: '0' })).toThrowError(/positive decimal/);
    expect(() => parsePaymentGrantRegistry([VALID_GRANT, VALID_GRANT])).toThrowError(/duplicate or conflicting/);
  });

  it('rejects mismatched destination, amount, fee, chain, network, contract, agent, and intent_id', () => {
    const g = validatePaymentGrant(VALID_GRANT);
    const base = {
      intentId: 'invoice:1042',
      network: 'testnet',
      contractAccount: 'contract.testnet',
      agentAccount: 'agent.testnet',
      destination: DEST,
      amountWei: 1000000000000000n,
      chainId: 11155111,
      maxFeeWei: 21000000000000n,
    };
    expect(() => verifyPaymentAgainstGrant(g, base)).not.toThrow();
    expect(() => verifyPaymentAgainstGrant(g, { ...base, destination: OTHER })).toThrowError(/destination/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, amountWei: 2000n })).toThrowError(/amount_wei/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, maxFeeWei: 50000000000001n })).toThrowError(/max_fee_wei/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, chainId: 1 })).toThrowError(/chain_id/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, network: 'mainnet' })).toThrowError(/network/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, contractAccount: 'other.testnet' })).toThrowError(/contract_account/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, agentAccount: 'other-agent.testnet' })).toThrowError(/agent_account/);
    expect(() => verifyPaymentAgainstGrant(g, { ...base, intentId: 'invoice:9999' })).toThrowError(/intent_id/);
  });

  it('enforces grants at the shared AgentFence.pay() boundary BEFORE nonce selection or signing', async () => {
    const registry = parsePaymentGrantRegistry([VALID_GRANT]);
    let nonceCalls = 0;
    let signCalls = 0;
    const spendArgs = {
      destination: `evm:${DEST}`,
      amount: VALID_GRANT.amount_wei,
      nonce: 0,
      max_fee_per_gas: '1000000000',
      max_priority_fee_per_gas: '100000000',
      gas_limit: 21000,
      client_request_id: 'req-grant-1',
    };
    const localTx = buildUnsignedEvmTx(spendArgs);
    const client = new AgentFence({
      network: 'testnet',
      contractAccount: 'contract.testnet',
      agentAccount: 'agent.testnet',
      agentKey: 'ed25519:dummy',
      intentStore: new SqlitePaymentIntentStore(
        join(mkdtempSync(join(tmpdir(), 'agentfence-grants-')), 'intents.sqlite'),
      ),
      grantRegistry: registry,
      requireGrant: true,
    });
    const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
    Object.assign(deps, {
      deriveEvmAddress: async () => ({ address: DERIVED, path: 'p', publicKey: 'pk' }),
      getNonceAndFees: async () => {
        nonceCalls += 1;
        return {
          nonce: 0,
          // 3 gwei * 21,000 = 63,000,000,000,000 > grant max_fee_wei (50,000,000,000,000)!
          max_fee_per_gas: 3_000_000_000n,
          max_priority_fee_per_gas: 100_000_000n,
        };
      },
      nearCallView: async (m: string) =>
        m === 'preview_payload' ? localTx.payloadHash : m === 'get_next_nonce' ? 0 : null,
      nearRequestSpend: async () => {
        signCalls += 1;
        return { decision: 'Blocked', reason: 'test', signature: null, payload_hash: null, unsigned_tx: null };
      },
    });

    // Hijacked destination using approved intent_id => rejected BEFORE nonce selection!
    await expect(
      client.pay({
        to: OTHER,
        amountWei: BigInt(VALID_GRANT.amount_wei),
        intentId: 'invoice:1042',
        clientRequestId: 'req-grant-hijack',
      }),
    ).rejects.toMatchObject({ code: 'CONFIG', message: expect.stringContaining('destination') });
    expect(nonceCalls).toBe(0);
    expect(signCalls).toBe(0);

    // Fee exceeding grant max_fee_wei => rejected BEFORE signing!
    await expect(
      client.pay({
        to: DEST,
        amountWei: BigInt(VALID_GRANT.amount_wei),
        intentId: 'invoice:1042',
        clientRequestId: 'req-grant-fee',
      }),
    ).rejects.toMatchObject({ code: 'FEE_CAP', message: expect.stringContaining('max_fee_wei') });
    expect(signCalls).toBe(0);
  });

  it('reloads grantRegistryFile on every pay() call, enforces malformed/removed files, and freezes snapshot mid-execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentfence-grants-'));
    const regPath = join(dir, 'secret-grants-file.json');
    try {
      // Malformed registry file fails closed with path redacted.
      writeFileSync(regPath, '{not-json');
      let errMsg = '';
      try {
        loadPaymentGrantRegistryFile(regPath);
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      expect(errMsg).toContain('failed to read or parse');
      expect(errMsg).not.toContain('secret-grants-file.json');

      // Write valid grant with max_fee_wei = 50_000_000_000_000 (2.38 gwei * 21000).
      writeFileSync(regPath, JSON.stringify([VALID_GRANT]));
      let signCalls = 0;
      const client = new AgentFence({
        network: 'testnet',
        contractAccount: 'contract.testnet',
        agentAccount: 'agent.testnet',
        agentKey: 'ed25519:dummy',
        intentStore: new SqlitePaymentIntentStore(
        join(mkdtempSync(join(tmpdir(), 'agentfence-grants-')), 'intents.sqlite'),
      ),
        grantRegistryFile: regPath,
        requireGrant: true,
      });
      const deps = (client as unknown as { deps: Record<string, unknown> }).deps;
      Object.assign(deps, {
        deriveEvmAddress: async () => ({ address: DERIVED, path: 'p', publicKey: 'pk' }),
        getNonceAndFees: async () => {
          // Mutate file mid-flight to raise max_fee_wei — in-flight execution MUST keep its frozen initial snapshot!
          writeFileSync(
            regPath,
            JSON.stringify([{ ...VALID_GRANT, max_fee_wei: '999999999999999999' }]),
          );
          return {
            nonce: 0,
            // 3 gwei * 21000 = 63_000_000_000_000 > original snapshot 50_000_000_000_000!
            max_fee_per_gas: 3_000_000_000n,
            max_priority_fee_per_gas: 100_000_000n,
          };
        },
        nearCallView: async (m: string) => (m === 'get_next_nonce' ? 0 : null),
        nearRequestSpend: async () => {
          signCalls += 1;
          return { decision: 'Blocked', reason: 'test', signature: null, payload_hash: null, unsigned_tx: null };
        },
      });

      // Call #1 MUST reject against original frozen snapshot (50e12), NOT the mid-flight mutated file!
      await expect(
        client.pay({
          to: DEST,
          amountWei: BigInt(VALID_GRANT.amount_wei),
          intentId: 'invoice:1042',
          clientRequestId: 'req-snap-1',
        }),
      ).rejects.toMatchObject({ code: 'FEE_CAP', message: expect.stringContaining('max_fee_wei') });
      expect(signCalls).toBe(0);

      // Call #2 modifies amount in file -> reloaded immediately and rejects mismatched amount!
      writeFileSync(
        regPath,
        JSON.stringify([{ ...VALID_GRANT, amount_wei: '1' }]),
      );
      await expect(
        client.pay({
          to: DEST,
          amountWei: BigInt(VALID_GRANT.amount_wei),
          intentId: 'invoice:1042',
          clientRequestId: 'req-snap-2',
        }),
      ).rejects.toMatchObject({ code: 'CONFIG', message: expect.stringContaining('amount_wei') });

      // Call #3 removes registry file -> reloaded immediately and fails closed!
      unlinkSync(regPath);
      await expect(
        client.pay({
          to: DEST,
          amountWei: BigInt(VALID_GRANT.amount_wei),
          intentId: 'invoice:1042',
          clientRequestId: 'req-snap-3',
        }),
      ).rejects.toMatchObject({ code: 'CONFIG', message: expect.stringContaining('failed to read') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
