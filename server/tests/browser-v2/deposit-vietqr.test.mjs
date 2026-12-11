// Browser check for DEV-33 step 1: provider saves the deposit bank account in P-07 (P-01 reminds until it exists),
// F-09 shows the API VietQR, which is decoded from the pixels on screen and must carry the saved account, the server
// amount and the shown transfer note. The countdown follows the server expiresAt; at zero the QR and report form hide.
// A field that failed inspection gets a warning, no QR and no report form. Reporting a transfer never reads as confirmed.
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium (390 and 1440 px).
// The bank account is a synthetic fixture; nothing here moves money.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import jsQR from 'jsqr';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { crc16CcittFalse } from '../../src/vietqr-emvco.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[deposit-vietqr]', ...args);
const SHOTS = process.env.DEPOSIT_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-deposit-shots-')));
// Toasts sit over the bottom of a 390 px viewport; drop them and centre the element under review before the shot.
async function snap(name, target) {
  await browser.ev(`document.getElementById('toasts')?.replaceChildren(); ${target ? `${target}?.scrollIntoView({ block: 'center' });` : ''}`);
  await browser.shot(join(SHOTS, name));
}
await mkdir(SHOTS, { recursive: true });

const PASSWORD = 'TestPass!12345';
const BANK = { bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0000000000', accountHolder: 'Fixture kiểm thử' };
const day0 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const at = (d, hourVn) => new Date(day0 + d * 86400000 + (hourVn - 7) * 3600000).toISOString();

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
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

async function raw(method, path, token, body) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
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
  const ident = syntheticIdentity(++actorIdx, { prefix: `vqr_${role}` });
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

// Two packages claimed by the provider: A and C pass HTX inspection, B fails it.
async function fixture() {
  const f = {
    farmer: await actor('farmer', 'Nông dân cọc'),
    coop: await actor('coop', 'HTX cọc'),
    provider: await actor('provider', 'Chủ máy cọc'),
    operator: await actor('operator', 'Thợ lái cọc'),
  };
  const { items: services } = await api('GET', '/api/services?limit=100');
  const serviceId = services.find((s) => s.code === 'harvest-combine').id;
  await api('POST', '/api/machines', { token: f.provider.token, body: { name: 'Máy gặt kiểm thử', type: 'harvester' } });
  const machineId = (await api('GET', '/api/machines', { token: f.provider.token })).items[0].id;
  const { job } = await api('POST', '/api/jobs', { token: f.provider.token, body: { title: 'Tuyển thợ gặt kiểm thử', locality: 'Xã kiểm thử', capacity: 1, startAt: at(1, 6), endAt: at(30, 18), wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: at(30, 18), lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' } });
  const { application } = await api('POST', `/api/jobs/${job.id}/applications`, { token: f.operator.token, body: {} });
  const { offer } = await api('POST', `/api/applications/${application.id}/offers`, { token: f.provider.token, body: {} });
  await api('POST', `/api/offers/${offer.id}/accept`, { token: f.operator.token, body: {} });

  const book = async (name, d) => {
    const { field } = await api('POST', '/api/fields', { token: f.farmer.token, body: { name, locality: 'Xã kiểm thử', areaM2: 12000 } });
    const { booking } = await api('POST', '/api/bookings', {
      token: f.farmer.token,
      headers: { 'Idempotency-Key': `deposit-vietqr-${randomBytes(6).toString('hex')}` },
      body: { fieldId: field.id, serviceId, startAt: at(d, 8), endAt: at(d, 12) },
    });
    await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: f.farmer.token, body: { coordinatorId: f.coop.id } });
    return booking.id;
  };
  f.A = await book('Thửa cọc A', 14);
  f.C = await book('Thửa cọc C', 14);
  f.B = await book('Thửa cọc B', 16);
  for (const ids of [[f.A, f.C], [f.B]]) {
    const pkg = (await api('POST', '/api/packages', { token: f.coop.token, body: { bookingIds: ids } })).package.id;
    await api('POST', `/api/packages/${pkg}/claim`, { token: f.provider.token, body: { machineId, operatorId: f.operator.id } });
    await api('POST', `/api/packages/${pkg}/deposit-call-confirmation`, { token: f.coop.token, body: {} });
  }
  for (const id of [f.A, f.C, f.B]) {
    await api('POST', `/api/bookings/${id}/readiness`, { token: f.farmer.token, body: { drained: true, mature: true, intakeReady: true } });
    await api('POST', `/api/bookings/${id}/inspections`, { token: f.coop.token,
      body: id === f.B ? { result: 'FAILED', reason: 'Lối vào ruộng còn ngập' } : { result: 'PASSED' } });
  }
  return f;
}

async function signIn(who, slug) {
  await browser.send('Network.clearBrowserCookies');
  await browser.go(`${origin}/v2/?signin=${Date.now()}#/chung/C-01`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', who.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith('#/${slug}/')`);
}

const noOverflow = async (label) => {
  const l = await browser.ev(`({ w: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth })`);
  assert.ok(l.sw <= l.w, `${label}: page overflow ${JSON.stringify(l)}`);
};
const has = (text) => browser.ev(`document.querySelector('main').innerText.includes(${JSON.stringify(text)})`);
const visible = (selector) => browser.ev(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !!e.offsetParent; })()`);
const submitBank = () => browser.ev(`document.querySelector('input[name=bankBin]').form.requestSubmit()`);

// EMVCo TLV: two-digit tag, two-digit length, value.
function tlv(text) {
  const out = {};
  for (let i = 0; i < text.length;) {
    const len = Number(text.slice(i + 2, i + 4));
    out[text.slice(i, i + 2)] = text.slice(i + 4, i + 4 + len);
    i += 4 + len;
  }
  return out;
}

// Scan the QR exactly as drawn on screen: rasterize the <img> in the page, decode the pixels here.
async function scanScreenQr() {
  const size = 448;
  const b64 = await browser.ev(`(() => {
    const img = [...document.images].find((i) => i.alt === 'Mã VietQR chuyển cọc cho chủ máy');
    const c = document.createElement('canvas'); c.width = c.height = ${size};
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, ${size}, ${size}); g.drawImage(img, 0, 0, ${size}, ${size});
    const d = g.getImageData(0, 0, ${size}, ${size}).data; let s = '';
    for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
    return btoa(s);
  })()`);
  const decoded = jsQR(new Uint8ClampedArray(Buffer.from(b64, 'base64')), size, size);
  assert.ok(decoded, 'QR on screen is not scannable');
  return decoded.data;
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
  browser = await open({ width: 1440, height: 900, mobile: false });

  await signIn(f.provider, 'chu-may');
  await check('[1440px] P-01 reminds the provider that no deposit account exists and links to P-07', async () => {
    await browser.hash('#/chu-may/P-01');
    await browser.waitText('Bạn chưa khai báo tài khoản nhận cọc');
    await browser.clickText('Khai báo tài khoản', 'a,button');
    await browser.waitFor(`location.hash.startsWith('#/chu-may/P-07')`);
    await browser.waitText('Chưa có tài khoản nhận cọc');
  });

  await check('[1440px] P-07 refuses a malformed BIN and stores nothing', async () => {
    await browser.fill('input[name=bankBin]', '97043');
    await browser.fill('input[name=bankName]', BANK.bankName);
    await browser.fill('input[name=accountNumber]', BANK.accountNumber);
    await browser.fill('input[name=accountHolder]', BANK.accountHolder);
    await submitBank();
    await browser.waitText('Mã BIN ngân hàng gồm đúng 6 chữ số.');
    assert.equal((await api('GET', '/api/provider/bank-account', { token: f.provider.token })).bankAccount, null);
  });

  await check('[1440px] P-07 saves the account under the signed-in provider and shows it after reload', async () => {
    await browser.fill('input[name=bankBin]', BANK.bankBin);
    await submitBank();
    await browser.waitText('Đang dùng');
    const { bankAccount } = await api('GET', '/api/provider/bank-account', { token: f.provider.token });
    assert.deepEqual({ ...bankAccount, updatedAt: undefined }, { ...BANK, updatedAt: undefined });
    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    await browser.waitText(`${BANK.bankName} · ${BANK.accountNumber} · ${BANK.accountHolder}`);
    await noOverflow('P-07 1440');
    await snap('1440-p07-bank.png', `[...document.querySelectorAll('dt')].find((x) => x.textContent === 'Đang dùng')`);
    await browser.hash('#/chu-may/P-01');
    await browser.waitText('Bảng tin gói việc');
    assert.equal(await has('Bạn chưa khai báo tài khoản nhận cọc'), false, 'reminder must go away');
  });

  await browser.viewport(390, 844, true);
  await signIn(f.farmer, 'nong-dan');

  await check('[390px] failed inspection: warning, no QR button, no report form, API refuses the QR', async () => {
    await browser.hash(`#/nong-dan/F-09?id=${f.B}`);
    await browser.waitText('Ruộng chưa đạt kiểm tra thực địa của HTX.');
    assert.equal(await has('Hiện mã VietQR'), false);
    assert.equal(await browser.ev('!!document.querySelector("input[name=reference]")'), false);
    const refused = await raw('POST', `/api/bookings/${f.B}/vietqr`, f.farmer.token, {});
    assert.equal(refused.data?.error?.code, 'FIELD_INSPECTION_NOT_PASSED');
    await noOverflow('F-09 blocked 390');
  });
  await snap('390-f09-not-passed.png');

  let shownNote;
  await check('[390px] F-09 QR decoded from the screen pays the saved account the server amount with the shown note', async () => {
    await browser.hash(`#/nong-dan/F-09?id=${f.A}`);
    await browser.clickText('Hiện mã VietQR', 'button');
    await browser.waitFor('!![...document.images].find((i) => i.alt === "Mã VietQR chuyển cọc cho chủ máy" && i.naturalWidth > 0)');
    const payload = await scanScreenQr();
    assert.equal(payload.slice(-4), crc16CcittFalse(payload.slice(0, -4)), 'CRC');
    const top = tlv(payload);
    const account = tlv(tlv(top['38'])['01']);
    const { snapshot } = await api('GET', `/api/bookings/${f.A}/deposit`, { token: f.farmer.token });
    shownNote = await browser.ev(`(() => { const dt = [...document.querySelectorAll('dt')].find((x) => x.textContent === 'Nội dung chuyển khoản'); return dt.nextElementSibling.textContent; })()`);
    assert.deepEqual({ bin: account['00'], number: account['01'], amount: top['54'], note: tlv(top['62'])['08'] },
      { bin: BANK.bankBin, number: BANK.accountNumber, amount: String(snapshot.expectedDepositVnd), note: shownNote });
    assert.ok(await has(BANK.accountHolder));
    await noOverflow('F-09 QR 390');
  });
  await snap('390-f09-qr.png', `document.querySelector('img[alt="Mã VietQR chuyển cọc cho chủ máy"]')`);

  await check('[390px] countdown follows the server deadline, then hides QR and report form at zero', async () => {
    await pool.query("UPDATE dispatch.deposit_holds SET deposit_expires_at = now() + interval '12 seconds' WHERE booking_id = $1", [f.A]);
    await browser.hash(`#/nong-dan/F-07?id=${f.A}`);
    await browser.hash(`#/nong-dan/F-09?id=${f.A}`);
    await browser.waitFor(`document.querySelector('[role=timer]')?.textContent.includes('giây')`);
    const first = await browser.ev(`document.querySelector('[role=timer]').textContent`);
    await browser.sleep(1500);
    assert.notEqual(await browser.ev(`document.querySelector('[role=timer]').textContent`), first, 'timer must tick');
    await browser.clickText('Hiện mã VietQR', 'button');
    await browser.waitFor('!![...document.images].find((i) => i.alt === "Mã VietQR chuyển cọc cho chủ máy")');
    await browser.waitText('Đã đến hạn chuyển cọc', 20000);
    assert.equal(await visible('img[alt="Mã VietQR chuyển cọc cho chủ máy"]'), false, 'QR still visible after deadline');
    assert.equal(await visible('input[name=reference]'), false, 'report form still visible after deadline');
    await snap('390-f09-expired-local.png');
    await browser.clickText('Tải lại trạng thái cọc', 'button');
    await browser.waitText('Đã hết hạn chuyển cọc.');
    assert.equal(await has('Hiện mã VietQR'), false);
    assert.equal((await raw('POST', `/api/bookings/${f.A}/vietqr`, f.farmer.token, {})).data?.error?.code, 'DEPOSIT_EXPIRED');
  });

  await check('[390px] reporting a transfer shows "waiting for provider", never "confirmed"', async () => {
    await browser.hash(`#/nong-dan/F-09?id=${f.C}`);
    await browser.waitFor('!!document.querySelector("input[name=reference]")');
    await browser.fill('input[name=reference]', 'TEST-REF-0001');
    await browser.clickText('Báo đã chuyển cọc', 'button');
    await browser.waitText('Chờ chủ máy xác nhận đã nhận cọc');
    assert.equal(await has('Hai bên đã ghi nhận cọc'), false);
    const { deposit } = await api('GET', `/api/bookings/${f.C}/deposit`, { token: f.farmer.token });
    assert.equal(deposit.status, 'REPORTED');
    assert.equal(deposit.confirmedAt, null);
    await noOverflow('F-09 reported 390');
  });
  await snap('390-f09-reported.png');

  await check('no uncaught page errors and no unexpected console errors', async () => {
    assert.deepEqual(browser.errors, []);
    // Refused QR requests above go from Node, not the page, so the browser log must stay clean.
    assert.deepEqual(browser.consoleErrors, []);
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
  for (const x of failed) log('FAILED', x.name, '::', x.error);
  process.exitCode = 1;
} else {
  log('PASS DEV-33 step 1 deposit VietQR', { shots: SHOTS });
}
