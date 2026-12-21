# AgentFence V2.0.0-preview.1 — Release Notes

> **Classification: experimental portfolio/testnet preview.** AgentFence V2
> is a security-engineering prototype for NEAR testnet + Ethereum Sepolia.
> It is **not** production-ready financial infrastructure, has not undergone
> an independent external security audit, and carries no settlement
> guarantees. See [`security-assessment-v2.md`](security-assessment-v2.md)
> for the full assessment and residual risks.

Proposed tag: `v2.0.0-preview.1` (not created by this document).

## Major improvements over V1

- Fee-inclusive spending enforcement: amount + worst-case fee is reserved
  and checked against per-transaction and daily limits.
- Mandatory `client_request_id` idempotency binding with conflict detection.
- Strict sequential Ethereum nonce claims, advanced before MPC dispatch.
- Conservative MPC callback handling: malformed/failed callbacks move to
  `SigningAmbiguous` without refunding reservations or releasing nonce
  claims; duplicate callbacks are idempotent; pending-sign deposits settle
  exactly once.
- Structural MPC signature validation (point format, r/s ranges,
  recovery_id) in the contract, plus genuine cryptographic signer recovery
  in the SDK.
- Durable single-host execution: mandatory persistent SQLite intent store
  (schema V3), dual execution locks with owner/version CAS, immutable
  locally-generated transaction evidence, zero-retry submission, explicit
  crash recovery for Prepared intents, and cross-chain nonce consistency
  (contract expected nonce == Ethereum pending nonce) before signing.
- Timelocked governance with proposal version snapshots (stale proposals
  invalidated by policy changes), guardian pause/revocation, and two-step
  ownership transfer.

## Security architecture (summary)

The contract is the policy authority: the agent (holding only a
`request_spend`-scoped function-call key) cannot choose destination, amount
beyond policy, or nonce. Accepted spends dispatch to
`v1.signer-prod.testnet` for secp256k1 signing of an EIP-1559 transaction
built inside the contract; the SDK independently recomputes the payload
hash/unsigned bytes, validates the signature structure, recovers the signer
against the derived address, and only then may broadcast. Full detail:
[`security-assessment-v2.md`](security-assessment-v2.md).

## Verification results

- Test inventory: **268** (Rust 84, SDK 148, CLI 26, MCP 10), including
  property tests at `PROPTEST_CASES=256` for 18 invariants (fee-inclusive
  limits, daily budgets, fee caps, replay, nonce sequencing, ambiguity
  safety, callback binding/idempotency, destination validation, pause/
  guardian, revocation, policy-version invalidation, ownership transfer,
  timelocks, global config versioning, governance capacity, rate limits,
  checked arithmetic, pending-deposit accounting).
- Hosted GitHub Actions evidence: TypeScript CI green on Linux + Windows;
  Rust CI **succeeded at `fa1ba43` in 10m 11s** — formatting, Clippy
  (including the Phase 4A benchmark example under `--all-targets`),
  full locked test suite, WASM build, ABI verification, and artifact
  upload all PASS. The hosted Linux WASM (658,975 bytes, SHA-256
  `43ACABCE…1E92`, Rust 1.99.1, Cargo.lock SHA-256 `04D44F67…`) differs
  from the local Windows build (`3C9782B2…`, 658,894 bytes); the exact
  cause of that difference is unverified and cross-platform
  reproducibility is not claimed.
- Live NEAR testnet (D4.2) for the previously deployed artifact
  (`BAC591F5…`, 649,382 bytes): fresh deployment with fetched-code digest
  match, timelock governance, FCK negative probes (method/receiver/deposit
  restrictions enforced), one negative (insufficient prepaid gas) and one
  positive MPC signing flow with callback accounting and 0.050 NEAR refund
  verified, and independent local signer recovery. Details:
  [`testnet-verification-v2.md`](testnet-verification-v2.md).
- Security benchmarks (Phase 4A): 100/100 labeled scenarios correct
  (30 legitimate accepted, 70 invalid rejected; 0 FP / 0 FN on that suite)
  vs. a hypothetical no-policy reference (68 false negatives). Local
  mocked timings only. Details: [`benchmark-report-v2.md`](benchmark-report-v2.md).

## Dependency remediation in this preview

- npm: `ws`, `cross-spawn`, and `vite` updated within existing ranges;
  Vitest upgraded 3.2.7 → 4.1.12 (development only). Result: **zero
  critical/high** npm advisories in full and production-only audits for
  sdk/cli/mcp/agent.
