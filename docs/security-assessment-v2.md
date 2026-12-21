# AgentFence V2 — Internal Security Assessment

> **Nature of this document:** internal security-engineering assessment of a
> testnet prototype, based on source review and the project's own test and
> testnet evidence. It is **not** an independent external audit and **not** a
> production security certification.

## 1. Executive summary

AgentFence V2 is a policy-enforced NEAR treasury for AI agents: an agent
holding only a restricted function-call key may request spends, and a NEAR
contract enforces policy, replay protection, sequential Ethereum nonces, and
conservative MPC accounting before asking NEAR Chain Signatures
(`v1.signer-prod.testnet`) to sign an EIP-1559 transaction built inside the
contract.

The assessment found the core enforcement model sound for its stated
deployment assumptions (NEAR testnet + Sepolia, single-host SDK execution,
testnet funds). The most consequential historical weaknesses — replay/
idempotency gaps, unsafe handling of ambiguous MPC callbacks, blind SDK
retries, and incomplete durable-execution evidence — were remediated and are
covered by regression tests (267-test inventory: 83 Rust, 148 SDK, 26 CLI,
10 MCP). Live testnet verification (D4.2) confirmed deployment identity,
governance timelocks, function-call-key restriction, MPC signing, callback
accounting, and independent local signature recovery for the current WASM
(SHA-256 `BAC591F5…38F`). Ethereum settlement of the V2 artifact was **not**
verified (NotBroadcast / Unverified).

## 2. Assessment scope and exact checkpoint

