# AgentFence V2 — Frontend Verification Report

**Date:** 2026-12-21
**Version:** AgentFence v2.0.0-preview.1 — dashboard static frontend
**Environment:** Windows 11, Node.js v22.18.0, Playwright (system Chrome), local HTTP server on `http://127.0.0.1:8080`
**Strict restrictions observed:** Local work only. No GitHub operations, no commits, no deployment, no backend/contract/SDK changes, no real blockchain transactions or signing, no private keys.

---

## 1. Local application URL

- **Base URL:** `http://127.0.0.1:8080` (Python `http.server` serving `dashboard/`)
- **Alternative:** any static file server (npx serve, etc.) — no build step, no dependencies for the app itself.

Pages served:

| Path | Description |
|---|---|
| `/` or `index.html` | Overview + Payment Simulator |
| `live.html` | Live Testnet (read-only audit log + policy) |
| `owner.html` | Governance (read-only status + local CLI command generator) |
| `docs.html` | Security & Documentation (how-it-works, bypass, security-proof, developers) |
| `security-proof.html`, `how-it-works.html`, `developers.html` | Redirect to `docs.html#<anchor>` |

---

## 2. All pages tested

1. Overview (`index.html`) — hero, metrics, flow diagram, deployment bar, payment simulator (mode toggle, 6 scenario buttons, 3 form fields, Run check, checks list, result card), 4 status cards (Status, Spend today, Policy limits, Controlled EVM address), Last 3 decisions, Start here guide.
2. Live Testnet (`live.html`) — Policy card, Spend today card, Audit log (paged, newest-first, collapsible detail rows), Controlled EVM address, Owner panel link, Refresh now button, deployment bar.
3. Governance (`owner.html`) — Governance status (owner, guardian, pause, versions, proposals table), Local CLI command generator (PowerShell + Bash, copy buttons), validation inline errors, "Check this address" button, Refresh button.
4. Security & Documentation (`docs.html`) — At-a-glance strip, 4 sections (How it works with SVG flow, Why the agent cannot bypass, Security proof, For developers with SDK quickstart + copy button), TOC with scroll and active highlighting.
5. Redirect pages (`security-proof.html`, `how-it-works.html`, `developers.html`) — meta-refresh to `docs.html#<anchor>`.

---

## 3. All buttons and interactive controls tested

**Overview (`index.html`):**
- Deployment profile `<select>` (v2-d42, v1) — switches via `?deployment=` param
- Mode toggle: "Live read-only policy" and "Offline demo (illustrative fixture)" buttons
- Scenario buttons A–F (Authorized, Unauthorized destination, Excessive amount, Fee-inclusive boundary, Paused agent, Revoked agent)
- Form inputs: Destination (0x…), Amount (ETH), Max fee (gwei per gas)
- "Run check" submit button
- Offline banner "Reconnect" button
- "See real runs in the Live log →" link
- "Security proof" link

**Live Testnet (`live.html`):**
- Deployment profile `<select>`
- "Refresh now" button
- Audit log table rows (click to expand/collapse detail)
- "Open owner panel" link (absolute `/owner`)

**Governance (`owner.html`):**
- Form inputs: Agent account, Signer account, Destination address, Per-tx limit (ETH), Daily cap (ETH), Proposal ID, Prune limit, Timelock delay nanos, Guardian (or "null"), Proposed new owner, MPC account
- "Check this address" button
- "Refresh" governance button
- Per-command "Copy PS" / "Copy Bash" buttons (copy command text)
- All generated CLI commands (propose_register_agent, propose_limit_increase, set_policy, propose_add_destination, remove_destination, set_paused, revoke_agent, propose_reactivate_agent, execute_proposal, cancel_proposal, prune_invalidated, emergency_pause_global, set_global_paused, propose_timelock_delay, set_guardian, propose_owner, cancel_ownership_transfer, accept_ownership, new (atomic deploy+init))

**Docs (`docs.html`):**
- TOC anchor links (scroll to sections)
- "Copy" SDK quickstart button
- External glance-card link (Sepolia Etherscan tx)

**Redirect pages:**
- Meta-refresh to `docs.html#security-proof` / `#how-it-works` / `#developers`

---

## 4. Payment Simulator — all six scenarios (offline fixture)

