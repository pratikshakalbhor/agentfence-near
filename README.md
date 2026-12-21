# AgentFence

**The agent can ask. The contract decides.**

A policy-enforced treasury for AI agents on NEAR using **NEAR Chain Signatures** (MPC) for cross-chain Ethereum **Sepolia** transfers. Deployment configures the agent with a restricted NEAR function-call key scoped to `request_spend` (negative authorization probes executed live on testnet in D4.2 — see [`docs/testnet-verification-v2.md`](docs/testnet-verification-v2.md)). A smart contract enforces spending rules, replay protection, strict sequential nonces, conservative MPC accounting, and timelocked V2 governance before asking `v1.signer-prod.testnet` to sign an EIP-1559 transaction built inside the contract.

> **Status notice:** AgentFence is a **testnet prototype / security-engineering project**, not audited production software. **Signing does not prove Ethereum settlement.**
>
> **Security evidence:** [Internal security assessment (V2)](docs/security-assessment-v2.md) · [Live testnet verification evidence (D4.2)](docs/testnet-verification-v2.md) · [Benchmarks (Phase 4A)](docs/benchmark-report-v2.md) · [Release notes v2.0.0-preview.1](docs/release-notes-v2.md) — 268-test inventory (Rust 84, SDK 148, CLI 26, MCP 10); live NEAR testnet MPC signing and independent local signature recovery verified for the previously deployed `BAC591F5…` WASM (the current dependency-patched `3C9782B2…` build is live-UNVERIFIED); **no production-readiness certification**.
>
> **Benchmarks (local, mocked):** 100 labeled scenarios — 30/30 legitimate accepted, 70/70 policy-violating rejected (0 false positives/negatives on that suite; hypothetical no-policy reference: 68 false negatives). Native mocked `request_spend` latency: accepted p50 ≈0.30–0.35 ms, rejected p50 ≈0.15–0.17 ms across runs — local execution timings only, **not** live blockchain latency.

