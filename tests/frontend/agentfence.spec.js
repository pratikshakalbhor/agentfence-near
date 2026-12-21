// AgentFence V2 — Complete Frontend Test Suite
// Runs against the locally served dashboard at http://127.0.0.1:8080
// Usage: npx playwright test --config tests/frontend/playwright.config.js

const { test, expect } = require('@playwright/test');

const BASE = 'http://127.0.0.1:8080';

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

test.describe('AgentFence Dashboard — All Pages Load & Navigate', () => {
  const pages = [
    { name: 'Overview', path: 'index.html' },
    { name: 'Live Testnet', path: 'live.html' },
    { name: 'Governance', path: 'owner.html' },
    { name: 'Security & Documentation', path: 'docs.html' },
  ];

  for (const pg of pages) {
    test(`loads ${pg.name} page`, async ({ page }) => {
      const resp = await page.goto(`${BASE}/${pg.path}`);
      expect(resp.status()).toBe(200);
      await expect(page).toHaveTitle(/AgentFence/);
      await expect(page.locator('nav[aria-label="Main"]')).toBeVisible();
      await expect(page.locator('nav[aria-label="Main"] .nav-brand')).toContainText('AgentFence');
    });
  }

  test('navigation links work across pages', async ({ page }) => {
    await page.goto(`${BASE}/index.html`);
    await page.click('a[href="live.html"]');
    await expect(page).toHaveURL(/.*live\.html/);
    await expect(page.locator('h1')).toContainText('Live testnet');

    await page.click('a[href="owner.html"]');
    await expect(page).toHaveURL(/.*owner\.html/);
    await expect(page.locator('h1')).toContainText('Governance panel');

    await page.click('a[href="docs.html"]');
    await expect(page).toHaveURL(/.*docs\.html/);
    await expect(page.locator('h1')).toContainText('Docs');

    await page.click('a[href="index.html"]');
    await expect(page).toHaveURL(/.*index\.html/);
    await expect(page.locator('h1')).toContainText('The agent asks');
  });

  test('redirect pages redirect to docs', async ({ page }) => {
    await page.goto(`${BASE}/security-proof.html`);
    await expect(page).toHaveURL(/.*docs\.html#security-proof/);

    await page.goto(`${BASE}/how-it-works.html`);
    await expect(page).toHaveURL(/.*docs\.html#how-it-works/);

    await page.goto(`${BASE}/developers.html`);
    await expect(page).toHaveURL(/.*docs\.html#developers/);
  });
});

test.describe('Overview Page — Payment Simulator Controls', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/index.html`);
  });

  test('simulator section and controls are present', async ({ page }) => {
    await expect(page.locator('#simulator')).toBeVisible();
    await expect(page.locator('#mode-live')).toBeVisible();
    await expect(page.locator('#mode-offline')).toBeVisible();
    for (const s of ['A','B','C','D','E','F']) {
      await expect(page.locator(`[data-scenario="${s}"]`)).toBeVisible();
    }
    await expect(page.locator('#f-destination')).toBeVisible();
    await expect(page.locator('#f-amount')).toBeVisible();
    await expect(page.locator('#f-fee')).toBeVisible();
    await expect(page.locator('#btn-run')).toBeVisible();
    await expect(page.locator('#result')).toBeHidden();
  });

  test('scenario buttons fill form and set aria-pressed', async ({ page }) => {
    await page.click('[data-scenario="A"]');
    await expect(page.locator('#f-destination')).toHaveValue('0x1111111111111111111111111111111111111111');
    await expect(page.locator('#f-amount')).toHaveValue('0.001');
    await expect(page.locator('[data-scenario="A"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-scenario="B"]')).toHaveAttribute('aria-pressed', 'false');

    await page.click('[data-scenario="B"]');
    await expect(page.locator('#f-destination')).toHaveValue('0x2222222222222222222222222222222222222222');
    await expect(page.locator('#f-amount')).toHaveValue('0.05');

    await page.click('[data-scenario="C"]');
    await expect(page.locator('#f-amount')).toHaveValue('5');

    await page.click('[data-scenario="D"]');
    await expect(page.locator('#f-amount')).toHaveValue('0.001');

    await page.click('[data-scenario="E"]');
    await expect(page.locator('#f-amount')).toHaveValue('0.000979');

    await page.click('[data-scenario="F"]');
    await expect(page.locator('#f-amount')).toHaveValue('0.001');
  });

  test('copy scenario E fills fee-inclusive boundary amount', async ({ page }) => {
    await page.click('[data-scenario="E"]');
    await expect(page.locator('#f-amount')).toHaveValue('0.000979');
    await expect(page.locator('#f-fee')).toHaveValue('1');
  });
});

test.describe('Payment Simulator — Scenarios (offline fixture)', () => {
  // Offline fixture limits: per_tx_limit = 0.001 ETH (10^15 wei),
  // spentToday = 0.0002 ETH, daily_cap = 10 ETH.
  // Allowlist: evm:0x1111...1111, evm:0x2222...2222

  const run = async (page, dest, amount, fee) => {
    await page.fill('#f-destination', dest);
    await page.fill('#f-amount', amount);
    await page.fill('#f-fee', fee);
    await page.click('#btn-run');
    await page.waitForFunction(() => {
      const r = document.getElementById('result');
      return r && r.style.display === 'block';
    }, { timeout: 10000 });
  };

  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/index.html?mode=offline`);
  });

  test('1. Authorized payment → ALLOWED (small amount within limits)', async ({ page }) => {
    await run(page, '0x1111111111111111111111111111111111111111', '0.0001', '1');
    await expect(page.locator('#result .verdict')).toContainText('ALLOWED');
    await expect(page.locator('#result .sim')).toContainText('no transaction sent');
  });

  test('2. Unauthorized destination → BLOCKED (destination not allowlisted)', async ({ page }) => {
    await run(page, '0x3333333333333333333333333333333333333333', '0.001', '1');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('destination not allowlisted');
  });

  test('3. Excessive amount → BLOCKED (exceeds per_tx_limit)', async ({ page }) => {
    await run(page, '0x1111111111111111111111111111111111111111', '0.005', '1');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('per_tx_limit');
  });

  test('4. Paused agent (scenario D) → BLOCKED (agent is paused)', async ({ page }) => {
    await page.click('[data-scenario="D"]');
    await page.click('#btn-run');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('agent is paused');
  });

  test('5. Fee-inclusive boundary (scenario E) → ALLOWED (amount+fee == limit exactly)', async ({ page }) => {
    await page.click('[data-scenario="E"]');
    await page.click('#btn-run');
    await expect(page.locator('#result .verdict')).toContainText('ALLOWED');
  });

  test('6. Revoked agent (scenario F) → BLOCKED (agent is revoked)', async ({ page }) => {
    await page.click('[data-scenario="F"]');
    await page.click('#btn-run');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('agent is revoked');
  });

  test('Excessive fee → BLOCKED (fee exceeds max_fee_cap)', async ({ page }) => {
    await run(page, '0x1111111111111111111111111111111111111111', '0.001', '10000');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('max_fee_cap');
  });

  test('Zero amount → BLOCKED (amount must be greater than zero)', async ({ page }) => {
    await run(page, '0x1111111111111111111111111111111111111111', '0', '1');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('greater than zero');
  });

  test('Negative amount → ERROR (bad amount format, result card shown)', async ({ page }) => {
    await run(page, '0x1111111111111111111111111111111111111111', '-0.001', '1');
    await expect(page.locator('#result .verdict')).toContainText('ERROR');
  });

  test('Invalid address → BLOCKED (destination not allowlisted)', async ({ page }) => {
    await run(page, 'not-an-address', '0.001', '1');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('destination not allowlisted');
  });

  test('One wei above per_tx_limit → BLOCKED', async ({ page }) => {
    // per_tx_limit = 0.001 ETH = 10^15 wei. Amount 0.001000000000000001 ETH > limit
    await run(page, '0x1111111111111111111111111111111111111111', '0.001000000000000001', '0');
    await expect(page.locator('#result .verdict')).toContainText('BLOCKED');
    await expect(page.locator('#result .muted')).toContainText('per_tx_limit');
  });

  test('Empty destination → HTML5 required blocks submission', async ({ page }) => {
    await page.fill('#f-destination', '');
    await page.fill('#f-amount', '0.001');
    await page.fill('#f-fee', '1');
    await page.click('#btn-run');
    await expect(page.locator('#result')).toBeHidden();
  });

  test('Empty amount → HTML5 required blocks submission', async ({ page }) => {
    await page.fill('#f-destination', '0x1111111111111111111111111111111111111111');
    await page.fill('#f-amount', '');
    await page.click('#btn-run');
    await expect(page.locator('#result')).toBeHidden();
  });

  test('Offline banner Reconnect button switches to live mode', async ({ page }) => {
    await expect(page.locator('#offline-banner')).toBeVisible();
    await page.click('#exit-offline');
    await expect(page.locator('#offline-banner')).toBeHidden();
    await expect(page.url()).not.toContain('mode=offline');
  });

  test('Live mode toggle buttons switch URL', async ({ page }) => {
    await page.click('#mode-live');
    await expect(page.url()).not.toContain('mode=offline');
    await page.goto(`${BASE}/index.html?mode=offline`);
    await page.click('#mode-offline');
    await expect(page.url()).toContain('mode=offline');
  });

  test('Mode toggle updates aria-pressed states', async ({ page }) => {
    // Starting in offline mode
    await expect(page.locator('#mode-offline')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#mode-live')).toHaveAttribute('aria-pressed', 'false');
    // Click live mode → navigates to no-mode URL
    await page.click('#mode-live');
    await page.waitForURL('**/index.html');
    await expect(page.locator('#mode-live')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#mode-offline')).toHaveAttribute('aria-pressed', 'false');
  });
});

test.describe('Live Testnet Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/live.html`);
  });

  test('page loads with policy, spend, audit sections', async ({ page }) => {
    await expect(page.locator('#policy-card')).toBeVisible();
    await expect(page.locator('#spent-card')).toBeVisible();
    await expect(page.locator('#audit')).toBeVisible();
    await expect(page.locator('#evm-address')).toBeVisible();
  });

  test('EVM address link points to sepolia etherscan', async ({ page }) => {
    const addr = await page.locator('#evm-address').textContent();
    const href = await page.locator('#evm-link').getAttribute('href');
    expect(href).toContain(addr);
    expect(href).toContain('sepolia.etherscan.io');
  });

  test('Refresh now button is clickable', async ({ page }) => {
    await expect(page.locator('#refresh-now')).toBeVisible();
    await page.click('#refresh-now');
    await expect(page.locator('#refresh-now')).toBeVisible();
  });

  test('audit detail rows toggle on click when data present', async ({ page }) => {
    await delay(3000);
    const mainRows = page.locator('tr.audit-main');
    const count = await mainRows.count();
    if (count > 0) {
      await mainRows.first().click();
      const detail = page.locator('#detail-0');
      await expect(detail).toBeVisible();
      await mainRows.first().click();
      await expect(detail).toBeHidden();
    }
  });

  test('deployment bar switches deployment via URL param', async ({ page }) => {
    const select = page.locator('#deployment-select');
    await expect(select).toBeVisible();
    // Wait for the page to fully load and mount the deployment bar
    await page.waitForTimeout(1000);
    await select.selectOption('v1');
    await page.waitForNavigation({ waitFor: 'commit' });
    await expect(page.url()).toContain('deployment=v1');
    await select.selectOption('v2-d42');
    await page.waitForNavigation({ waitFor: 'commit' });
    await expect(page.url()).toContain('deployment=v2-d42');
  });

  test('open owner panel button navigates', async ({ page }) => {
    await page.click('a[href="/owner"]');
    await expect(page).toHaveURL(/.*owner/);
  });
});