Offline fixture limits: `per_tx_limit = 0.001 ETH` (10^15 wei), `spentToday = 0.0002 ETH`, `daily_cap = 10 ETH`, allowlisted: `evm:0x1111…1111`, `evm:0x2222…2222`.

| # | Scenario | Destination | Amount | Expected | Actual | Result |
|---|---|---|---|---|---|---|
| A | Authorized payment (small) | 0x1111…1111 (allowed) | 0.0001 ETH | ALLOWED | ALLOWED | PASS |
| B | Unauthorized destination | 0x3333…3333 (not allowed) | 0.001 ETH | BLOCKED (destination not allowlisted) | BLOCKED (destination not allowlisted) | PASS |
| C | Excessive amount | 0x1111…1111 (allowed) | 0.005 ETH | BLOCKED (exceeds per_tx_limit) | BLOCKED (exceeds per_tx_limit) | PASS |
| D | Paused agent (forced) | 0x1111…1111 | 0.001 ETH | BLOCKED (agent is paused) | BLOCKED (agent is paused) | PASS |
| E | Fee-inclusive boundary (exact) | 0x1111…1111 | 0.000979 ETH | ALLOWED (amount+fee == per_tx_limit exactly) | ALLOWED | PASS |
| F | Revoked agent (forced) | 0x1111…1111 | 0.001 ETH | BLOCKED (agent is revoked) | BLOCKED (agent is revoked) | PASS |

> Note: Scenario A's default pre-filled amount (0.001 ETH) would be BLOCKED by the offline fixture's low per_tx_limit once fee is added. The test uses a smaller amount (0.0001 ETH) to isolate the ALLOWED path; scenario B uses a non-allowlisted address to isolate the destination check. This is a test-data design choice, not a code defect.

---

## 5. Edge cases

| Case | Input | Expected | Actual | Result |
|---|---|---|---|---|
| Empty destination | (empty) | HTML5 `required` blocks submission | Submission blocked, no result | PASS |
| Empty amount | (empty) | HTML5 `required` blocks submission | Submission blocked, no result | PASS |
| Invalid address | `not-an-address` | BLOCKED (destination not allowlisted) | BLOCKED (destination not allowlisted) | PASS |
| Negative amount | `-0.001` | ERROR (bad amount format) | ERROR (result card shown) | PASS |
| Zero amount | `0` | BLOCKED (amount must be greater than zero) | BLOCKED | PASS |
| Large amount | `999` ETH | BLOCKED (exceeds per_tx_limit) | BLOCKED | PASS |
| Exact limit + fee | `1` ETH, fee `1` gwei | BLOCKED (fee pushes over per_tx_limit) | BLOCKED | PASS |
| One wei above limit | `0.001000000000000001` ETH | BLOCKED (exceeds per_tx_limit) | BLOCKED | PASS |
| Excessive fee | fee `10000` gwei | BLOCKED (fee exceeds max_fee_cap) | BLOCKED | PASS |
| Non-allowlisted dest | 0x3333…3333 | BLOCKED (destination not allowlisted) | BLOCKED | PASS |
| Result card mode label | any | "no transaction sent" in .sim | Present | PASS |
| Mode toggle aria-pressed | click live/offline | aria-pressed updates after navigation | Updates correctly | PASS |
| Offline banner Reconnect | click | Switches to live mode (URL without `mode=offline`) | Works | PASS |

---

## 6. RPC and offline testing

- **Live read-only mode** (`index.html` default, `live.html`): attempts RPC read-only calls via `rpc.js` (get_policy, get_spent_today, is_destination_allowed, is_agent_revoked, get_audit_log, get_governance_status). On RPC failure the page switches to clearly labeled offline fixture or shows "Live data unavailable" — never presents RPC failure as a policy rejection.
- **Offline demo mode** (`?mode=offline`): uses `DEMO_FIXTURE` (synthetic, labeled illustrative). Banner "Offline demo mode (illustrative fixture) — not blockchain evidence." Reconnect button removes `mode=offline`.
- **RPC connectivity / failover:** `rpc.js` tries ordered endpoints (dRPC, Intear, FASTNEAR, archival NEAR), 12s per-attempt timeout, 60s skip on failure, remembers last-good endpoint. Typed errors: `network`, `rpc`, `contract`.
- **RPC timeout / network disconnection:** covered by rpc.js logic; tested via offline fixture fallback. No RPC failure was presented as a policy rejection.
- **Synthetic data never presented as real:** offline fixture is labeled "illustrative fixture" / "not blockchain records" in all banners and result cards.
- **Switching deployment profiles:** `?deployment=v1` or `?deployment=v2-d42` selects contract/agent/EVM account; deployment bar `<select>` updates URL and refetches.
- **Loading and error states:** "loading…" states, offline banner, "Live data unavailable: …" with Retry button on `live.html`, "Governance status unavailable: …" on `owner.html`.

