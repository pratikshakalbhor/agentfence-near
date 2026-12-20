# Architecture (AgentFence V2)

> **Status:** Testnet prototype / security-engineering project on NEAR **testnet** + Ethereum **Sepolia**. Not audited production software. **Signing does not prove Ethereum settlement.**

## System Flow

```mermaid
flowchart TD
    Agent["LLM agent<br/>function-call key: request_spend only"]
    Contract["agentfence V2 contract<br/>(45 frozen WASM exports)<br/>policy + replay + nonce + rate + reserve + governance"]
    MPC["MPC contract<br/>v1.signer-prod.testnet<br/>sign"]
    EVM["Sepolia<br/>derived EVM address<br/>belongs to the CONTRACT"]
    Owner["Owner / Guardian<br/>near CLI keychain"]
    Dash["Owner dashboard (owner.html)<br/>read-only RPC + CLI command generator"]

    Agent -->|"request_spend(..., client_request_id)"| Contract
    Owner -->|"timelocked proposals / emergency pause<br/>via near CLI"| Contract
    Dash -.->|"read-only query views"| Contract
    Dash -.->|"copy/paste CLI cmds (no signing)"| Owner
    Contract -->|"policy / replay / gas / rate violation"| Blocked["Blocked + audit log (bounded)"]
    Contract -->|"policy ok (reserve + claim nonce)"| MPC
    MPC -->|"on_sign private callback"| Contract
    Contract -->|"SpendResult + signature"| Agent
    Agent -->|"verify hash + recovered signer<br/>optional broadcast"| EVM
```

## Frozen Contract ABI (45 Exports)

Accepted B1.1 artifact (`feat/agentfence-v2-governance` @ `c1e62185bbe47a4358c33e0112386ec649e3f99a`):
- Path: `contract/target/wasm32-unknown-unknown/release/agentfence.wasm`
- Size: **647,565 bytes**
- SHA-256: `53D0D716FBE3480C314B957AE7009F2BAFB62174D79F713CB6C45200AC14CA5C`
- Legacy exports removed: `add_destination`, `set_timelock_delay`

Initialization (`new(owner, mpc_account, initial_delay_nanos)`) is one-time and atomic during deploy. Bounds are `[600000000000, 604800000000000]` nanos (`10m` to `7d`); recommended default is **`3600000000000` (1 hour)**.

> **ABI note:** Omitted and explicit `null` `initial_delay_nanos` are **native-unit-tested, NOT WASM-runtime-verified**. All docs and generated commands pass an explicit numeric delay.

## Derived EVM Address

The MPC `sign` caller is the **contract account**, and the contract constructs the derivation path `evm-sepolia-<agent_account_id>`. Any direct call to `v1.signer-prod.testnet` by the agent derives against the **agent's** account and produces a different address unrelated to the treasury.

## Request Lifecycle & Conservative MPC Accounting

- **Mandatory replay protection:** `request_spend` requires `client_request_id` (`^[A-Za-z0-9._:-]{1,128}$`) bound to agent and parameters, plus strict sequential Ethereum nonces.
- **Gas requirement:** `MIN_REQUEST_PREPAID_GAS = 360 TGas`; SDK attaches `400 TGas`.
- **Rate limits (registered agents):** `20/min` requests, `5/min` blocked audit appends, `100/day` UTC day requests (prototype configuration, not production capacity). Unregistered callers cause zero persistent storage growth.
- **`on_sign` private callback:** Uses `env::promise_result_checked`. Opaque failures and malformed responses transition to `SigningAmbiguous` — **no automatic refund and no nonce release**.
- **`mark_signing_ambiguous(request_id)`:** Owner-only after `SIGNING_TIMEOUT = 600s`; does not release reservations or nonces.
  > **Timeout caveat:** `SIGNING_TIMEOUT` (**600s**) is **NOT equivalent** to NEAR MPC's `yield_timeout_length_in_blocks` (**200 blocks**).
- **Signing vs. settlement:** `report_broadcast` stores **unverified** off-chain observations (`observation_verified = false`). A `Confirmed` observation is never treated as proven Ethereum settlement across SDK, CLI, or MCP and never refunds reservations or releases nonces.

## Governance Lifecycle

