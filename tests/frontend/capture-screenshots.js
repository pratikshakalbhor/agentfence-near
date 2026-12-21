const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const dir = 'D:\\Agent-Fence\\tests\\frontend\\screenshots';

(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await b.newPage();
  await p.setViewportSize({ width: 1440, height: 900 });

  // ALLOWED (scenario E boundary)
  await p.goto('http://127.0.0.1:8080/index.html?mode=offline');
  await p.waitForTimeout(1000);
  await p.click('[data-scenario="E"]');
  await p.click('#btn-run');
  await p.waitForTimeout(1000);
  await p.screenshot({ path: path.join(dir, 'sim-allowed-boundary.png'), fullPage: true });
  console.log('Saved sim-allowed-boundary.png');

  // BLOCKED (unauthorized destination)
  await p.goto('http://127.0.0.1:8080/index.html?mode=offline');
  await p.waitForTimeout(1000);
  await p.fill('#f-destination', '0x3333333333333333333333333333333333333333');
  await p.fill('#f-amount', '0.001');
  await p.fill('#f-fee', '1');
  await p.click('#btn-run');
  await p.waitForTimeout(1000);
  await p.screenshot({ path: path.join(dir, 'sim-blocked-unauthorized.png'), fullPage: true });
  console.log('Saved sim-blocked-unauthorized.png');

  // ERROR (negative amount)
  await p.goto('http://127.0.0.1:8080/index.html?mode=offline');
  await p.waitForTimeout(1000);
  await p.fill('#f-destination', '0x1111111111111111111111111111111111111111');
  await p.fill('#f-amount', '-0.001');
  await p.fill('#f-fee', '1');
  await p.click('#btn-run');
  await p.waitForTimeout(1000);
  await p.screenshot({ path: path.join(dir, 'sim-error-negative.png'), fullPage: true });
  console.log('Saved sim-error-negative.png');

  await b.close();
  process.exit(0);
})();
