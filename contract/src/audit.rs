//! Audit log, spend-request lifecycle, and governance types for `agentfence` (V2 Phase 2.1).

use near_sdk::json_types::U128;
use near_sdk::{near, AccountId};

/// The outcome of a policy check.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    /// The action was allowed by policy.
    Allowed,
    /// The action was blocked by policy.
    Blocked,
}

/// The `big_r` point of a signature (flat MPC shape).
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AffinePoint {
    /// Affine point encoding.
    pub affine_point: String,
}

/// The `s` scalar of a signature (flat MPC shape).
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scalar {
    /// Scalar value.
    pub scalar: String,
}

/// A signature in the testnet MPC contract's flat shape.
///
/// Unknown JSON fields (e.g. `scheme: "Secp256k1"`) are ignored by serde.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignatureOut {
    /// The `big_r` point.
    pub big_r: AffinePoint,
    /// The `s` scalar.
    pub s: Scalar,
    /// Recovery id.
    pub recovery_id: u8,
}

/// The MPC `sign` response shape received by the `on_sign` callback.
pub type SignResult = SignatureOut;

/// The synchronous result returned by `request_spend` / `on_sign`.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpendResult {
    /// Whether the spend was allowed or blocked.
    pub decision: Decision,
    /// Why it was blocked (or marked ambiguous), if it was.
    pub reason: Option<String>,
    /// The MPC signature, present only when an allowed spend's callback
    /// succeeded with a valid signature.
    pub signature: Option<SignatureOut>,
    /// Hex of the keccak256 signing hash that was (or will be) signed.
    pub payload_hash: Option<String>,
    /// Hex of the unsigned serialized EVM transaction.
    pub unsigned_tx: Option<String>,
}

/// A single append-only audit record.
///
/// Borsh layout is preserved unchanged from V1.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditEntry {
    /// Monotonic audit identifier.
    pub id: u64,
    /// When the entry was recorded (unix nanos).
    pub timestamp: u64,
    /// The agent that proposed the spend.
    pub agent_id: AccountId,
    /// Intended destination.
    pub destination: String,
    /// Amount that was proposed (wei).
    pub amount: U128,
    /// Whether policy allowed or blocked it.
    pub decision: Decision,
    /// Why it was blocked, if it was.
    pub reason: Option<String>,
}

/// On-chain authorization lifecycle status of a spend request.
///
/// Conservative accounting policy:
/// - No automatic refund or nonce release occurs on opaque `PromiseResult::Failed`
///   or malformed `Successful` MPC responses because threshold MPC nodes may
///   still have computed a valid Ethereum signature off-chain.
/// - `SigningAmbiguous` keeps both the spending reservation and the nonce claim
///   locked. A genuine late `on_sign` callback with a valid signature may still
///   advance `SigningAmbiguous -> Signed`.
#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestStatus {
    /// Budget and sequential EVM nonce reserved; outbound MPC `sign` dispatched.
    Signing,
    /// MPC signing succeeded and a valid signature was returned. Final for budget.
    Signed,
    /// Signing outcome is ambiguous (MPC failure, yield timeout, malformed response,
    /// or owner timeout). Reservation and nonce claim stay conservatively locked.
    SigningAmbiguous,
}

/// Unverified off-chain broadcast observation status for a `Signed` request.
///
/// Because NEAR has no trustless Ethereum settlement verifier in Phase 1.1,
/// these states are strictly informational (`observation_verified == false`).
/// They never modify spending windows or release nonce claims.
#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BroadcastStatus {
    /// No off-chain broadcast observation has been recorded yet.
    NotBroadcast,
    /// Caller reported submitting the signed transaction to an EVM RPC (unverified).
    BroadcastPending,
    /// Caller reported confirmation on Sepolia (UNVERIFIED off-chain observation).
    Confirmed,
    /// Caller reported an unknown/ambiguous outcome such as RPC timeout (unverified).
    Unknown,
}

/// Stored binding for a mandatory `client_request_id`.
///
/// Binds the application request ID to both the internal `request_id` and the
/// canonical transaction parameters hash so reuse with conflicting parameters
/// is explicitly detected and rejected.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClientRequestBinding {
    /// Contract-assigned monotonic `request_id`.
    pub request_id: u64,
    /// Lowercase hex keccak256 of the authorized EIP-1559 transaction parameters.
    pub params_hash: String,
}

