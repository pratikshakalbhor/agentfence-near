# AgentFence V2 — Security Effectiveness & Performance Benchmarks (Phase 4A)

Reproducible local benchmarks for the final portfolio release. These are
**native mocked-environment measurements** (near-sdk `MockedBlockchain`),
not live blockchain latency and not production throughput claims.

## Reproduction

```sh
cd contract
cargo run --locked --example security_benchmark
# writes ../benchmarks/results.json and ../benchmarks/scenarios.csv
```

Harness: `contract/examples/security_benchmark.rs` (example binary; not part
of the shipped contract or the 268-test inventory). No network, funds, or
external targets are involved. Deterministic scenario outcomes; timing
values vary per run/machine (this report records the final run's file).

## Security effectiveness — 100 deterministic scenarios

Suite: **30 legitimate** requests (expected accept) + **70 policy-violating /
invalid** requests (expected reject), executed against the real contract
logic in the mocked native environment with sequential nonces, fee-inclusive
accounting (fee = 10 × 21000 = 210,000), per-tx limit 10,000,000 and daily
cap 100,000,000 (scenario units), registered via the real timelocked
governance flow.

| Category | Expected | n | Correct | Rejection reason (actual) |
|---|---|---|---|---|
| legitimate | accept | 30 | 30 | — (MPC promise path) |
| per_tx_limit | reject | 10 | 10 | `exceeds per_tx_limit` |
| daily_cap | reject | 10 | 10 | `exceeds daily_cap` (fresh agent per scenario, budget drained to exactly cap first) |
| destination_not_allowlisted | reject | 10 | 10 | `destination not allowlisted` |
| fee_cap | reject | 6 | 6 | `fee exceeds max_fee_cap` |
| invalid_fee_params | reject | 2 | 2 | `invalid fee parameters` / `invalid gas_limit` |
| paused_agent | reject | 8 | 8 | `agent is paused` |
| revoked_agent | reject | 6 | 6 | `agent is revoked` |
| duplicate_request | reject | 6 | 6 | `duplicate client_request_id` (exact-param resend) |
| nonce_reuse | reject | 2 | 2 | `nonce already used or below floor` |
| nonce_gap | reject | 2 | 2 | `nonce must be sequential` |
| missing_authorization | reject | 4 | 4 | `no policy for agent` (unregistered caller) |
| rate_limit | reject | 4 | 4 | `rate limit exceeded` (21st request in a one-minute window) |
| **Total** | | **100** | **100** | |

- **Correctly accepted legitimate: 30/30**
- **Correctly rejected invalid: 70/70**
- **False positives (legitimate blocked): 0**
- **False negatives (invalid accepted): 0**

100% on this labeled suite is a measurement on these 100 constructed cases,
not a effectiveness guarantee for arbitrary inputs.

### Hypothetical no-policy reference model (comparison only)

Reference model (explicitly hypothetical — **not** AgentFence V1 and not any
existing competitor product): accepts any well-formed request (valid
destination format, amount > 0, gas_limit = 21000, priority ≤ max fee, valid
client_request_id) with no spending limits, allowlist, pause/revocation,
deduplication, nonce-sequence, registration, or rate checks.

Against the same 100 scenarios: legitimate 30/30 accepted (correct);
invalid 2/70 correctly rejected (only the two malformed-fee scenarios fail
the reference's own well-formedness checks), **68 false negatives**. The
contrast isolates the contract policy layer's contribution on this suite;
it is not a market/competitor benchmark.

## Performance (local native mocked execution)

Measurement boundary: `Instant` around the `request_spend` call only
(context setup excluded), debug-profile example binary, after 25 warmup
accepted spends, 150 accepted + 150 rejected samples alternating (day
advanced every 20 calls to reset daily windows). Final recorded run
(`benchmarks/results.json`):

| Path | Samples | Min | p50 | p95 | Max |
|---|---|---|---|---|---|
| Accepted | 150 | 0.251 ms | 0.299 ms | 0.490 ms | 1.010 ms |
| Rejected | 150 | 0.095 ms | 0.145 ms | 0.175 ms | 0.303 ms |

Environment: 12th Gen Intel Core i5-1235U, 8 GB RAM, Windows 11 Home
10.0.26300, rustc/cargo 1.99.1, Node not involved. Re-running the harness
reproduces scenario outcomes exactly and timings within run-to-run jitter
(three runs during development: accepted p50 0.299–0.302 ms, rejected p50
0.142–0.146 ms). These numbers exclude RPC, signing, MPC, consensus, and
network latency; they must not be presented as live transaction latency.

## Historical testnet evidence (separate, single-sample)

From `docs/testnet-verification-v2.md` (D4.2, deployed `BAC591F5…`
artifact, protocol 89): positive request ≈17.28 Tgas receipt-chain total
(callback receipt 2.190 Tgas), wall-to-FINAL 9.99s; negative ≈3.15 Tgas,
3.74s; contract storage +2,656 bytes across the run. Those are historical
single samples, not benchmarks, and apply only to that deployment. The
current dependency-patched artifact (`3C9782B2…`, 658,894 bytes) is a
**different binary** whose live testnet verification status is
**UNVERIFIED**; no Ethereum transaction was broadcast for either V2
artifact (NotBroadcast / Unverified).

## Limitations

- Mocked native execution only: no validator, RPC, MPC-network, or
  Sepolia latency; debug-profile timings are for relative comparison
  (accepted vs rejected path cost), not absolute production figures.
- Scenario labels are constructed by the harness authors; 100% here does
  not imply completeness against novel attack inputs. Property tests
  (268-test inventory) provide the broader randomized coverage separately.
- Reference model is a hypothetical construct defined above, included only
  to isolate the policy layer's effect on this suite.
- Timing environment is a single laptop-class machine; no statistical
  benchmark claims are made.