test.describe('Governance (Owner) Panel', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/owner.html`);
  });

  test('page loads with form fields and command generator', async ({ page }) => {
    await expect(page.locator('#owner-panel')).toBeVisible();
    await expect(page.locator('#op-agent')).toBeVisible();
    await expect(page.locator('#op-signer')).toBeVisible();
    await expect(page.locator('#op-destination')).toBeVisible();
    await expect(page.locator('#op-per-tx')).toBeVisible();
    await expect(page.locator('#op-daily-cap')).toBeVisible();
    await expect(page.locator('#op-cmds-container')).toBeVisible();
  });

  test('form inputs generate commands', async ({ page }) => {
    await page.fill('#op-agent', 'my-agent.testnet');
    await page.fill('#op-signer', 'owner.testnet');
    await page.fill('#op-destination', '0x1111111111111111111111111111111111111111');
    await page.fill('#op-per-tx', '0.01');
    await page.fill('#op-daily-cap', '0.05');
    await page.waitForTimeout(300);
    const psCount = await page.locator('.op-cmd pre.ps').count();
    const shCount = await page.locator('.op-cmd pre.sh').count();
    expect(psCount).toBeGreaterThan(0);
    expect(shCount).toBeGreaterThan(0);
  });

  test('copy buttons copy command text', async ({ page }) => {
    await page.fill('#op-agent', 'my-agent.testnet');
    await page.fill('#op-signer', 'owner.testnet');
    await page.fill('#op-destination', '0x1111111111111111111111111111111111111111');
    await page.fill('#op-per-tx', '0.01');
    await page.fill('#op-daily-cap', '0.05');
    await page.waitForTimeout(300);
    const firstCopy = page.locator('.op-cmd button[data-form="ps"]').first();
    await expect(firstCopy).toBeVisible();
    await firstCopy.click();
    await expect(firstCopy).toHaveText('Copied');
  });

  test('invalid address shows inline error', async ({ page }) => {
    await page.fill('#op-destination', 'not-valid');
    await expect(page.locator('#op-dest-error')).toContainText('Invalid address');
    await expect(page.locator('#op-dest-error')).toBeVisible();
  });

  test('invalid ETH limits show inline error', async ({ page }) => {
    await page.fill('#op-per-tx', 'abc');
    await page.fill('#op-daily-cap', '0.05');
    await expect(page.locator('#op-limits-error')).toBeVisible();
    await expect(page.locator('#op-limits-error')).toContainText('Invalid ETH amount');
  });

  test('per-tx above daily cap shows error', async ({ page }) => {
    await page.fill('#op-per-tx', '1');
    await page.fill('#op-daily-cap', '0.5');
    await expect(page.locator('#op-limits-error')).toContainText('Per-tx limit must not exceed daily cap');
  });

  test('prune limit out of range shows error', async ({ page }) => {
    await page.fill('#op-prune-limit', '100');
    await expect(page.locator('.op-warn')).toContainText('between 1 and 32');
  });

  test('timelock delay out of range shows error', async ({ page }) => {
    await page.fill('#op-delay-nanos', '1');
    await expect(page.locator('.op-warn')).toContainText('between');
  });

  test('guardian null generates clear-guardian command', async ({ page }) => {
    // Fill required fields so no validation errors suppress command generation
    await page.fill('#op-agent', 'my-agent.testnet');
    await page.fill('#op-signer', 'owner.testnet');
    await page.fill('#op-destination', '0x1111111111111111111111111111111111111111');
    await page.fill('#op-per-tx', '0.01');
    await page.fill('#op-daily-cap', '0.05');
    await page.fill('#op-guardian', 'null');
    await page.waitForTimeout(300);
    await expect(page.locator('.op-cmd pre.sh').filter({ hasText: 'set_guardian' })).toContainText('null');
  });

  test('governance refresh button is clickable', async ({ page }) => {
    await expect(page.locator('#gov-refresh')).toBeVisible();
    await page.click('#gov-refresh');
    await expect(page.locator('#gov-refresh')).toBeVisible();
  });
});

test.describe('Docs / Security & Documentation Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/docs.html`);
  });

  test('page loads all sections', async ({ page }) => {
    await expect(page.locator('#how-it-works')).toBeVisible();
    await expect(page.locator('#bypass')).toBeVisible();
    await expect(page.locator('#security-proof')).toBeVisible();
    await expect(page.locator('#developers')).toBeVisible();
  });

  test('SDK copy button copies code', async ({ page }) => {
    await page.click('#copy-sdk');
    await expect(page.locator('#copy-sdk')).toHaveText('Copied');
  });

  test('TOC links scroll to sections', async ({ page }) => {
    await page.click('a[href="#security-proof"]');
    await expect(page.locator('#security-proof')).toBeVisible();
  });

  test('glance cards link to external resources', async ({ page }) => {
    const link = page.locator('.glance-card').filter({ hasText: 'Real Sepolia tx' });
    await expect(link).toHaveAttribute('href', /etherscan.io/);
  });
});