- Repository `D:\Agent-Fence`, branch `feat/agentfence-v2-governance`,
  checkpoint **`d4bb30dc2558001c46e90a57f6106d7d9e518443`** (D4.1 test-only
  commit on checkpoint `95366f7…` lineage; D4.2 live verification was
  executed against this checkpoint's artifact with no code changes).
- Components: `contract/` (Rust/near-sdk), `sdk/` (TypeScript), `cli/`,
  `mcp/`, `agent/`, `dashboard/` (read-only client), `scripts/evm/`.
- Artifact: WASM 649,382 bytes, SHA-256
  `BAC591F5F17CAF33625C36E4E8C22C9CC359E0C4936E8EA5D1D354859998B38F`,
  45 exported functions (+ `memory`).
- **Post-assessment dependency patch (Phase 3F.3-B):** lockfile-only updates
  (`serde_json` 1.0.157, `serde`/`serde_core`/`serde_derive` 1.0.230,
  `pin-project-lite` 0.2.19) produce a new artifact — 658,894 bytes,
  SHA-256 `3C9782B248763E5AC2B1ADC36A9DEFA32E6FFDDFADF239AEB0BBAB651B678C38`,
  same 45 exported functions (+ `memory`), Cargo.lock SHA-256
  `04D44F67FB7D381F8F02908FEE51C11533E845C92CA742524C8D54D7005B04B1` —
  with 83 Rust tests passing. This new binary is **not** the previously
  deployed/testnet-verified `BAC591F5…` artifact; its live testnet
  verification status is **UNVERIFIED**. Historical deployment hashes in
  this document and the testnet report are preserved unchanged.
- **Hosted confirmation (commit `fa1ba43`):** GitHub Rust CI succeeded
  (10m 11s: formatting, Clippy, full locked tests, WASM build, ABI
  verification, artifact upload all PASS). The hosted Linux WASM differs
  from the local Windows build — 658,975 bytes, SHA-256
  `43ACABCE38960F6BB584F48B01EA170F5579B7DEB8C304D9978B57646FBD1E92`
  (Rust 1.99.1, Linux x86_64, same Cargo.lock digest `04D44F67…`); the
  exact cause of the Windows/Linux difference remains unverified and
  cross-platform reproducibility is not claimed. Hosted cargo-audit
  (0.23.0, 299 dependencies) confirms 2 vulnerabilities and 3 allowed
  warnings remain, with `crypto-bigint` RUSTSEC-2026-0387 individually
  confirmed; the second vulnerability and warning identities are not
  individually confirmed without their full logs.
- Out of scope: production/mainnet deployment, ERC-20, distributed
  coordination, TEEs, NEAR Intents, reputation systems (none implemented).

## 3. Architecture and trust boundaries

- **Contract (NEAR):** policy, allowlist, rate windows, fee-inclusive caps,
  replay/idempotency records, sequential EVM nonce claims, reservations,
  MPC callback (`on_sign`, private + predecessor-checked), timelocked
  governance. Trust anchor for spend authorization.
- **MPC (`v1.signer-prod.testnet`):** produces secp256k1 signatures for
  contract-derived addresses. Trusted for correct signing; its output is
  structurally validated by the contract and cryptographically verified by
  the SDK.
- **SDK/CLI/MCP/agent (single host):** durable intent execution in a local
  SQLite store (schema V3), dual execution locks, immutable transaction
  evidence, zero-retry submission, payload/signer verification before any
  optional Sepolia broadcast.
- **Function-call key:** scoped to `request_spend` on the contract only;
  verified live in D4.2.
- **Ethereum/Sepolia:** passive destination chain in V2 verification;
  settlement explicitly unverified for this artifact.

Trust boundaries crossed: agent→contract (`request_spend`), contract→MPC
(`sign`), MPC→contract (`on_sign` callback), contract→agent
(`SpendResult`), agent→Sepolia (optional broadcast, not exercised in V2
verification).

## 4. Protected assets and security objectives

Assets: treasury funds reachable via derived EVM addresses; NEAR account
balances funding MPC deposits/gas; agent/owner credentials (FCK, keychain
keys); integrity of spend policy and audit history; Ethereum nonce sequence
per agent.

Objectives: (1) no spend outside policy; (2) no replay/duplicate execution
of the same logical payment; (3) no unauthorized destination/amount/nonce
substitution; (4) conservative accounting under ambiguity (never refund or
release on uncertain MPC outcomes); (5) recoverability of interrupted local
execution without weakening (2)–(4); (6) credential minimization (agent
never holds Ethereum keys or full-access NEAR keys in normal operation).

## 5. Threat model

Adversaries considered: (a) prompt-injected/compromised agent attempting
overspend, redirection, replay, or governance abuse with only its FCK;
(b) malicious or faulty RPC endpoints returning inconsistent/malformed
data; (c) crashed or duplicated local execution processes racing on the
same host/database; (d) malformed or unexpected MPC callback payloads;
(e) stale governance proposals acting on superseded policy versions.

Out of scope / assumed trusted: NEAR protocol and MPC participant set;
owner and guardian keys; single-host filesystem integrity; the SDK binary
running on the operator's host. Direct FCK holders bypassing the SDK are
constrained only by contract + access-key rules (by design).

## 6. Security controls

Implemented controls are mapped to evidence in the control matrix
(§9 and `docs/testnet-verification-v2.md`). In brief: contract-side policy
gates (per-tx/daily fee-inclusive caps, allowlist, pause/revoke, fee cap);
replay protection (`client_request_id` binding + sequential nonce claims +
callback binding); structural MPC signature validation; SDK-side payload
hash/unsigned-tx re-computation and genuine signer recovery; durable
single-flight execution with immutable evidence and zero-retry submission;
explicit crash recovery; cross-chain nonce consistency; timelocked
governance with version-snapshot invalidation; restricted FCK deployment.

## 7. Risk assessment methodology

Severity was assigned for the **stated deployment assumptions** (testnet,
single-host shared SQLite, testnet funds, no mainnet value), considering
exploitability with only the credentials the relevant actor legitimately
holds, impact on treasury integrity/availability, and detectability from
audit records. No CVSS scores are assigned; no independent audit is claimed.

## 8. Security findings and remediation status

### SAF-01 — Replay/idempotency gaps in the request lifecycle
- **Severity:** High (treasury-drain potential by replay under testnet assumptions)
- **Component:** contract (`request_spend`, nonce claims, callback)
- **Description:** Early request flow lacked complete binding between
  client request identity, EVM nonce claims, reservations, and the MPC
  callback, permitting duplicate/ambiguous execution paths.
- **Impact:** Duplicate signing/spending of one logical payment.
- **Remediation:** Mandatory `client_request_id` binding, sequential nonce
  claims, reservation lifecycle, callback argued-binding, duplicate-callback
  idempotency (Phase 1).
- **Verification:** Rust unit + property tests (`cargo test --locked`,
  `PROPTEST_CASES=256`: 83 passed).
- **Status:** Remediated.

### SAF-02 — Ambiguous MPC callback handling could release value
- **Severity:** High
- **Component:** contract `on_sign`
- **Description:** Failed/malformed MPC responses risked refunding
  reservations or releasing nonce claims while a signature might exist.
- **Impact:** Accounting inconsistency and possible double-spend.
- **Remediation:** Conservative `SigningAmbiguous` retention: reservations,
  nonce claims, and spent amounts preserved; pending-sign deposit settled
  exactly once; late valid callbacks may still finalize from ambiguous.
- **Verification:** Callback regression suite incl. D4.1 numeric-boundary
  cases (r/s = 0, = n, > n through `on_sign`, duplicate-callback safety).
- **Status:** Remediated.

### SAF-03 — Structurally invalid MPC signatures reached callback logic
- **Severity:** Medium
- **Component:** contract `is_valid_sign_result`
- **Description:** Signature encodings were not range/format checked
  (zero/out-of-range scalars, malformed points, bad recovery ids).
- **Impact:** Malformed signatures could be recorded as valid.
- **Remediation:** Dependency-free structural validation: compressed point
  format, r,s ∈ [1, n−1], recovery_id ∈ {0,1}; prefix-parity and high-S
  intentionally preserved for MPC/SDK compatibility (D2-B.1).
- **Verification:** Boundary unit test + D4.1 callback-level tests.
- **Status:** Remediated (structural). **Signer-identity authentication
  remains deferred to V3** — see Residual risks.

### SAF-04 — SDK blind retry after ambiguous `request_spend` submission
- **Severity:** High
- **Component:** SDK RPC submission path
- **Description:** Ambiguous/timeout errors could be retried against
  another endpoint, risking duplicate on-chain requests.
- **Impact:** Duplicate payments from one logical intent.
- **Remediation:** Zero-retry submission; only provably pre-processing
  failures may fail over; ambiguous outcomes surface
  `agentfence audit`/reconcile guidance and single-flight intent locks.
- **Verification:** `rpc-spend-retry.test.ts` (lost-response, mismatch,
  unknown-finality, disagreement cases: exactly one submission).
- **Status:** Remediated.

### SAF-05 — Durable execution could be bypassed (store selection)
- **Severity:** High
- **Component:** SDK intent store
- **Description:** Payment execution was possible without the durable
  built-in SQLite store, and `:memory:`/URI-backed databases could
  masquerade as persistent (`file::memory:`, `?mode=memory`).
- **Impact:** Crash/restart loses in-flight evidence; duplicate payment risk.
- **Remediation:** Mandatory built-in persistent SQLite for `pay()`/
  reconciliation; shared filesystem-path validator rejecting `file:` URIs
  and memory forms; closed/custom stores fail before signing (D3.1–D3.1.2).
- **Verification:** Path-validation regressions + fail-closed suite
  (148 SDK tests).
- **Status:** Remediated.

### SAF-06 — Reconciliation could finalize from substituted evidence
- **Severity:** High
- **Component:** SDK `reconcileIntent`
- **Description:** Finalization compared contract records against
  RPC-decoded values rather than independently persisted local evidence;
  missing local evidence could be replaced from responses.
- **Impact:** Incorrect terminal states and unsafe lock release.
- **Remediation:** Immutable payload evidence persisted at
  `markSignedLocal` (schema V3, nullable for legacy rows);
  three-way binding (local == decoded == contract) plus observed finality
  required; owner-token CAS (D3.1.1/D3.1.2).
- **Verification:** Evidence persistence, legacy-null, and mismatch
  regressions; V2→V3 migration regression (D3.1.3).
- **Status:** Remediated.

### SAF-07 — Interrupted Prepared intents wedged execution locks
- **Severity:** Medium (availability)
- **Component:** SDK intent store
- **Description:** A crash after dual-lock acquisition but before attempt
  persistence left locks held indefinitely with no safe recovery path.
- **Impact:** Single-flight scopes blocked until manual intervention.
- **Remediation:** Explicit `recoverPreparedIntent`: operator-confirmed,
  exact dual-lock-set validation, zero-attempt evidence precondition,
  terminal local abort, scoped lock release, NEAR nonce preservation
  (D3.2/D3.2.1).
- **Verification:** Crash/restart regressions incl. tampered-lock matrix.
- **Status:** Remediated.

### SAF-08 — Ethereum pending nonce trusted without contract cross-check
- **Severity:** Medium
- **Component:** SDK `pay()` nonce selection
- **Description:** The EVM nonce came solely from Ethereum pending state,
  which can lag the contract's authoritative expected nonce (e.g. after
  signed-not-broadcast transactions).
