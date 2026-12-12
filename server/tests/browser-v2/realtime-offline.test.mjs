// Browser E2E for DEV-41: real network loss on the real app (no in-page harness). The farmer watches C-03, the
// browser goes offline, events are created meanwhile, then the browser comes back: the topbar badge and C-03 must
// match the server with no duplicate items. Logout must close every EventSource. Disposable PostgreSQL
// (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium at 1440 and 390 px.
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

const log = (...args) => console.log('[realtime-offline]', ...args);
const SHOTS = process.env.REALTIME_OFFLINE_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-realtime-offline-shots-')));
await mkdir(SHOTS, { recursive: true });
const PASSWORD = 'TestPass!12345';
// Counts EventSource objects the app creates; injected before any page script, so the app code itself is untouched.
const TRACK_EVENT_SOURCE = `(() => {
  const Native = window.EventSource;
  window.__es = [];
  window.EventSource = class extends Native { constructor(...args) { super(...args); window.__es.push(this); } };
})()`;

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
let browser;
let origin;
let webhook;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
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

async function actor(n, role, name) {
  const s = await createVerifiedSession(origin, { pool, roles: role ? [role] : [], webhook, ...syntheticIdentity(n, { prefix: `off_${role || 'farmer'}` }), password: PASSWORD, name });
  return { id: s.id, email: s.email, token: s.token, name };
}

const setOffline = (offline) => browser.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
const badge = () => browser.ev(`(() => { const b = document.querySelector('.shell-notif .notif-badge'); return b && !b.hidden ? Number(b.textContent) : 0; })()`);
const shownIds = () => browser.ev(`[...document.querySelectorAll('[data-notif-id]')].map((e) => e.dataset.notifId)`);
const openStreams = () => browser.ev('window.__es.filter((e) => e.readyState !== EventSource.CLOSED).length');

async function assertLayout(label, width) {
  const l = await browser.layout();
  assert.ok(l.sw <= l.w && l.wide.length === 0, `${label}: overflow ${JSON.stringify(l)}`);
  assert.equal(Math.round(await browser.ev("document.querySelector('.topbar').getBoundingClientRect().height")), width < 761 ? 65 : 70, `${label}: topbar height`);
}

async function run(width, farmer, coop, field, serviceId) {
  const tag = `${width}px`;
  browser = await open({ width, height: width < 760 ? 844 : 900, mobile: width < 760 });
  await browser.send('Network.enable');
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: TRACK_EVENT_SOURCE });
  await browser.go(`${origin}/v2/#/chung/C-01`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', farmer.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.startsWith('#/nong-dan/')");
  await browser.hash('#/nong-dan/C-03');
  await browser.waitText('Trực tiếp', 10000);
  const before = (await api('GET', '/api/notifications?limit=100', { token: farmer.token })).data;
  assert.equal(await badge(), before.unreadCount, `${tag} badge before`);

  // A live event arrives while online.
  const created = await api('POST', '/api/bookings', {
    token: farmer.token,
    headers: { 'Idempotency-Key': `off-${randomBytes(8).toString('hex')}` },
    body: { fieldId: field.id, serviceId, startAt: '2099-03-02T08:00:00Z', endAt: '2099-03-02T12:00:00Z' },
  });
  assert.equal(created.status, 201, `${tag} booking`);
  const bookingId = created.data.booking.id;
  await browser.waitFor(`Number(document.querySelector('.shell-notif .notif-badge')?.textContent || 0) === ${before.unreadCount + 1}`, 10000);
  const onlineIds = await shownIds();

  // Network drops. Chrome's offline emulation only blocks new requests, so also cut the open SSE socket on the
  // server side; the browser then cannot reconnect until it is back online.
  await setOffline(true);
  servers[1].closeAllConnections();
  await browser.waitText('Ngoại tuyến', 10000);
  const offlineBadge = await badge();
  await api('POST', `/api/bookings/${bookingId}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
  assert.equal((await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [bookingId] } })).status, 201, `${tag} package`);
  await browser.sleep(1500);
  assert.equal(await badge(), offlineBadge, `${tag} badge changed while offline, so the network was not cut`);
  assert.deepEqual(await shownIds(), onlineIds, `${tag} C-03 changed while offline`);
  await assertLayout(`c03-offline-${tag}`, width);
  await browser.shot(join(SHOTS, `c03-offline-${width}.png`));

  // Network returns: badge and list catch up to the server, each notification once.
  await setOffline(false);
  const after = (await api('GET', '/api/notifications?limit=100', { token: farmer.token })).data;
  assert.ok(after.unreadCount > offlineBadge, `${tag} no events were created offline`);
  await browser.waitFor(`Number(document.querySelector('.shell-notif .notif-badge')?.textContent || 0) === ${after.unreadCount}`, 15000);
  await browser.waitFor(`document.querySelectorAll('[data-notif-id]').length === ${after.items.length}`, 15000);
  await browser.waitText('Trực tiếp', 15000);
  assert.equal(await browser.ev("document.getElementById('toasts')?.innerText.includes('Mất kết nối mạng') ?? false"), false, `${tag} offline toast still shown after reconnect`);
  const ids = await shownIds();
  assert.equal(new Set(ids).size, ids.length, `${tag} duplicate notifications after reconnect: ${ids}`);
  assert.deepEqual([...ids].sort(), after.items.map((i) => i.id).sort(), `${tag} C-03 differs from the server after reconnect`);
  assert.ok(await openStreams() <= 1, `${tag} more than one EventSource open after reconnect`);
  await assertLayout(`c03-reconnected-${tag}`, width);
  await browser.shot(join(SHOTS, `c03-reconnected-${width}.png`));

  // Logout from C-02 closes the stream and removes the badge.
  await browser.hash('#/nong-dan/C-02');
  await browser.clickText('Đăng xuất', 'button');
  await browser.waitFor("location.hash.startsWith('#/chung/C-01')");
  await browser.waitFor('window.__es.every((e) => e.readyState === EventSource.CLOSED)', 8000);
  assert.equal(await browser.ev("!!document.querySelector('.shell-notif .notif-badge:not([hidden])')"), false, `${tag} badge left after logout`);
  assert.deepEqual(browser.errors, [], `${tag} page errors`);
  await browser.close();
  browser = undefined;
  log(`PASS ${tag}`, { unread: after.unreadCount, items: ids.length });
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  const { items: services } = (await api('GET', '/api/services?limit=100')).data;
  const serviceId = services.find((s) => s.code === 'harvest-combine').id;
  let n = 0;
  for (const width of [1440, 390]) {
    const farmer = await actor(++n, null, `Nông dân mất mạng ${width}`);
    const coop = await actor(++n, 'coop', `HTX mất mạng ${width}`);
    const field = (await api('POST', '/api/fields', { token: farmer.token, body: { name: 'Ruộng thử mất mạng', locality: 'Cần Thơ', areaM2: 12000 } })).data.field;
    await run(width, farmer, coop, field, serviceId);
  }
  log('PASS realtime offline/reconnect on the real app', { shots: SHOTS });
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })));
      await pool.end();
      await webhook?.close?.();
    } finally {
      await db.drop();
    }
  }
}
