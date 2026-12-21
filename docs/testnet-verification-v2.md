# AgentFence V2 — Live NEAR Testnet Verification Evidence (D4.2)

Sanitized evidence from the D4.2 live run against checkpoint
`d4bb30dc2558001c46e90a57f6106d7d9e518443`. No private keys, credentials,
secret environment variables, or reusable signed transaction bytes are
included. Ethereum settlement for this artifact: **NotBroadcast /
Unverified** (no Sepolia broadcast was performed or approved).

All gas/latency figures below are **single-sample measurements, not
statistical benchmarks**, and apply only to this artifact/deployment.

## 1. Artifact and deployment identity

- Local WASM: 649,382 bytes; SHA-256
  `BAC591F5F17CAF33625C36E4E8C22C9CC359E0C4936E8EA5D1D354859998B38F`;
  45 exported functions (+ `memory`).
- **Post-evidence dependency patch (Phase 3F.3-B):** lockfile-only updates
  produce a new artifact (658,894 bytes, SHA-256
  `3C9782B248763E5AC2B1ADC36A9DEFA32E6FFDDFADF239AEB0BBAB651B678C38`, same
  45 exported functions). That binary has **not** been deployed; its live
  testnet verification status is **UNVERIFIED**. All evidence below remains
  bound to the deployed `BAC591F5…` artifact and is preserved unchanged.
- Historical provenance (see SAF-10 in
  [`security-assessment-v2.md`](security-assessment-v2.md)):
  `53D0D716…` → `F53DF777…` original cause **unresolved** (C1 test-only
  changes excluded by baseline reproduction under identical tested build
  conditions; not conclusively version-explained), whereas
  `F53DF777…` → `BAC591F5…` is the expected production change from
  structural MPC signature validation. This run's evidence is bound only
  to `BAC591F5…`.
- Protocol version observed: **89**. MPC: `v1.signer-prod.testnet`
  (availability verified preflight).
- Fresh faucet-funded accounts (created for this run; not deleted):
  - Owner: `af42-owner-b0e2ec.testnet`
  - Agent: `af42-agent-b0e2ec.testnet`
  - Contract: `af42-contract-b0e2ec.testnet`
- Init: atomic deploy + `new(owner, mpc_account=v1.signer-prod.testnet,
  initial_delay_nanos=600000000000)` (10 minutes).

### Deployment anomaly (accurate classification)