- **Impact:** Contract-side rejections, wasted MPC calls, ambiguous state.
- **Remediation:** Under dual locks and before signing/allocation,
  require exact equality of contract `get_next_nonce` and Ethereum
  pending nonce with strict lossless parsing (D3.3/D3.3.1).
- **Verification:** Behind/ahead/malformed/RPC-failure regressions with
  zero signing/allocation/submission assertions.
- **Status:** Remediated.

### SAF-09 — Deployment transaction trap anomaly (D4.2 evidence)
- **Severity:** Informational (unclassified)
- **Component:** testnet deployment (operational)
- **Description:** The D4.2 deploy+init CLI transaction reported a WASM
  trap/failure, yet the deployed code digest matches the accepted artifact
  and initialized state verified correct via direct RPC views.
- **Impact:** None observed on state; undermines CLI-reported execution proof.
- **Remediation:** None applied (documentation-only phase). Cause remains
  **unresolved** — see `docs/testnet-verification-v2.md`. It is not asserted
  to be merely a CLI bug without finalized receipt proof.
- **Verification:** Independent code fetch + digest comparison; governance
  and signing flows subsequently succeeded against that state.
- **Status:** Open — unresolved anomaly; deployment *state* verified,
  atomic execution *as reported by the CLI* not cleanly proven.

