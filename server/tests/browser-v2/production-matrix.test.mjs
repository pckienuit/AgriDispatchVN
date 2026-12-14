/* global AbortController, TextDecoder */
// DEV-44 integrated production-matrix E2E suite for /v2/:
// - All 5 roles (nong-dan, htx, chu-may, tho-lai, quan-tri) x 1440px & 390px x Light & Dark Mode
// - Auth: C-01 password field geometry, F5 reload session persistence, C-02 password change & revoke, revoked reload
// - GIS: F-03 lazy Leaflet load, real mouse polygon draw, consent, save + F5 reload readback
// - VietQR: P-07 bank save, F-09 real EMVCo pixel decode via jsQR + CRC-16, failed-inspection block
// - Evidence: F-13 real DOM file upload + real disk createLocalEvidenceStore + F5 reload + blob thumbnail readback
// - SSE: real backend /api/events/stream + Last-Event-ID reconnect; frontend UI SSE delivery & reconnect probe
//
// Disposable PostgreSQL 17 (TEST_DATABASE_URL, loopback *_test) + two real loopback services + headless Chromium.
// Records `blocked` (never `skip` as PASS) for any unmerged UI hook and exits nonzero if any required check fails/blocks.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { URL } from 'node:url';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import jsQR from 'jsqr';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { createLocalEvidenceStore } from '../../src/local-evidence-store.js';
import { inspectEvidenceImage } from '../../src/evidence-image.js';
import { crc16CcittFalse } from '../../src/vietqr-emvco.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { openMatrixBrowser } from './production-matrix-cdp.mjs';

const log = (...args) => console.log('[production-matrix]', ...args);
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SHOTS = process.env.PRODUCTION_MATRIX_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-prod-matrix-shots-')));
const REPORT_PATH = process.env.MATRIX_REPORT_PATH || null;
const RUN_ID = process.env.MATRIX_RUN_ID || null;
await mkdir(SHOTS, { recursive: true });

const BLANK_TILE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PASSWORDS = ['TestPass!12345', 'MatrixPass!67890'];
const BANK = { bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0000000000', accountHolder: 'Fixture kiểm thử' };

const day0 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const at = (d, hourVn) => new Date(day0 + d * 86400000 + (hourVn - 7) * 3600000).toISOString();

function makeValidPng(width = 64, height = 64) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 3;
      raw[px] = 21;
      raw[px + 1] = 128;
      raw[px + 2] = 61;
    }
  }
  const idat = deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  inspectEvidenceImage(png, 'image/png');
  return png;
}