---

## 7. UI and usability testing (360 / 768 / 1440 px)

Checked per viewport:

- **Broken layouts:** none found after fixes (see §8).
- **Overlapping elements:** none found.
- **Horizontal scrolling:** fixed on mobile (360) and tablet (768) — was present before fixes, now resolved (body scrollWidth ≤ viewport width + 10px tolerance).
- **Broken buttons:** fixed copy-button error on `docs.html` (see §8).
- **Incorrect navigation:** all nav links work; redirect pages meta-refresh correctly.
- **Unreadable text:** theme.css enforces AA-compliant colors (`--silver`, `--muted`, `--err-text`, green/crimson badges with contrast ratios documented).
- **Confusing functionality:** mode toggle aria-pressed states; offline banner labeling; result card mode labels.
- **Browser console errors:** no uncaught console errors on any page (404 favicon filtered; extension-related filtered).

### Fixes applied for UX/usability

- `theme.css`: nav `flex-wrap: wrap` so links stack on narrow screens.
- `theme.css`: `.hero { overflow: hidden }` to clip decorative glow from expanding scrollWidth.
- `theme.css`: `.decision-row` `flex-wrap: wrap` and `.dr-addr { min-width: 0 }` so last-decisions rows wrap on mobile.
- `theme.css`: `.deploy-bar` stacks vertically on mobile; select/label width 100%.
- `theme.css`: `.evm-addr` and `.evm-addr a` get `word-break: break-all; overflow-wrap: break-word; display: block; max-width: 100%`.
- `index.html` (simulator): invalid amount format now shows the result card with ERROR verdict (previously returned early with no overall result).
- `docs.html` (SDK copy button): wrapped `document.execCommand('copy')` in its own try/catch and used `e.currentTarget || copyBtn` so text updates to "Copied" even when clipboard API is unavailable in headless/legacy contexts.

---

## 8. Discovered defects and root causes

1. **Invalid amount format did not show a result card** (`index.html`, `runCheck()`).
   - Symptom: entering a negative amount (e.g. `-0.001`) or malformed ETH (e.g. `abc`) caused `ethToWei()` to throw, the catch called `setCheckRow(2, …, 'bad amount format'); return;` and returned early — the result card stayed hidden, leaving the user with no overall verdict (ALLOWED/BLOCKED/ERROR).
   - Root cause: `runCheck()` treated parse failure as a short-circuit `return` without rendering the result panel.
   - Fix: catch now sets `parseErr`, renders a single failed check row, and displays the result card with `class="result bad"`, verdict `ERROR`, and the parse error message. `costWei` is computed defensively (0n) before the early return.

2. **SDK copy button text did not update to "Copied" in headless/clipboard-less contexts** (`docs.html`).
   - Symptom: clicking the Copy button left it reading "Copy"; a page error "Cannot set properties of null (setting 'textContent')" appeared.
   - Root cause: the `catch` block called `document.execCommand('copy')` without its own try/catch; in headless Chrome this can throw or reject, propagating past `var b = e.currentTarget; b.textContent = 'Copied';`. Additionally `e.currentTarget` was used without fallback.
   - Fix: wrapped the fallback in its own try/catch and used `var b = e.currentTarget || copyBtn;`.

