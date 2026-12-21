-- Genuine schema v2 fixture: PAYMENT_INTENT_SCHEMA_SQL verbatim from
-- checkpoint 85ac67cf84d9478e3f62f73202af7a016225da1d (SCHEMA_VERSION = 2).
-- payment_attempts intentionally has NO payload_hash / unsigned_tx columns.
CREATE TABLE IF NOT EXISTS payment_intents (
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
    'FinalizedSigned',
    'FinalizedBlocked',
    'FinalizedFailure'
  )),
  version INTEGER NOT NULL DEFAULT 0,
  owner_token TEXT,
  near_key_scope TEXT,
  evm_sender_scope TEXT,
  near_public_key TEXT,
  near_access_key_nonce TEXT,
  near_tx_hash TEXT,
  contract_decision TEXT CHECK (contract_decision IS NULL OR contract_decision IN ('Allowed','Blocked')),
  contract_status TEXT CHECK (contract_status IS NULL OR contract_status IN ('Signing','Signed','SigningAmbiguous')),
  near_finality TEXT CHECK (near_finality IS NULL OR near_finality IN ('pending','succeeded','failed','unknown')),
  receipt_summary TEXT,
  evm_settlement TEXT NOT NULL DEFAULT 'unverified' CHECK (evm_settlement = 'unverified'),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (network, contract_account, agent_account, intent_id),
  UNIQUE (network, contract_account, agent_account, client_request_id)
);

CREATE TABLE IF NOT EXISTS payment_attempts (
  attempt_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  near_tx_hash TEXT NOT NULL UNIQUE,
  near_access_key_nonce TEXT NOT NULL,
  near_public_key TEXT NOT NULL,
  near_finality TEXT NOT NULL CHECK (near_finality IN ('pending','succeeded','failed','unknown')),
  receipt_summary TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN (
    'signed_local',
    'submitting',
    'ambiguous',
    'tx_failed',
    'tx_succeeded_blocked',
    'tx_succeeded_allowed',
    'tx_succeeded_unknown'
  )),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (scope_key, attempt_number)
);

CREATE TABLE IF NOT EXISTS execution_locks (
  lock_scope TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  owner_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','ambiguous')),
  acquired_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS near_key_nonces (
  key_scope TEXT PRIMARY KEY,
  last_allocated_nonce TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

PRAGMA user_version = 2;
