// Integrated browser E2E on mounted /v2/ app (no window.__rt harness, no demo preview flags):
// 1. Real SSE lifecycle (signIn, topbar unread badge, C-03 live feed, server-drop reconnect with Last-Event-ID/lastEventId dedupe, read sync, logout isolation)
// 2. Provider P-04?muc=dich-vu service management tab (synthetic preservation, BigInt real-labelled CRUD, C-05 readback, 1440/390 dark/light, >=44px touch)
// 3. Farmer & Coop evidence context hooks: H-04 (INSPECTION write), F-08 (INSPECTION read-only), H-06 (SHIFT read-only),
//    F-11 (ACCEPTANCE write + disclaimer + dispute freeze), F-13 (DISPUTE shared card), H-08 (preserved labels)
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { createLocalEvidenceStore } from '../../src/local-evidence-store.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const log = (...args) => console.log('[integrated-sse-services-evidence]', ...args);
const PASSWORD = 'TestPass!12345';
const BIGINT_PRICE = '9007199254740993';
const SHOTS = process.env.INTEGRATED_V2_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-integrated-v2-shots-')));
await mkdir(SHOTS, { recursive: true });

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const evidenceDir = await mkdtemp(join(tmpdir(), 'agri-integrated-ev-'));
const fixtureDir = await mkdtemp(join(tmpdir(), 'agri-integrated-files-'));
const servers = [];
const checks = [];
const pageErrors = [];
const consoleErrors = [];
let browser;
let origin;
let webhook;
let actorIdx = 0;

// Track SSE connections through the real same-origin app server so we can assert
// reconnect cursor (`lastEventId`) and simulate a real network/stream drop cleanly.
const sseRequests = [];
const activeSseSockets = new Set();
let currentSessionCookie = null;