/// Per-agent fixed-window request rate limiter state (per-minute + UTC daily).
#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RateWindow {
    /// Rate-limit window index (`block_timestamp / RATE_WINDOW_NANOS`).
    pub window_index: u64,
    /// Total `request_spend` calls seen in this minute window.
    pub request_count: u32,
    /// Persistent `Blocked` audit entries written in this minute window.
    pub blocked_audit_count: u32,
    /// UTC day index (`block_timestamp / NANOS_PER_DAY`) for daily request count.
    pub day_index: u64,
    /// Total registered-agent `request_spend` attempts seen in this UTC day.
    /// Prototype cap: `MAX_REQUESTS_PER_DAY` (100/day). Never reset by policy
    /// updates, revocation, or reactivation.
    pub daily_request_count: u32,
}

/// Full record of an authorized spend request.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestRecord {
    /// Monotonically assigned contract request identifier.
    pub id: u64,
    /// Mandatory caller-supplied idempotency key (unique per agent).
    pub client_request_id: String,
    /// The agent that proposed the spend.
    pub agent_id: AccountId,
    /// Canonicalized destination (`evm:0x` + 40 lowercase hex).
    pub destination: String,
    /// Proposed payment amount (wei).
    pub amount: U128,
    /// Worst-case gas fee (`max_fee_per_gas * gas_limit`, wei).
    pub max_fee: U128,
    /// Total reserved cost (`amount + max_fee`, wei).
    pub reserved: U128,
    /// Sequential Ethereum transaction nonce bound to this request.
    pub evm_nonce: u64,
    /// On-chain authorization lifecycle status.
    pub status: RequestStatus,
    /// Off-chain broadcast observation status (strictly unverified).
    pub broadcast_status: BroadcastStatus,
    /// Optional Ethereum tx hash reported off-chain (unverified).
    pub observed_tx_hash: Option<String>,
    /// Account that submitted the latest off-chain broadcast observation.
    pub observed_by: Option<AccountId>,
    /// Always `false` until trustless Ethereum proof verification exists.
    pub observation_verified: bool,
    /// Reason for the current authorization status.
    pub reason: Option<String>,
    /// UTC day index when the request was authorized (spend-window owner).
    pub day_index: u64,
    /// Always `false` under conservative accounting (no auto-refund on ambiguity).
    pub refunded: bool,
    /// `true` while `SIGN_DEPOSIT_YOCTO` for this request is counted in
    /// `pending_sign_count`. Cleared strictly once when `on_sign` settles.
    pub mpc_deposit_encumbered: bool,
    /// Audit identifier of the initial `Allowed` entry.
    pub audit_id: u64,
    /// Hex keccak256 signing hash (set at authorization time).
    pub payload_hash: Option<String>,
    /// Hex unsigned serialized EVM transaction (set at authorization time).
    pub unsigned_tx: Option<String>,
    /// The MPC signature (present only when `status == Signed`).
    pub signature: Option<SignatureOut>,
    /// When the request was created (unix nanos).
    pub created_at: u64,
    /// When the record was last updated (unix nanos).
    pub updated_at: u64,
}

/// Lifecycle status of a timelocked governance proposal.
#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProposalStatus {
    /// Queued and waiting for `execute_after` (or cancellation).
    Pending,
    /// Revalidated and executed after the timelock elapsed.
    Executed,
    /// Explicitly cancelled before execution.
    Cancelled,
}

/// Security-sensitive governance action governed by the on-chain timelock.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GovernanceAction {
    /// Register a new agent with an initial spend policy (timelocked, no bootstrap bypass).
    RegisterAgent {
        /// New agent account to register.
        agent_id: AccountId,
        /// Initial per-transaction limit (wei).
        per_tx_limit: U128,
        /// Initial daily cap (wei).
        daily_cap: U128,
    },
    /// Add a validated, canonicalized destination to an agent's allowlist.
    AddDestination {
        /// Agent account whose allowlist will expand.
        agent_id: AccountId,
        /// Canonical lowercase `evm:0x...` destination.
        destination: String,
    },
    /// Increase an agent's `per_tx_limit` and/or `daily_cap`.
    IncreaseLimits {
        /// Agent account whose limits will increase.
        agent_id: AccountId,
        /// Proposed per-transaction limit (wei).
        per_tx_limit: U128,
        /// Proposed daily cap (wei).
        daily_cap: U128,
    },
    /// Reactivate a previously revoked agent (preserves all replay history).
    ReactivateAgent {
        /// Revoked agent account to reactivate.
        agent_id: AccountId,
    },
    /// Change the global timelock delay (scheduled using the currently effective delay).
    SetTimelockDelay {
        /// New delay in nanoseconds (`[MIN_TIMELOCK_DELAY_NANOS, MAX_TIMELOCK_DELAY_NANOS]`).
        delay_nanos: u64,
    },
}