- **Timelocked privilege expansions:** `propose_register_agent`, `propose_add_destination`, `propose_limit_increase`, `propose_reactivate_agent`, `propose_timelock_delay` (uses currently effective delay).
- **Immediate restrictive operations:** `set_policy` (reduction-only on already-registered agents), `remove_destination`, `set_paused`, `revoke_agent`, `emergency_pause_global`.
- **Guardian permissions (exact 4 mutations):** global emergency pause, per-agent pause, agent revocation, pending proposal cancellation. Guardian cannot resume, reactivate, register, raise limits, modify config, or authorize spends.
- **Two-step ownership transfer:** `propose_owner` → `accept_ownership` (or `cancel_ownership_transfer`). Increments `ownership_epoch` and invalidates prior-epoch proposals. **Not multisig.**
- **Version invalidation:** Real state changes bump `agent_policy_version`, `global_config_version`, or `ownership_epoch`; queued proposals with mismatched snapshots become stale and cannot execute (accepted trade-off: emergency pause invalidates queued proposals).
- **Proposal storage bounds:** `32` total retained (`28` agent-scoped max, `4` reserved for global config proposals), `8` per agent. Executed/cancelled records are deleted; stale records are removed via permissionless `prune_invalidated(limit)` (`limit <= 32`).
- **NEP-297 events:** Standard `agentfence-governance`, version `1.0.0`, logged via `EVENT_JSON:`.

## Client Integration

### SDK (`sdk/src/index.ts`) & Ambiguous Retry Policy

