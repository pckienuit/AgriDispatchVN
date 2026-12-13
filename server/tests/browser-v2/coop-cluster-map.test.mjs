// Browser check for DEV-23 step 2: HTX sees field centroids on a map (H-02, H-03) and distance cluster suggestions
// from GET /api/coop/cluster-suggestions. Choosing a cluster only ticks bookings; the package is created by hand.
// Errors and offline keep the unsaved selection and offer a retry; an empty or failed answer is never shown as a cluster.
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium at 390 and 1440 px.
// Map tiles are answered inside the browser with a blank PNG. Coordinates are synthetic squares, not surveyed fields.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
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

const log = (...args) => console.log('[coop-cluster-map]', ...args);
const SHOTS = process.env.COOP_MAP_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-coop-map-shots-')));
await mkdir(SHOTS, { recursive: true });

const PASSWORD = 'TestPass!12345';
const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const fmtNum = (n, d = 0) => new Intl.NumberFormat('vi-VN', { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
const square = (lat) => ({ type: 'Polygon', coordinates: [[[105.8, lat], [105.801, lat], [105.801, lat + 0.001], [105.8, lat + 0.001], [105.8, lat]]] });

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const pageErrors = [];
const consoleErrors = [];
const checks = [];
let browser;
let origin;
let tileUrls = [];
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
    const detail = String(error.message).split('\n')[0];
    checks.push({ name, ok: false, error: detail.slice(0, 300) });
    log('FAIL', name, '::', detail.slice(0, 300));
  }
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
  const ident = syntheticIdentity(++actorIdx, { prefix: `cmap_${role}` });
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

// A, B, C sit about 0,22 km apart (one cluster); D is about 5 km away (on the map, in no cluster); E has no boundary.
async function fixture(run) {
  const farmer = await actor('farmer', 'Nông dân gom cụm');
  const coop = await actor('coop', 'HTX gom cụm');
  await api('POST', '/api/location-consent', { token: farmer.token, body: { consent: true, version: 'field-boundary-v1' } });
  const communeCode = `XA-${run}`;
  await pool.query(`INSERT INTO dispatch.commune_territories (coop_id, province_code, province_name, commune_code, commune_name, assigned_by)
    VALUES ($1, 'CT', 'Cần Thơ', $2, 'Xã kiểm thử', $3)`, [coop.id, communeCode, randomUUID()]);
  const { items: services } = await api('GET', '/api/services?limit=100', { token: farmer.token });
  const service = services.find((s) => s.code === 'harvest-combine') || services[0];
  const startAt = Date.now() + 70 * 86400000;
  const bookings = {};
  const specs = { A: square(10), B: square(10.002), C: square(10.004), D: square(10.05), E: null };
  for (const [key, ring] of Object.entries(specs)) {
    const { field } = await api('POST', '/api/fields', {
      token: farmer.token,
      body: { name: `Thửa ${key}`, locality: 'Xã kiểm thử', ...(ring ? { provinceCode: 'CT', communeCode, boundaryGeojson: ring } : { areaM2: 14000 }) },
    });
    const { booking } = await api('POST', '/api/bookings', {
      token: farmer.token,
      headers: { 'Idempotency-Key': `cluster-map-${run}-${key}-${randomBytes(4).toString('hex')}` },
      body: { fieldId: field.id, serviceId: service.id, startAt: new Date(startAt).toISOString(), endAt: new Date(startAt + 10 * 3600000).toISOString() },
    });
    await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
    bookings[key] = booking.id;
  }
  return { coop, bookings };
}

const pins = (tone) => browser.ev(`document.querySelectorAll('.leaflet-marker-icon.map-pin${tone ? `.map-pin--${tone}` : ''}').length`);
const checked = (key) => browser.ev(`document.querySelector('input[aria-label="Chọn đơn Thửa ${key}"]').checked`);
const actionInfo = () => browser.ev(`document.querySelector('.actionbar')?.innerText || ''`);
const packageRows = async (ids) => (await pool.query('SELECT booking_id, package_id FROM dispatch.package_bookings WHERE booking_id = ANY($1) ORDER BY booking_id', [ids])).rows;
const createEnabled = () => browser.ev(`[...document.querySelectorAll('.actionbar button')].some(b => b.innerText === 'Tạo gói việc' && !b.disabled)`);
async function keyActivate(selector, label, key = 'Enter') {
  const target = await browser.ev(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => ${JSON.stringify(label)} === (e.getAttribute('aria-label') || e.innerText));
    if (!el || el.disabled || !el.checkVisibility()) return false;
    el.focus();
    return document.activeElement === el;
  })()`);
  assert.ok(target, `no keyboard target: ${label}`);
  const code = key === ' ' ? 'Space' : 'Enter';
  const windowsVirtualKeyCode = key === ' ' ? 32 : 13;
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, text: key === ' ' ? ' ' : '\r' });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
}
async function handoffFromQueue(...keys) {
  await browser.hash('#/htx/H-02');
  await browser.waitText('Mở bàn gom cụm');
  for (const key of keys) {
    const label = `Chọn đơn Thửa ${key}`;
    await keyActivate('.htx-queue .htx-check', label, ' ');
    assert.equal(await browser.ev(`document.querySelector('.htx-queue input[aria-label=${JSON.stringify(label)}]').checked`), true);
  }
}
const block = (urls) => browser.send('Network.setBlockedURLs', { urls });
const assertLayout = async (label) => {
  const layout = await browser.ev(`(() => { const w = innerWidth; const wide = [...document.querySelectorAll('body *')].filter((e) => {
    if (e.closest('.leaflet-container') && !e.classList.contains('leaflet-container')) return false;
    const b = e.getBoundingClientRect(); return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
  }).slice(0, 3).map((e) => e.tagName + '.' + String(e.className).slice(0, 40)); return { w, sw: document.documentElement.scrollWidth, wide }; })()`);
  assert.ok(layout.sw <= layout.w && layout.wide.length === 0, `${label}: ${JSON.stringify(layout)}`);
};

async function runAt(width) {
  const w = `[${width}px]`;
  const { coop, bookings } = await fixture(width);
  const cluster = [bookings.A, bookings.B, bookings.C];
  const suggestion = (await api('GET', '/api/coop/cluster-suggestions', { token: coop.token })).items;
  tileUrls = [];
  browser = await open({ width, height: width < 760 ? 844 : 900, mobile: width < 760 });
  browser.on('Fetch.requestPaused', ({ requestId, request }) => {
    tileUrls.push(request.url);
    browser.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: BLANK_PNG });
  });
  await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*tile.openstreetmap.org*' }, { urlPattern: '*arcgisonline.com*' }] });
  await browser.send('Network.enable');

  await browser.go(`${origin}/v2/`);
  await browser.waitFor(`location.hash.startsWith('#/chung/C-01')`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', coop.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith('#/htx/')`);

  await browser.hash('#/htx/H-02');
  await browser.waitText('Vị trí thửa trên bản đồ');
  await browser.waitFor(`document.querySelectorAll('.leaflet-marker-icon.map-pin').length === 4`);
  await check(`${w} H-02 shows one pin per located field and uses OSM default with Esri gate notice`, async () => {
    assert.equal(await pins(), 4);
    await browser.waitText('1 đơn chưa hiện trên bản đồ');
    assert.ok(tileUrls.some((u) => u.includes('openstreetmap.org')), 'no OSM tile requested');
    assert.ok(!tileUrls.some((u) => u.includes('arcgisonline.com')), 'Esri loaded while unverified');
    assert.match(await browser.ev(`document.querySelector('.field-map__gate').textContent`), /Esri/);
    const titles = await browser.ev(`[...document.querySelectorAll('.leaflet-marker-icon.map-pin')].map((m) => m.title).sort()`);
    assert.deepEqual(titles.map((t) => t.split(',')[0]), ['Thửa A', 'Thửa B', 'Thửa C', 'Thửa D']);
    await assertLayout(`${w} H-02`);
  });
  await browser.shot(join(SHOTS, `${width}-1-h02-map.png`));

  await browser.hash('#/htx/H-03');
  await browser.waitText('Cụm 1');
  await check(`${w} H-03 lists the server cluster with field names, km and the real thresholds`, async () => {
    assert.equal(suggestion.length, 1, 'fixture should give exactly one cluster');
    const [c] = suggestion;
    assert.deepEqual(new Set(c.members.map((m) => m.bookingId)), new Set(cluster));
    const card = await browser.ev(`document.querySelector('.htx-group .htx-cluster').closest('.card').innerText`);
    assert.match(card, /tối đa 1,5 km và tổng từ 2 ha/);
    assert.match(card, /Thửa A, Thửa B, Thửa C/);
    assert.ok(card.includes(`${fmtNum(c.maxPairwiseDistanceKm, 2)} km`), 'farthest pair km');
    assert.equal(await browser.ev(`document.querySelectorAll('.htx-cluster li').length`), 3, 'three pairwise distances');
    assert.equal((card.match(/Cụm \d/g) || []).length, 1, 'no invented clusters');
    await assertLayout(`${w} H-03`);
  });

  await check(`${w} "Xem trên bản đồ" highlights the cluster without selecting anything`, async () => {
    await browser.clickText('Xem trên bản đồ', 'button');
    assert.equal(await pins('ok'), 3);
    assert.equal(await pins('idle'), 1);
    assert.equal(await pins('sel'), 0);
    assert.match(await actionInfo(), /Chưa chọn đơn nào/);
  });

  await check(`${w} "Chọn cụm này" ticks A, B, C only and creates nothing`, async () => {
    await browser.clickText('Chọn cụm này', 'button');
    for (const key of ['A', 'B', 'C']) assert.equal(await checked(key), true, key);
    for (const key of ['D', 'E']) assert.equal(await checked(key), false, key);
    assert.equal(await pins('sel'), 3);
    assert.match(await actionInfo(), /Đã chọn 3 đơn/);
    assert.deepEqual(await packageRows(cluster), []);
  });
  await browser.shot(join(SHOTS, `${width}-2-h03-cluster-selected.png`));

  await check(`${w} offline while creating keeps the selection and shows an error`, async () => {
    await block([`${origin}/api/packages`]);
    await browser.clickText('Tạo gói việc', '.actionbar button');
    await browser.waitFor(`!!document.querySelector('#main .msg--error:not([hidden])')`);
    assert.equal(await browser.ev('location.hash'), '#/htx/H-03');
    for (const key of ['A', 'B', 'C']) assert.equal(await checked(key), true, key);
    assert.match(await actionInfo(), /Đã chọn 3 đơn/);
    assert.deepEqual(await packageRows(cluster), []);
    await block([]);
  });
  await browser.shot(join(SHOTS, `${width}-3-h03-create-offline.png`));

  await check(`${w} retrying by hand creates the package with exactly the chosen cluster and single H-04 CTA`, async () => {
    await browser.clickText('Tạo gói việc', '.actionbar button');
    await browser.waitFor(`location.hash.startsWith('#/htx/H-05')`);
    await browser.waitText('Chào việc');
    const headerOrBarCtas = await browser.ev(`[...document.querySelectorAll('.shead a, .actionbar a')].filter((a) => a.textContent.includes('Thẩm định thực địa')).length`);
    assert.equal(headerOrBarCtas, 1, 'H-05 must not duplicate "Thẩm định thực địa" in both header and action bar');
    assert.deepEqual(new Set((await packageRows(cluster)).map((r) => r.booking_id)), new Set(cluster));
    assert.deepEqual(await packageRows([bookings.D, bookings.E]), []);
  });

  await check(`${w} once grouped, H-03 says no cluster instead of inventing one`, async () => {
    await browser.hash('#/htx/H-03');
    await browser.waitText('Chưa có cụm nào đạt điều kiện');
    assert.equal(await browser.ev(`document.body.innerText.includes('Cụm 1')`), false);
  });

  await check(`${w} suggestions offline: error and retry, a ticked booking stays ticked`, async () => {
    await block(['*/api/coop/cluster-suggestions*']);
    await browser.hash('#/htx/H-02');
    await browser.hash('#/htx/H-03');
    await browser.waitText('Chưa tải được gợi ý gom cụm');
    assert.equal(await browser.ev(`document.body.innerText.includes('Chưa có cụm nào đạt điều kiện')`), false, 'error shown as empty');
    await browser.click('input[aria-label="Chọn đơn Thửa D"]');
    assert.match(await actionInfo(), /Đã chọn 1 đơn/);
    await browser.shot(join(SHOTS, `${width}-4-h03-suggestions-offline.png`));
    await block([]);
    await browser.clickText('Thử tải lại gợi ý', 'button');
    await browser.waitText('Chưa có cụm nào đạt điều kiện');
    assert.equal(await checked('D'), true);
    assert.match(await actionInfo(), /Đã chọn 1 đơn/);
  });

  await check(`${w} map library offline: the list still works and the map loads on retry`, async () => {
    await block(['*vendor/leaflet/leaflet.js*']);
    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    await browser.waitText('Chưa tải được bản đồ');
    await browser.waitText('Chưa có cụm nào đạt điều kiện');
    await block([]);
    await browser.clickText('Tải lại bản đồ', 'button');
    await browser.waitFor(`!!document.querySelector('.leaflet-container')`);
    assert.equal(await pins(), 1, 'only D is still waiting and located');
  });

  await check(`${w} retry restores queue handoff; clear survives in-app and browser reload`, async () => {
    await handoffFromQueue('D', 'E');
    await block(['*/api/dispatch/bookings*']);
    try {
      await keyActivate('.htx-queue a', 'Mở bàn gom cụm');
      await browser.waitText('Chưa tải được màn này');
      assert.ok(await browser.ev(`location.hash.includes('chon-0=')`), 'failed load must retain the selection');
    } finally {
      await block([]);
    }
    await browser.clickText('Thử lại', 'button');
    await browser.waitFor(`document.querySelectorAll('.htx-group .htx-check:checked').length === 2`);
    assert.equal(await checked('D'), true);
    assert.equal(await checked('E'), true);
    assert.equal(await createEnabled(), true);
    await keyActivate('.actionbar button', 'Bỏ chọn');
    assert.match(await actionInfo(), /Chưa chọn đơn nào/);
    const clearFocus = await browser.ev(`document.activeElement?.classList.contains('htx-check')`);
    assert.equal(clearFocus, true, 'clear must leave focus on a booking checkbox');
    await browser.ev(`document.querySelector('.htx-group').dataset.beforeReload = 'true'`);
    await keyActivate('.htx-group > .row button', 'Tải lại');
    await browser.waitFor(`document.querySelector('.htx-group:not([data-before-reload])')`);
    assert.equal(await checked('D'), false, 'in-app reload reselected cleared D');
    assert.equal(await checked('E'), false, 'in-app reload reselected cleared E');
    assert.equal(await createEnabled(), false);
    await browser.send('Page.reload');
    await browser.waitFor(`document.querySelector('.htx-group') && performance.getEntriesByType('navigation')[0]?.type === 'reload'`);
    assert.equal(await checked('D'), false, 'browser reload reselected cleared D');
    assert.equal(await checked('E'), false, 'browser reload reselected cleared E');
    assert.equal(await createEnabled(), false);
    assert.deepEqual(await packageRows([bookings.D, bookings.E]), []);
  });

  await check(`${w} a partial handoff starts empty and only deliberate reselection creates`, async () => {
    await handoffFromQueue('D', 'E');
    const { package: other } = await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [bookings.E] } });
    await keyActivate('.htx-queue a', 'Mở bàn gom cụm');
    await browser.waitFor(`!!document.querySelector('.htx-group .htx-check')`);
    assert.equal(await checked('D'), false, 'remaining booking must not be selected on partial handoff');
    assert.equal(await createEnabled(), false);
    const warning = await browser.ev(`document.querySelector('.htx-group [role="alert"]:not([hidden])')?.innerText || ''`);
    assert.match(warning, /1 trong 2 đơn/);
    assert.match(warning, /chọn lại/i);
    await assertLayout(`${w} partial handoff`);
    assert.deepEqual(await packageRows([bookings.D, bookings.E]), [{ booking_id: bookings.E, package_id: other.id }]);
    await keyActivate('.htx-group .htx-check', 'Chọn đơn Thửa D', ' ');
    assert.equal(await checked('D'), true);
    assert.equal(await createEnabled(), true);
    await keyActivate('.actionbar button', 'Tạo gói việc');
    await browser.waitFor(`location.hash.startsWith('#/htx/H-05')`);
    const newPackage = await browser.ev(`new URLSearchParams(location.hash.split('?')[1]).get('id')`);
    assert.notEqual(newPackage, other.id);
    assert.deepEqual(await packageRows([bookings.D]), [{ booking_id: bookings.D, package_id: newPackage }]);
    assert.deepEqual(await packageRows([bookings.E]), [{ booking_id: bookings.E, package_id: other.id }]);
  });

  pageErrors.push(...browser.errors);
  // Requests blocked on purpose above log ERR_BLOCKED_BY_CLIENT; nothing else is expected.
  consoleErrors.push(...browser.consoleErrors.filter((e) => !e.includes('ERR_BLOCKED_BY_CLIENT')));
  await browser.close();
  browser = null;
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  // Small synthetic fields: lower the cluster minimum so 3 x 1,2 ha forms a cluster. Radius stays the 1,5 km default.
  await pool.query(`INSERT INTO dispatch.platform_parameter_versions (parameters, changed_by, note)
    VALUES ('{"clusterMinHa":2,"radiusM":1500}', $1, 'DEV-23 browser test')`, [randomUUID()]);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  log('disposable DB + two-service API ready', { db: db.name });

  await runAt(390);
  await runAt(1440);

  await check('no uncaught page errors and no console errors at 390 or 1440', async () => {
    assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join(' | ')}`);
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
  log('PASS H-02/H-03 cluster map', { shots: SHOTS });
}