- Cargo (lockfile-only): `serde_json` 1.0.154 → 1.0.157,
  `serde`/`serde_core`/`serde_derive` 1.0.229 → 1.0.230,
  `pin-project-lite` 0.2.17 → 0.2.19. This changes the production binary:
  current local build is **658,894 bytes, SHA-256 `3C9782B2…`**, same 45
  exported functions (+ `memory`), Cargo.lock SHA-256 `04D44F67…`.
  **This patched binary has not been live-testnet verified (UNVERIFIED)**
  and must not be conflated with the deployed `BAC591F5…` artifact.
- Hosted Cargo audit (cargo-audit 0.23.0, 299 dependencies scanned)
  confirms **2 vulnerabilities and 3 allowed warnings** remain — counts
  matching the local triage expectation below, with `crypto-bigint`
  RUSTSEC-2026-0387 individually confirmed. The second vulnerability and
  the three warning identities are **not** individually confirmed without
  their full logs; the reachability assessment and residual risks in the
  security assessment are preserved unchanged.
- Deferred (upstream-blocked, native-test-only scope):
  RUSTSEC-2026-0387 (`crypto-bigint` 0.5.5) and RUSTSEC-2026-0620
  (`curve25519-dalek` 4.1.3 AVX-512) — absent from the production WASM
  graph; remediation requires a near-sdk upgrade. Remaining npm
  moderate/low items (stream-json, uuid, elliptic, @near-js/*) documented
  in the security assessment.

## Breaking changes from V1

- `client_request_id` is mandatory on every spend; the legacy
  `add_destination` and `set_timelock_delay` direct exports are removed
  (timelocked proposals instead).
- Accepting a spend is asynchronous (`PromiseOrValue`): MPC signature
  arrives via the `on_sign` callback; `SpendResult` carries
  `payload_hash`/`unsigned_tx`.
- Manual retry transitions are disabled: terminal intent/request states are
  irreversible; ambiguous outcomes require reconciliation, never resend.
- Deployment is fresh-account only (no V1 state migration), with explicit
  `initial_delay_nanos` required.
- Historical hash provenance note: `53D0D716…` → `F53DF777…` difference has
  an unresolved original cause (SAF-10); `F53DF777…` → `BAC591F5…` and
  `BAC591F5…` → `3C9782B2…` are expected production/dependency changes.

## Known limitations

- No independent external security audit; not production-ready.
- No verified V2 Ethereum settlement (NotBroadcast / Unverified); signing
  does not prove settlement.
- Current patched WASM (`3C9782B2…`) not live-testnet verified.
- Single-host SQLite coordination only; no distributed consensus; direct
  function-call-key use bypasses SDK-local protections (contract policy
  still applies).
- Contract-side expected-signer authentication deferred to V3; SDK signer
  verification depends on trusted derived-address observations.
- RPC endpoints and the MPC service are trust assumptions; cross-chain
  nonce/policy observations are point-in-time and race-prone (contract
  remains authoritative, failures are conservative).
- Ambiguous signing outcomes retain reservations and locks; recovery is
  manual. No automatic transaction recovery or rebroadcast.
- Abrupt process termination/power-loss durability not fully tested
  locally (restart simulations used clean close/reopen).
- D4.2 deployment CLI trap anomaly unresolved (deployment state verified
  independently; see SAF-09). Residual dependency advisories as above.

## Reproduction

```sh
# Rust (pinned toolchain 1.99.1 in CI; local equivalent below)
cd contract && cargo fmt --all -- --check
PROPTEST_CASES=256 cargo test --locked
cargo build --locked --target wasm32-unknown-unknown --release
bash ../scripts/ci/verify-wasm.sh    # ABI names hard-checked; hash reported

# TypeScript (Node 22.18.0), dependency order
cd ../sdk   && npm ci && npm run typecheck && npm run build && npm test
cd ../cli   && npm ci && npm run typecheck && npm test
cd ../mcp   && npm ci && npm run typecheck && npm test
cd ../agent && npm ci && npm run typecheck

# Benchmarks
cd ../contract && cargo run --locked --example security_benchmark
```

CI definitions: `.github/workflows/rust-ci.yml`,
`typescript-ci.yml` (Linux + Windows), `dependency-audit.yml`
(report-only; findings are triaged manually — a green audit job does not
by itself mean zero advisories).