- `parseLosslessJson` preserves u64/nanosecond timestamps and delays as exact decimal strings across all RPC views.
- Typed V2 views (`getGovernanceStatus`, `getPendingProposals`, `getProposal`, `getAgentPolicyVersion`, `getRateWindow`, `getRequestByClientId`) and lossless governance call builders (`buildInitCall`, `buildPropose*Call`, etc.).
- **Retry policy (wired directly into `AgentFence.pay()` via `evaluateRetrySafety`):**
  1. **Pre-flight lookup:** `pay()` calls `getRequestByClientId(clientRequestId)`. If a `Signing`, `SigningAmbiguous`, or `Signed` record exists, `pay()` throws immediately with `retry_safety=stop_in_flight|stop_ambiguous|use_existing` without calling `request_spend`.
  2. **Pre-processing RPC failover only:** `requestSpendRpc` fails over only for clearly rejected pre-processing errors (`429`, `503`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`). Timeouts/aborts/resets are never auto-retried.
  3. **Post-failure lookup:** After an ambiguous `request_spend` failure, `pay()` performs a read-only `getRequestByClientId(clientRequestId)` lookup and evaluates `evaluateRetrySafety(...)`, surfacing the decision without retrying or generating a replacement ID.
  4. **Manual retry rule:** A missing record alone does not prove failure (`stop_unknown`). Explicit manual retry reusing the exact same `clientRequestId`, nonce, and parameters is allowed only once the original transaction is confirmed `failed`, no conflicting transaction is pending, and no request record exists.
  - Because CLI `pay`, MCP `pay`, and `agent/` all call `fence.pay()`, all payment paths inherit this protection.

### CLI (`cli/`)

- Read-only `status`, `audit`, `governance` (all 14 fields + versions + stale warnings), `request` (separates `signing_status` from unverified `broadcast_status`).
- `agentfence governance-events --tx <hash> --sender <account>`: fetches finalized `EXPERIMENTAL_tx_status`, parses `agentfence-governance` v`1.0.0` `EVENT_JSON:` logs filtered to `CONTRACT_ACCOUNT`, deduplicates by `(receipt_id, log_index)`, labels failed receipts `"Receipt failed — event not applied."`, and independently queries `get_proposal` / `get_governance_status` so deleted terminal records are never confused with active proposals. **Transaction-based historical inspection only — NOT continuous monitoring or automatic guardian alerting.**
- Owner/guardian writes (`propose-*`, `execute-proposal`, `cancel-proposal`, `prune-invalidated`, `pause`, `resume`, `revoke`, `set-guardian`, `pause-global`, `resume-global`, `propose-owner`, `cancel-owner`, `accept-owner`) execute solely through the local `near` CLI keychain.

### MCP Server (`mcp/`)

Exposes **exact 6-tool equality** (enforced by unit test; `get_governance_status` was removed in Stage B2):

`pay`, `get_policy`, `get_spent_today`, `get_audit_log`, `get_address`, `get_request`

- Zero owner or guardian admin tools are exposed to autonomous agents.
- `get_request` separates `signing_status` from `broadcast_status` (`observation_verified: false`) and omits `unsigned_tx` and signature fields.
- `pay` requires `client_request_id`, refuses broadcast without `--allow-broadcast`, and never returns `signedTx` or signature scalars.

### Read-Only Owner Dashboard (`dashboard/owner.html`)

- Queries public testnet RPC views (`query` only) and generates copyable PowerShell/Bash `near` CLI commands (including atomic deploy+init with explicit `initial_delay_nanos = 3600000000000`).
- Zero browser signing, zero private keys, zero wallet libraries, zero `localStorage`/`sessionStorage`/`indexedDB`.
- Strict input validation rejects shell metacharacters, malformed accounts/addresses/integers, out-of-range delays/prune limits; all dynamic output is HTML-escaped.
- Permanent offline tests live in `cli/tests/owner-dashboard.test.ts`.

## Live Testnet Smoke-Test Evidence (Separate by Artifact Hash)

Both entries are **single live smoke-test samples** (`protocol_version = 89`, `max_tx_gas = 500 TGas`, no Ethereum broadcast) — NOT benchmarks.

| Property | Report A — Pre-B1.1 (1h timelock) | Report B — Accepted B1.1 (10m explicit delay) |
|---|---|---|
| WASM SHA-256 | `C244AB55C291DAE6719ACCFA22D2CD5256AE219D65EC090A880A05D2F1FB3131` | `53D0D716FBE3480C314B957AE7009F2BAFB62174D79F713CB6C45200AC14CA5C` |
| WASM Size | `649,775 bytes` | `647,565 bytes` |
| Contract Account | `af-v2-smoke-c-67ffaa41.testnet` | `af-b11-c-324e52e8.testnet` |
| Deploy + Init TX | `AP84y4p5RYaBaLfcAiaXu11abd9ao1NqsozXKKP9J4Vj` | `CnQWhRDAJquQsYWC44V1FtC15btyJYJQ91FizQ2UnfkB` |
| Repeated `new()` reject | — | `G9JAs9zuwifry7v2HfCwdpvSivpXfPMXkidH9YGZN3qs` |
| Negative `350 TGas` TX | `J7VjaGgsTSzKkCrocSqpgeNRhV78p897944y2o7d7tvM` | `Gu9zkdXGK8XZp96vxMYBuJ5wD7vXFV8wfhs2BCrNSBCH` |
| Positive `400 TGas` TX | `f2i68jzUWtsB2m7c71cRNNDZFzVsFfKxqXY57p56VFQ` | `C88tEsrbFe13417cRmFP7SbFDSyzqbWEKfFXekG12CSk` |
| Recovered Signer == Derived | `0xb5D2DF19Facd76e0c5c87E9D0bEbE7eF1676111a` | `0x17437140e5151015B5a55967f43Db8215D438ef1` |
| MPC Deposit Refunded | `0.050 NEAR` (`-1 yoctoNEAR` net) | `0.050 NEAR` (`-1 yoctoNEAR` net) |

Historical V1 Sepolia broadcast (`0x388bc60903b143229dfdd9b3000c10b0a051d3a61668e340aaa7d45799608126`, block `12103743`) belongs to the prior V1 contract, not the V2 artifact.

## Remaining Security Limitations

- Testnet / Sepolia ETH only; not production-ready.
- Signing does not prove Ethereum settlement; off-chain observations are unverified.
- Omitted/`null` `initial_delay_nanos` is native-unit-tested, not WASM-runtime-verified.
- `SIGNING_TIMEOUT` (`600s`) ≠ MPC `yield_timeout_length_in_blocks` (`200 blocks`).
- Single-owner trust model; two-step ownership transfer is not multisig.
- No TEE; NEAR Chain Signatures MPC is the signing trust root.
- Ambiguous/stuck nonces conservatively block subsequent sequential transactions (nonce-fill recovery deferred).
- Emergency pause invalidates queued proposals (owner must re-propose).
- Contract cannot delete external NEAR access keys (delete compromised FCKs via `near account delete-key`).
- `agent.ts` passes Anthropic's `toolUse.id` as `clientRequestId` (stable within a tool call, but a later LLM turn would get a new ID); `demo-injection.ts` uses `Date.now()` per scenario run.
