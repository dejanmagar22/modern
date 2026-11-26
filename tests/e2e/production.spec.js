// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

function loadLocalEnv() {
  const out = {};
  const envPath = path.join(__dirname, '..', '..', '.env');
  if (!fs.existsSync(envPath)) return out;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    out[k] = v;
  }
  return out;
}

const localEnv = loadLocalEnv();
const IS_PROD_URL = (process.env.BASE_URL || 'https://moderneyewear.store').startsWith('https://');

test.describe('1. Infrastructure, SSL & Security Headers', () => {
  test('GET /api/health returns 200 OK with security headers and active DB', async ({ request }) => {
    const res = await request.get('/api/health');
    expect(res.status()).toBe(200);

    const headers = res.headers();
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['referrer-policy']).toBeTruthy();
    expect(headers['permissions-policy']).toBeTruthy();

    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
    if (IS_PROD_URL) {
      expect(body.database).toBe('supabase');
    }
  });

  test('Unauthenticated access to protected staff/patient APIs is strictly blocked (401)', async ({ request }) => {
    const endpoints = [
      { method: 'get', url: '/api/customers' },
      { method: 'get', url: '/api/users' },
      { method: 'get', url: '/api/auth/me' },
    ];
    for (const ep of endpoints) {
      const res = await request[ep.method](ep.url);
      expect(res.status(), `${ep.method.toUpperCase()} ${ep.url} must return 401`).toBe(401);
    }

    const postRes = await request.post('/api/customers', {
      data: { name: 'Unauthorized Probe', mobile: '9800000000' },
    });
    expect(postRes.status(), 'POST /api/customers must return 401').toBe(401);
  });

  test('www.moderneyewear.store redirects cleanly to apex HTTPS domain', async ({ request }) => {
    test.skip(!IS_PROD_URL, 'Only runs against live production domain');
    const res = await request.get('https://www.moderneyewear.store/api/health', { maxRedirects: 5 });
    expect(res.status()).toBe(200);
    expect(res.url()).toContain('https://moderneyewear.store');
  });
});

test.describe('2. Public Homepage & Showcase Readiness', () => {
  test('Homepage loads with zero console errors, zero broken images, and live showcase frames', async ({ page }) => {
    const consoleErrors = [];
    const pageErrors = [];
    const failedResponses = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    const showcasePromise = page.waitForResponse(
      (r) => r.url().includes('/api/showcase') && r.status() === 200
    );

    const response = await page.goto('/', { waitUntil: 'networkidle' });
    expect(response && response.status()).toBe(200);

    const showcaseRes = await showcasePromise;
    const frames = await showcaseRes.json();
    expect(Array.isArray(frames)).toBe(true);
    expect(frames.length).toBeGreaterThan(0);

    // Wait for dynamic hydration of showcase grids
    await expect(page.locator('#sunwearGrid .showcase-card').first()).toBeVisible();
    await expect(page.locator('#opticalGrid .showcase-card').first()).toBeVisible();

    // Verify new Modern Eyewear brand logo loads cleanly
    const logoImg = page.locator('img[src*="assets/logo.jpg"]').first();
    await expect(logoImg).toBeVisible();
    const logoLoaded = await logoImg.evaluate((img) => img.complete && img.naturalWidth > 0);
    expect(logoLoaded, 'Brand logo must be loaded with naturalWidth > 0').toBe(true);

    // Scroll through page so lazy-loaded images trigger and verify ALL images load
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 80));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(800);

    const brokenImages = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('img'))
        .filter((img) => {
          const style = window.getComputedStyle(img);
          return style.display !== 'none' && style.visibility !== 'hidden';
        })
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.getAttribute('src') || img.alt || '(unnamed)');
    });

    expect(brokenImages, `Broken images found: ${brokenImages.join(', ')}`).toEqual([]);
    expect(failedResponses, `Failed HTTP responses: ${failedResponses.join(', ')}`).toEqual([]);
    expect(pageErrors, `Uncaught JS page errors: ${pageErrors.join(' | ')}`).toEqual([]);
    expect(consoleErrors, `Console errors: ${consoleErrors.join(' | ')}`).toEqual([]);
  });

  test('Layout has zero horizontal overflow and mobile navigation works', async ({ page, isMobile }) => {
    await page.goto('/', { waitUntil: 'networkidle' });

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(
      overflow.scrollWidth,
      `Horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`
    ).toBeLessThanOrEqual(overflow.clientWidth + 2);

    if (isMobile) {
      const menuBtn = page.locator('#mobileMenuBtn');
      const mobileMenu = page.locator('#mobileMenu');
      await expect(menuBtn).toBeVisible();
      await expect(mobileMenu).toBeHidden();

      await menuBtn.click();
      await expect(mobileMenu).toBeVisible();

      await menuBtn.click();
      await expect(mobileMenu).toBeHidden();
    }
  });
});