impl GovernanceAction {
    /// Return the target agent account for agent-scoped proposals, or `None`
    /// for global configuration proposals.
    pub fn agent_id(&self) -> Option<&AccountId> {
        match self {
            GovernanceAction::RegisterAgent { agent_id, .. }
            | GovernanceAction::AddDestination { agent_id, .. }
            | GovernanceAction::IncreaseLimits { agent_id, .. }
            | GovernanceAction::ReactivateAgent { agent_id } => Some(agent_id),
            GovernanceAction::SetTimelockDelay { .. } => None,
        }
    }

    /// Short machine-readable action tag for NEP-297 events.
    pub fn kind(&self) -> &'static str {
        match self {
            GovernanceAction::RegisterAgent { .. } => "register_agent",
            GovernanceAction::AddDestination { .. } => "add_destination",
            GovernanceAction::IncreaseLimits { .. } => "increase_limits",
            GovernanceAction::ReactivateAgent { .. } => "reactivate_agent",
            GovernanceAction::SetTimelockDelay { .. } => "set_timelock_delay",
        }
    }
}

/// A retained timelocked governance proposal storing exact on-chain parameters.
///
/// Terminal proposals (executed, cancelled, or cleaned up after invalidation)
/// are removed from persistent storage; their permanent record is the emitted
/// NEP-297 `EVENT_JSON:` governance event.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GovernanceProposal {
    /// Monotonically assigned proposal identifier (never reused).
    pub id: u64,
    /// Exact proposed governance action.
    pub action: GovernanceAction,
    /// Current status while retained (`Pending`).
    pub status: ProposalStatus,
    /// Owner account that created this proposal.
    pub proposer: AccountId,
    /// Ownership epoch at creation; incremented on ownership transfer to
    /// invalidate proposals queued by an outgoing owner.
    pub ownership_epoch: u64,
    /// Target agent's `policy_version` at creation (`Some(v)` for agent-scoped
    /// actions, `None` for global configuration actions).
    pub agent_policy_version: Option<u64>,
    /// Global configuration version at creation; checked on global proposals.
    pub global_config_version: u64,
    /// Creation timestamp (unix nanos).
    pub created_at: u64,
    /// Earliest timestamp when `execute_proposal` is permitted (immutable).
    pub execute_after: u64,
}

/// Read-only snapshot of contract governance state.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GovernanceStatus {
    /// Current owner account.
    pub owner: AccountId,
    /// Proposed owner awaiting `accept_ownership`, if any.
    pub pending_owner: Option<AccountId>,
    /// Optional emergency guardian (pause, revoke, cancel, cleanup only).
    pub guardian: Option<AccountId>,
    /// Whether the entire contract is under emergency pause.
    pub global_paused: bool,
    /// Currently effective timelock delay (nanoseconds).
    pub timelock_delay_nanos: u64,
    /// Monotonic epoch incremented on each completed ownership transfer.
    pub ownership_epoch: u64,
    /// Monotonic global configuration version incremented on global config changes.
    pub global_config_version: u64,
    /// Count of valid pending proposals in the current epoch/versions.
    pub pending_proposal_count: u64,
    /// Actual number of proposal records retained in storage (including
    /// invalidated records awaiting cleanup). Never reset on ownership transfer.
    pub retained_proposal_count: u64,
    /// Actual number of retained agent-scoped proposals globally (max 28;
    /// 4 of 32 slots reserved for global governance proposals).
    pub agent_retained_proposal_count: u64,
    /// Maximum allowed retained proposals globally (32).
    pub max_retained_proposals: u64,
    /// Maximum allowed retained agent-scoped proposals globally (28).
    pub max_agent_retained_proposals: u64,
    /// Maximum allowed retained proposals per agent (8).
    pub max_pending_proposals_per_agent: u64,
    /// Count of currently revoked agents.
    pub revoked_agents_count: u64,
}