test.describe('Responsive Layouts', () => {
  const viewports = [
    { name: 'mobile-360', width: 360, height: 800 },
    { name: 'tablet-768', width: 768, height: 1024 },
    { name: 'desktop-1440', width: 1440, height: 900 },
  ];

  for (const vp of viewports) {
    test.describe(vp.name, () => {
      test.use({ viewport: { width: vp.width, height: vp.height } });

      test.beforeEach(async ({ page }) => {
        await page.goto(`${BASE}/index.html`);
        await page.waitForTimeout(1000);
      });

      test('page renders without horizontal scroll', async ({ page }) => {
        const bodyWidth = await page.evaluate(() => document.body.scrollWidth);
        expect(bodyWidth).toBeLessThanOrEqual(vp.width + 10);
      });

      test('nav brand and links visible', async ({ page }) => {
        await expect(page.locator('.nav-brand')).toBeVisible();
        const navLinks = await page.locator('nav a').count();
        expect(navLinks).toBeGreaterThan(0);
      });

      test('simulator form inputs are usable (not overflowing)', async ({ page }) => {
        const dest = page.locator('#f-destination');
        await expect(dest).toBeVisible();
        const box = await dest.boundingBox();
        expect(box.width).toBeGreaterThan(0);
        expect(box.x + box.width).toBeLessThanOrEqual(vp.width + 10);
      });

      test('scenario buttons are all visible', async ({ page }) => {
        await expect(page.locator('[data-scenario="A"]')).toBeVisible();
        await expect(page.locator('[data-scenario="F"]')).toBeVisible();
      });

      test('live page table does not overflow horizontally', async ({ page }) => {
        await page.goto(`${BASE}/live.html`);
        await page.waitForTimeout(2000);
        const bodyWidth = await page.evaluate(() => document.body.scrollWidth);
        expect(bodyWidth).toBeLessThanOrEqual(vp.width + 10);
      });
    });
  }
});

