// Shared AgentFence dashboard RPC layer. Loaded after config.js.
// Provides window.AFRpc.view(method, args) with bounded timeouts,
// endpoint failover, and typed errors so pages can distinguish:
//   kind 'network'  — DNS/connection/timeout failure (no endpoint reachable)
//   kind 'rpc'      — endpoint reachable but returned HTTP/RPC-level errors
//   kind 'contract' — endpoint returned a contract execution failure
// A policy rejection (Blocked decision) is successful RPC data, never an
// exception here. Pages must never render an RPC failure as a policy verdict.
(function () {
  var cfg = window.AGENTFENCE_CONFIG || {};
  var ENDPOINTS = (Array.isArray(cfg.RPC_URLS) && cfg.RPC_URLS.length)
    ? cfg.RPC_URLS.slice()
    : ['https://test.rpc.fastnear.com'];
  var TIMEOUT_MS = 12000;
  var skipUntil = new Map();
  var lastGood = ENDPOINTS[0];
  var rpcId = 1;

  function deployment() {
    var params = new URLSearchParams(location.search);
    var key = params.get('deployment') || cfg.DEFAULT_DEPLOYMENT || 'v2-d42';
    var dep = (cfg.DEPLOYMENTS || {})[key] || cfg.DEPLOYMENTS[cfg.DEFAULT_DEPLOYMENT];
    return Object.assign({ key: key }, dep);
  }

  function ordered() {
    var now = Date.now();
    var avail = ENDPOINTS.filter(function (u) { return (skipUntil.get(u) || 0) <= now; });
    var pool = avail.length ? avail : ENDPOINTS.slice();
    var out = [];
    if (pool.indexOf(lastGood) !== -1) out.push(lastGood);
    pool.forEach(function (u) { if (out.indexOf(u) === -1) out.push(u); });
    return out;
  }

  function typed(kind, message, cause) {
    var e = new Error(message);
    e.kind = kind;
    e.cause = cause;
    return e;
  }

  async function view(method, args) {
    var dep = deployment();
    var body = {
      jsonrpc: '2.0',
      id: 'af-' + (rpcId++),
      method: 'query',
      params: {
        request_type: 'call_function',
        account_id: dep.CONTRACT_ACCOUNT,
        method_name: method,
        args_base64: btoa(unescape(encodeURIComponent(JSON.stringify(args || {})))),
        finality: 'final',
      },
    };
    var lastErr = null;
    var sawRpcError = false;
    for (var url of ordered()) {
      var ctl = new AbortController();
      var timer = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS);
      try {
        var res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify(body),
          signal: ctl.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
          sawRpcError = true;
          skipUntil.set(url, Date.now() + 60000);
          lastErr = typed('rpc', 'RPC endpoint returned HTTP ' + res.status);
          continue;
        }
        var json = await res.json();
        if (json.error) {
          sawRpcError = true;
          skipUntil.set(url, Date.now() + 60000);
          lastErr = typed('rpc', 'RPC error: ' + (json.error.message || JSON.stringify(json.error)));
          continue;
        }
        var result = json.result || {};
        if (result.error || (result.logs && result.logs.length && /panic|error/i.test(result.logs.join(' ')) && !result.result)) {
          skipUntil.set(url, Date.now() + 60000);
          lastErr = typed('contract', 'Contract method failed: ' + (result.error || result.logs.join('; ')));
          continue;
        }
        lastGood = url;
        var bytes = result.result || [];
        var text = new TextDecoder().decode(new Uint8Array(bytes));
        // Keep large timestamp integers exact (as strings) instead of
        // rounding through JS Number, matching the owner page's prior parser.
        text = text.replace(/"(created_at|execute_after|updated_at|timestamp|timelock_delay_nanos|delay_nanos)"\s*:\s*(\d+)/g, '"$1":"$2"');
        return JSON.parse(text);
      } catch (e) {
        clearTimeout(timer);
        // fetch TypeError (DNS/connection/CORS) or AbortError (timeout):
        // network-class failure for this endpoint; fail over to the next.
        skipUntil.set(url, Date.now() + 60000);
        var timedOut = e && e.name === 'AbortError';
        lastErr = typed('network', timedOut
          ? 'RPC request timed out after ' + TIMEOUT_MS + ' ms'
          : 'Network unavailable (DNS/connection failed)');
        lastErr.cause = e;
      }
    }
    if (lastErr && !sawRpcError && lastErr.kind === 'network') {
      lastErr.message = 'Network unavailable: no RPC endpoint could be reached (check DNS/VPN/ad-blocker), or all endpoints timed out';
    }
    throw lastErr || typed('network', 'Network unavailable');
  }

  async function probe() {
    try {
      await view('get_policy', { agent_id: deployment().AGENT_ACCOUNT });
      return true;
    } catch (e) {
      return false;
    }
  }

  function mountDeploymentBar(selectEl, statusEl) {
    if (!selectEl) return;
    var dep = deployment();
    for (var key of Object.keys(cfg.DEPLOYMENTS || {})) {
      var opt = document.createElement('option');
      opt.value = key;
      opt.textContent = cfg.DEPLOYMENTS[key].label;
      if (key === dep.key) opt.selected = true;
      selectEl.appendChild(opt);
    }
    selectEl.addEventListener('change', function () {
      var u = new URL(location.href);
      u.searchParams.set('deployment', selectEl.value);
      location.href = u.toString();
    });
    if (statusEl) {
      statusEl.textContent = dep.label + ' · contract ' + dep.CONTRACT_ACCOUNT;
      statusEl.title = dep.note || '';
    }
  }

  window.AFRpc = { view: view, probe: probe, deployment: deployment, mountDeploymentBar: mountDeploymentBar, endpoints: ENDPOINTS };
})();
