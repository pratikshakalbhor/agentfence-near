//! `agentfence` — a policy-enforced agent treasury on NEAR (V2 Phase 2).
//!
//! Security properties:
//! - Fee-inclusive per-tx and daily cap accounting (`amount + max_fee`).
//! - Strict EIP-1559 fee & gas validation (`gas_limit == 21_000`,
//!   `0 < max_fee_per_gas`, `max_priority_fee_per_gas <= max_fee_per_gas`).
//! - Canonicalized, validated allowlist destinations (`evm:0x` + 40 lowercase hex).
//! - **Mandatory** `client_request_id` bound to `(agent_id, params_hash)` to reject
//!   duplicate and conflicting-parameter retries.
//! - **Strict sequential** Ethereum nonce allocation (`nonce == expected_nonce`),
//!   preventing jumps, gaps, `u64::MAX` poisoning, and in-flight collisions.
//! - **Conservative MPC failure handling** via `env::promise_result_checked`:
//!   opaque `PromiseResult::Failed` and malformed `Successful` responses move
//!   to `RequestStatus::SigningAmbiguous` (never auto-refunded or nonce-released).
//! - Owner-only `mark_signing_ambiguous(request_id)` for stuck `Signing` requests
//!   after `SIGNING_TIMEOUT_NANOS` (never refunds or releases nonces).
//! - Separate unverified off-chain `BroadcastStatus` observations.
//! - Per-agent rate limiting, unregistered-caller zero-storage rejection, and
//!   minimum liquid NEAR reserve checks.
//! - Explicit prepaid gas validation (`MIN_REQUEST_PREPAID_GAS = 360 TGas`).
//! - `O(limit)` indexed `get_audit_log`, decoupled `audit_counter`, and
//!   `get_audit_log_len`.
//! - **Phase 2 governance & access control:**
//!   - Optional pause-only emergency `guardian` + `global_paused` (never blocks
//!     pending `on_sign` callbacks or conservative accounting).
//!   - Explicit contract-level agent revocation preserving all replay history.
//!   - Bounded, configurable timelock (default 1h) for privilege expansions
//!     (`AddDestination`, `IncreaseLimits`, `ReactivateAgent`) with immediate
//!     restrictive actions and per-agent policy-version stale-proposal checks.
//!   - Two-step ownership transfer (`propose_owner` / `accept_ownership` /
//!     `cancel_ownership_transfer`) invalidating outgoing-owner proposals.

mod audit;
mod policy;

pub use audit::{
    AuditEntry, BroadcastStatus, ClientRequestBinding, Decision, GovernanceAction,
    GovernanceProposal, GovernanceStatus, ProposalStatus, RateWindow, RequestRecord, RequestStatus,
    SignResult, SignatureOut, SpendResult,
};
pub use policy::{Policy, SpendWindow};

use near_sdk::json_types::U128;
use near_sdk::store::{IterableMap, LookupSet, Vector};
use near_sdk::{
    env, near, require, AccountId, BorshStorageKey, Gas, NearToken, PanicOnDefault, Promise,
    PromiseOrValue,
};
use omni_transaction::evm::utils::parse_eth_address;
use omni_transaction::{TransactionBuilder, TxBuilder, EVM};

/// Nanoseconds per UTC day, used to derive the current `day_index`.
const NANOS_PER_DAY: u64 = 86_400_000_000_000;
/// Timeout after which the owner may mark a stuck `Signing` request ambiguous
/// (10 minutes — comfortably beyond NEAR's ~200-block yield timeout).
const SIGNING_TIMEOUT_NANOS: u64 = 600_000_000_000;

/// Gas attached to the outbound MPC `sign` call (300 TGas).
/// Note: NEAR protocol v83 (`nearcore 2.11.0`) raised `max_total_prepaid_gas`
/// from 300 TGas to 1,000 TGas (1 PGas), allowing 300 + 50 + execution overhead.
const SIGN_GAS: Gas = Gas::from_tgas(300);
/// Gas reserved for the `on_sign` callback (50 TGas).
const ON_SIGN_GAS: Gas = Gas::from_tgas(50);
/// Minimum prepaid gas required on `request_spend` (`SIGN_GAS + ON_SIGN_GAS + 10 TGas`).
const MIN_REQUEST_PREPAID_GAS: Gas = Gas::from_tgas(360);
/// Maximum MPC callback response bytes read by `env::promise_result_checked`.
const MAX_MPC_RESPONSE_BYTES: usize = 4_096;

/// MPC `sign` attached deposit: 0.05 NEAR in yoctoNEAR.
/// Observed refunded in full on `v1.signer-prod.testnet` (see `scripts/testnet-demo.md`),
/// but temporarily locked per concurrent in-flight signing call.
const SIGN_DEPOSIT_YOCTO: u128 = 50_000_000_000_000_000_000_000;
/// Conservative upper bound on storage bytes added by one accepted request
/// lifecycle (measured max ≈ 1,496 B; 2,000 B adds ~34% headroom).
const MAX_REQUEST_STORAGE_BYTES: u128 = 2_000;
/// Conservative upper bound on storage bytes added by one persistent `Blocked`
/// audit record (measured ≈ 331 B incl. initial `RateWindow`; 512 B adds margin).
const MAX_BLOCKED_AUDIT_STORAGE_BYTES: u128 = 512;
/// Minimum liquid NEAR buffer required beyond storage staking + pending MPC deposits.
const MIN_CONTRACT_RESERVE_YOCTO: u128 = 100_000_000_000_000_000_000_000;

/// EVM chain id: Sepolia.
const CHAIN_ID_SEPOLIA: u64 = 11_155_111;
/// Gas limit for plain native ETH transfers (empty calldata).
const ETH_TRANSFER_GAS_LIMIT: u64 = 21_000;
/// Hard cap on total transaction fees (max fee × gas limit), in wei.
const MAX_FEE_WEI: u128 = 5_000_000_000_000_000;

/// Maximum byte length of a mandatory `client_request_id`.
const MAX_CLIENT_REQUEST_ID_LEN: usize = 128;

/// Per-agent rate-limit window duration (1 minute).
const RATE_WINDOW_NANOS: u64 = 60_000_000_000;
/// Maximum `request_spend` calls accepted per agent per minute window.
const MAX_REQUESTS_PER_WINDOW: u32 = 20;
/// Maximum persistent `Blocked` audit entries written per agent per minute window.
const MAX_BLOCKED_AUDITS_PER_WINDOW: u32 = 5;
/// Maximum registered-agent `request_spend` attempts per UTC day (prototype config).
const MAX_REQUESTS_PER_DAY: u32 = 100;

/// Default timelock delay for governance proposals (1 hour).
const DEFAULT_TIMELOCK_DELAY_NANOS: u64 = 3_600_000_000_000;
/// Minimum allowed configurable timelock delay (10 minutes).
const MIN_TIMELOCK_DELAY_NANOS: u64 = 600_000_000_000;
/// Maximum allowed configurable timelock delay (7 days).
const MAX_TIMELOCK_DELAY_NANOS: u64 = 7 * NANOS_PER_DAY;
/// Maximum number of retained governance proposal records globally (incl. invalidated).
const MAX_RETAINED_PROPOSALS: u64 = 32;
/// Maximum number of retained agent-scoped proposals globally (reserves 4 slots
/// out of 32 for non-agent-scoped global governance proposals).
const MAX_AGENT_RETAINED_PROPOSALS: u64 = 28;
/// Maximum number of retained agent-scoped governance proposals per agent.
const MAX_PENDING_PROPOSALS_PER_AGENT: u64 = 8;
/// Hard bound on removals per `prune_invalidated` call.
const MAX_PRUNE: u64 = 32;
/// Exact byte length of canonical `"evm:0x" + 40 hex` destination string.
const MAX_DESTINATION_LEN: usize = 46;
/// Hard bound on serialized Borsh bytes for any single governance proposal.
const MAX_PROPOSAL_SERIALIZED_BYTES: usize = 512;
/// Hard bound on emitted NEP-297 governance event log bytes (well under NEAR's 16,384 B limit).
const MAX_EVENT_LOG_BYTES: usize = 1_024;
/// Conservative upper bound on storage bytes added by one largest governance proposal
/// (including `IterableMap` index entry and `Vec<u64>` retained-ID slot).
/// Verified by `measure_largest_governance_proposal_storage` unit test.
const MAX_PROPOSAL_STORAGE_BYTES: u128 = 1_024;

/// NEP-297 event metadata for governance events.
const GOV_EVENT_STANDARD: &str = "agentfence-governance";
const GOV_EVENT_VERSION: &str = "1.0.0";

/// Emit a NEP-297-compatible structured JSON governance event, enforcing
/// `MAX_EVENT_LOG_BYTES` so events always fit inside NEAR runtime log limits.
fn emit_governance_event(event: &str, data: near_sdk::serde_json::Value) {
    let payload = near_sdk::serde_json::json!({
        "standard": GOV_EVENT_STANDARD,
        "version": GOV_EVENT_VERSION,
        "event": event,
        "data": [data],
    });
    let line = format!("EVENT_JSON:{payload}");
    require!(
        line.len() <= MAX_EVENT_LOG_BYTES,
        "governance event exceeds MAX_EVENT_LOG_BYTES"
    );
    env::log_str(&line);
}

/// Unique storage prefixes, one variant per collection.
#[near(serializers = [borsh])]
#[derive(BorshStorageKey)]
enum StorageKey {
    Policies,
    SpendWindows,
    Allowlist,
    AuditLog,
    Requests,
    ClientRequests,
    NonceClaims,
    NonceFloors,
    NextNonces,
    RateWindows,
    RevokedAgents,
    AgentPolicyVersions,
    GovernanceProposals,
}

/// The `agentfence` contract state (V2 Phase 2).
#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Contract {
    /// Account that owns the fence and sets policies.
    pub owner: AccountId,
    /// The Chain Signatures MPC contract (e.g. `v1.signer-prod.testnet`).
    pub mpc_account: AccountId,
    /// Spend policies keyed by agent account.
    policies: IterableMap<AccountId, Policy>,
    /// Spend windows keyed by agent account (UTC-day authorization-time limits).
    spend_windows: IterableMap<AccountId, SpendWindow>,
    /// Allowed `"<agent_id>|<lowercase_destination>"` pairs.
    allowlist: LookupSet<String>,
    /// Append-only audit log.
    audit_log: Vector<AuditEntry>,
    /// Monotonic audit identifier counter (decoupled from `audit_log.len()`).
    audit_counter: u64,
    /// Spend request records keyed by contract `request_id`.
    requests: IterableMap<u64, RequestRecord>,
    /// Monotonic counter for generating unique contract `request_id` values.
    request_counter: u64,
    /// Mandatory idempotency map: `"<agent_id>|<client_request_id>" -> ClientRequestBinding`.
    client_requests: IterableMap<String, ClientRequestBinding>,
    /// Ethereum nonce claims: `"<agent_id>|<evm_nonce>" -> request_id`.
    /// Never released on ambiguous failures or unverified broadcast reports.
    nonce_claims: IterableMap<String, u64>,
    /// Owner-controlled minimum accepted Ethereum nonce per agent (recovery only).
    nonce_floors: IterableMap<AccountId, u64>,
    /// Next strict sequential Ethereum nonce per agent (advances synchronously on request).
    next_nonces: IterableMap<AccountId, u64>,
    /// Per-agent fixed-window rate limiter state.
    rate_windows: IterableMap<AccountId, RateWindow>,
    /// Number of requests currently in `RequestStatus::Signing` (for MPC deposit accounting).
    pending_sign_count: u64,
    /// Proposed owner account awaiting two-step `accept_ownership`.
    pending_owner: Option<AccountId>,
    /// Optional emergency guardian account (pause-only authority).
    guardian: Option<AccountId>,
    /// Whether the entire contract is under emergency pause.
    global_paused: bool,
    /// Monotonic epoch incremented on each completed ownership transfer.
    ownership_epoch: u64,
    /// Monotonic version incremented on global configuration changes (e.g. timelock delay).
    global_config_version: u64,
    /// Configurable, bounded timelock delay for governance proposals (nanos).
    timelock_delay_nanos: u64,
    /// Revoked agents (separate set to keep `Policy` Borsh/JSON layout unchanged).
    revoked_agents: LookupSet<AccountId>,
    /// Count of currently revoked agents.
    revoked_agents_count: u64,
    /// Per-agent monotonic version bumped on every relevant policy mutation so
    /// stale proposals cannot execute.
    agent_policy_versions: IterableMap<AccountId, u64>,
    /// Retained governance proposals keyed by monotonic `proposal_id`.
    /// Executed, cancelled, and cleaned invalidated proposals are removed.
    proposals: IterableMap<u64, GovernanceProposal>,
    /// Monotonic counter for unique governance proposal IDs (never reused).
    proposal_counter: u64,
    /// Bounded index of actual retained proposal IDs (mirrors `proposals` keys,
    /// max `MAX_RETAINED_PROPOSALS = 32`, never reset on ownership transfer).
    retained_proposal_ids: Vec<u64>,
}

#[near]
impl Contract {
    /// Initialize a new V2 fence owned by `owner`, using `mpc_account` for
    /// Chain Signatures.
    ///
    /// `initial_delay_nanos` is optional:
    /// - `None` (omitted or JSON `null`) defaults to `DEFAULT_TIMELOCK_DELAY_NANOS` (1 hour).
    /// - `Some(delay)` must satisfy `[MIN_TIMELOCK_DELAY_NANOS, MAX_TIMELOCK_DELAY_NANOS]`
    ///   (inclusive: 10 minutes to 7 days).
    ///
    /// Security / initialization trust assumptions:
    /// - `#[init]` enforces single-use initialization (`state_exists()` check
    ///   generated by `near-sdk`) so repeated initialization panics on-chain.
    /// - **Uninitialized-contract takeover risk**: if WASM is deployed without
    ///   calling `new` atomically in the same transaction, any account could
    ///   call `new` first and claim ownership. Always deploy and initialize
    ///   atomically (`near contract deploy ... with-init-call new ...`).
    /// - After initialization, all timelock delay changes must go through
    ///   `propose_timelock_delay` + `execute_proposal`; no post-init bypass exists.
    #[init]
    pub fn new(owner: AccountId, mpc_account: AccountId, initial_delay_nanos: Option<u64>) -> Self {
        let timelock_delay_nanos = initial_delay_nanos.unwrap_or(DEFAULT_TIMELOCK_DELAY_NANOS);
        require!(
            (MIN_TIMELOCK_DELAY_NANOS..=MAX_TIMELOCK_DELAY_NANOS).contains(&timelock_delay_nanos),
            "initial timelock delay out of allowed bounds"
        );
        Self {
            owner,
            mpc_account,
            policies: IterableMap::new(StorageKey::Policies),
            spend_windows: IterableMap::new(StorageKey::SpendWindows),
            allowlist: LookupSet::new(StorageKey::Allowlist),
            audit_log: Vector::new(StorageKey::AuditLog),
            audit_counter: 0,
            requests: IterableMap::new(StorageKey::Requests),
            request_counter: 0,
            client_requests: IterableMap::new(StorageKey::ClientRequests),
            nonce_claims: IterableMap::new(StorageKey::NonceClaims),
            nonce_floors: IterableMap::new(StorageKey::NonceFloors),
            next_nonces: IterableMap::new(StorageKey::NextNonces),
            rate_windows: IterableMap::new(StorageKey::RateWindows),
            pending_sign_count: 0,
            pending_owner: None,
            guardian: None,
            global_paused: false,
            ownership_epoch: 0,
            global_config_version: 0,
            timelock_delay_nanos,
            revoked_agents: LookupSet::new(StorageKey::RevokedAgents),
            revoked_agents_count: 0,
            agent_policy_versions: IterableMap::new(StorageKey::AgentPolicyVersions),
            proposals: IterableMap::new(StorageKey::GovernanceProposals),
            proposal_counter: 0,
            retained_proposal_ids: Vec::new(),
        }
    }

    /// Panic with a clear message unless the caller is the owner.
    fn require_owner(&self) {
        require!(
            env::predecessor_account_id() == self.owner,
            "only the owner may call this method"
        );
    }

    /// Panic unless the caller is the owner or the configured emergency guardian.
    fn require_owner_or_guardian(&self) {
        let caller = env::predecessor_account_id();
        let is_guardian = self.guardian.as_ref() == Some(&caller);
        require!(
            caller == self.owner || is_guardian,
            "only the owner or guardian may call this method"
        );
    }

    /// Current policy version for `agent_id` (defaults to 0).
    fn agent_policy_version(&self, agent_id: &AccountId) -> u64 {
        self.agent_policy_versions
            .get(agent_id)
            .copied()
            .unwrap_or(0)
    }

    /// Increment `agent_id`'s policy version after every relevant policy mutation
    /// so stale proposals fail revalidation at execution time.
    fn bump_agent_policy_version(&mut self, agent_id: &AccountId) {
        let next = self
            .agent_policy_version(agent_id)
            .checked_add(1)
            .expect("agent_policy_version overflow");
        self.agent_policy_versions.insert(agent_id.clone(), next);
    }

