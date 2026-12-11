// Browser regression test for DEV-33 timer bug:
// Navigating from F-09 to C-04 while GET /api/bookings/:id/deposit is still pending must NOT start
// a detached countdown interval after the late GET response arrives.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const log = (...args) => console.log('[deposit-lifecycle-timer]', ...args);
const PASSWORD = 'TestPass!12345';
const secret = randomBytes(32).toString('base64url');
const day0 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const at = (d, hourVn) => new Date(day0 + d * 86400000 + (hourVn - 7) * 3600000).toISOString();

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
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

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  assert.ok(res.ok, `${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

async function actor(role, name) {
  const ident = syntheticIdentity(++actorIdx, { prefix: `timer_${role}` });
  const s = await createVerifiedSession(origin, {
    pool,
    roles: role === 'farmer' ? [] : [role],
    webhook,
    ...ident,
    password: PASSWORD,
    name,
  });
  return { id: s.id, email: s.email, phone: s.phone, token: s.token };
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));

  const farmer = await actor('farmer', 'Nông dân timer');
  const coop = await actor('coop', 'HTX timer');
  const provider = await actor('provider', 'Chủ máy timer');
  const operator = await actor('operator', 'Thợ lái timer');

  const { items: services } = await api('GET', '/api/services?limit=100');
  const serviceId = services.find((s) => s.code === 'harvest-combine').id;
  await api('PUT', '/api/provider/bank-account', {
    token: provider.token,
    body: { bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0000000000', accountHolder: 'Fixture Timer' },
  });
  await api('POST', '/api/machines', { token: provider.token, body: { name: 'Máy timer', type: 'harvester' } });
  const machineId = (await api('GET', '/api/machines', { token: provider.token })).items[0].id;
  const { job } = await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: 'Tuyển thợ timer', locality: 'Xã kiểm thử', capacity: 1, startAt: at(1, 6), endAt: at(30, 18), wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: at(30, 18), lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' },
  });
  const { application } = await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} });
  const { offer } = await api('POST', `/api/applications/${application.id}/offers`, { token: provider.token, body: {} });
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });

  const { field } = await api('POST', '/api/fields', { token: farmer.token, body: { name: 'Thửa timer', locality: 'Xã kiểm thử', areaM2: 10000 } });
  const { booking } = await api('POST', '/api/bookings', {
    token: farmer.token,
    headers: { 'Idempotency-Key': `timer-${randomBytes(6).toString('hex')}` },
    body: { fieldId: field.id, serviceId, startAt: at(14, 8), endAt: at(14, 12) },
  });
  await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
  const pkgId = (await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [booking.id] } })).package.id;
  await api('POST', `/api/packages/${pkgId}/claim`, { token: provider.token, body: { machineId, operatorId: operator.id } });
  await api('POST', `/api/packages/${pkgId}/deposit-call-confirmation`, { token: coop.token, body: {} });
  await api('POST', `/api/bookings/${booking.id}/readiness`, { token: farmer.token, body: { drained: true, mature: true, intakeReady: true } });
  await api('POST', `/api/bookings/${booking.id}/inspections`, { token: coop.token, body: { result: 'PASSED' } });
  await api('POST', `/api/bookings/${booking.id}/vietqr`, { token: farmer.token, body: {} });

  browser = await open({ width: 390, height: 844, mobile: true });
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const realSet = window.setInterval.bind(window);
      const realClear = window.clearInterval.bind(window);
      const active = new Set();
      const audit = window.__intervalAudit = { created: 0, ticks: 0, get activeCount() { return active.size; } };
      window.setInterval = (fn, ms, ...args) => {
        audit.created += 1;
        let id;
        id = realSet(() => {
          audit.ticks += 1;
          return fn(...args);
        }, ms);
        active.add(id);
        return id;
      };
      window.clearInterval = (id) => {
        active.delete(id);
        return realClear(id);
      };
    })();`,
  });

  await browser.go(`${origin}/v2/#/chung/C-01`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', farmer.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/")');

  // 1. Reproduce late GET after switching from F-09 to C-04
  let pausedDepositReq = null;
  browser.on('Fetch.requestPaused', (params) => {
    pausedDepositReq = params.requestId;
  });
  await browser.send('Fetch.enable', {
    patterns: [{ urlPattern: '*/api/bookings/*/deposit', requestStage: 'Request' }],
  });
  await browser.ev('window.__intervalAudit.created = 0; window.__intervalAudit.ticks = 0;');
  await browser.ev(`location.hash = ${JSON.stringify(`#/nong-dan/F-09?id=${booking.id}`)}`);
  for (let i = 0; i < 40 && !pausedDepositReq; i++) await browser.sleep(50);
  assert.ok(pausedDepositReq, 'expected F-09 to request GET /deposit');

  // Switch to C-04 while deposit GET is still in flight
  await browser.hash('#/chung/C-04');
  await browser.waitText('Không tìm thấy trang này');

  // Release the late deposit GET now
  await browser.send('Fetch.continueRequest', { requestId: pausedDepositReq });
  await browser.send('Fetch.disable');
  await browser.sleep(1500);

  const afterLateGet = await browser.ev(`({
    hash: location.hash,
    hasTimerDom: !!document.querySelector('[role=timer]'),
    created: window.__intervalAudit.created,
    ticks: window.__intervalAudit.ticks,
    activeCount: window.__intervalAudit.activeCount,
    h1: document.querySelector('h1')?.textContent,
  })`);
  assert.equal(afterLateGet.hash, '#/chung/C-04');
  assert.equal(afterLateGet.hasTimerDom, false);
  assert.equal(afterLateGet.created, 0, 'late F-09 GET after route exit must not create an interval');
  assert.equal(afterLateGet.ticks, 0, 'late F-09 GET must not run background timer ticks on C-04');
  assert.equal(afterLateGet.activeCount, 0);
  log('PASS late GET after route exit creates zero detached intervals');

  // 2. Staying on F-09 ticks normally, and navigating away to C-04 stops ticks cleanly
  await pool.query("UPDATE dispatch.deposit_holds SET deposit_expires_at = now() + interval '40 seconds' WHERE booking_id = $1", [booking.id]);
  await browser.hash(`#/nong-dan/F-09?id=${booking.id}`);
  await browser.waitFor("document.querySelector('[role=timer]')?.textContent.includes('giây')");
  const t1 = await browser.ev("document.querySelector('[role=timer]').textContent");
  await browser.sleep(1500);
  const t2 = await browser.ev("document.querySelector('[role=timer]').textContent");
  assert.notEqual(t2, t1, 'active F-09 countdown should tick');
  assert.equal(await browser.ev('window.__intervalAudit.activeCount'), 1);

  await browser.hash('#/chung/C-04');
  await browser.waitText('Không tìm thấy trang này');
  const ticksAtExit = await browser.ev('window.__intervalAudit.ticks');
  assert.equal(await browser.ev('window.__intervalAudit.activeCount'), 0);
  await browser.sleep(1300);
  assert.equal(await browser.ev('window.__intervalAudit.ticks'), ticksAtExit, 'timer must stay stopped after leaving F-09');
  log('PASS active F-09 countdown ticks and disposes cleanly on route exit');

  assert.deepEqual(browser.errors, []);
  assert.deepEqual(browser.consoleErrors, []);
  log('PASS deposit-lifecycle-timer');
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