- Historical V1 Sepolia transaction produced end to end (prior V1 contract, not the V2 artifact):
  [`0x388bc609…08126`](https://sepolia.etherscan.io/tx/0x388bc60903b143229dfdd9b3000c10b0a051d3a61668e340aaa7d45799608126)
  (status success, block 12103743)
- Network: NEAR **testnet** + Ethereum **Sepolia** only

---

## Try it in 2 minutes

No keys and no installs are needed to explore the dashboard:

```bash
git clone https://github.com/pratikshakalbhor/agentfence-near.git
cd agentfence-near
npx serve dashboard
```

- **Try it (`dashboard/index.html`)** — simulates the contract's rule engine against live policy (sends no transaction).
- **Live log (`dashboard/live.html`)** — views on-chain audit decisions.
- **Docs (`dashboard/docs.html`)** — architecture & bypass proof.
- **Owner panel (`dashboard/owner.html`)** — **read-only** governance status view (versions, caps, active proposals, informational timelock countdowns, stale warnings) and **local CLI command generator**. Zero browser signing, zero private keys, zero wallet libraries, zero `localStorage`/`sessionStorage`.

---

## Why this exists

Give an AI agent a full-access key and one prompt injection can drain the treasury. Require a human for every payment and the agent is no longer autonomous.

AgentFence moves enforcement out of the LLM and into a NEAR smart contract:

- the agent can only **request** a spend via `request_spend`,
- the contract validates policy, idempotency (`client_request_id`), sequential Ethereum nonce, rate limits, reserves, and gas/fee caps,
- the agent never holds an Ethereum signing key and cannot alter `to`, `value`, or `chain_id`.

---

## How it works (V2)

```mermaid
flowchart LR
  A[LLM agent<br/>FCK: request_spend only] -->|request_spend + client_request_id| C[agentfence V2 contract<br/>policy + nonce + rate + reserve]
  O[Owner / Guardian<br/>near CLI keychain] -->|governance proposals / emergency pause| C
  C -->|violation| B[Blocked<br/>audit log if not rate-limited]
  C -->|policy ok| M[MPC contract<br/>v1.signer-prod.testnet<br/>sign]
  M -->|on_sign callback| C
  C -->|SpendResult + signature| A
  A -->|verify hash & signer, optional broadcast| S[Sepolia<br/>EIP-1559 tx]
  D[derived EVM address<br/>belongs to the contract] -.sender.-> S
```

1. **Initialization (one-time, atomic):** Deploy and call `new(owner, mpc_account, initial_delay_nanos)` atomically. Always pass an explicit `initial_delay_nanos` within `[600000000000, 604800000000000]` nanoseconds (10 minutes to 7 days); **recommended default: `3600000000000` (1 hour)**.
   > **ABI verification note:** Omitted or explicit `null` `initial_delay_nanos` arguments are **native-unit-tested, NOT WASM-runtime-verified**. Always supply an explicit numeric `initial_delay_nanos` in deployment commands.
2. **Governance setup:** New agent registration, destination allowlisting, spending-limit increases, agent reactivation, and timelock-delay changes **all require timelocked proposals**. Direct `add_destination` and `set_timelock_delay` exports are **removed** from the frozen 45-export V2 ABI.
3. **Spend request (`request_spend`):** Requires a mandatory, stable `client_request_id` (`^[A-Za-z0-9._:-]{1,128}$`), strict sequential `nonce`, fee-inclusive budget checks, and at least `360 TGas` prepaid (`400 TGas` attached by the SDK).
4. **Conservative MPC accounting (`on_sign`):**
   - Uses `env::promise_result_checked`.
   - Opaque promise failures or malformed responses transition to `SigningAmbiguous` — **no automatic refund and no nonce release**, because a valid signature may still exist.
   - `mark_signing_ambiguous(request_id)` (owner-only after `SIGNING_TIMEOUT = 600s`) marks stuck `Signing` requests ambiguous **without** releasing reservations or nonces.
   - > **Important timeout caveat:** `SIGNING_TIMEOUT` (**600 seconds**) is **NOT equivalent** to NEAR MPC's `yield_timeout_length_in_blocks` (**200 blocks**). Wall-clock time for 200 blocks fluctuates with block production; late callbacks after `mark_signing_ambiguous` remain safely handled.
5. **Unverified broadcast observations:** `report_broadcast` stores **unverified** off-chain observations (`observation_verified = false`). A `Confirmed` observation is labeled `UNVERIFIED off-chain observation — not proven settlement` across SDK, CLI, and MCP and never releases reservations or nonces.

---

## V2 Governance & Role-Permission Matrix

| Operation | Owner | Guardian | Anyone | Agent FCK | Notes |
|---|---|---|---|---|---|
| `propose_register_agent` | Yes | No | No | No | Timelocked; required for new agents (direct `set_policy` rejects unregistered agents) |
| `propose_add_destination` | Yes | No | No | No | Timelocked |
| `propose_limit_increase` | Yes | No | No | No | Timelocked |
| `propose_reactivate_agent` | Yes | No | No | No | Timelocked |
| `propose_timelock_delay` | Yes | No | No | No | Timelocked using **current** delay; bounds `[10m, 7d]` |
| `execute_proposal` | Yes | No | No | No | Revalidates expiry, `ownership_epoch`, `global_config_version`, `agent_policy_version`; deletes record on execution |
| `cancel_proposal` | Yes | **Yes** | No | No | Deletes record; preserves monotonic proposal IDs |
| `emergency_pause_global` | Yes | **Yes** | No | No | Immediate; increments `global_config_version` only on state change; pending `on_sign` still settles |
| `set_global_paused(false)` | Yes | No | No | No | Resumes global ops; increments `global_config_version` only on state change |
| `set_paused(agent, true)` | Yes | **Yes** | No | No | Immediate; increments agent `policy_version` only on state change |
| `set_paused(agent, false)` | Yes | No | No | No | Owner-only resume; increments agent `policy_version` only on state change |
| `revoke_agent(agent)` | Yes | **Yes** | No | No | Immediate policy revocation; preserves replay/nonce/audit history |
| `set_policy` (reduction only) | Yes | No | No | No | Existing registered agents only; cannot raise limits or register new agents |
| `remove_destination` | Yes | No | No | No | Immediate restrictive removal; increments agent `policy_version` |
| `set_guardian` | Yes | No | No | No | Owner configures/clears optional pause-only guardian |
| `propose_owner` / `cancel_ownership_transfer` | Yes | No | No | No | Step 1 of two-step transfer (**NOT multisig**) |
| `accept_ownership` | Pending owner | No | No | No | Increments `ownership_epoch`, invalidating all old-epoch proposals |
| `mark_signing_ambiguous` | Yes | No | No | No | After 600s; no refund or nonce release |
| `set_nonce_floor` | Yes | No | No | No | Monotonic floor only; does not invalidate prior signatures |
| `prune_invalidated(limit)` | Yes | Yes | **Yes** | No | Maintenance-only; deletes only provably stale proposals (`limit` ≤ 32) |
| `request_spend` | — | — | — | **Yes** | Restricted FCK method only |
| `report_broadcast` | Yes | No | No | Agent account* | Records unverified observation only (*source allows agent account; configured `request_spend`-only FCK blocks it by access-key rules — method/receiver/deposit negative probes executed live in D4.2, see [`docs/testnet-verification-v2.md`](docs/testnet-verification-v2.md)) |

### Storage bounds & invalidation rules

- **Proposal capacity:** max **32** retained globally (**28** agent-scoped max, **4** reserved for global config proposals), max **8** retained per agent.
- **Invalidation:** Any real state change bumps the relevant counter:
  - Per-agent policy/pause/revoke/reactivate/register → `agent_policy_version`
  - Global pause/resume/delay change → `global_config_version`
  - Ownership acceptance → `ownership_epoch`
  - Queued proposals whose captured versions/epoch no longer match become **stale** and cannot execute (accepted availability trade-off: emergency pause invalidates queued proposals so the owner must re-propose).
- **Rate limits (per registered agent):** `MAX_REQUESTS_PER_WINDOW = 20/min`, `MAX_BLOCKED_AUDITS_PER_WINDOW = 5/min`, `MAX_REQUESTS_PER_DAY = 100` UTC day (prototype configuration, not production capacity). Unregistered callers cause zero persistent storage growth.
- **NEP-297 events:** Standard `agentfence-governance`, version `1.0.0`, emitted via `EVENT_JSON:`.

### Contract-level revocation vs. NEAR access key deletion

A smart contract cannot delete access keys belonging to an external NEAR account. `revoke_agent` immediately blocks new authorizations at the policy layer while preserving replay history and allowing pending callbacks to settle. To stop a compromised key at the protocol layer too, delete it separately with the agent's full-access key:

```bash
near account delete-key <AGENT_ACCOUNT> <AGENT_FCK_PUBLIC_KEY> network-config testnet
```

---

## Frozen V2 Contract ABI (45 WASM Exports)

Previously deployed and live-verified V2 artifact (`feat/agentfence-v2-governance` @ `d4bb30dc2558001c46e90a57f6106d7d9e518443`, deployed and verified in D4.1/D4.2 — see [`docs/testnet-verification-v2.md`](docs/testnet-verification-v2.md)):
- Path: `contract/target/wasm32-unknown-unknown/release/agentfence.wasm`
- Size: **649,382 bytes**
- SHA-256: **`BAC591F5F17CAF33625C36E4E8C22C9CC359E0C4936E8EA5D1D354859998B38F`**
- Exported functions: **45** (plus the `memory` export)

Dependency-patched artifact (Phase 3F.3-B lockfile-only updates — `serde_json` 1.0.157, `serde` family 1.0.230, `pin-project-lite` 0.2.19; 83 Rust tests pass; **live testnet verification status: UNVERIFIED** — this binary has not been deployed; it is not identical to the deployed `BAC591F5…` artifact above):
- Local Windows build: **658,894 bytes**, SHA-256 **`3C9782B248763E5AC2B1ADC36A9DEFA32E6FFDDFADF239AEB0BBAB651B678C38`**
- Hosted Linux build (GitHub Actions at `fa1ba43`, Rust 1.99.1, Linux x86_64): **658,975 bytes**, SHA-256 **`43ACABCE38960F6BB584F48B01EA170F5579B7DEB8C304D9978B57646FBD1E92`** — a different binary from the local Windows build; the exact cause of the Windows/Linux difference remains **unverified**, and cross-platform reproducibility is **not** claimed
- Cargo.lock SHA-256 (identical in both builds): `04D44F67FB7D381F8F02908FEE51C11533E845C92CA742524C8D54D7005B04B1`
- Exported functions: **45** (plus the `memory` export), names identical to the accepted ABI in both builds

Historical frozen-ABI artifact (`c1e62185bbe47a4358c33e0112386ec649e3f99a`, preserved for provenance — not the current artifact):
- Size: **647,565 bytes**
- SHA-256: **`53D0D716FBE3480C314B957AE7009F2BAFB62174D79F713CB6C45200AC14CA5C`**
- **Provenance note:** `53D0D716…` → `F53DF777…` difference has an **unresolved original cause** (baseline reproduction excluded C1 test-only changes under identical tested build conditions; not conclusively version-explained). `F53DF777…` → current `BAC591F5…` (649,382 bytes) is the expected production change from structural MPC signature validation. See SAF-10 in [`docs/security-assessment-v2.md`](docs/security-assessment-v2.md).
- Removed legacy exports: `add_destination` (`false`), `set_timelock_delay` (`false`)

Exports (45): `new`, `request_spend`, `on_sign`, `mark_signing_ambiguous`, `report_broadcast`, `set_policy`, `remove_destination`, `set_paused`, `revoke_agent`, `set_guardian`, `emergency_pause_global`, `set_global_paused`, `set_nonce_floor`, `propose_register_agent`, `propose_add_destination`, `propose_limit_increase`, `propose_reactivate_agent`, `propose_timelock_delay`, `execute_proposal`, `cancel_proposal`, `prune_invalidated`, `propose_owner`, `cancel_ownership_transfer`, `accept_ownership`, `get_owner`, `get_mpc_account`, `get_policy`, `get_spent_today`, `get_audit_log`, `get_audit_log_len`, `is_destination_allowed`, `preview_payload`, `get_request`, `get_request_by_client_id`, `get_next_nonce`, `get_nonce_floor`, `is_nonce_claimed`, `get_pending_sign_count`, `get_governance_status`, `is_agent_revoked`, `get_agent_policy_version`, `get_rate_window`, `get_proposal`, `get_pending_proposals`, `contract_source_metadata`.

### Fresh V2 Deployment Strategy

Deploy V2 to a **fresh NEAR testnet account** with **atomic deploy + init** (no state migration from V1). Always specify an explicit `initial_delay_nanos` (recommend `3600000000000` = 1 hour):

```bash
near contract deploy <CONTRACT_ACCOUNT> \
  use-file contract/target/wasm32-unknown-unknown/release/agentfence.wasm \
  with-init-call new \
  json-args '{"owner":"<OWNER_ACCOUNT>","mpc_account":"v1.signer-prod.testnet","initial_delay_nanos":3600000000000}' \
  prepaid-gas '100 TeraGas' \
  attached-deposit '0 NEAR' \
  network-config testnet \
  sign-with-keychain send
```

Attach a **restricted function-call key** to `<AGENT_ACCOUNT>` limited to `request_spend` only (no deposit):

```bash
near account add-key <AGENT_ACCOUNT> grant-function-call-access \
  --receiver-account-id <CONTRACT_ACCOUNT> \
  --method-names request_spend \
  --allowance '1 NEAR' \
  use-manually-provided-public-key <PUBLIC_KEY> \
  network-config testnet
```

---

## Live Testnet Smoke-Test Reports (Kept Separate by Artifact Hash)

Each report below is a **single live smoke-test sample** on NEAR testnet (`protocol_version = 89`, `max_tx_gas = 500 TGas`, `v1.signer-prod.testnet`) with **no Ethereum broadcast**. They are **NOT** performance benchmarks and apply **only** to their respective WASM SHA-256 hash.

### Report A — Pre-B1.1 Artifact (1-hour timelock)

- **WASM SHA-256:** `C244AB55C291DAE6719ACCFA22D2CD5256AE219D65EC090A880A05D2F1FB3131` (`649,775 bytes`)
- **Contract account:** `af-v2-smoke-c-67ffaa41.testnet`
- **Deploy + init:** [`AP84y4p5RYaBaLfcAiaXu11abd9ao1NqsozXKKP9J4Vj`](https://testnet.nearblocks.io/txns/AP84y4p5RYaBaLfcAiaXu11abd9ao1NqsozXKKP9J4Vj) (`49.1 TGas`)
- **Restricted FCK:** [`GUDjunKJjxLbFjnwXKgQpGtzzVkaqha9MpRB5q8fEWFS`](https://testnet.nearblocks.io/txns/GUDjunKJjxLbFjnwXKgQpGtzzVkaqha9MpRB5q8fEWFS)
- **Proposal #0 (`RegisterAgent`, 1h):** queued `6TYfy71NNu9Wfi1n5h4ATvTdcBW6hv9a5H9HwJS4LPw` → executed `46JPZxpEoUGR6ScwbYKsm5zyzUa24itsMmjoGKWKTUk5`
- **Proposal #1 (`AddDestination`, 1h):** queued `5fUdFtmoLLoNnz3H3k6jSVUA3GBFytPPoqrcLXJwjBkD` → executed `DvL4KS5G2WTFbvudhiJVvurj87uD9S5JgTydRNgFDrHJ`
- **Negative test (`350 TGas`):** [`J7VjaGgsTSzKkCrocSqpgeNRhV78p897944y2o7d7tvM`](https://testnet.nearblocks.io/txns/J7VjaGgsTSzKkCrocSqpgeNRhV78p897944y2o7d7tvM) — Blocked (`insufficient prepaid gas`), 0 MPC call, 0 nonce consumed, 0 spend reserved
- **Positive test (`400 TGas`, no broadcast):** [`f2i68jzUWtsB2m7c71cRNNDZFzVsFfKxqXY57p56VFQ`](https://testnet.nearblocks.io/txns/f2i68jzUWtsB2m7c71cRNNDZFzVsFfKxqXY57p56VFQ) — `~17.61 TGas` total burnt, `~4.08s` callback, `0.050 NEAR` refunded (`-1 yoctoNEAR` net), `+2,428 B` storage post-deploy → post-pos, recovered signer `0xb5D2DF19Facd76e0c5c87E9D0bEbE7eF1676111a` == derived address

### Report B — Accepted B1.1 Artifact (10-minute explicit `initial_delay_nanos`)

- **WASM SHA-256:** `53D0D716FBE3480C314B957AE7009F2BAFB62174D79F713CB6C45200AC14CA5C` (`647,565 bytes`)
- **Contract account:** `af-b11-c-324e52e8.testnet`
- **Deploy + init (`initial_delay_nanos = 600000000000`):** [`CnQWhRDAJquQsYWC44V1FtC15btyJYJQ91FizQ2UnfkB`](https://testnet.nearblocks.io/txns/CnQWhRDAJquQsYWC44V1FtC15btyJYJQ91FizQ2UnfkB) (`49.0 TGas`, code hash `6eBYDeFSpfdLr7AMHD6bJGfozJLNNo3PYFtpBTF7gxT5`)
- **Repeated `new()` rejected:** [`G9JAs9zuwifry7v2HfCwdpvSivpXfPMXkidH9YGZN3qs`](https://testnet.nearblocks.io/txns/G9JAs9zuwifry7v2HfCwdpvSivpXfPMXkidH9YGZN3qs) (state unchanged)
- **Restricted FCK:** [`B9GKYgqxLY9ewLybhTz4tDwywm6taFEovL7fghnvcNUA`](https://testnet.nearblocks.io/txns/B9GKYgqxLY9ewLybhTz4tDwywm6taFEovL7fghnvcNUA)
- **Proposal #0 (`RegisterAgent`, 10m):** queued `Hvf4Mx3nTx95gBPQg85N8sVNmj5F74bETeynBENcdwbS` (`execute_after = 2026-12-20T02:46:03.889Z`); early reject `4YpSfQNrQWPoGwj93ADRZbtDucsLxpTqdNf3bPYF64mc`; executed `5P1rgEu4MmPgURHHC9XcuN6osNdTbo1FpUUq9jhc5EWg` (`policy_version = 1`)
- **Proposal #1 (`AddDestination`, 10m):** queued `6JcQMu3y3V8Nfo12FHkPWvdVmDwnMqoWWQdjhtobhAkz` (`execute_after = 2026-12-20T02:57:47.671Z`); early reject `G94hEBcH4E3tXBfHjV11axPmckYrmNXWnRsMHnCqZ2Hj`; executed `BKmdhtJ9V28drhFYh3g6NS92ZUkjokbNkL8fuEhqea4B` (`policy_version = 2`)
- **Negative test (`350 TGas`):** [`Gu9zkdXGK8XZp96vxMYBuJ5wD7vXFV8wfhs2BCrNSBCH`](https://testnet.nearblocks.io/txns/Gu9zkdXGK8XZp96vxMYBuJ5wD7vXFV8wfhs2BCrNSBCH) (`2.9335 TGas`) — Blocked (`insufficient prepaid gas`), 0 MPC call, 0 nonce consumed, 0 spend reserved
- **Positive test (`400 TGas`, no broadcast):** [`C88tEsrbFe13417cRmFP7SbFDSyzqbWEKfFXekG12CSk`](https://testnet.nearblocks.io/txns/C88tEsrbFe13417cRmFP7SbFDSyzqbWEKfFXekG12CSk) — `~17.63 TGas` total burnt, `~4.84s` callback, `0.050 NEAR` refunded (`-1 yoctoNEAR` net), `+1,544 B` post-neg → post-pos (`+1,909 B` pre-neg → post-pos), recovered signer `0x17437140e5151015B5a55967f43Db8215D438ef1` == derived address

No private keys, signature scalars, or raw signed Ethereum transaction payloads are stored in this repository or its logs.

---

## Three Replay Layers & Phase 3B Submission Safety (SDK)

1. **Transport-level:** deterministic NEAR `txHash` retained **before** submission + cross-process monotonic NEAR access-key nonce (`near_key_nonces`, distinct from `evm_nonce`).
2. **Contract-level:** `(agent_id, client_request_id)` + `params_hash` + strict sequential `evm_nonce`.
3. **Business-level:** trusted host/operator-issued `intent_id` persisted in Node's built-in `node:sqlite` (`~/.agentfence/payment-intents.sqlite`, WAL + `synchronous=FULL` + `PRAGMA quick_check`).

- **Zero automatic submission retries & redirect rejection:** Read-only RPC views may fail over across `NEAR_RPC_URLS`. Transaction submission (`send_tx`) uses a dedicated zero-retry transport (`retries: 0`) with explicit **`redirect: 'error'`** (HTTP `301`/`302`/`303`/`307`/`308` rejected without re-POSTing), bypassing `near-api-js`'s default 12 provider retries and 10 `signAndSendTransaction` re-sign retries.
- **Structured trusted payment grants (F01):** Bare `TRUSTED_INTENT_IDS` ID-only authorization is **disabled**. Autonomous execution (`mcp/`, `agent/src/agent.ts`) requires `INTENT_REGISTRY_FILE` containing structured grants with **mandatory `max_fee_wei`**:
  ```json
  [
    {
      "intent_id": "invoice:1042",
      "network": "testnet",
      "contract_account": "af-b11-c-324e52e8.testnet",
      "agent_account": "af-b11-a-324e52e8.testnet",
      "destination": "0x1111111111111111111111111111111111111111",
      "amount_wei": "1000000000000000",
      "chain_id": 11155111,
      "max_fee_wei": "50000000000000"
    }
  ]
  ```
  Validated at the shared SDK `AgentFence.pay()` boundary before nonce selection or signing (file-backed registries are **reloaded on every `pay()` call**, one immutable frozen snapshot is used throughout execution, and actual `max_fee_per_gas * 21000 <= max_fee_wei` is verified before signing).
- **Atomic dual-scope locks & CAS ownership (F02/F03):** Before Ethereum nonce selection, fee selection, NEAR access-key nonce allocation, or signing, `pay()` atomically acquires **BOTH** `evm_sender:<chainId>|<addr>` and `near_key:<network>|<agent>|<pubkey>` in one SQLite transaction (no partial lock on failure). Every transition uses `owner_token` + monotonic `version` compare-and-set. Locks release only on definitive terminal states (`FinalizedSigned`, `FinalizedBlocked`, `FinalizedFailure`); `Ambiguous` retains locks indefinitely (permanent ambiguity trades availability for safety). Startup **never** sweeps active `Submitting` rows — recovery requires explicit `agentfence recover-intent <intentId> --confirm-stopped` (keeps locks held).
- **Outcome classification, strict migration & disabled manual retry (F04):** Separates `state`, `near_finality`, `receipt_summary`, `contract_decision` (`Allowed`/`Blocked`), `contract_status` (`Signing`/`Signed`/`SigningAmbiguous`), and `evm_settlement` (`unverified`). Distinct terminal states: `FinalizedSigned` (`Allowed` + `Signed`), `FinalizedBlocked` (explicit `Blocked`, no signature), and `FinalizedFailure` (definitive failure without signing). Conflicting evidence, missing records, or mixed receipts stay `Ambiguous`. `payment_attempts` retains every historical attempt's `near_tx_hash`. **Manual retry transitions are disabled in this release** (all three terminal states are irreversible; `authorizeManualRetry()` always throws). Existing v1 SQLite DBs create a consistent `VACUUM INTO` backup snapshot and migrate atomically to v2 (`PRAGMA user_version = 2`); legacy `FinalizedSuccess` maps to `FinalizedSigned` only with consistent `Signed` + `succeeded` evidence (incomplete/contradictory records migrate to `Ambiguous`).
- **SQLite security & deployment scope (F06):** Default DB lives outside the repo (`~/.agentfence/payment-intents.sqlite`). On POSIX, directory is `0700` and DB is pre-created `0600` before opening (no `process.umask()`); `-wal`, `-shm`, and migration backups are checked for `0600`. On Windows, owner-only permissions are **not enforced** (`"Owner-only permissions not enforced on this platform."`) — configure NTFS ACLs manually via `icacls` for the intent directory, grant registry, DB, sidecars, and migration backups: `icacls "$env:USERPROFILE\.agentfence" /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F"`. Requires **Node 22+** (`node:sqlite` emits `ExperimentalWarning: SQLite`). **Single-host shared-DB coordination only** — separate DB files or hosts do NOT provide global deduplication, and external signing-key use bypasses local locks.
- **Breaking client schema changes (Phase 3B.1):**
  - `agentfence pay` requires `--intent-id <INTENT_ID>` and `--request-id <ID>` (optional `--grant-file <path>`; CLI acts as trusted operator interface). Added `agentfence intent-status <intentId>`, `agentfence reconcile <intentId>` (read-only; never submits), and `agentfence recover-intent <intentId> --confirm-stopped`.
  - MCP `pay` requires structured grants via `INTENT_REGISTRY_FILE` (reloaded on every `pay` call; rejects `TRUSTED_INTENT_IDS`) while preserving **exact 6-tool equality**.
  - `agent/src/agent.ts` requires `INTENT_REGISTRY_FILE` (reloaded on every `pay()` call) and `INTENT_ID` (never `toolUse.id`). `demo-injection.ts` uses reproducible `demo-v2-scenario-*` keys.
- **Trust boundary & FCK status:** Client-side persistence and grants cannot stop an adversary who directly controls the restricted FCK and calls NEAR RPC bypassing SDK/MCP. Contract source restricts admin/policy methods to owner/guardian, and deployment docs attach a `request_spend`-only FCK; **live negative authorization probes were executed on testnet in D4.2** (`set_policy` → MethodNameMismatch, direct MPC `sign` → ReceiverMismatch, deposited `request_spend` → DepositWithFunctionCall; see [`docs/testnet-verification-v2.md`](docs/testnet-verification-v2.md)). Not production-ready; no guaranteed Ethereum settlement, no exactly-once payment claim, no formal verification, and no global deduplication. See [`docs/architecture.md`](docs/architecture.md) and [`docs/security-assessment-v2.md`](docs/security-assessment-v2.md).

---

## Repository Layout & Verification

```
contract/    Rust (near-sdk 5), frozen 45-export V2 ABI — 83 tests
sdk/         TypeScript SDK (agentfence-sdk) with lossless JSON & governance builders — 148 tests
cli/         `agentfence` CLI (reads, NEP-297 event inspection, keychain-signed governance, owner-dashboard tests) — 26 tests
mcp/         Stdio MCP server — EXACTLY 6 least-privilege tools — 10 tests
agent/       LLM payment agent + prompt-injection demo (tsc --noEmit)

Total test inventory: **267 tests** (83 Rust + 184 TypeScript: SDK 148, CLI 26, MCP 10).
dashboard/   Static HTML/JS: Try it, Live log, Docs, read-only Owner panel
scripts/     Testnet runbook, EVM helpers, hash verification
docs/        Architecture, demo output, historical V1 broadcast transcript
```

Build order: **`sdk` first**, then `cli`, `mcp`, `agent`.

```bash
cd contract && cargo fmt --check && cargo test --no-fail-fast
cd ../sdk   && npm install && npm run build && npm run typecheck && npm test
cd ../cli   && npm install && npm run build && npm run typecheck && npm test
cd ../mcp   && npm install && npm run build && npm run typecheck && npm test
cd ../agent && npm install && npm run typecheck
```

### CI verification (GitHub Actions)

Workflow files live in [`.github/workflows/`](.github/workflows/) and use
least-privilege `contents: read` permissions, commit-SHA-pinned actions,
explicit timeouts, and no credentials, deployments, or blockchain
transactions:

- **`rust-ci.yml`** (Linux): pinned Rust 1.99.1 + `wasm32-unknown-unknown`;
  `cargo fmt --check`, Clippy (`-D warnings`), full locked test suite with
  `PROPTEST_CASES=256`, locked release WASM build, then
  `scripts/ci/verify-wasm.sh` (size/SHA-256/export-name comparison against
  `scripts/ci/expected-exports.txt` and metadata upload).
- **`typescript-ci.yml`** (Linux + Windows): pinned Node 22.18.0;
  per-package `npm ci` from committed lockfiles, SDK typecheck/tests/fresh
  build first, then CLI and MCP tests against the fresh SDK `dist`, then
  agent typecheck. POSIX permission assertions are platform-gated in the
  tests themselves (Windows reports non-enforcement); no test is skipped
  by CI configuration.
- **`dependency-audit.yml`** (Linux, weekly + on lockfile changes,
  report-only): `cargo audit` and per-package `npm audit` JSON reports
  uploaded as artifacts for manual triage.

Local equivalents (locked/deterministic): `cargo test --locked` with
`PROPTEST_CASES=256`, and per package `npm ci` instead of `npm install`
above (SDK first, then CLI/MCP against the fresh `dist`).

Dependency policy: advisories are reported, never auto-fixed
(`npm audit fix --force` is prohibited); upgrades are separate reviewed
changes. Current npm audit state (verified locally at the D5 checkpoint):
**zero critical/high** in full and production-only audits for all four
packages; remaining findings are moderate/low only, confined to the
sdk/agent production trees (13 entries each: stream-json, uuid,
elliptic, and @near-js/* transitive items — see
`docs/security-assessment-v2.md`). CLI and MCP audit clean. Hosted CI has
now succeeded: Rust CI at `fa1ba43` passed formatting, Clippy, the full
locked test suite, WASM build, ABI verification, and artifact upload
(10m 11s); TypeScript CI is green on Linux and Windows. The hosted
Cargo audit (cargo-audit 0.23.0, 299 dependencies) confirms **2
vulnerabilities and 3 allowed warnings** remaining — counts matching the
documented residuals, with `crypto-bigint` RUSTSEC-2026-0387 individually
confirmed; the second vulnerability and the three warning identities are
not individually confirmed without their full logs. WASM provenance: the
historical deployed baseline is SHA-256 `BAC591F5…38F` (649,382 bytes);
the dependency-patched Linux and Windows builds differ from each other
and from it (see artifact list above) — `verify-wasm.sh` reports any such
difference explicitly and does not overwrite accepted digests or claim
reproducibility. Export *names* must always match the accepted ABI.

---

## MCP Server (Exact 6-Tool Least-Privilege Surface)

Exposed tools (**exact set equality**, enforced by unit test):

`pay`, `get_policy`, `get_spent_today`, `get_audit_log`, `get_address`, `get_request`

- In Stage B2, `get_governance_status` was **removed** so zero governance/admin tools are exposed to autonomous agents. Governance happens strictly via the local CLI keychain workflow.
- `get_request` separates `signing_status` (`Signing` / `Signed` / `SigningAmbiguous`) from `broadcast_status` (`NotBroadcast` / `BroadcastPending` / `Confirmed` / `Unknown`), always sets `observation_verified: false`, and omits `unsigned_tx` and signature fields.
- `pay` requires `client_request_id`, refuses broadcast unless `--allow-broadcast` is passed, and never returns `signedTx` or signature scalars.

---

## CLI Governance & Event Inspection

```bash
# Read-only status & historical event inspection
agentfence status
agentfence governance
agentfence request 0
agentfence governance-events --tx <TX_HASH> --sender <SENDER_ACCOUNT>

# Policy & timelocked proposals (owner key stays in keychain)
agentfence apply agentfence.policy.json --register --dry-run
agentfence propose-register <AGENT> <PER_TX_WEI> <DAILY_CAP_WEI>
agentfence propose-dest <AGENT> <0xADDR>
agentfence propose-limits <AGENT> <PER_TX_WEI> <DAILY_CAP_WEI>
agentfence propose-reactivate <AGENT>
agentfence propose-delay <DELAY_NANOS>
agentfence execute-proposal <PROPOSAL_ID>
agentfence cancel-proposal <PROPOSAL_ID> [--signer-env GUARDIAN_ACCOUNT]
agentfence prune-invalidated [--limit 32]

# Emergency controls & ownership transfer
agentfence pause [--agent <AGENT>] [--signer-env GUARDIAN_ACCOUNT]
agentfence resume [--agent <AGENT>]
agentfence revoke <AGENT> [--signer-env GUARDIAN_ACCOUNT]
agentfence set-guardian <GUARDIAN_OR_NONE>
agentfence pause-global [--signer-env GUARDIAN_ACCOUNT]
agentfence resume-global
agentfence propose-owner <NEW_OWNER>
agentfence cancel-owner
agentfence accept-owner [--signer-env PENDING_OWNER_ACCOUNT]

# Agent spend (FCK only; trusted operator CLI)
agentfence pay <0xADDR> <AMOUNT_WEI> --request-id <ID> --intent-id <INTENT_ID> [--grant-file <PATH>] [--broadcast]
agentfence intent-status <INTENT_ID>
agentfence reconcile <INTENT_ID>
agentfence recover-intent <INTENT_ID> --confirm-stopped
```

> **Note on `governance-events`:** This command performs **transaction-based historical inspection** of finalized `EVENT_JSON:` receipts filtered to `CONTRACT_ACCOUNT`, deduplicated by `(receipt_id, log_index)`, with failed receipts explicitly labeled `"Receipt failed — event not applied."` It is **NOT** continuous monitoring or automatic guardian alerting.

---

## Honest Limitations

- **Not production-ready**; testnet + Sepolia ETH transfers only (no ERC-20, no mainnet).
- **Signing ≠ Ethereum settlement**; off-chain broadcast observations are unverified (`observation_verified = false`).
- **Omitted/`null` `initial_delay_nanos`** in `new()` is native-unit-tested, **not** WASM-runtime-verified.
- **`SIGNING_TIMEOUT` (600s) ≠ MPC 200-block yield timeout.**
- **Single-owner trust model**; two-step ownership transfer is **not** multisig security.
- **No TEE**; NEAR Chain Signatures MPC is the trust root for signing.
- **Stuck / ambiguous nonces** conservatively block subsequent sequential transactions (no unsafe auto-refund or automatic nonce release; nonce-fill recovery is deferred).
- **Emergency pause invalidates queued proposals** (owner must re-propose invalidated actions).
- **Daily request limit (`100/day`)** is a prototype bound; a compromised agent can exhaust its own daily quota (other agents remain isolated).
- **Contract cannot delete external NEAR access keys**; compromised FCKs must be deleted via `near account delete-key`.
- **Single smoke-test samples** are not performance benchmarks or formal verification.
- **Dashboard `owner.html`** is read-only + CLI command generator; it never signs or holds keys.

---

## License

MIT. See [LICENSE](LICENSE).
