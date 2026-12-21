// Shared AgentFence dashboard configuration. Loaded by every page before
// any other script. Edit these values only.
//
// Deployment profiles: the default is the historical D4.2 V2 testnet
// deployment (live-verified in docs/testnet-verification-v2.md). The V1
// profile is retained as clearly-labeled historical evidence only.
// The dependency-patched v2.0.0-preview.1 binary (3C9782B2…) has NOT been
// deployed; no profile below points at it.
window.AGENTFENCE_CONFIG = {
  // Ordered NEAR testnet JSON-RPC endpoints (browser-callable, CORS *).
  // rpc.js tries them in order, skips failures for 60s, remembers the last
  // working endpoint, and enforces a bounded per-attempt timeout.
  RPC_URLS: [
    'https://near-testnet.drpc.org',         // dRPC
    'https://testnet-rpc.intea.rs',          // Intear RPC
    'https://test.rpc.fastnear.com',         // FASTNEAR
    'https://archival-rpc.testnet.near.org', // NEAR (archival, rate-limited)
  ],
  DEPLOYMENTS: {
    'v2-d42': {
      label: 'V2 · D4.2 testnet deployment (historical, live-verified)',
      kind: 'v2',
      CONTRACT_ACCOUNT: 'af42-contract-b0e2ec.testnet',
      AGENT_ACCOUNT: 'af42-agent-b0e2ec.testnet',
      OWNER_ACCOUNT: 'af42-owner-b0e2ec.testnet',
      EVM_ADDRESS: '0x10D5D3E972316433ccA65ac8cfd790EB32bdD400',
      artifactSha256: 'BAC591F5F17CAF33625C36E4E8C22C9CC359E0C4936E8EA5D1D354859998B38F',
      note: 'Deployed and verified live in D4.2. This is the historical deployed V2 artifact (BAC591F5…), not the newer dependency-patched binary (3C9782B2…, live-unverified, not deployed).',
    },
    'v1': {
      label: 'V1 · Historical Sepolia demo deployment (archive)',
      kind: 'v1',
      CONTRACT_ACCOUNT: 'agentfence-contract-evm-0b497ae1.testnet',
      AGENT_ACCOUNT: 'agentfence-agent-9a9635f2.testnet',
      OWNER_ACCOUNT: 'agentfence-owner-9a9635f2.testnet',
      EVM_ADDRESS: '0x44c8f698d9C2711925Af1Df0b9BB3d4b62E8ea57',
      artifactSha256: null,
      note: 'Historical V1 end-to-end Sepolia broadcast contract. Kept for provenance only; not the current V2 system.',
    },
  },
  DEFAULT_DEPLOYMENT: 'v2-d42',
  NEAR_EXPLORER_TX_BASE: 'https://explorer.testnet.near.org/transactions/',
  NEAR_EXPLORER_ACCOUNT_BASE: 'https://testnet.nearblocks.io/accounts/',
  // Illustrative offline-demo fixture. SYNTHETIC example data for the
  // simulator only — never presented as recorded blockchain evidence.
  DEMO_FIXTURE: {
    policy: { per_tx_limit: '1000000000000000', daily_cap: '10000000000000000', paused: false },
    spentToday: '200000000000000',
    revoked: false,
    allowlisted: ['evm:0x1111111111111111111111111111111111111111', 'evm:0x2222222222222222222222222222222222222222'],
  },
};

// Backwards-compatible flat fields (default deployment), used by pages
// that have not been migrated to deployment profiles yet.
(function () {
  var cfg = window.AGENTFENCE_CONFIG;
  var dep = cfg.DEPLOYMENTS[cfg.DEFAULT_DEPLOYMENT];
  cfg.CONTRACT_ACCOUNT = dep.CONTRACT_ACCOUNT;
  cfg.AGENT_ACCOUNT = dep.AGENT_ACCOUNT;
  cfg.OWNER_ACCOUNT = dep.OWNER_ACCOUNT;
  cfg.EVM_ADDRESS = dep.EVM_ADDRESS;
})();