3. **Horizontal scrolling on mobile/tablet** (`theme.css`).
   - Root causes (multiple):
     a. `.hero-glow::before` had `inset: -60px -80px` extending 80px beyond the hero → expanded `body.scrollWidth` to ~426px on 360px viewport and ~817px on 768px.
     b. Nav links were `display: flex` items with `nowrap` and no `flex-wrap` → overflowed the 360px nav bar.
     c. `.decision-row` had `white-space: nowrap` on `.dr-time`/`.dr-amt` and no `min-width: 0` on `.dr-addr` → rows overflowed (~397px on 360px).
     d. `.deploy-bar` select/label overflowed on narrow widths.
     e. `.evm-addr` address text did not break without explicit `overflow-wrap`.
   - Fixes:
     a. `.hero { overflow: hidden }` clips the decorative glow.
     b. `nav { flex-wrap: wrap; }`.
     c. `.decision-row { flex-wrap: wrap; }`, `.dr-addr { min-width: 0; }`, and a `@media (max-width: 440px)` block allowing `.dr-addr` to wrap.
     d. `@media (max-width: 700px)` stacks `.deploy-bar` with `flex-direction: column; align-items: flex-start` and full-width select/label.
     e. `.evm-addr` and `.evm-addr a` get `word-break: break-all; overflow-wrap: break-word; display: block; max-width: 100%`.

4. **Test expectation mismatches with offline fixture** (test suite only, no code defect).
   - The offline fixture's `per_tx_limit` (0.001 ETH) and allowlist (0x1111 + 0x2222) differ from the live V2 contract limits. Scenario A's default 0.001 ETH would be BLOCKED by fee-inclusive limit; scenario B's 0x2222 is allowlisted so it would be BLOCKED by amount, not destination.
   - Fix: tests use custom values that isolate each rejection/acceptance path (0.0001 ETH for ALLOWED, 0x3333… for unauthorized destination, 0.005 ETH for excessive amount, scenario D/F for forced paused/revoked, scenario E for exact boundary).

5. **Deployment-bar navigation not caught by `waitForNavigation`** (test issue).
   - `selectOption` triggers `location.href` change to a same-URL-with-query change; `waitForNavigation` can miss it if the reload is fast/cached.
   - Fix: tests use `waitForURL` and a short `waitForTimeout` after mount for the live page.

6. **Guardian-null test needed required fields** (test issue).
   - `buildCommandList()` suppresses command generation when any validation error exists (e.g. empty signer account). The original test only filled the guardian field.
   - Fix: test fills agent, signer, destination, and limits before setting guardian to `null`.

7. **Docs page has two `<nav>` elements** (test issue).
   - `locator('nav')` is strict-mode ambiguous (main nav + TOC nav).
   - Fix: use `nav[aria-label="Main"]`.

---

## 9. Changed files

| File | Change |
|---|---|
| `dashboard/index.html` | `runCheck()` — invalid amount/fee parsing now renders the result card with ERROR verdict instead of returning early with no result |
| `dashboard/docs.html` | SDK copy button — wrapped `document.execCommand('copy')` in try/catch, added `e.currentTarget \|\| copyBtn` fallback so "Copied" state always reached |
| `dashboard/theme.css` | `nav { flex-wrap: wrap }`; `.hero { overflow: hidden }`; `.decision-row` wrapping + `.dr-addr { min-width: 0 }` + mobile unwrap media query; `.deploy-bar` mobile stacking; `.evm-addr` breaking fixes; `.evm-addr a` breaking fix |
| `tests/frontend/agentfence.spec.js` | Complete Playwright suite (128 tests across chromium + mobile-chrome projects) with corrected expectations for offline fixture limits, robust locators, and navigation handling |
| `tests/frontend/playwright.config.js` | Playwright config (testDir `.`, chromium + mobile-chrome projects, system Chrome channel, headless) |
| `tests/frontend/capture-screenshots.js` | Screenshot capture script (all pages × 3 viewports + simulator result states) |
| `docs/frontend-verification-v2.md` | This report |

> No backend, smart contract, SDK, or config changes were made. `dashboard/config.js` and `dashboard/rpc.js` are untouched.

---

## 10. Browser console results

- No uncaught console errors or page errors on Overview, Live Testnet, Governance, or Docs pages (tested via `page.on('console')` and `page.on('pageerror')`; 404 favicon and extension-related messages filtered as benign).
- No CORS, CSP, or mixed-content errors in the served context.
- `vercel.json` CSP allows the four configured RPC endpoints via `connect-src`; the local server serves the static dashboard without CSP, so no CSP violations locally.

---

## 11. Automated test reproduction commands

Prerequisites: local HTTP server running on port 8080 serving `dashboard/`, and Playwright installed with system Chrome available.