function tlv(text) {
  const out = {};
  for (let i = 0; i < text.length;) {
    const len = Number(text.slice(i + 2, i + 4));
    out[text.slice(i, i + 2)] = text.slice(i + 4, i + 4 + len);
    i += 4 + len;
  }
  return out;
}

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const evidenceDir = await mkdtemp(join(tmpdir(), 'agri-matrix-evidence-'));
const fixtureDir = await mkdtemp(join(tmpdir(), 'agri-matrix-files-'));
const servers = [];
const checks = [];
const screenshots = [];
const pageErrors = [];
const consoleErrors = [];
const expectedConsoleRanges = [];
const sseRequests = [];
const activeSseSockets = new Set();
const sseStreams = [];
let browser;
let origin;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function rawApi(method, path, { token, body, headers = {}, raw = null } = {}) {
  const reqHeaders = { Accept: 'application/json', ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (raw !== null) {
    payload = raw;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  return { status: res.status, data };
}

async function api(method, path, opts = {}) {
  const res = await rawApi(method, path, opts);
  assert.ok(res.status >= 200 && res.status < 300, `${method} ${path} -> ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function capture(name, opts = {}) {
  const filePath = join(SHOTS, `${name}.png`);
  const bytes = await browser.fullPageShot(filePath);
  const st = await stat(filePath);
  assert.ok(st.size > 1000, `screenshot ${name}.png unexpectedly small (${st.size} bytes)`);
  screenshots.push({
    name: `${name}.png`,
    path: filePath,
    bytes: st.size,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...opts,
  });
}

async function runCheck(id, name, { required = true } = {}, fn) {
  const started = Date.now();
  try {
    const out = await fn();
    if (out && out.blocked) {
      checks.push({ id, name, required, status: 'blocked', durationMs: Date.now() - started, reason: out.reason, detail: out.detail ?? null });
      log('BLOCKED', id, '::', out.reason);
      return;
    }
    checks.push({ id, name, required, status: 'pass', durationMs: Date.now() - started, detail: out ?? null });
    log('PASS', id);
  } catch (error) {
    const msg = String(error?.message || error).split('\n')[0].slice(0, 400);
    checks.push({ id, name, required, status: 'fail', durationMs: Date.now() - started, error: msg });
    log('FAIL', id, '::', msg);
  }
}

let webhook;

async function makeActor(role, idx, name) {
  const session = await createVerifiedSession(origin, {
    pool,
    roles: role === 'farmer' ? [] : [role],
    webhook,
    ...syntheticIdentity(idx, { prefix: `mx_${role}` }),
    password: PASSWORDS[0],
    name,
  });
  return { id: session.id, email: session.email, phone: session.phone, role, name, token: session.token, password: PASSWORDS[0] };
}

async function signInUi(who, expectedSlug) {
  await browser.send('Network.clearBrowserCookies');
  await browser.go(`${origin}/v2/?signin=${Date.now()}#/chung/C-01`);
  await browser.waitFor("location.hash.startsWith('#/chung/C-01') && !!document.querySelector('input[name=email]')");
  await browser.fill('input[name=email]', who.email);
  await browser.fill('input[name=password]', who.password);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith(${JSON.stringify(`#/${expectedSlug}/`)})`, 12000);
  await browser.settled();
}

function collectBrowserLogs() {
  if (!browser) return;
  pageErrors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);
  browser.errors.length = 0;
  browser.consoleErrors.length = 0;
}

async function readSseFrame(reader, decoder, state, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const idx = state.buf.indexOf('\n\n');
    if (idx >= 0) {
      const block = state.buf.slice(0, idx);
      state.buf = state.buf.slice(idx + 2);
      if (block.startsWith(':')) continue;
      const ev = { id: null, event: 'message', data: null };
      for (const line of block.split('\n')) {
        if (line.startsWith('id:')) ev.id = line.slice(3).trim();
        else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
        else if (line.startsWith('data:')) ev.data = line.slice(5).trim();
      }
      return ev;
    }
    const remaining = Math.max(50, deadline - Date.now());
    let timer;
    let chunk;
    try {
      chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('SSE read timeout'), { controlled: true })), remaining); }),
      ]);
    } finally {
      globalThis.clearTimeout(timer);
    }
    if (chunk.done) throw new Error('SSE stream ended unexpectedly');
    state.buf += decoder.decode(chunk.value, { stream: true });
  }
  throw Object.assign(new Error('SSE read timeout'), { controlled: true });
}

// Only a controlled quiet-window timeout returns null. Real stream errors and early END always fail the run.
async function readSseFrameOrNull(reader, decoder, state, timeoutMs) {
  try {
    return await readSseFrame(reader, decoder, state, timeoutMs);
  } catch (error) {
    if (error?.controlled) return null;
    throw error;
  }
}

// Surface the exact expression when Runtime.evaluate rejects, so syntax slips are diagnosable from the report.
async function openGuardedMatrixBrowser(opts) {
  const b = await openMatrixBrowser(opts);
  const ev = b.ev.bind(b);
  b.ev = async (expr) => {
    try {
      return await ev(expr);
    } catch (error) {
      throw new Error(`${error.message} :: expr=${String(expr).replace(/\s+/g, ' ').slice(0, 200)}`, { cause: error });
    }
  };
  return b;
}

const matrixSummary = [];

// O-03's result is a native card link, not a .btn. Check the real target, not an empty-state exemption.
async function operatorJobReachable(jobLink, tag) {
  await browser.ev("document.querySelector('#main').scrollIntoView({ block: 'end' }); window.scrollTo(0, document.documentElement.scrollHeight)");
  await browser.sleep(150);
  await assertControlReachable(jobLink, tag);
}

async function assertControlReachable(selector, tag) {
  const reach = await browser.ev(`(() => {
    const link = document.querySelector(${JSON.stringify(selector)});
    const r = link.getBoundingClientRect();
    const coveredByBar = [...document.querySelectorAll('.tabbar, .actionbar, .mbar, .topbar')].some((bar) => {
      if (!['fixed', 'sticky'].includes(getComputedStyle(bar).position)) return false;
      const b = bar.getBoundingClientRect();
      return b.width > 0 && b.height > 0 && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top;
    });
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { inViewport: r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1,
      coveredByBar, hit: link.contains(hit) };
  })()`);
  assert.deepEqual(reach, { inViewport: true, coveredByBar: false, hit: true }, `${tag} ${selector} unreachable: ${JSON.stringify(reach)}`);
}

async function pressMatrixKey(key, windowsVirtualKeyCode, text) {
  const params = { key, code: key, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(text ? { text } : {}) });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
}

try {
  await migrate(pool);
  await seedCatalog(pool);

  const samplePng = makeValidPng(64, 64);
  const samplePngSha = createHash('sha256').update(samplePng).digest('hex');
  const samplePngPath = join(fixtureDir, 'evidence-sample.png');
  await writeFile(samplePngPath, samplePng);

  const store = createLocalEvidenceStore({ rootDir: evidenceDir });
  webhook = await startOtpWebhook();

  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({
    pool,
    internalServiceToken: secret,
    throttle: { loginIpMax: 1000, loginEmailMax: 1000 },
    otpEnv: webhook.otpEnv,
  }));
  const bookingApp = createApp({
    pool,
    accountServiceUrl: accountUrl,
    internalServiceToken: secret,
    evidenceStore: store,
  });
  // Same-origin proxy: tracks every SSE stream generation (query cursor, Last-Event-ID header, frames written).
  const appServer = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/api/events/stream')) {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      const stream = {
        id: sseStreams.length + 1,
        url: req.url,
        queryLastEventId: parsed.searchParams.get('lastEventId'),
        headerLastEventId: req.headers['last-event-id'] ?? null,
        openedAt: Date.now(),
        closedAt: null,
        status: null,
        frames: [],
      };
      sseStreams.push(stream);
      sseRequests.push(stream);
      activeSseSockets.add(res.socket);
      const write = res.write.bind(res);
      res.write = (chunk, ...rest) => {
        try { stream.frames.push(String(chunk)); } catch { /* ignore */ }
        return write(chunk, ...rest);
      };
      res.on('close', () => {
        stream.closedAt = Date.now();
        activeSseSockets.delete(res.socket);
      });
      res.on('finish', () => { stream.status = res.statusCode; });
    }
    bookingApp(req, res);
  });
  servers.push(appServer);
  appServer.listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  origin = `http://127.0.0.1:${appServer.address().port}`;
  log('disposable DB + real local evidence store + two-service API ready', { db: db.name });

  // Actors for all 5 roles
  const farmer = await makeActor('farmer', 10, 'Nông dân Matrix');
  const coop = await makeActor('coop', 11, 'HTX Matrix');
  const provider = await makeActor('provider', 12, 'Chủ máy Matrix');
  const operator = await makeActor('operator', 13, 'Thợ lái Matrix');
  const admin = await makeActor('admin', 14, 'Quản trị Matrix');
  const outsider = await makeActor('farmer', 15, 'Nông dân Ngoài');

  const services = (await api('GET', '/api/services?limit=100')).items;
  const harvestSvc = services.find((s) => s.code === 'harvest-combine');
  assert.ok(harvestSvc, 'harvest-combine seeded');

  // Seed machine & hired operator for realistic 5-role operations
  const machine = (await api('POST', '/api/machines', { token: provider.token, body: { name: 'Máy gặt Kubota Matrix', type: 'harvester' } })).machine;
  const { job } = await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: 'Tuyển thợ gặt Matrix', locality: 'Thoại Sơn, An Giang', capacity: 1, startAt: at(1, 6), endAt: at(30, 18), wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: at(30, 18), lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' },
  });
  const { application } = await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} });
  const { offer } = await api('POST', `/api/applications/${application.id}/offers`, { token: provider.token, body: {} });
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });

  // -------------------------------------------------------------------------
  // 1. AUTH: C-01 password field geometry, F5 reload session, C-02 change password & revoke
  // -------------------------------------------------------------------------
  browser = await openGuardedMatrixBrowser({ width: 390, height: 844, mobile: true, colorScheme: 'light' });
  await runCheck('auth-password-geometry-reload', 'C-01 password field geometry, F5 reload persistence, C-02 password change & revoke', { required: true }, async () => {
    await browser.go(`${origin}/v2/#/chung/C-01`);
    await browser.waitFor("!!document.querySelector('input[name=email]')");
    const box = await browser.ev(`(() => {
      const r = (el) => { const x = el.getBoundingClientRect(); return { l: x.left, r: x.right, t: x.top, b: x.bottom, w: x.width, h: x.height }; };
      const toggle = document.querySelector('.password-toggle');
      const t = r(toggle);
      return {
        email: r(document.querySelector('input[name=email]')),
        pass: r(document.querySelector('input[name=password]')),
        toggle: t,
        onTop: document.elementFromPoint(t.l + t.w / 2, t.t + t.h / 2) === toggle,
      };
    })()`);
    assert.ok(Math.abs(box.pass.l - box.email.l) < 1 && Math.abs(box.pass.w - box.email.w) < 1, `password width/left mismatch: ${JSON.stringify(box)}`);
    assert.ok(box.toggle.l >= box.pass.l && box.toggle.r <= box.pass.r && box.toggle.t >= box.pass.t && box.toggle.b <= box.pass.b, `toggle outside password input: ${JSON.stringify(box)}`);
    assert.ok(box.toggle.w >= 44 && box.toggle.h >= 44, `toggle < 44px: ${JSON.stringify(box.toggle)}`);
    assert.equal(box.onTop, true, 'toggle covered by another element');

    await browser.fill('input[name=password]', 'Probe123');
    await browser.click('.password-toggle');
    assert.equal(await browser.ev("document.querySelector('input[name=password]').type"), 'text');
    await browser.click('.password-toggle');
    assert.equal(await browser.ev("document.querySelector('input[name=password]').type"), 'password');
    await capture('c01-password-geometry-390', { role: 'chung', viewport: '390x844', theme: 'light' });

    // Sign in and verify F5 reload keeps session
    await browser.fill('input[name=email]', farmer.email);
    await browser.fill('input[name=password]', farmer.password);
    await browser.click('form button[type=submit]');
    await browser.waitFor("location.hash.startsWith('#/nong-dan/')");
    await browser.settled();

    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    await browser.waitFor("location.hash.startsWith('#/nong-dan/')");
    await browser.settled();

    // Second device token before password change
    const otherRes = await api('POST', '/api/auth/login', { body: { email: farmer.email, password: farmer.password } });
    await browser.hash('#/nong-dan/C-02');
    await browser.waitText('Đổi mật khẩu');
    await browser.fill('input[name=currentPassword]', farmer.password);
    await browser.fill('input[name=newPassword]', PASSWORDS[1]);
    await browser.click('form:has(#change-password-error) button[type=submit]');
    await browser.waitText('Đã đổi mật khẩu và đăng xuất các thiết bị khác');

    assert.equal((await rawApi('GET', '/api/me', { token: otherRes.token })).status, 401, 'other device token still alive');
    assert.equal((await rawApi('POST', '/api/auth/login', { body: { email: farmer.email, password: PASSWORDS[0] } })).status, 401, 'old password still works');
    const freshLogin = await api('POST', '/api/auth/login', { body: { email: farmer.email, password: PASSWORDS[1] } });
    farmer.password = PASSWORDS[1];
    farmer.token = freshLogin.token;

    // Reload keeps current browser session after password change
    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    await browser.waitFor("location.hash.startsWith('#/nong-dan/C-02')");
    await browser.waitText('Phiên đăng nhập');

    // Revoking current browser session forces redirect to C-01 on F5 reload
    const sessList = (await api('GET', '/api/auth/sessions', { token: farmer.token })).sessions;
    const browserSess = sessList.find((s) => !s.revokedAt && !s.isCurrent && /HeadlessChrome/.test(s.userAgent || ''));
    assert.ok(browserSess, 'headless browser session not listed');
    assert.equal((await rawApi('DELETE', `/api/auth/sessions/${browserSess.id}`, { token: farmer.token })).status, 204);

    const errStart = consoleErrors.length + browser.consoleErrors.length;
    await browser.send('Page.reload');
    await browser.waitFor("location.hash.startsWith('#/chung/C-01')");
    await browser.waitFor("!!document.querySelector('input[name=password]')");
    collectBrowserLogs();
    expectedConsoleRanges.push({ start: errStart, end: consoleErrors.length, pattern: /status of 401\b.*\/api\/(me|role-requests|auth\/sessions)/ });

    return { passwordChanged: true, sessionReloadSurvived: true, revokedReloadRedirected: true };
  });
  collectBrowserLogs();
  await browser.close();
  browser = null;

  // -------------------------------------------------------------------------
  // 2. GIS F-03: lazy Leaflet load, real mouse polygon draw, save + F5 reload readback
  // -------------------------------------------------------------------------
  browser = await openGuardedMatrixBrowser({ width: 1440, height: 900, mobile: false, colorScheme: 'light' });
  await runCheck('gis-f03-polygon-reload', 'F-03 Leaflet polygon draw, consent, DB area calculation, and F5 reload persistence', { required: true }, async () => {
    const tileUrls = [];
    browser.on('Fetch.requestPaused', ({ requestId, request }) => {
      tileUrls.push(request.url);
      browser.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
        body: BLANK_TILE_PNG,
      });
    });
    await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*tile.openstreetmap.org*' }, { urlPattern: '*arcgisonline.com*' }] });

    await signInUi(farmer, 'nong-dan');
    await browser.hash('#/nong-dan/F-03');
    await browser.waitText('Vẽ ranh trên bản đồ');
    assert.equal(await browser.ev("!!document.querySelector('.leaflet-container')"), false, 'Leaflet loaded before farmer asked');
    assert.equal(tileUrls.length, 0, 'tile requested before opening map');

    await browser.clickText('Vẽ ranh trên bản đồ', 'button');
    await browser.waitFor("!!document.querySelector('.leaflet-container') && document.querySelectorAll('.leaflet-tile').length > 0");
    await browser.ev("document.querySelector('.field-map__canvas').scrollIntoView({ block: 'center' })");
    await browser.sleep(200);
    const rect = await browser.ev("(() => { const b = document.querySelector('.field-map__canvas').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()");
    for (const [fx, fy] of [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]) {
      const pt = { x: rect.x + rect.w * fx, y: rect.y + rect.h * fy };
      await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
      await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
      await browser.sleep(150);
    }
    assert.equal(await browser.ev("document.querySelectorAll('.field-map__vertex').length"), 4, 'expected 4 drawn vertices');

    await browser.fill('input[name=name]', 'Thửa đa giác Matrix');
    await browser.fill('input[name=locality]', 'Thoại Sơn, An Giang');
    await browser.ev("document.querySelector('input[name=locationConsent]').click()");
    await browser.ev("document.querySelector('input[name=name]').form.requestSubmit()");
    await browser.waitFor("location.hash.startsWith('#/nong-dan/F-02')");
    await browser.settled();

    const rows = (await pool.query('SELECT id, area_m2, calculated_area_m2, boundary_geojson FROM dispatch.fields WHERE owner_id = $1 ORDER BY created_at DESC', [farmer.id])).rows;
    assert.ok(rows.length >= 1, 'field missing in PostgreSQL');
    const saved = rows[0];
    assert.ok(Number(saved.calculated_area_m2) > 0, 'calculated_area_m2 not populated');
    assert.equal(Number(saved.area_m2), Number(saved.calculated_area_m2));
    const ring = saved.boundary_geojson.coordinates[0];
    assert.equal(ring.length, 5, 'polygon ring must be closed with 5 positions');
    assert.deepEqual(ring[0], ring.at(-1), 'polygon ring must be explicitly closed');
    const distinct = new Set(ring.slice(0, 4).map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`));
    assert.equal(distinct.size, 4, `expected 4 distinct drawn vertices, got ${distinct.size}`);
    for (const [lng, lat] of ring) {
      assert.equal(Number.isFinite(lng) && Number.isFinite(lat), true, `non-numeric coordinate ${JSON.stringify([lng, lat])}`);
      assert.ok(lng >= 102 && lng <= 110 && lat >= 8 && lat <= 24, `coordinate outside Vietnam bbox: ${lng},${lat}`);
    }

    await browser.hash(`#/nong-dan/F-03?id=${saved.id}`);
    await browser.waitFor("document.querySelectorAll('.field-map__vertex').length === 4");
    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    await browser.waitFor("document.querySelectorAll('.field-map__vertex').length === 4", 12000);
    assert.equal(await browser.ev("!!document.querySelector('.leaflet-overlay-pane path')"), true, 'saved polygon is not rendered after reload');
    await capture('f03-polygon-reload-1440', { role: 'nong-dan', viewport: '1440x900', theme: 'light' });
    await browser.send('Fetch.disable');
    return { fieldId: saved.id, calculatedAreaM2: saved.calculated_area_m2 };
  });
  collectBrowserLogs();

  // -------------------------------------------------------------------------
  // 3. VIETQR: P-07 bank account save, F-09 blocked inspection & real EMVCo QR decode
  // -------------------------------------------------------------------------
  const mkBooking = async (name, d, inspectResult) => {
    const { field } = await api('POST', '/api/fields', { token: farmer.token, body: { name, locality: 'Thoại Sơn, An Giang', areaM2: 12000 } });
    const { booking } = await api('POST', '/api/bookings', {
      token: farmer.token,
      headers: { 'Idempotency-Key': `matrix-bk-${randomBytes(6).toString('hex')}` },
      body: { fieldId: field.id, serviceId: harvestSvc.id, startAt: at(d, 8), endAt: at(d, 12) },
    });
    await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
    const pkg = (await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [booking.id] } })).package;
    await api('POST', `/api/packages/${pkg.id}/claim`, { token: provider.token, body: { machineId: machine.id, operatorId: operator.id } });
    await api('POST', `/api/packages/${pkg.id}/deposit-call-confirmation`, { token: coop.token, body: {} });
    await api('POST', `/api/bookings/${booking.id}/readiness`, { token: farmer.token, body: { drained: true, mature: true, intakeReady: true } });
    await api('POST', `/api/bookings/${booking.id}/inspections`, {
      token: coop.token,
      body: inspectResult === 'FAILED' ? { result: 'FAILED', reason: 'Đường vào còn ngập' } : { result: 'PASSED' },
    });
    return { bookingId: booking.id, pkgId: pkg.id };
  };
  const passedBk = await mkBooking('Thửa VietQR Đạt', 15, 'PASSED');
  const failedBk = await mkBooking('Thửa VietQR Trượt', 17, 'FAILED');

  await runCheck('vietqr-emvco-decode-and-block', 'P-07 bank save, F-09 failed-inspection block, and real jsQR EMVCo decode', { required: true }, async () => {
    await signInUi(provider, 'chu-may');
    await browser.hash('#/chu-may/P-07');
    await browser.waitText('Tài khoản nhận cọc');
    await browser.fill('input[name=bankBin]', BANK.bankBin);
    await browser.fill('input[name=bankName]', BANK.bankName);
    await browser.fill('input[name=accountNumber]', BANK.accountNumber);
    await browser.fill('input[name=accountHolder]', BANK.accountHolder);
    await browser.ev("document.querySelector('input[name=bankBin]').form.requestSubmit()");
    await browser.waitText('Đang dùng');

    await browser.viewport(390, 844, true);
    await signInUi(farmer, 'nong-dan');

    // Blocked on failed inspection
    await browser.hash(`#/nong-dan/F-09?id=${failedBk.bookingId}`);
    await browser.waitText('Ruộng chưa đạt kiểm tra thực địa của HTX.');
    assert.equal(await browser.ev("document.querySelector('main').innerText.includes('Hiện mã VietQR')"), false);
    assert.equal(await browser.ev("!!document.querySelector('input[name=reference]')"), false);
    const refused = await rawApi('POST', `/api/bookings/${failedBk.bookingId}/vietqr`, { token: farmer.token, body: {} });
    assert.equal(refused.status, 409, `blocked VietQR must be 409, got ${refused.status}`);
    assert.equal(refused.data?.error?.code, 'FIELD_INSPECTION_NOT_PASSED');
    await capture('f09-vietqr-blocked-390', { role: 'nong-dan', viewport: '390x844', theme: 'light' });

    // Real QR pixel decode via jsQR
    await browser.hash(`#/nong-dan/F-09?id=${passedBk.bookingId}`);
    await browser.waitText('Hiện mã VietQR');
    await browser.clickText('Hiện mã VietQR', 'button');
    await browser.waitFor("!![...document.images].find((i) => i.alt === 'Mã VietQR chuyển cọc cho chủ máy' && i.naturalWidth > 0)");
    const b64 = await browser.ev(`(() => {
      const size = 448;
      const img = [...document.images].find((i) => i.alt === 'Mã VietQR chuyển cọc cho chủ máy');
      const c = document.createElement('canvas'); c.width = c.height = size;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, size, size); g.drawImage(img, 0, 0, size, size);
      const d = g.getImageData(0, 0, size, size).data; let s = '';
      for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
      return btoa(s);
    })()`);
    const decoded = jsQR(new Uint8ClampedArray(Buffer.from(b64, 'base64')), 448, 448);
    assert.ok(decoded, 'VietQR image not decodable by jsQR');
    const payload = decoded.data;
    assert.equal(payload.slice(-4), crc16CcittFalse(payload.slice(0, -4)), 'VietQR CRC mismatch');
    const top = tlv(payload);
    const account = tlv(tlv(top['38'])['01']);
    const { snapshot } = await api('GET', `/api/bookings/${passedBk.bookingId}/deposit`, { token: farmer.token });
    const shownNote = await browser.ev("(() => { const dt = [...document.querySelectorAll('dt')].find((x) => x.textContent === 'Nội dung chuyển khoản'); return dt?.nextElementSibling?.textContent; })()");
    assert.deepEqual(
      { bin: account['00'], number: account['01'], amount: top['54'], note: tlv(top['62'])['08'] },
      { bin: BANK.bankBin, number: BANK.accountNumber, amount: String(snapshot.expectedDepositVnd), note: shownNote },
    );
    await capture('f09-vietqr-decoded-390', { role: 'nong-dan', viewport: '390x844', theme: 'light' });
    return { decodedLength: payload.length, expectedDepositVnd: snapshot.expectedDepositVnd };
  });
  collectBrowserLogs();

  // -------------------------------------------------------------------------
  // 4. EVIDENCE: F-13 real file upload + createLocalEvidenceStore + F5 reload + blob thumbnail readback
  // -------------------------------------------------------------------------
  let createdDisputeId;
  await runCheck('evidence-upload-real-readback', 'F-13 real PNG file upload, disk store persistence, F5 reload, and blob thumbnail readback', { required: true }, async () => {
    await browser.hash(`#/nong-dan/F-13?booking=${passedBk.bookingId}`);
    await browser.waitFor("!!document.querySelector('select[name=reason]')");
    await browser.fill('select[name=reason]', 'QUALITY');
    await browser.fill('textarea[name=details]', 'Kiểm thử tải ảnh chứng cứ Matrix thật');
    await browser.clickText('Gửi khiếu nại', 'button');
    await browser.waitFor("location.hash.startsWith('#/nong-dan/F-13?id=')", 12000);
    createdDisputeId = await browser.ev('new URLSearchParams(location.hash.split("?")[1]).get("id")');

    await browser.waitFor("!!document.querySelector('input.ev-file-input[name=file]')");
    await browser.setFiles('input.ev-file-input', [samplePngPath]);
    await browser.waitFor("document.body.innerText.includes('Đã lưu trên máy chủ: 1/10 ảnh.')", 15000);

    const dbEv = (await pool.query("SELECT id, status, sha256, content_type, byte_size, object_key FROM dispatch.evidence WHERE dispute_id = $1 AND status = 'UPLOADED'", [createdDisputeId])).rows;
    assert.equal(dbEv.length, 1, 'uploaded evidence row missing in PG');
    const storedBlob = await store.get(dbEv[0].object_key);
    const storedBytes = Buffer.isBuffer(storedBlob.bytes) ? storedBlob.bytes : Buffer.from(storedBlob.bytes);
    assert.equal(createHash('sha256').update(storedBytes).digest('hex'), dbEv[0].sha256, 'DB sha256 must match stored bytes');
    assert.equal(storedBytes.length, Number(dbEv[0].byte_size), 'DB byte_size must match stored bytes');
    assert.equal(dbEv[0].content_type, 'image/jpeg', `client re-encode should upload JPEG, got ${dbEv[0].content_type}`);
    assert.notEqual(dbEv[0].sha256, samplePngSha, 'stored bytes must be the re-encoded upload, not the raw fixture');

    // Reload and verify thumbnail + original content readback through real local evidence store
    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    await browser.waitFor("!![...document.images].find((i) => i.className === 'ev-thumb-img' && i.src.startsWith('blob:') && i.naturalWidth > 0)", 15000);
    await browser.clickText('Xem ảnh', 'button');
    await browser.waitFor("!![...document.images].find((i) => i.className === 'ev-modal-img' && i.src.startsWith('blob:') && i.naturalWidth > 0)", 12000);
    await browser.clickText('Đóng', 'button');

    // Verify original binary bytes match the stored SHA-256 and outsider gets 404
    const origRes = await fetch(`${origin}/api/evidence/${dbEv[0].id}/content`, { headers: { Authorization: `Bearer ${farmer.token}` } });
    assert.equal(origRes.status, 200);
    const origBytes = Buffer.from(await origRes.arrayBuffer());
    assert.equal(createHash('sha256').update(origBytes).digest('hex'), dbEv[0].sha256);
    assert.equal((await rawApi('GET', `/api/evidence/${dbEv[0].id}/content`, { token: outsider.token })).status, 404);
    await capture('f13-evidence-readback-390', { role: 'nong-dan', viewport: '390x844', theme: 'light' });
    return { disputeId: createdDisputeId, evidenceId: dbEv[0].id, sha256: dbEv[0].sha256, contentType: dbEv[0].content_type };
  });
  collectBrowserLogs();

  const migrationsList = await readdir(join(REPO_ROOT, 'db/migrations'));
  const has031 = migrationsList.some((f) => f.startsWith('031_'));
  await runCheck('evidence-031-contexts', 'Migration 031 non-dispute evidence contexts integrated at runtime (inspection/shift/acceptance)', { required: true }, async () => {
    // 031 is part of the integrated matrix; missing migration must block, never turn optional.
    if (!has031) return { blocked: true, reason: 'Migration 031 missing from db/migrations; 031 is required for integrated evidence contexts' };

    const { field: ctxField } = await api('POST', '/api/fields', { token: farmer.token, body: { name: 'Thửa ngữ cảnh 031', locality: 'Thoại Sơn', areaM2: 9000 } });
    const { booking: ctxBk } = await api('POST', '/api/bookings', {
      token: farmer.token,
      headers: { 'Idempotency-Key': `ctx031-${randomBytes(6).toString('hex')}` },
      body: { fieldId: ctxField.id, serviceId: harvestSvc.id, startAt: at(21, 8), endAt: at(21, 12) },
    });

    const inspFarmer = await rawApi('GET', `/api/bookings/${ctxBk.id}/inspection-evidence`, { token: farmer.token });
    assert.equal(inspFarmer.status, 200, `inspection-evidence list must be wired for booking owner, got ${inspFarmer.status}`);
    assert.equal(Array.isArray(inspFarmer.data?.items), true, 'inspection-evidence must return an items array');
    assert.equal(inspFarmer.data.canUpload, false, 'farmer must never get upload rights on inspection evidence');

    const inspOutsider = await rawApi('GET', `/api/bookings/${ctxBk.id}/inspection-evidence`, { token: outsider.token });
    assert.equal(inspOutsider.status, 404, `outsider must not read inspection evidence, got ${inspOutsider.status}`);

    // Coop is not yet the coordinator: upload must be refused with a business code, not fabricated success.
    const inspCoopBefore = await rawApi('POST', `/api/bookings/${ctxBk.id}/inspection-evidence`, {
      token: coop.token,
      headers: { 'Content-Type': 'image/png', Accept: 'application/json' },
      raw: samplePng,
    });
    assert.ok([403, 404, 409].includes(inspCoopBefore.status), `ungrouped inspection upload must be refused, got ${inspCoopBefore.status}`);
    assert.match(String(inspCoopBefore.data?.error?.code ?? ''), /^[A-Z_]{3,}$/, `refusal must carry a business error code, got ${JSON.stringify(inspCoopBefore.data)}`);

    const accFarmer = await rawApi('GET', `/api/bookings/${ctxBk.id}/acceptance-evidence`, { token: farmer.token });
    assert.equal(accFarmer.status, 200, `acceptance-evidence list must be wired for booking owner, got ${accFarmer.status}`);
    assert.equal(Array.isArray(accFarmer.data?.items), true, 'acceptance-evidence must return an items array');
    const accUploadBefore = await rawApi('POST', `/api/bookings/${ctxBk.id}/acceptance-evidence`, {
      token: farmer.token,
      headers: { 'Content-Type': 'image/png', Accept: 'application/json' },
      raw: samplePng,
    });
    assert.equal(accUploadBefore.status, 409, `acceptance upload before shift completion must be 409, got ${accUploadBefore.status}`);
    assert.ok(['BOOKING_UNAVAILABLE', 'SHIFT_NOT_COMPLETED'].includes(accUploadBefore.data?.error?.code), `unexpected acceptance gate code: ${JSON.stringify(accUploadBefore.data)}`);

    // Shift context route must be mounted (express JSON 404 body), not merely absent from the router stack.
    const shiftProbe = await rawApi('GET', '/api/shifts/00000000-0000-4000-8000-000000000000/evidence', { token: operator.token });
    assert.equal(shiftProbe.status, 404, `shift evidence route must be mounted (404 for unknown shift), got ${shiftProbe.status}`);
    assert.equal(typeof shiftProbe.data?.error?.code, 'string', `mounted API 404 must carry a JSON error code, got ${JSON.stringify(shiftProbe.data).slice(0, 120)}`);

    return { inspectionStatus: inspFarmer.status, acceptanceStatus: accFarmer.status, shiftRouteMounted: true };
  });

  // -------------------------------------------------------------------------
  // 5. SSE: backend cursor replay on a clean recipient + exact payloads
  // -------------------------------------------------------------------------
  await runCheck('sse-backend-stream', 'Backend /api/events/stream exact delivery, full replay through unread_sync, and recipient isolation', { required: true }, async () => {
    const cleanFarmer = await makeActor('farmer', 30, 'Nông dân SSE sạch');
    const decoder = new TextDecoder();
    const openStream = async (token, lastEventId = null) => {
      const controller = new AbortController();
      const headers = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' };
      if (lastEventId) headers['Last-Event-ID'] = lastEventId;
      const res = await fetch(`${origin}/api/events/stream`, { headers, signal: controller.signal });
      assert.equal(res.status, 200, 'SSE stream must answer 200');
      return { controller, reader: res.body.getReader(), state: { buf: '' } };
    };
    // Reads domain frames until the terminal unread_sync frame, so a third event cannot be dropped by a fixed count.
    const readReplay = async (stream, timeoutMs = 8000) => {
      const frames = [];
      let sync = null;
      while (!sync) {
        const ev = await readSseFrame(stream.reader, decoder, stream.state, timeoutMs);
        if (ev.id) frames.push(ev);
        else if (ev.event === 'unread_sync') sync = JSON.parse(ev.data);
      }
      return { frames, sync };
    };

    // Fresh recipient: baseline must be zero unread and no backlog events.
    const s1 = await openStream(cleanFarmer.token);
    try {
      const baseline = await readSseFrame(s1.reader, decoder, s1.state, 8000);
      assert.equal(baseline.id, null, `clean recipient must not receive backlog event frames, got id ${baseline.id}`);
      assert.equal(baseline.event, 'unread_sync', `expected initial unread_sync, got ${baseline.event}`);
      assert.equal(JSON.parse(baseline.data).unreadCount, 0, 'clean recipient must start with unreadCount 0');

      const { field: sseField } = await api('POST', '/api/fields', { token: cleanFarmer.token, body: { name: 'Thửa SSE sạch', locality: 'Thoại Sơn', areaM2: 10000 } });
      const { booking: sseBk } = await api('POST', '/api/bookings', {
        token: cleanFarmer.token,
        headers: { 'Idempotency-Key': `sse-${randomBytes(6).toString('hex')}` },
        body: { fieldId: sseField.id, serviceId: harvestSvc.id, startAt: at(22, 8), endAt: at(22, 12) },
      });

      // Exactly one live event: BOOKING_REQUESTED bound to this booking, with a fresh id.
      const live = await readSseFrame(s1.reader, decoder, s1.state, 10000);
      assert.equal(live.event, 'BOOKING_REQUESTED', `first live event must be BOOKING_REQUESTED, got ${live.event}`);
      assert.ok(live.id && /^[1-9]\d{0,18}$/.test(live.id), `live event must carry numeric id, got ${live.id}`);
      const livePayload = JSON.parse(live.data);
      assert.equal(livePayload.id, live.id, 'frame id must equal payload id');
      assert.equal(livePayload.eventType, 'BOOKING_REQUESTED');
      assert.equal(livePayload.entityType, 'booking');
      assert.equal(livePayload.entityId, sseBk.id, 'event must target the exact booking');
      assert.equal(livePayload.payload?.state, 'REQUESTED', `unexpected state payload ${JSON.stringify(livePayload.payload)}`);
      const cursor = live.id;
      s1.controller.abort();

      // Mutations while the recipient is disconnected: coordinator + package (which also groups the booking).
      await api('POST', `/api/bookings/${sseBk.id}/coordinator`, { token: cleanFarmer.token, body: { coordinatorId: coop.id } });
      const { package: ssePkg } = await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [sseBk.id] } });

      // Expected delivery is read from the DB per recipient, never inferred from what the stream happens to send.
      const expected = (await pool.query(
        `SELECT id::text AS id, event_type, entity_type, entity_id FROM dispatch.user_notifications
         WHERE recipient_user_id = $1 AND id > $2 ORDER BY id`,
        [cleanFarmer.id, cursor],
      )).rows;
      assert.ok(expected.length >= 3, `disconnected window should create at least 3 notifications, got ${expected.length}`);
      assert.equal(expected.some((row) => row.event_type === 'BOOKING_GROUPED'), true, 'DB is missing the BOOKING_GROUPED notification');
      assert.equal(expected.some((row) => row.event_type === 'COORDINATOR_ASSIGNED'), true, 'DB is missing COORDINATOR_ASSIGNED');
      assert.equal(expected.some((row) => row.event_type === 'PACKAGE_OPEN'), true, 'DB is missing PACKAGE_OPEN');

      const s2 = await openStream(cleanFarmer.token, cursor);
      let replay;
      try {
        replay = await readReplay(s2);
      } finally {
        s2.controller.abort();
      }
      assert.equal(replay.frames.length, expected.length, `reconnect must replay every missed event (${expected.length}), got ${replay.frames.length}`);
      replay.frames.forEach((frame, i) => {
        const payload = JSON.parse(frame.data);
        assert.equal(frame.id, expected[i].id, `frame ${i} id mismatch`);
        assert.equal(frame.event, expected[i].event_type, `frame ${i} event mismatch`);
        assert.equal(payload.eventType, expected[i].event_type, `frame ${i} payload eventType mismatch`);
        assert.equal(payload.entityId, expected[i].entity_id, `frame ${i} entityId mismatch`);
        assert.ok(BigInt(frame.id) > BigInt(cursor), `replayed id ${frame.id} must be after cursor ${cursor}`);
        assert.notEqual(payload.eventType, 'BOOKING_REQUESTED', 'reconnect must never replay the pre-disconnect event');
        assert.equal(payload.recipientId ?? null, null, 'notification DTO must not leak other recipients');
      });
      const totalUnread = (await pool.query('SELECT count(*)::int AS n FROM dispatch.user_notifications WHERE recipient_user_id = $1 AND read_at IS NULL', [cleanFarmer.id])).rows[0].n;
      assert.equal(replay.sync.unreadCount, totalUnread, `unread_sync ${replay.sync.unreadCount} != DB unread ${totalUnread}`);
      assert.equal(totalUnread, expected.length + 1, 'clean recipient unread count must be live event plus replay set');

      // Reconnecting from the newest delivered id must not resend anything: first frame is unread_sync, then silence.
      const lastId = expected.at(-1).id;
      const s3 = await openStream(cleanFarmer.token, lastId);
      try {
        const again = await readSseFrame(s3.reader, decoder, s3.state, 8000);
        assert.equal(again.id, null, `no event may replay past cursor ${lastId}, got ${JSON.stringify(again)}`);
        assert.equal(again.event, 'unread_sync');
        const quiet = await readSseFrameOrNull(s3.reader, decoder, s3.state, 2000);
        assert.equal(quiet, null, `stream must stay quiet after cursor ${lastId}, got ${JSON.stringify(quiet)}`);
      } finally {
        s3.controller.abort();
      }

      // Recipient isolation: an unrelated farmer must see no frame for another recipient's booking transition.
      const outsiderRowsBefore = (await pool.query(
        "SELECT count(*)::int AS n FROM dispatch.user_notifications WHERE recipient_user_id = $1 AND entity_id IN ($2, $3)",
        [outsider.id, sseBk.id, ssePkg.id],
      )).rows[0].n;
      assert.equal(outsiderRowsBefore, 0, 'outsider must have no notification rows for that booking/package');
      const s4 = await openStream(outsider.token);
      try {
        const outsiderBaseline = await readSseFrame(s4.reader, decoder, s4.state, 8000);
        assert.equal(outsiderBaseline.event, 'unread_sync');
        await api('POST', `/api/bookings/${sseBk.id}/readiness`, { token: cleanFarmer.token, body: { drained: true, mature: true, intakeReady: true } });
        const leak = await readSseFrameOrNull(s4.reader, decoder, s4.state, 2500);
        assert.equal(leak, null, `outsider must not receive another recipient's event: ${JSON.stringify(leak)}`);
        const outsiderRowsAfter = (await pool.query(
          "SELECT count(*)::int AS n FROM dispatch.user_notifications WHERE recipient_user_id = $1 AND entity_id IN ($2, $3)",
          [outsider.id, sseBk.id, ssePkg.id],
        )).rows[0].n;
        assert.equal(outsiderRowsAfter, 0, 'outsider notification rows appeared after a foreign mutation');
      } finally {
        s4.controller.abort();
      }

      return { firstCursor: cursor, replayedIds: replay.frames.map((e) => e.id), unreadCount: replay.sync.unreadCount, outsiderGotNothing: true };
    } finally {
      s1.controller.abort();
    }
  });

  await runCheck('sse-ui-delivery-reconnect', 'Integrated /v2/ SSE live delivery, exact browser frames, cursor reconnect across an offline mutation, dedupe and logout close', { required: true }, async () => {
    await browser.viewport(1440, 900, false);
    const uiFarmer = await makeActor('farmer', 31, 'Nông dân SSE UI sạch');
    const sseResponses = () => browser.responses.filter((r) => r.url.includes('/api/events/stream'));
    const framesFor = (requestId) => browser.sseFrames.filter((f) => f.requestId === requestId);
    const notifRequests = () => browser.requests.filter((r) => r.url.includes('/api/notifications')).length;
    const waitFor = async (probe, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = await probe();
        if (value) return value;
        await browser.sleep(100);
      }
      throw new Error(`timeout waiting for ${label}`);
    };

    const baselineStreams = sseResponses().length;
    await signInUi(uiFarmer, 'nong-dan');
    await browser.hash('#/nong-dan/C-03');
    await browser.waitFor("!!document.querySelector('.notif-head')", 10000);

    // A successful SSE response for THIS actor's freshly signed-in page is the baseline, not merely a request.
    const firstStream = await waitFor(
      () => sseResponses().slice(baselineStreams).find((r) => r.status === 200 && String(r.mimeType).includes('text/event-stream')),
      10000,
      'SSE 200 response with text/event-stream',
    );
    assert.equal(framesFor(firstStream.requestId).filter((f) => f.eventId).length, 0, 'clean actor must start with no stream backlog frames');

    const baseline = await api('GET', '/api/notifications?limit=20&offset=0', { token: uiFarmer.token });
    assert.deepEqual(baseline.items, [], 'clean actor must have no notification backlog');
    assert.equal(baseline.unreadCount, 0);
    assert.equal(Number(await browser.ev("document.querySelector('.notif-badge')?.dataset.unread || 0")), 0);

    const restBeforeLive = notifRequests();
    const { field: uiField } = await api('POST', '/api/fields', { token: uiFarmer.token, body: { name: 'Ruộng SSE UI', locality: 'Thoại Sơn', areaM2: 8500 } });
    const { booking: uiBooking } = await api('POST', '/api/bookings', {
      token: uiFarmer.token,
      headers: { 'Idempotency-Key': `ui-sse-${randomBytes(6).toString('hex')}` },
      body: { fieldId: uiField.id, serviceId: harvestSvc.id, startAt: at(23, 8), endAt: at(23, 12) },
    });
    const liveRow = (await pool.query(
      "SELECT id::text AS id FROM dispatch.user_notifications WHERE recipient_user_id = $1 AND event_type = 'BOOKING_REQUESTED' AND entity_id = $2",
      [uiFarmer.id, uiBooking.id],
    )).rows[0];
    assert.ok(liveRow, 'live BOOKING_REQUESTED row missing in PG');

    const liveFrame = await waitFor(
      () => framesFor(firstStream.requestId).find((f) => f.eventName === 'BOOKING_REQUESTED' && f.eventId === liveRow.id),
      12000,
      'BOOKING_REQUESTED frame on the browser stream',
    );
    assert.equal(JSON.parse(liveFrame.data).entityId, uiBooking.id);
    assert.equal(notifRequests(), restBeforeLive, 'UI must render the frame from SSE, not from a REST refetch');
    await browser.waitFor(`!!document.querySelector('[data-notif-id="${liveRow.id}"]')`, 10000);
    assert.equal(await browser.ev(`document.querySelectorAll('[data-notif-id="${liveRow.id}"]').length`), 1);
    assert.equal(Number(await browser.ev("document.querySelector('.notif-badge')?.dataset.unread || 0")), 1, 'unread badge must increment exactly once');

    // Drop the actual EventSource socket, prove the old stream closed, mutate offline, then reconnect on the cursor.
    const errStart = consoleErrors.length + browser.consoleErrors.length;
    const staleStream = sseRequests.find((s) => s.openedAt <= liveFrame.ts && (s.closedAt === null || s.closedAt > liveFrame.ts));
    assert.ok(staleStream, 'could not identify the proxy stream that delivered the live frame');
    for (const socket of activeSseSockets) socket.destroy();
    await waitFor(() => (staleStream.closedAt ? true : null), 8000, 'old SSE stream close on the proxy');
    await browser.sleep(150);

    await api('POST', `/api/bookings/${uiBooking.id}/coordinator`, { token: uiFarmer.token, body: { coordinatorId: coop.id } });
    const reconnectRow = (await pool.query(
      "SELECT id::text AS id FROM dispatch.user_notifications WHERE recipient_user_id = $1 AND event_type = 'COORDINATOR_ASSIGNED' AND entity_id = $2",
      [uiFarmer.id, uiBooking.id],
    )).rows[0];
    assert.ok(reconnectRow && reconnectRow.id !== liveRow.id, 'coordinator event must have a distinct newer notification id');

    const reconnectStream = await waitFor(
      () => sseResponses().slice(baselineStreams).find((r) => r.requestId !== firstStream.requestId && r.status === 200),
      20000,
      'reconnect SSE response',
    );
    const reconnectMeta = sseRequests.find((s) => s.id > staleStream.id);
    assert.ok(reconnectMeta, 'reconnect stream was not observed by the proxy');
    const presentedCursor = reconnectMeta.headerLastEventId ?? reconnectMeta.queryLastEventId;
    assert.equal(presentedCursor, liveRow.id, `reconnect must present the last delivered cursor ${liveRow.id}, got header=${reconnectMeta.headerLastEventId} query=${reconnectMeta.queryLastEventId}`);

    const replayFrame = await waitFor(
      () => framesFor(reconnectStream.requestId).find((f) => f.eventName === 'COORDINATOR_ASSIGNED' && f.eventId === reconnectRow.id),
      15000,
      'COORDINATOR_ASSIGNED replay frame on the reconnected browser stream',
    );
    assert.equal(JSON.parse(replayFrame.data).entityId, uiBooking.id);
    await browser.waitFor(`!!document.querySelector('[data-notif-id="${reconnectRow.id}"]')`, 10000);
    assert.equal(await browser.ev(`document.querySelectorAll('[data-notif-id="${reconnectRow.id}"]').length`), 1, 'replayed ID must render exactly once');
    assert.equal(await browser.ev("new Set([...document.querySelectorAll('[data-notif-id]')].map((el) => el.dataset.notifId)).size === document.querySelectorAll('[data-notif-id]').length"), true, 'feed contains duplicate IDs');
    assert.equal(Number(await browser.ev("document.querySelector('.notif-badge')?.dataset.unread || 0")), 2, 'reconnect event must increment unread exactly once');

    const requestsBeforeLogout = sseRequests.length;
    await browser.hash('#/nong-dan/C-02');
    await browser.waitText('Đăng xuất');
    await browser.clickText('Đăng xuất', 'button');
    await browser.waitFor("location.hash.startsWith('#/chung/C-01')");
    await waitFor(() => (activeSseSockets.size === 0 ? true : null), 8000, 'stream close after logout');
    await browser.sleep(700);
    assert.equal(sseRequests.length, requestsBeforeLogout, 'logout must not open a new stream connection');
    assert.equal(activeSseSockets.size, 0, 'logout must leave no live stream socket');

    collectBrowserLogs();
    expectedConsoleRanges.push({ start: errStart, end: consoleErrors.length, pattern: /ERR_INCOMPLETE_CHUNKED_ENCODING.*\/api\/events\/stream/ });
    return { liveId: liveRow.id, reconnectId: reconnectRow.id, reconnectCursor: presentedCursor, blockedRestRefetch: true, logoutClosedStream: true };
  });
  collectBrowserLogs();

  // -------------------------------------------------------------------------
  // 6. FIVE ROLES MATRIX: 5 roles x 1440px & 390px x Light & Dark Mode
  // -------------------------------------------------------------------------
  const ROLE_SURFACES = [
    { actor: farmer, slug: 'nong-dan', screens: [['F-01', 'Trang chính', `Chào ${farmer.name}`], ['F-02', 'Thửa ruộng'], ['F-07', 'Đơn dịch vụ']] },
    { actor: coop, slug: 'htx', screens: [['H-01', 'Tổng quan địa bàn'], ['H-02', 'Hàng chờ đơn'], ['H-03', 'Bàn gom cụm']] },
    { actor: provider, slug: 'chu-may', screens: [['P-01', 'Bảng tin gói việc'], ['P-04', 'Đội máy'], ['P-07', 'Nghiệm thu và tiền']] },
    { actor: operator, slug: 'tho-lai', screens: [['O-01', 'Ca hôm nay'], ['O-03', 'Tìm việc'], ['O-08', 'Hồ sơ thợ lái']] },
    { actor: admin, slug: 'quan-tri', screens: [['A-01', 'Duyệt hồ sơ vai trò', 'Hàng chờ duyệt hồ sơ'], ['A-03', 'Trọng tài tranh chấp'], ['A-04', 'Tham số vận hành']] },
  ];

  await runCheck('five-roles-matrix-1440-390-light-dark', 'All 5 roles x 1440/390 x Light & Dark: per-screen markers, tokens, touch targets, hit test, bottom CTA, full-page shots', { required: true }, async () => {
    // First test explicit C-02 Dark Mode toggle persistence in DOM
    await browser.viewport(1440, 900, false);
    await browser.setColorScheme('light');
    await signInUi(farmer, 'nong-dan');
    await browser.hash('#/nong-dan/C-02');
    await browser.waitText('Giao diện');
    await browser.clickText('Tối', '.account-theme button');
    await browser.waitFor("document.documentElement.getAttribute('data-theme') === 'dark'");
    const explicitDark = await browser.measureGeometry();
    assert.equal(explicitDark.tokens.bodyBg, 'rgb(15, 20, 18)', `explicit dark bg: ${JSON.stringify(explicitDark.tokens)}`);
    assert.equal(explicitDark.tokens.bodyColor, 'rgb(241, 245, 242)', `explicit dark ink: ${JSON.stringify(explicitDark.tokens)}`);
    await browser.clickText('Tự động', '.account-theme button');
    await browser.waitFor("!document.documentElement.hasAttribute('data-theme')");

    for (const { actor: who, slug, screens } of ROLE_SURFACES) {
      await browser.setColorScheme('light');
      await browser.viewport(1440, 900, false);
      await signInUi(who, slug);

      for (const [vw, vh, mobile, sizeTag] of [[1440, 900, false, '1440'], [390, 844, true, '390']]) {
        await browser.viewport(vw, vh, mobile);
        for (const theme of ['light', 'dark']) {
          await browser.setColorScheme(theme);
          for (let idx = 0; idx < screens.length; idx++) {
            const [code, compactHeading, desktopHeading = compactHeading] = screens[idx];
            const heading = mobile ? compactHeading : desktopHeading;
            await browser.hash(`#/${slug}/${code}`);
            await browser.settled();
            const jobRoute = code === 'O-03' ? `#/tho-lai/O-04?id=${job.id}` : null;
            const jobLink = jobRoute ? `#main a.op-job[href="${jobRoute}"]` : null;
            if (jobLink) await browser.waitFor(`!!document.querySelector(${JSON.stringify(jobLink)})`);
            const g = await browser.measureGeometry();
            const tag = `${slug}/${code} ${sizeTag} ${theme}`;
            // Capture before assertions so a failing cell still leaves its evidence behind.
            await capture(`role-${slug}-${code}-${sizeTag}-${theme}`, { role: slug, screen: code, viewport: `${vw}x${vh}`, theme });
            // Marker: exact route, exact screen heading, no deny/error fallback frame.
            assert.equal(g.hash, `#/${slug}/${code}`, `${tag} route drifted to ${g.hash}`);
            assert.equal(g.errorFallback, false, `${tag} rendered an error/deny frame: ${g.denyTitle || g.errorBanner}`);
            const visibleTitles = await browser.ev(`(() => {
              const text = (selector) => [...document.querySelectorAll(selector)]
                .filter(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().width > 0)
                .map(el => el.innerText.trim());
              return { main: document.querySelectorAll('main#main').length, headings: text('#main h1, .mbar h1'), greeting: text('#main #farmer-home-greeting') };
            })()`);
            assert.equal(visibleTitles.main, 1, `${tag} missing or duplicate main landmark`);
            assert.deepEqual(visibleTitles.headings, [heading], `${tag} heading marker mismatch: ${JSON.stringify(visibleTitles.headings)}`);
            if (mobile && code === 'F-01') {
              assert.deepEqual(visibleTitles.greeting, [`Chào ${who.name}`], `${tag} farmer home identity mismatch`);
            }
            assert.ok(g.w === vw, `${tag} viewport width ${g.w} != ${vw}`);
            assert.ok(g.vh === vh, `${tag} viewport height ${g.vh} != ${vh}`);
            assert.ok(g.ch >= vh - 1, `${tag} clientHeight ${g.ch} shorter than ${vh}`);
            assert.ok(g.cw <= vw && g.cw >= vw - 20, `${tag} clientWidth ${g.cw} unexpected for ${vw}`);
            assert.ok(g.sw <= g.cw, `${tag} horizontal overflow sw=${g.sw} cw=${g.cw}`);
            assert.deepEqual(g.wide, [], `${tag} wide elements=${JSON.stringify(g.wide)}`);
            assert.ok(g.topbarHeight === (mobile ? 65 : 70), `${tag} topbar height ${g.topbarHeight}`);
            assert.equal(g.accessDenied, false, `${tag} rendered a C-04 deny frame: ${g.emptyTitle}`);
            assert.equal(g.errorBanner, '', `${tag} rendered an error banner: ${g.errorBanner}`);
            if (theme === 'dark') {
              assert.equal(g.prefersDark, true, `${tag} prefers-color-scheme dark not active`);
              assert.equal(g.tokens.bodyBg, 'rgb(15, 20, 18)', `${tag} dark bg mismatch: ${g.tokens.bodyBg}`);
              assert.equal(g.tokens.bodyColor, 'rgb(241, 245, 242)', `${tag} dark ink mismatch: ${g.tokens.bodyColor}`);
            } else {
              assert.equal(g.prefersDark, false, `${tag} prefers-color-scheme light not active`);
              assert.equal(g.tokens.bodyBg, 'rgb(252, 249, 237)', `${tag} light bg mismatch: ${g.tokens.bodyBg}`);
              assert.equal(g.tokens.bodyColor, 'rgb(25, 55, 34)', `${tag} light ink mismatch: ${g.tokens.bodyColor}`);
            }
            // Touch targets: 44px min applies to the touch viewport; desktop uses the .role-desk 40px density.
            assert.ok(g.touchTargets.length > 0, `${tag} touch target probe returned nothing`);
            if (sizeTag === '390') {
              assert.deepEqual(g.badTouchTargets, [], `${tag} touch targets <44px: ${JSON.stringify(g.badTouchTargets)}`);
            }
            assert.deepEqual(g.coveredTargets, [], `${tag} covered controls: ${JSON.stringify(g.coveredTargets)}`);
            if (jobLink) {
              await operatorJobReachable(jobLink, tag);
              await browser.ev("document.querySelector('#main .op-filter input[type=search]').focus()");
              await pressMatrixKey('Tab', 9);
              assert.equal(await browser.ev("document.activeElement.matches('.op-filter summary:focus-visible')"), true, `${tag} Tab must reach filter disclosure with a visible focus state`);
              await pressMatrixKey('Enter', 13, '\r');
              assert.equal(await browser.ev("document.querySelector('.op-filter details').open"), true, `${tag} Enter must open filters`);
              await pressMatrixKey('Enter', 13, '\r');
              assert.equal(await browser.ev("document.querySelector('.op-filter details').open"), false, `${tag} Enter must close filters`);
              await pressMatrixKey('Tab', 9);
              assert.equal(await browser.ev(`document.activeElement.matches(${JSON.stringify(`${jobLink}:focus-visible`)})`), true, `${tag} Tab must reach seeded job link with a visible focus state`);
              await pressMatrixKey('Enter', 13, '\r');
              await browser.waitFor(`location.hash === ${JSON.stringify(jobRoute)} && document.querySelector('.op-job-detail h2')?.textContent === ${JSON.stringify(job.title)}`);
              log(`${tag}: job link reachable at page end; Tab/Enter opened filters and exact seeded job`);
            } else if (code === 'A-03') {
              // The read-only timeline follows the escalation form; test its actual submit via Tab.
              const form = '#main .admin-case-detail form:has(select[name=conflictType])';
              const submit = `${form} button[type=submit]`;
              await browser.ev(`document.querySelector('${form} textarea[name=reason]').focus()`);
              await pressMatrixKey('Tab', 9);
              assert.equal(await browser.ev(`document.activeElement.matches('${submit}:focus-visible')`), true, `${tag} escalation submit focus`);
              assert.equal(await browser.ev('document.activeElement.innerText.trim()'), 'Lập biên bản chuyển cấp lên Quản trị');
              await assertControlReachable(submit, tag);
            } else {
              const bottom = await browser.bottomActionReachable();
              assert.equal(bottom.ok, true, `${tag} bottom CTA unreachable: ${JSON.stringify(bottom)}`);
            }
            if (sizeTag === '1440' && theme === 'light' && idx === 0) {
              const keyboard = await browser.keyboardSmoke(8);
              assert.ok(keyboard.visited > 0, `${tag} Tab visited no control: ${JSON.stringify(keyboard)}`);
              assert.equal(keyboard.ringed, keyboard.visited - keyboard.stuckOnBody, `${tag} focused controls must all show a focus indicator: ${JSON.stringify(keyboard)}`);
              assert.ok(keyboard.ringed > 0, `${tag} no visible focus ring on tabbable controls: ${JSON.stringify(keyboard)}`);
              await browser.ev("document.activeElement?.blur?.()");
            }
            matrixSummary.push({ role: slug, screen: code, viewport: `${vw}x${vh}`, theme, heading, ok: true, emptyTitle: g.emptyTitle || null });
          }
        }
      }
    }
    return { combinations: matrixSummary.length, roles: ROLE_SURFACES.length };
  });
  collectBrowserLogs();

  await runCheck('browser-errors-clean', 'Zero uncaught page errors and zero unexpected console errors', { required: true }, async () => {
    assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
    const unexpected = consoleErrors.filter((msg, idx) => !expectedConsoleRanges.some((r) => idx >= r.start && idx < r.end && r.pattern.test(msg)));
    assert.deepEqual(unexpected, [], `unexpected console errors: ${unexpected.join(' | ')}`);
    return { expectedConsoleErrors: consoleErrors.length, unexpected: 0 };
  });
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      await Promise.all(servers.map((s) => new Promise((resolveStop) => { s.close(resolveStop); s.closeAllConnections?.(); })));
      if (webhook) await webhook.close();
      await pool.end();
    } finally {
      await db.drop();
      await rm(evidenceDir, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  }
}

