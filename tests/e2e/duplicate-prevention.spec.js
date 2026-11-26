// @ts-check
const { test, expect } = require('@playwright/test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WORKDIR = path.join(__dirname, '..', '..');
const TEST_PORT = 18091;
const TEST_URL = `http://127.0.0.1:${TEST_PORT}`;

test.describe('Duplicate Customer & Prescription Prevention (Isolated SQLite)', () => {
  let srv;
  let tmpDir;

  test.beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-dup-e2e-'));
    for (const f of ['server.js', 'portal.html', 'portal.js', 'index.html', 'package.json']) {
      fs.copyFileSync(path.join(WORKDIR, f), path.join(tmpDir, f));
    }
    const env = {
      ...process.env,
      PORT: String(TEST_PORT),
      HOST: '127.0.0.1',
      NODE_ENV: 'development',
      SUPABASE_URL: '',
      SUPABASE_KEY: '',
      INITIAL_OWNER_USERNAME: 'e2eowner',
      INITIAL_OWNER_PASSWORD: 'TestPassword123!',
    };
    srv = spawn(process.execPath, [path.join(tmpDir, 'server.js')], {
      cwd: tmpDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${TEST_URL}/api/health`);
        if (r.ok) {
          const h = await r.json();
          if (h.database !== 'sqlite') throw new Error('Expected isolated sqlite DB');
          return;
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('Isolated test server failed to start');
  });

  test.afterAll(() => {
    if (srv) srv.kill();
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  async function loginAsOwner(page) {
    await page.goto(`${TEST_URL}/portal.html`, { waitUntil: 'networkidle' });
    await page.fill('#login_user', 'e2eowner');
    await page.fill('#login_pass', 'TestPassword123!');
    await page.click('#loginSubmitBtn');
    await expect(page.locator('#portalMain')).toBeVisible();
  }

  test('5 rapid Save clicks during 800ms lag create strictly 1 customer and 1 prescription', async ({ page, isMobile }) => {
    test.skip(isMobile, 'Run isolated CRUD duplication checks once on desktop-chrome');
    await loginAsOwner(page);

    let customerPostCount = 0;
    let rxPostCount = 0;
    await page.route('**/api/customers', async (route) => {
      if (route.request().method() === 'POST') {
        customerPostCount += 1;
        await new Promise((r) => setTimeout(r, 800));
      }
      await route.continue();
    });
    await page.route('**/api/customers/*/prescriptions', async (route) => {
      if (route.request().method() === 'POST') {
        rxPostCount += 1;
        await new Promise((r) => setTimeout(r, 800));
      }
      await route.continue();
    });

    // 1. Create New Customer with 5 rapid clicks on Save during lag
    await page.click('#newCustomerBtn');
    await expect(page.locator('#customerModal')).toBeVisible();
    await page.fill('#c_name', 'Sita Gurung');
    await page.fill('#c_age', '29');
    await page.fill('#c_mobile', '9800112233');
    await page.fill('#c_address', 'Butwal');

    const saveCustomerBtn = page.locator('#customerForm button[type="submit"]');
    await saveCustomerBtn.click();
    // Button should immediately lock and show Saving…
    await expect(saveCustomerBtn).toBeDisabled();
    await expect(saveCustomerBtn).toHaveText('Saving…');

    // Attempt 4 more rapid forced clicks + Enter spam while in flight
    for (let i = 0; i < 4; i++) {
      await saveCustomerBtn.click({ force: true });
      await page.keyboard.press('Enter');
    }

    // Modal should close and open Rx form automatically
    await expect(page.locator('#customerModal')).toBeHidden();
    await expect(page.locator('#rxModal')).toBeVisible();
    expect(customerPostCount).toBe(1);

    // 2. Save Prescription with 5 rapid clicks during 800ms lag
    await page.fill('#r_doc', 'Dr. Thapa');
    const saveRxBtn = page.locator('#rxForm button[type="submit"]');
    await saveRxBtn.click();
    await expect(saveRxBtn).toBeDisabled();
    await expect(saveRxBtn).toHaveText('Saving…');

    for (let i = 0; i < 4; i++) {
      await saveRxBtn.click({ force: true });
    }

    await expect(page.locator('#rxModal')).toBeHidden();
    expect(rxPostCount).toBe(1);

    // Verify strictly 1 customer and 1 prescription exist in DB
    const list = await page.evaluate(() => fetch('/api/customers').then((r) => r.json()));
    const matches = list.filter((c) => c.name === 'Sita Gurung');
    expect(matches.length).toBe(1);
    expect(matches[0].rx_count).toBe(1);
  });

  test('Family members sharing the same mobile succeed while exact Name+Mobile triggers guardrail', async ({ page, isMobile }) => {
    test.skip(isMobile, 'Run isolated CRUD duplication checks once on desktop-chrome');
    await loginAsOwner(page);

    // Create child sharing the exact same mobile as Sita Gurung (9800112233)
    await page.click('#newCustomerBtn');
    await page.fill('#c_name', 'Aarav Gurung');
    await page.fill('#c_age', '9');
    await page.fill('#c_mobile', '9800112233');
    await page.click('#customerForm button[type="submit"]');
    await expect(page.locator('#customerModal')).toBeHidden();
    await expect(page.locator('#rxModal')).toBeVisible();
    await page.keyboard.press('Escape'); // close auto-opened Rx modal
    await expect(page.locator('#rxModal')).toBeHidden();

    // Attempt exact duplicate Name + Mobile and cancel confirmation dialog
    let dialogMessage = '';
    page.once('dialog', async (dialog) => {
      dialogMessage = dialog.message();
      await dialog.dismiss();
    });
    await page.click('#newCustomerBtn');
    await page.fill('#c_name', 'Sita Gurung');
    await page.fill('#c_mobile', '9800112233');
    await page.click('#customerForm button[type="submit"]');

    expect(dialogMessage).toContain('already exists');
    // Modal stays open because user cancelled
    await expect(page.locator('#customerModal')).toBeVisible();

    const list = await page.evaluate(() => fetch('/api/customers').then((r) => r.json()));
    expect(list.filter((c) => c.name === 'Aarav Gurung').length).toBe(1);
    expect(list.filter((c) => c.name === 'Sita Gurung').length).toBe(1);
  });

  test('5 simultaneous API POSTs with identical X-Idempotency-Key insert strictly 1 DB row', async ({ page, isMobile }) => {
    test.skip(isMobile, 'Run isolated CRUD duplication checks once on desktop-chrome');
    await loginAsOwner(page);

    const results = await page.evaluate(async () => {
      const key = 'e2e-concurrent-idem-key-001';
      const body = JSON.stringify({ name: 'Concurrent Patient', mobile: '9800998877' });
      const resps = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch('/api/customers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': key },
            body,
          }).then(async (r) => ({
            status: r.status,
            replayed: r.headers.get('x-idempotent-replayed'),
            data: await r.json(),
          }))
        )
      );
      return resps;
    });

    expect(results.every((r) => r.status === 201)).toBe(true);
    const uniqueIds = new Set(results.map((r) => r.data.id));
    expect(uniqueIds.size).toBe(1);
    expect(results.filter((r) => r.replayed === 'true').length).toBe(4);
  });
});
