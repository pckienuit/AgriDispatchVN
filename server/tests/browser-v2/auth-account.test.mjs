// Browser check for DEV-43 step 2 on the real DEV-53 API: C-01 forgot and reset password (wrong, expired and resent
// code), C-02 change password, session list and revoke, and reload keeping a valid session but not a revoked one.
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium.
// The reset code goes to a local webhook in this process; nothing is sent to a phone or mailbox.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[auth-account]', ...args);
const SHOTS = process.env.AUTH_ACCOUNT_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-auth-account-shots-')));
const PHONE = '0914000011';
const NAME = 'Thử tài khoản C-02';
const PASSWORDS = ['TestPass!12345', 'NewPass!Reset-01', 'NewPass!Change-02'];
const CODE_SENT = 'Nếu tài khoản tồn tại và nhận được mã, hãy kiểm tra kênh đã đăng ký.';
// INVALID_OTP copy from web/v2/app/actions.js V2_MESSAGES: the attempt cap is "hết lượt thử", not a fixed count.
const BAD_CODE = 'Mã không đúng, đã hết hạn, đã dùng hoặc đã hết lượt thử. Bấm Gửi lại mã để nhận mã mới.';
const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const codes = [];
let browser;
let origin;

async function listen(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function api(method, path, { token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

// Sign in from Node as a second device. Returns the Bearer token, or null if the password is refused.
async function device(password) {
  const { status, data } = await api('POST', '/api/auth/login', { body: { phone: PHONE, password } });
  return status === 200 ? data.token : null;
}

// Checks a password without leaving an extra active session behind.
async function passwordWorks(password) {
  const token = await device(password);
  if (token) await api('POST', '/api/auth/logout', { token });
  return Boolean(token);
}

async function layoutOk(name) {
  const layout = await browser.layout();
  assert.ok(layout.sw <= layout.w, `${name}: horizontal overflow ${JSON.stringify(layout)}`);
  assert.deepEqual(layout.wide, [], `${name}: elements past viewport ${JSON.stringify(layout)}`);
}

async function shot(name, selector) {
  // Toasts cover the bottom of a 390 px viewport; the card under review is scrolled into view.
  await browser.ev(`document.getElementById('toasts')?.replaceChildren(); ${selector ? `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center' });` : ''}`);
  await browser.shot(join(SHOTS, `${name}.png`));
}

// aria-describedby of an input, as the text of each element it points at.
const described = (name) => browser.ev(`(() => { const ids = document.querySelector('input[name=${name}]').getAttribute('aria-describedby'); return ids ? ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? 'MISSING ' + id) : []; })()`);
const invalid = () => browser.ev("[...document.querySelectorAll('input[aria-invalid=true]')].map((e) => e.name)");
async function nextCode(count) {
  for (let i = 0; i < 50 && codes.length < count; i++) await browser.sleep(100);
  assert.equal(codes.length, count, 'reset code not delivered');
  assert.match(codes.at(-1).otp, /^[A-Za-z0-9_-]{22}$/);
  return codes.at(-1);
}
const toastText = () => browser.ev("document.getElementById('toasts')?.textContent || ''");

async function signInUi(password) {
  await browser.hash('#/chung/C-01?tiep=%2Fchung%2FC-02');
  await browser.waitFor('!!document.querySelector("input[name=phone]")');
  await browser.fill('input[name=phone]', PHONE);
  await browser.fill('input[name=password]', password);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.startsWith('#/chung/C-02')");
  await browser.waitText('Phiên đăng nhập');
}

async function forgotAndReset() {
  const b = browser;
  await b.go(`${origin}/v2/#/chung/C-01`);
  await b.waitFor("!!document.querySelector('input[name=phone]')");
  await b.clickText('Quên mật khẩu?', 'a');
  await b.waitText('Quên mật khẩu');
  assert.match(await b.ev('location.hash'), /buoc=quen-mat-khau/);

  // Empty and malformed identifiers stay in the browser, linked to the field.
  await b.click('form button[type=submit]');
  await b.waitText('Nhập số điện thoại hoặc email.');
  assert.deepEqual(await described('identifier'), ['Nhập đúng số điện thoại hoặc email đã dùng khi đăng ký.', 'Nhập số điện thoại hoặc email.']);
  await b.fill('input[name=identifier]', '12345');
  assert.deepEqual(await described('identifier'), ['Nhập đúng số điện thoại hoặc email đã dùng khi đăng ký.'], 'fixed field still linked to the error');
  await b.click('form button[type=submit]');
  await b.waitText('Số điện thoại hoặc email không hợp lệ.');
  assert.equal(codes.length, 0, 'malformed identifier reached the API');
  await layoutOk('forgot-390');
  await shot('c01-forgot-390');

  // Request a code: neutral wording, the phone never goes into the URL.
  await b.fill('input[name=identifier]', PHONE);
  await b.click('form button[type=submit]');
  await b.waitText(CODE_SENT);
  const first = await nextCode(1);
  assert.ok(!(await b.ev('location.hash')).includes(PHONE.slice(1)), 'phone number leaked into the URL');
  await layoutOk('reset-390');
  await shot('c01-reset-390');

  const oldDevice = await device(PASSWORDS[0]);
  assert.ok(oldDevice, 'old password should still work before reset');

  // Wrong code: refused, code field marked and linked, password unchanged.
  await b.fill('input[name=otp]', 'A'.repeat(22));
  await b.fill('input[name=newPassword]', PASSWORDS[1]);
  await b.click('form button[type=submit]');
  await b.waitText(BAD_CODE);
  assert.deepEqual(await invalid(), ['otp']);
  assert.ok((await described('otp')).includes(BAD_CODE), 'wrong-code error not linked to the code field');
  assert.equal(await b.ev("document.body.innerText.includes('Đã đặt lại mật khẩu')"), false, 'success shown for a wrong code');
  await shot('c01-reset-wrong-code-390');

  // Expired code: the real code after its deadline is refused the same way.
  await pool.query("UPDATE account.password_reset_tokens SET expires_at = now() - interval '1 second'");
  await b.fill('input[name=otp]', first.otp);
  await b.click('form button[type=submit]');
  await b.waitFor(`document.querySelector('#reset-error') && !document.querySelector('#reset-error').hidden && document.querySelector('#reset-error').textContent === ${JSON.stringify(BAD_CODE)}`);
  assert.equal(await passwordWorks(PASSWORDS[1]), false, 'expired code changed the password');
  assert.equal(await passwordWorks(PASSWORDS[0]), true, 'expired code broke the old password');
  await shot('c01-reset-expired-390');

  // Resend replaces the code; the new one resets the password and signs every old session out.
  await b.clickText('Gửi lại mã', 'button');
  const second = await nextCode(2);
  assert.notEqual(second.otp, first.otp);
  await b.fill('input[name=otp]', second.otp);
  await b.fill('input[name=newPassword]', 'short');
  await b.click('form button[type=submit]');
  await b.waitText('Mật khẩu mới cần ít nhất 12 byte UTF-8.');
  await b.fill('input[name=newPassword]', PASSWORDS[1]);
  await b.click('form button[type=submit]');
  await b.waitText('Mọi phiên đăng nhập cũ của tài khoản đã bị đăng xuất.');
  assert.equal((await api('GET', '/api/me', { token: oldDevice })).status, 401, 'reset left an old session alive');
  assert.equal(await passwordWorks(PASSWORDS[0]), false, 'old password still works after reset');
  assert.equal(await passwordWorks(PASSWORDS[1]), true, 'new password refused after reset');
  await layoutOk('reset-done-390');
  await shot('c01-reset-done-390');
  await b.clickText('Đăng nhập', 'a');
  await b.waitFor("location.hash.startsWith('#/chung/C-01') && !location.hash.includes('quen-mat-khau')");
}

async function sessionsAndChange() {
  const b = browser;
  await signInUi(PASSWORDS[1]);
  const other = await device(PASSWORDS[1]);
  await b.hash('#/chung/C-03');
  await b.hash('#/chung/C-02');
  await b.waitText('Phiên đăng nhập');
  const badges = () => b.ev("[...document.querySelectorAll('.session-row .badge')].map((x) => x.textContent)");
  assert.equal((await badges()).filter((x) => x === 'Phiên này').length, 1, 'exactly one current session');
  assert.equal((await badges()).filter((x) => x === 'Đang hoạt động').length, 1, 'the other device should be active');
  assert.equal(await b.ev("document.querySelectorAll('.session-row button').length"), 1, 'revoke offered only for the other active device');
  await layoutOk('c02-390');
  await shot('c02-sessions-390', '.session-row');

  // Revoke the other device after confirming.
  await b.click('.session-row button');
  await b.waitFor("!!document.querySelector('.modal-scrim')");
  await b.ev("[...document.querySelectorAll('.modal-scrim button')].find((x) => x.textContent.trim() === 'Thu hồi').click()");
  await b.waitFor("document.getElementById('toasts')?.textContent.includes('Đã thu hồi phiên đăng nhập')");
  assert.equal((await api('GET', '/api/me', { token: other })).status, 401, 'revoked device still signed in');
  await b.waitFor("![...document.querySelectorAll('.session-row .badge')].some((x) => x.textContent === 'Đang hoạt động')");

  // Wrong current password: refused on that field, and the person stays signed in.
  const third = await device(PASSWORDS[1]);
  await b.fill('input[name=currentPassword]', 'WrongPass!99999');
  await b.fill('input[name=newPassword]', PASSWORDS[2]);
  await b.click('form:has(#change-password-error) button[type=submit]');
  await b.waitText('Mật khẩu hiện tại không đúng.');
  assert.deepEqual(await invalid(), ['currentPassword']);
  assert.ok((await described('currentPassword')).includes('Mật khẩu hiện tại không đúng.'), 'error not linked to current password');
  assert.match(await b.ev('location.hash'), /^#\/chung\/C-02/, 'wrong current password signed the person out');
  assert.equal(await passwordWorks(PASSWORDS[2]), false);
  await shot('c02-change-wrong-390', '#change-password-error');

  // Correct current password with "sign out other devices": success only after the API confirms it.
  await b.fill('input[name=currentPassword]', PASSWORDS[1]);
  await b.click('form:has(#change-password-error) button[type=submit]');
  await b.waitFor("document.getElementById('toasts')?.textContent.includes('Đã đổi mật khẩu và đăng xuất các thiết bị khác')");
  assert.equal((await api('GET', '/api/me', { token: third })).status, 401, 'other device kept after change');
  assert.equal(await passwordWorks(PASSWORDS[2]), true, 'new password refused after change');
  assert.equal(await passwordWorks(PASSWORDS[1]), false, 'previous password still works after change');

  // 6 x 2-byte UTF-8 chars (12 UTF-8 bytes) accepted on change-password too
  const utf8Pass = 'á'.repeat(6);
  await b.fill('input[name=currentPassword]', PASSWORDS[2]);
  await b.fill('input[name=newPassword]', utf8Pass);
  await b.click('form:has(#change-password-error) button[type=submit]');
  await b.waitFor("document.getElementById('toasts')?.textContent.includes('Đã đổi mật khẩu và đăng xuất các thiết bị khác')");
  assert.equal(await passwordWorks(utf8Pass), true, '6-char 12-byte UTF-8 password accepted after change');
  await b.fill('input[name=currentPassword]', utf8Pass);
  await b.fill('input[name=newPassword]', PASSWORDS[2]);
  await b.click('form:has(#change-password-error) button[type=submit]');
  await b.waitFor("document.getElementById('toasts')?.textContent.includes('Đã đổi mật khẩu và đăng xuất các thiết bị khác')");

  // Reload keeps a valid session.
  await b.send('Page.reload');
  await b.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
  await b.waitText('Phiên đăng nhập');
  assert.match(await b.ev('location.hash'), /^#\/chung\/C-02/, 'reload lost a valid session');

  // Reload after this browser's session is revoked elsewhere goes back to sign-in.
  const admin = await device(PASSWORDS[2]);
  const { data } = await api('GET', '/api/auth/sessions', { token: admin });
  const mine = data.sessions.filter((s) => !s.revokedAt && !s.isCurrent && /HeadlessChrome/.test(s.userAgent || ''));
  assert.equal(mine.length, 1, `browser session not found ${JSON.stringify(data.sessions.map((s) => [s.userAgent, s.revokedAt, s.isCurrent]))}`);
  assert.equal((await api('DELETE', `/api/auth/sessions/${mine[0].id}`, { token: admin })).status, 204);
  await b.send('Page.reload');
  await b.waitFor("location.hash.startsWith('#/chung/C-01')");
  assert.equal(await b.ev("!!document.querySelector('input[name=password]')"), true, 'revoked session reloaded into C-02');
  await api('POST', '/api/auth/logout', { token: admin });
}

try {
  await migrate(pool);
  const webhook = await listen(createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { codes.push(JSON.parse(body)); res.writeHead(204).end(); });
  }));
  const secret = randomBytes(32).toString('base64url');
  // The test signs in from Node many times to check which password works; lift the per-account login limit for that.
  const accountUrl = await listen(createServer(createAccountApp({
    pool, internalServiceToken: secret, throttle: { loginIpMax: 1000, loginEmailMax: 1000 },
    otpEnv: { OTP_DELIVERY_MODE: 'webhook', OTP_WEBHOOK_URL: webhook },
  })));
  origin = await listen(createServer(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret })));
  assert.equal((await api('POST', '/api/auth/register', { body: { phone: PHONE, password: PASSWORDS[0], name: NAME } })).status, 201, 'register');
  log('disposable DB + two-service API + local reset-code webhook ready', { db: db.name });

  browser = await open({ width: 390, height: 844, mobile: true });
  await forgotAndReset();
  log('PASS 390px forgot, wrong code, expired code, resend, reset');
  await sessionsAndChange();
  log('PASS 390px sessions, revoke, change password, reload kept, revoked reload');

  // 1440 px layout of the same screens.
  const errors = [...browser.errors];
  const consoleErrors = [...browser.consoleErrors];
  await browser.close();
  browser = await open({ width: 1440, height: 900, mobile: false });
  await browser.go(`${origin}/v2/#/chung/C-01?buoc=quen-mat-khau`);
  await browser.waitText('Quên mật khẩu');
  await layoutOk('forgot-1440');
  await shot('c01-forgot-1440');
  // An unknown number gets the same neutral answer; it also keeps this account under the 3-requests code limit.
  await browser.fill('input[name=identifier]', '0914000099');
  await browser.click('form button[type=submit]');
  await browser.waitText(CODE_SENT);
  await layoutOk('reset-1440');
  await shot('c01-reset-1440');
  await signInUi(PASSWORDS[2]);
  await layoutOk('c02-1440');
  await shot('c02-sessions-1440', '.session-row');
  errors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);

  assert.deepEqual(errors, [], 'uncaught page errors');
  // Refused codes, passwords and the revoked reload are expected 400/401 responses from auth endpoints only.
  const unexpected = consoleErrors.filter((x) => !/status of 40[01]\b.*\/api\/(auth\/|me\b)/.test(x));
  assert.deepEqual(unexpected, [], 'unexpected console errors');
  log('PASS 1440px layout', { toast: await toastText() });
  log('PASS DEV-43 step 2 auth account', { shots: SHOTS, expectedConsoleErrors: consoleErrors.length });
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); })));
      await pool.end();
    } finally {
      await db.drop();
    }
  }
}