test.describe('3. Staff Clinical Portal (/portal.html) Readiness', () => {
  test('Portal login screen renders cleanly and rejects invalid credentials', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const res = await page.goto('/portal.html', { waitUntil: 'networkidle' });
    expect(res && res.status()).toBe(200);

    await expect(page.locator('#loginScreen')).toBeVisible();
    await expect(page.locator('#portalMain')).toBeHidden();

    // Verify logo on login screen loads
    const portalLogo = page.locator('#loginScreen img[src*="assets/logo.jpg"]').first();
    await expect(portalLogo).toBeVisible();
    expect(await portalLogo.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);

    // Try invalid credentials
    await page.fill('#login_user', 'invalid_probe_user');
    await page.fill('#login_pass', 'WrongPassword123!');
    await page.click('#loginSubmitBtn');

    await expect(page.locator('#loginError')).toBeVisible();
    await expect(page.locator('#portalMain')).toBeHidden();
    expect(pageErrors).toEqual([]);
  });

  test('Authenticated staff login, dashboard load, showcase modal, and clean logout (read-only)', async ({ page, isMobile }) => {
    // Run full login check once on desktop so we don't trigger login rate limits
    test.skip(isMobile, 'Run authenticated login flow once on desktop to avoid rate-limit noise');

    const user = process.env.E2E_STAFF_USER || localEnv.INITIAL_OWNER_USERNAME;
    const pass = process.env.E2E_STAFF_PASS || localEnv.INITIAL_OWNER_PASSWORD;
    test.skip(!user || !pass, 'No staff credentials available in env/.env');

    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/portal.html', { waitUntil: 'networkidle' });
    await page.fill('#login_user', user);
    await page.fill('#login_pass', pass);

    const loginResPromise = page.waitForResponse((r) => r.url().includes('/api/auth/login'));
    await page.click('#loginSubmitBtn');
    const loginRes = await loginResPromise;

    if (loginRes.status() === 401) {
      test.skip(true, 'Owner password in Supabase differs from local .env (set E2E_STAFF_USER/E2E_STAFF_PASS to run)');
    }
    expect(loginRes.status()).toBe(200);

    // Dashboard should now be visible with live customer records loaded from Supabase
    await expect(page.locator('#portalMain')).toBeVisible();
    await expect(page.locator('#loginScreen')).toBeHidden();
    await expect(page.locator('#customerList')).toBeVisible();
    await expect(page.locator('#customerList button').first()).toBeVisible();
    await expect(page.locator('#newCustomerBtn')).toBeVisible();

    // Read-only check: click first customer to confirm Rx detail panel loads cleanly
    await page.locator('#customerList button').first().click();
    await expect(page.locator('#detail')).not.toContainText('Select a customer, or add a new one.');

    // Open Showcase Manager modal (read-only check)
    const showcaseBtn = page.locator('#manageShowcaseBtn');
    if (await showcaseBtn.isVisible()) {
      await showcaseBtn.click();
      await expect(page.locator('#addNewFrameBtn')).toBeVisible();
      await page.keyboard.press('Escape');
    }

    // Clean logout and verify session is cleared
    await page.click('#logoutBtn');
    await expect(page.locator('#loginScreen')).toBeVisible();
    await expect(page.locator('#portalMain')).toBeHidden();
    expect(pageErrors).toEqual([]);
  });
});
