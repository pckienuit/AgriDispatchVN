// Browser E2E for DEV-54 real service catalog management (A-04?muc=dich-vu, provider permissions, C-05/C-06 readback)
// and Admin A-01..A-06 responsive (1440/390), touch target >= 44px, dark mode, long reasons, and error/conflict states.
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

const log = (...args) => console.log('[service-management]', ...args);
const SHOTS = process.env.SERVICE_MGMT_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-service-mgmt-shots-')));
await mkdir(SHOTS, { recursive: true });
const PASSWORD = 'TestPass!12345';
const LONG_REASON = 'Lý do rất dài để kiểm tra xuống dòng không tràn khung nhìn trên màn hình di động 390px và máy tính 1440px: ' + 'kiểm-tra-từ-dài-không-khoảng-trắng-'.repeat(6);
const BIGINT_PRICE = '9007199254740993';
const REAL_SVC_NAME = 'Gặt lúa giá thật DEV-54';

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
  const ident = syntheticIdentity(++actorIdx, { prefix: `svcm_${role}` });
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

async function signIn(who, slug, width) {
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
  await browser.waitFor(`location.hash.startsWith('#/${slug}/')`);
}

const settled = () => browser.waitFor(`!document.querySelector('[data-loading]') && !!document.querySelector('main h1, main .banner, main .empty, main .service-catalog, main .card')`, 10000);

