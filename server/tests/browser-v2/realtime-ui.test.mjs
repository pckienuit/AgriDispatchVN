// Browser E2E for DEV-41 SSE notifications: five-role identity isolation, topbar unread badge,
// C-03 live feed, /api/notifications/read, disconnect/reconnect dedupe, logout reset, 1440/390 & dark mode.
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[realtime-ui]', ...args);
const SHOTS = process.env.REALTIME_UI_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-realtime-ui-shots-')));
await mkdir(SHOTS, { recursive: true });
const PASSWORD = 'TestPass!12345';

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const checks = [];
const pageErrors = [];
const consoleErrors = [];
let browser;
let origin;
let webhook;
let actorIdx = 0;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    log('PASS', name);
  } catch (error) {
    const detail = 'actual' in error ? `${JSON.stringify(error.actual)} !== ${JSON.stringify(error.expected)}` : String(error.message).split('\n')[0];
    checks.push({ name, ok: false, error: detail.slice(0, 400) });
    log('FAIL', name, '::', detail.slice(0, 400));
  }
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function actor(role, name) {
  const ident = syntheticIdentity(++actorIdx, { prefix: `rt_${role}` });
  const s = await createVerifiedSession(origin, {
    pool,
    roles: role === 'farmer' ? [] : [role],
    webhook,
    ...ident,
    password: PASSWORD,
    name,
  });
  return { id: s.id, email: s.email, phone: s.phone, name, role, token: s.token };
}

async function assertLayout(label, width) {
  const l = await browser.ev(`(() => {
    const w = document.documentElement.clientWidth;
    const scrollers = '.table-wrap, .leaflet-container, .nav';
    const wide = [...document.querySelectorAll('body *')].filter((e) => {
      if (e.parentElement?.closest(scrollers)) return false;
      const b = e.getBoundingClientRect();
      return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
    }).slice(0, 3).map((e) => e.tagName + '.' + String(e.className).slice(0, 40));
    return { w, sw: document.documentElement.scrollWidth, wide, top: Math.round(document.querySelector('.topbar')?.getBoundingClientRect().height || 0) };
  })()`);
  assert.ok(l.sw <= l.w && l.wide.length === 0, `${label}: overflow ${JSON.stringify(l)}`);
  assert.equal(l.top, width < 761 ? 65 : 70, `${label}: topbar height`);
}

async function installHarnessInPage() {
  await browser.ev(`(async () => {
    if (window.__rtInstalled) return;
    const { createApiClient } = await import('/api.js');
    const { ui } = await import('/v2/kit/ui.js');
    const { parseHash, url } = await import('/v2/app/routes.js');
    const { createNotificationStream, installTopbarHook, renderNotificationsPanel } = await import('/v2/app/notification-stream.js');
    const { registry } = await import('/v2/app/registry.js');
    const apiClient = createApiClient({ useSessionCookie: true });
    let currentUser = null;
    const stream = createNotificationStream({ api: apiClient, baseDelayMs: 50 });
    installTopbarHook(ui, stream, {
      getRoleSlug: () => parseHash(location.hash).role?.slug || 'chung',
      getUser: () => currentUser,
      getCurrentCode: () => parseHash(location.hash).code || null,
    });
    window.__rt = {
      ui,
      stream,
      url,
      registry,
      async syncFromMe() {
        const { data } = await apiClient.request('GET', '/api/me', { auth: true });
        currentUser = data?.user || null;
        await stream.syncAccount(currentUser);
        return currentUser;
      },
      logoutReset() {
        currentUser = null;
        stream.resetAll();
      },
      async mountC03(roleSlug, params = {}) {
        const ctx = {
          code: 'C-03',
          role: { slug: roleSlug },
          params,
          api: apiClient,
          ui,
          h: ui.h,
          user: currentUser,
          built: new Set(registry.keys()),
          url,
          go: (h) => { location.hash = h; },
          rerender: () => window.__rt.mountC03(roleSlug, params),
          stale: () => false,
          toast: ui.toast,
        };
        const panel = await renderNotificationsPanel(ctx, stream);
        const main = document.querySelector('#main .stack') || document.querySelector('#main');
        if (main) main.replaceChildren(panel);
      },
    };
    window.__rtInstalled = true;
  })()`);
}

async function signInAndWire(who, roleSlug, width) {
  if (browser) {
    pageErrors.push(...browser.errors);
    consoleErrors.push(...browser.consoleErrors);
    await browser.close();
  }
  browser = await open({ width, height: width < 760 ? 844 : 900, mobile: width < 760 });
  await browser.go(`${origin}/v2/`);
  await browser.waitFor("location.hash.startsWith('#/chung/C-01')");
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', who.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith('#/${roleSlug}/')`);
  await installHarnessInPage();
  await browser.ev('window.__rt.syncFromMe()');
  // Re-render current screen via hash roundtrip so topbar hook renders .shell-notif into .topbar__in
  await browser.ev(`(async () => { const { render } = await import('/v2/app/main.js'); await render(true); })()`);
  await browser.waitFor('!!document.querySelector(".shell-notif")');
}