    /// Return the invalidation reason for a retained proposal, or `None` if valid.
    /// Every proposal checks `ownership_epoch` AND `global_config_version`;
    /// agent-scoped proposals additionally check `agent_policy_version`.
    fn proposal_invalidation_reason(&self, p: &GovernanceProposal) -> Option<&'static str> {
        if p.ownership_epoch != self.ownership_epoch {
            return Some("ownership_epoch_changed");
        }
        if p.global_config_version != self.global_config_version {
            return Some("global_config_version_changed");
        }
        if let Some(agent_id) = p.action.agent_id() {
            if p.agent_policy_version != Some(self.agent_policy_version(agent_id)) {
                return Some("agent_policy_version_changed");
            }
        }
        None
    }

    /// Count actual retained agent-scoped proposals across all agents
    /// (including invalidated records until pruned).
    fn total_agent_retained_proposal_count(&self) -> u64 {
        let mut count: u64 = 0;
        for id in &self.retained_proposal_ids {
            if let Some(p) = self.proposals.get(id) {
                if p.action.agent_id().is_some() {
                    count = count.saturating_add(1);
                }
            }
        }
        count
    }

    /// Count actual retained proposal records targeting `agent_id`
    /// (including invalidated records until cleaned).
    fn agent_retained_proposal_count(&self, agent_id: &AccountId) -> u64 {
        let mut count: u64 = 0;
        for id in &self.retained_proposal_ids {
            if let Some(p) = self.proposals.get(id) {
                if p.action.agent_id() == Some(agent_id) {
                    count = count.saturating_add(1);
                }
            }
        }
        count
    }

    /// Count currently valid (non-invalidated) pending proposals.
    fn live_pending_proposal_count(&self) -> u64 {
        let mut count: u64 = 0;
        for id in &self.retained_proposal_ids {
            if let Some(p) = self.proposals.get(id) {
                if self.proposal_invalidation_reason(p).is_none() {
                    count = count.saturating_add(1);
                }
            }
        }
        count
    }

    /// Remove a proposal record from both `proposals` and `retained_proposal_ids`.
    fn remove_retained_proposal(&mut self, proposal_id: u64) -> Option<GovernanceProposal> {
        if let Some(pos) = self
            .retained_proposal_ids
            .iter()
            .position(|&x| x == proposal_id)
        {
            self.retained_proposal_ids.swap_remove(pos);
        }
        self.proposals.remove(&proposal_id)
    }

    /// Queue a validated timelocked governance proposal with strict storage bounds.
    fn create_proposal(&mut self, action: GovernanceAction) -> GovernanceProposal {
        self.require_owner();
        let retained_len = self.proposals.len() as u64;
        require!(
            retained_len == self.retained_proposal_ids.len() as u64,
            "retained proposal index invariant violated"
        );
        require!(
            retained_len < MAX_RETAINED_PROPOSALS,
            "max retained proposals reached"
        );
        if let Some(target_agent) = action.agent_id() {
            require!(
                self.total_agent_retained_proposal_count() < MAX_AGENT_RETAINED_PROPOSALS,
                "max agent-scoped retained proposals reached (4 slots reserved for global governance)"
            );
            require!(
                self.agent_retained_proposal_count(target_agent) < MAX_PENDING_PROPOSALS_PER_AGENT,
                "max pending proposals per agent reached"
            );
        }
        let reserve_needed = MAX_PROPOSAL_STORAGE_BYTES
            .saturating_mul(env::storage_byte_cost().as_yoctonear())
            .saturating_add(MIN_CONTRACT_RESERVE_YOCTO);
        require!(
            self.available_near_for_new_sign() >= reserve_needed,
            "insufficient contract NEAR reserve for governance proposal"
        );

        let id = self.proposal_counter;
        self.proposal_counter = self
            .proposal_counter
            .checked_add(1)
            .expect("proposal_counter overflow");
        require!(
            !self.retained_proposal_ids.contains(&id),
            "duplicate retained proposal id"
        );

        let now = env::block_timestamp();
        let execute_after = now.saturating_add(self.timelock_delay_nanos);
        let agent_policy_version = action
            .agent_id()
            .map(|agent_id| self.agent_policy_version(agent_id));
        let action_kind = action.kind();
        let target_agent = action.agent_id().map(|a| a.to_string());
        let proposal = GovernanceProposal {
            id,
            action,
            status: ProposalStatus::Pending,
            proposer: self.owner.clone(),
            ownership_epoch: self.ownership_epoch,
            agent_policy_version,
            global_config_version: self.global_config_version,
            created_at: now,
            execute_after,
        };
        let serialized =
            near_sdk::borsh::to_vec(&proposal).expect("failed to serialize governance proposal");
        require!(
            serialized.len() <= MAX_PROPOSAL_SERIALIZED_BYTES,
            "governance proposal exceeds MAX_PROPOSAL_SERIALIZED_BYTES"
        );
        self.proposals.insert(id, proposal.clone());
        self.retained_proposal_ids.push(id);
        emit_governance_event(
            "proposal_created",
            near_sdk::serde_json::json!({
                "proposal_id": id,
                "action_kind": action_kind,
                "agent_id": target_agent,
                "proposer": self.owner.to_string(),
                "ownership_epoch": self.ownership_epoch,
                "agent_policy_version": agent_policy_version,
                "global_config_version": self.global_config_version,
                "execute_after": execute_after.to_string(),
            }),
        );
        proposal
    }

    /// Allowlist key for an agent/destination pair (canonicalized to lowercase).
    /// NEAR `AccountId` forbids `|`, so this delimiter is unambiguous.
    fn allowlist_key(agent_id: &AccountId, destination: &str) -> String {
        format!("{agent_id}|{}", destination.to_ascii_lowercase())
    }

    /// Idempotency key for an agent/client_request_id pair.
    fn client_request_key(agent_id: &AccountId, client_request_id: &str) -> String {
        format!("{agent_id}|{client_request_id}")
    }

    /// Nonce-claim key for an agent/Ethereum nonce pair.
    fn nonce_claim_key(agent_id: &AccountId, nonce: u64) -> String {
        format!("{agent_id}|{nonce}")
    }

    /// Canonicalize a valid `"evm:0x" + 40 hex` destination to lowercase.
    fn canonical_destination(destination: &str) -> Option<String> {
        if destination.len() != MAX_DESTINATION_LEN {
            return None;
        }
        let hex = destination.strip_prefix("evm:0x")?;
        if hex.len() != 40 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        Some(format!("evm:0x{}", hex.to_ascii_lowercase()))
    }

    /// Parse `"evm:0x"` + 40 hex chars into a 20-byte address.
    fn parse_destination(destination: &str) -> Option<[u8; 20]> {
        let hex = destination.strip_prefix("evm:0x")?;
        if hex.len() != 40 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        Some(parse_eth_address(hex))
    }

    /// Validate a mandatory `client_request_id`: 1..=128 ASCII chars in `[A-Za-z0-9._:-]`.
    fn validate_client_request_id(id: &str) -> bool {
        !id.is_empty()
            && id.len() <= MAX_CLIENT_REQUEST_ID_LEN
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    }

    /// Validate an Ethereum transaction hash (`"0x"` + 64 ASCII hex chars).
    fn is_valid_tx_hash(tx_hash: &str) -> bool {
        match tx_hash.strip_prefix("0x") {
            Some(hex) => hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()),
            None => false,
        }
    }

    /// Validate the structural encoding of a decoded MPC signature.
    ///
    /// This is intentionally dependency-free and SDK-compatible:
    /// - compressed point: exactly `02|03` + 64 ASCII hex chars (any case);
    /// - scalar `s`: 1..=64 ASCII hex chars (leading zeroes may be omitted);
    /// - both `r` (point x-coordinate) and `s` must lie in `[1, n-1]` for
    ///   secp256k1 group order `n`;
    /// - `recovery_id ∈ {0, 1}`.
    ///
    /// Point-prefix parity is deliberately **not** required to agree with
    /// `recovery_id`, and high-S is accepted, preserving existing MPC/SDK
    /// compatibility (the SDK validates again and low-S normalizes).
    fn is_valid_sign_result(sig: &SignResult) -> bool {
        const SECP256K1_N: [u8; 32] = [
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xfe, 0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c,
            0xd0, 0x36, 0x41, 0x41,
        ];

        fn hex_nibble(b: u8) -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            }
        }

        fn parse_hex_32(hex: &str) -> Option<[u8; 32]> {
            if hex.is_empty() || hex.len() > 64 {
                return None;
            }
            let mut padded = String::with_capacity(64);
            for _ in hex.len()..64 {
                padded.push('0');
            }
            padded.push_str(hex);
            let bytes = padded.as_bytes();
            let mut out = [0u8; 32];
            for i in 0..32 {
                let hi = hex_nibble(bytes[2 * i])?;
                let lo = hex_nibble(bytes[2 * i + 1])?;
                out[i] = (hi << 4) | lo;
            }
            Some(out)
        }

        fn in_scalar_range(value: &[u8; 32]) -> bool {
            value.iter().any(|&b| b != 0) && *value < SECP256K1_N
        }

        if sig.recovery_id != 0 && sig.recovery_id != 1 {
            return false;
        }

        let point = sig.big_r.affine_point.as_bytes();
        if point.len() != 66 || (point[0] != b'0' || (point[1] != b'2' && point[1] != b'3')) {
            return false;
        }
        let point_hex = match std::str::from_utf8(&point[2..]) {
            Ok(s) => s,
            Err(_) => return false,
        };
        let r = match parse_hex_32(point_hex) {
            Some(v) => v,
            None => return false,
        };
        if !in_scalar_range(&r) {
            return false;
        }

        let s = match parse_hex_32(&sig.s.scalar) {
            Some(v) => v,
            None => return false,
        };
        in_scalar_range(&s)
    }

    /// Canonical parameter fingerprint used to bind a `client_request_id` to
    /// exact transaction parameters (even before full tx construction).
    fn params_hash(
        destination: &str,
        amount: U128,
        nonce: u64,
        max_fee_per_gas: U128,
        max_priority_fee_per_gas: U128,
        gas_limit: u64,
    ) -> String {
        let canonical = format!(
            "{}|{}|{}|{}|{}|{}",
            destination.to_ascii_lowercase(),
            amount.0,
            nonce,
            max_fee_per_gas.0,
            max_priority_fee_per_gas.0,
            gas_limit
        );
        hex_bytes(&env::keccak256(canonical.as_bytes()))
    }

    /// Build a `Blocked` `SpendResult` with no signature or payload.
    fn blocked_result(reason: &str) -> SpendResult {
        SpendResult {
            decision: Decision::Blocked,
            reason: Some(reason.to_string()),
            signature: None,
            payload_hash: None,
            unsigned_tx: None,
        }
    }

    /// Current liquid NEAR balance available beyond storage staking and
    /// temporarily locked deposits for pending MPC signing calls.
    fn available_near_for_new_sign(&self) -> u128 {
        let total = env::account_balance().as_yoctonear();
        let locked_staking = env::account_locked_balance().as_yoctonear();
        let storage_cost = u128::from(env::storage_usage())
            .saturating_mul(env::storage_byte_cost().as_yoctonear());
        let pending_deposits =
            u128::from(self.pending_sign_count).saturating_mul(SIGN_DEPOSIT_YOCTO);
        let encumbered = locked_staking
            .saturating_add(storage_cost)
            .saturating_add(pending_deposits);
        total.saturating_sub(encumbered)
    }

    /// Build the unsigned EVM (Sepolia) transaction and its keccak256
    /// signing hash. Pure: no state change. Returns `None` for a malformed
    /// destination.
    fn build_unsigned_tx(
        destination: &str,
        amount: U128,
        nonce: u64,
        max_fee_per_gas: U128,
        max_priority_fee_per_gas: U128,
        gas_limit: u64,
    ) -> Option<(Vec<u8>, Vec<u8>)> {
        let to = Self::parse_destination(destination)?;
        let tx = TransactionBuilder::new::<EVM>()
            .chain_id(CHAIN_ID_SEPOLIA)
            .nonce(nonce)
            .to(to)
            .value(amount.0)
            .input(vec![])
            .max_fee_per_gas(max_fee_per_gas.0)
            .max_priority_fee_per_gas(max_priority_fee_per_gas.0)
            .gas_limit(gas_limit as u128)
            .build();
        let unsigned = tx.build_for_signing();
        let hash = env::keccak256(&unsigned);
        Some((unsigned, hash))
    }

    /// Record a blocked decision respecting both the per-window persistent audit
    /// cap and the protected liquid NEAR reserve. Always emits `env::log_str`.
    fn record_blocked_bounded(
        &mut self,
        agent_id: &AccountId,
        rate: &mut RateWindow,
        destination: &str,
        amount: U128,
        reason: &str,
    ) {
        let audit_reserve_needed = MAX_BLOCKED_AUDIT_STORAGE_BYTES
            .saturating_mul(env::storage_byte_cost().as_yoctonear())
            .saturating_add(MIN_CONTRACT_RESERVE_YOCTO);
        let can_persist = rate.blocked_audit_count < MAX_BLOCKED_AUDITS_PER_WINDOW
            && self.available_near_for_new_sign() >= audit_reserve_needed;
        if can_persist {
            rate.blocked_audit_count = rate.blocked_audit_count.saturating_add(1);
            self.rate_windows.insert(agent_id.clone(), *rate);
            self.record_audit(
                agent_id,
                destination,
                amount,
                Decision::Blocked,
                Some(reason.to_string()),
            );
        } else {
            self.rate_windows.insert(agent_id.clone(), *rate);
            env::log_str(&format!(
                "request_spend decision=Blocked audit_capped=true agent_id={agent_id} amount={} reason={reason}",
                amount.0
            ));
        }
    }

    // ----------------------------------------- governance & admin (Phase 2.1)
    // ------------------------------------------------------------------------

    /// Configure or clear the optional emergency guardian account (owner-only).
    /// Guardian permissions (exact):
    /// 1. `emergency_pause_global`
    /// 2. `set_paused(agent_id, true)`
    /// 3. `revoke_agent(agent_id)`
    /// 4. `cancel_proposal(proposal_id)`
    /// Plus maintenance-only `cleanup_invalidated_proposals(max_cleanup)`.
    /// The guardian CANNOT resume, reactivate, register agents, increase limits,
    /// add destinations, change ownership/config/MPC/nonce floor, refund, or pay.
    pub fn set_guardian(&mut self, guardian: Option<AccountId>) {
        self.require_owner();
        self.guardian = guardian.clone();
        emit_governance_event(
            "guardian_updated",
            near_sdk::serde_json::json!({
                "guardian": guardian.map(|g| g.to_string()),
                "caller": env::predecessor_account_id().to_string(),
            }),
        );
    }

    /// Activate global emergency pause (owner OR guardian).
    /// Blocks all new `request_spend` authorizations without affecting pending
    /// `on_sign` callbacks, `mark_signing_ambiguous`, or conservative accounting.
    /// Increments `global_config_version` only when state actually changes
    /// (invalidating previously queued proposals; repeated calls are no-ops).
    pub fn emergency_pause_global(&mut self) {
        self.require_owner_or_guardian();
        let changed = !self.global_paused;
        self.global_paused = true;
        if changed {
            self.global_config_version = self
                .global_config_version
                .checked_add(1)
                .expect("global_config_version overflow");
        }
        emit_governance_event(
            "global_paused",
            near_sdk::serde_json::json!({
                "caller": env::predecessor_account_id().to_string(),
                "changed": changed,
                "global_config_version": self.global_config_version,
            }),
        );
    }

    /// Set global pause state (owner-only; guardian must use `emergency_pause_global`).
    /// Increments `global_config_version` only when state actually changes.
    pub fn set_global_paused(&mut self, paused: bool) {
        self.require_owner();
        let changed = self.global_paused != paused;
        self.global_paused = paused;
        if changed {
            self.global_config_version = self
                .global_config_version
                .checked_add(1)
                .expect("global_config_version overflow");
        }
        emit_governance_event(
            if paused {
                "global_paused"
            } else {
                "global_resumed"
            },
            near_sdk::serde_json::json!({
                "caller": env::predecessor_account_id().to_string(),
                "changed": changed,
                "global_config_version": self.global_config_version,
            }),
        );
    }

    /// Propose a two-step ownership transfer (owner-only).
    /// Current owner retains full authority until `accept_ownership` succeeds.
    ///
    /// Note: two-step ownership transfer protects against address typos during
    /// handover; it is **not** equivalent to multisig security.
    pub fn propose_owner(&mut self, new_owner: AccountId) {
        self.require_owner();
        require!(
            new_owner != self.owner,
            "new owner must differ from current owner"
        );
        self.pending_owner = Some(new_owner.clone());
        emit_governance_event(
            "ownership_proposed",
            near_sdk::serde_json::json!({
                "current_owner": self.owner.to_string(),
                "pending_owner": new_owner.to_string(),
            }),
        );
    }

    /// Cancel a pending ownership transfer (owner-only).
    pub fn cancel_ownership_transfer(&mut self) {
        self.require_owner();
        let cancelled = self
            .pending_owner
            .take()
            .expect("no pending ownership transfer");
        emit_governance_event(
            "ownership_transfer_cancelled",
            near_sdk::serde_json::json!({
                "current_owner": self.owner.to_string(),
                "cancelled_owner": cancelled.to_string(),
            }),
        );
    }

    /// Accept a pending ownership transfer (proposed owner only).
    /// Increments `ownership_epoch` (`checked_add`) so previous-epoch proposals
    /// cannot execute. Preserves actual retained proposal storage accounting
    /// (does NOT reset retained counts) and preserves `guardian`.
    pub fn accept_ownership(&mut self) {
        let pending = self
            .pending_owner
            .clone()
            .expect("no pending ownership transfer");
        require!(
            env::predecessor_account_id() == pending,
            "only the proposed owner may accept ownership"
        );
        self.pending_owner = None;
        let old_owner = std::mem::replace(&mut self.owner, pending.clone());
        self.ownership_epoch = self
            .ownership_epoch
            .checked_add(1)
            .expect("ownership_epoch overflow");
        emit_governance_event(
            "ownership_transferred",
            near_sdk::serde_json::json!({
                "old_owner": old_owner.to_string(),
                "new_owner": pending.to_string(),
                "ownership_epoch": self.ownership_epoch,
                "retained_proposal_count": self.proposals.len() as u64,
            }),
        );
    }

    /// Perform an immediate restrictive (non-increasing) policy update on an
    /// **already registered** agent (owner-only).
    ///
    /// - Unregistered agents are rejected (initial registration requires
    ///   `propose_register_agent` + timelock; no bootstrap bypass).
    /// - Pure increases AND mixed restrictive+expansive updates are rejected
    ///   (increases require `propose_limit_increase` + timelock).
    /// - Strict reductions bump `agent_policy_version` (`checked_add`).
    pub fn set_policy(&mut self, agent_id: AccountId, per_tx_limit: U128, daily_cap: U128) {
        self.require_owner();
        let existing = self
            .policies
            .get(&agent_id)
            .cloned()
            .expect("agent not registered; use propose_register_agent");
        require!(per_tx_limit.0 > 0, "per_tx_limit must be greater than 0");
        require!(
            per_tx_limit.0 <= daily_cap.0,
            "per_tx_limit must not exceed daily_cap"
        );
        require!(
            per_tx_limit.0 <= existing.per_tx_limit.0 && daily_cap.0 <= existing.daily_cap.0,
            "limit increases require a timelocked proposal"
        );
        let reduced =
            per_tx_limit.0 < existing.per_tx_limit.0 || daily_cap.0 < existing.daily_cap.0;
        self.policies.insert(
            agent_id.clone(),
            Policy {
                per_tx_limit,
                daily_cap,
                paused: existing.paused,
            },
        );
        if reduced {
            self.bump_agent_policy_version(&agent_id);
            emit_governance_event(
                "policy_reduced",
                near_sdk::serde_json::json!({
                    "agent_id": agent_id.to_string(),
                    "per_tx_limit": per_tx_limit.0.to_string(),
                    "daily_cap": daily_cap.0.to_string(),
                    "policy_version": self.agent_policy_version(&agent_id),
                }),
            );
        }
    }

    /// Immediately remove `destination` from `agent_id`'s allowlist (owner-only).
    /// Bumps `agent_policy_version` if removed so stale proposals cannot execute.
    pub fn remove_destination(&mut self, agent_id: AccountId, destination: String) {
        self.require_owner();
        let key = Self::allowlist_key(&agent_id, &destination);
        let removed = self.allowlist.remove(&key);
        if removed {
            self.bump_agent_policy_version(&agent_id);
            emit_governance_event(
                "destination_removed",
                near_sdk::serde_json::json!({
                    "agent_id": agent_id.to_string(),
                    "destination": destination.to_ascii_lowercase(),
                    "policy_version": self.agent_policy_version(&agent_id),
                }),
            );
        }
    }

    /// Pause or unpause an agent. Panics if the agent has no policy.
    /// - Pausing (`paused == true`): owner OR guardian (immediate containment).
    /// - Resuming (`paused == false`): owner ONLY.
    /// Bumps `agent_policy_version` whenever the pause state actually changes.
    pub fn set_paused(&mut self, agent_id: AccountId, paused: bool) {
        if paused {
            self.require_owner_or_guardian();
        } else {
            self.require_owner();
        }
        let mut policy = self
            .policies
            .get(&agent_id)
            .cloned()
            .expect("agent has no policy");
        let changed = policy.paused != paused;
        policy.paused = paused;
        self.policies.insert(agent_id.clone(), policy);
        if changed {
            self.bump_agent_policy_version(&agent_id);
        }
        emit_governance_event(
            if paused {
                "agent_paused"
            } else {
                "agent_resumed"
            },
            near_sdk::serde_json::json!({
                "agent_id": agent_id.to_string(),
                "caller": env::predecessor_account_id().to_string(),
                "changed": changed,
                "policy_version": self.agent_policy_version(&agent_id),
            }),
        );
    }

    /// Immediately revoke an agent at the contract policy level (owner OR guardian).
    ///
    /// - Blocks all new `request_spend` calls immediately.
    /// - Preserves all `nonce_claims`, `next_nonces`, `client_requests`,
    ///   `requests`, `spend_windows`, `rate_windows`, and `audit_log` records.
    /// - Does NOT invalidate previously issued Ethereum signatures or refund
    ///   reservations; pending `on_sign` callbacks continue to settle safely.
    /// - Reactivation requires a timelocked `propose_reactivate_agent` proposal.
    /// - Note: contract-level revocation does NOT delete the external NEAR
    ///   account's function-call access key; delete that key separately with
    ///   `near account delete-key`.
    pub fn revoke_agent(&mut self, agent_id: AccountId) {
        self.require_owner_or_guardian();
        require!(self.policies.contains_key(&agent_id), "agent has no policy");
        let newly_revoked = self.revoked_agents.insert(agent_id.clone());
        if newly_revoked {
            self.revoked_agents_count = self
                .revoked_agents_count
                .checked_add(1)
                .expect("revoked_agents_count overflow");
            self.bump_agent_policy_version(&agent_id);
        }
        emit_governance_event(
            "agent_revoked",
            near_sdk::serde_json::json!({
                "agent_id": agent_id.to_string(),
                "caller": env::predecessor_account_id().to_string(),
                "newly_revoked": newly_revoked,
                "policy_version": self.agent_policy_version(&agent_id),
            }),
        );
    }

    /// Queue a timelocked proposal to register a brand-new agent (owner-only).
    /// No implicit bootstrap bypass exists.
    pub fn propose_register_agent(
        &mut self,
        agent_id: AccountId,
        per_tx_limit: U128,
        daily_cap: U128,
    ) -> GovernanceProposal {
        require!(
            !self.policies.contains_key(&agent_id),
            "agent is already registered"
        );
        require!(per_tx_limit.0 > 0, "per_tx_limit must be greater than 0");
        require!(
            per_tx_limit.0 <= daily_cap.0,
            "per_tx_limit must not exceed daily_cap"
        );
        self.create_proposal(GovernanceAction::RegisterAgent {
            agent_id,
            per_tx_limit,
            daily_cap,
        })
    }

    /// Queue a timelocked proposal to change the global timelock delay (owner-only).
    /// Scheduled using the **currently effective** `timelock_delay_nanos`; existing
    /// proposals' `execute_after` timestamps remain immutable.
    pub fn propose_timelock_delay(&mut self, delay_nanos: u64) -> GovernanceProposal {
        require!(
            (MIN_TIMELOCK_DELAY_NANOS..=MAX_TIMELOCK_DELAY_NANOS).contains(&delay_nanos),
            "timelock delay out of allowed bounds"
        );
        require!(
            delay_nanos != self.timelock_delay_nanos,
            "proposed delay equals current delay"
        );
        self.create_proposal(GovernanceAction::SetTimelockDelay { delay_nanos })
    }

    /// Queue a timelocked proposal to add a validated destination (owner-only).
    pub fn propose_add_destination(
        &mut self,
        agent_id: AccountId,
        destination: String,
    ) -> GovernanceProposal {
        let canon = Self::canonical_destination(&destination).expect("invalid destination format");
        require!(
            !self
                .allowlist
                .contains(&Self::allowlist_key(&agent_id, &canon)),
            "destination already allowlisted"
        );
        self.create_proposal(GovernanceAction::AddDestination {
            agent_id,
            destination: canon,
        })
    }

    /// Queue a timelocked proposal to increase an agent's spending limits (owner-only).
    pub fn propose_limit_increase(
        &mut self,
        agent_id: AccountId,
        per_tx_limit: U128,
        daily_cap: U128,
    ) -> GovernanceProposal {
        let existing = self
            .policies
            .get(&agent_id)
            .cloned()
            .expect("agent has no policy");
        require!(per_tx_limit.0 > 0, "per_tx_limit must be greater than 0");
        require!(
            per_tx_limit.0 <= daily_cap.0,
            "per_tx_limit must not exceed daily_cap"
        );
        require!(
            per_tx_limit.0 > existing.per_tx_limit.0 || daily_cap.0 > existing.daily_cap.0,
            "proposal must increase at least one limit"
        );
        self.create_proposal(GovernanceAction::IncreaseLimits {
            agent_id,
            per_tx_limit,
            daily_cap,
        })
    }

    /// Queue a timelocked proposal to reactivate a revoked agent (owner-only).
    /// Reactivation never clears nonce claims, request IDs, rate counters, or audit history.
    pub fn propose_reactivate_agent(&mut self, agent_id: AccountId) -> GovernanceProposal {
        require!(self.policies.contains_key(&agent_id), "agent has no policy");
        require!(
            self.revoked_agents.contains(&agent_id),
            "agent is not revoked"
        );
        self.create_proposal(GovernanceAction::ReactivateAgent { agent_id })
    }

    /// Execute a matured timelocked governance proposal (owner-only).
    /// Revalidates ownership epoch, timelock expiry, strict policy/config version,
    /// and action preconditions. Removes the executed record from persistent storage
    /// while preserving monotonic `proposal_counter` and emitting a terminal NEP-297 event.
    pub fn execute_proposal(&mut self, proposal_id: u64) -> GovernanceProposal {
        self.require_owner();
        let proposal = self
            .proposals
            .get(&proposal_id)
            .cloned()
            .expect("proposal not found");
        require!(
            proposal.status == ProposalStatus::Pending,
            "proposal is not pending"
        );
        if let Some(reason) = self.proposal_invalidation_reason(&proposal) {
            env::panic_str(&format!("proposal is stale or invalidated: {reason}"));
        }
        let now = env::block_timestamp();
        require!(now >= proposal.execute_after, "timelock has not elapsed");

        match &proposal.action {
            GovernanceAction::RegisterAgent {
                agent_id,
                per_tx_limit,
                daily_cap,
            } => {
                require!(
                    !self.policies.contains_key(agent_id),
                    "agent is already registered"
                );
                require!(per_tx_limit.0 > 0, "per_tx_limit must be greater than 0");
                require!(
                    per_tx_limit.0 <= daily_cap.0,
                    "per_tx_limit must not exceed daily_cap"
                );
                self.policies.insert(
                    agent_id.clone(),
                    Policy {
                        per_tx_limit: *per_tx_limit,
                        daily_cap: *daily_cap,
                        paused: false,
                    },
                );
                self.bump_agent_policy_version(agent_id);
            }
            GovernanceAction::AddDestination {
                agent_id,
                destination,
            } => {
                let canon =
                    Self::canonical_destination(destination).expect("invalid destination format");
                let key = Self::allowlist_key(agent_id, &canon);
                require!(
                    !self.allowlist.contains(&key),
                    "destination already allowlisted"
                );
                self.allowlist.insert(key);
                self.bump_agent_policy_version(agent_id);
            }
            GovernanceAction::IncreaseLimits {
                agent_id,
                per_tx_limit,
                daily_cap,
            } => {
                let mut policy = self
                    .policies
                    .get(agent_id)
                    .cloned()
                    .expect("agent has no policy");
                require!(per_tx_limit.0 > 0, "per_tx_limit must be greater than 0");
                require!(
                    per_tx_limit.0 <= daily_cap.0,
                    "per_tx_limit must not exceed daily_cap"
                );
                policy.per_tx_limit = *per_tx_limit;
                policy.daily_cap = *daily_cap;
                self.policies.insert(agent_id.clone(), policy);
                self.bump_agent_policy_version(agent_id);
            }
            GovernanceAction::ReactivateAgent { agent_id } => {
                require!(
                    self.revoked_agents.contains(agent_id),
                    "agent is not revoked"
                );
                self.revoked_agents.remove(agent_id);
                self.revoked_agents_count = self.revoked_agents_count.saturating_sub(1);
                self.bump_agent_policy_version(agent_id);
            }
            GovernanceAction::SetTimelockDelay { delay_nanos } => {
                require!(
                    (MIN_TIMELOCK_DELAY_NANOS..=MAX_TIMELOCK_DELAY_NANOS).contains(delay_nanos),
                    "timelock delay out of allowed bounds"
                );
                self.timelock_delay_nanos = *delay_nanos;
                self.global_config_version = self
                    .global_config_version
                    .checked_add(1)
                    .expect("global_config_version overflow");
            }
        }

        // Remove executed record from persistent storage; monotonic counter preserved.
        self.remove_retained_proposal(proposal_id);
        let mut executed = proposal;
        executed.status = ProposalStatus::Executed;
        emit_governance_event(
            "proposal_executed",
            near_sdk::serde_json::json!({
                "proposal_id": proposal_id,
                "action_kind": executed.action.kind(),
                "agent_id": executed.action.agent_id().map(|a| a.to_string()),
                "caller": env::predecessor_account_id().to_string(),
                "ownership_epoch": self.ownership_epoch,
                "global_config_version": self.global_config_version,
                "new_agent_policy_version": executed.action.agent_id().map(|a| self.agent_policy_version(a)),
            }),
        );
        executed
    }

    /// Cancel a retained pending governance proposal (owner OR guardian).
    /// Removes the record from persistent storage while preserving monotonic
    /// `proposal_counter` and emitting a terminal NEP-297 event.
    pub fn cancel_proposal(&mut self, proposal_id: u64) -> GovernanceProposal {
        self.require_owner_or_guardian();
        let mut proposal = self
            .remove_retained_proposal(proposal_id)
            .expect("proposal not found");
        proposal.status = ProposalStatus::Cancelled;
        emit_governance_event(
            "proposal_cancelled",
            near_sdk::serde_json::json!({
                "proposal_id": proposal_id,
                "action_kind": proposal.action.kind(),
                "agent_id": proposal.action.agent_id().map(|a| a.to_string()),
                "caller": env::predecessor_account_id().to_string(),
            }),
        );
        proposal
    }

    /// Permissionless maintenance cleanup of provably invalidated proposals.
    ///
    /// Callable by anyone — this grants zero governance, payment, policy, or
    /// ownership authority and never deletes valid pending proposals, client
    /// request IDs, nonce claims, or historical spending records.
    ///
    /// Both scan work (`<= MAX_RETAINED_PROPOSALS = 32`) and removal work
    /// (`<= limit.min(MAX_PRUNE)`) are strictly bounded. Valid-before-invalid
    /// ordering can never stall progress.
    pub fn prune_invalidated(&mut self, limit: u64) -> u64 {
        let max_remove = limit.min(MAX_PRUNE) as usize;
        if max_remove == 0 {
            return 0;
        }
        let mut to_remove: Vec<(u64, &'static str, &'static str, Option<String>)> = Vec::new();
        for &id in self
            .retained_proposal_ids
            .iter()
            .take(MAX_RETAINED_PROPOSALS as usize)
        {
            if to_remove.len() >= max_remove {
                break;
            }
            if let Some(p) = self.proposals.get(&id) {
                if let Some(reason) = self.proposal_invalidation_reason(p) {
                    to_remove.push((
                        id,
                        p.action.kind(),
                        reason,
                        p.action.agent_id().map(|a| a.to_string()),
                    ));
                }
            }
        }
        let caller = env::predecessor_account_id().to_string();
        let removed_count = to_remove.len() as u64;
        for (id, action_kind, reason, agent_id) in to_remove {
            self.remove_retained_proposal(id);
            emit_governance_event(
                "proposal_invalidated_cleaned",
                near_sdk::serde_json::json!({
                    "proposal_id": id,
                    "action_kind": action_kind,
                    "agent_id": agent_id,
                    "reason": reason,
                    "caller": caller,
                }),
            );
        }
        removed_count
    }

    /// Owner-controlled monotonic nonce floor for recovery after out-of-band
    /// transactions sent from the derived Ethereum address.
    ///
    /// Security note: raising the floor **does NOT** prove earlier signatures
    /// are invalid or cannot execute — it only moves future sequential issuance
    /// forward. Rejects `u64::MAX` to prevent irreversible lockout.
    pub fn set_nonce_floor(&mut self, agent_id: AccountId, min_nonce: u64) {
        self.require_owner();
        require!(
            min_nonce < u64::MAX,
            "nonce floor must be less than u64::MAX"
        );
        let current_floor = self.nonce_floors.get(&agent_id).copied().unwrap_or(0);
        let current_next = self.next_nonces.get(&agent_id).copied().unwrap_or(0);
        require!(
            min_nonce >= current_floor,
            "nonce floor cannot be decreased"
        );
        require!(
            min_nonce >= current_next,
            "nonce floor cannot be below next sequential nonce"
        );
        self.nonce_floors.insert(agent_id.clone(), min_nonce);
        self.next_nonces.insert(agent_id, min_nonce);
    }

    /// Mark a stuck `Signing` request as `SigningAmbiguous` after
    /// `SIGNING_TIMEOUT_NANOS` has elapsed.
    ///
    /// Conservative guarantee: this **never** refunds the spending reservation
    /// and **never** releases the nonce claim. A genuine late `on_sign` callback
    /// with a valid signature may still advance `SigningAmbiguous -> Signed`.
    pub fn mark_signing_ambiguous(&mut self, request_id: u64) -> RequestStatus {
        self.require_owner();
        let mut record = self
            .requests
            .get(&request_id)
            .cloned()
            .expect("request not found");
        require!(
            record.status == RequestStatus::Signing,
            "only Signing requests may be marked ambiguous"
        );
        let now = env::block_timestamp();
        let earliest = record.created_at.saturating_add(SIGNING_TIMEOUT_NANOS);
        require!(now >= earliest, "signing timeout has not elapsed");

        record.status = RequestStatus::SigningAmbiguous;
        record.reason = Some(
            "marked signing ambiguous after timeout; reservation, nonce, and MPC deposit stay encumbered"
                .to_string(),
        );
        record.updated_at = now;
        let reason = record.reason.clone();
        let agent_id = record.agent_id.clone();
        let dest = record.destination.clone();
        let amount = record.amount;
        self.requests.insert(request_id, record);
        // NOTE: Do NOT decrement `pending_sign_count` here — marking ambiguous
        // does not prove the attached 0.05 NEAR MPC deposit was returned.
        // Only `on_sign` clears `mpc_deposit_encumbered` and decrements once.

        env::log_str(&format!(
            "mark_signing_ambiguous request_id={request_id} agent_id={agent_id} status=SigningAmbiguous deposit_encumbered=true"
        ));
        self.record_audit(&agent_id, &dest, amount, Decision::Blocked, reason);
        RequestStatus::SigningAmbiguous
    }

    // ---------------------------------------------------------- spend requests
    // ----------------------------------------------------------

    /// Request a spend of `amount` to `destination` on behalf of the caller.
    ///
    /// **Breaking V1 → V2 change:** `client_request_id: String` is mandatory.
    ///
    /// Order of checks (zero persistent storage written for unregistered or
    /// rate-limited callers):
    /// 1. Registered policy exists (else log-only `Blocked`, 0 storage bytes).
    /// 2. Per-agent rate limit (else log-only `Blocked`, 0 new audit entries).
    /// 3. Valid `client_request_id` (`[A-Za-z0-9._:-]{1,128}`).
    /// 4. Idempotency check against `client_requests` (detects exact duplicates
    ///    vs. conflicting-parameter reuse).
    /// 5. Agent not paused.
    /// 6. `amount > 0`.
    /// 7. Destination allowlisted (canonicalized lowercase).
    /// 8. Destination format valid (`evm:0x` + 40 hex).
    /// 9. Strict sequential Ethereum nonce (`nonce == expected_nonce`, no jumps,
    ///    no `u64::MAX` poisoning, no duplicate claim).
    /// 10. Prepaid gas >= `MIN_REQUEST_PREPAID_GAS` (360 TGas).
    /// 11. Liquid NEAR reserve >= `SIGN_DEPOSIT_YOCTO + MIN_CONTRACT_RESERVE_YOCTO`.
    /// 12. Valid EIP-1559 fee & gas (`gas_limit == 21_000`, `0 < max_fee`,
    ///     `max_priority_fee <= max_fee`, `max_fee_total <= MAX_FEE_WEI`).
    /// 13. Worst-case `amount + max_fee <= per_tx_limit`.
    /// 14. `spent_today + amount + max_fee <= daily_cap`.
    #[allow(clippy::too_many_arguments)]
    pub fn request_spend(
        &mut self,
        destination: String,
        amount: U128,
        nonce: u64,
        max_fee_per_gas: U128,
        max_priority_fee_per_gas: U128,
        gas_limit: u64,
        client_request_id: String,
    ) -> PromiseOrValue<SpendResult> {
        let agent_id = env::predecessor_account_id();
        let now = env::block_timestamp();
        let day_index = now / NANOS_PER_DAY;

        // 1. Reject unregistered callers with ZERO persistent storage writes.
        let policy = match self.policies.get(&agent_id).cloned() {
            Some(p) => p,
            None => {
                let reason = "no policy for agent";
                env::log_str(&format!(
                    "request_spend decision=Blocked unregistered=true agent_id={agent_id} amount={} reason={reason}",
                    amount.0
                ));
                return PromiseOrValue::Value(Self::blocked_result(reason));
            }
        };

        // 2. Per-agent rate limit: UTC daily cap (100/day prototype) + per-minute cap (20/min).
        // Counters saturate, never reset via policy/revocation/reactivation, and never
        // append persistent audit entries when rate-limited.
        let window_index = now / RATE_WINDOW_NANOS;
        let existing_rate = self.rate_windows.get(&agent_id).copied();
        let mut rate = match existing_rate {
            Some(w) => {
                let (req_count, audit_count) = if w.window_index == window_index {
                    (w.request_count, w.blocked_audit_count)
                } else {
                    (0, 0)
                };
                let daily_count = if w.day_index == day_index {
                    w.daily_request_count
                } else {
                    0
                };
                RateWindow {
                    window_index,
                    request_count: req_count,
                    blocked_audit_count: audit_count,
                    day_index,
                    daily_request_count: daily_count,
                }
            }
            None => RateWindow {
                window_index,
                request_count: 0,
                blocked_audit_count: 0,
                day_index,
                daily_request_count: 0,
            },
        };
        if rate.daily_request_count >= MAX_REQUESTS_PER_DAY {
            let reason = "daily request limit exceeded";
            env::log_str(&format!(
                "request_spend decision=Blocked rate_limited=true daily_limited=true agent_id={agent_id} amount={} reason={reason}",
                amount.0
            ));
            return PromiseOrValue::Value(Self::blocked_result(reason));
        }
        if rate.request_count >= MAX_REQUESTS_PER_WINDOW {
            rate.daily_request_count = rate.daily_request_count.saturating_add(1);
            if existing_rate.is_some() {
                self.rate_windows.insert(agent_id.clone(), rate);
            }
            let reason = "rate limit exceeded";
            env::log_str(&format!(
                "request_spend decision=Blocked rate_limited=true agent_id={agent_id} amount={} reason={reason}",
                amount.0
            ));
            return PromiseOrValue::Value(Self::blocked_result(reason));
        }
        rate.request_count = rate.request_count.saturating_add(1);
        rate.daily_request_count = rate.daily_request_count.saturating_add(1);

        // 3. Validate mandatory client_request_id.
        if !Self::validate_client_request_id(&client_request_id) {
            let reason = "invalid client_request_id";
            self.record_blocked_bounded(&agent_id, &mut rate, &destination, amount, reason);
            return PromiseOrValue::Value(Self::blocked_result(reason));
        }

        // 4. Bind client_request_id to canonical tx parameters.
        let req_key = Self::client_request_key(&agent_id, &client_request_id);
        let req_params_hash = Self::params_hash(
            &destination,
            amount,
            nonce,
            max_fee_per_gas,
            max_priority_fee_per_gas,
            gas_limit,
        );
        if let Some(existing) = self.client_requests.get(&req_key).cloned() {
            let reason = if existing.params_hash == req_params_hash {
                "duplicate client_request_id"
            } else {
                "client_request_id reused with conflicting parameters"
            };
            self.record_blocked_bounded(&agent_id, &mut rate, &destination, amount, reason);
            return PromiseOrValue::Value(Self::blocked_result(reason));
        }

        // Spent so far today; a stale window counts as zero.
        let spent_today: u128 = match self.spend_windows.get(&agent_id) {
            Some(window) if window.day_index == day_index => window.spent.0,
            _ => 0,
        };

        // Strict sequential Ethereum nonce check.
        let expected_nonce = self.get_next_nonce(agent_id.clone());
        let nonce_key = Self::nonce_claim_key(&agent_id, nonce);

        // Validate EIP-1559 fee and gas parameters.
        let fee_validation: Result<u128, &str> = if gas_limit != ETH_TRANSFER_GAS_LIMIT {
            Err("invalid gas_limit")
        } else if max_fee_per_gas.0 == 0 || max_priority_fee_per_gas.0 > max_fee_per_gas.0 {
            Err("invalid fee parameters")
        } else {
            match max_fee_per_gas.0.checked_mul(gas_limit as u128) {
                Some(fee) if fee <= MAX_FEE_WEI => Ok(fee),
                _ => Err("fee exceeds max_fee_cap"),
            }
        };

        // 5–14. Remaining governance, policy, nonce, gas, reserve, and cap checks.
        let mut max_fee_val: u128 = 0;
        let mut total_cost: u128 = amount.0;
        let blocked_reason: Option<&str> = if self.global_paused {
            Some("contract is globally paused")
        } else if self.revoked_agents.contains(&agent_id) {
            Some("agent is revoked")
        } else if policy.paused {
            Some("agent is paused")
        } else if amount.0 == 0 {
            Some("amount must be greater than zero")
        } else if !self
            .allowlist
            .contains(&Self::allowlist_key(&agent_id, &destination))
        {
            Some("destination not allowlisted")
        } else if Self::parse_destination(&destination).is_none() {
            Some("invalid destination format")
        } else if expected_nonce == u64::MAX {
            Some("nonce space exhausted")
        } else if nonce < expected_nonce {
            Some("nonce already used or below floor")
        } else if nonce > expected_nonce {
            Some("nonce must be sequential")
        } else if self.nonce_claims.contains_key(&nonce_key) {
            Some("nonce already reserved or signed")
        } else if env::prepaid_gas() < MIN_REQUEST_PREPAID_GAS {
            Some("insufficient prepaid gas")
        } else if self.available_near_for_new_sign()
            < SIGN_DEPOSIT_YOCTO
                .saturating_add(
                    MAX_REQUEST_STORAGE_BYTES
                        .saturating_mul(env::storage_byte_cost().as_yoctonear()),
                )
                .saturating_add(MIN_CONTRACT_RESERVE_YOCTO)
        {
            Some("insufficient contract NEAR reserve")
        } else {
            match fee_validation {
                Err(reason) => Some(reason),
                Ok(max_fee) => match amount.0.checked_add(max_fee) {
                    None => Some("exceeds per_tx_limit"),
                    Some(cost) if cost > policy.per_tx_limit.0 => Some("exceeds per_tx_limit"),
                    Some(cost) => {
                        max_fee_val = max_fee;
                        total_cost = cost;
                        match spent_today.checked_add(cost) {
                            Some(new_total) if new_total <= policy.daily_cap.0 => None,
                            _ => Some("exceeds daily_cap"),
                        }
                    }
                },
            }
        };

        if let Some(reason) = blocked_reason {
            self.record_blocked_bounded(&agent_id, &mut rate, &destination, amount, reason);
            return PromiseOrValue::Value(Self::blocked_result(reason));
        }

        // Persist updated rate window on accepted request.
        self.rate_windows.insert(agent_id.clone(), rate);

        // Canonicalize destination and construct unsigned EIP-1559 transaction.
        let canon_dest =
            Self::canonical_destination(&destination).expect("destination was validated above");
        let (unsigned, hash) = Self::build_unsigned_tx(
            &canon_dest,
            amount,
            nonce,
            max_fee_per_gas,
            max_priority_fee_per_gas,
            gas_limit,
        )
        .expect("destination was validated above");
        let payload_hash = hex_bytes(&hash);
        let unsigned_tx = hex_bytes(&unsigned);

        // Allocate unique monotonic request_id and audit_id.
        let audit_id = self.audit_counter;
        let request_id = self.request_counter;
        self.request_counter = self
            .request_counter
            .checked_add(1)
            .expect("request_counter overflow");

        // Record idempotency binding, nonce claim, and advance strict sequential
        // nonce BEFORE dispatching the MPC promise (safe across concurrent calls).
        self.client_requests.insert(
            req_key,
            ClientRequestBinding {
                request_id,
                params_hash: req_params_hash,
            },
        );
        self.nonce_claims.insert(nonce_key, request_id);
        self.next_nonces
            .insert(agent_id.clone(), nonce.saturating_add(1));
        self.pending_sign_count = self
            .pending_sign_count
            .checked_add(1)
            .expect("pending_sign_count overflow");

        // Reserve worst-case total cost (`amount + max_fee`) synchronously in
        // the current UTC day's authorization window.
        let new_spent = spent_today
            .checked_add(total_cost)
            .expect("validated against daily_cap above");
        self.spend_windows.insert(
            agent_id.clone(),
            SpendWindow {
                day_index,
                spent: U128(new_spent),
            },
        );

        let record = RequestRecord {
            id: request_id,
            client_request_id,
            agent_id: agent_id.clone(),
            destination: canon_dest.clone(),
            amount,
            max_fee: U128(max_fee_val),
            reserved: U128(total_cost),
            evm_nonce: nonce,
            status: RequestStatus::Signing,
            broadcast_status: BroadcastStatus::NotBroadcast,
            observed_tx_hash: None,
            observed_by: None,
            observation_verified: false,
            reason: None,
            day_index,
            refunded: false,
            mpc_deposit_encumbered: true,
            audit_id,
            payload_hash: Some(payload_hash.clone()),
            unsigned_tx: Some(unsigned_tx.clone()),
            signature: None,
            created_at: now,
            updated_at: now,
        };
        self.requests.insert(request_id, record);
        self.record_audit(&agent_id, &canon_dest, amount, Decision::Allowed, None);

        let path = format!("evm-sepolia-{agent_id}");
        let sign_args = near_sdk::serde_json::json!({
            "request": {
                "path": path,
                "payload_v2": { "Ecdsa": payload_hash.clone() },
                "domain_id": 0,
            }
        });
        let callback_args = near_sdk::serde_json::json!({
            "agent_id": agent_id.to_string(),
            "amount": amount.0.to_string(),
            "reserved": total_cost.to_string(),
            "day_index": day_index,
            "audit_id": audit_id,
            "request_id": request_id,
            "destination": canon_dest,
            "payload_hash": payload_hash,
            "unsigned_tx": unsigned_tx,
        });

        let mpc_account = self.mpc_account.clone();
        PromiseOrValue::Promise(
            Promise::new(mpc_account)
                .function_call(
                    "sign",
                    sign_args.to_string().into_bytes(),
                    NearToken::from_yoctonear(SIGN_DEPOSIT_YOCTO),
                    SIGN_GAS,
                )
                .then(Promise::new(env::current_account_id()).function_call(
                    "on_sign",
                    callback_args.to_string().into_bytes(),
                    NearToken::from_yoctonear(0),
                    ON_SIGN_GAS,
                )),
        )
    }

    /// Chain Signatures callback using `env::promise_result_checked` for
    /// conservative MPC failure handling.
    ///
    /// Security guarantees:
    /// - Protected by both `#[private]` and an explicit predecessor check.
    /// - Strictly binds all callback args against `RequestRecord`; mismatches
    ///   emit a `CRITICAL` log and fail closed without mutating state.
    /// - **Never** refunds reservations or releases nonce claims on opaque
    ///   `Err` or malformed `Successful` responses (moves to `SigningAmbiguous`).
    /// - Legitimate late callbacks with a valid signature may advance
    ///   `SigningAmbiguous -> Signed`.
    /// - Duplicate callbacks return the cached `SpendResult` idempotently.
    #[private]
    #[allow(clippy::too_many_arguments)]
    pub fn on_sign(
        &mut self,
        agent_id: AccountId,
        amount: U128,
        reserved: U128,
        day_index: u64,
        audit_id: u64,
        request_id: u64,
        destination: String,
        payload_hash: String,
        unsigned_tx: String,
    ) -> SpendResult {
        require!(
            env::predecessor_account_id() == env::current_account_id(),
            "on_sign is private to the contract"
        );

        let mut record = match self.requests.get(&request_id).cloned() {
            Some(r) => r,
            None => {
                env::log_str(&format!(
                    "CRITICAL: on_sign unknown request_id={request_id}"
                ));
                return SpendResult {
                    decision: Decision::Blocked,
                    reason: Some("unknown request id".to_string()),
                    signature: None,
                    payload_hash: Some(payload_hash),
                    unsigned_tx: Some(unsigned_tx),
                };
            }
        };

        let binding_ok = record.agent_id == agent_id
            && record.destination == destination
            && record.amount == amount
            && record.reserved == reserved
            && record.day_index == day_index
            && record.audit_id == audit_id
            && record.payload_hash.as_deref() == Some(payload_hash.as_str())
            && record.unsigned_tx.as_deref() == Some(unsigned_tx.as_str());
        if !binding_ok {
            env::log_str(&format!(
                "CRITICAL: on_sign binding mismatch request_id={request_id} agent_id={agent_id}"
            ));
            return SpendResult {
                decision: Decision::Blocked,
                reason: Some("callback binding mismatch".to_string()),
                signature: None,
                payload_hash: Some(payload_hash),
                unsigned_tx: Some(unsigned_tx),
            };
        }

        // Duplicate callback once Signed: always return cached Allowed result.
        if record.status == RequestStatus::Signed {
            return SpendResult {
                decision: Decision::Allowed,
                reason: record.reason.clone(),
                signature: record.signature.clone(),
                payload_hash: record.payload_hash.clone(),
                unsigned_tx: record.unsigned_tx.clone(),
            };
        }

        let was_signing = record.status == RequestStatus::Signing;
        let now = env::block_timestamp();
        let promise_outcome = if env::promise_results_count() == 1 {
            env::promise_result_checked(0, MAX_MPC_RESPONSE_BYTES)
        } else {
            Err(near_sdk::PromiseError::Failed)
        };

        match promise_outcome {
            Ok(bytes) => match near_sdk::serde_json::from_slice::<SignResult>(&bytes) {
                Ok(signature) if Self::is_valid_sign_result(&signature) => {
                    record.status = RequestStatus::Signed;
                    record.signature = Some(signature.clone());
                    record.reason = None;
                    record.updated_at = now;
                    if record.mpc_deposit_encumbered {
                        record.mpc_deposit_encumbered = false;
                        self.pending_sign_count = self.pending_sign_count.saturating_sub(1);
                    }
                    let evm_nonce = record.evm_nonce;
                    self.requests.insert(request_id, record);
                    env::log_str(&format!(
                            "on_sign decision=Signed request_id={request_id} agent_id={agent_id} evm_nonce={evm_nonce}"
                        ));
                    SpendResult {
                        decision: Decision::Allowed,
                        reason: None,
                        signature: Some(signature),
                        payload_hash: Some(payload_hash),
                        unsigned_tx: Some(unsigned_tx),
                    }
                }
                _ => self.mark_ambiguous_from_callback(
                    record,
                    was_signing,
                    now,
                    "MPC response malformed or invalid; reservation and nonce kept locked",
                ),
            },
            Err(_) => self.mark_ambiguous_from_callback(
                record,
                was_signing,
                now,
                "sign outcome ambiguous; reservation and nonce kept locked",
            ),
        }
    }

    /// Conservatively record an ambiguous MPC callback outcome without
    /// refunding the reservation or releasing the nonce claim.
    fn mark_ambiguous_from_callback(
        &mut self,
        mut record: RequestRecord,
        was_signing: bool,
        now: u64,
        reason: &str,
    ) -> SpendResult {
        if was_signing {
            record.status = RequestStatus::SigningAmbiguous;
            record.reason = Some(reason.to_string());
            record.updated_at = now;
            if record.mpc_deposit_encumbered {
                record.mpc_deposit_encumbered = false;
                self.pending_sign_count = self.pending_sign_count.saturating_sub(1);
            }
            let request_id = record.id;
            let agent_id = record.agent_id.clone();
            let dest = record.destination.clone();
            let amount = record.amount;
            let payload_hash = record.payload_hash.clone();
            let unsigned_tx = record.unsigned_tx.clone();
            self.requests.insert(request_id, record);
            env::log_str(&format!(
                "on_sign decision=SigningAmbiguous request_id={request_id} agent_id={agent_id} reason={reason}"
            ));
            self.record_audit(
                &agent_id,
                &dest,
                amount,
                Decision::Blocked,
                Some(reason.to_string()),
            );
            SpendResult {
                decision: Decision::Blocked,
                reason: Some(reason.to_string()),
                signature: None,
                payload_hash,
                unsigned_tx,
            }
        } else {
            // Already SigningAmbiguous (e.g. from owner mark_signing_ambiguous):
            // if the MPC deposit was still encumbered, settle it strictly once now.
            if record.mpc_deposit_encumbered {
                record.mpc_deposit_encumbered = false;
                self.pending_sign_count = self.pending_sign_count.saturating_sub(1);
                let request_id = record.id;
                let reason_out = record.reason.clone();
                let payload_hash = record.payload_hash.clone();
                let unsigned_tx = record.unsigned_tx.clone();
                self.requests.insert(request_id, record);
                return SpendResult {
                    decision: Decision::Blocked,
                    reason: reason_out,
                    signature: None,
                    payload_hash,
                    unsigned_tx,
                };
            }
            SpendResult {
                decision: Decision::Blocked,
                reason: record.reason,
                signature: None,
                payload_hash: record.payload_hash,
                unsigned_tx: record.unsigned_tx,
            }
        }
    }

    /// Record an unverified off-chain broadcast observation for a `Signed` request.
    ///
    /// Strictly informational (`observation_verified = false`):
    /// - Never refunds spending reservations or mutates `SpendWindow`.
    /// - Never releases Ethereum nonce claims.
    /// - Cannot change `RequestStatus`.
    /// - Only `record.agent_id` or `self.owner` may call.
    pub fn report_broadcast(
        &mut self,
        request_id: u64,
        status: BroadcastStatus,
        tx_hash: Option<String>,
    ) -> BroadcastStatus {
        let caller = env::predecessor_account_id();
        let mut record = self
            .requests
            .get(&request_id)
            .cloned()
            .expect("request not found");

        require!(
            caller == record.agent_id || caller == self.owner,
            "caller is not authorized to report broadcast status"
        );
        require!(
            record.status == RequestStatus::Signed,
            "broadcast observations are only valid for Signed requests"
        );
        if let Some(ref h) = tx_hash {
            require!(Self::is_valid_tx_hash(h), "invalid tx_hash format");
        }

        let new_status = match (record.broadcast_status, status) {
            (current, requested) if current == requested => current,
            (BroadcastStatus::NotBroadcast, BroadcastStatus::BroadcastPending)
            | (BroadcastStatus::NotBroadcast, BroadcastStatus::Confirmed)
            | (BroadcastStatus::NotBroadcast, BroadcastStatus::Unknown)
            | (BroadcastStatus::BroadcastPending, BroadcastStatus::Confirmed)
            | (BroadcastStatus::BroadcastPending, BroadcastStatus::Unknown)
            | (BroadcastStatus::Unknown, BroadcastStatus::BroadcastPending)
            | (BroadcastStatus::Unknown, BroadcastStatus::Confirmed) => status,
            _ => {
                env::panic_str(&format!(
                    "invalid broadcast observation transition from {:?} to {:?}",
                    record.broadcast_status, status
                ));
            }
        };

        record.broadcast_status = new_status;
        if let Some(h) = tx_hash {
            record.observed_tx_hash = Some(h.to_ascii_lowercase());
        }
        record.observed_by = Some(caller);
        record.observation_verified = false;
        record.updated_at = env::block_timestamp();
        self.requests.insert(request_id, record);

        env::log_str(&format!(
            "report_broadcast request_id={request_id} status={new_status:?} observation_verified=false"
        ));
        new_status
    }

    /// Append an audit entry using the decoupled monotonic `audit_counter`.
    fn record_audit(
        &mut self,
        agent_id: &AccountId,
        destination: &str,
        amount: U128,
        decision: Decision,
        reason: Option<String>,
    ) {
        let id = self.audit_counter;
        self.audit_counter = self
            .audit_counter
            .checked_add(1)
            .expect("audit_counter overflow");
        let timestamp = env::block_timestamp();
        env::log_str(&format!(
            "request_spend decision={decision:?} agent_id={agent_id} destination={destination} amount={} reason={reason:?}",
            amount.0
        ));
        self.audit_log.push(AuditEntry {
            id,
            timestamp,
            agent_id: agent_id.clone(),
            destination: destination.to_string(),
            amount,
            decision,
            reason,
        });
    }

    // ------------------------------------------------------------- views
    // -------------------------------------------------------------

    /// Returns the request record for `request_id`, if it exists.
    pub fn get_request(&self, request_id: u64) -> Option<RequestRecord> {
        self.requests.get(&request_id).cloned()
    }

    /// Look up the request created for a `(agent_id, client_request_id)` pair.
    pub fn get_request_by_client_id(
        &self,
        agent_id: AccountId,
        client_request_id: String,
    ) -> Option<RequestRecord> {
        let binding = self
            .client_requests
            .get(&Self::client_request_key(&agent_id, &client_request_id))
            .cloned()?;
        self.requests.get(&binding.request_id).cloned()
    }

    /// Whether `nonce` is currently claimed by a `Signing`, `Signed`, or
    /// `SigningAmbiguous` request for `agent_id`.
    pub fn is_nonce_claimed(&self, agent_id: AccountId, nonce: u64) -> bool {
        self.nonce_claims
            .contains_key(&Self::nonce_claim_key(&agent_id, nonce))
    }

    /// Owner-configured minimum accepted Ethereum nonce for `agent_id`.
    pub fn get_nonce_floor(&self, agent_id: AccountId) -> u64 {
        self.nonce_floors.get(&agent_id).copied().unwrap_or(0)
    }

    /// Next required strict sequential Ethereum nonce for `agent_id`.
    /// Accounts immediately for in-flight (`Signing`) requests.
    pub fn get_next_nonce(&self, agent_id: AccountId) -> u64 {
        let floor = self.get_nonce_floor(agent_id.clone());
        let next = self.next_nonces.get(&agent_id).copied().unwrap_or(0);
        floor.max(next)
    }

    /// Current count of requests in `RequestStatus::Signing`.
    pub fn get_pending_sign_count(&self) -> u64 {
        self.pending_sign_count
    }

    /// The spend policy for `agent_id`, if one is set.
    pub fn get_policy(&self, agent_id: AccountId) -> Option<Policy> {
        self.policies.get(&agent_id).cloned()
    }

    /// Whether `agent_id` may send to `destination` (case-insensitive hex).
    pub fn is_destination_allowed(&self, agent_id: AccountId, destination: String) -> bool {
        self.allowlist
            .contains(&Self::allowlist_key(&agent_id, &destination))
    }

    /// Amount `agent_id` has reserved/spent today (includes worst-case gas fees);
    /// 0 if no window or the UTC day changed.
    pub fn get_spent_today(&self, agent_id: AccountId) -> U128 {
        let day_index = env::block_timestamp() / NANOS_PER_DAY;
        match self.spend_windows.get(&agent_id) {
            Some(window) if window.day_index == day_index => window.spent,
            _ => U128(0),
        }
    }

    /// Total number of entries in the append-only audit log.
    pub fn get_audit_log_len(&self) -> u64 {
        self.audit_log.len() as u64
    }

    /// Audit entries starting at `from_index`, up to `limit` of them (`O(limit)`).
    pub fn get_audit_log(&self, from_index: u64, limit: u64) -> Vec<AuditEntry> {
        let len = self.audit_log.len() as u64;
        if from_index >= len || limit == 0 {
            return Vec::new();
        }
        let end = from_index.saturating_add(limit).min(len);
        let mut out = Vec::with_capacity((end - from_index) as usize);
        for idx in from_index..end {
            if let Some(entry) = self.audit_log.get(idx as u32) {
                out.push(entry.clone());
            }
        }
        out
    }

    /// The account that owns the fence.
    pub fn get_owner(&self) -> AccountId {
        self.owner.clone()
    }

    /// Snapshot of governance state (owner, pending owner, guardian, global
    /// pause, timelock delay, epochs/versions, actual retained vs. live proposal counts).
    pub fn get_governance_status(&self) -> GovernanceStatus {
        GovernanceStatus {
            owner: self.owner.clone(),
            pending_owner: self.pending_owner.clone(),
            guardian: self.guardian.clone(),
            global_paused: self.global_paused,
            timelock_delay_nanos: self.timelock_delay_nanos,
            ownership_epoch: self.ownership_epoch,
            global_config_version: self.global_config_version,
            pending_proposal_count: self.live_pending_proposal_count(),
            retained_proposal_count: self.proposals.len() as u64,
            agent_retained_proposal_count: self.total_agent_retained_proposal_count(),
            max_retained_proposals: MAX_RETAINED_PROPOSALS,
            max_agent_retained_proposals: MAX_AGENT_RETAINED_PROPOSALS,
            max_pending_proposals_per_agent: MAX_PENDING_PROPOSALS_PER_AGENT,
            revoked_agents_count: self.revoked_agents_count,
        }
    }

    /// Whether `agent_id` has been revoked at the contract policy level.
    pub fn is_agent_revoked(&self, agent_id: AccountId) -> bool {
        self.revoked_agents.contains(&agent_id)
    }

    /// Look up a retained governance proposal by ID (returns `None` after
    /// execution, cancellation, or invalidated cleanup).
    pub fn get_proposal(&self, proposal_id: u64) -> Option<GovernanceProposal> {
        self.proposals.get(&proposal_id).cloned()
    }

    /// Return valid pending proposals by iterating only the bounded
    /// `retained_proposal_ids` index (`O(retained)`, max 32).
    pub fn get_pending_proposals(&self, from_id: u64, limit: u64) -> Vec<GovernanceProposal> {
        if limit == 0 {
            return Vec::new();
        }
        let max_items = limit.min(MAX_RETAINED_PROPOSALS) as usize;
        let mut out = Vec::new();
        for &id in &self.retained_proposal_ids {
            if id < from_id {
                continue;
            }
            if let Some(p) = self.proposals.get(&id) {
                if self.proposal_invalidation_reason(p).is_none() {
                    out.push(p.clone());
                }
            }
        }
        out.sort_by_key(|p| p.id);
        out.truncate(max_items);
        out
    }

    /// Read-only view of an agent's current daily and minute request counters.
    pub fn get_rate_window(&self, agent_id: AccountId) -> Option<RateWindow> {
        self.rate_windows.get(&agent_id).copied()
    }

    /// Read-only view of an agent's current strict policy version.
    pub fn get_agent_policy_version(&self, agent_id: AccountId) -> u64 {
        self.agent_policy_version(&agent_id)
    }

    /// The Chain Signatures MPC contract.
    pub fn get_mpc_account(&self) -> AccountId {
        self.mpc_account.clone()
    }

    /// Hex keccak256 signing hash for a prospective transaction, without
    /// any state change. `None` for a malformed destination.
    #[allow(clippy::too_many_arguments)]
    pub fn preview_payload(
        &self,
        destination: String,
        amount: U128,
        nonce: u64,
        max_fee_per_gas: U128,
        max_priority_fee_per_gas: U128,
        gas_limit: u64,
    ) -> Option<String> {
        Self::build_unsigned_tx(
            &destination,
            amount,
            nonce,
            max_fee_per_gas,
            max_priority_fee_per_gas,
            gas_limit,
        )
        .map(|(_, hash)| hex_bytes(&hash))
    }
}