The deploy CLI transaction `7FqcMTQYe4PCp4D3mibRDd8zHRR4mff69W6hLz2h8ho9`
(https://testnet.nearblocks.io/txns/7FqcMTQYe4PCp4D3mibRDd8zHRR4mff69W6hLz2h8ho9)
was reported by near-cli-rs as failed with a WebAssembly trap
(49.0 Tgas). **Independently afterward**, direct RPC evidence showed:
deployed code present with code_hash
`Da5Zhjk5GH1ujeduigFETiqRNFnzcQ6u4TdUN7CTzTLr`, fetched code digest
exactly matching the accepted artifact (above), and initialized state
correct (`get_owner`, `get_mpc_account`, `get_governance_status` with
`timelock_delay_nanos=600000000000`).

Classification: **verified deployment state, unresolved execution-report
anomaly.** Successful atomic deployment execution as reported by the CLI
was **not** cleanly proven, and the trap cause is **unresolved** — it is
not asserted to be merely a CLI bug, because finalized receipt evidence
sufficient to prove that explanation was not established in D4.2.

## 2. Governance timelock outcomes

Policy: per-tx limit `1000000000000000` wei (0.001 ETH), daily cap
`10000000000000000` wei (0.01 ETH); destination
`evm:0x1111111111111111111111111111111111111111`.

| Step | Transaction | Gas | Outcome |
|---|---|---|---|
| propose_register_agent (id 0) | `DeDVkDE2EmYDhgn29fbkh1ZzGvVYMvGCtUP75ehny1mf` | 3.0 Tgas | Pending, execute_after ≈ +600s |
| propose_add_destination (id 1) | `8wSQuSyyPn5mu23YfomAeiFDrUXgqG42jj8avHcz3mCL` | 3.1 Tgas | Pending |
| Early execute_proposal(0) | `9cnuheLT7zEfzU4ZmCzJ1Y2aerkQYjYPi32cVMMLQHAW` | 2.4 Tgas | **Rejected** (timelock) |
| Execute proposal 0 after real 600s | `2xwBKFrA8qMB7od2uLoLe99iCmQFjD4anzvW2Skkg7y8` | 3.9 Tgas | Executed; policy verified |
| Execute proposal 1 (×2 attempts) | `xPuKdtScyH2ToQ6a7A5wZ6fHmeU8s5pkH1P6RUeZ6KM`, `X5WWA6YhJd8oqbN6QWrzHqAU6BZpzQJRpu3GCse73GY` | 2.5 Tgas each | **Rejected — stale snapshot** |
| propose_add_destination again (id 2) | `851xNKgyy7bJavsPAUpuZHJqab6UvaDgzqShCDmxdHnB` | 3.1 Tgas | Pending (policy version 1) |
| Execute proposal 2 after real 600s | `HyXNAEo9bXsxoUZx9Q3xYmNKtR8hRHC5TC2gcXKVKixv` | 3.3 Tgas | Executed; destination allowed |

Stale-proposal explanation (verified in source): executing
RegisterAgent bumps the agent policy version; proposal 1's snapshot
(agent_policy_version 0) no longer matches, so execution is invalidated
by design. A fresh proposal under the current version succeeded. No
timelock bypass or timestamp manipulation was used; real elapsed time.

Explorer prefix for all: https://testnet.nearblocks.io/txns/

## 3. Security control matrix (implementation → evidence)

Levels: **L** local unit · **P** property · **M** mocked integration ·
**G** genuine local crypto (viem, in-process) · **T** live testnet (D4.2).

| Control | Evidence |
|---|---|
| Replay protection (`client_request_id`, nonce claims, callback binding) | L/P contract tests; M SDK retry suites; T duplicate/negative flows (§5) |
| Fee-inclusive spending limits (amount + max_fee reserve) | L contract tests; T spent_today = amount + fee reserve (§5) |
| Destination allowlist | L; T timelocked add + `is_destination_allowed=true` |
| Guardian pause and revocation | L contract governance tests (no live guardian action in D4.2) |
| Governance timelocks | L timelock tests; T early-execution rejection + post-delay execution (§2) |
| Ownership transfer | L contract tests (not exercised live in D4.2) |
| Proposal version invalidation | L; T stale destination proposal rejected, re-proposal executed (§2) |
| MPC callback binding and idempotency | L/P incl. D4.1 boundary + duplicate-callback tests; T `on_sign Signed` (§5) |
| Structural signature validation (r,s, recovery) | L boundary tests; T live signature structurally valid (§6) |
| SDK cryptographic signer verification | G viem recovery tests; T independent recovery (§6) |
| Immutable transaction evidence (schema V3) | M/L SDK store tests incl. V2→V3 migration (D3.1.3) |
| Durable execution locks (dual, CAS) | M/L store + multi-process tests; T not directly observable on-chain |
| Zero-retry submission | M rpc-spend-retry suite |
| Crash recovery (Prepared, exact lock set) | L/M deterministic restart regressions (D3.2.1); no live crash test |
| Cross-chain nonce consistency | M D3.3/D3.3.1 suites; T nonce 0→1 advancement (§5) |
| Restricted FCK permissions | T on-chain key inspection + live negative probes (§4) |

## 4. Function-call key permission outcomes

- Creation tx: `HdZJaH4TMgTVpWoSevnYREe2iotY1KP4vm94hex5d4b8` (0.644 Tgas).
  Public key: `ed25519:8Us7Q1C86XosbZDFVtD4qpGqmVKFHZgZrEgd8ynDUGYb`
  (public only; private key stored solely in the local keychain dir).
- On-chain inspection (`view_access_key_list`): permission
  `FunctionCall{receiver: af42-contract-b0e2ec.testnet, method_names:
  ["request_spend"], allowance: 1000000000000000000000000}` (1 NEAR) —
  plus the account's pre-existing full-access key.
- Negative probes signed only with the FCK, all rejected by protocol
  access-key rules before inclusion (no transaction hashes), state
  unchanged (audit length remained 0):
  - `set_policy` → `MethodNameMismatch("set_policy")`
  - direct MPC `sign` → `ReceiverMismatch(ak_receiver=contract, tx_receiver=v1.signer-prod.testnet)`
  - `request_spend` with 0.1 NEAR deposit → `DepositWithFunctionCall`

## 5. Negative and positive signing outcomes

Derived Sepolia address (independent derivation): `0x10D5D3E972316433ccA65ac8cfd790EB32bdD400`
(balance 0; no broadcast).

- **Negative** (350 TGas prepaid, nonce 0, amount 100000000000000):
  tx `2TZmriK3jNqzfKdjsWcYEcCHi5SPZoeYrWrLSGonS6RR`
  → `Blocked / insufficient prepaid gas`; afterwards next_nonce 0,
  spent_today 0, pending_sign_count 0. Contract receipt 2.924 Tgas.
- **Positive** (400 TGas prepaid, nonce 0, same amount/fees 1 gwei /
  0.1 gwei, client_request_id `d42-pos-001`):
  tx `6hBPNvbKkevMAfNSszrun5Zs7gp7u1y56m8q8epoVMkU` → `Allowed` with MPC
  secp256k1 signature. Logs: contract `decision=Allowed`,
  MPC `sign:` for path `evm-sepolia-af42-agent-b0e2ec.testnet`,
  `refund 0.050 NEAR to af42-contract-b0e2ec.testnet`,
  callback `on_sign decision=Signed request_id=0 evm_nonce=0`.
  Afterwards: next_nonce **1**, spent_today **121000000000000**
  (amount 100000000000000 + fee reserve 21000000000000),
  pending_sign_count **0**, audit_len **2** (negative + positive entries).
  MPC deposit (0.050 NEAR, attached by the contract) refunded in full.
  No automatic retries were performed.

## 6. Independent cryptographic verification (local only)

Using viem (`scripts/evm` tooling patterns, run locally):

- Reconstructed unsigned EIP-1559 transaction is byte-identical to the
  contract's `unsigned_tx`.
- Recomputed keccak256 signing hash equals the contract `payload_hash`
  (`ee554864a3d153fccccbd6ea32198574195b2444fca39c86b9ffcc1aff1c33ea`).
- Signature structure valid: r,s ∈ [1, n−1], recovery_id = 1 (original s
  already low).
- Recovered signer == independently derived address above.

Signed transaction bytes are intentionally **not** reproduced here.
Ethereum settlement status: **NotBroadcast / Unverified**.

## 7. Actual gas, latency, and storage (single samples)

Allocated gas ≠ burnt gas. Receipt-level burnt gas (each receipt counted
once; `transaction_outcome.gas_burnt` is a subtotal and is not added again):

- Deployment: CLI-reported 49.0 Tgas for the anomalous tx (§1) — treat as
  reported, not as clean deploy+init cost.
- Governance: §2 table (2.4–3.9 Tgas per tx).
- Negative request: contract receipt 2.924 Tgas + 0.223 Tgas refund
  receipt ≈ **3.15 Tgas** receipt-chain total; wall-to-FINAL 3.74s.
- Positive request: initial contract receipt 4.848 Tgas; MPC receipts
  4.993 Tgas and 3.906 Tgas; `on_sign` callback receipt 2.190 Tgas; six
  0.223 Tgas receipts; **≈17.28 Tgas** receipt-chain total;
  wall-to-FINAL 9.99s (includes MPC round-trip and finality waits;
  callback latency is within this, not separately benchmarked).
- Attached deposit by agent: 0 NEAR. MPC deposit 0.050 NEAR refunded.
- Contract storage usage: 649,914 bytes after deployment →
  652,570 bytes after the signing flow (+2,656 bytes).
- Final balances ≈9.99 NEAR per fresh account (10 NEAR faucet each,
  minus gas/fees).

These are one-off smoke measurements on NEAR testnet
(protocol 89), **not statistical benchmarks**, and apply only to this
artifact and deployment.

## 8. Limitations of this evidence

- Deployment execution-report anomaly unresolved (§1); deployment *state*
  and code identity are RPC-verified, atomic execution success is not
  cleanly proven by the CLI transcript.
- No Ethereum broadcast/settlement for the V2 artifact (§6).
- Guardian pause, ownership transfer, and revocation were not exercised
  live in D4.2 (covered by local contract tests only).
- Crash/restart and recovery behavior rest on local deterministic tests,
  not live process-kill evidence.
- Single-sample gas/latency; testnet conditions only.