async function listen(handler) {
  const server = typeof handler.listen === 'function' ? handler.listen(0, '127.0.0.1') : createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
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
  const ident = syntheticIdentity(++actorIdx, { prefix: `int_${role}` });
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

async function signIn(who, slug, width = 1440) {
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
  const cookies = await browser.send('Network.getAllCookies');
  currentSessionCookie = cookies.result.cookies.find((cookie) => cookie.name === 'agri_session')?.value || null;
}

async function assertLayoutAndTouch(label, width, { minTouch = false } = {}) {
  const res = await browser.ev(`(() => {
    const w = document.documentElement.clientWidth;
    const scrollers = '.table-wrap, .leaflet-container, .nav';
    const wide = [...document.querySelectorAll('body *')].filter((e) => {
      if (e.parentElement?.closest(scrollers)) return false;
      const b = e.getBoundingClientRect();
      return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
    }).slice(0, 3).map((e) => e.tagName + '.' + String(e.className).slice(0, 40));
    const small = [...document.querySelectorAll('#main button, #main a.btn, #main summary, .shell-notif')].filter((el) => {
      if (el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (r.width < 44 || r.height < 44);
    }).map((el) => ({ text: el.textContent.trim().slice(0, 30), w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) }));
    return { w, sw: document.documentElement.scrollWidth, wide, small, top: Math.round(document.querySelector('.topbar')?.getBoundingClientRect().height || 0) };
  })()`);
  assert.ok(res.sw <= res.w && res.wide.length === 0, `${label}: overflow ${JSON.stringify(res)}`);
  assert.equal(res.top, width < 761 ? 65 : 70, `${label}: topbar height`);
  if (minTouch) assert.deepEqual(res.small, [], `${label}: small touch targets ${JSON.stringify(res.small)}`);
}

async function uploadEvFile(filePath) {
  const doc = await browser.send('DOM.getDocument', { depth: -1 });
  const input = await browser.send('DOM.querySelector', {
    nodeId: doc.result.root.nodeId,
    selector: 'input.ev-file-input',
  });
  assert.ok(input.result?.nodeId, 'missing input.ev-file-input');
  await browser.send('DOM.setFileInputFiles', { nodeId: input.result.nodeId, files: [filePath] });
}

const badgeCount = () => browser.ev(`(() => { const b = document.querySelector('.shell-notif .notif-badge'); return b && !b.hidden ? Number(b.textContent) : 0; })()`);

try {
  await migrate(pool);
  await seedCatalog(pool);
  const store = createLocalEvidenceStore({ rootDir: evidenceDir });
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountListen = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  const expressApp = createApp({ pool, accountServiceUrl: accountListen.url, internalServiceToken: secret, evidenceStore: store });
  const appListen = await listen(createServer((req, res) => {
    if (req.url?.startsWith('/api/events/stream')) {
      const u = new globalThis.URL(req.url, 'http://127.0.0.1');
      if (!req.headers.cookie && currentSessionCookie) req.headers.cookie = `agri_session=${currentSessionCookie}`;
      sseRequests.push({
        url: req.url,
        cookie: req.headers.cookie || null,
        lastEventId: u.searchParams.get('lastEventId') || req.headers['last-event-id'] || null,
        at: Date.now(),
      });
      activeSseSockets.add(res.socket);
      res.on('close', () => activeSseSockets.delete(res.socket));
    }
    expressApp(req, res);
  }));
  const appUrl = `http://127.0.0.1:${appListen.server.address().port}`;
  origin = appUrl;
  log('disposable PG17 + two services ready', { db: db.name });

  const farmer = await actor('farmer', 'Nông dân Tích hợp');
  const coop = await actor('coop', 'HTX Tích hợp');
  const provider = await actor('provider', 'Chủ máy Tích hợp');
  const operator = await actor('operator', 'Thợ lái Tích hợp');

  const { items: services } = (await api('GET', '/api/services?limit=100')).data;
  const serviceId = services.find((s) => s.code === 'harvest-combine').id;
  await api('PUT', '/api/provider/bank-account', {
    token: provider.token,
    body: { bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0000000000', accountHolder: 'Integrated Test' },
  });
  const machine = (await api('POST', '/api/machines', { token: provider.token, body: { name: 'Máy gặt tích hợp', type: 'harvester' } })).data.machine;
  const job = (await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: 'Tuyển thợ tích hợp', locality: 'Cần Thơ', capacity: 1, startAt: '2099-04-01T00:00:00Z', endAt: '2099-04-15T00:00:00Z', wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: '2099-04-15T00:00:00Z', lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' },
  })).data.job;
  const appRes = (await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} })).data.application;
  const offer = (await api('POST', `/api/applications/${appRes.id}/offers`, { token: provider.token, body: {} })).data.offer;
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });
  const field = (await api('POST', '/api/fields', { token: farmer.token, body: { name: 'Ruộng Tích hợp', locality: 'Cần Thơ', areaM2: 15000 } })).data.field;

  const pngBytes = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 30, g: 140, b: 60 } } }).png().toBuffer();
  const pngPath = join(fixtureDir, 'ev-test.png');
  await writeFile(pngPath, pngBytes);

  // =========================================================================
  // PART 1: Mounted SSE on /v2/ (no window.__rt harness, no tt=danh-sach-rong)
  // =========================================================================
  let bookingId;
  await signIn(farmer, 'nong-dan', 1440);
  await check('Mounted /v2/ opens SSE stream on login, delivers live event after baseline, reconnects with cursor, and syncs read/logout', async () => {
    await browser.waitFor('!!document.querySelector(".shell-notif")', 8000);
    await browser.waitFor(() => false, 100).catch(() => {});
    const deadline = Date.now() + 8000;
    while (sseRequests.length === 0 && Date.now() < deadline) {
      await browser.sleep(100);
    }
    assert.ok(sseRequests.length >= 1, 'mounted /v2/ did not open /api/events/stream after login');
    assert.equal(await badgeCount(), 0, 'baseline unread badge must be 0');

    // Verify tt=danh-sach-rong does NOT fake empty state when real items exist later; first verify real empty state on C-03
    await browser.hash('#/nong-dan/C-03');
    await browser.waitText('Chưa có thông báo mới');
    assert.equal(await browser.ev(`document.body.innerText.includes('Luồng sự kiện')`), true, 'C-03 must render real notification feed, not /api/activity');

    // Trigger BOOKING_REQUESTED after baseline while farmer is on C-03
    const bkRes = await api('POST', '/api/bookings', {
      token: farmer.token,
      headers: { 'Idempotency-Key': `int-bk-${randomBytes(6).toString('hex')}` },
      body: { fieldId: field.id, serviceId, startAt: '2099-04-02T08:00:00Z', endAt: '2099-04-02T12:00:00Z' },
    });
    assert.equal(bkRes.status, 201);
    bookingId = bkRes.data.booking.id;

    const notif1 = (await api('GET', '/api/notifications?limit=20&offset=0', { token: farmer.token })).data.items[0];
    assert.ok(notif1?.id, 'notification row missing in API');
    await browser.waitFor(`!!document.querySelector('[data-notif-id="${notif1.id}"]')`, 10000);
    const badgeAfterFirst = await badgeCount();
    assert.equal(badgeAfterFirst, 1, `topbar badge must increment to 1; state=${JSON.stringify(await browser.ev(`({ badge: document.querySelector('.shell-notif')?.outerHTML, state: document.querySelector('#main')?.innerText.slice(0, 300) })`))}; sseRequests=${JSON.stringify(sseRequests.slice(-3))}`);

    // Even with ?tt=danh-sach-rong query param, real app must NOT suppress real notifications
    await browser.hash('#/nong-dan/C-03?tt=danh-sach-rong');
    await browser.waitFor(`!!document.querySelector('[data-notif-id="${notif1.id}"]')`, 8000);

    // Drop the active SSE socket on server, create COORDINATOR_ASSIGNED while disconnected,
    // wait for browser EventSource reconnect with ?lastEventId=<notif1.id> and exact new ID delivery without duplicates
    const prevReqCount = sseRequests.length;
    for (const sock of activeSseSockets) sock.destroy();
    await api('POST', `/api/bookings/${bookingId}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
    const afterList = (await api('GET', '/api/notifications?limit=20&offset=0', { token: farmer.token })).data.items;
    const notif2 = afterList.find((x) => x.eventType === 'COORDINATOR_ASSIGNED');
    assert.ok(notif2, 'COORDINATOR_ASSIGNED missing');

    const reconDeadline = Date.now() + 12000;
    while (sseRequests.length <= prevReqCount && Date.now() < reconDeadline) {
      await browser.sleep(150);
    }
    assert.ok(sseRequests.length > prevReqCount, 'EventSource did not reconnect after stream drop');
    const reconReq = sseRequests.at(-1);
    assert.equal(reconReq.lastEventId, notif1.id, `expected reconnect lastEventId=${notif1.id}, got ${reconReq.lastEventId}`);

    await browser.waitFor(`!!document.querySelector('[data-notif-id="${notif2.id}"]')`, 10000);
    assert.equal(await badgeCount(), 2, 'unread badge must increment to 2 after reconnect');
    const renderedIds = await browser.ev(`[...document.querySelectorAll('[data-notif-id]')].map((el) => el.dataset.notifId)`);
    assert.equal(new Set(renderedIds).size, renderedIds.length, 'duplicate notification IDs rendered after reconnect');

    // Mark single item read -> unread drops to 1; mark all read -> badge hides
    await browser.click(`[data-notif-id="${notif2.id}"] button`);
    await browser.waitFor('Number(document.querySelector(".shell-notif .notif-badge")?.textContent || 0) === 1', 8000);
    await browser.clickText('Đánh dấu tất cả đã đọc', 'button');
    await browser.waitFor('document.querySelector(".shell-notif .notif-badge")?.hidden === true', 8000);

    // Responsive 390px + Dark mode on C-03
    await browser.viewport(390, 844, true);
    await browser.ev(`import('/v2/kit/ui.js').then(({ ui }) => ui.theme.set('dark'))`);
    await assertLayoutAndTouch('c03-dark-390', 390, { minTouch: true });
    await browser.shot(join(SHOTS, 'c03-dark-390.png'));
    await browser.ev(`import('/v2/kit/ui.js').then(({ ui }) => ui.theme.set('light'))`);
    await browser.viewport(1440, 900, false);

    // Logout closes stream and isolates next account
    await browser.hash('#/nong-dan/C-02');
    await browser.waitText('Đăng xuất');
    await browser.clickText('Đăng xuất', 'button');
    await browser.waitFor("location.hash.startsWith('#/chung/C-01')");
    await browser.sleep(300);
    assert.equal(activeSseSockets.size, 0, 'logout must close active SSE socket');
  });

  // =========================================================================
  // PART 2: Provider P-04 Service Management Tab + C-05 public readback
  // =========================================================================
  await signIn(provider, 'chu-may', 1440);
  await check('Provider P-04 tab switches to service management, creates real-labelled BigInt service, preserves synthetic, fits 390px dark', async () => {
    await browser.hash('#/chu-may/P-04');
    await browser.waitText('Đội máy');
    await browser.clickText('Dịch vụ & đơn giá', '[role=tab]');
    await browser.waitFor("location.hash === '#/chu-may/P-04?muc=dich-vu'");
    await browser.waitText('Thêm dịch vụ và đơn giá thật');
    assert.ok(await browser.ev("document.body.innerText.includes('Giá mô phỏng')"), 'missing synthetic label');

    const svcName = 'Phun thuốc giá thật P04';
    await browser.fill('.service-create-card input[name=name]', svcName);
    await browser.fill('.service-create-card select[name=machineType]', 'drone');
    await browser.fill('.service-create-card input[name=pricePerHaVnd]', BIGINT_PRICE);
    await browser.click('.service-create-card form button[type=submit]');
    await browser.waitText('9.007.199.254.740.993 đ/ha');
    await browser.waitText('real-labelled');

    const { rows } = await pool.query('SELECT price_per_ha_vnd::text AS p, data_label, machine_type FROM dispatch.services WHERE name = $1', [svcName]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].p, BIGINT_PRICE);
    assert.equal(rows[0].data_label, 'real-labelled');
    assert.equal(rows[0].machine_type, 'drone');

    await assertLayoutAndTouch('p04-services-1440', 1440, { minTouch: true });
    await browser.viewport(390, 844, true);
    await browser.ev(`import('/v2/kit/ui.js').then(({ ui }) => ui.theme.set('dark'))`);
    await assertLayoutAndTouch('p04-services-dark-390', 390, { minTouch: true });
    await browser.shot(join(SHOTS, 'p04-services-dark-390.png'));
    await browser.ev(`import('/v2/kit/ui.js').then(({ ui }) => ui.theme.set('light'))`);
    await browser.viewport(1440, 900, false);

    // Public C-05 shows the new real-labelled service alongside synthetic services
    await browser.hash('#/chung/C-05');
    await browser.waitText(svcName);
    await browser.waitText('Giá thật');
    await browser.waitText('Giá mô phỏng');
  });

  // =========================================================================
  // PART 3: Farmer & Coop Evidence Hooks (H-04, F-08, H-06, F-11, F-13, H-08)
  // =========================================================================
  await api('POST', `/api/bookings/${bookingId}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
  const pkgResult = await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [bookingId] } });
  assert.equal(pkgResult.status, 201, `create package failed: ${JSON.stringify(pkgResult.data)}`);
  const pkg = pkgResult.data.package;
  await api('POST', `/api/packages/${pkg.id}/claim`, { token: provider.token, body: { machineId: machine.id, operatorId: operator.id } });
  await api('POST', `/api/bookings/${bookingId}/readiness`, { token: farmer.token, body: { drained: true, mature: true, intakeReady: true } });

  await signIn(coop, 'htx', 1440);
  await check('H-04 uploads INSPECTION evidence into dispatch.evidence', async () => {
    await browser.hash(`#/htx/H-04?pkg=${pkg.id}&id=${bookingId}`);
    await browser.waitText('Ảnh thẩm định thực địa');
    await uploadEvFile(pngPath);
    await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
    await browser.waitFor('!!document.querySelector("img.ev-thumb-img") && document.querySelector("img.ev-thumb-img").naturalWidth > 0');
    const { rows } = await pool.query("SELECT context_type, booking_id FROM dispatch.evidence WHERE booking_id = $1 AND context_type = 'INSPECTION' AND status = 'UPLOADED'", [bookingId]);
    assert.equal(rows.length, 1);
  });

  await signIn(farmer, 'nong-dan', 390);
  await check('F-08 shows INSPECTION evidence read-only without upload input', async () => {
    await browser.hash(`#/nong-dan/F-08?id=${bookingId}`);
    await browser.waitText('Ảnh thẩm định thực địa');
    await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
    await browser.waitFor('!!document.querySelector("img.ev-thumb-img") && document.querySelector("img.ev-thumb-img").naturalWidth > 0');
    assert.equal(await browser.ev('!!document.querySelector("input.ev-file-input")'), false, 'F-08 must be read-only');
    await assertLayoutAndTouch('f08-evidence-390', 390);
  });

  // Pass inspection, start shift, upload shift evidence via operator API/UI, complete shift
  await api('POST', `/api/bookings/${bookingId}/inspections`, { token: coop.token, body: { result: 'PASSED' } });
  const shift = (await api('POST', `/api/packages/${pkg.id}/shifts/start`, { token: operator.token, body: {} })).data.shift;
  await fetch(`${origin}/api/shifts/${shift.id}/evidence`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${operator.token}`, 'Content-Type': 'image/png' },
    body: pngBytes,
  }).then((r) => assert.equal(r.status, 201));

  await signIn(coop, 'htx', 1440);
  await check('H-06 displays SHIFT evidence read-only', async () => {
    await browser.hash(`#/htx/H-06?id=${shift.id}`);
    await browser.waitText('Ảnh hiện trường ca máy');
    await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
    await browser.waitFor('!!document.querySelector("img.ev-thumb-img") && document.querySelector("img.ev-thumb-img").naturalWidth > 0');
    assert.equal(await browser.ev('!!document.querySelector("input.ev-file-input")'), false, 'H-06 must be read-only');
  });

  await api('POST', `/api/shifts/${shift.id}/complete`, { token: operator.token, body: { areaM2: 15000, note: 'Xong ca' } });

  await signIn(farmer, 'nong-dan', 390);
  await check('F-11 uploads ACCEPTANCE evidence with non-financial disclaimer, and F-13 replaces old evidenceSection', async () => {
    await browser.hash(`#/nong-dan/F-11?id=${bookingId}`);
    await browser.waitText('Ảnh hồ sơ nghiệm thu');
    await browser.waitText('Ảnh không phải bằng chứng thanh toán');
    await uploadEvFile(pngPath);
    await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
    const { rows: accRows } = await pool.query("SELECT context_type FROM dispatch.evidence WHERE booking_id = $1 AND context_type = 'ACCEPTANCE' AND status = 'UPLOADED'", [bookingId]);
    assert.equal(accRows.length, 1);

    // Open dispute on F-13 -> shared disputeEvidenceCard uploads DISPUTE evidence
    await browser.hash(`#/nong-dan/F-13?booking=${bookingId}`);
    await browser.waitFor('!!document.querySelector("select[name=reason]")');
    await browser.fill('select[name=reason]', 'QUALITY');
    await browser.fill('textarea[name=details]', 'Kiểm thử thẻ chứng cứ dùng chung F-13');
    await browser.clickText('Gửi khiếu nại', 'button');
    await browser.waitFor("location.hash.startsWith('#/nong-dan/F-13?id=')", 10000);
    const disputeId = await browser.ev('new URLSearchParams(location.hash.split("?")[1]).get("id")');

    await browser.waitText('Ảnh chứng cứ khiếu nại');
    assert.equal(await browser.ev('!!document.querySelector(".farmer-file__in")'), false, 'legacy evidenceSection must be removed');
    await uploadEvFile(pngPath);
    await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
    await browser.waitFor('!!document.querySelector("img.ev-thumb-img") && document.querySelector("img.ev-thumb-img").naturalWidth > 0');
    await assertLayoutAndTouch('f13-evidence-390', 390);

    const { rows: dispRows } = await pool.query("SELECT context_type FROM dispatch.evidence WHERE dispute_id = $1 AND context_type = 'DISPUTE' AND status = 'UPLOADED'", [disputeId]);
    assert.equal(dispRows.length, 1);

    // Open dispute must lock acceptance upload on F-11
    await browser.hash(`#/nong-dan/F-11?id=${bookingId}`);
    await browser.waitText('Ảnh hồ sơ nghiệm thu');
    assert.equal(await browser.ev('!!document.querySelector("input.ev-file-input")'), false, 'F-11 upload must be locked while dispute is open');

    // H-08 preserves existing labels for HTX mediator
    await signIn(coop, 'htx', 1440);
    await browser.hash(`#/htx/H-08?id=${disputeId}`);
    await browser.clickText('Nhận hòa giải vụ việc này', 'button');
    await browser.waitText('Bằng chứng ảnh (chỉ xem)');
    await browser.clickText('Xem ảnh gốc', 'button');
    await browser.waitFor('!!document.querySelector(".modal img[src^=\\"blob:\\"]") && document.querySelector(".modal img[src^=\\"blob:\\"]").naturalWidth > 0');
    await browser.clickText('Đóng', '.modal button');
  });

  pageErrors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);
  await check('no uncaught page or unexpected console errors', async () => {
    assert.deepEqual(pageErrors, []);
    const unexpected = consoleErrors.filter((entry) => !entry.includes('ERR_INCOMPLETE_CHUNKED_ENCODING') || !entry.includes('/api/events/stream'));
    assert.deepEqual(unexpected, [], `unexpected console errors: ${unexpected.join(' | ')}`);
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
      await rm(evidenceDir, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  }
}

const failed = checks.filter((c) => !c.ok);
log(`${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  for (const f of failed) log('FAILED', f.name, '::', f.error);
  process.exitCode = 1;
} else {
  log('PASS integrated-sse-services-evidence', { shots: SHOTS });
}