### SAF-10 — Historical artifact provenance differences
- **Severity:** Informational
- **Component:** deployment records / WASM artifact identity
- **Description:** Two distinct historical hash transitions must not be
  conflated:
  1. `53D0D716…` (647,565 bytes, frozen-ABI artifact at `c1e6218…`) versus
     `F53DF777…`: the **original cause of this difference is unresolved**.
     Baseline worktree reproduction established only that the C1 test-only
     changes did **not** cause the difference under identical tested build
     conditions. This discrepancy is **not** conclusively explained by a
     version change.
  2. `F53DF777…` versus current `BAC591F5…` (649,382 bytes): this is the
     **expected production-binary change** caused by structural MPC
     signature validation hardening (D2-B.1; checkpoint `85ac67c…`).
  Earlier smoke deployments also show different on-chain code hashes
  (e.g. `6eBYDeFSpfdLr7AMHD6bJGfozJLNNo3PYFtpBTF7gxT5` for the B1.1
  deployment), which are NEAR code hashes, not SHA-256 digests.
- **Impact:** None if hashes are not conflated; evidence must be matched to
  the exact artifact digest it was produced against.
- **Remediation:** D4.2/D4.1 evidence is bound to the exact current digest
  (`BAC591F5…`, verified by fetched-code comparison). The
  `53D0D716…` → `F53DF777…` cause remains documented as unresolved.
- **Status:** Open (documentation/provenance). Transition (1) unresolved;
  transition (2) expected and explained. SAF-03 remediation remains limited
  to structural validation and does not imply contract-side
  expected-signer authentication.

## 9. Verification methodology

