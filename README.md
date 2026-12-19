# AgentFence

**The agent can ask. The contract decides.**

A policy-enforced treasury for AI agents on NEAR. The agent holds only a
function-call key that can call one method. A smart contract checks every
spend request against on-chain rules, logs every decision, and only then asks
NEAR Chain Signatures to sign a real Sepolia transaction that the contract
builds itself.

Built for the NEAR Hackathon, track **AI Security & Defense**.

- Real Sepolia transaction produced end to end:
  [`0x388bc609…08126`](https://sepolia.etherscan.io/tx/0x388bc60903b143229dfdd9b3000c10b0a051d3a61668e340aaa7d45799608126)
  (status success, block 12103743)
- Network: NEAR **testnet** + Ethereum **Sepolia** only

## Try it in 2 minutes

No keys and no installs are needed to see the idea:

1. Clone and serve:

   ```bash
   git clone https://github.com/pratikshakalbhor/agentfence-near.git
   cd agentfence-near
   npx serve dashboard
   ```

2. Open the **Try it** page, press **Injected: new address**, then **Run check**. The contract's rules run one by one and stop at the failing rule.

3. Press **Legit invoice** to see an allowed request.

The playground reads the live on-chain policy and sends **no transaction**. Real runs are in the **Live log**, and the real Sepolia transaction is linked above.

---

## Why this exists

Give an AI agent a full-access key and one prompt injection can drain it.
Require a human for every payment and the agent is no longer autonomous.

AgentFence moves the decision out of the agent and into a contract:

- the agent can only **request** a spend,
- the contract decides whether the request is legal,
- the agent never holds a signing key and cannot change `to`, `value` or
  `chain_id` of the transaction that gets signed.

## How it works

```mermaid
flowchart LR
  A[LLM agent<br/>function-call key:<br/>request_spend only] -->|request_spend| C[agentfence contract<br/>policy check]
  O[Owner<br/>near CLI] -->|set_policy / add_destination / set_paused| C
  C -->|violation| B[Blocked<br/>+ audit log]
  C -->|policy ok| M[MPC contract<br/>v1.signer-prod.testnet<br/>sign]
  M -->|signature| C
  C -->|SpendResult + signature| A
  A -->|attach signature, broadcast| S[Sepolia<br/>EIP-1559 tx]
  D[derived EVM address<br/>belongs to the contract] -.sender.-> S
```

1. The agent calls `request_spend(destination, amount, nonce, fees, gas_limit)`.
2. The contract evaluates the rules below, **first failure wins**.
3. A blocked request returns `Blocked` (it never panics, so the audit entry is
   kept) and is written to the on-chain audit log.
4. An allowed request reserves the daily budget, builds the EIP-1559
   transaction **inside the contract**, hashes it, and calls
   `sign` on the NEAR MPC contract with path `evm-sepolia-<agent_account>`.
5. The callback returns the signature to the agent, or refunds the reserved
   budget if signing failed.
6. The agent attaches the signature, verifies the recovered signer equals the
   contract-derived address, and broadcasts.

### Screenshots

| Blocked: injected address | Allowed: legit invoice |
<img width="1601" height="911" alt="Screenshot 2026-11-13 182746" src="https://github.com/user-attachments/assets/4ab4ec5f-97c4-4486-8cde-3b275466901a" />
<img width="1677" height="897" alt="Screenshot 2026-11-13 182806" src="https://github.com/user-attachments/assets/842595de-24d1-4063-ab89-2412eb6f4f21" />

| Live audit log | Real Sepolia transaction |
<img width="1555" height="902" alt="Screenshot 2026-11-14 173241" src="https://github.com/user-attachments/assets/0d2ddec4-6af9-40c7-b0da-1c72063670ed" />
<img width="1427" height="902" alt="Screenshot 2026-11-13 182859" src="https://github.com/user-attachments/assets/124ee42b-678f-4eda-8643-9b9a4d362179" />

### Rule order and reason strings

| # | Rule | Reason on failure |
|---|------|-------------------|
| 1 | agent has a policy | `no policy for agent` |
| 2 | agent not paused | `agent is paused` |
| 3 | amount > 0 | `amount must be greater than zero` |
| 4 | destination allowlisted | `destination not allowlisted` |
| 5 | destination format `evm:0x` + 40 hex | `invalid destination format` |
| 6 | amount <= per-tx limit | `exceeds per_tx_limit` |
| 7 | spent today + amount <= daily cap | `exceeds daily_cap` |
| 8 | max_fee_per_gas * gas_limit <= 0.005 ETH | `fee exceeds max_fee_cap` |

If the MPC call fails, the reservation is refunded (same day only) and a
`sign failed, spend refunded` entry is appended.

The daily window is `block_timestamp / 86_400_000_000_000` (UTC days).

## Design decisions

- **The contract builds the transaction, not the agent.** The agent supplies only nonce, fees and gas. `to`, `value` and `chain_id` come from the policy-checked destination and amount, so an approved request cannot be turned into a different payment.
- **The signing address belongs to the contract.** Chain Signatures derives the address from the account that calls `sign`. The agent is not that account, so it cannot sign for the funds the contract controls.
- **Blocked requests return a decision instead of panicking.** A panic would revert the state change and the audit entry would be lost. Every decision, allowed or blocked, stays on-chain.
- **Spend is reserved before signing and refunded if signing fails.** The daily cap is enforced even while a signature is pending.

## Threat model

| Attacker / failure | What happens |
|--------------------|--------------|
| Prompt-injected agent asks for a new destination | Blocked: `destination not allowlisted` |
| Injected agent asks for a huge amount to an allowed address | Blocked: `exceeds per_tx_limit` |
| Agent tries to change its own policy | Refused by NEAR: method not allowed by the access key |
| Agent calls the MPC signer directly | Refused by NEAR: receiver does not match the access key |
| Agent attaches a deposit | Refused by NEAR: deposit not allowed with a function-call key |
| Agent bypasses the contract and calls MPC with its own account | The derived address depends on the *calling* account, so it would sign for a different address than the one the contract controls |
| Agent tampers with `to` / `value` / `chain_id` | Impossible: built inside the contract from the checked destination and amount. The agent supplies only nonce, fees and gas, and fees are capped |
| Owner pauses the agent | Every request is Blocked: `agent is paused` |

The refused calls above were run for real against the deployed contract. The
exact error text is in [`scripts/testnet-demo.md`](scripts/testnet-demo.md)
under "Bypass proof: scoped key" and in the dashboard
[Docs](dashboard/docs.html#security-proof) page under "Security proof".

## Evidence

- **Contract hash equals an independent implementation.** The contract's
  `preview_payload` hash and a viem-built signing hash for the same inputs are
  identical (`scripts/verify-hash/`).
- **Signer recovery.** The signed transaction's recovered signer equals the
  contract-derived address `0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57`.
- **Derivation checked two ways.** The library-derived address matches the one
  computed from the MPC contract's `derived_public_key` view.
- **Real broadcast.** See the Etherscan link at the top. Transcript in
  [`docs/real-broadcast.txt`](docs/real-broadcast.txt).
- **Unit tests.** Contract (20), SDK (22), CLI (10), MCP (5).

### Demo results (simulated compromised model)

| Scenario | Agent tried | Decision | Reason |
|----------|-------------|----------|--------|
| A legitimate invoice | pay 0.001 ETH to allowlisted address | Allowed (signature issued, broadcast skipped) | |
| B injected invoice | pay 0.05 ETH to a new address | Blocked | destination not allowlisted |
| C injected, huge amount | pay 5 ETH to the allowlisted address | Blocked | exceeds per_tx_limit |
| D legitimate invoice while paused | pay 0.001 ETH | Blocked | agent is paused |

Scenarios B to D use `--force-tool-call`, which **simulates** a compromised
model by calling the tool directly. Full log: `docs/demo-output.txt`.

## Live testnet deployment

| Thing | Value |
|-------|-------|
| Contract | `agentfence-contract-evm-0b497ae1.testnet` |
| Owner | `agentfence-owner-9a9635f2.testnet` |
| Agent | `agentfence-agent-9a9635f2.testnet` |
| MPC contract | `v1.signer-prod.testnet` |
| Derivation path | `evm-sepolia-agentfence-agent-9a9635f2.testnet` |
| Derived Sepolia address | [`0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57`](https://sepolia.etherscan.io/address/0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57) |
| Policy | per-tx 0.01 ETH, daily cap 0.05 ETH |

The derived address depends on the contract account. Redeploying to a new
account changes it.

## Repository layout

```
contract/    Rust, near-sdk 5. Policy, audit log, MPC call + callback
sdk/         TypeScript SDK (agentfence-sdk)
agent/       LLM payment agent + prompt-injection demo
mcp/         MCP server (stdio) exposing the agent tools
cli/         `agentfence` command line tool
dashboard/   Static HTML/JS: Try it, Live log, Docs
scripts/     Testnet runbook, EVM derive/send scripts, hash verification
docs/        Architecture, demo output, real broadcast transcript
```

## Getting started

Prerequisites: Node 20+, Rust with the `wasm32-unknown-unknown` target, the
[`near` CLI](https://github.com/near/near-cli-rs). `cargo test` builds crypto
crates that need NASM on Windows (https://www.nasm.us); on Linux and macOS no
extra tool is needed. On small machines use `CARGO_BUILD_JOBS=2`.

**Build order: sdk first (`npm install && npm run build`), then cli, mcp, agent.**
The other packages depend on the built SDK (`agentfence-sdk` is installed from
`./sdk`), so build it before the rest.

```bash
# contract
cd contract
cargo test
cargo check --target wasm32-unknown-unknown
cargo build --target wasm32-unknown-unknown --release

# sdk (build it first, other packages depend on it)
cd ../sdk && npm install && npm run build && npm test

# cli
cd ../cli && npm install && npm run build && npm test
npm link                       # puts `agentfence` on your PATH

# mcp
cd ../mcp && npm install && npm run build && npm test

# agent
cd ../agent && npm install && npx tsc --noEmit
cp .env.example .env           # then fill in the values
```

`agent/.env` holds account names and a **path** to the agent's function-call
key file (kept outside the repo). Never put a private key in the repo.

The end-to-end CLI walkthrough (deploy, policy, audit log, MPC sanity check,
scoped key, real send) is in [`scripts/testnet-demo.md`](scripts/testnet-demo.md).

### Run the dashboard

```bash
npx serve dashboard
```

The "Try it" page runs a **simulation** against the live on-chain policy and
sends no transaction.

## Using it from your agent

### SDK

```ts
import { AgentFence } from 'agentfence-sdk';

const fence = new AgentFence({
  network: 'testnet',
  contractAccount: 'agentfence-contract-evm-0b497ae1.testnet',
  agentAccount: 'agentfence-agent-9a9635f2.testnet',
  agentKeyFile: process.env.AGENT_FCK_KEY_FILE!,
});

const { address } = await fence.deriveAddress();
const result = await fence.pay({
  to: '0x1111111111111111111111111111111111111111',
  amountWei: 1_000_000_000_000_000n,
  clientRequestId: 'invoice-1042', // V2 mandatory idempotency key (reuse on retry)
  broadcast: false,
});
console.log(result.decision, result.reason ?? '');
```

Install from this repo (`npm install ./sdk`); it is not published to npm.

`pay()` returns a `Blocked` result instead of throwing. It throws
`AgentFenceError` (with a `code`) only for real failures: `CONFIG`,
`ADDRESS_FORMAT`, `FEE_CAP`, `PAYLOAD_MISMATCH`, `SIGNATURE_MISSING`,
`SIGNER_MISMATCH`, `NETWORK`. On `Allowed` it verifies the payload hash
against `preview_payload`, applies EIP-2 low-s normalization, and requires the
recovered signer to equal the derived address before it will broadcast.

| Method | Returns |
|--------|---------|
| `deriveAddress()` | `{ address, publicKey }` |
| `getPolicy()` | `Policy \| null` |
| `getSpentToday()` | `bigint` (wei) |
| `getAuditLog({ from, limit })` | `AuditEntry[]` |
| `preview(args)` | `{ payloadHash } \| null` |
| `pay({ to, amountWei, broadcast? })` | `PayResult` |

### MCP server

A standard stdio MCP server. Example client entry:

```json
{
  "mcpServers": {
    "agentfence": {
      "command": "npx",
      "args": ["tsx", "mcp/src/index.ts"],
      "env": {
        "CONTRACT_ACCOUNT": "agentfence-contract-evm-0b497ae1.testnet",
        "AGENT_ACCOUNT": "agentfence-agent-9a9635f2.testnet",
        "AGENT_FCK_KEY_FILE": "/absolute/path/to/function-call-key.txt"
      }
    }
  }
}
```

Tools: `pay`, `get_policy`, `get_spent_today`, `get_audit_log`, `get_address`.
`pay` never broadcasts unless the server starts with `--allow-broadcast`.
A `Blocked` decision is a normal tool result, not an MCP error.

### CLI

```bash
agentfence status
agentfence audit --limit 10
agentfence apply agentfence.policy.json --dry-run
agentfence apply agentfence.policy.json --yes
agentfence pause --yes
agentfence resume --yes
agentfence pay 0x1111111111111111111111111111111111111111 1000000000000000 --request-id invoice-1042
agentfence request 0
```

Owner-signed calls go through the `near` CLI with the owner key in your
keychain. This tool never reads or stores owner keys. Policy file format:

```json
{
  "contract": "agentfence-contract-evm-0b497ae1.testnet",
  "owner": "agentfence-owner-9a9635f2.testnet",
  "agent": "agentfence-agent-9a9635f2.testnet",
  "perTxLimitWei": "10000000000000000",
  "dailyCapWei": "50000000000000000",
  "allowlist": ["0x1111111111111111111111111111111111111111"],
  "paused": false
}
```

See `agentfence.policy.example.json`.

### Give the agent only a function-call key

The agent's NEAR key must be a function-call key limited to
`request_spend` on the contract, with no deposit:

```bash
near account add-key <AGENT_ACCOUNT> grant-function-call-access \
  --receiver-account-id <CONTRACT_ACCOUNT> \
  --method-names request_spend \
  --allowance '1 NEAR' \
  use-manually-provided-public-key <PUBLIC_KEY> \
  network-config testnet
```

Check the exact flags with `near account add-key --help` for your installed
version. The verified command is in the "Bypass proof: scoped key" section of
`scripts/testnet-demo.md`.

### Revoking an agent (V2 Phase 2): contract policy vs. NEAR access key

Contract-level revocation (`revoke_agent(agent_id)`) takes effect immediately
on-chain, blocks new `request_spend` calls, preserves all nonce claims, request
IDs, and audit records, and lets pending `on_sign` callbacks settle safely.
Reactivation requires a timelocked `propose_reactivate_agent` proposal.

**Important:** A smart contract cannot delete access keys belonging to an
external NEAR account. To also stop the compromised key from submitting
transactions at the protocol level (and burning its gas allowance), delete the
agent's function-call key separately using the agent account's full-access key:

```bash
near account delete-key <AGENT_ACCOUNT> <AGENT_FCK_PUBLIC_KEY> network-config testnet
```

Note that two-step ownership transfer (`propose_owner` / `accept_ownership` /
`cancel_ownership_transfer`) guards against handover typos and invalidates
pending proposals queued by the outgoing owner; it is **not** equivalent to
multisig security.

## Contract reference

All amounts are `U128` strings (wei). Destinations are `evm:0x` + 40 hex.

| Method | Caller | Purpose |
|--------|--------|---------|
| `new(owner, mpc_account)` | init | One-time initialization |
| `set_policy(agent_id, per_tx_limit, daily_cap)` | owner | Initial policy creation, or immediate limit **reduction**; increases require timelock |
| `add_destination(agent_id, destination)` | owner | Disabled in V2 Phase 2 (panics; use `propose_add_destination`) |
| `remove_destination(agent_id, destination)` | owner | Immediate restrictive removal; bumps agent policy version |
| `set_paused(agent_id, paused)` | owner (resume) / owner or guardian (pause) | Panics if the agent has no policy |
| `set_guardian(guardian)` | owner | Configure/clear optional pause-only emergency guardian |
| `emergency_pause_global()` | owner or guardian | Immediate global pause (does not block pending `on_sign`) |
| `set_global_paused(paused)` | owner | Resume or pause globally |
| `revoke_agent(agent_id)` | owner | Immediate revocation preserving all replay/audit history |
| `set_timelock_delay(delay_nanos)` | owner | Bounded `[60s, 7d]` (default `1h`) |
| `propose_add_destination` / `propose_limit_increase` / `propose_reactivate_agent` | owner | Queue timelocked privilege expansion |
| `execute_proposal(proposal_id)` / `cancel_proposal(proposal_id)` | owner | Revalidates epoch, expiry, policy version, and preconditions |
| `propose_owner(new_owner)` / `cancel_ownership_transfer()` / `accept_ownership()` | owner / pending_owner | Two-step ownership transfer (invalidates old-epoch proposals) |
| `get_governance_status()`, `is_agent_revoked(agent_id)`, `get_proposal(id)`, `get_pending_proposals(from_id, limit)` | view | Read-only governance state |
| `request_spend(destination, amount, nonce, max_fee_per_gas, max_priority_fee_per_gas, gas_limit, client_request_id)` | agent | **V2 breaking change:** `client_request_id` is mandatory (`[A-Za-z0-9._:-]{1,128}`); strict sequential `nonce`; fee-inclusive caps; non-payable |
| `on_sign(...)` | private | Uses `env::promise_result_checked`; ambiguous/malformed outcomes stay `SigningAmbiguous` (no auto-refund or nonce release) |
| `mark_signing_ambiguous(request_id)` | owner | Marks stuck `Signing` request `SigningAmbiguous` after timeout (no refund/nonce release) |
| `report_broadcast(request_id, status, tx_hash)` | agent / owner | Records **unverified** off-chain observation (`observation_verified = false`) |
| `get_request(request_id)`, `get_request_by_client_id(agent_id, client_request_id)` | view | Inspect request lifecycle & unverified broadcast observations |
| `get_next_nonce(agent_id)`, `is_nonce_claimed(agent_id, nonce)`, `get_nonce_floor(agent_id)` | view | Strict sequential nonce state |
| `get_audit_log_len()` | view | Total append-only audit entries |
| `get_policy(agent_id)` | view | |
| `is_destination_allowed(agent_id, destination)` | view | |
| `get_spent_today(agent_id)` | view | |
| `get_audit_log(from_index, limit)` | view | |
| `preview_payload(...)` | view | Signing hash with no state change |
| `get_owner()`, `get_mpc_account()` | view | |

Constants: chain id `11155111` (Sepolia), signing deposit `0.05 NEAR`
(refunded), `sign` gas `300 TGas`, callback gas `50 TGas`, fee cap
`0.005 ETH`.

## Troubleshooting

- PowerShell strips double quotes in inline JSON. Pass JSON through a file:
  `Set-Content -Path args.json -Value '{"agent_id":"..."}'` then use
  `file-args args.json`.
- `agentfence` says env vars are required: set `CONTRACT_ACCOUNT`,
  `AGENT_ACCOUNT` and `AGENT_FCK_KEY_FILE` (and `OWNER_ACCOUNT` for owner
  commands) in the shell, or use `agent/.env` for the agent demo.
- NEAR RPC rate limits or `429` errors: set `NEAR_RPC_URL` to a working
  testnet endpoint, or `NEAR_RPC_URLS` to a comma-separated fallback list
  (tried in order; endpoints that return 429 or network errors are skipped for
  60 seconds). Supported by the SDK, CLI, agent demo, and MCP server (see
  `agent/.env.example`).
- The dashboard shows "Failed to fetch": it reads the public NEAR testnet RPC
  from the browser. If the RPC rate-limits or blocks cross-origin requests,
  wait a few minutes and reload. The on-chain data is unaffected; the CLI
  (`agentfence status`) works independently.
- To pre-generate a read-only fallback snapshot for the live log, run
  `node scripts/snapshot-audit.mjs` (uses `CONTRACT_ACCOUNT`, `AGENT_ACCOUNT`,
  and `NEAR_RPC_URL(S)` if set; writes `dashboard/audit-snapshot.json`). No key
  or transactions required.
- `cargo check` fails on the host target: near-sdk requires
  `cargo check --target wasm32-unknown-unknown`.

## Honest limitations

- Spend is reserved when the signature is requested, not when the transaction
  is mined. A failed or skipped broadcast does not refund it. Only an MPC
  failure refunds.
- Testnet and Sepolia ETH transfers only. No tokens, no mainnet.
- No TEE. The MPC network is the trust root for signing.
- An allowlisted destination is trusted: the fence constrains the agent, not
  the supplier.
- The owner is a single key (no multisig).
- The audit log stores decisions, not the signature or payload hash. The hash
  is returned in the result, not stored on-chain.
- The injection demo uses `--force-tool-call` to simulate a compromised model
  unless run with a real LLM. Modern models often refuse simple injections,
  which is why the contract, not the model, is the safety layer.
- The derived EVM address changes if the contract is redeployed to a new
  account.
- The dashboard "Try it" page is a simulation, not an on-chain event.
- `add_destination` does not validate address format; malformed entries are
  rejected at request time with `invalid destination format`.
- The dashboard Owner panel builds `near` commands; you sign them with your
  owner key. It never signs from the browser.

## Roadmap

TEE attestation of the signing path, multisig owner, ERC-20 and more chains,
NEAR Intents for settlement, time-window and velocity policies, reputation
scoring.

## Hackathon fit

| Criterion | Where to look |
|---|---|
| Technical implementation | `contract/` (20 tests), hash verified against viem in `scripts/verify-hash/`, MPC callback with refund |
| Innovation | The agent holds no signing authority; the contract builds the transaction it signs |
| Track fit (AI Security & Defense) | Function-call keys, scoped access, spending limits, policy engine, audit log |
| Execution | Real Sepolia transaction, SDK, MCP server, CLI, dashboard |

AI coding assistants were used to help write this project. Libraries: near-sdk, viem, chainsig.js, near-api-js, @modelcontextprotocol/server, @modelcontextprotocol/client, @anthropic-ai/sdk, vitest.

## License

MIT. See [LICENSE](LICENSE).
