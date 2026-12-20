-- Synthetic Phase 3B (v1) SQLite schema and test fixture for migration verification.
-- Contains ZERO real accounts, credentials, private keys, RPC responses, or signed payloads.

CREATE TABLE payment_intents (
  scope_key TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  contract_account TEXT NOT NULL,
  agent_account TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  amount_wei TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  evm_nonce INTEGER,
  max_fee_per_gas TEXT,
  max_priority_fee_per_gas TEXT,
  gas_limit INTEGER,
  intent_params_hash TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'Prepared',
    'SignedLocal',
    'Submitting',
    'Ambiguous',
    'FinalizedSuccess',
    'FinalizedFailure'
  )),
  near_public_key TEXT,
  near_access_key_nonce TEXT,
  near_tx_hash TEXT,
  contract_status TEXT CHECK (contract_status IS NULL OR contract_status IN ('Signing','Signed','SigningAmbiguous')),
  near_finality TEXT CHECK (near_finality IS NULL OR near_finality IN ('pending','succeeded','failed','unknown')),
  evm_settlement TEXT NOT NULL DEFAULT 'unverified' CHECK (evm_settlement = 'unverified'),
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (network, contract_account, agent_account, intent_id),
  UNIQUE (network, contract_account, agent_account, client_request_id)
);

CREATE TABLE near_key_nonces (
  key_scope TEXT PRIMARY KEY,
  last_allocated_nonce TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO payment_intents (
  scope_key, network, contract_account, agent_account, intent_id,
  client_request_id, destination, amount_wei, chain_id,
  evm_nonce, max_fee_per_gas, max_priority_fee_per_gas, gas_limit,
  intent_params_hash, params_hash, state, near_public_key,
  near_access_key_nonce, near_tx_hash, contract_status, near_finality,
  evm_settlement, last_error, created_at_ms, updated_at_ms
) VALUES
  (
    'testnet|contract.testnet|agent.testnet|legacy:submitting',
    'testnet', 'contract.testnet', 'agent.testnet', 'legacy:submitting',
    'req-legacy-submitting', 'evm:0x1111111111111111111111111111111111111111', '100', 11155111,
    0, '1000', '100', 21000,
    'hash-sub-1', 'hash-sub-1', 'Submitting', 'ed25519:SYNTHETIC_FIXTURE_KEY',
    '97', 'SYNTHETIC_TX_HASH_SUBMITTING', NULL, 'pending',
    'unverified', NULL, 1000, 1500
  ),
  (
    'testnet|contract.testnet|agent.testnet|legacy:ambiguous',
    'testnet', 'contract.testnet', 'agent.testnet', 'legacy:ambiguous',
    'req-legacy-ambiguous', 'evm:0x1111111111111111111111111111111111111111', '200', 11155111,
    1, '1000', '100', 21000,
    'hash-amb-1', 'hash-amb-1', 'Ambiguous', 'ed25519:SYNTHETIC_FIXTURE_KEY',
    '98', 'SYNTHETIC_TX_HASH_AMBIGUOUS', 'SigningAmbiguous', 'unknown',
    'unverified', 'timeout', 2000, 2500
  ),
  (
    'testnet|contract.testnet|agent.testnet|legacy:success',
    'testnet', 'contract.testnet', 'agent.testnet', 'legacy:success',
    'req-legacy-success', 'evm:0x1111111111111111111111111111111111111111', '300', 11155111,
    2, '1000', '100', 21000,
    'hash-suc-1', 'hash-suc-1', 'FinalizedSuccess', 'ed25519:SYNTHETIC_FIXTURE_KEY',
    '99', 'SYNTHETIC_TX_HASH_SUCCESS', 'Signed', 'succeeded',
    'unverified', NULL, 3000, 3500
  ),
  (
    'testnet|contract.testnet|agent.testnet|legacy:failure',
    'testnet', 'contract.testnet', 'agent.testnet', 'legacy:failure',
    'req-legacy-failure', 'evm:0x1111111111111111111111111111111111111111', '400', 11155111,
    3, '1000', '100', 21000,
    'hash-fail-1', 'hash-fail-1', 'FinalizedFailure', 'ed25519:SYNTHETIC_FIXTURE_KEY',
    '100', 'SYNTHETIC_TX_HASH_FAILURE', NULL, 'failed',
    'unverified', 'tx failed', 4000, 4500
  ),
  (
    'testnet|contract.testnet|agent.testnet|legacy:success-incomplete',
    'testnet', 'contract.testnet', 'agent.testnet', 'legacy:success-incomplete',
    'req-legacy-success-inc', 'evm:0x1111111111111111111111111111111111111111', '500', 11155111,
    4, '1000', '100', 21000,
    'hash-inc-1', 'hash-inc-1', 'FinalizedSuccess', 'ed25519:SYNTHETIC_FIXTURE_KEY',
    '101', 'SYNTHETIC_TX_HASH_SUCCESS_INC', NULL, 'succeeded',
    'unverified', NULL, 5000, 5500
  ),
  (
    'testnet|contract.testnet|agent.testnet|legacy:success-contradictory',
    'testnet', 'contract.testnet', 'agent.testnet', 'legacy:success-contradictory',
    'req-legacy-success-contra', 'evm:0x1111111111111111111111111111111111111111', '600', 11155111,
    5, '1000', '100', 21000,
    'hash-contra-1', 'hash-contra-1', 'FinalizedSuccess', 'ed25519:SYNTHETIC_FIXTURE_KEY',
    '102', 'SYNTHETIC_TX_HASH_SUCCESS_CONTRA', 'Signed', 'failed',
    'unverified', NULL, 6000, 6500
  );

INSERT INTO near_key_nonces (key_scope, last_allocated_nonce, updated_at_ms)
VALUES ('testnet|agent.testnet|ed25519:SYNTHETIC_FIXTURE_KEY', '102', 6500);

PRAGMA user_version = 1;