/// Lowercase hex encoding without pulling in a dependency.
fn hex_bytes(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::test_utils::VMContextBuilder;
    use near_sdk::{testing_env, PromiseResult};
    use proptest::prelude::*;
    use std::collections::HashMap;

    const DEFAULT_MAX_FEE_PER_GAS: u128 = 1_000_000_000;
    const DEFAULT_FEE_WEI: u128 = DEFAULT_MAX_FEE_PER_GAS * (ETH_TRANSFER_GAS_LIMIT as u128);
    const ONE_ETH: u128 = 1_000_000_000_000_000_000;
    const EVM_DEST: &str = "evm:0x1111111111111111111111111111111111111111";
    const EVM_DEST_MIXED: &str = "evm:0xAbCdEf1111111111111111111111111111111111";
    const EVM_DEST_LOWER: &str = "evm:0xabcdef1111111111111111111111111111111111";
    const TX_HASH: &str = "0x388bc60903b143229dfdd9b3000c10b0a051d3a61668e340aaa7d45799608126";
    const T: u64 = NANOS_PER_DAY * 3;
    const DEFAULT_BALANCE_NEAR: u128 = 10;

    fn ctx(predecessor: &str) {
        ctx_at(predecessor, 0);
    }

    fn ctx_at(predecessor: &str, block_timestamp: u64) {
        ctx_with_gas_and_balance(
            predecessor,
            block_timestamp,
            Gas::from_tgas(400),
            NearToken::from_near(DEFAULT_BALANCE_NEAR),
        );
    }

    fn ctx_with_gas_and_balance(
        predecessor: &str,
        block_timestamp: u64,
        prepaid_gas: Gas,
        account_balance: NearToken,
    ) {
        let mut builder = VMContextBuilder::new();
        builder
            .current_account_id("fence.near".parse().unwrap())
            .predecessor_account_id(predecessor.parse().unwrap())
            .block_timestamp(block_timestamp)
            .prepaid_gas(prepaid_gas)
            .account_balance(account_balance);
        testing_env!(builder.build());
    }

    fn ctx_with_promise_result(
        predecessor: &str,
        block_timestamp: u64,
        promise_result: PromiseResult,
    ) {
        let mut builder = VMContextBuilder::new();
        let context = builder
            .current_account_id("fence.near".parse().unwrap())
            .predecessor_account_id(predecessor.parse().unwrap())
            .block_timestamp(block_timestamp)
            .prepaid_gas(Gas::from_tgas(400))
            .account_balance(NearToken::from_near(DEFAULT_BALANCE_NEAR))
            .build();
        testing_env!(
            context,
            near_sdk::test_vm_config(),
            near_sdk::RuntimeFeesConfig::test(),
            Default::default(),
            vec![promise_result]
        );
    }

    fn fence_as(predecessor: &str) -> Contract {
        ctx(predecessor);
        Contract::new(
            "owner.near".parse().unwrap(),
            "v1.signer-prod.testnet".parse().unwrap(),
            None,
        )
    }

    fn fence() -> Contract {
        fence_as("owner.near")
    }

    /// Install a brand-new mocked blockchain with empty persistent storage and
    /// empty promise-result/receipt state. `testing_env!` deliberately reuses
    /// the storage of the previous mock, so proptest cases must call this
    /// before constructing a fresh `Contract` to avoid cross-case leakage.
    fn install_fresh_mock(
        predecessor: &str,
        block_timestamp: u64,
        balance: u128,
        promise_results: Vec<PromiseResult>,
    ) {
        let context = VMContextBuilder::new()
            .current_account_id("fence.near".parse().unwrap())
            .predecessor_account_id(predecessor.parse().unwrap())
            .block_timestamp(block_timestamp)
            .prepaid_gas(Gas::from_tgas(400))
            .account_balance(NearToken::from_near(balance))
            .build();
        let storage: HashMap<Vec<u8>, Vec<u8>> = HashMap::new();
        let validators: HashMap<String, NearToken> = HashMap::new();
        near_sdk::env::set_blockchain_interface(near_sdk::MockedBlockchain::new(
            context,
            near_sdk::test_vm_config(),
            near_sdk::RuntimeFeesConfig::test(),
            promise_results,
            storage,
            validators,
            None,
        ));
    }

    fn fresh_fence_with(
        predecessor: &str,
        block_timestamp: u64,
        balance: u128,
        promise_results: Vec<PromiseResult>,
    ) -> Contract {
        install_fresh_mock(predecessor, block_timestamp, balance, promise_results);
        Contract::new(
            "owner.near".parse().unwrap(),
            "v1.signer-prod.testnet".parse().unwrap(),
            None,
        )
    }

    fn fresh_fence() -> Contract {
        fresh_fence_with("owner.near", 0, DEFAULT_BALANCE_NEAR, Vec::new())
    }

    fn account(name: &str) -> AccountId {
        name.parse().unwrap()
    }

    fn register_agent_via_timelock(c: &mut Contract, agent: &AccountId, per_tx: u128, daily: u128) {
        let base = env::block_timestamp();
        let prop = c.propose_register_agent(agent.clone(), U128(per_tx), U128(daily));
        ctx_at("owner.near", prop.execute_after);
        c.execute_proposal(prop.id);
        ctx_at("owner.near", base);
    }

    fn approve_destination_via_timelock(c: &mut Contract, agent: &AccountId, dest: &str) {
        let base = env::block_timestamp();
        let prop = c.propose_add_destination(agent.clone(), dest.to_string());
        ctx_at("owner.near", prop.execute_after);
        c.execute_proposal(prop.id);
        ctx_at("owner.near", base);
    }

    fn increase_limits_via_timelock(
        c: &mut Contract,
        agent: &AccountId,
        per_tx: u128,
        daily: u128,
    ) {
        let base = env::block_timestamp();
        let prop = c.propose_limit_increase(agent.clone(), U128(per_tx), U128(daily));
        ctx_at("owner.near", prop.execute_after);
        c.execute_proposal(prop.id);
        ctx_at("owner.near", base);
    }

    fn setup_agent(c: &mut Contract, agent: &AccountId, per_tx: u128, daily: u128, dest: &str) {
        register_agent_via_timelock(c, agent, per_tx, daily);
        approve_destination_via_timelock(c, agent, dest);
    }

    fn unwrap_value(result: PromiseOrValue<SpendResult>) -> SpendResult {
        match result {
            PromiseOrValue::Value(value) => value,
            PromiseOrValue::Promise(_) => panic!("expected an immediate result, got a promise"),
        }
    }

    fn assert_promise(result: &PromiseOrValue<SpendResult>) {
        assert!(
            matches!(result, PromiseOrValue::Promise(_)),
            "expected the MPC promise chain"
        );
    }

    fn spend_req(
        c: &mut Contract,
        dest: &str,
        amount: u128,
        nonce: u64,
        client_request_id: &str,
    ) -> PromiseOrValue<SpendResult> {
        c.request_spend(
            dest.to_string(),
            U128(amount),
            nonce,
            U128(DEFAULT_MAX_FEE_PER_GAS),
            U128(0),
            ETH_TRANSFER_GAS_LIMIT,
            client_request_id.to_string(),
        )
    }

    fn valid_sig() -> SignResult {
        SignResult {
            big_r: audit::AffinePoint {
                affine_point: "02cfa6fa7ae95777205bc042299689b3d1ceb215e648363a5c10be38fe89165dde"
                    .to_string(),
            },
            s: audit::Scalar {
                scalar: "56f85e0d041dba12fc4362f7a51f2f9f5aa3308700113f326e38082427a667f6"
                    .to_string(),
            },
            recovery_id: 1,
        }
    }

    #[test]
    fn structural_signature_validation_boundaries_and_encoding_variants() {
        let n_hex = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
        let n_minus_1 = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140";

        let with_point = |affine_point: &str| SignResult {
            big_r: audit::AffinePoint {
                affine_point: affine_point.to_string(),
            },
            ..valid_sig()
        };
        let with_scalar = |scalar: &str| SignResult {
            s: audit::Scalar {
                scalar: scalar.to_string(),
            },
            ..valid_sig()
        };

        // Valid fixture, uppercase hex, and short scalar encodings.
        assert!(Contract::is_valid_sign_result(&valid_sig()));
        assert!(Contract::is_valid_sign_result(&with_point(
            "03CFA6FA7AE95777205BC042299689B3D1CEB215E648363A5C10BE38FE89165DDE"
        )));
        assert!(Contract::is_valid_sign_result(&with_scalar("1")));
        assert!(Contract::is_valid_sign_result(&with_scalar("00FF")));
        assert!(Contract::is_valid_sign_result(&with_scalar(n_minus_1)));

        // Point-prefix parity is intentionally not tied to recovery_id: the
        // existing fixture already exercises 02 with recovery_id=1.
        assert_eq!(valid_sig().big_r.affine_point.as_bytes()[1], b'2');
        assert_eq!(valid_sig().recovery_id, 1);

        // Point encoding failures.
        assert!(!Contract::is_valid_sign_result(&with_point("")));
        assert!(!Contract::is_valid_sign_result(&with_point(
            "02cfa6fa7ae95777205bc042299689b3d1ceb215e648363a5c10be38fe89165dd"
        )));
        assert!(!Contract::is_valid_sign_result(&with_point(
            "02cfa6fa7ae95777205bc042299689b3d1ceb215e648363a5c10be38fe89165ddee"
        )));
        assert!(!Contract::is_valid_sign_result(&with_point(
            "04cfa6fa7ae95777205bc042299689b3d1ceb215e648363a5c10be38fe89165dde"
        )));
        assert!(!Contract::is_valid_sign_result(&with_point(
            "02zfa6fa7ae95777205bc042299689b3d1ceb215e648363a5c10be38fe89165dde"
        )));
        assert!(!Contract::is_valid_sign_result(&with_point(
            "02ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
        )));

        // r boundaries: zero and n are rejected; n-1 is structurally valid.
        assert!(!Contract::is_valid_sign_result(&with_point(
            "020000000000000000000000000000000000000000000000000000000000000000"
        )));
        assert!(!Contract::is_valid_sign_result(&with_point(&format!(
            "02{n_hex}"
        ))));
        assert!(Contract::is_valid_sign_result(&with_point(&format!(
            "03{n_minus_1}"
        ))));

        // Scalar encoding and range failures.
        assert!(!Contract::is_valid_sign_result(&with_scalar("")));
        assert!(!Contract::is_valid_sign_result(&with_scalar("0")));
        assert!(!Contract::is_valid_sign_result(&with_scalar("00")));
        assert!(!Contract::is_valid_sign_result(&with_scalar(n_hex)));
        assert!(!Contract::is_valid_sign_result(&with_scalar("gg")));
        assert!(!Contract::is_valid_sign_result(&with_scalar("0x12")));
        assert!(!Contract::is_valid_sign_result(&with_scalar(
            "11111111111111111111111111111111111111111111111111111111111111111"
        )));

        // Recovery identifier failures.
        let mut bad_recovery = valid_sig();
        bad_recovery.recovery_id = 2;
        assert!(!Contract::is_valid_sign_result(&bad_recovery));
    }

    #[test]
    fn structurally_invalid_signature_uses_ambiguous_callback_without_refund_or_nonce_release() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "struct-amb-0"));

        let mut invalid = valid_sig();
        invalid.recovery_id = 2;
        let bytes = near_sdk::serde_json::to_vec(&invalid).unwrap();
        let out = deliver_callback(&mut c, 0, T, PromiseResult::Successful(bytes));

        assert_eq!(out.decision, Decision::Blocked);
        assert_eq!(
            out.reason.as_deref(),
            Some("MPC response malformed or invalid; reservation and nonce kept locked")
        );
        let record = c.get_request(0).unwrap();
        assert_eq!(record.status, RequestStatus::SigningAmbiguous);
        assert!(!record.refunded);
        assert_eq!(record.signature, None);
        assert!(c.is_nonce_claimed(agent.clone(), 0));
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(c.get_pending_sign_count(), 0);
    }

    fn assert_callback_boundary_ambiguous(invalid: SignResult) {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "cb-bound-0"));
        assert_eq!(c.get_pending_sign_count(), 1);

        let bytes = near_sdk::serde_json::to_vec(&invalid).unwrap();
        let out = deliver_callback(&mut c, 0, T, PromiseResult::Successful(bytes.clone()));

        assert_eq!(out.decision, Decision::Blocked);
        assert_eq!(
            out.reason.as_deref(),
            Some("MPC response malformed or invalid; reservation and nonce kept locked")
        );
        let record = c.get_request(0).unwrap();
        assert_eq!(record.status, RequestStatus::SigningAmbiguous);
        assert!(!record.refunded);
        assert_eq!(record.signature, None);
        assert!(c.is_nonce_claimed(agent.clone(), 0));
        assert_eq!(c.get_next_nonce(agent.clone()), 1);
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(c.get_pending_sign_count(), 0);

        // Duplicate callback: idempotent ambiguous outcome, nothing released.
        let dup = deliver_callback(&mut c, 0, T, PromiseResult::Successful(bytes));
        assert_eq!(dup.decision, Decision::Blocked);
        let record = c.get_request(0).unwrap();
        assert_eq!(record.status, RequestStatus::SigningAmbiguous);
        assert!(!record.refunded);
        assert!(c.is_nonce_claimed(agent.clone(), 0));
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(c.get_pending_sign_count(), 0);
    }

    // recovery_id = 2 at callback level is already covered by
    // structurally_invalid_signature_uses_ambiguous_callback_*.
    #[test]
    fn callback_r_zero_takes_ambiguous_path_without_refund_or_release() {
        assert_callback_boundary_ambiguous(with_point_for_test(format!("02{}", "0".repeat(64))));
    }

    #[test]
    fn callback_r_equal_n_takes_ambiguous_path_without_refund_or_release() {
        assert_callback_boundary_ambiguous(with_point_for_test(format!(
            "02{}",
            "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"
        )));
    }

    #[test]
    fn callback_r_above_n_takes_ambiguous_path_without_refund_or_release() {
        assert_callback_boundary_ambiguous(with_point_for_test(format!("02{}", "f".repeat(64))));
    }

    #[test]
    fn callback_s_zero_takes_ambiguous_path_without_refund_or_release() {
        assert_callback_boundary_ambiguous(with_scalar_for_test("0".to_string()));
    }

    #[test]
    fn callback_s_equal_n_takes_ambiguous_path_without_refund_or_release() {
        assert_callback_boundary_ambiguous(with_scalar_for_test(
            "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141".to_string(),
        ));
    }

    #[test]
    fn callback_s_above_n_takes_ambiguous_path_without_refund_or_release() {
        assert_callback_boundary_ambiguous(with_scalar_for_test("f".repeat(64)));
    }

    fn with_point_for_test(affine_point: String) -> SignResult {
        SignResult {
            big_r: audit::AffinePoint { affine_point },
            ..valid_sig()
        }
    }

    fn with_scalar_for_test(scalar: String) -> SignResult {
        SignResult {
            s: audit::Scalar { scalar },
            ..valid_sig()
        }
    }

    fn deliver_callback(
        c: &mut Contract,
        request_id: u64,
        at_timestamp: u64,
        promise_result: PromiseResult,
    ) -> SpendResult {
        let rec = c
            .get_request(request_id)
            .expect("request record must exist");
        ctx_with_promise_result("fence.near", at_timestamp, promise_result);
        c.on_sign(
            rec.agent_id,
            rec.amount,
            rec.reserved,
            rec.day_index,
            rec.audit_id,
            rec.id,
            rec.destination,
            rec.payload_hash.unwrap(),
            rec.unsigned_tx.unwrap(),
        )
    }

    // --------------------------------------------------------- core tests

    #[test]
    fn only_owner_can_call_admin_methods() {
        let agent = account("agent.near");
        let mut c = fence_as("attacker.near");
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(10), U128(100));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), EVM_DEST.to_string());
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.remove_destination(agent.clone(), EVM_DEST.to_string());
        }))
        .is_err());
        let mut c = fence();
        register_agent_via_timelock(&mut c, &agent, 10, 100);
        ctx("attacker.near");
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_paused(agent.clone(), true);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_nonce_floor(agent.clone(), 5);
        }))
        .is_err());
    }

    #[test]
    fn set_policy_rejects_invalid_limits() {
        let mut c = fence();
        let agent = account("agent.near");
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_register_agent(agent.clone(), U128(0), U128(100));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_register_agent(agent.clone(), U128(101), U128(100));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(0), U128(100));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(101), U128(100));
        }))
        .is_err());
        assert!(c.get_policy(agent).is_none());
    }

    #[test]
    fn add_and_remove_destination_canonicalizes_case() {
        let mut c = fence();
        let agent = account("agent.near");
        approve_destination_via_timelock(&mut c, &agent, EVM_DEST_MIXED);
        assert!(c.is_destination_allowed(agent.clone(), EVM_DEST_LOWER.to_string()));
        c.remove_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        assert!(!c.is_destination_allowed(agent.clone(), EVM_DEST_MIXED.to_string()));
        // Re-adding requires a timelocked proposal (legacy direct add_destination ABI removed).
        let prop = c.propose_add_destination(agent.clone(), EVM_DEST_MIXED.to_string());
        assert!(!c.is_destination_allowed(agent, EVM_DEST_LOWER.to_string()));
        assert_eq!(prop.status, ProposalStatus::Pending);
    }

    #[test]
    fn set_paused_toggles_and_panics_for_unknown_agent() {
        let mut c = fence();
        let agent = account("agent.near");
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_paused(account("unknown.near"), true);
        }))
        .is_err());
        register_agent_via_timelock(&mut c, &agent, 10, 100);
        c.set_paused(agent.clone(), true);
        assert!(c.get_policy(agent.clone()).unwrap().paused);
        c.set_paused(agent.clone(), false);
        assert!(!c.get_policy(agent).unwrap().paused);
    }

    #[test]
    fn unregistered_caller_writes_zero_persistent_storage() {
        let mut c = fence();
        ctx_at("stranger.near", T);
        let before = env::storage_usage();
        let v = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "unreg-1"));
        let after = env::storage_usage();
        assert_eq!(v.decision, Decision::Blocked);
        assert_eq!(v.reason.as_deref(), Some("no policy for agent"));
        assert_eq!(after, before, "unregistered caller must write 0 bytes");
        assert_eq!(c.get_audit_log_len(), 0);
    }

    #[test]
    fn mandatory_client_request_id_binds_params_and_blocks_duplicates() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        for bad in [
            "",
            "bad|id",
            "has space",
            &"x".repeat(MAX_CLIENT_REQUEST_ID_LEN + 1),
        ] {
            let v = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, bad));
            assert_eq!(v.reason.as_deref(), Some("invalid client_request_id"));
        }

        // Valid request with nonce 0.
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "inv-1042"));
        assert_eq!(c.get_next_nonce(agent.clone()), 1);

        // Exact retry (same params) -> duplicate client_request_id.
        let dup = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 0, "inv-1042"));
        assert_eq!(dup.reason.as_deref(), Some("duplicate client_request_id"));

        // Reuse same ID with conflicting amount -> explicit conflict rejection.
        let conflict = unwrap_value(spend_req(&mut c, EVM_DEST, 200, 1, "inv-1042"));
        assert_eq!(
            conflict.reason.as_deref(),
            Some("client_request_id reused with conflicting parameters")
        );
        assert_eq!(c.get_spent_today(agent), U128(100 + DEFAULT_FEE_WEI));
    }

    #[test]
    fn strict_sequential_nonce_blocks_jumps_u64_max_and_tracks_in_flight() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        // Arbitrary jumps blocked (prevents nonce gaps & u64::MAX poisoning).
        let jump = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 5, "jump-5"));
        assert_eq!(jump.reason.as_deref(), Some("nonce must be sequential"));
        let poison = unwrap_value(spend_req(&mut c, EVM_DEST, 10, u64::MAX, "poison"));
        assert_eq!(poison.reason.as_deref(), Some("nonce must be sequential"));

        // Nonce 0 accepted; get_next_nonce IMMEDIATELY advances to 1 while Signing!
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "seq-0"));
        assert_eq!(c.get_next_nonce(agent.clone()), 1);
        assert_eq!(c.get_pending_sign_count(), 1);

        // Reusing nonce 0 while in-flight blocked.
        let reuse = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 0, "seq-0-b"));
        assert_eq!(
            reuse.reason.as_deref(),
            Some("nonce already used or below floor")
        );

        // Next sequential nonce 1 accepted immediately (in a new transaction context).
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 1, "seq-1"));
        assert_eq!(c.get_next_nonce(agent), 2);
        assert_eq!(c.get_pending_sign_count(), 2);
    }

    #[test]
    fn set_nonce_floor_rejects_u64_max_and_decrease() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);

        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_nonce_floor(agent.clone(), u64::MAX);
        }))
        .is_err());

        c.set_nonce_floor(agent.clone(), 5);
        assert_eq!(c.get_next_nonce(agent.clone()), 5);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_nonce_floor(agent.clone(), 4);
        }))
        .is_err());
    }

    #[test]
    fn ambiguous_mpc_failure_and_malformed_response_never_refund_or_release_nonce() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Request 0: opaque PromiseResult::Failed (e.g. yield timeout).
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "amb-0"));
        let r0 = deliver_callback(&mut c, 0, T, PromiseResult::Failed);
        assert_eq!(r0.decision, Decision::Blocked);
        assert_eq!(
            r0.reason.as_deref(),
            Some("sign outcome ambiguous; reservation and nonce kept locked")
        );
        assert_eq!(
            c.get_request(0).unwrap().status,
            RequestStatus::SigningAmbiguous
        );
        assert!(!c.get_request(0).unwrap().refunded);
        assert!(c.is_nonce_claimed(agent.clone(), 0));
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(c.get_pending_sign_count(), 0);

        // Request 1: Successful receipt with malformed JSON (SIGNATURE_PRODUCED!).
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 200, 1, "amb-1"));
        let r1 = deliver_callback(
            &mut c,
            1,
            T,
            PromiseResult::Successful(b"{not-json".to_vec()),
        );
        assert_eq!(r1.decision, Decision::Blocked);
        assert_eq!(
            c.get_request(1).unwrap().status,
            RequestStatus::SigningAmbiguous
        );
        assert!(c.is_nonce_claimed(agent.clone(), 1));
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(300 + 2 * DEFAULT_FEE_WEI)
        );

        // Duplicate Failed callback on request 0 stays idempotent (no double audit).
        let audit_before = c.get_audit_log_len();
        let r0_dup = deliver_callback(&mut c, 0, T, PromiseResult::Failed);
        assert_eq!(r0_dup.decision, Decision::Blocked);
        assert_eq!(c.get_audit_log_len(), audit_before);

        // Legitimate LATE callback with valid signature resolves SigningAmbiguous -> Signed!
        let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
        let late_ok = deliver_callback(&mut c, 0, T, PromiseResult::Successful(sig_bytes));
        assert_eq!(late_ok.decision, Decision::Allowed);
        assert_eq!(late_ok.signature, Some(valid_sig()));
        assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);
        assert!(c.is_nonce_claimed(agent, 0));
    }

    #[test]
    fn owner_mark_signing_ambiguous_respects_timeout_and_preserves_locks() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "stuck-0"));

        // Premature mark fails.
        ctx_at("owner.near", T + SIGNING_TIMEOUT_NANOS - 1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.mark_signing_ambiguous(0);
        }))
        .is_err());

        // Non-owner fails even after timeout.
        ctx_at("attacker.near", T + SIGNING_TIMEOUT_NANOS);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.mark_signing_ambiguous(0);
        }))
        .is_err());

        // Owner marks ambiguous after timeout — reservation, nonce, AND MPC
        // deposit encumbrance ALL STAY LOCKED until `on_sign` actually executes!
        ctx_at("owner.near", T + SIGNING_TIMEOUT_NANOS);
        assert_eq!(c.mark_signing_ambiguous(0), RequestStatus::SigningAmbiguous);
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert!(c.is_nonce_claimed(agent, 0));
        assert_eq!(c.get_pending_sign_count(), 1);
        assert!(c.get_request(0).unwrap().mpc_deposit_encumbered);

        // Late valid callback settles deposit strictly once and resolves Signed!
        let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
        let late = deliver_callback(
            &mut c,
            0,
            T + SIGNING_TIMEOUT_NANOS + 10,
            PromiseResult::Successful(sig_bytes),
        );
        assert_eq!(late.decision, Decision::Allowed);
        assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);
        assert_eq!(c.get_pending_sign_count(), 0);
        assert!(!c.get_request(0).unwrap().mpc_deposit_encumbered);

        // Duplicate late callback does NOT decrement pending_sign_count again.
        let _ = deliver_callback(
            &mut c,
            0,
            T + SIGNING_TIMEOUT_NANOS + 20,
            PromiseResult::Failed,
        );
        assert_eq!(c.get_pending_sign_count(), 0);
        assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);
    }

    #[test]
    fn rate_limit_caps_persistent_audit_growth_and_low_reserve_blocks() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Send 25 blocked requests in the same 1-minute window.
        ctx_at("agent.near", T);
        let mut last_reason = None;
        for i in 0..25u32 {
            let v = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 0, &format!("spam-{i}")));
            assert_eq!(v.decision, Decision::Blocked);
            last_reason = v.reason;
        }
        assert_eq!(last_reason.as_deref(), Some("rate limit exceeded"));
        // Persistent audit entries MUST be bounded at MAX_BLOCKED_AUDITS_PER_WINDOW!
        assert_eq!(
            c.get_audit_log_len(),
            u64::from(MAX_BLOCKED_AUDITS_PER_WINDOW)
        );

        // Low prepaid gas rejected.
        ctx_with_gas_and_balance(
            "agent.near",
            T + RATE_WINDOW_NANOS,
            Gas::from_tgas(300),
            NearToken::from_near(10),
        );
        let low_gas = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "low-gas"));
        assert_eq!(low_gas.reason.as_deref(), Some("insufficient prepaid gas"));

        // Low liquid NEAR reserve rejected.
        ctx_with_gas_and_balance(
            "agent.near",
            T + RATE_WINDOW_NANOS,
            Gas::from_tgas(400),
            NearToken::from_millinear(50),
        );
        let low_bal = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "low-bal"));
        assert_eq!(
            low_bal.reason.as_deref(),
            Some("insufficient contract NEAR reserve")
        );
    }

    #[test]
    fn on_sign_binding_mismatch_and_unauthorized_caller_fail_closed() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 50, 0, "bind-0"));
        let rec = c.get_request(0).unwrap();

        // Unauthorized caller panics.
        ctx_with_promise_result("attacker.near", T, PromiseResult::Failed);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.on_sign(
                rec.agent_id.clone(),
                rec.amount,
                rec.reserved,
                rec.day_index,
                rec.audit_id,
                rec.id,
                rec.destination.clone(),
                rec.payload_hash.clone().unwrap(),
                rec.unsigned_tx.clone().unwrap(),
            );
        }))
        .is_err());

        // Mismatched destination fails closed and leaves Signing state intact.
        ctx_with_promise_result("fence.near", T, PromiseResult::Failed);
        let mismatch = c.on_sign(
            rec.agent_id,
            rec.amount,
            rec.reserved,
            rec.day_index,
            rec.audit_id,
            rec.id,
            "evm:0x2222222222222222222222222222222222222222".to_string(),
            rec.payload_hash.unwrap(),
            rec.unsigned_tx.unwrap(),
        );
        assert_eq!(
            mismatch.reason.as_deref(),
            Some("callback binding mismatch")
        );
        assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signing);
    }

    #[test]
    fn delayed_ambiguous_callback_across_day_boundary_preserves_both_invariants() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "day3"));

        ctx_at("agent.near", T + NANOS_PER_DAY);
        assert_promise(&spend_req(&mut c, EVM_DEST, 200, 1, "day4"));
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(200 + DEFAULT_FEE_WEI)
        );

        let res = deliver_callback(&mut c, 0, T + NANOS_PER_DAY, PromiseResult::Failed);
        assert_eq!(res.decision, Decision::Blocked);
        // Day 4 window untouched, nonce 0 still locked!
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(200 + DEFAULT_FEE_WEI)
        );
        assert!(c.is_nonce_claimed(agent, 0));
    }

    #[test]
    fn broadcast_observations_unverified_and_strictly_isolated() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 500, 0, "obs-1"));
        let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
        deliver_callback(&mut c, 0, T, PromiseResult::Successful(sig_bytes));

        ctx_at("attacker.near", T);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.report_broadcast(0, BroadcastStatus::Confirmed, Some(TX_HASH.to_string()));
        }))
        .is_err());

        ctx_at("agent.near", T);
        assert_eq!(
            c.report_broadcast(0, BroadcastStatus::Confirmed, Some(TX_HASH.to_string())),
            BroadcastStatus::Confirmed
        );
        let rec = c.get_request(0).unwrap();
        assert!(!rec.observation_verified);
        assert!(c.is_nonce_claimed(agent.clone(), 0));
        assert_eq!(c.get_spent_today(agent), U128(500 + DEFAULT_FEE_WEI));

        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.report_broadcast(0, BroadcastStatus::Unknown, None);
        }))
        .is_err());
    }

    #[test]
    fn fee_cap_gas_limit_checksum_and_arithmetic_boundaries() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST_MIXED);

        ctx_at("agent.near", T);
        // Checksummed allowlist matches lowercase request.
        assert_promise(&spend_req(&mut c, EVM_DEST_LOWER, 50, 0, "case-0"));
        assert_eq!(c.get_request(0).unwrap().destination, EVM_DEST_LOWER);

        // Invalid gas limit, zero fee, tip > max, excessive fee.
        assert_eq!(
            unwrap_value(c.request_spend(
                EVM_DEST_LOWER.to_string(),
                U128(10),
                1,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(0),
                20_999,
                "bad-gas".to_string(),
            ))
            .reason
            .as_deref(),
            Some("invalid gas_limit")
        );
        assert_eq!(
            unwrap_value(c.request_spend(
                EVM_DEST_LOWER.to_string(),
                U128(10),
                1,
                U128(0),
                U128(0),
                ETH_TRANSFER_GAS_LIMIT,
                "zero-fee".to_string(),
            ))
            .reason
            .as_deref(),
            Some("invalid fee parameters")
        );
        assert_eq!(
            unwrap_value(c.request_spend(
                EVM_DEST_LOWER.to_string(),
                U128(10),
                1,
                U128(1_000_000_000),
                U128(2_000_000_000),
                ETH_TRANSFER_GAS_LIMIT,
                "tip-gt".to_string(),
            ))
            .reason
            .as_deref(),
            Some("invalid fee parameters")
        );
        assert_eq!(
            unwrap_value(c.request_spend(
                EVM_DEST_LOWER.to_string(),
                U128(10),
                1,
                U128(u128::MAX),
                U128(0),
                ETH_TRANSFER_GAS_LIMIT,
                "ovf-fee".to_string(),
            ))
            .reason
            .as_deref(),
            Some("fee exceeds max_fee_cap")
        );

        // Fee drain blocked under small cap.
        ctx_at("owner.near", T + RATE_WINDOW_NANOS);
        let small_cap = 100_000_000_000_000u128;
        c.set_policy(agent.clone(), U128(small_cap), U128(small_cap));
        ctx_at("agent.near", T + RATE_WINDOW_NANOS);
        assert_eq!(
            unwrap_value(c.request_spend(
                EVM_DEST_LOWER.to_string(),
                U128(1),
                1,
                U128(200_000_000_000),
                U128(0),
                ETH_TRANSFER_GAS_LIMIT,
                "fee-drain".to_string(),
            ))
            .reason
            .as_deref(),
            Some("exceeds per_tx_limit")
        );

        // Overflow on amount + max_fee safely blocked (limit increase goes via timelock).
        ctx_at("owner.near", T + 2 * RATE_WINDOW_NANOS);
        increase_limits_via_timelock(&mut c, &agent, u128::MAX, u128::MAX);
        ctx_at("agent.near", T + 2 * RATE_WINDOW_NANOS);
        assert_eq!(
            unwrap_value(spend_req(&mut c, EVM_DEST_LOWER, u128::MAX, 1, "ovf-amt"))
                .reason
                .as_deref(),
            Some("exceeds per_tx_limit")
        );
    }

    fn flush_storage(c: &mut Contract) {
        c.policies.flush();
        c.spend_windows.flush();
        c.audit_log.flush();
        c.requests.flush();
        c.client_requests.flush();
        c.nonce_claims.flush();
        c.nonce_floors.flush();
        c.next_nonces.flush();
        c.rate_windows.flush();
        c.agent_policy_versions.flush();
        c.proposals.flush();
    }

    #[test]
    fn measure_storage_usage_deltas() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 10 * ONE_ETH, EVM_DEST);
        flush_storage(&mut c);

        // 1. Unregistered caller.
        ctx_at("unregistered.near", T);
        let s0 = env::storage_usage();
        let _ = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "m-unreg"));
        flush_storage(&mut c);
        let d_unreg = env::storage_usage().saturating_sub(s0);

        // 2. Rejected (registered) request.
        ctx_at("agent.near", T);
        let s1 = env::storage_usage();
        let _ = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 0, "m-rej-0"));
        flush_storage(&mut c);
        let d_rejected = env::storage_usage().saturating_sub(s1);

        // 3. Accepted (Signing) request.
        let s2 = env::storage_usage();
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "m-acc-0"));
        flush_storage(&mut c);
        let d_accepted = env::storage_usage().saturating_sub(s2);

        // 4. Signed callback (on_sign Ok) — capture exact bytes delta on storage.
        let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
        let rec_before_len = near_sdk::borsh::to_vec(&c.get_request(0).unwrap())
            .unwrap()
            .len();
        let _ = deliver_callback(&mut c, 0, T, PromiseResult::Successful(sig_bytes));
        flush_storage(&mut c);
        let rec_after_len = near_sdk::borsh::to_vec(&c.get_request(0).unwrap())
            .unwrap()
            .len();
        let d_signed_cb = rec_after_len.saturating_sub(rec_before_len);

        // 5. Ambiguous callback (accepted + on_sign Failed) — record + extra audit entry.
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 1, "m-amb-1"));
        flush_storage(&mut c);
        let rec_amb_before = near_sdk::borsh::to_vec(&c.get_request(1).unwrap())
            .unwrap()
            .len();
        let audit_before_amb = c.get_audit_log_len();
        let _ = deliver_callback(&mut c, 1, T, PromiseResult::Failed);
        flush_storage(&mut c);
        let rec_amb_after = near_sdk::borsh::to_vec(&c.get_request(1).unwrap())
            .unwrap()
            .len();
        let audit_amb_entry_len = near_sdk::borsh::to_vec(&c.get_audit_log(audit_before_amb, 1)[0])
            .unwrap()
            .len();
        let d_ambiguous_cb = rec_amb_after.saturating_sub(rec_amb_before) + audit_amb_entry_len;

        // 6. Duplicate request (within blocked audit cap).
        ctx_at("agent.near", T);
        let s5 = env::storage_usage();
        let _ = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 0, "m-acc-0"));
        flush_storage(&mut c);
        let d_dup = env::storage_usage().saturating_sub(s5);

        // 7. Rate-limited request (exhaust window first).
        ctx_at("agent.near", T + RATE_WINDOW_NANOS);
        for i in 0..MAX_REQUESTS_PER_WINDOW {
            let _ = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 2, &format!("rl-{i}")));
        }
        flush_storage(&mut c);
        let s6 = env::storage_usage();
        let _ = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 2, "rl-over"));
        flush_storage(&mut c);
        let d_ratelimited = env::storage_usage().saturating_sub(s6);

        println!(
            "STORAGE_DELTAS bytes: unregistered={d_unreg} rejected={d_rejected} accepted={d_accepted} signed_cb={d_signed_cb} ambiguous_cb={d_ambiguous_cb} duplicate={d_dup} rate_limited={d_ratelimited}"
        );
        assert_eq!(d_unreg, 0);
        assert_eq!(d_ratelimited, 0);
        assert!(d_accepted > 0);
    }

    #[test]
    fn large_audit_log_indexed_read_and_preview_determinism() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        for id in 0..500u64 {
            c.audit_log.push(AuditEntry {
                id,
                timestamp: T,
                agent_id: agent.clone(),
                destination: EVM_DEST.to_string(),
                amount: U128(0),
                decision: Decision::Blocked,
                reason: Some("seeded".to_string()),
            });
        }
        c.audit_counter = 500;
        assert_eq!(c.get_audit_log_len(), 500);
        let tail = c.get_audit_log(498, 5);
        assert_eq!(tail.len(), 2);
        assert_eq!(tail[1].id, 499);

        let a = c
            .preview_payload(
                EVM_DEST.to_string(),
                U128(50),
                0,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(0),
                ETH_TRANSFER_GAS_LIMIT,
            )
            .unwrap();
        let b = c
            .preview_payload(
                EVM_DEST.to_string(),
                U128(50),
                0,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(0),
                ETH_TRANSFER_GAS_LIMIT,
            )
            .unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
    }

    // ----------------------------------- restored baseline regression tests

    #[test]
    fn get_spent_today_is_zero_for_new_agent() {
        let c = fence();
        assert_eq!(c.get_spent_today(account("newbie.near")), U128(0));
    }

    #[test]
    fn over_per_tx_limit_is_blocked() {
        let mut c = fence();
        let agent = account("agent.near");
        let per_tx = DEFAULT_FEE_WEI + 100;
        setup_agent(&mut c, &agent, per_tx, 10 * per_tx, EVM_DEST);
        ctx_at("agent.near", T);
        let value = unwrap_value(spend_req(&mut c, EVM_DEST, 101, 0, "over-tx"));
        assert_eq!(value.decision, Decision::Blocked);
        assert_eq!(value.reason.as_deref(), Some("exceeds per_tx_limit"));
        assert_eq!(c.get_spent_today(agent), U128(0));
    }

    #[test]
    fn non_allowlisted_destination_is_blocked() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);
        ctx_at("agent.near", T);
        let value = unwrap_value(spend_req(
            &mut c,
            "evm:0x2222222222222222222222222222222222222222",
            10,
            0,
            "not-allowed",
        ));
        assert_eq!(value.decision, Decision::Blocked);
        assert_eq!(value.reason.as_deref(), Some("destination not allowlisted"));
        assert_eq!(c.get_spent_today(agent), U128(0));
    }

    #[test]
    fn paused_agent_is_blocked() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);
        c.set_paused(agent.clone(), true);
        ctx_at("agent.near", T);
        let value = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "paused-1"));
        assert_eq!(value.decision, Decision::Blocked);
        assert_eq!(value.reason.as_deref(), Some("agent is paused"));
        assert_eq!(c.get_spent_today(agent), U128(0));
    }

    #[test]
    fn set_policy_preserves_paused_on_update() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);
        c.set_paused(agent.clone(), true);
        // Immediate reduction preserves paused.
        c.set_policy(agent.clone(), U128(ONE_ETH / 2), U128(ONE_ETH));
        assert!(c.get_policy(agent.clone()).unwrap().paused);
        // Timelocked increase also preserves paused.
        increase_limits_via_timelock(&mut c, &agent, 2 * ONE_ETH, 4 * ONE_ETH);
        assert!(c.get_policy(agent).unwrap().paused);
    }

    #[test]
    fn two_spends_together_exceeding_daily_cap_second_is_blocked() {
        let mut c = fence();
        let agent = account("agent.near");
        let per_tx = DEFAULT_FEE_WEI + 100;
        let daily = 2 * DEFAULT_FEE_WEI + 150;
        setup_agent(&mut c, &agent, per_tx, daily, EVM_DEST);
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "cap-1"));
        ctx_at("agent.near", T);
        let second = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 1, "cap-2"));
        assert_eq!(second.decision, Decision::Blocked);
        assert_eq!(second.reason.as_deref(), Some("exceeds daily_cap"));
        assert_eq!(c.get_spent_today(agent), U128(DEFAULT_FEE_WEI + 100));
    }

    #[test]
    fn zero_amount_is_blocked() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);
        ctx_at("agent.near", T);
        let value = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 0, "zero-1"));
        assert_eq!(value.decision, Decision::Blocked);
        assert_eq!(
            value.reason.as_deref(),
            Some("amount must be greater than zero")
        );
        assert_eq!(c.get_spent_today(agent), U128(0));
    }

    #[test]
    fn daily_window_resets_after_one_day() {
        let mut c = fence();
        let agent = account("agent.near");
        let cap = DEFAULT_FEE_WEI + 100;
        setup_agent(&mut c, &agent, cap, cap, EVM_DEST);
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "day-1"));
        ctx_at("agent.near", T);
        assert_eq!(
            unwrap_value(spend_req(&mut c, EVM_DEST, 1, 1, "day-1-over")).decision,
            Decision::Blocked
        );
        ctx_at("agent.near", T + NANOS_PER_DAY);
        assert_eq!(c.get_spent_today(agent.clone()), U128(0));
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 1, "day-2"));
        assert_eq!(c.get_spent_today(agent), U128(cap));
    }

    #[test]
    fn agent_a_cannot_use_agent_bs_policy() {
        let mut c = fence();
        let agent_b = account("agent-b.near");
        setup_agent(&mut c, &agent_b, ONE_ETH, 2 * ONE_ETH, EVM_DEST);
        ctx_at("agent-a.near", T);
        let value = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "cross-1"));
        assert_eq!(value.decision, Decision::Blocked);
        assert_eq!(value.reason.as_deref(), Some("no policy for agent"));
        assert_eq!(c.get_spent_today(agent_b), U128(0));
    }

    #[test]
    fn preview_payload_changes_with_each_field() {
        let c = fence();
        let base = c
            .preview_payload(
                EVM_DEST.to_string(),
                U128(50),
                7,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(DEFAULT_MAX_FEE_PER_GAS),
                ETH_TRANSFER_GAS_LIMIT,
            )
            .unwrap();
        assert_ne!(
            base,
            c.preview_payload(
                "evm:0x2222222222222222222222222222222222222222".to_string(),
                U128(50),
                7,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(DEFAULT_MAX_FEE_PER_GAS),
                ETH_TRANSFER_GAS_LIMIT,
            )
            .unwrap()
        );
        assert_ne!(
            base,
            c.preview_payload(
                EVM_DEST.to_string(),
                U128(51),
                7,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(DEFAULT_MAX_FEE_PER_GAS),
                ETH_TRANSFER_GAS_LIMIT,
            )
            .unwrap()
        );
        assert_ne!(
            base,
            c.preview_payload(
                EVM_DEST.to_string(),
                U128(50),
                8,
                U128(DEFAULT_MAX_FEE_PER_GAS),
                U128(DEFAULT_MAX_FEE_PER_GAS),
                ETH_TRANSFER_GAS_LIMIT,
            )
            .unwrap()
        );
    }

    #[test]
    fn malformed_destination_rejected_in_add_destination_and_blocked_in_spend() {
        let mut c = fence();
        let agent = account("agent.near");
        register_agent_via_timelock(&mut c, &agent, ONE_ETH, 2 * ONE_ETH);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), "evm:0xZZZ".to_string());
        }))
        .is_err());
        ctx_at("agent.near", T);
        let value = unwrap_value(spend_req(&mut c, "evm:0xZZZ", 50, 0, "bad-dest"));
        assert_eq!(value.decision, Decision::Blocked);
        assert_eq!(value.reason.as_deref(), Some("destination not allowlisted"));
        assert_eq!(c.get_spent_today(agent), U128(0));
    }

    #[test]
    fn pending_sign_count_never_double_decremented_across_ambiguous_callbacks() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Request 0 stays Signing; Request 1 marked ambiguous by owner (still encumbered!).
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "p-0"));
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 1, "p-1"));
        assert_eq!(c.get_pending_sign_count(), 2);

        ctx_at("owner.near", T + SIGNING_TIMEOUT_NANOS);
        assert_eq!(c.mark_signing_ambiguous(1), RequestStatus::SigningAmbiguous);
        // MUST remain 2 because neither callback has executed yet.
        assert_eq!(c.get_pending_sign_count(), 2);

        // First Failed callback on request 1 settles deposit once (2 -> 1).
        let _ = deliver_callback(&mut c, 1, T + SIGNING_TIMEOUT_NANOS, PromiseResult::Failed);
        assert_eq!(c.get_pending_sign_count(), 1);
        assert!(!c.get_request(1).unwrap().mpc_deposit_encumbered);

        // Duplicate Failed callback on request 1 MUST NOT decrement request 0's count!
        let _ = deliver_callback(&mut c, 1, T + SIGNING_TIMEOUT_NANOS, PromiseResult::Failed);
        assert_eq!(c.get_pending_sign_count(), 1);
    }

    #[test]
    fn rejected_requests_cannot_exhaust_protected_reserve() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);
        flush_storage(&mut c);

        // Set balance below protected MIN_CONTRACT_RESERVE_YOCTO (0.1 NEAR).
        ctx_with_gas_and_balance(
            "agent.near",
            T,
            Gas::from_tgas(400),
            NearToken::from_millinear(80),
        );
        for i in 0..5u32 {
            let v = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 0, &format!("low-{i}")));
            assert_eq!(v.decision, Decision::Blocked);
        }
        // Persistent audit log MUST NOT grow when reserve would be breached.
        assert_eq!(c.get_audit_log_len(), 0);
    }

    // ----------------------------------------- Phase 2 governance tests

    #[test]
    fn guardian_can_pause_globally_and_per_agent_only() {
        let mut c = fence();
        let agent = account("agent.near");
        let guardian = account("guardian.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Unauthorized caller cannot set guardian or trigger emergency pause.
        ctx("attacker.near");
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_guardian(Some(guardian.clone()));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.emergency_pause_global();
        }))
        .is_err());

        // Owner configures guardian and queues a proposal to verify guardian cancel.
        ctx("owner.near");
        c.set_guardian(Some(guardian.clone()));
        assert_eq!(c.get_governance_status().guardian, Some(guardian.clone()));
        let prop = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());

        // Guardian has EXACTLY four governance mutation permissions:
        // 1. global pause, 2. per-agent pause, 3. cancel pending proposal, 4. revoke agent.
        ctx("guardian.near");
        c.emergency_pause_global();
        assert!(c.get_governance_status().global_paused);
        c.set_paused(agent.clone(), true);
        assert!(c.get_policy(agent.clone()).unwrap().paused);
        c.cancel_proposal(prop.id);
        assert!(c.get_proposal(prop.id).is_none());
        c.revoke_agent(agent.clone());
        assert!(c.is_agent_revoked(agent.clone()));

        // Guardian MUST NOT resume, reactivate, register, modify policy, manage allowlist,
        // transfer ownership, change guardian/timelock/nonce, create/execute proposals, or mark ambiguous.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_global_paused(false);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_paused(agent.clone(), false);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_reactivate_agent(agent.clone());
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_register_agent(account("new.near"), U128(10), U128(100));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(ONE_ETH / 2), U128(ONE_ETH));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.remove_destination(agent.clone(), EVM_DEST.to_string());
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_owner(account("evil.near"));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_guardian(None);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_nonce_floor(agent.clone(), 1);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.mark_signing_ambiguous(0);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(prop.id);
        }))
        .is_err());

        // Only owner can resume global and agent pause.
        ctx("owner.near");
        c.set_global_paused(false);
        c.set_paused(agent.clone(), false);
        assert!(!c.get_governance_status().global_paused);
        assert!(!c.get_policy(agent).unwrap().paused);
    }

    #[test]
    fn global_pause_blocks_new_spends_while_pending_callbacks_settle() {
        let mut c = fence();
        let agent = account("agent.near");
        let guardian = account("guardian.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        c.set_guardian(Some(guardian));

        // Agent submits request 0 while unpaused.
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "pre-pause-0"));
        assert_eq!(c.get_pending_sign_count(), 1);

        // Guardian activates global emergency pause.
        ctx_at("guardian.near", T + 1);
        c.emergency_pause_global();

        // New spends are immediately blocked with zero nonce/budget mutation.
        ctx_at("agent.near", T + 2);
        let blocked = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 1, "during-pause-1"));
        assert_eq!(blocked.decision, Decision::Blocked);
        assert_eq!(
            blocked.reason.as_deref(),
            Some("contract is globally paused")
        );
        assert_eq!(c.get_next_nonce(agent.clone()), 1);
        assert_eq!(c.get_spent_today(agent), U128(100 + DEFAULT_FEE_WEI));

        // Pending callback for request 0 MUST still settle cleanly during pause!
        let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
        let settled = deliver_callback(&mut c, 0, T + 3, PromiseResult::Successful(sig_bytes));
        assert_eq!(settled.decision, Decision::Allowed);
        assert_eq!(settled.signature, Some(valid_sig()));
        assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);
        assert_eq!(c.get_pending_sign_count(), 0);
    }

    #[test]
    fn agent_revocation_blocks_spend_preserves_history_and_reactivation_requires_timelock() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Request 0 is in-flight when agent is revoked.
        ctx_at("agent.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "rev-0"));
        assert_eq!(c.get_next_nonce(agent.clone()), 1);
        let audit_before = c.get_audit_log_len();

        // Non-owner cannot revoke.
        ctx_at("attacker.near", T + 1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.revoke_agent(agent.clone());
        }))
        .is_err());

        // Owner revokes immediately.
        ctx_at("owner.near", T + 2);
        c.revoke_agent(agent.clone());
        assert!(c.is_agent_revoked(agent.clone()));
        assert_eq!(c.get_governance_status().revoked_agents_count, 1);

        // Revoked agent cannot authorize new spends.
        ctx_at("agent.near", T + 3);
        let blocked = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 1, "rev-1"));
        assert_eq!(blocked.decision, Decision::Blocked);
        assert_eq!(blocked.reason.as_deref(), Some("agent is revoked"));

        // History, nonce claims, request records, and spend reservation are ALL preserved.
        assert!(c.is_nonce_claimed(agent.clone(), 0));
        assert_eq!(c.get_next_nonce(agent.clone()), 1);
        assert!(c
            .get_request_by_client_id(agent.clone(), "rev-0".to_string())
            .is_some());
        assert!(c.get_audit_log_len() >= audit_before);
        assert_eq!(
            c.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );

        // Pending callback for request 0 still settles safely while revoked.
        let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
        let settled = deliver_callback(&mut c, 0, T + 4, PromiseResult::Successful(sig_bytes));
        assert_eq!(settled.decision, Decision::Allowed);
        assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);

        // Reactivation requires timelocked proposal.
        ctx_at("owner.near", T + 5);
        let prop = c.propose_reactivate_agent(agent.clone());
        ctx_at("owner.near", prop.execute_after - 1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(prop.id);
        }))
        .is_err());

        ctx_at("owner.near", prop.execute_after);
        c.execute_proposal(prop.id);
        assert!(!c.is_agent_revoked(agent.clone()));
        assert_eq!(c.get_governance_status().revoked_agents_count, 0);

        // Reactivation MUST NOT enable replay of old client_request_id or nonce!
        ctx_at("agent.near", prop.execute_after + 1);
        let replay_id = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 0, "rev-0"));
        assert_eq!(
            replay_id.reason.as_deref(),
            Some("duplicate client_request_id")
        );
        let replay_nonce = unwrap_value(spend_req(&mut c, EVM_DEST, 100, 0, "rev-replay-n0"));
        assert_eq!(
            replay_nonce.reason.as_deref(),
            Some("nonce already used or below floor")
        );
        // Sequential nonce 1 works cleanly after reactivation.
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 1, "rev-post-1"));
    }

    #[test]
    fn timelock_lifecycle_early_cancel_double_exec_and_direct_bypass_blocked() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 2 * ONE_ETH, EVM_DEST);

        // Direct limit-increase bypasses MUST panic (legacy add_destination ABI removed).
        ctx_at("owner.near", T);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(2 * ONE_ETH), U128(2 * ONE_ETH));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(ONE_ETH), U128(3 * ONE_ETH));
        }))
        .is_err());

        // Propose destination addition.
        let p_add = c.propose_add_destination(agent.clone(), EVM_DEST_MIXED.to_string());
        assert_eq!(p_add.status, ProposalStatus::Pending);
        assert_eq!(p_add.execute_after, T + DEFAULT_TIMELOCK_DELAY_NANOS);
        assert_eq!(c.get_governance_status().pending_proposal_count, 1);

        // Early execution rejected.
        ctx_at("owner.near", p_add.execute_after - 1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_add.id);
        }))
        .is_err());

        // Execution at expiry succeeds.
        ctx_at("owner.near", p_add.execute_after);
        let executed = c.execute_proposal(p_add.id);
        assert_eq!(executed.status, ProposalStatus::Executed);
        assert!(c.is_destination_allowed(agent.clone(), EVM_DEST_LOWER.to_string()));
        assert_eq!(c.get_governance_status().pending_proposal_count, 0);

        // Double execution rejected.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_add.id);
        }))
        .is_err());

        // Cancelled proposal cannot execute.
        let p_inc = c.propose_limit_increase(agent.clone(), U128(3 * ONE_ETH), U128(6 * ONE_ETH));
        assert_eq!(c.get_pending_proposals(0, 10).len(), 1);
        let cancelled = c.cancel_proposal(p_inc.id);
        assert_eq!(cancelled.status, ProposalStatus::Cancelled);
        ctx_at("owner.near", p_inc.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_inc.id);
        }))
        .is_err());
        assert_eq!(c.get_policy(agent).unwrap().daily_cap, U128(2 * ONE_ETH));
    }

    #[test]
    fn stale_proposals_cannot_override_restrictive_policy_changes() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 4 * ONE_ETH, EVM_DEST);

        // Scenario A: queued limit increase invalidated by subsequent limit reduction.
        ctx_at("owner.near", T);
        let p_inc = c.propose_limit_increase(agent.clone(), U128(2 * ONE_ETH), U128(8 * ONE_ETH));
        c.set_policy(agent.clone(), U128(ONE_ETH / 2), U128(2 * ONE_ETH));
        ctx_at("owner.near", p_inc.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_inc.id);
        }))
        .is_err());
        assert_eq!(
            c.get_policy(agent.clone()).unwrap().per_tx_limit,
            U128(ONE_ETH / 2)
        );

        // Scenario B: queued destination addition invalidated by destination removal.
        let p_add = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        c.remove_destination(agent.clone(), EVM_DEST.to_string());
        ctx_at("owner.near", p_add.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_add.id);
        }))
        .is_err());
        assert!(!c.is_destination_allowed(agent.clone(), EVM_DEST_LOWER.to_string()));

        // Scenario C: queued expansion invalidated by agent revocation.
        let p_inc2 = c.propose_limit_increase(agent.clone(), U128(ONE_ETH), U128(4 * ONE_ETH));
        c.revoke_agent(agent.clone());
        ctx_at("owner.near", p_inc2.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_inc2.id);
        }))
        .is_err());
        assert!(c.is_agent_revoked(agent));
    }

    #[test]
    fn two_step_ownership_transfer_and_proposal_invalidation() {
        let mut c = fence();
        let agent = account("agent.near");
        let new_owner = account("new-owner.near");
        let guardian = account("guardian.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        c.set_guardian(Some(guardian.clone()));

        // Old owner queues a proposal before handover.
        ctx_at("owner.near", T);
        let old_prop = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());

        // Self-transfer rejected.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_owner(account("owner.near"));
        }))
        .is_err());

        // Propose and cancel works.
        c.propose_owner(new_owner.clone());
        assert_eq!(
            c.get_governance_status().pending_owner,
            Some(new_owner.clone())
        );
        c.cancel_ownership_transfer();
        assert_eq!(c.get_governance_status().pending_owner, None);

        // Re-propose; unauthorized account cannot accept; current owner retains authority.
        c.propose_owner(new_owner.clone());
        ctx_at("attacker.near", T + 1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.accept_ownership();
        }))
        .is_err());
        ctx_at("owner.near", T + 2);
        c.set_paused(agent.clone(), true);
        assert!(c.get_policy(agent.clone()).unwrap().paused);

        // Proposed owner accepts; previous owner loses admin authority; guardian preserved.
        ctx_at("new-owner.near", T + 3);
        c.accept_ownership();
        let status = c.get_governance_status();
        assert_eq!(status.owner, new_owner);
        assert_eq!(status.pending_owner, None);
        assert_eq!(status.guardian, Some(guardian));
        assert_eq!(status.ownership_epoch, 1);
        assert_eq!(status.pending_proposal_count, 0);

        ctx_at("owner.near", T + 4);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_paused(agent.clone(), false);
        }))
        .is_err());

        // Pending proposal queued by outgoing owner MUST fail execution even after timelock!
        ctx_at("new-owner.near", old_prop.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(old_prop.id);
        }))
        .is_err());
        assert!(!c.is_destination_allowed(agent.clone(), EVM_DEST_LOWER.to_string()));
        assert!(c.get_pending_proposals(0, 10).is_empty());

        // New owner can cancel old-epoch proposal cleanly; actual retained count drops to 0.
        c.cancel_proposal(old_prop.id);
        assert_eq!(c.get_governance_status().retained_proposal_count, 0);
        assert_eq!(c.get_governance_status().pending_proposal_count, 0);

        // New owner has full control.
        c.set_paused(agent.clone(), false);
        assert!(!c.get_policy(agent).unwrap().paused);
    }

    #[test]
    fn timelock_delay_bounds_and_governance_storage_reserve_limits() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Out-of-bounds delays rejected by propose_timelock_delay (min 10 min, max 7 days).
        // Note: legacy direct set_timelock_delay setter is completely removed from the contract ABI.
        assert_eq!(MIN_TIMELOCK_DELAY_NANOS, 600_000_000_000);
        assert_eq!(DEFAULT_TIMELOCK_DELAY_NANOS, 3_600_000_000_000);
        assert_eq!(MAX_TIMELOCK_DELAY_NANOS, 7 * NANOS_PER_DAY);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS - 1);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_timelock_delay(MAX_TIMELOCK_DELAY_NANOS + 1);
        }))
        .is_err());

        // Low liquid NEAR reserve rejects new governance proposal creation.
        flush_storage(&mut c);
        ctx_with_gas_and_balance(
            "owner.near",
            T,
            Gas::from_tgas(400),
            NearToken::from_millinear(80),
        );
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        }))
        .is_err());

        // Agent-scoped cap is 28 (4 slots reserved for global governance out of 32).
        ctx_at("owner.near", T);
        let agents: Vec<AccountId> = (0..4)
            .map(|i| account(&format!("cap-agent-{i}.near")))
            .collect();
        for a in &agents {
            register_agent_via_timelock(&mut c, a, ONE_ETH, 5 * ONE_ETH);
        }
        ctx_at("owner.near", T + 2 * DEFAULT_TIMELOCK_DELAY_NANOS);
        let mut created_agent_props = 0u64;
        'outer: for a in &agents {
            for i in 0..MAX_PENDING_PROPOSALS_PER_AGENT {
                if created_agent_props >= MAX_AGENT_RETAINED_PROPOSALS {
                    break 'outer;
                }
                c.propose_limit_increase(
                    a.clone(),
                    U128(ONE_ETH + u128::from(i) + 1),
                    U128(5 * ONE_ETH + u128::from(i) + 1),
                );
                created_agent_props += 1;
            }
        }
        assert_eq!(
            c.get_governance_status().agent_retained_proposal_count,
            MAX_AGENT_RETAINED_PROPOSALS
        );
        // 29th agent-scoped proposal MUST be rejected even though 4 reserved slots remain.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        }))
        .is_err());
        // Global governance proposals CAN occupy all 4 reserved slots (29..=32).
        for k in 0..(MAX_RETAINED_PROPOSALS - MAX_AGENT_RETAINED_PROPOSALS) {
            c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS + k);
        }
        assert_eq!(
            c.get_governance_status().retained_proposal_count,
            MAX_RETAINED_PROPOSALS
        );
        // 33rd total proposal is rejected.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_timelock_delay(2 * MIN_TIMELOCK_DELAY_NANOS);
        }))
        .is_err());
    }

    // ----------------------------------------- Phase 2.1 compliance tests

    #[test]
    fn direct_set_policy_cannot_register_new_agent_and_register_requires_timelock() {
        let mut c = fence();
        let agent = account("brand-new.near");
        // No implicit bootstrap bypass.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(ONE_ETH), U128(2 * ONE_ETH));
        }))
        .is_err());
        assert!(c.get_policy(agent.clone()).is_none());

        ctx_at("owner.near", T);
        let prop = c.propose_register_agent(agent.clone(), U128(ONE_ETH), U128(2 * ONE_ETH));
        assert!(c.get_policy(agent.clone()).is_none());

        // Early execution rejected.
        ctx_at("owner.near", prop.execute_after - 1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(prop.id);
        }))
        .is_err());

        // Matured execution registers agent, removes proposal record, and bumps policy version.
        ctx_at("owner.near", prop.execute_after);
        let executed = c.execute_proposal(prop.id);
        assert_eq!(executed.status, ProposalStatus::Executed);
        assert!(c.get_proposal(prop.id).is_none());
        assert_eq!(
            c.get_policy(agent.clone()).unwrap().per_tx_limit,
            U128(ONE_ETH)
        );
        assert_eq!(c.get_agent_policy_version(agent.clone()), 1);

        // Duplicate registration rejected.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_register_agent(agent, U128(ONE_ETH), U128(2 * ONE_ETH));
        }))
        .is_err());
    }

    #[test]
    fn timelock_delay_reduction_uses_current_delay_and_preserves_existing_timestamps() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("owner.near", T);
        let existing_prop = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        let delay_prop = c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS);
        // Must use CURRENT effective delay (1h), NOT proposed 10m.
        assert_eq!(delay_prop.execute_after, T + DEFAULT_TIMELOCK_DELAY_NANOS);
        assert_eq!(
            existing_prop.execute_after,
            T + DEFAULT_TIMELOCK_DELAY_NANOS
        );

        ctx_at("owner.near", delay_prop.execute_after);
        c.execute_proposal(delay_prop.id);
        assert_eq!(
            c.get_governance_status().timelock_delay_nanos,
            MIN_TIMELOCK_DELAY_NANOS
        );
        assert_eq!(c.get_governance_status().global_config_version, 1);

        // Existing proposal timestamp remains immutable.
        assert_eq!(
            c.get_proposal(existing_prop.id).unwrap().execute_after,
            T + DEFAULT_TIMELOCK_DELAY_NANOS
        );

        // Future proposals now use the newly effective 10-minute delay.
        let after_prop = c.propose_limit_increase(agent, U128(2 * ONE_ETH), U128(6 * ONE_ETH));
        assert_eq!(
            after_prop.execute_after,
            delay_prop.execute_after + MIN_TIMELOCK_DELAY_NANOS
        );
    }

    #[test]
    fn global_config_version_invalidates_stale_delay_proposals() {
        let mut c = fence();
        ctx_at("owner.near", T);
        let p1 = c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS);
        let p2 = c.propose_timelock_delay(2 * MIN_TIMELOCK_DELAY_NANOS);
        assert_eq!(p1.global_config_version, 0);
        assert_eq!(p2.global_config_version, 0);

        ctx_at("owner.near", p1.execute_after);
        c.execute_proposal(p1.id);
        assert_eq!(c.get_governance_status().global_config_version, 1);

        // p2 is now stale and cannot execute.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p2.id);
        }))
        .is_err());
        assert_eq!(
            c.get_governance_status().timelock_delay_nanos,
            MIN_TIMELOCK_DELAY_NANOS
        );

        // Bounded cleanup removes stale p2.
        assert_eq!(c.prune_invalidated(4), 1);
        assert!(c.get_proposal(p2.id).is_none());
        assert_eq!(c.get_governance_status().retained_proposal_count, 0);
    }

    #[test]
    fn per_agent_cap_8_and_ownership_transfer_preserves_retained_storage_count() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("owner.near", T);
        for i in 0..MAX_PENDING_PROPOSALS_PER_AGENT {
            c.propose_limit_increase(
                agent.clone(),
                U128(ONE_ETH + u128::from(i) + 1),
                U128(5 * ONE_ETH + u128::from(i) + 1),
            );
        }
        // 9th proposal for same agent rejected.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        }))
        .is_err());

        // Ownership transfer MUST NOT reset retained storage count or per-agent cap!
        let new_owner = account("new-owner.near");
        c.propose_owner(new_owner.clone());
        ctx_at("new-owner.near", T + 1);
        c.accept_ownership();
        let status = c.get_governance_status();
        assert_eq!(status.ownership_epoch, 1);
        assert_eq!(
            status.retained_proposal_count,
            MAX_PENDING_PROPOSALS_PER_AGENT
        );
        assert_eq!(status.pending_proposal_count, 0);
        // Still blocked until invalidated records are cleaned up.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        }))
        .is_err());

        // Cleanup frees slots so new proposals can be queued.
        assert_eq!(c.prune_invalidated(32), MAX_PENDING_PROPOSALS_PER_AGENT);
        assert_eq!(c.get_governance_status().retained_proposal_count, 0);
        let fresh = c.propose_add_destination(agent, EVM_DEST_LOWER.to_string());
        assert!(fresh.id >= MAX_PENDING_PROPOSALS_PER_AGENT);
    }

    #[test]
    fn bounded_cleanup_progresses_past_valid_proposals_and_keeps_monotonic_ids() {
        let mut c = fence();
        let a1 = account("a1.near");
        let a2 = account("a2.near");
        let guardian = account("guardian.near");
        setup_agent(&mut c, &a1, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        setup_agent(&mut c, &a2, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        c.set_guardian(Some(guardian));

        ctx_at("owner.near", T);
        // Put valid proposal for a1 BEFORE invalidated proposal for a2.
        let p_valid = c.propose_add_destination(a1, EVM_DEST_LOWER.to_string());
        let p_stale = c.propose_add_destination(a2.clone(), EVM_DEST_LOWER.to_string());
        c.revoke_agent(a2);

        // Guardian runs maintenance cleanup with max_cleanup = 1 — must skip p_valid and remove p_stale!
        ctx_at("guardian.near", T + 1);
        assert_eq!(c.prune_invalidated(1), 1);
        assert!(c.get_proposal(p_valid.id).is_some());
        assert!(c.get_proposal(p_stale.id).is_none());

        // Next proposal ID is strictly greater than p_stale.id (never reused).
        ctx_at("owner.near", T + 2);
        let p_next = c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS);
        assert!(p_next.id > p_stale.id);
    }

    #[test]
    fn mixed_restrictive_and_expansive_and_sequential_proposals_strict_versioning() {
        let mut c = fence();
        let agent = account("agent.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("owner.near", T);
        // Mixed restrictive + expansive update rejected.
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(ONE_ETH / 2), U128(6 * ONE_ETH));
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.set_policy(agent.clone(), U128(2 * ONE_ETH), U128(4 * ONE_ETH));
        }))
        .is_err());

        // Pause/resume bumps agent_policy_version and invalidates queued proposal.
        let p_pause_stale = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        let v_before = c.get_agent_policy_version(agent.clone());
        c.set_paused(agent.clone(), true);
        assert_eq!(c.get_agent_policy_version(agent.clone()), v_before + 1);
        c.set_paused(agent.clone(), false);
        assert_eq!(c.get_agent_policy_version(agent.clone()), v_before + 2);
        ctx_at("owner.near", p_pause_stale.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_pause_stale.id);
        }))
        .is_err());
        c.prune_invalidated(4);

        // Two queued proposals for the same agent: executing the first bumps
        // agent_policy_version and intentionally invalidates the second.
        let p1 = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        let p2 = c.propose_limit_increase(agent.clone(), U128(2 * ONE_ETH), U128(6 * ONE_ETH));
        ctx_at("owner.near", p1.execute_after);
        c.execute_proposal(p1.id);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p2.id);
        }))
        .is_err());
        assert_eq!(c.get_policy(agent).unwrap().per_tx_limit, U128(ONE_ETH));
    }

    #[test]
    fn nep297_governance_events_json_schema_verified() {
        let mut c = fence();
        let agent = account("agent.near");
        let guardian = account("guardian.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        let mut all_logs = Vec::new();

        c.set_guardian(Some(guardian));
        all_logs.extend(near_sdk::test_utils::get_logs());

        ctx_at("guardian.near", T);
        c.emergency_pause_global();
        all_logs.extend(near_sdk::test_utils::get_logs());

        ctx_at("owner.near", T + 1);
        c.set_global_paused(false);
        let prop = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        c.cancel_proposal(prop.id);
        c.revoke_agent(agent);
        all_logs.extend(near_sdk::test_utils::get_logs());

        let gov_events: Vec<near_sdk::serde_json::Value> = all_logs
            .iter()
            .filter_map(|line| line.strip_prefix("EVENT_JSON:"))
            .map(|json| near_sdk::serde_json::from_str(json).expect("valid NEP-297 JSON"))
            .collect();
        assert!(!gov_events.is_empty());
        for ev in &gov_events {
            assert_eq!(ev["standard"], GOV_EVENT_STANDARD);
            assert_eq!(ev["version"], GOV_EVENT_VERSION);
            assert!(ev["event"].is_string());
            assert!(ev["data"].is_array());
            assert_eq!(ev["data"].as_array().unwrap().len(), 1);
        }
        let names: Vec<&str> = gov_events
            .iter()
            .filter_map(|ev| ev["event"].as_str())
            .collect();
        for expected in [
            "guardian_updated",
            "global_paused",
            "global_resumed",
            "proposal_created",
            "proposal_cancelled",
            "agent_revoked",
        ] {
            assert!(
                names.contains(&expected),
                "missing NEP-297 event {expected} in {names:?}"
            );
        }
    }

    #[test]
    fn daily_request_count_limit_exhaustion_rollover_isolation_and_no_reset() {
        let mut c = fence();
        let a1 = account("agent1.near");
        let a2 = account("agent2.near");
        setup_agent(&mut c, &a1, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        setup_agent(&mut c, &a2, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Send MAX_REQUESTS_PER_DAY (100) rejected attempts across 5 separate minutes.
        for i in 0..MAX_REQUESTS_PER_DAY {
            let minute = u64::from(i / MAX_REQUESTS_PER_WINDOW);
            ctx_at("agent1.near", T + minute * RATE_WINDOW_NANOS);
            let v = unwrap_value(spend_req(&mut c, EVM_DEST, 0, 0, &format!("d-{i}")));
            assert_eq!(v.decision, Decision::Blocked);
        }
        assert_eq!(
            c.get_rate_window(a1.clone()).unwrap().daily_request_count,
            MAX_REQUESTS_PER_DAY
        );

        // 101st attempt in a fresh minute on the SAME UTC day is blocked by daily cap
        // and does NOT append a persistent audit row.
        let audit_before = c.get_audit_log_len();
        ctx_at("agent1.near", T + 10 * RATE_WINDOW_NANOS);
        let over = unwrap_value(spend_req(&mut c, EVM_DEST, 10, 0, "d-over"));
        assert_eq!(over.reason.as_deref(), Some("daily request limit exceeded"));
        assert_eq!(c.get_audit_log_len(), audit_before);

        // Policy reduction, revocation, and reactivation MUST NOT reset daily counter!
        ctx_at("owner.near", T + 11 * RATE_WINDOW_NANOS);
        c.set_policy(a1.clone(), U128(ONE_ETH / 2), U128(2 * ONE_ETH));
        c.revoke_agent(a1.clone());
        let react = c.propose_reactivate_agent(a1.clone());
        ctx_at("owner.near", react.execute_after);
        c.execute_proposal(react.id);
        assert_eq!(
            c.get_rate_window(a1.clone()).unwrap().daily_request_count,
            MAX_REQUESTS_PER_DAY
        );

        // Agent isolation: a2 is completely unaffected.
        ctx_at("agent2.near", T + 12 * RATE_WINDOW_NANOS);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "a2-ok"));

        // UTC day rollover resets a1's daily counter.
        ctx_at("agent1.near", T + NANOS_PER_DAY);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "a1-next-day"));
        assert_eq!(c.get_rate_window(a1).unwrap().daily_request_count, 1);
    }

    #[test]
    fn measure_largest_governance_proposal_storage() {
        let mut c = fence();
        // Worst-case 64-char NEAR account IDs + RegisterAgent / AddDestination with max-size limits.
        let long_owner = account(&"o".repeat(64));
        let long_agent = account(&"a".repeat(64));
        ctx_at("owner.near", T);
        c.propose_owner(long_owner.clone());
        ctx_at(long_owner.as_str(), T + 1);
        c.accept_ownership();
        flush_storage(&mut c);

        let before_reg = env::storage_usage();
        let p_reg = c.propose_register_agent(long_agent.clone(), U128(u128::MAX), U128(u128::MAX));
        flush_storage(&mut c);
        let reg_bytes = env::storage_usage().saturating_sub(before_reg);

        let before_dest = env::storage_usage();
        let p_dest = c.propose_add_destination(long_agent, EVM_DEST_LOWER.to_string());
        flush_storage(&mut c);
        let dest_bytes = env::storage_usage().saturating_sub(before_dest);

        println!(
            "PROPOSAL_STORAGE_BYTES max_register={reg_bytes} max_add_dest={dest_bytes} configured_bound={MAX_PROPOSAL_STORAGE_BYTES}"
        );
        assert!(
            u128::from(reg_bytes) <= MAX_PROPOSAL_STORAGE_BYTES,
            "RegisterAgent proposal ({reg_bytes} B) exceeds MAX_PROPOSAL_STORAGE_BYTES ({MAX_PROPOSAL_STORAGE_BYTES} B)"
        );
        assert!(
            u128::from(dest_bytes) <= MAX_PROPOSAL_STORAGE_BYTES,
            "AddDestination proposal ({dest_bytes} B) exceeds MAX_PROPOSAL_STORAGE_BYTES ({MAX_PROPOSAL_STORAGE_BYTES} B)"
        );
        // Clean up to confirm records actually release storage.
        c.cancel_proposal(p_reg.id);
        c.cancel_proposal(p_dest.id);
        assert_eq!(c.get_governance_status().retained_proposal_count, 0);
    }

    // ----------------------------------------- supplementary Stage B1 tests

    #[test]
    fn global_pause_and_resume_invalidate_queued_proposals_only_on_change() {
        let mut c = fence();
        let agent = account("agent.near");
        let guardian = account("guardian.near");
        setup_agent(&mut c, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        c.set_guardian(Some(guardian));

        ctx_at("owner.near", T);
        let p_agent = c.propose_add_destination(agent.clone(), EVM_DEST_LOWER.to_string());
        let p_delay = c.propose_timelock_delay(MIN_TIMELOCK_DELAY_NANOS);
        let v0 = c.get_governance_status().global_config_version;

        // First global pause increments global_config_version and invalidates BOTH proposals.
        ctx_at("guardian.near", T + 1);
        c.emergency_pause_global();
        let v1 = c.get_governance_status().global_config_version;
        assert_eq!(v1, v0 + 1);

        // Repeated pause against already-paused state MUST NOT increment version!
        c.emergency_pause_global();
        assert_eq!(c.get_governance_status().global_config_version, v1);
        ctx_at("owner.near", T + 2);
        c.set_global_paused(true);
        assert_eq!(c.get_governance_status().global_config_version, v1);

        // Resuming increments global_config_version once; repeated resume is a no-op.
        c.set_global_paused(false);
        let v2 = c.get_governance_status().global_config_version;
        assert_eq!(v2, v1 + 1);
        c.set_global_paused(false);
        assert_eq!(c.get_governance_status().global_config_version, v2);

        // Previously queued proposals MUST fail execution.
        ctx_at("owner.near", p_agent.execute_after);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_agent.id);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p_delay.id);
        }))
        .is_err());
        assert!(!c.is_destination_allowed(agent, EVM_DEST_LOWER.to_string()));
    }

    #[test]
    fn permissionless_prune_invalidated_preserves_valid_and_has_no_side_effects() {
        let mut c = fence();
        let a1 = account("a1.near");
        let a2 = account("a2.near");
        setup_agent(&mut c, &a1, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        setup_agent(&mut c, &a2, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        // Record a real spend request to verify prune never touches Phase 1 replay state.
        ctx_at("a1.near", T);
        assert_promise(&spend_req(&mut c, EVM_DEST, 100, 0, "keep-me"));

        ctx_at("owner.near", T + 1);
        let p_valid = c.propose_add_destination(a1.clone(), EVM_DEST_LOWER.to_string());
        let p_stale = c.propose_add_destination(a2.clone(), EVM_DEST_LOWER.to_string());
        c.revoke_agent(a2);

        // Completely arbitrary caller runs permissionless prune_invalidated(32).
        ctx_at("random-stranger.near", T + 2);
        assert_eq!(c.prune_invalidated(MAX_PRUNE), 1);
        // Valid proposal preserved, stale removed.
        assert!(c.get_proposal(p_valid.id).is_some());
        assert!(c.get_proposal(p_stale.id).is_none());
        // Repeated prune is a safe no-op returning 0.
        assert_eq!(c.prune_invalidated(MAX_PRUNE), 0);
        // Zero side effects on replay protection, spend window, or ownership.
        assert!(c
            .get_request_by_client_id(a1.clone(), "keep-me".to_string())
            .is_some());
        assert!(c.is_nonce_claimed(a1.clone(), 0));
        assert_eq!(c.get_spent_today(a1), U128(100 + DEFAULT_FEE_WEI));
        assert_eq!(c.get_owner(), account("owner.near"));
    }

    #[test]
    fn two_registration_proposals_executing_one_invalidates_the_other() {
        let mut c = fence();
        let newbie = account("newbie-two.near");
        ctx_at("owner.near", T);
        let p1 = c.propose_register_agent(newbie.clone(), U128(ONE_ETH), U128(2 * ONE_ETH));
        let p2 = c.propose_register_agent(newbie.clone(), U128(2 * ONE_ETH), U128(4 * ONE_ETH));
        assert_eq!(c.get_agent_policy_version(newbie.clone()), 0);

        ctx_at("owner.near", p1.execute_after);
        c.execute_proposal(p1.id);
        assert_eq!(c.get_agent_policy_version(newbie.clone()), 1);

        // Second registration proposal MUST fail because agent_policy_version bumped (and agent exists).
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.execute_proposal(p2.id);
        }))
        .is_err());
        assert_eq!(c.get_policy(newbie).unwrap().per_tx_limit, U128(ONE_ETH));
    }

    #[test]
    fn proposal_payload_and_event_size_bounds_verified() {
        let mut c = fence();
        let long_owner = account(&"o".repeat(64));
        let long_agent = account(&"a".repeat(64));
        ctx_at("owner.near", T);
        c.propose_owner(long_owner.clone());
        ctx_at(long_owner.as_str(), T + 1);
        c.accept_ownership();

        let p_reg = c.propose_register_agent(long_agent.clone(), U128(u128::MAX), U128(u128::MAX));
        let reg_borsh = near_sdk::borsh::to_vec(&p_reg).unwrap().len();
        let p_dest = c.propose_add_destination(long_agent, EVM_DEST_LOWER.to_string());
        let dest_borsh = near_sdk::borsh::to_vec(&p_dest).unwrap().len();

        let logs = near_sdk::test_utils::get_logs();
        let max_event_len = logs.iter().map(|l| l.len()).max().unwrap_or(0);
        let retained_vec_len = near_sdk::borsh::to_vec(&c.retained_proposal_ids)
            .unwrap()
            .len();
        println!(
            "BOUND_SIZES reg_borsh={reg_borsh} dest_borsh={dest_borsh} max_event_len={max_event_len} retained_vec_2={retained_vec_len}"
        );
        assert!(reg_borsh <= MAX_PROPOSAL_SERIALIZED_BYTES);
        assert!(dest_borsh <= MAX_PROPOSAL_SERIALIZED_BYTES);
        assert!(max_event_len <= MAX_EVENT_LOG_BYTES);
        assert!(max_event_len < 16_384); // NEAR runtime per-log limit
    }

    // ----------------------------------------- B1.1 initialization & ABI tests

    #[test]
    fn b1_1_new_default_min_max_and_proposal_timestamp() {
        // 1. Default 1-hour delay when initial_delay_nanos is None.
        ctx_at("owner.near", T);
        let c_default = Contract::new(account("owner.near"), account("mpc.testnet"), None);
        assert_eq!(
            c_default.get_governance_status().timelock_delay_nanos,
            DEFAULT_TIMELOCK_DELAY_NANOS
        );

        // 2. Explicit inclusive minimum (10 minutes) and proposal timestamp.
        let mut c_min = Contract::new(
            account("owner.near"),
            account("mpc.testnet"),
            Some(MIN_TIMELOCK_DELAY_NANOS),
        );
        assert_eq!(
            c_min.get_governance_status().timelock_delay_nanos,
            MIN_TIMELOCK_DELAY_NANOS
        );
        let p_existing = c_min.propose_register_agent(account("a.near"), U128(10), U128(100));
        assert_eq!(p_existing.execute_after, T + MIN_TIMELOCK_DELAY_NANOS);

        // Post-init delay change requires governance approval; existing timestamp stays immutable.
        let p_delay = c_min.propose_timelock_delay(2 * MIN_TIMELOCK_DELAY_NANOS);
        assert_eq!(p_delay.execute_after, T + MIN_TIMELOCK_DELAY_NANOS);
        ctx_at("owner.near", p_delay.execute_after);
        c_min.execute_proposal(p_delay.id);
        assert_eq!(
            c_min.get_governance_status().timelock_delay_nanos,
            2 * MIN_TIMELOCK_DELAY_NANOS
        );
        assert_eq!(
            c_min.get_proposal(p_existing.id).unwrap().execute_after,
            T + MIN_TIMELOCK_DELAY_NANOS
        );

        // 3. Explicit inclusive maximum (7 days).
        ctx_at("owner.near", T);
        let mut c_max = Contract::new(
            account("owner.near"),
            account("mpc.testnet"),
            Some(MAX_TIMELOCK_DELAY_NANOS),
        );
        assert_eq!(
            c_max.get_governance_status().timelock_delay_nanos,
            MAX_TIMELOCK_DELAY_NANOS
        );
        let p_max = c_max.propose_register_agent(account("b.near"), U128(10), U128(100));
        assert_eq!(p_max.execute_after, T + MAX_TIMELOCK_DELAY_NANOS);
    }

    #[test]
    fn b1_1_new_rejects_out_of_bounds_initial_delay() {
        ctx_at("owner.near", T);
        for bad in [
            0u64,
            MIN_TIMELOCK_DELAY_NANOS - 1,
            MAX_TIMELOCK_DELAY_NANOS + 1,
            u64::MAX,
        ] {
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = Contract::new(account("owner.near"), account("mpc.testnet"), Some(bad));
            }));
            assert!(
                res.is_err(),
                "expected new() to reject out-of-bounds initial_delay_nanos={bad}"
            );
        }
    }

    #[test]
    fn b1_1_init_args_json_omitted_null_and_numeric() {
        // Mirrors the serde Input struct generated by `#[near]` for `Contract::new`.
        #[derive(near_sdk::serde::Deserialize)]
        #[serde(crate = "near_sdk::serde")]
        struct InitInput {
            owner: AccountId,
            mpc_account: AccountId,
            initial_delay_nanos: Option<u64>,
        }

        // Omitted field -> None -> 1 hour default.
        let omitted: InitInput =
            near_sdk::serde_json::from_str(r#"{"owner":"owner.near","mpc_account":"mpc.testnet"}"#)
                .expect("omitted initial_delay_nanos must deserialize to None");
        assert_eq!(omitted.initial_delay_nanos, None);

        // Explicit null -> None -> 1 hour default.
        let explicit_null: InitInput = near_sdk::serde_json::from_str(
            r#"{"owner":"owner.near","mpc_account":"mpc.testnet","initial_delay_nanos":null}"#,
        )
        .expect("null initial_delay_nanos must deserialize to None");
        assert_eq!(explicit_null.initial_delay_nanos, None);

        // Explicit numeric value -> Some(600_000_000_000).
        let explicit_num: InitInput = near_sdk::serde_json::from_str(
            r#"{"owner":"owner.near","mpc_account":"mpc.testnet","initial_delay_nanos":600000000000}"#,
        )
        .expect("numeric initial_delay_nanos must deserialize");
        assert_eq!(
            explicit_num.initial_delay_nanos,
            Some(MIN_TIMELOCK_DELAY_NANOS)
        );

        ctx_at("owner.near", T);
        let c1 = Contract::new(
            omitted.owner,
            omitted.mpc_account,
            omitted.initial_delay_nanos,
        );
        assert_eq!(
            c1.get_governance_status().timelock_delay_nanos,
            DEFAULT_TIMELOCK_DELAY_NANOS
        );
        let c2 = Contract::new(
            explicit_null.owner,
            explicit_null.mpc_account,
            explicit_null.initial_delay_nanos,
        );
        assert_eq!(
            c2.get_governance_status().timelock_delay_nanos,
            DEFAULT_TIMELOCK_DELAY_NANOS
        );
        let c3 = Contract::new(
            explicit_num.owner,
            explicit_num.mpc_account,
            explicit_num.initial_delay_nanos,
        );
        assert_eq!(
            c3.get_governance_status().timelock_delay_nanos,
            MIN_TIMELOCK_DELAY_NANOS
        );
    }

    #[test]
    fn b1_1_state_exists_guard_marks_contract_initialized() {
        ctx_at("owner.near", T);
        assert!(!<Contract as near_sdk::state::ContractState>::state_exists());
        let c = Contract::new(account("owner.near"), account("mpc.testnet"), None);
        env::state_write(&c);
        // On-chain `#[init]` extern generated by `near-sdk-macros` panics with
        // "The contract has already been initialized" whenever state_exists() is true.
        assert!(<Contract as near_sdk::state::ContractState>::state_exists());
    }

    // ============================================================================
    // Phase 3C Gate C1: Property-based tests (proptest)
    // Test-only code, compiled out in release builds.
    // ============================================================================

    // --- Independent arithmetic oracle (Task 3) ---
    //
    // Computes expected accept/reject decisions using explicit checked arithmetic.
    // Independent re-derivation of the payment rules for cross-checking the
    // production authorization logic. Does NOT copy the production function.

    fn oracle_check_payment(
        amount: u128,
        max_fee_per_gas: u128,
        max_priority_fee_per_gas: u128,
        gas_limit: u64,
        per_tx_limit: u128,
        daily_cap: u128,
        spent_today: u128,
    ) -> Result<u128, &'static str> {
        // Amount must be positive.
        if amount == 0 {
            return Err("amount must be greater than zero");
        }
        // Gas limit must be exactly ETH_TRANSFER_GAS_LIMIT.
        if gas_limit != ETH_TRANSFER_GAS_LIMIT {
            return Err("invalid gas_limit");
        }
        // Fee parameters must be valid.
        if max_fee_per_gas == 0 || max_priority_fee_per_gas > max_fee_per_gas {
            return Err("invalid fee parameters");
        }
        // Max fee multiplication with overflow check (matches production).
        let max_fee = match max_fee_per_gas.checked_mul(gas_limit as u128) {
            Some(fee) => fee,
            None => return Err("fee exceeds max_fee_cap"),
        };
        if max_fee > MAX_FEE_WEI {
            return Err("fee exceeds max_fee_cap");
        }
        // Total cost with overflow check (matches production: overflow -> per_tx_limit).
        let total_cost = match amount.checked_add(max_fee) {
            Some(cost) => cost,
            None => return Err("exceeds per_tx_limit"),
        };
        if total_cost > per_tx_limit {
            return Err("exceeds per_tx_limit");
        }
        // Daily cap with overflow check.
        let new_spent = match spent_today.checked_add(total_cost) {
            Some(s) => s,
            None => return Err("exceeds daily_cap"),
        };
        if new_spent > daily_cap {
            return Err("exceeds daily_cap");
        }
        Ok(total_cost)
    }

    // --- Test isolation helpers ---

    /// Static counter for generating unique agent IDs across proptest cases
    /// within a single test function (avoids state leakage between cases).
    static PROP_CASE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// Register a fresh agent on the given contract with policy and allowlist,
    /// then set context to time T. Uses a unique agent ID per call to avoid
    /// state leakage between proptest cases within a single test function.
    ///
    /// Directly inserts policy and allowlist entries (bypassing governance
    /// proposals) for test simplicity and speed.
    fn prop_register_agent(c: &mut Contract, per_tx: u128, daily: u128) -> AccountId {
        let case_id = PROP_CASE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let agent: AccountId = format!("prop-agent-{}.near", case_id).parse().unwrap();
        c.policies.insert(
            agent.clone(),
            Policy {
                per_tx_limit: U128(per_tx),
                daily_cap: U128(daily),
                paused: false,
            },
        );
        c.allowlist
            .insert(Contract::allowlist_key(&agent, EVM_DEST));
        ctx_at("agent.near", T);
        agent
    }

    /// Spend using the next sequential nonce and a unique client_request_id.
    /// Sets the call context to the agent so env::predecessor_account_id()
    /// inside request_spend resolves to the registered agent.
    struct PropSpendParams<'a> {
        dest: &'a str,
        amount: u128,
        max_fee_per_gas: u128,
        max_priority_fee_per_gas: u128,
        gas_limit: u64,
        client_request_id: &'a str,
    }

    fn prop_spend(
        c: &mut Contract,
        agent: &AccountId,
        params: PropSpendParams<'_>,
    ) -> PromiseOrValue<SpendResult> {
        ctx_at(agent.as_str(), T);
        let nonce = c.get_next_nonce(agent.clone());
        c.request_spend(
            params.dest.to_string(),
            U128(params.amount),
            nonce,
            U128(params.max_fee_per_gas),
            U128(params.max_priority_fee_per_gas),
            params.gas_limit,
            params.client_request_id.to_string(),
        )
    }

    fn prop_spend_with_nonce(
        c: &mut Contract,
        agent: &AccountId,
        dest: &str,
        amount: u128,
        nonce: u64,
        client_request_id: &str,
    ) -> PromiseOrValue<SpendResult> {
        ctx_at(agent.as_str(), T);
        c.request_spend(
            dest.to_string(),
            U128(amount),
            nonce,
            U128(DEFAULT_MAX_FEE_PER_GAS),
            U128(DEFAULT_MAX_FEE_PER_GAS),
            ETH_TRANSFER_GAS_LIMIT,
            client_request_id.to_string(),
        )
    }

    /// Execute an accepted request and drop the MPC promise immediately. Keeping
    /// many `Promise` values alive and dropping them together triggers a
    /// recursive-drop stack overflow in near-sdk 5.30.1 (`Promise::drop` ->
    /// `construct_recursively`); the contract state is already durable when the
    /// promise is returned, so the handle does not need to be retained.
    fn accept_and_drop_promise(result: PromiseOrValue<SpendResult>) {
        match result {
            PromiseOrValue::Promise(p) => drop(p),
            PromiseOrValue::Value(v) => {
                panic!("expected accepted request, got blocked: {:?}", v.reason)
            }
        }
    }

    // --- P01: Fee-inclusive per-tx limit (INV-01) ---
    // Verifies that accepted payments reserve amount + max_fee, and that the
    // per-tx limit is enforced against the worst-case total cost.

    proptest! {
        #[test]
        fn prop_fee_inclusive_per_tx_limit(
            amount in prop_oneof![Just(0u128), Just(1u128), Just(ONE_ETH), Just(u128::MAX), 0u128..=ONE_ETH],
            max_fee_per_gas in prop_oneof![Just(1u128), Just(1_000_000_000u128), 1u128..=1_000_000_000],
            max_priority_fee_per_gas in 0u128..=1_000_000_000,
            per_tx_limit in prop_oneof![Just(1u128), Just(u128::MAX), 1u128..=u128::MAX],
        ) {
            let mut c = fresh_fence();
            let daily_cap = u128::MAX;
            let agent = prop_register_agent(&mut c, per_tx_limit, daily_cap);

            let expected = oracle_check_payment(
                amount,
                max_fee_per_gas,
                max_priority_fee_per_gas,
                ETH_TRANSFER_GAS_LIMIT,
                per_tx_limit,
                daily_cap,
                0,
            );

            let client_id = format!("prop-p01-{}-{}", amount, max_fee_per_gas);
            let spent_before = c.get_spent_today(agent.clone());
            let result = prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: EVM_DEST, amount, max_fee_per_gas,
                    max_priority_fee_per_gas, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &client_id,
                },
            );

            match expected {
                Ok(total_cost) => {
                    // Allowed request returns a Promise (MPC sign call dispatched)
                    prop_assert!(matches!(result, PromiseOrValue::Promise(_)));
                    prop_assert_eq!(
                        c.get_spent_today(agent.clone()),
                        U128(spent_before.0 + total_cost)
                    );
                }
                Err(reason) => {
                    // Blocked request returns an immediate Value and must not
                    // change financial state relative to the pre-request balance.
                    let spend_result = unwrap_value(result);
                    prop_assert_eq!(spend_result.decision, Decision::Blocked);
                    prop_assert_eq!(spend_result.reason.as_deref(), Some(reason));
                    prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before);
                }
            }
        }
    }

    // --- P02: Daily budget enforcement (INV-02) ---
    // Short sequences of payments within one UTC day. Each accepted reservation
    // must respect the daily budget applicable at admission. UTC rollover resets
    // the counter. Previously reduced policy limits do not retroactively apply.

    proptest! {
        #[test]
        fn prop_daily_budget_enforcement(
            amounts in prop::collection::vec(0u128..=ONE_ETH, 1..=10),
            max_fee_per_gas in 1u128..=1_000_000_000,
            max_priority_fee_per_gas in 0u128..=1_000_000_000,
            per_tx_limit in 1u128..=u128::MAX,
            daily_cap in 1u128..=u128::MAX,
        ) {
            prop_assume!(daily_cap >= per_tx_limit);
            let mut c = fresh_fence();
            let agent = prop_register_agent(&mut c, per_tx_limit, daily_cap);

            let mut spent_today: u128 = 0;

            for (i, &amount) in amounts.iter().enumerate() {
                let client_id = format!("prop-p02-{}-{}", i, amount);
                let expected = oracle_check_payment(
                    amount, max_fee_per_gas, max_priority_fee_per_gas,
                    ETH_TRANSFER_GAS_LIMIT, per_tx_limit, daily_cap, spent_today,
                );

                let result = prop_spend(
                    &mut c, &agent, PropSpendParams {
                        dest: EVM_DEST, amount, max_fee_per_gas,
                        max_priority_fee_per_gas, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &client_id,
                    },
                );

                match expected {
                    Ok(total_cost) => {
                        prop_assert!(matches!(result, PromiseOrValue::Promise(_)));
                        spent_today = spent_today.checked_add(total_cost).expect("no overflow");
                        prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spent_today));
                    }
                    Err(reason) => {
                        let spend_result = unwrap_value(result);
                        prop_assert_eq!(spend_result.decision, Decision::Blocked);
                        prop_assert_eq!(spend_result.reason.as_deref(), Some(reason));
                        prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spent_today));
                    }
                }
            }
        }
    }

    // --- P03: Maximum fee enforcement (INV-03) ---
    // Fee-per-gas values around boundary values, valid and invalid gas limits,
    // multiplication overflow, and invalid fee parameters.

    proptest! {
        #[test]
        fn prop_max_fee_enforcement(
            max_fee_per_gas in prop_oneof![Just(0u128), Just(1u128), Just(1_000_000_000u128), Just(u128::MAX), 1u128..=1_000_000_000],
            gas_limit in prop_oneof![Just(ETH_TRANSFER_GAS_LIMIT), Just(20_999u64), Just(21_001u64), Just(0u64), Just(u64::MAX), 1u64..=100_000],
            max_priority_fee_per_gas in 0u128..=1_000_000_000,
        ) {
            let mut c = fresh_fence();
            let per_tx_limit = u128::MAX;
            let daily_cap = u128::MAX;
            let agent = prop_register_agent(&mut c, per_tx_limit, daily_cap);

            let amount = ONE_ETH;
            let expected = oracle_check_payment(
                amount, max_fee_per_gas, max_priority_fee_per_gas,
                gas_limit, per_tx_limit, daily_cap, 0,
            );

            let client_id = format!("prop-p03-{}-{}", max_fee_per_gas, gas_limit);
            let spent_before = c.get_spent_today(agent.clone());
            let result = prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: EVM_DEST, amount, max_fee_per_gas,
                    max_priority_fee_per_gas, gas_limit, client_request_id: &client_id,
                },
            );

            match expected {
                Ok(total_cost) => {
                    prop_assert!(matches!(result, PromiseOrValue::Promise(_)));
                    prop_assert_eq!(
                        c.get_spent_today(agent.clone()),
                        U128(spent_before.0 + total_cost)
                    );
                }
                Err(reason) => {
                    let spend_result = unwrap_value(result);
                    prop_assert_eq!(spend_result.decision, Decision::Blocked);
                    prop_assert_eq!(spend_result.reason.as_deref(), Some(reason));
                    prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before);
                }
            }
        }
    }

    // --- P04: Client request ID replay protection (INV-04) ---
    // Valid and invalid request IDs, boundary lengths (0, 1, 128, 129),
    // duplicate with same params, duplicate with conflicting params.

    proptest! {
        #[test]
        fn prop_client_request_id_replay_protection(
            id_suffix in 0u64..100_000,
            amount1 in 1u128..=ONE_ETH,
            amount2 in 1u128..=ONE_ETH,
        ) {
            let mut c = fresh_fence();
            let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);
            let client_id = format!("prop-p04-{}", id_suffix);

            // First call with this ID should succeed (all checks pass).
            let result1 = prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: EVM_DEST, amount: amount1, max_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                    max_priority_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &client_id,
                },
            );
            prop_assert!(matches!(result1, PromiseOrValue::Promise(_)));
            let spent_after_first = c.get_spent_today(agent.clone());

            // Second call with same client_id but different nonce (auto-incremented)
            // -> "client_request_id reused with conflicting parameters".
            let result2 = unwrap_value(prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: EVM_DEST, amount: amount1, max_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                    max_priority_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &client_id,
                },
            ));
            prop_assert_eq!(result2.decision, Decision::Blocked);
            prop_assert_eq!(
                result2.reason.as_deref(),
                Some("client_request_id reused with conflicting parameters")
            );
            prop_assert_eq!(c.get_spent_today(agent.clone()), spent_after_first);

            // Same ID, different amount -> also "client_request_id reused with conflicting parameters".
            if amount1 != amount2 {
                let result3 = unwrap_value(prop_spend(
                    &mut c, &agent, PropSpendParams {
                        dest: EVM_DEST, amount: amount2, max_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                        max_priority_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &client_id,
                    },
                ));
                prop_assert_eq!(result3.decision, Decision::Blocked);
                prop_assert_eq!(
                    result3.reason.as_deref(),
                    Some("client_request_id reused with conflicting parameters")
                );
                prop_assert_eq!(c.get_spent_today(agent.clone()), spent_after_first);
            }
        }
    }

    // Also test invalid client_request_id lengths and characters.
    proptest! {
        #[test]
        fn prop_client_request_id_invalid_rejected(
            id_kind in prop_oneof![Just(0u8), Just(1u8), Just(2u8), Just(3u8), Just(4u8)],
        ) {
            let mut c = fresh_fence();
            let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);

            let dest_id = match id_kind {
                0 => "".to_string(),                                          // length 0
                1 => "x".repeat(MAX_CLIENT_REQUEST_ID_LEN + 1),              // length 129
                2 => "has space".to_string(),                                 // invalid char
                3 => "bad|id".to_string(),                                    // invalid char '|'
                4 => "valid-id-1".to_string(),                                // valid (control)
                _ => unreachable!(),
            };

            let spent_before = c.get_spent_today(agent.clone());
            let result = prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: EVM_DEST, amount: 100u128, max_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                    max_priority_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &dest_id,
                },
            );

            match id_kind {
                4 => {
                    prop_assert!(matches!(result, PromiseOrValue::Promise(_)));
                    prop_assert_eq!(
                        c.get_spent_today(agent.clone()),
                        U128(spent_before.0 + 100u128 + DEFAULT_FEE_WEI)
                    );
                }
                _ => {
                    let spend_result = unwrap_value(result);
                    prop_assert_eq!(spend_result.decision, Decision::Blocked);
                    prop_assert_eq!(spend_result.reason.as_deref(), Some("invalid client_request_id"));
                    prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before);
                }
            }
        }
    }

    // --- P05: Sequential Ethereum nonce enforcement (INV-05) ---
    // Exercises the real authorization path (`request_spend` with the agent as
    // predecessor) using short, bounded sequences. Promises are dropped
    // immediately: retaining many `Promise` handles triggers a recursive-drop
    // stack overflow in near-sdk 5.30.1 that is unrelated to contract logic.

    proptest! {
        #[test]
        fn prop_sequential_nonce_enforcement(
            in_flight_extra in 1u32..=4,
            jump in 1u64..=1000,
            dup_pick in 0usize..=3,
        ) {
            let mut c = fresh_fence();
            let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);

            let mut claimed: Vec<u64> = Vec::new();
            let cost = 100u128 + DEFAULT_FEE_WEI;

            // 1. Expected nonce acceptance (nonce 0).
            let expected = c.get_next_nonce(agent.clone());
            prop_assert_eq!(expected, 0);
            let spent_before = c.get_spent_today(agent.clone());
            accept_and_drop_promise(prop_spend_with_nonce(
                &mut c,
                &agent,
                EVM_DEST,
                100u128,
                expected,
                "p05-expected-0",
            ));
            prop_assert_eq!(
                c.get_spent_today(agent.clone()),
                U128(spent_before.0 + cost)
            );
            claimed.push(expected);
            prop_assert_eq!(c.get_next_nonce(agent.clone()), 1);
            prop_assert_eq!(c.get_pending_sign_count(), 1);
            prop_assert!(c.is_nonce_claimed(agent.clone(), expected));

            // 2. Multiple in-flight requests: accept sequential nonces without
            // callbacks, then verify pending/claim bookkeeping and financials.
            for i in 1..=in_flight_extra {
                let n = c.get_next_nonce(agent.clone());
                let spent_before = c.get_spent_today(agent.clone());
                accept_and_drop_promise(prop_spend_with_nonce(
                    &mut c,
                    &agent,
                    EVM_DEST,
                    100u128,
                    n,
                    &format!("p05-inflight-{i}"),
                ));
                prop_assert_eq!(
                    c.get_spent_today(agent.clone()),
                    U128(spent_before.0 + cost)
                );
                claimed.push(n);
            }
            let expected_after = c.get_next_nonce(agent.clone());
            prop_assert_eq!(expected_after, claimed.len() as u64);
            prop_assert_eq!(c.get_pending_sign_count(), claimed.len() as u64);
            for n in &claimed {
                prop_assert!(c.is_nonce_claimed(agent.clone(), *n));
            }

            // 3. Previously claimed nonce with a different request ID is
            // rejected; financial and nonce state are preserved.
            let dup_nonce = claimed[dup_pick % claimed.len()];
            let dup_id = format!("p05-dup-{dup_nonce}");
            let spent_before_reject = c.get_spent_today(agent.clone());
            let pending_before_reject = c.get_pending_sign_count();
            let next_before_reject = c.get_next_nonce(agent.clone());
            let dup = unwrap_value(prop_spend_with_nonce(
                &mut c,
                &agent,
                EVM_DEST,
                100u128,
                dup_nonce,
                &dup_id,
            ));
            prop_assert_eq!(dup.decision, Decision::Blocked);
            prop_assert_eq!(
                dup.reason.as_deref(),
                Some("nonce already used or below floor")
            );
            prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before_reject);
            prop_assert_eq!(c.get_pending_sign_count(), pending_before_reject);
            prop_assert_eq!(c.get_next_nonce(agent.clone()), next_before_reject);
            prop_assert!(c.is_nonce_claimed(agent.clone(), dup_nonce));

            // 4. Nonce jump is rejected; existing claims and next nonce preserved.
            let jump_nonce = expected_after + jump;
            let spent_before_jump = c.get_spent_today(agent.clone());
            let jump_res = unwrap_value(prop_spend_with_nonce(
                &mut c,
                &agent,
                EVM_DEST,
                100u128,
                jump_nonce,
                &format!("p05-jump-{jump_nonce}"),
            ));
            prop_assert_eq!(jump_res.decision, Decision::Blocked);
            prop_assert_eq!(jump_res.reason.as_deref(), Some("nonce must be sequential"));
            prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before_jump);
            prop_assert_eq!(c.get_next_nonce(agent.clone()), expected_after);
            prop_assert!(!c.is_nonce_claimed(agent.clone(), jump_nonce));
            for n in &claimed {
                prop_assert!(c.is_nonce_claimed(agent.clone(), *n));
            }

            // 5. Different request ID with an already claimed duplicate nonce.
            let dup2_nonce = claimed[(dup_pick + 1) % claimed.len()];
            let dup2 = unwrap_value(prop_spend_with_nonce(
                &mut c,
                &agent,
                EVM_DEST,
                100u128,
                dup2_nonce,
                &format!("p05-dup2-{dup2_nonce}"),
            ));
            prop_assert_eq!(dup2.decision, Decision::Blocked);
            prop_assert_eq!(
                dup2.reason.as_deref(),
                Some("nonce already used or below floor")
            );
            prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before_jump);
            prop_assert_eq!(c.get_next_nonce(agent.clone()), expected_after);

            // 6. u64::MAX rejection; no new claim and no financial change.
            let spent_before_max = c.get_spent_today(agent.clone());
            let max_res = unwrap_value(prop_spend_with_nonce(
                &mut c,
                &agent,
                EVM_DEST,
                100u128,
                u64::MAX,
                "p05-u64-max",
            ));
            prop_assert_eq!(max_res.decision, Decision::Blocked);
            prop_assert_eq!(max_res.reason.as_deref(), Some("nonce must be sequential"));
            prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before_max);
            prop_assert_eq!(c.get_next_nonce(agent.clone()), expected_after);
            prop_assert!(!c.is_nonce_claimed(agent.clone(), u64::MAX));

            // 7. Preservation of all existing claims after every rejection.
            prop_assert_eq!(c.get_next_nonce(agent.clone()), expected_after);
            prop_assert_eq!(c.get_pending_sign_count(), claimed.len() as u64);
            prop_assert_eq!(
                c.get_spent_today(agent.clone()),
                U128(spent_before.0 + (claimed.len() as u128) * cost)
            );
            for n in &claimed {
                prop_assert!(c.is_nonce_claimed(agent.clone(), *n));
            }
            prop_assert!(!c.is_nonce_claimed(agent.clone(), jump_nonce));
            prop_assert!(!c.is_nonce_claimed(agent.clone(), u64::MAX));
        }
    }

    // --- P06: Destination validation and allowlist enforcement (INV-08) ---
    // Valid canonical addresses, mixed-case, unapproved destinations, malformed
    // formats. Verified via request_spend (allowlist check) and preview_payload
    // (format validation).

    proptest! {
        #[test]
        fn prop_destination_validation_and_allowlist(
            dest_kind in prop_oneof![Just(0u8), Just(1u8), Just(2u8), Just(3u8), Just(4u8)],
        ) {
            let mut c = fresh_fence();
            let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);

            let dest = match dest_kind {
                0 => EVM_DEST.to_string(),           // valid canonical, allowlisted
                1 => EVM_DEST_MIXED.to_string(),     // mixed case; request_spend blocks via raw allowlist key
                2 => "evm:0x2222222222222222222222222222222222222222".to_string(), // valid format, not allowlisted
                3 => "evm:0xZZZ".to_string(),        // invalid format, not allowlisted
                4 => "evm:0x11111111111111111111111111111111111111111".to_string(), // 39 hex, invalid format
                _ => unreachable!(),
            };

            let spent_before = c.get_spent_today(agent.clone());
            let result = prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: &dest, amount: 100u128, max_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                    max_priority_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: "prop-p06",
                },
            );

            match dest_kind {
                0 => {
                    // Valid canonical address, allowlisted
                    prop_assert!(matches!(result, PromiseOrValue::Promise(_)));
                    prop_assert_eq!(
                        c.get_spent_today(agent.clone()),
                        U128(spent_before.0 + 100u128 + DEFAULT_FEE_WEI)
                    );
                }
                1..=4 => {
                    // All other destinations are rejected by request_spend
                    // (mixed case is not canonicalized for the raw allowlist key).
                    let spend_result = unwrap_value(result);
                    prop_assert_eq!(spend_result.decision, Decision::Blocked);
                    prop_assert_eq!(
                        spend_result.reason.as_deref(),
                        Some("destination not allowlisted")
                    );
                    prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before);
                }
                _ => unreachable!(),
            }

            // Format validation via preview_payload (independent of allowlist).
            // Malformed destinations return None from preview_payload.
            let preview_invalid = c.preview_payload(
                "evm:0xZZZ".to_string(), U128(100), 0,
                U128(DEFAULT_MAX_FEE_PER_GAS), U128(0), ETH_TRANSFER_GAS_LIMIT,
            );
            prop_assert_eq!(preview_invalid, None);

            // Valid destination returns a 64-char hex hash.
            let preview_valid = c.preview_payload(
                EVM_DEST.to_string(), U128(100), 0,
                U128(DEFAULT_MAX_FEE_PER_GAS), U128(0), ETH_TRANSFER_GAS_LIMIT,
            );
            prop_assert!(preview_valid.is_some());
            prop_assert_eq!(preview_valid.unwrap().len(), 64);
        }
    }

    // --- P07: Governance capacity bounds (INV-15) ---
    // Per-agent pending proposals cap (8), total retained cap (32).

    proptest! {
        #[test]
        fn prop_governance_capacity_bounds(
            num_proposals in 0u32..=35u32,
        ) {
            let mut c = fresh_fence();
            let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);

            // Governance calls require owner predecessor.
            ctx_at("owner.near", T);

            let mut created = 0u32;
            let mut capacity_panic = false;
            for i in 0..num_proposals {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.propose_limit_increase(
                        agent.clone(),
                        U128(ONE_ETH * (i as u128 + 2)),
                        U128(5 * ONE_ETH * (i as u128 + 2)),
                    )
                }));
                match result {
                    Ok(_) => created += 1,
                    Err(payload) => {
                        let message = if let Some(s) = payload.downcast_ref::<&str>() {
                            (*s).to_string()
                        } else if let Some(s) = payload.downcast_ref::<String>() {
                            s.clone()
                        } else {
                            String::new()
                        };
                        prop_assert_eq!(created, MAX_PENDING_PROPOSALS_PER_AGENT as u32);
                        prop_assert!(
                            message.contains("max pending proposals per agent reached"),
                            "unexpected governance panic: {message}"
                        );
                        capacity_panic = true;
                        break;
                    }
                }
            }

            let agent_retained = c.get_governance_status().agent_retained_proposal_count;
            prop_assert!(agent_retained <= MAX_PENDING_PROPOSALS_PER_AGENT);
            prop_assert_eq!(agent_retained, created as u64);
            prop_assert!(created <= MAX_PENDING_PROPOSALS_PER_AGENT as u32);
            if num_proposals > MAX_PENDING_PROPOSALS_PER_AGENT as u32 {
                prop_assert!(capacity_panic, "expected per-agent capacity panic");
            }
        }
    }

    // --- P08: Checked arithmetic boundaries (INV-17) ---
    // Boundary u128 and u64 inputs. Invalid arithmetic cannot produce accepted
    // payment with wrapped or reduced accounting.

    proptest! {
        #[test]
        fn prop_checked_arithmetic_boundaries(
            amount in prop_oneof![Just(0u128), Just(1u128), Just(u128::MAX), Just(u128::MAX - 1), 0u128..=ONE_ETH],
            max_fee_per_gas in prop_oneof![Just(1u128), Just(u128::MAX), 1u128..=1_000_000_000],
        ) {
            let mut c = fresh_fence();
            let per_tx_limit = u128::MAX;
            let daily_cap = u128::MAX;
            let agent = prop_register_agent(&mut c, per_tx_limit, daily_cap);

            let expected = oracle_check_payment(
                amount, max_fee_per_gas, 0, ETH_TRANSFER_GAS_LIMIT,
                per_tx_limit, daily_cap, 0,
            );

            let client_id = format!("prop-p08-{}-{}", amount, max_fee_per_gas);
            let spent_before = c.get_spent_today(agent.clone());
            let result = prop_spend(
                &mut c, &agent, PropSpendParams {
                    dest: EVM_DEST, amount, max_fee_per_gas,
                    max_priority_fee_per_gas: max_fee_per_gas, gas_limit: ETH_TRANSFER_GAS_LIMIT, client_request_id: &client_id,
                },
            );

            match expected {
                Ok(total_cost) => {
                    prop_assert!(matches!(result, PromiseOrValue::Promise(_)));
                    prop_assert_eq!(
                        c.get_spent_today(agent.clone()),
                        U128(spent_before.0 + total_cost)
                    );
                }
                Err(reason) => {
                    let spend_result = unwrap_value(result);
                    prop_assert_eq!(spend_result.decision, Decision::Blocked);
                    prop_assert_eq!(spend_result.reason.as_deref(), Some(reason));
                    prop_assert_eq!(c.get_spent_today(agent.clone()), spent_before);
                }
            }
        }
    }

    // --- Harness isolation regression test ---
    // Verifies that independent proptest-generated cases do not share persistent
    // storage: request IDs, nonce claims, governance proposals, and balances
    // are isolated between agents within a single contract instance.

    #[test]
    fn prop_harness_isolation_regression() {
        let mut c = fresh_fence();

        let agent1 = account("iso-agent-1.near");
        let agent2 = account("iso-agent-2.near");

        setup_agent(&mut c, &agent1, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        setup_agent(&mut c, &agent2, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at("iso-agent-1.near", T);
        ctx_at("iso-agent-2.near", T);

        // Both start with zero spent.
        assert_eq!(c.get_spent_today(agent1.clone()), U128(0));
        assert_eq!(c.get_spent_today(agent2.clone()), U128(0));

        // Spend from agent 1 only.
        let _ = prop_spend(
            &mut c,
            &agent1,
            PropSpendParams {
                dest: EVM_DEST,
                amount: 100u128,
                max_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                max_priority_fee_per_gas: DEFAULT_MAX_FEE_PER_GAS,
                gas_limit: ETH_TRANSFER_GAS_LIMIT,
                client_request_id: "iso-1",
            },
        );

        // Agent 1's spent increases; agent 2's stays at zero.
        assert_eq!(
            c.get_spent_today(agent1.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(c.get_spent_today(agent2.clone()), U128(0));

        // Nonce claims are isolated per agent.
        assert!(c.is_nonce_claimed(agent1.clone(), 0));
        assert!(!c.is_nonce_claimed(agent2.clone(), 0));

        // Request records are isolated per agent.
        assert!(c
            .get_request_by_client_id(agent1.clone(), "iso-1".to_string())
            .is_some());
        assert!(c
            .get_request_by_client_id(agent2.clone(), "iso-1".to_string())
            .is_none());
    }

    // --- Cross-case isolation regression (Task 2) ---
    // Uses one fixed agent ID for both "cases" so per-agent leakage cannot be
    // masked by unique IDs. Case A mutates global counters, per-agent policy,
    // spend/nonce/request/proposal state and the mocked promise results; case B
    // must observe a completely clean slate with a different timestamp/balance.
    #[test]
    fn prop_case_isolation_regression() {
        let agent = account("iso-shared-agent.near");

        // Case A: mutate global and per-agent state.
        let mut case_a = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
        setup_agent(&mut case_a, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);

        ctx_at(agent.as_str(), T);
        accept_and_drop_promise(prop_spend_with_nonce(
            &mut case_a,
            &agent,
            EVM_DEST,
            100u128,
            0,
            "iso-mutated",
        ));

        ctx_at("owner.near", T);
        let pending =
            case_a.propose_limit_increase(agent.clone(), U128(2 * ONE_ETH), U128(10 * ONE_ETH));
        assert_eq!(pending.id, 2);
        case_a.set_policy(agent.clone(), U128(500), U128(1000));

        ctx_with_promise_result("owner.near", T, PromiseResult::Successful(vec![]));

        assert_eq!(env::block_timestamp(), T);
        assert_eq!(
            env::account_balance(),
            NearToken::from_near(DEFAULT_BALANCE_NEAR)
        );
        assert_eq!(env::promise_results_count(), 1);
        assert_eq!(
            case_a.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(case_a.get_next_nonce(agent.clone()), 1);
        assert_eq!(case_a.get_pending_sign_count(), 1);
        assert!(case_a.is_nonce_claimed(agent.clone(), 0));
        assert!(case_a
            .get_request_by_client_id(agent.clone(), "iso-mutated".to_string())
            .is_some());
        assert_eq!(case_a.request_counter, 1);
        assert_eq!(case_a.proposal_counter, 3);
        assert!(case_a.audit_counter > 0);
        assert_eq!(case_a.get_governance_status().retained_proposal_count, 1);
        assert_eq!(
            case_a.get_governance_status().agent_retained_proposal_count,
            1
        );
        assert!(!case_a.audit_log.is_empty());
        assert!(case_a.policies.get(&agent).is_some());
        assert!(case_a
            .allowlist
            .contains(&Contract::allowlist_key(&agent, EVM_DEST)));
        assert!(case_a.spend_windows.get(&agent).is_some());
        assert!(case_a.rate_windows.get(&agent).is_some());
        assert!(case_a
            .nonce_claims
            .contains_key(&Contract::nonce_claim_key(&agent, 0)));
        assert!(case_a
            .client_requests
            .contains_key(&Contract::client_request_key(&agent, "iso-mutated")));
        assert!(case_a.requests.get(&0).is_some());
        assert!(case_a.proposals.get(&pending.id).is_some());
        assert!(!case_a.retained_proposal_ids.is_empty());

        // Case B: same agent, fresh case, different timestamp/balance.
        let mut case_b = fresh_fence_with("owner.near", T + NANOS_PER_DAY, 20, Vec::new());
        assert_eq!(env::block_timestamp(), T + NANOS_PER_DAY);
        assert_eq!(env::account_balance(), NearToken::from_near(20));
        assert_eq!(env::promise_results_count(), 0);

        assert_eq!(case_b.get_spent_today(agent.clone()), U128(0));
        assert_eq!(case_b.get_next_nonce(agent.clone()), 0);
        assert_eq!(case_b.get_pending_sign_count(), 0);
        assert!(!case_b.is_nonce_claimed(agent.clone(), 0));
        assert!(case_b
            .get_request_by_client_id(agent.clone(), "iso-mutated".to_string())
            .is_none());
        assert_eq!(case_b.request_counter, 0);
        assert_eq!(case_b.proposal_counter, 0);
        assert_eq!(case_b.audit_counter, 0);
        assert_eq!(case_b.get_governance_status().retained_proposal_count, 0);
        assert_eq!(
            case_b.get_governance_status().agent_retained_proposal_count,
            0
        );
        assert_eq!(case_b.audit_log.len(), 0);
        assert!(case_b.policies.get(&agent).is_none());
        assert!(!case_b
            .allowlist
            .contains(&Contract::allowlist_key(&agent, EVM_DEST)));
        assert!(case_b.spend_windows.get(&agent).is_none());
        assert!(case_b.rate_windows.get(&agent).is_none());
        assert!(case_b.next_nonces.get(&agent).is_none());
        assert!(case_b
            .nonce_claims
            .get(&Contract::nonce_claim_key(&agent, 0))
            .is_none());
        assert!(case_b
            .client_requests
            .get(&Contract::client_request_key(&agent, "iso-mutated"))
            .is_none());
        assert_eq!(case_b.requests.len(), 0);
        assert_eq!(case_b.proposals.len(), 0);
        assert!(case_b.retained_proposal_ids.is_empty());

        // Re-register the same agent from scratch in the fresh case, then spend at
        // nonce 0. This proves neither the policy/nonce claim nor the request
        // binding was inherited from case A.
        setup_agent(&mut case_b, &agent, ONE_ETH, 5 * ONE_ETH, EVM_DEST);
        ctx_at(agent.as_str(), T + NANOS_PER_DAY);
        accept_and_drop_promise(prop_spend_with_nonce(
            &mut case_b,
            &agent,
            EVM_DEST,
            100u128,
            0,
            "iso-fresh",
        ));
        assert_eq!(
            case_b.get_spent_today(agent.clone()),
            U128(100 + DEFAULT_FEE_WEI)
        );
        assert_eq!(case_b.get_next_nonce(agent.clone()), 1);
        assert!(case_b.is_nonce_claimed(agent.clone(), 0));
    }

    // ============================================================================
    // Phase 3C Gate C2.1: Property-based tests P09-P12 (test-only)
    // ============================================================================

    // --- P09: Ambiguous signing safety (INV-06) ---
    proptest! {
        #[test]
        fn prop_ambiguous_signing_safety(
            amount in prop_oneof![Just(1u128), Just(ONE_ETH), 1u128..=ONE_ETH],
            mode in 0u8..=4,
            dt_offset in prop_oneof![
                Just(0u64),
                Just(SIGNING_TIMEOUT_NANOS - 1),
                Just(SIGNING_TIMEOUT_NANOS),
                Just(SIGNING_TIMEOUT_NANOS + 100),
            ],
            caller_is_owner in any::<bool>(),
            repeat_callbacks in 1u8..=3,
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            // Reserve fee-inclusive headroom so generated `amount = ONE_ETH` is valid for policy.
            let max_cost = ONE_ETH + DEFAULT_FEE_WEI;
            let agent = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            let cost = amount + DEFAULT_FEE_WEI;

            accept_and_drop_promise(prop_spend_with_nonce(
                &mut c, &agent, EVM_DEST, amount, 0, "p09-req-0",
            ));
            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(cost));
            prop_assert_eq!(c.get_next_nonce(agent.clone()), 1);
            prop_assert_eq!(c.get_pending_sign_count(), 1);
            prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
            prop_assert!(c.get_request(0).unwrap().mpc_deposit_encumbered);

            match mode {
                0..=2 => {
                    for _ in 0..repeat_callbacks {
                        let bad_result = match mode {
                            0 => PromiseResult::Failed,
                            1 => PromiseResult::Successful(b"not-valid-json".to_vec()),
                            _ => {
                                let mut s = valid_sig();
                                s.recovery_id = 2; // invalid recovery_id
                                PromiseResult::Successful(near_sdk::serde_json::to_vec(&s).unwrap())
                            }
                        };
                        let out = deliver_callback(&mut c, 0, T + dt_offset, bad_result);
                        prop_assert_eq!(out.decision, Decision::Blocked);
                        prop_assert!(out.signature.is_none());
                    }
                    let rec = c.get_request(0).unwrap();
                    prop_assert_eq!(rec.status, RequestStatus::SigningAmbiguous);
                    prop_assert!(!rec.mpc_deposit_encumbered);
                    prop_assert_eq!(c.get_pending_sign_count(), 0);
                    prop_assert_eq!(c.get_spent_today(agent.clone()), U128(cost));
                    prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
                }
                3 => {
                    let caller = if caller_is_owner { "owner.near" } else { "attacker.near" };
                    ctx_at(caller, T + dt_offset);
                    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        c.mark_signing_ambiguous(0)
                    }));
                    if !caller_is_owner || dt_offset < SIGNING_TIMEOUT_NANOS {
                        prop_assert!(res.is_err());
                        let rec = c.get_request(0).unwrap();
                        prop_assert_eq!(rec.status, RequestStatus::Signing);
                        prop_assert!(rec.mpc_deposit_encumbered);
                        prop_assert_eq!(c.get_pending_sign_count(), 1);
                    } else {
                        prop_assert_eq!(res.unwrap(), RequestStatus::SigningAmbiguous);
                        let rec = c.get_request(0).unwrap();
                        prop_assert_eq!(rec.status, RequestStatus::SigningAmbiguous);
                        // Owner ambiguity marking MUST retain deposit encumbrance & pending count.
                        prop_assert!(rec.mpc_deposit_encumbered);
                        prop_assert_eq!(c.get_pending_sign_count(), 1);
                        // Repeated mark_signing_ambiguous must fail closed.
                        let second = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            c.mark_signing_ambiguous(0)
                        }));
                        prop_assert!(second.is_err());
                        prop_assert_eq!(c.get_pending_sign_count(), 1);
                    }
                    prop_assert_eq!(c.get_spent_today(agent.clone()), U128(cost));
                    prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
                }
                _ => {
                    // Owner marks ambiguous after timeout, then late valid callback settles once.
                    ctx_at("owner.near", T + SIGNING_TIMEOUT_NANOS);
                    prop_assert_eq!(c.mark_signing_ambiguous(0), RequestStatus::SigningAmbiguous);
                    prop_assert_eq!(c.get_pending_sign_count(), 1);
                    prop_assert!(c.get_request(0).unwrap().mpc_deposit_encumbered);

                    let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
                    for _ in 0..repeat_callbacks {
                        let out = deliver_callback(
                            &mut c, 0, T + SIGNING_TIMEOUT_NANOS + 1, PromiseResult::Successful(sig_bytes.clone()),
                        );
                        prop_assert_eq!(out.decision, Decision::Allowed);
                        prop_assert!(out.signature.is_some());
                    }
                    let rec = c.get_request(0).unwrap();
                    prop_assert_eq!(rec.status, RequestStatus::Signed);
                    prop_assert!(!rec.mpc_deposit_encumbered);
                    prop_assert_eq!(c.get_pending_sign_count(), 0);
                    prop_assert_eq!(c.get_spent_today(agent.clone()), U128(cost));
                    prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
                }
            }

            // Reusing claimed nonce 0 must remain blocked regardless of outcome.
            ctx_at(agent.as_str(), T + dt_offset);
            let retry = unwrap_value(prop_spend_with_nonce(
                &mut c, &agent, EVM_DEST, 1u128, 0, "p09-reuse-0",
            ));
            prop_assert_eq!(retry.decision, Decision::Blocked);
            prop_assert_eq!(retry.reason.as_deref(), Some("nonce already used or below floor"));
        }
    }

    #[test]
    fn fee_inclusive_per_tx_limit_boundary_regression() {
        // amount == per_tx_limit - fee: total cost equals the limit, accepted.
        let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
        let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);
        let boundary = ONE_ETH - DEFAULT_FEE_WEI;
        accept_and_drop_promise(prop_spend_with_nonce(
            &mut c,
            &agent,
            EVM_DEST,
            boundary,
            0,
            "fee-boundary-ok",
        ));
        assert_eq!(c.get_spent_today(agent.clone()), U128(ONE_ETH));

        // amount == boundary + 1 wei: total cost is limit + 1, blocked.
        let out = unwrap_value(prop_spend_with_nonce(
            &mut c,
            &agent,
            EVM_DEST,
            boundary + 1,
            1,
            "fee-boundary-over",
        ));
        assert_eq!(out.decision, Decision::Blocked);
        assert_eq!(out.reason.as_deref(), Some("exceeds per_tx_limit"));
        assert_eq!(c.get_spent_today(agent.clone()), U128(ONE_ETH));
    }

    // --- P10: Callback binding and idempotency (INV-07) ---
    // Note: Contract validates `SignResult` structure (`recovery_id in {0, 1}`,
    // non-empty ASCII hex `big_r` & `s`), NOT full ECDSA cryptographic recovery.
    proptest! {
        #[test]
        fn prop_callback_binding_and_idempotency(
            // Fee-inclusive admission: cost = amount + DEFAULT_FEE_WEI must
            // fit the ONE_ETH per-tx limit, so amount domain excludes the fee.
            amount1 in 1u128..=(ONE_ETH - DEFAULT_FEE_WEI),
            amount2 in 1u128..=(ONE_ETH - DEFAULT_FEE_WEI),
            tamper_kind in 0u8..=8,
            outcome_kind in 0u8..=3,
            dup_count in 1u8..=3,
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            let agent = prop_register_agent(&mut c, ONE_ETH, 5 * ONE_ETH);
            let total_reserved = amount1 + DEFAULT_FEE_WEI + amount2 + DEFAULT_FEE_WEI;

            accept_and_drop_promise(prop_spend_with_nonce(&mut c, &agent, EVM_DEST, amount1, 0, "p10-r0"));
            accept_and_drop_promise(prop_spend_with_nonce(&mut c, &agent, EVM_DEST, amount2, 1, "p10-r1"));
            let r0 = c.get_request(0).unwrap();
            let r1_before = c.get_request(1).unwrap();
            prop_assert_eq!(c.get_pending_sign_count(), 2);

            // 1. Authorization / unknown request / binding mismatch must fail closed.
            let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
            match tamper_kind {
                0 => {
                    ctx_with_promise_result("attacker.near", T, PromiseResult::Successful(sig_bytes.clone()));
                    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        c.on_sign(
                            r0.agent_id.clone(), r0.amount, r0.reserved, r0.day_index, r0.audit_id,
                            r0.id, r0.destination.clone(), r0.payload_hash.clone().unwrap(), r0.unsigned_tx.clone().unwrap(),
                        )
                    }));
                    prop_assert!(res.is_err());
                }
                1 => {
                    ctx_with_promise_result("fence.near", T, PromiseResult::Successful(sig_bytes.clone()));
                    let out = c.on_sign(
                        r0.agent_id.clone(), r0.amount, r0.reserved, r0.day_index, r0.audit_id,
                        999, r0.destination.clone(), r0.payload_hash.clone().unwrap(), r0.unsigned_tx.clone().unwrap(),
                    );
                    prop_assert_eq!(out.decision, Decision::Blocked);
                    prop_assert_eq!(out.reason.as_deref(), Some("unknown request id"));
                }
                k => {
                    ctx_with_promise_result("fence.near", T, PromiseResult::Successful(sig_bytes.clone()));
                    let mut ag = r0.agent_id.clone();
                    let mut am = r0.amount;
                    let mut rv = r0.reserved;
                    let mut dy = r0.day_index;
                    let mut au = r0.audit_id;
                    let mut ph = r0.payload_hash.clone().unwrap();
                    let mut ut = r0.unsigned_tx.clone().unwrap();
                    match k {
                        2 => ag = account("other-agent.near"),
                        3 => am = U128(am.0.saturating_add(1)),
                        4 => rv = U128(rv.0.saturating_add(1)),
                        5 => dy = dy.saturating_add(1),
                        6 => au = au.saturating_add(1),
                        7 => ph = "00".repeat(32),
                        _ => ut = "deadbeef".to_string(),
                    }
                    let out = c.on_sign(ag, am, rv, dy, au, r0.id, r0.destination.clone(), ph, ut);
                    prop_assert_eq!(out.decision, Decision::Blocked);
                    prop_assert_eq!(out.reason.as_deref(), Some("callback binding mismatch"));
                }
            }
            // Nothing mutated after rejected callback.
            prop_assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signing);
            prop_assert_eq!(c.get_pending_sign_count(), 2);
            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(total_reserved));
            prop_assert_eq!(c.get_request(1).unwrap().status, r1_before.status);

            // 2. Deliver actual callback outcome on request 0 and verify idempotency.
            let pr = match outcome_kind {
                0 => PromiseResult::Successful(sig_bytes),
                1 => PromiseResult::Failed,
                2 => PromiseResult::Successful(b"{bad-json".to_vec()),
                _ => {
                    let mut s = valid_sig();
                    s.s.scalar = "".to_string(); // structurally invalid empty scalar
                    PromiseResult::Successful(near_sdk::serde_json::to_vec(&s).unwrap())
                }
            };
            let first = deliver_callback(&mut c, 0, T + 5, pr);
            if outcome_kind == 0 {
                prop_assert_eq!(first.decision, Decision::Allowed);
                prop_assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);
                // Duplicate callbacks (even with Failed) return cached Allowed & signature.
                for _ in 0..dup_count {
                    let dup = deliver_callback(&mut c, 0, T + 10, PromiseResult::Failed);
                    prop_assert_eq!(dup.decision, Decision::Allowed);
                    prop_assert_eq!(dup.signature.as_ref().map(|x| x.recovery_id), Some(1));
                }
            } else {
                prop_assert_eq!(first.decision, Decision::Blocked);
                prop_assert_eq!(c.get_request(0).unwrap().status, RequestStatus::SigningAmbiguous);
                for _ in 0..dup_count {
                    let dup = deliver_callback(&mut c, 0, T + 10, PromiseResult::Failed);
                    prop_assert_eq!(dup.decision, Decision::Blocked);
                    prop_assert!(dup.signature.is_none());
                }
            }

            // Unrelated request 1 and global financial state are strictly preserved.
            let r1_after = c.get_request(1).unwrap();
            prop_assert_eq!(r1_after.status, RequestStatus::Signing);
            prop_assert!(r1_after.mpc_deposit_encumbered);
            prop_assert_eq!(r1_after.amount, r1_before.amount);
            prop_assert_eq!(c.get_pending_sign_count(), 1);
            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(total_reserved));
            prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
            prop_assert!(c.is_nonce_claimed(agent.clone(), 1));
        }
    }

    // --- P11: Rate-limit enforcement (INV-16) ---
    proptest! {
        #[test]
        fn prop_rate_limit_enforcement(
            minute_attempts in 19u32..=23,
            blocked_in_window in 0u32..=7,
            roll_minute in any::<bool>(),
            roll_day in any::<bool>(),
            check_daily_cap in any::<bool>(),
        ) {
            let mut c = fresh_fence_with("owner.near", T, 10_000, Vec::new());
            let agent_a = prop_register_agent(&mut c, ONE_ETH, 1_000 * ONE_ETH);
            let agent_b = prop_register_agent(&mut c, ONE_ETH, 1_000 * ONE_ETH);
            // Persist initial agent registration writes before starting per-tx calls.
            flush_storage(&mut c);
            let cost = 10u128 + DEFAULT_FEE_WEI;

            // 1. Exercise per-minute accepted request boundary (MAX_REQUESTS_PER_WINDOW = 20).
            let mut accepted = 0u32;
            let mut rate_limited = 0u32;
            let mut expected_spent = 0u128;
            let mut expected_audits = 0u64;

            for i in 0..minute_attempts {
                ctx_at(agent_a.as_str(), T);
                let n = c.get_next_nonce(agent_a.clone());
                let res = c.request_spend(
                    EVM_DEST.to_string(),
                    U128(10),
                    n,
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    U128(0),
                    ETH_TRANSFER_GAS_LIMIT,
                    format!("p11-a-{i}"),
                );
                if i < MAX_REQUESTS_PER_WINDOW {
                    accept_and_drop_promise(res);
                    flush_storage(&mut c);
                    accepted += 1;
                    expected_spent += cost;
                    expected_audits += 1;
                } else {
                    let b = unwrap_value(res);
                    flush_storage(&mut c);
                    prop_assert_eq!(b.decision, Decision::Blocked);
                    prop_assert_eq!(b.reason.as_deref(), Some("rate limit exceeded"));
                    rate_limited += 1;
                    // Rate-limited calls must NOT append persistent audit entries or touch spent/nonce.
                    prop_assert_eq!(c.get_audit_log_len(), expected_audits);
                    prop_assert_eq!(c.get_spent_today(agent_a.clone()), U128(expected_spent));
                    prop_assert_eq!(c.get_next_nonce(agent_a.clone()), accepted as u64);
                }
            }
            prop_assert_eq!(accepted, minute_attempts.min(MAX_REQUESTS_PER_WINDOW));
            prop_assert_eq!(rate_limited, minute_attempts.saturating_sub(MAX_REQUESTS_PER_WINDOW));

            // 2. Agent B is completely independent of Agent A's rate window.
            ctx_at(agent_b.as_str(), T);
            accept_and_drop_promise(prop_spend_with_nonce(&mut c, &agent_b, EVM_DEST, 10, 0, "p11-b-0"));
            flush_storage(&mut c);
            expected_audits += 1;
            prop_assert_eq!(c.get_spent_today(agent_b.clone()), U128(cost));

            // 3. Blocked-request audit cap per minute window (MAX_BLOCKED_AUDITS_PER_WINDOW = 5).
            let mut b_audits_added = 0u64;
            for j in 0..blocked_in_window {
                ctx_at(agent_b.as_str(), T);
                let out = unwrap_value(c.request_spend(
                    EVM_DEST.to_string(),
                    U128(10),
                    1,
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    U128(0),
                    ETH_TRANSFER_GAS_LIMIT,
                    "".to_string(), // invalid client_request_id
                ));
                flush_storage(&mut c);
                prop_assert_eq!(out.decision, Decision::Blocked);
                if j < MAX_BLOCKED_AUDITS_PER_WINDOW {
                    b_audits_added += 1;
                }
                prop_assert_eq!(c.get_audit_log_len(), expected_audits + b_audits_added);
                prop_assert_eq!(c.get_spent_today(agent_b.clone()), U128(cost));
            }
            expected_audits += b_audits_added;

            // 4. Window rollover (minute vs UTC day).
            if roll_minute {
                let t_next = T + RATE_WINDOW_NANOS;
                ctx_at(agent_a.as_str(), t_next);
                let n = c.get_next_nonce(agent_a.clone());
                accept_and_drop_promise(c.request_spend(
                    EVM_DEST.to_string(),
                    U128(10),
                    n,
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    ETH_TRANSFER_GAS_LIMIT,
                    "p11-roll-min".to_string(),
                ));
                flush_storage(&mut c);
                expected_spent += cost;
                expected_audits += 1;
                prop_assert_eq!(c.get_spent_today(agent_a.clone()), U128(expected_spent));
                prop_assert_eq!(c.get_audit_log_len(), expected_audits);
            }

            // 5. Daily request cap exhaustion (100/day) and UTC day rollover.
            if check_daily_cap {
                let mut cur_t = if roll_minute { T + RATE_WINDOW_NANOS * 2 } else { T + RATE_WINDOW_NANOS };
                let mut daily_used = c.get_rate_window(agent_a.clone()).unwrap().daily_request_count;
                let mut min_used = 0u32;
                let mut req_idx = 0u32;
                while daily_used < MAX_REQUESTS_PER_DAY {
                    if min_used >= MAX_REQUESTS_PER_WINDOW {
                        cur_t += RATE_WINDOW_NANOS;
                        min_used = 0;
                    }
                    ctx_at(agent_a.as_str(), cur_t);
                    let n = c.get_next_nonce(agent_a.clone());
                    accept_and_drop_promise(c.request_spend(
                        EVM_DEST.to_string(),
                        U128(10),
                        n,
                        U128(DEFAULT_MAX_FEE_PER_GAS),
                        U128(DEFAULT_MAX_FEE_PER_GAS),
                        ETH_TRANSFER_GAS_LIMIT,
                        format!("p11-day-{req_idx}"),
                    ));
                    flush_storage(&mut c);
                    daily_used += 1;
                    min_used += 1;
                    req_idx += 1;
                    expected_spent += cost;
                    expected_audits += 1;
                }
                prop_assert_eq!(c.get_spent_today(agent_a.clone()), U128(expected_spent));
                let spent_at_cap = c.get_spent_today(agent_a.clone());
                let nonce_at_cap = c.get_next_nonce(agent_a.clone());
                ctx_at(agent_a.as_str(), cur_t);
                let blocked_day = unwrap_value(c.request_spend(
                    EVM_DEST.to_string(),
                    U128(10),
                    nonce_at_cap,
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    ETH_TRANSFER_GAS_LIMIT,
                    "p11-day-over".to_string(),
                ));
                flush_storage(&mut c);
                prop_assert_eq!(blocked_day.decision, Decision::Blocked);
                prop_assert_eq!(blocked_day.reason.as_deref(), Some("daily request limit exceeded"));
                prop_assert_eq!(c.get_spent_today(agent_a.clone()), spent_at_cap);
                prop_assert_eq!(c.get_next_nonce(agent_a.clone()), nonce_at_cap);
                prop_assert_eq!(c.get_audit_log_len(), expected_audits);

                if roll_day {
                    let next_day_t = (T / NANOS_PER_DAY + 1) * NANOS_PER_DAY;
                    ctx_at(agent_a.as_str(), next_day_t);
                    accept_and_drop_promise(c.request_spend(
                        EVM_DEST.to_string(),
                        U128(10),
                        nonce_at_cap,
                        U128(DEFAULT_MAX_FEE_PER_GAS),
                        U128(DEFAULT_MAX_FEE_PER_GAS),
                        ETH_TRANSFER_GAS_LIMIT,
                        "p11-next-day".to_string(),
                    ));
                    flush_storage(&mut c);
                    prop_assert_eq!(c.get_spent_today(agent_a.clone()), U128(cost));
                }
            }
        }
    }

    // --- P12: Pending deposit encumbrance accounting (INV-18) ---
    // Tracks three distinct concepts separately:
    //   1. Spending reservation (`spent_today`)
    //   2. Pending request count (`pending_sign_count`)
    //   3. MPC deposit encumbrance (`pending_sign_count * SIGN_DEPOSIT_YOCTO`)
    proptest! {
        #[test]
        fn prop_pending_deposit_encumbrance(
            actions in prop::collection::vec(0u8..=4, 1..=6),
            duplicate_callbacks in 0u8..=2,
        ) {
            let mut c = fresh_fence_with("owner.near", T, 100, Vec::new());
            let agent = prop_register_agent(&mut c, ONE_ETH, 10 * ONE_ETH);
            let cost = 100u128 + DEFAULT_FEE_WEI;

            let mut expected_reserved = 0u128;
            let mut expected_pending = 0u64;
            let mut expected_encumbered: Vec<bool> = Vec::new();
            let mut expected_status: Vec<RequestStatus> = Vec::new();

            // Accept sequential requests first so independent isolation is tested.
            for (i, _) in actions.iter().enumerate() {
                accept_and_drop_promise(prop_spend_with_nonce(
                    &mut c, &agent, EVM_DEST, 100, i as u64, &format!("p12-req-{i}"),
                ));
                expected_reserved = expected_reserved.checked_add(cost).unwrap();
                expected_pending = expected_pending.checked_add(1).unwrap();
                expected_encumbered.push(true);
                expected_status.push(RequestStatus::Signing);
            }

            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(expected_reserved));
            prop_assert_eq!(c.get_pending_sign_count(), expected_pending);

            // Verify available_near_for_new_sign subtracts exact pending deposit encumbrance.
            let check_available = |contract: &Contract, pending: u64| {
                let total = env::account_balance().as_yoctonear();
                let locked = env::account_locked_balance().as_yoctonear();
                let storage = u128::from(env::storage_usage())
                    .saturating_mul(env::storage_byte_cost().as_yoctonear());
                let dep = u128::from(pending).checked_mul(SIGN_DEPOSIT_YOCTO).unwrap();
                let expected = total.saturating_sub(locked.saturating_add(storage).saturating_add(dep));
                contract.available_near_for_new_sign() == expected
            };
            prop_assert!(check_available(&c, expected_pending));

            let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
            for (i, &act) in actions.iter().enumerate() {
                let req_id = i as u64;
                match act {
                    0 => {
                        // Stay Signing: deposit remains encumbered.
                    }
                    1 => {
                        let out = deliver_callback(&mut c, req_id, T + 5, PromiseResult::Successful(sig_bytes.clone()));
                        prop_assert_eq!(out.decision, Decision::Allowed);
                        if expected_encumbered[i] {
                            expected_encumbered[i] = false;
                            expected_pending = expected_pending.checked_sub(1).unwrap();
                        }
                        expected_status[i] = RequestStatus::Signed;
                        for _ in 0..duplicate_callbacks {
                            let dup = deliver_callback(&mut c, req_id, T + 10, PromiseResult::Failed);
                            prop_assert_eq!(dup.decision, Decision::Allowed);
                        }
                    }
                    2 => {
                        let out = deliver_callback(&mut c, req_id, T + 5, PromiseResult::Failed);
                        prop_assert_eq!(out.decision, Decision::Blocked);
                        if expected_encumbered[i] {
                            expected_encumbered[i] = false;
                            expected_pending = expected_pending.checked_sub(1).unwrap();
                        }
                        expected_status[i] = RequestStatus::SigningAmbiguous;
                        for _ in 0..duplicate_callbacks {
                            let dup = deliver_callback(&mut c, req_id, T + 10, PromiseResult::Failed);
                            prop_assert_eq!(dup.decision, Decision::Blocked);
                        }
                    }
                    3 => {
                        // Owner mark_signing_ambiguous MUST NOT clear encumbrance or pending count.
                        ctx_at("owner.near", T + SIGNING_TIMEOUT_NANOS);
                        prop_assert_eq!(c.mark_signing_ambiguous(req_id), RequestStatus::SigningAmbiguous);
                        expected_status[i] = RequestStatus::SigningAmbiguous;
                    }
                    _ => {
                        // Owner mark_signing_ambiguous, then late valid callback settles deposit strictly once.
                        ctx_at("owner.near", T + SIGNING_TIMEOUT_NANOS);
                        prop_assert_eq!(c.mark_signing_ambiguous(req_id), RequestStatus::SigningAmbiguous);
                        prop_assert!(c.get_request(req_id).unwrap().mpc_deposit_encumbered);
                        let out = deliver_callback(
                            &mut c, req_id, T + SIGNING_TIMEOUT_NANOS + 1, PromiseResult::Successful(sig_bytes.clone()),
                        );
                        prop_assert_eq!(out.decision, Decision::Allowed);
                        if expected_encumbered[i] {
                            expected_encumbered[i] = false;
                            expected_pending = expected_pending.checked_sub(1).unwrap();
                        }
                        expected_status[i] = RequestStatus::Signed;
                        for _ in 0..duplicate_callbacks {
                            let dup = deliver_callback(
                                &mut c, req_id, T + SIGNING_TIMEOUT_NANOS + 5, PromiseResult::Failed,
                            );
                            prop_assert_eq!(dup.decision, Decision::Allowed);
                        }
                    }
                }

                // After every step, verify all three accounting concepts independently.
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(expected_reserved));
                prop_assert_eq!(c.get_pending_sign_count(), expected_pending);
                prop_assert!(check_available(&c, expected_pending));
                for j in 0..actions.len() {
                    let rec = c.get_request(j as u64).unwrap();
                    prop_assert_eq!(rec.status, expected_status[j]);
                    prop_assert_eq!(rec.mpc_deposit_encumbered, expected_encumbered[j]);
                }
            }
        }
    }

    // ============================================================================
    // Phase 3C Gate C2.2: Governance property-based tests P13-P18 (test-only)
    // ============================================================================

    // --- P13: Pause and guardian authorization (INV-09) ---
    proptest! {
        #[test]
        fn prop_pause_and_guardian_authorization(
            caller_kind in 0u8..=2,
            global_pause_ops in prop::collection::vec(0u8..=2, 1..=5),
            agent_pause_ops in prop::collection::vec(any::<bool>(), 1..=5),
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            let guardian = account("guardian.near");
            ctx_at("owner.near", T);
            c.set_guardian(Some(guardian));
            let max_cost = ONE_ETH + DEFAULT_FEE_WEI;
            let agent = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            flush_storage(&mut c);

            let spend_cost = 100u128 + DEFAULT_FEE_WEI;
            accept_and_drop_promise(prop_spend_with_nonce(
                &mut c, &agent, EVM_DEST, 100, 0, "p13-pending-0",
            ));
            flush_storage(&mut c);

            let mut model_global_paused = false;
            let mut model_gcv = 0u64;
            let mut model_agent_paused = false;
            let mut model_apv = c.get_agent_policy_version(agent.clone());
            let caller = match caller_kind {
                0 => "owner.near",
                1 => "guardian.near",
                _ => "attacker.near",
            };

            for op in global_pause_ops {
                ctx_at(caller, T);
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match op {
                    0 => c.emergency_pause_global(),
                    1 => c.set_global_paused(true),
                    _ => c.set_global_paused(false),
                }));
                flush_storage(&mut c);

                let allowed = match op {
                    0 => caller_kind == 0 || caller_kind == 1,
                    _ => caller_kind == 0,
                };
                if allowed {
                    prop_assert!(res.is_ok());
                    let target = op != 2;
                    if target != model_global_paused {
                        model_global_paused = target;
                        model_gcv = model_gcv.checked_add(1).unwrap();
                    }
                } else {
                    prop_assert!(res.is_err());
                }
                let st = c.get_governance_status();
                prop_assert_eq!(st.global_paused, model_global_paused);
                prop_assert_eq!(st.global_config_version, model_gcv);
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                prop_assert_eq!(c.get_pending_sign_count(), 1);
            }

            for paused in agent_pause_ops {
                ctx_at(caller, T);
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.set_paused(agent.clone(), paused)
                }));
                flush_storage(&mut c);

                let allowed = if paused {
                    caller_kind == 0 || caller_kind == 1
                } else {
                    caller_kind == 0
                };
                if allowed {
                    prop_assert!(res.is_ok());
                    if paused != model_agent_paused {
                        model_agent_paused = paused;
                        model_apv = model_apv.checked_add(1).unwrap();
                    }
                } else {
                    prop_assert!(res.is_err());
                }
                prop_assert_eq!(c.get_policy(agent.clone()).unwrap().paused, model_agent_paused);
                prop_assert_eq!(c.get_agent_policy_version(agent.clone()), model_apv);
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                prop_assert_eq!(c.get_pending_sign_count(), 1);
            }

            // Paused global or agent state must block new spending without altering pending/financial state.
            if model_global_paused || model_agent_paused {
                ctx_at(agent.as_str(), T);
                let blocked = unwrap_value(c.request_spend(
                    EVM_DEST.to_string(),
                    U128(10),
                    1,
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    U128(0),
                    ETH_TRANSFER_GAS_LIMIT,
                    "p13-blocked-1".to_string(),
                ));
                flush_storage(&mut c);
                prop_assert_eq!(blocked.decision, Decision::Blocked);
                let expected_reason = if model_global_paused {
                    "contract is globally paused"
                } else {
                    "agent is paused"
                };
                prop_assert_eq!(blocked.reason.as_deref(), Some(expected_reason));
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                prop_assert_eq!(c.get_pending_sign_count(), 1);
                prop_assert!(!c.is_nonce_claimed(agent.clone(), 1));
            }
            prop_assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signing);
            prop_assert!(c.get_request(0).unwrap().mpc_deposit_encumbered);
        }
    }

    // --- P14: Revocation and reactivation (INV-10) ---
    proptest! {
        #[test]
        fn prop_revocation_and_reactivation(
            caller_kind in 0u8..=2,
            repeat_revoke in 1u8..=3,
            deliver_late_cb in any::<bool>(),
            dt_before_exec in prop_oneof![
                Just(0u64),
                Just(DEFAULT_TIMELOCK_DELAY_NANOS - 1),
                Just(DEFAULT_TIMELOCK_DELAY_NANOS),
                Just(DEFAULT_TIMELOCK_DELAY_NANOS + 10),
            ],
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            ctx_at("owner.near", T);
            c.set_guardian(Some(account("guardian.near")));
            let max_cost = ONE_ETH + DEFAULT_FEE_WEI;
            let agent = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            flush_storage(&mut c);

            let spend_cost = 100u128 + DEFAULT_FEE_WEI;
            accept_and_drop_promise(prop_spend_with_nonce(
                &mut c, &agent, EVM_DEST, 100, 0, "p14-req-0",
            ));
            flush_storage(&mut c);
            let apv_before = c.get_agent_policy_version(agent.clone());

            let caller = match caller_kind {
                0 => "owner.near",
                1 => "guardian.near",
                _ => "attacker.near",
            };
            let mut expected_revoked = false;
            let mut expected_apv = apv_before;
            for _ in 0..repeat_revoke {
                ctx_at(caller, T);
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.revoke_agent(agent.clone())
                }));
                flush_storage(&mut c);
                if caller_kind == 2 {
                    prop_assert!(res.is_err());
                } else {
                    prop_assert!(res.is_ok());
                    if !expected_revoked {
                        expected_revoked = true;
                        expected_apv = expected_apv.checked_add(1).unwrap();
                    }
                }
            }
            prop_assert_eq!(c.is_agent_revoked(agent.clone()), expected_revoked);
            prop_assert_eq!(c.get_agent_policy_version(agent.clone()), expected_apv);
            prop_assert_eq!(
                c.get_governance_status().revoked_agents_count,
                u64::from(expected_revoked)
            );
            // Historical request, nonce claim, and reservation are strictly preserved.
            prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
            prop_assert_eq!(c.get_next_nonce(agent.clone()), 1);
            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
            prop_assert_eq!(c.get_pending_sign_count(), 1);

            if expected_revoked {
                // Revoked agent cannot initiate new spending.
                ctx_at(agent.as_str(), T);
                let blocked = unwrap_value(c.request_spend(
                    EVM_DEST.to_string(),
                    U128(10),
                    1,
                    U128(DEFAULT_MAX_FEE_PER_GAS),
                    U128(0),
                    ETH_TRANSFER_GAS_LIMIT,
                    "p14-blocked-1".to_string(),
                ));
                flush_storage(&mut c);
                prop_assert_eq!(blocked.decision, Decision::Blocked);
                prop_assert_eq!(blocked.reason.as_deref(), Some("agent is revoked"));
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));

                // Pending callback continues to settle safely even while revoked.
                if deliver_late_cb {
                    let sig_bytes = near_sdk::serde_json::to_vec(&valid_sig()).unwrap();
                    let out = deliver_callback(
                        &mut c, 0, T + 5, PromiseResult::Successful(sig_bytes),
                    );
                    flush_storage(&mut c);
                    prop_assert_eq!(out.decision, Decision::Allowed);
                    prop_assert_eq!(c.get_request(0).unwrap().status, RequestStatus::Signed);
                    prop_assert_eq!(c.get_pending_sign_count(), 0);
                    prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                    prop_assert!(c.is_agent_revoked(agent.clone()));
                }

                // Reactivation requires timelocked governance proposal (owner-only).
                ctx_at("owner.near", T);
                let prop = c.propose_reactivate_agent(agent.clone());
                flush_storage(&mut c);

                // Guardian cannot execute reactivation.
                ctx_at("guardian.near", prop.execute_after);
                let g_exec = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.execute_proposal(prop.id)
                }));
                flush_storage(&mut c);
                prop_assert!(g_exec.is_err());
                prop_assert!(c.is_agent_revoked(agent.clone()));

                // Owner execution obeys exact timelock boundary.
                ctx_at("owner.near", T + dt_before_exec);
                let o_exec = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.execute_proposal(prop.id)
                }));
                flush_storage(&mut c);
                if dt_before_exec < DEFAULT_TIMELOCK_DELAY_NANOS {
                    prop_assert!(o_exec.is_err());
                    prop_assert!(c.is_agent_revoked(agent.clone()));
                } else {
                    prop_assert!(o_exec.is_ok());
                    prop_assert!(!c.is_agent_revoked(agent.clone()));
                    prop_assert_eq!(c.get_governance_status().revoked_agents_count, 0);
                    prop_assert_eq!(c.get_agent_policy_version(agent.clone()), expected_apv + 1);
                    // Replay protection preserved across reactivation.
                    prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
                    prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                }
            }
        }
    }

    // --- P15: Policy version and proposal invalidation (INV-11) ---
    proptest! {
        #[test]
        fn prop_policy_version_and_proposal_invalidation(
            mutation_kind in 0u8..=4,
            new_per_tx in 1u128..=ONE_ETH,
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            let max_cost = ONE_ETH + DEFAULT_FEE_WEI;
            let agent_a = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            let agent_b = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            flush_storage(&mut c);

            let v_a0 = c.get_agent_policy_version(agent_a.clone());
            let v_b0 = c.get_agent_policy_version(agent_b.clone());

            ctx_at("owner.near", T);
            let p_a = c.propose_limit_increase(
                agent_a.clone(), U128(2 * max_cost), U128(10 * max_cost),
            );
            let p_b = c.propose_limit_increase(
                agent_b.clone(), U128(2 * max_cost), U128(10 * max_cost),
            );
            let p_compete = if mutation_kind == 4 {
                Some(c.propose_limit_increase(
                    agent_a.clone(), U128(3 * max_cost), U128(15 * max_cost),
                ))
            } else {
                None
            };
            flush_storage(&mut c);

            prop_assert_eq!(p_a.agent_policy_version, Some(v_a0));
            prop_assert_eq!(p_b.agent_policy_version, Some(v_b0));

            // Apply restrictive mutation or competing proposal execution on agent_a only.
            match mutation_kind {
                0 => {
                    ctx_at("owner.near", T + 1);
                    c.set_policy(agent_a.clone(), U128(new_per_tx), U128(5 * max_cost));
                }
                1 => {
                    ctx_at("owner.near", T + 1);
                    c.set_paused(agent_a.clone(), true);
                }
                2 => {
                    ctx_at("owner.near", T + 1);
                    c.remove_destination(agent_a.clone(), EVM_DEST.to_string());
                }
                3 => {
                    ctx_at("owner.near", T + 1);
                    c.revoke_agent(agent_a.clone());
                }
                _ => {
                    let comp = p_compete.unwrap();
                    ctx_at("owner.near", comp.execute_after);
                    c.execute_proposal(comp.id);
                }
            }
            flush_storage(&mut c);

            let policy_a_after_mut = c.get_policy(agent_a.clone()).unwrap();
            let v_a1 = c.get_agent_policy_version(agent_a.clone());
            prop_assert_eq!(v_a1, v_a0 + 1);
            // Unrelated agent_b version & policy untouched.
            prop_assert_eq!(c.get_agent_policy_version(agent_b.clone()), v_b0);
            prop_assert_eq!(c.get_policy(agent_b.clone()).unwrap().per_tx_limit, U128(max_cost));

            // Stale proposal p_a MUST fail closed and preserve newer policy.
            ctx_at("owner.near", p_a.execute_after);
            let stale_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                c.execute_proposal(p_a.id)
            }));
            flush_storage(&mut c);
            prop_assert!(stale_res.is_err());
            prop_assert_eq!(c.get_policy(agent_a.clone()).unwrap(), policy_a_after_mut);
            prop_assert_eq!(c.get_agent_policy_version(agent_a.clone()), v_a1);

            // Unrelated proposal p_b remains valid and executes cleanly.
            ctx_at("owner.near", p_b.execute_after);
            c.execute_proposal(p_b.id);
            flush_storage(&mut c);
            prop_assert_eq!(c.get_policy(agent_b.clone()).unwrap().per_tx_limit, U128(2 * max_cost));
            prop_assert_eq!(c.get_agent_policy_version(agent_b.clone()), v_b0 + 1);
        }
    }

    // --- P16: Two-step ownership transfer (INV-12) ---
    proptest! {
        #[test]
        fn prop_two_step_ownership_transfer(
            proposer_is_owner in any::<bool>(),
            acceptor_kind in 0u8..=2,
            has_proposal in any::<bool>(),
            same_owner in any::<bool>(),
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            let max_cost = ONE_ETH + DEFAULT_FEE_WEI;
            let agent = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            flush_storage(&mut c);

            let spend_cost = 100u128 + DEFAULT_FEE_WEI;
            accept_and_drop_promise(prop_spend_with_nonce(
                &mut c, &agent, EVM_DEST, 100, 0, "p16-req-0",
            ));
            flush_storage(&mut c);

            let queued_prop = if has_proposal {
                ctx_at("owner.near", T);
                let p = c.propose_limit_increase(
                    agent.clone(), U128(2 * max_cost), U128(10 * max_cost),
                );
                flush_storage(&mut c);
                Some(p)
            } else {
                None
            };

            let proposer = if proposer_is_owner { "owner.near" } else { "attacker.near" };
            let target = if same_owner { "owner.near" } else { "new-owner.near" };
            ctx_at(proposer, T);
            let prop_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                c.propose_owner(account(target))
            }));
            flush_storage(&mut c);

            if !proposer_is_owner || same_owner {
                prop_assert!(prop_res.is_err());
                prop_assert_eq!(c.get_owner(), account("owner.near"));
                prop_assert!(c.get_governance_status().pending_owner.is_none());
                prop_assert_eq!(c.get_governance_status().ownership_epoch, 0);
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                prop_assert_eq!(c.get_pending_sign_count(), 1);
                return Ok(());
            }

            prop_assert!(prop_res.is_ok());
            prop_assert_eq!(c.get_owner(), account("owner.near"));
            prop_assert_eq!(c.get_governance_status().pending_owner, Some(account("new-owner.near")));
            prop_assert_eq!(c.get_governance_status().ownership_epoch, 0);

            let acceptor = match acceptor_kind {
                0 => "new-owner.near",
                1 => "owner.near",
                _ => "attacker.near",
            };
            ctx_at(acceptor, T + 1);
            let acc_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                c.accept_ownership()
            }));
            flush_storage(&mut c);

            if acceptor_kind != 0 {
                prop_assert!(acc_res.is_err());
                prop_assert_eq!(c.get_owner(), account("owner.near"));
                prop_assert_eq!(c.get_governance_status().pending_owner, Some(account("new-owner.near")));
                prop_assert_eq!(c.get_governance_status().ownership_epoch, 0);
            } else {
                prop_assert!(acc_res.is_ok());
                prop_assert_eq!(c.get_owner(), account("new-owner.near"));
                prop_assert!(c.get_governance_status().pending_owner.is_none());
                prop_assert_eq!(c.get_governance_status().ownership_epoch, 1);

                // Old owner loses privileged authority immediately.
                ctx_at("owner.near", T + 2);
                let old_pause = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.set_global_paused(true)
                }));
                let old_guard = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.set_guardian(Some(account("evil.near")))
                }));
                let old_prop = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.propose_owner(account("evil.near"))
                }));
                flush_storage(&mut c);
                prop_assert!(old_pause.is_err());
                prop_assert!(old_guard.is_err());
                prop_assert!(old_prop.is_err());

                // Previous-epoch proposal is invalidated after ownership transfer.
                if let Some(p) = queued_prop {
                    prop_assert_eq!(c.get_governance_status().retained_proposal_count, 1);
                    ctx_at("new-owner.near", p.execute_after);
                    let exec_old = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        c.execute_proposal(p.id)
                    }));
                    flush_storage(&mut c);
                    prop_assert!(exec_old.is_err());
                    prop_assert_eq!(c.get_policy(agent.clone()).unwrap().per_tx_limit, U128(max_cost));
                }
            }
            // Financial state preserved across all transfer paths.
            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
            prop_assert_eq!(c.get_pending_sign_count(), 1);
            prop_assert!(c.is_nonce_claimed(agent.clone(), 0));
        }
    }

    // --- P17: Timelock boundaries (INV-13) ---
    proptest! {
        #[test]
        fn prop_timelock_boundaries(
            initial_delay in prop_oneof![
                Just(MIN_TIMELOCK_DELAY_NANOS),
                Just(DEFAULT_TIMELOCK_DELAY_NANOS),
                Just(MAX_TIMELOCK_DELAY_NANOS),
                MIN_TIMELOCK_DELAY_NANOS..=MAX_TIMELOCK_DELAY_NANOS,
            ],
            new_delay_kind in 0u8..=4,
            exec_offset in prop_oneof![Just(-1i64), Just(0i64), Just(1i64), Just(1000i64)],
            cancel_first in any::<bool>(),
        ) {
            install_fresh_mock("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            let mut c = Contract::new(
                account("owner.near"),
                account("v1.signer-prod.testnet"),
                Some(initial_delay),
            );
            flush_storage(&mut c);
            prop_assert_eq!(c.get_governance_status().timelock_delay_nanos, initial_delay);

            // Queue existing agent registration proposal FIRST to verify immutable timestamp.
            let new_agent = account("p17-agent.near");
            ctx_at("owner.near", T);
            let p_reg = c.propose_register_agent(new_agent.clone(), U128(100), U128(500));
            flush_storage(&mut c);
            let expected_exec = T.checked_add(initial_delay).unwrap();
            prop_assert_eq!(p_reg.execute_after, expected_exec);

            // Invalid delay proposals must fail without mutating configuration.
            let candidate_delay = match new_delay_kind {
                0 => MIN_TIMELOCK_DELAY_NANOS - 1,
                1 => MAX_TIMELOCK_DELAY_NANOS + 1,
                2 => 0,
                3 => MIN_TIMELOCK_DELAY_NANOS,
                _ => MAX_TIMELOCK_DELAY_NANOS,
            };
            ctx_at("owner.near", T);
            let p_delay = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                c.propose_timelock_delay(candidate_delay)
            }));
            flush_storage(&mut c);
            let valid_new_delay = (MIN_TIMELOCK_DELAY_NANOS..=MAX_TIMELOCK_DELAY_NANOS)
                .contains(&candidate_delay)
                && candidate_delay != initial_delay;
            let delay_prop_id = if valid_new_delay {
                let d_prop = p_delay.unwrap();
                prop_assert_eq!(d_prop.execute_after, expected_exec);
                Some(d_prop.id)
            } else {
                prop_assert!(p_delay.is_err());
                prop_assert_eq!(c.get_governance_status().timelock_delay_nanos, initial_delay);
                prop_assert_eq!(c.get_governance_status().global_config_version, 0);
                None
            };

            if cancel_first {
                ctx_at("owner.near", T + 1);
                c.cancel_proposal(p_reg.id);
                flush_storage(&mut c);
                ctx_at("owner.near", expected_exec);
                let after_cancel = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.execute_proposal(p_reg.id)
                }));
                flush_storage(&mut c);
                prop_assert!(after_cancel.is_err());
                prop_assert!(c.get_policy(new_agent.clone()).is_none());
            } else {
                let attempt_t = if exec_offset < 0 {
                    expected_exec - 1
                } else {
                    expected_exec.saturating_add(exec_offset as u64)
                };
                ctx_at("owner.near", attempt_t);
                let exec_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c.execute_proposal(p_reg.id)
                }));
                flush_storage(&mut c);
                if exec_offset < 0 {
                    prop_assert!(exec_res.is_err());
                    prop_assert!(c.get_policy(new_agent.clone()).is_none());
                } else {
                    prop_assert!(exec_res.is_ok());
                    prop_assert!(c.get_policy(new_agent.clone()).is_some());
                    // Double execution must fail closed.
                    let double = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        c.execute_proposal(p_reg.id)
                    }));
                    flush_storage(&mut c);
                    prop_assert!(double.is_err());
                }
            }
            // Existing delay remains immutable until a delay proposal itself executes.
            prop_assert_eq!(c.get_governance_status().timelock_delay_nanos, initial_delay);

            // If a valid delay change exists and p_reg was not executed yet, executing
            // p_delay must update the global delay while keeping p_reg's stored
            // execute_after timestamp completely unchanged.
            if let Some(dp_id) = delay_prop_id {
                ctx_at("owner.near", expected_exec);
                c.execute_proposal(dp_id);
                flush_storage(&mut c);
                prop_assert_eq!(c.get_governance_status().timelock_delay_nanos, candidate_delay);
                if !cancel_first && exec_offset < 0 {
                    let existing_reg = c
                        .get_proposal(p_reg.id)
                        .expect("p_reg must remain retained");
                    prop_assert_eq!(existing_reg.execute_after, expected_exec);
                }
            }

            // Overflow check: near-u64::MAX block timestamp must saturate at u64::MAX, never wrap.
            let near_max = u64::MAX - 10;
            install_fresh_mock("owner.near", near_max, DEFAULT_BALANCE_NEAR, Vec::new());
            let mut c_ovf = Contract::new(
                account("owner.near"),
                account("v1.signer-prod.testnet"),
                Some(initial_delay),
            );
            ctx_at("owner.near", near_max);
            let p_ovf = c_ovf.propose_register_agent(account("ovf.near"), U128(10), U128(50));
            flush_storage(&mut c_ovf);
            prop_assert_eq!(p_ovf.execute_after, u64::MAX);
            prop_assert!(p_ovf.execute_after >= near_max);
        }
    }

    // --- P18: Global configuration version (INV-14) ---
    proptest! {
        #[test]
        fn prop_global_config_version(
            ops in prop::collection::vec(0u8..=4, 1..=6),
        ) {
            let mut c = fresh_fence_with("owner.near", T, DEFAULT_BALANCE_NEAR, Vec::new());
            ctx_at("owner.near", T);
            c.set_guardian(Some(account("guardian.near")));
            let max_cost = ONE_ETH + DEFAULT_FEE_WEI;
            let agent = prop_register_agent(&mut c, max_cost, 5 * max_cost);
            flush_storage(&mut c);

            let spend_cost = 100u128 + DEFAULT_FEE_WEI;
            accept_and_drop_promise(prop_spend_with_nonce(
                &mut c, &agent, EVM_DEST, 100, 0, "p18-req-0",
            ));
            flush_storage(&mut c);
            ctx_at("owner.near", T);
            let prop = c.propose_limit_increase(
                agent.clone(), U128(2 * max_cost), U128(10 * max_cost),
            );
            flush_storage(&mut c);

            // Independent reference model.
            let mut model_paused = false;
            let mut model_gcv = 0u64;
            let mut model_guardian = Some(account("guardian.near"));

            for (idx, op) in ops.iter().enumerate() {
                match op {
                    0 => {
                        ctx_at("owner.near", T + idx as u64);
                        c.emergency_pause_global();
                        if !model_paused {
                            model_paused = true;
                            model_gcv = model_gcv.checked_add(1).unwrap();
                        }
                    }
                    1 => {
                        ctx_at("owner.near", T + idx as u64);
                        c.set_global_paused(false);
                        if model_paused {
                            model_paused = false;
                            model_gcv = model_gcv.checked_add(1).unwrap();
                        }
                    }
                    2 => {
                        ctx_at("owner.near", T + idx as u64);
                        c.set_global_paused(true);
                        if !model_paused {
                            model_paused = true;
                            model_gcv = model_gcv.checked_add(1).unwrap();
                        }
                    }
                    3 => {
                        // Unauthorized caller (guardian cannot resume globally).
                        ctx_at("guardian.near", T + idx as u64);
                        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            c.set_global_paused(false)
                        }));
                        prop_assert!(res.is_err());
                    }
                    _ => {
                        // Updating guardian does not bump global_config_version.
                        let next_g = if idx % 2 == 0 {
                            Some(account("guardian-2.near"))
                        } else {
                            Some(account("guardian.near"))
                        };
                        ctx_at("owner.near", T + idx as u64);
                        c.set_guardian(next_g.clone());
                        model_guardian = next_g;
                    }
                }
                flush_storage(&mut c);
                let st = c.get_governance_status();
                prop_assert_eq!(st.global_paused, model_paused);
                prop_assert_eq!(st.global_config_version, model_gcv);
                prop_assert_eq!(st.guardian, model_guardian.clone());
                // Unrelated financial accounting preserved across every global config op.
                prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
                prop_assert_eq!(c.get_pending_sign_count(), 1);
            }

            ctx_at("owner.near", prop.execute_after);
            let exec_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                c.execute_proposal(prop.id)
            }));
            flush_storage(&mut c);
            if model_gcv == 0 {
                prop_assert!(exec_res.is_ok());
                prop_assert_eq!(c.get_policy(agent.clone()).unwrap().per_tx_limit, U128(2 * max_cost));
            } else {
                prop_assert!(exec_res.is_err());
                prop_assert_eq!(c.get_policy(agent.clone()).unwrap().per_tx_limit, U128(max_cost));
            }
            prop_assert_eq!(c.get_spent_today(agent.clone()), U128(spend_cost));
            prop_assert_eq!(c.get_pending_sign_count(), 1);
        }
    }

    // --- Temporary shrinking demonstration (Task 7) ---
    // Deliberately failing assertion to demonstrate proptest counterexample
    // shrinking. REMOVED before final acceptance.
    // Fails for x >= 50; proptest should shrink to x = 50.
}
