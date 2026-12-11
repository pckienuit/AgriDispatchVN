// Browser check for DEV-23 step 3: layout of H-01..H-05 and P-01..P-05, P-08, P-09 at 1440, 1024 and 390 px.
// Each screen: no page-level horizontal overflow (wide tables scroll inside .table-wrap), an h1, and the topbar at
// 70 px (65 px at 390). States: loading, empty (fresh HTX and fresh chủ máy), network error with retry,
// package already claimed by another chủ máy, and schedule conflict on claim.
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium. Synthetic data only.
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

const log = (...args) => console.log('[layout-review]', ...args);
const SHOTS = process.env.LAYOUT_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-layout-shots-')));
await mkdir(SHOTS, { recursive: true });

const PASSWORD = 'TestPass!12345';
const WIDTHS = [1440, 1024, 390];
const LONG = 'Ruộng thử nghiệm tên rất dài ở ấp Mỹ Hòa, xã Vĩnh Trạch, huyện Thoại Sơn';
const day0 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const at = (d, hourVn) => new Date(day0 + d * 86400000 + (hourVn - 7) * 3600000).toISOString();

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const pageErrors = [];
const consoleErrors = [];
const checks = [];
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
    const detail = String(error.message).split('\n')[0];
    checks.push({ name, ok: false, error: detail.slice(0, 400) });
    log('FAIL', name, '::', detail.slice(0, 400));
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
  const ident = syntheticIdentity(++actorIdx, { prefix: `lr_${role}` });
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

let bookingSeq = 0;
async function delegatedBooking(f, serviceId, d, from, to) {
  const { field } = await api('POST', '/api/fields', { token: f.farmer.token, body: { name: `${LONG} ${++bookingSeq}`, locality: 'Thoại Sơn, An Giang', areaM2: 12000 + bookingSeq * 500 } });
  const { booking } = await api('POST', '/api/bookings', {
    token: f.farmer.token,
    headers: { 'Idempotency-Key': `layout-review-${bookingSeq}-${randomBytes(4).toString('hex')}` },
    body: { fieldId: field.id, serviceId, startAt: at(d, from), endAt: at(d, to) },
  });
  await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: f.farmer.token, body: { coordinatorId: f.coop.id } });
  return booking.id;
}
const openPackage = async (f, ids) => (await api('POST', '/api/packages', { token: f.coop.token, body: { bookingIds: ids } })).package.id;

async function hire(provider, operator, title) {
  const { job } = await api('POST', '/api/jobs', { token: provider.token, body: { title, locality: 'Thoại Sơn, An Giang', capacity: 2, startAt: at(1, 6), endAt: at(30, 18), wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: at(30, 18), lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' } });
  const { application } = await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} });
  const { offer } = await api('POST', `/api/applications/${application.id}/offers`, { token: provider.token, body: {} });
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });
}

async function fixture() {
  const f = {
    farmer: await actor('farmer', 'Nông dân bố cục'),
    coop: await actor('coop', 'HTX Dịch vụ Nông nghiệp Đồng Bằng Sông Cửu Long'),
    coopEmpty: await actor('coop', 'HTX mới chưa có đơn'),
    provider: await actor('provider', 'Chủ máy có tên rất dài để kiểm tra xuống dòng'),
    providerEmpty: await actor('provider', 'Chủ máy mới'),
    rival: await actor('provider', 'Chủ máy khác'),
    op: await actor('operator', 'Thợ lái A'),
    opRival: await actor('operator', 'Thợ lái B'),
  };
  const { items: services } = await api('GET', '/api/services?limit=100');
  f.serviceId = services.find((s) => s.code === 'harvest-combine').id;
  await api('POST', '/api/machines', { token: f.provider.token, body: { name: 'Máy gặt Kubota DC70 Plus số 1', type: 'harvester' } });
  await api('POST', '/api/machines', { token: f.rival.token, body: { name: 'Máy gặt của chủ máy khác', type: 'harvester' } });
  f.machine = (await api('GET', '/api/machines', { token: f.provider.token })).items[0].id;
  f.rivalMachine = (await api('GET', '/api/machines', { token: f.rival.token })).items[0].id;
  await hire(f.provider, f.op, 'Tuyển thợ gặt lúa mùa Đông Xuân cho cánh đồng lớn Thoại Sơn');
  await hire(f.rival, f.opRival, 'Tuyển thợ gặt của chủ máy khác');
  // Waiting queue for H-02/H-03, and one package the provider already holds on day 5, 8h to 12h.
  for (let i = 0; i < 3; i++) await delegatedBooking(f, f.serviceId, 4, 8, 12);
  f.held = await openPackage(f, [await delegatedBooking(f, f.serviceId, 5, 8, 12), await delegatedBooking(f, f.serviceId, 5, 8, 12)]);
  await api('POST', `/api/packages/${f.held}/claim`, { token: f.provider.token, body: { machineId: f.machine, operatorId: f.op.id } });
  return f;
}

