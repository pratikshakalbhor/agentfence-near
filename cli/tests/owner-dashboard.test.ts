// Permanent offline verification suite for dashboard/owner.html.
// Covers syntax, zero browser signing/storage, input validation, shell & HTML
// injection prevention, lossless JSON, stale warnings, countdowns, and
// loading / empty / error / populated RPC states.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const OWNER_HTML_PATH = path.resolve(process.cwd(), '..', 'dashboard', 'owner.html');

function createDomSandbox(options?: {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  nowMs?: number;
}) {
  const html = fs.readFileSync(OWNER_HTML_PATH, 'utf8');

  // Browser document order: shared modules (config.js, rpc.js) execute before
  // the inline page script. The redesigned owner.html depends on
  // window.AGENTFENCE_CONFIG and window.AFRpc exported by those shared
  // modules, so the harness loads the real modules instead of duplicating
  // production configuration in the test.
  const external: string[] = [];
  let inline: string | null = null;
  for (const tag of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const src = tag[1]!.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
    if (src) {
      external.push(src);
    } else if (inline === null) {
      inline = tag[2]!;
    } else {
      throw new Error('expected 1 inline script in owner.html, found multiple');
    }
  }
  if (inline === null) {
    throw new Error('expected 1 inline script in owner.html, found 0');
  }

  const dashboardDir = path.dirname(OWNER_HTML_PATH);
  const location = { search: '', href: 'http://localhost/owner.html' };
  const g = globalThis as any;

  const els = new Map<string, any>();
  const makeEl = (initialValue: string) => ({
    value: initialValue,
    style: {},
    innerHTML: '',
    textContent: '',
    appendChild: () => {},
    addEventListener: () => {},
    querySelectorAll: () => [],
  });
  const getEl = (id: string) => {
    if (!els.has(id)) {
      els.set(id,
        id === 'op-delay-nanos' ? makeEl('3600000000000')
        : id === 'op-prune-limit' ? makeEl('32')
        : id === 'op-mpc' ? makeEl('v1.signer-prod.testnet')
        : makeEl(''));
    }
    return els.get(id);
  };

  const fetchCalls: Array<{ url: string; body: any }> = [];
  const fetchImpl =
    options?.fetchImpl ??
    (async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      throw new Error('offline mock');
    });

  const sandbox: Record<string, any> = {
    window: { location },
    location,
    document: { getElementById: getEl, createElement: () => makeEl('') },
    fetch: fetchImpl,
    btoa: (s: string) => Buffer.from(s, 'utf8').toString('base64'),
    TextDecoder: g.TextDecoder,
    Promise: g.Promise,
    AbortController: g.AbortController,
    URL: g.URL,
    URLSearchParams: g.URLSearchParams,
    setTimeout: g.setTimeout,
    clearTimeout: g.clearTimeout,
    Date: options?.nowMs !== undefined
      ? (() => {
          const fixedNow = options.nowMs;
          return class extends Date {
            constructor(...args: any[]) {
              if (args.length === 0) super(fixedNow);
              else super(...(args as [any]));
            }
            static override now() {
              return fixedNow;
            }
          };
        })()
      : Date,
    console: { warn: () => {}, log: () => {}, error: () => {} },
  };
  vm.createContext(sandbox);

  // Load shared modules first, then the inline page script (browser order).
  for (const src of external) {
    const srcPath = path.resolve(dashboardDir, src);
    const srcJs = fs.readFileSync(srcPath, 'utf8');
    vm.runInContext(srcJs, sandbox);
  }
  vm.runInContext(inline, sandbox);
  return { html, js: inline, sandbox, getEl, fetchCalls };
}

function encodeRpcResult(obj: unknown) {
  const bytes = Array.from(new TextEncoder().encode(JSON.stringify(obj)));
  return { ok: true, status: 200, json: async () => ({ result: { result: bytes } }) };
}