const badgeCount = () => browser.ev(`(() => { const b = document.querySelector('.shell-notif .notif-badge'); return b && !b.hidden ? Number(b.textContent) : 0; })()`);

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  log('disposable DB + two-service API ready', { db: db.name });

  const farmer = await actor('farmer', 'Nông dân SSE');
  const provider = await actor('provider', 'Chủ máy SSE');
  const operator = await actor('operator', 'Thợ lái SSE');
  const coop = await actor('coop', 'HTX SSE');
  const admin = await actor('admin', 'Quản trị SSE');
  const requester = await actor('farmer', 'Người xin vai trò SSE');
  const { items: services } = (await api('GET', '/api/services?limit=100')).data;
  const serviceId = services.find((s) => s.code === 'harvest-combine').id;

  // Create prerequisite field, machine, hired operator
  const field = (await api('POST', '/api/fields', {
    token: farmer.token,
    body: { name: 'Ruộng SSE', locality: 'Cần Thơ', areaM2: 12000 },
  })).data.field;
  const machine = (await api('POST', '/api/machines', {
    token: provider.token,
    body: { name: 'Máy gặt SSE', type: 'harvester' },
  })).data.machine;
  const job = (await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: 'Tuyển thợ SSE', locality: 'Cần Thơ', capacity: 1, startAt: '2099-02-01T00:00:00Z', endAt: '2099-02-10T00:00:00Z', wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: '2099-02-10T00:00:00Z', lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' },
  })).data.job;
  const appRes = (await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} })).data.application;
  const offer = (await api('POST', `/api/applications/${appRes.id}/offers`, { token: provider.token, body: {} })).data.offer;
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });

  // 1. Farmer live SSE: BOOKING_REQUESTED + topbar unread badge + C-03 live feed + /api/notifications/read + reconnect dedupe
  let bookingId;
  await signInAndWire(farmer, 'nong-dan', 1440);
  await check('Farmer receives BOOKING_REQUESTED via native EventSource and updates topbar badge', async () => {
    assert.equal(await badgeCount(), 0);
    const created = await api('POST', '/api/bookings', {
      token: farmer.token,
      headers: { 'Idempotency-Key': `rt-bk-${randomBytes(8).toString('hex')}` },
      body: { fieldId: field.id, serviceId, startAt: '2099-02-02T08:00:00Z', endAt: '2099-02-02T12:00:00Z' },
    });
    assert.equal(created.status, 201);
    bookingId = created.data.booking.id;
    await browser.waitFor('(() => { const b = document.querySelector(".shell-notif .notif-badge"); return b && !b.hidden && Number(b.textContent) >= 1; })()', 10000);
    assert.equal(await badgeCount(), 1);
    await assertLayout('farmer-topbar-1440', 1440);

    // Assign coop -> farmer gets COORDINATOR_ASSIGNED (unread=2)
    await api('POST', `/api/bookings/${bookingId}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
    await browser.waitFor('Number(document.querySelector(".shell-notif .notif-badge")?.textContent || 0) === 2', 10000);

    // Open C-03 and mount live panel
    await browser.hash('#/nong-dan/C-03');
    await browser.waitText('Hoạt động gần đây');
    await browser.ev('window.__rt.mountC03("nong-dan")');
    await browser.waitText('Đơn đã gán HTX điều phối');
    assert.equal(await badgeCount(), 2, 'opening C-03 must NOT auto-mark read');

    // Mark single item read -> unread drops to 1
    const firstId = await browser.ev('window.__rt.stream.getState().items[0].id');
    assert.equal(typeof firstId, 'string');
    await browser.click(`[data-notif-id="${firstId}"] button`);
    await browser.waitFor('Number(document.querySelector(".shell-notif .notif-badge")?.textContent || 0) === 1', 8000);

    // Reconnect after forcing close + new event while disconnected -> no duplicate IDs
    await browser.ev('window.__rt.stream.reconnectNow()');
    await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [bookingId] } });
    await browser.waitFor('Number(document.querySelector(".shell-notif .notif-badge")?.textContent || 0) >= 2', 10000);
    const ids = await browser.ev('window.__rt.stream.getState().items.map((x) => x.id)');
    assert.equal(new Set(ids).size, ids.length, 'duplicate notification IDs after reconnect');
    await browser.shot(join(SHOTS, 'c03-farmer-1440.png'));

    // Mark all read -> unread_sync sets badge to 0
    await browser.clickText('Đánh dấu tất cả đã đọc', 'button');
    await browser.waitFor('document.querySelector(".shell-notif .notif-badge")?.hidden === true', 8000);
  });

  await check('C-03 empty state and Dark mode at 390px', async () => {
    await browser.ev('window.__rt.logoutReset()');
    assert.equal(await browser.ev('window.__rt.stream.getState().userId'), null);
    assert.equal(await browser.ev('window.__rt.stream.getState().cursor'), '0');
    await signInAndWire(requester, 'nong-dan', 390);
    await browser.ev('window.__rt.ui.theme.set("dark")');
    await browser.ev('window.__rt.mountC03("nong-dan")');
    await browser.waitText('Chưa có thông báo mới');
    await assertLayout('c03-empty-dark-390', 390);
    await browser.shot(join(SHOTS, 'c03-empty-dark-390.png'));
    await browser.ev('window.__rt.ui.theme.set("light")');
  });

  // 2. Logout resets cursor & clears previous account notifications before Coop signs in
  await check('Logout reset isolates farmer notifications from Coop role', async () => {
    await browser.ev('window.__rt.logoutReset()');
    assert.equal(await browser.ev('window.__rt.stream.getState().userId'), null);
    assert.equal(await browser.ev('window.__rt.stream.getState().cursor'), '0');
    await signInAndWire(coop, 'htx', 1440);
    await browser.waitFor('Number(document.querySelector(".shell-notif .notif-badge")?.textContent || 0) >= 1', 10000);
    const coopTypes = await browser.ev('window.__rt.stream.getState().items.map((x) => x.eventType)');
    assert.ok(coopTypes.includes('COORDINATOR_ASSIGNED') || coopTypes.includes('PACKAGE_OPEN'));
    assert.equal(coopTypes.includes('BOOKING_REQUESTED'), false, 'coop must not receive farmer-only BOOKING_REQUESTED');
    await assertLayout('coop-topbar-1440', 1440);
  });

  // 3. Provider & Operator & Admin role SSE identity checks (plus 390px topbar check)
  const pkgId = (await api('GET', '/api/packages?limit=20', { token: coop.token })).data.items[0].id;
  await api('POST', `/api/packages/${pkgId}/claim`, { token: provider.token, body: { machineId: machine.id, operatorId: operator.id } });

  await signInAndWire(provider, 'chu-may', 390);
  await check('Provider receives PACKAGE_CLAIMED via SSE and 390px topbar fits at 65px', async () => {
    await browser.waitFor('window.__rt.stream.getState().items.some((x) => x.eventType === "PACKAGE_CLAIMED")', 10000);
    assert.equal(await browser.ev('window.__rt.stream.getState().items.some((x) => x.eventType === "BOOKING_REQUESTED")'), false);
    await assertLayout('provider-topbar-390', 390);
    await browser.shot(join(SHOTS, 'provider-topbar-390.png'));
  });

  await signInAndWire(operator, 'tho-lai', 390);
  await check('Operator receives PACKAGE_CLAIMED and SHIFT_STARTED via SSE', async () => {
    await browser.waitFor('window.__rt.stream.getState().items.some((x) => x.eventType === "PACKAGE_CLAIMED")', 10000);
    await api('POST', `/api/bookings/${bookingId}/readiness`, { token: farmer.token, body: { drained: true, mature: true, intakeReady: true } });
    await api('POST', `/api/bookings/${bookingId}/inspections`, { token: coop.token, body: { result: 'PASSED' } });
    await api('POST', `/api/packages/${pkgId}/shifts/start`, { token: operator.token, body: {} });
    await browser.waitFor('window.__rt.stream.getState().items.some((x) => x.eventType === "SHIFT_STARTED")', 10000);
    await assertLayout('operator-topbar-390', 390);
  });

  // Admin role request notification
  const rr = await api('POST', '/api/role-requests', { token: requester.token, body: { role: 'coop' } });
  assert.equal(rr.status, 201);
  await api('POST', `/api/admin/role-requests/${rr.data.request.id}/approve`, { token: admin.token, body: {} });
  await signInAndWire(admin, 'quan-tri', 1440);
  await check('Admin receives ROLE_REQUEST_APPROVED via SSE and excludes farmer-only events', async () => {
    await browser.waitFor('window.__rt.stream.getState().items.some((x) => x.eventType === "ROLE_REQUEST_APPROVED")', 10000);
    assert.equal(await browser.ev('window.__rt.stream.getState().items.some((x) => x.eventType === "SHIFT_STARTED")'), false);
    await browser.ev('window.__rt.mountC03("quan-tri")');
    await browser.waitText('Yêu cầu vai trò đã được duyệt');
    await assertLayout('admin-c03-1440', 1440);
  });

  pageErrors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);
  await check('no uncaught page or console errors across five-role SSE run', async () => {
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })));
      if (webhook) await webhook.close();
      await pool.end();
    } finally {
      await db.drop();
    }
  }
}

const failed = checks.filter((c) => !c.ok);
log(`${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  for (const f of failed) log('FAILED', f.name, '::', f.error);
  process.exitCode = 1;
} else {
  log('PASS realtime-ui five-role SSE & C-03', { shots: SHOTS });
}