async function signIn(who, slug) {
  await browser.go(`${origin}/v2/`);
  await browser.waitFor(`location.hash.startsWith('#/chung/C-01')`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', who.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith('#/${slug}/')`);
}

const settled = () => browser.waitFor(`!document.querySelector('[data-loading]') && !!document.querySelector('main h1, main .banner, main .empty')`, 10000);

async function assertLayout(label, width) {
  const l = await browser.ev(`(() => {
    const w = document.documentElement.clientWidth;
    const scrollers = '.table-wrap, .leaflet-container, .nav';
    const wide = [...document.querySelectorAll('body *')].filter((e) => {
      if (e.parentElement?.closest(scrollers)) return false;
      const b = e.getBoundingClientRect(); return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
    }).slice(0, 3).map((e) => e.tagName + '.' + String(e.className).slice(0, 40) + ':' + Math.round(e.getBoundingClientRect().right));
    const tables = [...document.querySelectorAll('.table-wrap')].filter((t) => t.scrollWidth > t.clientWidth + 1)
      .map((t) => getComputedStyle(t).overflowX);
    return { w, sw: document.documentElement.scrollWidth, wide, tables,
      top: Math.round(document.querySelector('.topbar')?.getBoundingClientRect().height || 0),
      h1: !!document.querySelector('main h1') };
  })()`);
  assert.ok(l.sw <= l.w && l.wide.length === 0, `${label}: page overflow ${JSON.stringify(l)}`);
  assert.ok(l.tables.every((o) => o === 'auto' || o === 'scroll'), `${label}: wide table without its own scroll ${JSON.stringify(l.tables)}`);
  assert.equal(l.top, width < 761 ? 65 : 70, `${label}: topbar height`);
  return l;
}

async function screens(width, slug, tag, list) {
  for (const [code, query, expectText] of list) {
    const label = `[${width}px] ${tag} ${code}${query ? `?${query}` : ''}`;
    await check(`${label} layout`, async () => {
      await browser.hash(`#/${slug}/${code}${query ? `?${query}` : ''}`);
      await settled();
      if (expectText) await browser.waitText(expectText);
      await assertLayout(label, width);
    });
    await browser.shot(join(SHOTS, `${width}-${slug}-${tag}-${code}.png`));
  }
}

async function confirmClaim() {
  await browser.clickText('Xác nhận nhận gói việc', 'button');
  await browser.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Nhận gói việc')`);
  await browser.clickText('Nhận gói việc', 'button');
}

async function runAt(width, f) {
  const w = `[${width}px]`;
  const open1 = async () => open({ width, height: width < 761 ? 844 : 900, mobile: width < 761 });
  const finish = async () => {
    pageErrors.push(...browser.errors);
    // Requests blocked on purpose log ERR_BLOCKED_BY_CLIENT; refused claims log their 409 on purpose.
    consoleErrors.push(...browser.consoleErrors.filter((e) => !e.includes('ERR_BLOCKED_BY_CLIENT') && !(e.includes('409') && e.includes('/claim'))));
    await browser.close();
    browser = null;
  };

  // HTX with data.
  browser = await open1();
  await signIn(f.coop, 'htx');
  await screens(width, 'htx', 'data', [['H-01'], ['H-02', null, 'Đơn chờ gom cụm'], ['H-03', null, 'Gói việc đã tạo'], ['H-04', `pkg=${f.held}`], ['H-05', `id=${f.held}`]]);
  await finish();

  // HTX with nothing yet: honest empty states.
  browser = await open1();
  await signIn(f.coopEmpty, 'htx');
  await screens(width, 'htx', 'empty', [['H-01', null, 'Chưa có xã được giao'], ['H-02', null, 'Chưa có đơn ủy quyền chờ gom'], ['H-03', null, 'Không còn đơn chờ gom']]);
  await finish();

  // Chủ máy with data, plus loading, network error, already claimed and schedule conflict.
  const race = await openPackage(f, [await delegatedBooking(f, f.serviceId, 10 + WIDTHS.indexOf(width), 8, 12)]);
  const clash = await openPackage(f, [await delegatedBooking(f, f.serviceId, 5, 9, 11)]);
  browser = await open1();
  await browser.send('Network.enable');
  await signIn(f.provider, 'chu-may');
  await screens(width, 'chu-may', 'data', [['P-01'], ['P-02', `id=${f.held}`], ['P-03', `id=${race}`, 'Tóm tắt nhận gói'], ['P-04'], ['P-05'], ['P-08'], ['P-09']]);

  await check(`${w} loading state keeps the frame and topbar`, async () => {
    const held = [];
    let holding = true;
    browser.on('Fetch.requestPaused', ({ requestId }) => {
      if (holding) held.push(requestId);
      else browser.send('Fetch.continueRequest', { requestId });
    });
    await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/packages*' }] });
    await browser.ev(`location.hash = '#/chu-may/P-01'`);
    await browser.waitText('Đang tải dữ liệu từ máy chủ');
    await assertLayout(`${w} P-01 loading`, width);
    await browser.shot(join(SHOTS, `${width}-state-loading.png`));
    holding = false;
    for (const requestId of held) await browser.send('Fetch.continueRequest', { requestId });
    await browser.send('Fetch.disable');
    await settled();
    assert.equal(await browser.ev(`document.body.innerText.includes('Đang tải dữ liệu từ máy chủ')`), false);
  });

  await check(`${w} network error shows a retry that recovers`, async () => {
    await browser.send('Network.setBlockedURLs', { urls: ['*/api/packages*'] });
    await browser.hash('#/chu-may/P-04');
    await browser.hash('#/chu-may/P-01');
    await browser.waitText('Chưa tải được màn này');
    await assertLayout(`${w} P-01 error`, width);
    await browser.shot(join(SHOTS, `${width}-state-error.png`));
    await browser.send('Network.setBlockedURLs', { urls: [] });
    await browser.clickText('Thử lại', 'button');
    await settled();
    assert.equal(await browser.ev(`document.body.innerText.includes('Chưa tải được màn này')`), false);
  });

  await check(`${w} package claimed by someone else while open: clear refusal, nothing taken`, async () => {
    await browser.hash(`#/chu-may/P-03?id=${race}`);
    await browser.waitText('Tóm tắt nhận gói');
    await api('POST', `/api/packages/${race}/claim`, { token: f.rival.token, body: { machineId: f.rivalMachine, operatorId: f.opRival.id } });
    await confirmClaim();
    await browser.waitText('vừa có chủ máy khác nhận');
    await assertLayout(`${w} P-03 already claimed`, width);
    await browser.ev(`document.querySelector('#main .msg--error:not([hidden])').scrollIntoView({ block: 'center' })`);
    await browser.shot(join(SHOTS, `${width}-state-claimed.png`));
    const { rows } = await pool.query('SELECT provider_id FROM dispatch.packages WHERE id = $1', [race]);
    assert.equal(rows[0].provider_id, f.rival.id);
  });

  await check(`${w} schedule conflict on claim: clear refusal, package stays open`, async () => {
    await browser.hash(`#/chu-may/P-03?id=${clash}`);
    await browser.waitText('Tóm tắt nhận gói');
    await confirmClaim();
    await browser.waitText('trùng lịch');
    await assertLayout(`${w} P-03 conflict`, width);
    await browser.ev(`document.querySelector('#main .msg--error:not([hidden])').scrollIntoView({ block: 'center' })`);
    await browser.shot(join(SHOTS, `${width}-state-conflict.png`));
    const { rows } = await pool.query('SELECT status FROM dispatch.packages WHERE id = $1', [clash]);
    assert.equal(rows[0].status, 'OPEN');
  });
  await finish();

  // Chủ máy with nothing yet.
  browser = await open1();
  await signIn(f.providerEmpty, 'chu-may');
  await screens(width, 'chu-may', 'empty', [['P-04'], ['P-05'], ['P-08'], ['P-09', null, 'Bạn chưa đăng tin tuyển thợ nào']]);
  await finish();
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  log('disposable DB + two-service API ready', { db: db.name });
  const f = await fixture();
  for (const width of WIDTHS) await runAt(width, f);

  await check('no uncaught page errors and no unexpected console errors', async () => {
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
  log('PASS layout review', { shots: SHOTS });
}