test.describe('Console Errors', () => {
  test('no uncaught console errors on overview page', async ({ page }) => {
    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      errors.push('PAGE ERROR: ' + err.message);
    });
    await page.goto(`${BASE}/index.html`);
    await page.waitForTimeout(4000);
    const relevant = errors.filter((e) =>
      !e.includes('extension') && !e.includes('chrome://') && !e.includes('favicon') &&
      !e.includes('Failed to load resource') && !e.includes('net::ERR') &&
      !e.includes('404')
    );
    expect(relevant).toEqual([]);
  });

  test('no uncaught console errors on live page', async ({ page }) => {
    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      errors.push('PAGE ERROR: ' + err.message);
    });
    await page.goto(`${BASE}/live.html`);
    await page.waitForTimeout(6000);
    const relevant = errors.filter((e) =>
      !e.includes('extension') && !e.includes('chrome://') && !e.includes('favicon') &&
      !e.includes('Failed to load resource') && !e.includes('net::ERR') &&
      !e.includes('404')
    );
    expect(relevant).toEqual([]);
  });

  test('no uncaught console errors on owner page', async ({ page }) => {
    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      errors.push('PAGE ERROR: ' + err.message);
    });
    await page.goto(`${BASE}/owner.html`);
    await page.waitForTimeout(4000);
    const relevant = errors.filter((e) =>
      !e.includes('extension') && !e.includes('chrome://') && !e.includes('favicon') &&
      !e.includes('Failed to load resource') && !e.includes('net::ERR') &&
      !e.includes('404')
    );
    expect(relevant).toEqual([]);
  });

  test('no uncaught console errors on docs page', async ({ page }) => {
    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      errors.push('PAGE ERROR: ' + err.message);
    });
    await page.goto(`${BASE}/docs.html`);
    await page.waitForTimeout(4000);
    const relevant = errors.filter((e) =>
      !e.includes('extension') && !e.includes('chrome://') && !e.includes('favicon') &&
      !e.includes('Failed to load resource') && !e.includes('net::ERR') &&
      !e.includes('404')
    );
    expect(relevant).toEqual([]);
  });
});