describe('dashboard/owner.html permanent verification', () => {
  it('has valid inline JS, zero browser signing/storage APIs, and no removed legacy methods', () => {
    const { html, js } = createDomSandbox();
    for (const banned of [
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'privateKey',
      'secret_key',
      'signTransaction',
      'walletSelector',
      'ethereum.request',
      'ethers',
      'near-api-js',
    ]) {
      expect(js).not.toContain(banned);
    }
    expect(html).not.toContain('set_timelock_delay');
    expect(html).not.toContain('add_destination(');
  });

  it('generates PowerShell and Bash commands with explicit initial_delay_nanos', () => {
    const { sandbox, getEl } = createDomSandbox();
    getEl('op-destination').value = '0x1111111111111111111111111111111111111111';
    getEl('op-per-tx').value = '0.01';
    getEl('op-daily-cap').value = '0.05';
    getEl('op-proposal-id').value = '2';
    getEl('op-guardian').value = 'guardian.testnet';
    getEl('op-new-owner').value = 'new-owner.testnet';
    sandbox.renderOp();

    const out = getEl('op-cmds-container').innerHTML;
    expect(out).toContain('propose_register_agent');
    expect(out).toContain('propose_add_destination');
    expect(out).toContain('propose_limit_increase');
    expect(out).toContain('propose_reactivate_agent');
    expect(out).toContain('propose_timelock_delay');
    expect(out).toContain('execute_proposal');
    expect(out).toContain('cancel_proposal');
    expect(out).toContain('prune_invalidated');
    expect(out).toContain('set_guardian');
    expect(out).toContain('emergency_pause_global');
    expect(out).toContain('set_global_paused');
    expect(out).toContain('propose_owner');
    expect(out).toContain('accept_ownership');
    expect(out).toContain('PowerShell:');
    expect(out).toContain('Bash:');
    expect(out).toContain('&quot;initial_delay_nanos&quot;:3600000000000');
    expect(getEl('op-gov-error').style.display).toBe('none');
  });

  it('rejects invalid account IDs, addresses, limits, delays, and shell-injection characters', () => {
    const { sandbox, getEl } = createDomSandbox();
    expect(sandbox.isSafeAccount('bad;rm -rf /')).toBe(false);
    expect(sandbox.isSafeAccount('a..b.testnet')).toBe(false);
    expect(sandbox.isSafeAccount('UPPER.testnet')).toBe(false);
    expect(sandbox.isSafeAccount('af-b11-c.testnet')).toBe(true);
    expect(sandbox.isSafeAddr("0x1111'1111")).toBe(false);
    expect(sandbox.isSafeUint('1;id')).toBe(false);
    expect(() => sandbox.opPsCmd('owner.testnet', 'set_paused', "{'a':'b'}")).toThrow();
    expect(() => sandbox.opBashCmd('owner.testnet;id', 'set_paused', '{}')).toThrow();
    expect(() => sandbox.opBashCmd('owner.testnet$(whoami)', 'set_paused', '{}')).toThrow();

    getEl('op-delay-nanos').value = '599999999999';
    getEl('op-prune-limit').value = '33';
    getEl('op-proposal-id').value = '-1';
    getEl('op-guardian').value = 'bad$guardian';
    sandbox.renderOp();
    const errText = getEl('op-gov-error').innerHTML;
    expect(errText).toContain('Timelock delay');
    expect(errText).toContain('Prune limit');
    expect(errText).toContain('Proposal ID');
    expect(errText).toContain('Guardian');
  });

  it('escapes HTML injection payloads in esc() and rendered governance status', async () => {
    const xss = '<img src=x onerror="alert(1)">';
    const { sandbox, getEl } = createDomSandbox({
      fetchImpl: async (_url, init) => {
        const method = JSON.parse(String(init?.body)).params.method_name;
        if (method === 'get_governance_status') {
          return encodeRpcResult({
            owner: xss,
            pending_owner: null,
            guardian: null,
            global_paused: false,
            timelock_delay_nanos: 3600000000000,
            ownership_epoch: 0,
            global_config_version: 0,
            pending_proposal_count: 0,
            retained_proposal_count: 0,
            agent_retained_proposal_count: 0,
            max_retained_proposals: 32,
            max_agent_retained_proposals: 28,
            max_pending_proposals_per_agent: 8,
            revoked_agents_count: 0,
          });
        }
        if (method === 'is_agent_revoked') return encodeRpcResult(false);
        if (method === 'get_agent_policy_version') return encodeRpcResult(1);
        if (method === 'get_rate_window') return encodeRpcResult(null);
        return encodeRpcResult([]);
      },
    });

    await sandbox.loadGovernanceStatus();
    const rendered = getEl('gov-status').innerHTML;
    expect(rendered).not.toContain('<img src=x');
    expect(rendered).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  });

  it('handles populated proposals, stale warnings, countdowns, empty state, and RPC errors using read-only query calls only', async () => {
    const nowMs = 2_000_000;
    const rpcMethods: string[] = [];
    const { sandbox, getEl } = createDomSandbox({
      nowMs,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        rpcMethods.push(body.method);
        const method = body.params.method_name;
        if (method === 'get_governance_status') {
          return encodeRpcResult({
            owner: 'owner.testnet',
            pending_owner: 'next.testnet',
            guardian: 'guardian.testnet',
            global_paused: false,
            timelock_delay_nanos: '3600000000000',
            ownership_epoch: 1,
            global_config_version: 0,
            pending_proposal_count: 2,
            retained_proposal_count: 2,
            agent_retained_proposal_count: 2,
            max_retained_proposals: 32,
            max_agent_retained_proposals: 28,
            max_pending_proposals_per_agent: 8,
            revoked_agents_count: 0,
          });
        }
        if (method === 'is_agent_revoked') return encodeRpcResult(false);
        if (method === 'get_agent_policy_version') return encodeRpcResult(2);
        if (method === 'get_rate_window') {
          return encodeRpcResult({
            window_index: 1,
            request_count: 2,
            blocked_audit_count: 0,
            day_index: 20,
            daily_request_count: 5,
          });
        }
        if (method === 'get_pending_proposals') {
          return encodeRpcResult([
            {
              id: 0,
              action: { AddDestination: { agent_id: 'agent.testnet', destination: 'evm:0x1111111111111111111111111111111111111111' } },
              ownership_epoch: 0, // stale!
              global_config_version: 0,
              agent_policy_version: 2,
              execute_after: String((nowMs + 65_000) * 1_000_000),
            },
            {
              id: 1,
              action: { ReactivateAgent: { agent_id: 'agent.testnet' } },
              ownership_epoch: 1,
              global_config_version: 0,
              agent_policy_version: 2,
              execute_after: String((nowMs - 5_000) * 1_000_000),
            },
          ]);
        }
        return encodeRpcResult(null);
      },
    });

    // Only read-only `query` RPC calls allowed (never broadcast_tx_*)
    await sandbox.loadGovernanceStatus();
    expect(rpcMethods.every((m) => m === 'query')).toBe(true);
    const propsHtml = getEl('gov-proposals').innerHTML;
    expect(propsHtml).toContain('STALE');
    expect(propsHtml).toContain('ownership_epoch changed');
    expect(propsHtml).toContain('PENDING');
    expect(propsHtml).toContain('remaining (informational)');
    expect(propsHtml).toContain('ready (informational; verify on-chain)');
    expect(getEl('gov-rate').innerHTML).toContain('5');

    // Empty state
    const emptyCtx = createDomSandbox({
      fetchImpl: async (_url, init) => {
        const m = JSON.parse(String(init?.body)).params.method_name;
        if (m === 'get_governance_status') {
          return encodeRpcResult({
            owner: 'owner.testnet', pending_owner: null, guardian: null, global_paused: false,
            timelock_delay_nanos: 3600000000000, ownership_epoch: 0, global_config_version: 0,
            pending_proposal_count: 0, retained_proposal_count: 0, agent_retained_proposal_count: 0,
            max_retained_proposals: 32, max_agent_retained_proposals: 28, max_pending_proposals_per_agent: 8,
            revoked_agents_count: 0,
          });
        }
        if (m === 'is_agent_revoked') return encodeRpcResult(false);
        if (m === 'get_agent_policy_version') return encodeRpcResult(0);
        if (m === 'get_rate_window') return encodeRpcResult(null);
        return encodeRpcResult([]);
      },
    });
    await emptyCtx.sandbox.loadGovernanceStatus();
    expect(emptyCtx.getEl('gov-proposals').textContent).toBe('No pending governance proposals.');

    // Error state (HTML-escaped)
    const errCtx = createDomSandbox({
      fetchImpl: async () => {
        throw new Error('RPC boom <script>x</script>');
      },
    });
    await errCtx.sandbox.loadGovernanceStatus();
    expect(errCtx.getEl('gov-status').innerHTML).toContain('Governance status unavailable');
    expect(errCtx.getEl('gov-status').innerHTML).not.toContain('<script>x</script>');
  });
});
