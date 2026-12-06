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
import { URL } from 'node:url';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { registerVerifiedUser, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[auth-account]', ...args);
const SHOTS = process.env.AUTH_ACCOUNT_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-auth-account-shots-')));
const IDENTITY = syntheticIdentity(1, { prefix: 'auth_acct' });
const EMAIL = IDENTITY.email;
const NAME = 'Thử tài khoản C-02';
const PASSWORDS = ['TestPass!12345', 'NewPass!Reset-01', 'NewPass!Change-02'];
const RESET_SENT = 'Nếu email đã được đăng ký và xác minh, hệ thống sẽ gửi liên kết đặt lại mật khẩu một lần qua email (hết hạn sau 15 phút). Hãy kiểm tra hộp thư hoặc thử lại nếu chưa nhận được.';
const INVALID_RESET_LINK = 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn';
const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
let webhook;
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
  const { status, data } = await api('POST', '/api/auth/login', { body: { email: EMAIL, password } });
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
const toastText = () => browser.ev("document.getElementById('toasts')?.textContent || ''");

async function signInUi(password) {
  await browser.hash('#/chung/C-01?tiep=%2Fchung%2FC-02');
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', EMAIL);
  await browser.fill('input[name=password]', password);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.startsWith('#/chung/C-02')");
  await browser.waitText('Phiên đăng nhập');
}

async function forgotAndReset() {
  const b = browser;
  await b.go(`${origin}/v2/#/chung/C-01`);
  await b.waitFor("!!document.querySelector('input[name=email]')");
  await b.clickText('Quên mật khẩu?', 'a');
  await b.waitText('Quên mật khẩu');
  assert.match(await b.ev('location.hash'), /buoc=quen-mat-khau/);

  // Empty and malformed emails stay in the browser, linked to the field.
  const deliveriesBefore = webhook.deliveries.length;
  await b.click('form button[type=submit]');
  await b.waitText('Nhập email.');
  assert.deepEqual(await described('email'), ['Chỉ gửi liên kết tới email đã xác minh. Số điện thoại không dùng để khôi phục mật khẩu.', 'Nhập email.']);
  await b.fill('input[name=email]', 'not-an-email');
  assert.deepEqual(await described('email'), ['Chỉ gửi liên kết tới email đã xác minh. Số điện thoại không dùng để khôi phục mật khẩu.'], 'fixed field still linked to the error');
  await b.click('form button[type=submit]');
  await b.waitText('Email không hợp lệ.');
  assert.equal(webhook.deliveries.length, deliveriesBefore, 'malformed email reached the API');
  await layoutOk('forgot-390');
  await shot('c01-forgot-390');

  // Request a reset link: neutral wording, the email never goes into the URL.
  const beforeFirst = webhook.deliveries.length;
  await b.fill('input[name=email]', EMAIL);
  await b.click('form button[type=submit]');
  await b.waitText(RESET_SENT);
  const first = await webhook.waitForDelivery({ email: EMAIL, purpose: 'password_reset', afterIndex: beforeFirst });
  const firstHash = new URL(first.resetUrl).hash;
  assert.match(firstHash, /^#\/chung\/C-01\?buoc=dat-lai-mat-khau&token=[A-Za-z0-9_-]{43}$/);
  assert.ok(!(await b.ev('location.hash')).includes(EMAIL), 'email leaked into the URL');
  await layoutOk('reset-390');
  await shot('c01-reset-390');

  const oldDevice = await device(PASSWORDS[0]);
  assert.ok(oldDevice, 'old password should still work before reset');

  // Wrong token link: refused, password unchanged.
  await b.go(`${origin}/v2/#/chung/C-01?buoc=dat-lai-mat-khau&token=${'A'.repeat(43)}`);
  await b.waitText(INVALID_RESET_LINK);
  assert.equal(await b.ev("document.body.innerText.includes('Đã đặt lại mật khẩu')"), false, 'success shown for a wrong token');
  await shot('c01-reset-wrong-code-390');

  // Expired token link: the real link after its deadline is refused the same way.
  await pool.query("UPDATE account.password_reset_tokens SET expires_at = now() - interval '1 second'");
  await b.go(`${origin}/v2/${firstHash}`);
  await b.waitText(INVALID_RESET_LINK);
  assert.equal(await passwordWorks(PASSWORDS[1]), false, 'expired link changed the password');
  assert.equal(await passwordWorks(PASSWORDS[0]), true, 'expired link broke the old password');
  await shot('c01-reset-expired-390');

  // Request a fresh reset link; the new one resets the password and signs every old session out.
  await b.clickText('Yêu cầu liên kết đặt lại mới', 'a');
  await b.waitFor("!!document.querySelector('input[name=email]')");
  const beforeSecond = webhook.deliveries.length;
  await b.fill('input[name=email]', EMAIL);
  await b.click('form button[type=submit]');
  await b.waitText(RESET_SENT);
  const second = await webhook.waitForDelivery({ email: EMAIL, purpose: 'password_reset', afterIndex: beforeSecond });
  assert.notEqual(second.resetToken, first.resetToken);
  await b.go(`${origin}/v2/${new URL(second.resetUrl).hash}`);
  await b.waitFor("!!document.querySelector('input[name=newPassword]')");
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
  await b.waitFor("location.hash.startsWith('#/chung/C-01') && !location.hash.includes('dat-lai-mat-khau')");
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
  webhook = await startOtpWebhook({ publicAppOrigin: 'https://app.agridispatch.example' });
  const secret = randomBytes(32).toString('base64url');
  // The test signs in from Node many times to check which password works; lift the per-account login limit for that.
  const accountUrl = await listen(createServer(createAccountApp({
    pool, internalServiceToken: secret, throttle: { loginIpMax: 1000, loginEmailMax: 1000 },
    otpEnv: { ...webhook.otpEnv, PUBLIC_APP_ORIGIN: 'https://app.agridispatch.example' },
  })));
  origin = await listen(createServer(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret })));
  await registerVerifiedUser(origin, { webhook, ...IDENTITY, password: PASSWORDS[0], name: NAME });
  log('disposable DB + two-service API + local reset-link webhook ready', { db: db.name });

  browser = await open({ width: 390, height: 844, mobile: true });
  await forgotAndReset();
  log('PASS 390px forgot, wrong link, expired link, fresh link, reset');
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
  // An unknown email gets the same neutral answer; it also keeps this account under the 3-requests limit.
  await browser.fill('input[name=email]', 'unknown_acct@example.test');
  await browser.click('form button[type=submit]');
  await browser.waitText(RESET_SENT);
  await layoutOk('reset-1440');
  await shot('c01-reset-1440');
  await signInUi(PASSWORDS[2]);
  await layoutOk('c02-1440');
  await shot('c02-sessions-1440', '.session-row');
  errors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);

  assert.deepEqual(errors, [], 'uncaught page errors');
  // Refused links, passwords and the revoked reload are expected 400/401 responses from auth endpoints only.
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
      if (webhook) await webhook.close();
      await pool.end();
    } finally {
      await db.drop();
    }
  }
}