const passed = checks.filter((c) => c.status === 'pass');
const failed = checks.filter((c) => c.status === 'fail');
const blocked = checks.filter((c) => c.status === 'blocked');
const requiredIncomplete = checks.filter((c) => c.required && c.status !== 'pass');

const report = {
  suite: 'production-matrix',
  runId: RUN_ID,
  storageMode: 'local-disk',
  azureVerified: false,
  dbName: db.name,
  shotsDir: SHOTS,
  counts: {
    total: checks.length,
    passed: passed.length,
    failed: failed.length,
    blocked: blocked.length,
    requiredIncomplete: requiredIncomplete.length,
  },
  checks,
  matrixSummary,
  screenshots,
  status: requiredIncomplete.length === 0 ? 'pass' : 'fail',
};

if (REPORT_PATH) {
  await mkdir(resolve(REPORT_PATH, '..'), { recursive: true });
  await writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}

log(`${passed.length}/${checks.length} passed, ${failed.length} failed, ${blocked.length} blocked (shots: ${SHOTS})`);
if (requiredIncomplete.length > 0) {
  for (const item of requiredIncomplete) {
    log(`REQUIRED_${item.status.toUpperCase()}`, item.id, '::', item.error || item.reason);
  }
  process.exitCode = 1;
} else {
  log('PRODUCTION_MATRIX_PASS');
}