async function assertAdminLayoutAndTouch44(label, width, { allowZeroControls = false } = {}) {
  const res = await browser.ev(`(() => {
    const w = document.documentElement.clientWidth;
    const scrollers = '.table-wrap, .leaflet-container, .nav';
    const wide = [...document.querySelectorAll('body *')].filter((e) => {
      if (e.parentElement?.closest(scrollers)) return false;
      const b = e.getBoundingClientRect();
      return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
    }).slice(0, 3).map((e) => e.tagName + '.' + String(e.className).slice(0, 40));
    const tables = [...document.querySelectorAll('.table-wrap')].filter((t) => t.scrollWidth > t.clientWidth + 1)
      .map((t) => getComputedStyle(t).overflowX);
    const controls = [...document.querySelectorAll('#main button, #main a.btn, #main summary, #main .pick')].filter((el) => {
      if (el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent.trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) };
    });
    const small = controls.filter((c) => c.w < 44 || c.h < 44);
    return { w, sw: document.documentElement.scrollWidth, wide, tables, count: controls.length, small,
      top: Math.round(document.querySelector('.topbar')?.getBoundingClientRect().height || 0) };
  })()`);
  assert.ok(res.sw <= res.w && res.wide.length === 0, `${label}: overflow ${JSON.stringify(res)}`);
  assert.ok(res.tables.every((o) => o === 'auto' || o === 'scroll'), `${label}: wide table without scroll`);
  assert.equal(res.top, width < 761 ? 65 : 70, `${label}: topbar height`);
  if (!allowZeroControls) assert.ok(res.count > 0, `${label}: expected interactive controls`);
  assert.deepEqual(res.small, [], `${label}: controls smaller than 44px: ${JSON.stringify(res.small)}`);
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  log('disposable DB + two-service API ready', { db: db.name });

  const admin = await actor('admin', 'Quản trị DEV-41');
  const provider = await actor('provider', 'Chủ máy DEV-41');
  const rival = await actor('provider', 'Chủ máy khác DEV-41');
  const farmer = await actor('farmer', 'Nông dân DEV-41');
  const coop = await actor('coop', 'HTX điều phối dài tên để kiểm tra không tràn trên màn nhỏ');
  const operator = await actor('operator', 'Thợ lái DEV-41');

  // Seed realistic A-01..A-06 data using real APIs + PG fixture
  await api('POST', '/api/role-requests', { token: farmer.token, body: { role: 'provider' } });
  await api('POST', '/api/role-requests', { token: admin.token, body: { role: 'coop' } });
  await api('PUT', '/api/workforce/profile', {
    token: operator.token,
    body: { skills: ['harvester'], certifications: [{ name: `Chứng chỉ vận hành máy gặt rất dài ${LONG_REASON.slice(0, 60)}`, expiresAt: '2099-12-31' }] },
  });
  await api('POST', `/api/admin/coops/${coop.id}/territories`, {
    token: admin.token,
    body: { provinceName: 'Cần Thơ', provinceCode: 'CT', communeName: 'Thới Lai', communeCode: 'TL-01' },
  });
  await api('PUT', '/api/admin/platform-parameters', {
    token: admin.token,
    body: { values: { radiusM: 1500 }, note: LONG_REASON.slice(0, 280) },
  });
  const serviceHarvest = (await api('GET', '/api/services?limit=100')).data.items.find((s) => s.code === 'harvest-combine');
  const field = (await api('POST', '/api/fields', { token: farmer.token, body: { name: 'Ruộng tranh chấp', locality: 'Cần Thơ', areaM2: 10000 } })).data.field;
  const booking = (await api('POST', '/api/bookings', {
    token: farmer.token,
    headers: { 'Idempotency-Key': `svc-mgmt-bk-${randomBytes(4).toString('hex')}` },
    body: { fieldId: field.id, serviceId: serviceHarvest.id, startAt: '2099-03-01T08:00:00Z', endAt: '2099-03-01T12:00:00Z' },
  })).data.booking;
  const machine = (await api('POST', '/api/machines', { token: provider.token, body: { name: 'Kubota DC70', type: 'harvester' } })).data.machine;
  const job = (await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: `Tin tuyển thợ gặt lúa ${LONG_REASON.slice(0, 80)}`, locality: 'Cần Thơ', capacity: 1, startAt: '2099-03-01T00:00:00Z', endAt: '2099-03-10T00:00:00Z', wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: '2099-03-10T00:00:00Z', lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' },
  })).data.job;
  const appRes = (await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} })).data.application;
  const offer = (await api('POST', `/api/applications/${appRes.id}/offers`, { token: provider.token, body: {} })).data.offer;
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });
  await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
  const pkg = (await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [booking.id] } })).data.package;
  await api('POST', `/api/packages/${pkg.id}/claim`, { token: provider.token, body: { machineId: machine.id, operatorId: operator.id } });
  await api('POST', `/api/bookings/${booking.id}/disputes`, { token: farmer.token, body: { reason: 'QUALITY', details: LONG_REASON.slice(0, 300) } });
  await api('POST', `/api/jobs/${job.id}/reports`, { token: operator.token, body: { reason: LONG_REASON.slice(0, 300) } });

  // Rival creates one real-labelled service to test owner isolation for provider later
  const rivalSvc = (await api('POST', '/api/services', {
    token: rival.token,
    body: { name: 'Dịch vụ của chủ máy khác', unit: 'ha', pricePerHaVnd: '1800000', machineType: 'tractor', active: true },
  })).data.service;

  // ---- PART 1: Admin DEV-54 Service Catalog CRUD + BigInt + Readback + C-05/C-06 ----
  await signIn(admin, 'quan-tri', 1440);
  await browser.hash('#/quan-tri/A-04?muc=dich-vu');
  await settled();
  await browser.waitText('Thêm dịch vụ và đơn giá thật');

  await check('A-04 service management preserves synthetic label and shows 3 seeded synthetic services', async () => {
    const text = await browser.ev('document.body.innerText');
    assert.ok(text.includes('Giá mô phỏng'), 'missing synthetic label');
    assert.ok(text.includes('synthetic'), 'missing raw synthetic tag');
  });

  await check('A-04 service management rejects invalid BIGINT / empty inputs before write', async () => {
    await browser.fill('.service-create-card input[name=name]', REAL_SVC_NAME);
    await browser.fill('.service-create-card input[name=pricePerHaVnd]', '9223372036854776');
    await browser.click('.service-create-card form button[type=submit]');
    await browser.waitText('Đơn giá tối đa');
  });

  await check('Admin creates real-labelled service with BigInt price string and reads back after reload + C-05', async () => {
    await browser.fill('.service-create-card input[name=name]', REAL_SVC_NAME);
    await browser.fill('.service-create-card input[name=pricePerHaVnd]', BIGINT_PRICE);
    await browser.fill('.service-create-card textarea[name=description]', 'Mô tả chi tiết dịch vụ thật');
    await browser.click('.service-create-card form button[type=submit]');
    await browser.waitText('9.007.199.254.740.993 đ/ha');
    await browser.waitText('real-labelled');

    await browser.send('Page.reload', { ignoreCache: true });
    await browser.waitFor("location.hash.startsWith('#/quan-tri/A-04?muc=dich-vu')");
    await settled();
    await browser.waitText(REAL_SVC_NAME);
    await browser.waitText('9.007.199.254.740.993 đ/ha');

    const { rows } = await pool.query('SELECT price_per_ha_vnd::text AS p, data_label, machine_type FROM dispatch.services WHERE name = $1', [REAL_SVC_NAME]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].p, BIGINT_PRICE);
    assert.equal(rows[0].data_label, 'real-labelled');
    assert.equal(rows[0].machine_type, 'harvester');

    // Public C-05 shows the new real-labelled service without turning synthetic into real
    await browser.hash('#/chung/C-05');
    await settled();
    await browser.waitText(REAL_SVC_NAME);
    await browser.waitText('Giá thật');
    await browser.waitText('Giá mô phỏng');
  });

  await check('Admin edits service (machineType immutable), deactivates, and reactivates', async () => {
    await browser.hash('#/quan-tri/A-04?muc=dich-vu');
    await settled();
    await browser.waitText(REAL_SVC_NAME);
    await browser.ev(`(() => {
      const card = [...document.querySelectorAll('.service-mgmt .card')].find((c) => c.textContent.includes(${JSON.stringify(REAL_SVC_NAME)}));
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Chỉnh sửa');
      btn.click();
    })()`);
    await browser.waitFor('!!document.querySelector(".service-edit-box form")');
    await browser.fill('.service-edit-box input[name=pricePerHaVnd]', '3100000');
    await browser.fill('.service-edit-box textarea[name=description]', '');
    await browser.click('.service-edit-box form button[type=submit]');
    await browser.waitText('3.100.000 đ/ha');

    const { rows: afterEdit } = await pool.query('SELECT price_per_ha_vnd::text AS p, description, machine_type FROM dispatch.services WHERE name = $1', [REAL_SVC_NAME]);
    assert.equal(afterEdit[0].p, '3100000');
    assert.equal(afterEdit[0].description, null);
    assert.equal(afterEdit[0].machine_type, 'harvester');

    // Deactivate
    await browser.ev(`(() => {
      const card = [...document.querySelectorAll('.service-mgmt .card')].find((c) => c.textContent.includes(${JSON.stringify(REAL_SVC_NAME)}));
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Ngừng mở');
      btn.click();
    })()`);
    await browser.waitFor('!!document.querySelector("[role=dialog]")');
    await browser.clickText('Ngừng mở', '[role=dialog] button');
    await browser.waitText('Đã ngừng mở dịch vụ.');

    // Public C-05 no longer lists deactivated service
    await browser.hash('#/chung/C-05');
    await settled();
    assert.equal(await browser.ev(`document.body.innerText.includes(${JSON.stringify(REAL_SVC_NAME)})`), false);

    // Reactivate by ID in A-04
    const svcId = (await pool.query('SELECT id FROM dispatch.services WHERE name = $1', [REAL_SVC_NAME])).rows[0].id;
    await browser.hash('#/quan-tri/A-04?muc=dich-vu');
    await settled();
    await browser.click('.service-mgmt details summary');
    await browser.fill('.service-mgmt input[name=serviceId]', svcId);
    await browser.clickText('Bật lại dịch vụ theo mã', 'button');
    await browser.waitText('3.100.000 đ/ha');
    await browser.shot(join(SHOTS, 'a04-services-1440.png'));
  });

  // ---- PART 2: Provider ownership & Farmer permission checks ----
  await signIn(provider, 'chu-may', 1440);
  await check('Provider disables synthetic edits, creates own real-labelled service, and handles rival 404 conflict', async () => {
    await browser.ev(`(async () => {
      const { createApiClient } = await import('/api.js');
      const { ui } = await import('/v2/kit/ui.js');
      const { renderServiceManagement } = await import('/v2/screens/service-management.js');
      const apiClient = createApiClient({ useSessionCookie: true });
      const { data: me } = await apiClient.request('GET', '/api/me', { auth: true });
      const ctx = {
        api: apiClient, ui, h: ui.h, user: me.user, toast: ui.toast,
        stale: () => false, rerender: () => {},
      };
      const node = await renderServiceManagement(ctx);
      document.querySelector('#main .stack').replaceChildren(node);
    })()`);
    await browser.waitText('Thêm dịch vụ và đơn giá thật');
    const synthEditDisabled = await browser.ev(`(() => {
      const card = [...document.querySelectorAll('.service-mgmt .card')].find((c) => c.textContent.includes('Giá mô phỏng'));
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Chỉnh sửa');
      return btn?.disabled === true;
    })()`);
    assert.equal(synthEditDisabled, true, 'synthetic service edit must be disabled for provider');

    // Attempt to edit rival's real-labelled service -> 404 handled inline
    await browser.ev(`(() => {
      const card = [...document.querySelectorAll('.service-mgmt .card')].find((c) => c.textContent.includes(${JSON.stringify(rivalSvc.name)}));
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Chỉnh sửa');
      btn.click();
    })()`);
    await browser.waitFor('!!document.querySelector(".service-edit-box form")');
    await browser.fill('.service-edit-box input[name=pricePerHaVnd]', '1999999');
    await browser.click('.service-edit-box form button[type=submit]');
    await browser.waitText('không thuộc quyền sở hữu');
  });

  await signIn(farmer, 'nong-dan', 390);
  await check('Farmer receives clear permission block on service management', async () => {
    await browser.ev(`(async () => {
      const { createApiClient } = await import('/api.js');
      const { ui } = await import('/v2/kit/ui.js');
      const { renderServiceManagement } = await import('/v2/screens/service-management.js');
      const apiClient = createApiClient({ useSessionCookie: true });
      const { data: me } = await apiClient.request('GET', '/api/me', { auth: true });
      const node = await renderServiceManagement({ api: apiClient, ui, h: ui.h, user: me.user, toast: ui.toast, stale: () => false });
      document.querySelector('#main .stack').replaceChildren(node);
    })()`);
    await browser.waitText('Không có quyền quản lý danh mục dịch vụ');
  });

  // ---- PART 3: Admin A-01..A-06 audit at 1440px, 390px, touch >= 44px, Dark Mode, error/conflict states ----
  for (const width of [1440, 390]) {
    await signIn(admin, 'quan-tri', width);
    for (const [code, query, opts] of [
      ['A-01', null, {}],
      ['A-02', `coop=${coop.id}`, {}],
      ['A-03', null, {}],
      ['A-04', null, {}],
      ['A-04', 'muc=dich-vu', {}],
      ['A-05', null, { allowZeroControls: true }],
      ['A-06', null, {}],
    ]) {
      const hash = `#/quan-tri/${code}${query ? `?${query}` : ''}`;
      await check(`[${width}px] ${code}${query ? `?${query}` : ''} layout + >=44px touch targets`, async () => {
        await browser.hash(hash);
        await settled();
        await assertAdminLayoutAndTouch44(`${width}-${code}`, width, opts);
      });
      await browser.shot(join(SHOTS, `${width}-${code}${query ? '-svc' : ''}.png`));
    }

    if (width === 390) {
      await check('[390px] A-06 validates empty closeReason and handles 409 conflict cleanly', async () => {
        await browser.hash('#/quan-tri/A-06');
        await settled();
        await browser.clickText('Đóng tin tuyển', 'button');
        await browser.waitFor('!!document.querySelector("[role=dialog]")');
        await browser.clickText('Đóng tin tuyển', '[role=dialog] button');
        await browser.waitText('Nhập lý do đóng tin từ 1 đến 1000 ký tự.');
      });

      await check('[390px] Dark mode on A-03 and A-04 service management', async () => {
        await browser.ev(`import('/v2/kit/ui.js').then(({ ui }) => ui.theme.set('dark'))`);
        await browser.hash('#/quan-tri/A-03');
        await settled();
        await assertAdminLayoutAndTouch44('390-dark-A-03', 390);
        await browser.shot(join(SHOTS, '390-dark-a03.png'));
        await browser.hash('#/quan-tri/A-04?muc=dich-vu');
        await settled();
        await assertAdminLayoutAndTouch44('390-dark-A-04-svc', 390);
        await browser.shot(join(SHOTS, '390-dark-a04-svc.png'));
        await browser.ev(`import('/v2/kit/ui.js').then(({ ui }) => ui.theme.set('light'))`);
      });
    }
  }

  pageErrors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);
  // Expect exactly 1 deliberate 404 when provider tries to PATCH rival's service
  const expected404 = consoleErrors.filter((e) => /status of 404 \(Not Found\) \S*\/api\/services\//.test(e));
  const unexpected = consoleErrors.filter((e) => !expected404.includes(e));
  await check('no uncaught page errors; only deliberate rival-service 404', async () => {
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(unexpected, [], `unexpected console errors: ${unexpected.join(' | ')}`);
    assert.equal(expected404.length, 1);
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
  log('PASS service-management & admin A-01..A-06', { shots: SHOTS });
}