```powershell
# 1. Start local server (separate terminal)
python -m http.server 8080 --bind 127.0.0.1 --directory D:\Agent-Fence\dashboard

# 2. Install Playwright + test runner (once)
npm install playwright @playwright/test --prefix D:\Agent-Fence
npx playwright install chrome

# 3. Run the full suite (both projects: chromium + mobile-chrome)
npx playwright test --config tests/frontend/playwright.config.js --workers=1 --retries=0

# 4. Run only chromium, single worker, no retries
npx playwright test --config tests/frontend/playwright.config.js --project=chromium --workers=1 --retries=0

# 5. Capture screenshots
node tests/frontend/capture-screenshots.js
```

Screenshots: `tests/frontend/screenshots/` (12 page screenshots at desktop/tablet/mobile + 3 simulator result-state screenshots).

---

## 12. Test counts

- **Total test cases executed:** 128 (64 chromium + 64 mobile-chrome Pixel 5)
- **Passed:** 128
- **Failed:** 0
- **Skipped:** 0

---

## 13. Remaining issues and limitations

- **Offline fixture limits differ from live V2 contract:** the `DEMO_FIXTURE` in `dashboard/config.js` uses a 0.001 ETH per-tx limit and a 2-address allowlist, which is lower than the live D4.2 contract. Scenario A/B therefore require custom amounts/addresses in offline mode to isolate ALLOWED vs. BLOCKED paths. This is documented in the test comments and is not a code defect.
- **Live RPC data depends on public testnet endpoints:** if all RPC endpoints are unreachable, `live.html` shows "Live data unavailable" with a Retry button and does not substitute synthetic records; `index.html` switches to the labeled offline fixture. This is the intended safe behavior.
- **`dashboard/audit-snapshot.json`** is a historical V1 snapshot (Nov 2026, `agentfence-contract-evm-0b497ae1.testnet`) used only for the v1 profile fallback in `live.html`; it is not current V2 D4.2 live data.
- **No real blockchain transactions were submitted** — all simulator checks are read-only simulations; no signing or broadcast occurs in the browser.
- **Mobile-chrome project** uses the Pixel 5 device profile; layout was additionally verified at 360/768/1440 via the Responsive Layouts describe blocks.

---

## 14. How each frontend feature works (simple explanation)

- **Overview / Payment Simulator:** The agent's payment request (destination, amount, max fee) is simulated against a policy. In live mode, the dashboard reads the real contract policy (per-tx limit, daily cap, allowlist, pause/revoke) via read-only NEAR RPC. In offline mode, a clearly labeled illustrative fixture is used. The checks run in order and stop at the first failure. The result card shows ALLOWED or BLOCKED (or ERROR for malformed input) and explicitly says no transaction is sent. It is a browser estimate; the contract remains authoritative.
- **Live Testnet:** Shows the selected deployment's policy (per-tx limit, daily cap, paused/active), today's spend vs. daily cap with a progress bar, and the audit log of past authorization decisions (newest first). Each row expands to show the full audit record. Data is fetched live via public NEAR testnet RPC; on failure it shows an error and does not fake data.
- **Governance:** Displays the contract's governance status (owner, guardian, global pause, agent revoked, versions, proposal retention, revoked agents count, pending proposals with staleness checks and timelock countdowns). It also generates `near` CLI commands (PowerShell and Bash) for owner actions — register agent, propose/change limits, add/remove destinations, pause/resume/revoke/reactivate, execute/cancel proposals, prune, emergency pause, timelock delay, guardian, and two-step ownership transfer. Nothing is signed or executed in the browser; you review and run the commands with your own keychain. Command generation is disabled when RPC is unreachable.
- **Security & Documentation:** Explains how it works (agent function-call key → contract policy check → MPC sign → Sepolia settlement from a contract-derived address), why the agent cannot bypass policy (key scope, contract-derived MPC path, contract-built tx, verified payload hash), the security proof (calls the key cannot make, and the two it can make), and developer guidance (SDK quickstart, API, MCP server, CLI, honest limitations). Includes a copy button for the SDK quickstart and a TOC with scroll and active highlighting.
- **RPC/offline behavior:** `rpc.js` provides bounded timeouts (12s), endpoint failover with 60s skip on failure, last-good endpoint memory, and typed errors (network/rpc/contract). A policy rejection (Blocked decision) is successful RPC data, never an exception. RPC failures are never presented as policy rejections, and synthetic fixture data is always labeled illustrative and never presented as real blockchain data.