Evidence levels used throughout: **(L)** local unit tests; **(P)** Rust
property tests (proptest, dev-dependency only); **(M)** mocked integration
tests (deterministic RPC/submission mocks, real file-backed SQLite);
**(G)** genuine local cryptographic tests (real secp256k1 signing/recovery
via viem in-process); **(T)** live NEAR testnet evidence (D4.2). The
control matrix in `docs/testnet-verification-v2.md` §3 and the findings
above cite the applicable level per control. No Ethereum broadcast was
performed for the V2 artifact; settlement claims rely only on the
historical V1 broadcast (prior contract) and are not generalized to V2.

Test inventory at checkpoint: Rust 83, SDK 148, CLI 26, MCP 10 = **267**.
WASM identity re-verified at build (size/hash/exports) in D4.1/D4.2.

## 10. Residual risks

1. **Contract-side expected-signer authentication deferred to V3.**
   Structural validation proves encoding/range only, never signer identity.
2. **SDK signer verification depends on trusted derived-address
   observations** from the MPC derivation path; a substituted expected
   address would defeat the comparison (documented trust assumption in
   code).
3. **Direct FCK callers bypass SDK protections** (durable locks, evidence,
   nonce consistency, payload pre-verification). Contract policy still
   applies, but client-side safety invariants do not transfer.
4. **Single-host SQLite coordination only.** Multiple hosts/DB files do not
   provide global deduplication; external signing-key use bypasses locks.
5. **No distributed consensus** on intent execution or nonce allocation.
6. **Cross-chain observation races:** contract nonce and Ethereum pending
   nonce are point-in-time reads on different chains; the contract remains
   authoritative at admission, and stale observations fail closed.
7. **RPC/MPC trust:** NEAR RPC endpoints, Sepolia RPC, and the MPC service
   are trusted for availability and (MPC) correct signing; the SDK
   cross-checks responses but cannot prove endpoint honesty.
8. **Ambiguous signing outcomes retain reservations and locks** by design;
   recovery is manual and conservative.
9. **No automatic recovery or rebroadcast** of signed Ethereum
   transactions; settlement is the caller's responsibility.
10. **Abrupt process termination / power loss** (kill −9, OS crash) was not
    fully tested; restart simulations used clean close/reopen plus SQLite
    transactions. WAL durability follows SQLite guarantees, not
    end-to-end tested here.
11. **No independent external security audit** has been performed.
12. **Latest V2 Ethereum settlement unverified** (NotBroadcast/Unverified);
    signing ≠ settlement.
13. **Historical artifact provenance** (SAF-10) and the **D4.2 deployment
    trap anomaly** (SAF-09) remain as documented.
14. **Deferred cryptographic advisories** (Phase 3E.4-A triage, still open):
    RUSTSEC-2026-0387 (`crypto-bigint` 0.5.5 timing variability, patched
    ≥0.7.6) via `elliptic-curve 0.13.8 → p256 → near-vm-runner`, and
    RUSTSEC-2026-0620 (`curve25519-dalek` 4.1.3 AVX-512 arithmetic, patched
    ≥5.1.0) via `near-crypto 0.38.0`. Both are **native-test-only** in this
    lockfile (absent from the production WASM dependency graph; AVX-512
    path is native x86-64 only), and neither has a compatible patched path
    within near-sdk 5.30.1's pinned constraints — remediation waits on an
    upstream near-sdk upgrade. Residual risk is confined to the mocked-VM
    test harness on affected native hosts.

## 11. Production-readiness limitations

AgentFence V2 is a **testnet prototype**: NEAR testnet + Sepolia only, no
mainnet, no ERC-20, no formal verification, no external audit, single-host
execution model, deferred contract-side signer authentication, and
unverified V2 Ethereum settlement. It must not be described as audited,
trustless, unhackable, or production-ready.

## 12. Final conclusion

Within the stated testnet/single-host assumptions, the implemented controls
address the identified findings with regression and live-testnet evidence,
including current-artifact MPC signing and independent local signature
recovery. Residual risks above — principally deferred signer authentication,
single-host coordination, cross-chain races, and unverified settlement —
bound any production consideration. Recommended next steps before any
value-bearing use: independent external audit, V3 expected-signer
authentication, multi-host/distributed coordination design, abrupt-
termination durability testing, and a controlled V2 Sepolia settlement
test on testnet funds.
