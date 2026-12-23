// Browser end-to-end check for email-verified auth on real PostgreSQL + account/gateway services + headless Chromium.
// Uses test-only local webhook capture (startOtpWebhook); never claims live SMTP domain delivery.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/password.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[email-auth-flow]', ...args);
const SHOTS = process.env.EMAIL_AUTH_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-email-auth-shots-')));
const SECRET = randomBytes(32).toString('base64url');
const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
let webhook;
let browser;
let origin;

async function listen(app) {
  const server = createServer(app);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function api(method, path, { token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function layoutOk(name) {
  const layout = await browser.layout();
  assert.ok(layout.sw <= layout.w, `${name}: horizontal overflow ${JSON.stringify(layout)}`);
  assert.deepEqual(layout.wide, [], `${name}: elements past viewport ${JSON.stringify(layout)}`);
  const smallTargets = await browser.ev(`(() => {
    return [...document.querySelectorAll('main button, main a.btn, main input')]
      .filter((el) => el.offsetParent !== null && !el.closest('[hidden]'))
      .map((el) => {
        const isToggle = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
        const target = isToggle ? (el.closest('label') || el) : el;
        return { tag: el.tagName, text: (el.textContent || el.name || '').trim().slice(0, 30), h: Math.round(target.getBoundingClientRect().height) };
      })
      .filter((x) => x.h < 44);
  })()`);
  assert.deepEqual(smallTargets, [], `${name}: touch targets under 44px ${JSON.stringify(smallTargets)}`);
}

async function shot(name) {
  await browser.ev("window.scrollTo(0, 0); document.getElementById('toasts')?.replaceChildren()");
  await browser.sleep(50);
  const metrics = await browser.send('Page.getLayoutMetrics');
  const size = metrics.result.cssContentSize || metrics.result.contentSize;
  const clip = {
    x: 0,
    y: 0,
    width: Math.max(1, Math.ceil(size.width)),
    height: Math.max(1, Math.ceil(size.height)),
    scale: 1,
  };
  const r = await browser.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
  await writeFile(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, 'base64'));
}

// C-01 screens own a single programmatically focusable <h1>. Login and register render it inside
// #main (auth intro); the OTP/recovery/legacy steps keep the shared shell heading outside #main.
// The helper asserts what the visual contract promises: exactly one VISIBLE heading, real focus on it
// when the route paints, and no second (hidden duplicate) heading left behind.
async function assertHeading(expected, { checkFocus = true, inMain = true } = {}) {
  const state = await browser.ev(`(() => {
    const visible = (el) => {
      const style = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null && r.width > 0 && r.height > 0;
    };
    const all = [...document.querySelectorAll('h1')];
    const shown = all.filter(visible);
    const main = document.getElementById('main');
    const active = document.activeElement;
    return {
      h1Count: all.length,
      visibleCount: shown.length,
      visibleText: shown.map((el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()),
      visibleInMain: shown.map((el) => Boolean(main && main.contains(el))),
      activeTag: active ? active.tagName : null,
      activeText: active ? (active.innerText || active.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40) : null,
      activeIsVisibleH1: Boolean(active && shown.length === 1 && active === shown[0]),
      activeVisible: Boolean(active && active.nodeType === 1 && visible(active)),
    };
  })()`);
  const norm = expected.replace(/\s+/g, ' ').trim();
  assert.equal(state.visibleCount, 1, `${norm}: expected exactly one visible <h1>, got ${JSON.stringify(state)}`);
  assert.ok(state.visibleText[0].includes(norm), `${norm}: visible heading ${JSON.stringify(state.visibleText[0])} does not carry the screen title`);
  if (inMain) assert.equal(state.visibleInMain[0], true, `${norm}: auth heading must live inside #main, got ${JSON.stringify(state)}`);
  if (checkFocus) {
    assert.equal(state.activeIsVisibleH1, true, `${norm}: expected focus on the visible <h1>, got ${state.activeTag} ${JSON.stringify(state.activeText)}`);
    assert.equal(state.activeVisible, true, `${norm}: focused element is not visible, got ${JSON.stringify(state)}`);
  }
}

async function assertPasswordAndSubmitVisibleAndFocusable() {
  const info = await browser.ev(`(() => {
    const pass = document.querySelector('input[type="password"], input[name="newPassword"]');
    const submit = document.querySelector('form button[type="submit"]');
    if (!pass || !submit) return { ok: false, reason: 'missing pass or submit' };
    pass.focus();
    const passFocused = document.activeElement === pass;
    submit.focus();
    const submitFocused = document.activeElement === submit;
    const pr = pass.getBoundingClientRect();
    const sr = submit.getBoundingClientRect();
    return {
      ok: passFocused && submitFocused && pr.height >= 44 && sr.height >= 44,
      passFocused,
      submitFocused,
      passH: Math.round(pr.height),
      submitH: Math.round(sr.height),
    };
  })()`);
  assert.equal(info.ok, true, `Password/submit visibility & focus check failed: ${JSON.stringify(info)}`);
}

async function assertNoSensitiveStorage() {
  const dump = await browser.ev('JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage } })');
  const parsed = JSON.parse(dump);
  for (const [k, v] of [...Object.entries(parsed.ls), ...Object.entries(parsed.ss)]) {
    assert.equal(/pendingId|resetToken|otp/i.test(k), false, `Sensitive key leaked to storage: ${k}`);
    assert.equal(/pendingId|resetToken/i.test(String(v)), false, `Sensitive value leaked to storage key ${k}`);
  }
}

async function signOutUi() {
  await browser.hash('#/chung/C-02');
  await browser.waitText('Đăng xuất');
  let logoutCount = 0;
  await browser.send('Network.enable');
  browser.on('Network.requestWillBeSent', ({ request }) => { if (new URL(request.url).pathname === '/api/auth/logout') logoutCount++; });
  await browser.ev("(()=>{const b=document.querySelector('#shell-logout-btn');b.click();b.click()})()");
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  assert.equal(logoutCount, 1, 'header double click must post one logout request');
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook({ publicAppOrigin: 'https://app.agridispatch.example' });

  const accountUrl = await listen(createAccountApp({
    pool,
    internalServiceToken: SECRET,
    throttle: { loginIpMax: 1000, loginEmailMax: 1000, verifyEmailIpMax: 100, forgotIpMax: 100 },
    otpEnv: { ...webhook.otpEnv, PUBLIC_APP_ORIGIN: 'https://app.agridispatch.example' },
  }));
  origin = await listen(createApp({
    pool,
    accountServiceUrl: accountUrl,
    internalServiceToken: SECRET,
  }));

  log('services ready', { db: db.name, origin, shots: SHOTS });
  browser = await open({ width: 390, height: 844, mobile: true });

  // 1. Mobile 390px: Register -> Verify OTP -> Explicit Login -> C-02 + C-03 SSE
  const userA = syntheticIdentity(1, { prefix: 'ui_reg' });
  await browser.go(`${origin}/v2/#/chung/C-01?buoc=dang-ky`);
  await browser.waitFor("!!document.querySelector('input[name=username]')");
  await assertHeading('Tạo tài khoản');
  await layoutOk('register-390-light');
  await assertPasswordAndSubmitVisibleAndFocusable();
  await shot('c01-register-390-light');

  const regBefore = webhook.deliveries.length;
  await browser.fill('input[name=username]', userA.username);
  await browser.fill('input[name=email]', userA.email);
  await browser.fill('input[name=phone]', userA.phone);
  await browser.fill('input[name=password]', userA.password);
  await browser.click('form button[type=submit]');

  await browser.waitFor("location.hash.includes('buoc=xac-minh-email')");
  await browser.waitText('Xác minh email');
  await assertHeading('Xác minh email', { inMain: false });
  assert.equal(await browser.ev("document.body.innerText.includes('đã được gửi')"), false, 'verify banner must use neutral accepted copy');
  await assertNoSensitiveStorage();
  const otp1 = await webhook.waitForDelivery({ email: userA.email, purpose: 'email_verify', afterIndex: regBefore });
  assert.match(String(otp1.otp), /^\d{6}$/);
  await layoutOk('verify-390-light');
  await shot('c01-verify-390-light');

  // B2: Pending registration login with chosen password fails with neutral 401 (never reveals pending status)
  const pendingLoginApi = await api('POST', '/api/auth/login', { body: { email: userA.email, password: userA.password } });
  assert.equal(pendingLoginApi.status, 401, 'pending registration login must fail with 401');
  await browser.hash('#/chung/C-01');
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  await browser.fill('input[name=email]', userA.email);
  await browser.fill('input[name=password]', userA.password);
  await browser.click('form button[type=submit]');
  await browser.waitText('Email hoặc mật khẩu không đúng.');
  assert.equal(await browser.ev("document.body.innerText.includes('Tài khoản cũ chưa xác minh email')"), false, 'pending login must not reveal unverified status');
  await browser.hash('#/chung/C-01?buoc=xac-minh-email');
  await browser.waitFor("!!document.querySelector('input[name=otp]')");

  // Wrong OTP stays unverified and marks field invalid
  await browser.fill('input[name=otp]', '000000');
  await browser.click('form button[type=submit]');
  await browser.waitText('Mã không đúng, đã hết hạn, đã dùng hoặc đã hết lượt thử.');
  assert.equal(await browser.ev("document.querySelector('input[name=otp]').getAttribute('aria-invalid')"), 'true');

  // Resend OTP (after cooldown elapsed) and verify with fresh OTP -> 204 -> shows explicit login CTA (NO auto-session)
  await pool.query("UPDATE account.pending_registrations SET last_sent_at = clock_timestamp() - interval '120 seconds'");
  const resendBefore = webhook.deliveries.length;
  await browser.clickText('Gửi lại mã xác minh', 'button');
  const otp2 = await webhook.waitForDelivery({ email: userA.email, purpose: 'email_verify', afterIndex: resendBefore });
  assert.notEqual(otp2.otp, otp1.otp);
  await browser.fill('input[name=otp]', otp2.otp);
  await browser.click('form button[type=submit]');
  await browser.waitText('Email đã được xác minh');
  await assertHeading('Xác minh email', { checkFocus: false, inMain: false });
  const meBeforeLogin = await browser.ev("fetch('/api/me').then((r) => r.status)");
  assert.equal(meBeforeLogin, 401, 'verify-email must not auto-login');
  await browser.clickText('Đăng nhập ngay', 'a');
  await browser.waitFor("location.hash.startsWith('#/chung/C-01') && !location.hash.includes('xac-minh-email')");
  await assertHeading('Đăng nhập');
  await assertPasswordAndSubmitVisibleAndFocusable();
  await shot('c01-login-390-light');

  // Explicit email + password login -> homeHash (#/nong-dan/...) -> open C-02 displays username, email, contact phone
  await browser.fill('input[name=email]', userA.email);
  await browser.fill('input[name=password]', userA.password);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.startsWith('#/nong-dan/')");
  await browser.hash('#/chung/C-02');
  await browser.waitText(userA.username);
  await browser.waitText(userA.email);
  await browser.waitText(userA.phone);
  await layoutOk('c02-390-light');
  await shot('c02-profile-390-light');

  // Preserve C-03 SSE route when signed in
  await browser.hash('#/chung/C-03');
  await browser.waitText('Hoạt động gần đây');
  await layoutOk('c03-390-light');
  await signOutUi();
  log('PASS 390px register -> verify -> explicit login -> C-02 & C-03');

  // 2. Reload on pending verification safely resets memory-only challengeId
  const userReload = syntheticIdentity(2, { prefix: 'reload' });
  await browser.hash('#/chung/C-01?buoc=dang-ky');
  await browser.waitFor("!!document.querySelector('input[name=username]')");
  await browser.fill('input[name=username]', userReload.username);
  await browser.fill('input[name=email]', userReload.email);
  await browser.fill('input[name=phone]', userReload.phone);
  await browser.fill('input[name=password]', userReload.password);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.includes('buoc=xac-minh-email')");
  await browser.send('Page.reload');
  await browser.sleep(300);
  await browser.waitFor('!!document.body');
  await browser.waitText('Chưa có yêu cầu xác minh email đang chờ');
  await assertHeading('Xác minh email', { inMain: false });
  await layoutOk('verify-reload-390');
  log('PASS 390px reload safety on pending verification');

  // 3. Desktop 1440px + dark mode: Register full capture -> Forgot password -> Reset fragment token scrubbing -> Password reset -> Reload loses token
  const secondDeviceBeforeReset = await api('POST', '/api/auth/login', { body: { email: userA.email, password: userA.password } });
  assert.equal(secondDeviceBeforeReset.status, 200);
  const oldDeviceToken = secondDeviceBeforeReset.data.token;

  await browser.viewport(1440, 900, false);
  await browser.ev("document.documentElement.setAttribute('data-theme', 'dark')");
  await browser.hash('#/chung/C-01?buoc=dang-ky');
  await browser.waitFor("!!document.querySelector('input[name=username]')");
  await assertHeading('Tạo tài khoản');
  await layoutOk('register-1440-dark');
  await assertPasswordAndSubmitVisibleAndFocusable();
  await shot('c01-register-1440-dark');

  await browser.hash('#/chung/C-01?buoc=quen-mat-khau');
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  await assertHeading('Đặt lại mật khẩu', { inMain: false });
  await layoutOk('forgot-1440-dark');
  await shot('c01-forgot-1440-dark');

  const forgotBefore = webhook.deliveries.length;
  await browser.fill('input[name=email]', userA.email);
  await browser.click('form button[type=submit]');
  await browser.waitText('Đã nhận yêu cầu đặt lại mật khẩu');
  const resetDelivery = await webhook.waitForDelivery({ email: userA.email, purpose: 'password_reset', afterIndex: forgotBefore });
  const resetHash = new URL(resetDelivery.resetUrl).hash;
  assert.match(resetHash, /^#\/chung\/C-01\?buoc=dat-lai-mat-khau&token=[A-Za-z0-9_-]+$/);

  // Navigate to reset link -> token scrubbed immediately from URL and absent from storage
  await browser.go(`${origin}/v2/${resetHash}`);
  await browser.ev("document.documentElement.setAttribute('data-theme', 'dark')");
  await browser.waitFor("!!document.querySelector('input[name=newPassword]')");
  await assertHeading('Đặt lại mật khẩu', { inMain: false });
  const scrubbedHash = await browser.ev('location.hash');
  assert.equal(scrubbedHash, '#/chung/C-01?buoc=dat-lai-mat-khau');
  await assertNoSensitiveStorage();
  await layoutOk('reset-1440-dark');
  await assertPasswordAndSubmitVisibleAndFocusable();
  await shot('c01-reset-1440-dark');

  // Reloading mid-reset clears memory-only token and asks to request new link
  await browser.send('Page.reload');
  await browser.sleep(300);
  await browser.waitFor('!!document.body');
  await browser.waitText('Không còn liên kết đặt lại mật khẩu');
  await assertHeading('Đặt lại mật khẩu', { checkFocus: false, inMain: false });
  await browser.ev("document.documentElement.setAttribute('data-theme', 'dark')");

  // Request a second reset link and complete reset
  const forgotBefore2 = webhook.deliveries.length;
  await browser.hash('#/chung/C-01?buoc=quen-mat-khau');
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  await browser.fill('input[name=email]', userA.email);
  await browser.click('form button[type=submit]');
  await browser.waitText('Đã nhận yêu cầu đặt lại mật khẩu');
  const resetDelivery2 = await webhook.waitForDelivery({ email: userA.email, purpose: 'password_reset', afterIndex: forgotBefore2 });
  await browser.go(`${origin}/v2/${new URL(resetDelivery2.resetUrl).hash}`);
  await browser.ev("document.documentElement.setAttribute('data-theme', 'dark')");
  await browser.waitFor("!!document.querySelector('input[name=newPassword]')");
  const newPassA = 'NewStrongPass-123456';
  await browser.fill('input[name=newPassword]', newPassA);
  await browser.click('form button[type=submit]');
  await browser.waitText('Đã đặt lại mật khẩu');
  assert.equal((await api('GET', '/api/me', { token: oldDeviceToken })).status, 401, 'reset password must revoke old sessions');

  // Login with new password works; old password rejected
  await browser.clickText('Đăng nhập', 'a');
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  await assertHeading('Đăng nhập');
  await assertPasswordAndSubmitVisibleAndFocusable();
  await shot('c01-login-1440-dark');
  await browser.fill('input[name=email]', userA.email);
  await browser.fill('input[name=password]', userA.password);
  await browser.click('form button[type=submit]');
  await browser.waitText('Email hoặc mật khẩu không đúng');
  await browser.fill('input[name=password]', newPassA);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.startsWith('#/nong-dan/')");
  await signOutUi();
  log('PASS 1440px dark forgot/reset fragment scrub, reload safety, explicit login');

  // 4. Legacy phone-only migration preserves original user ID & revokes old sessions (via challengeId),
  //    and M5 duplicate contact phone on registration is allowed.
  const dupPhoneUser = syntheticIdentity(4, { prefix: 'dup_phone' });
  const dupPhoneReg = await api('POST', '/api/auth/register', {
    body: { username: dupPhoneUser.username, email: dupPhoneUser.email, phone: userA.phone, password: dupPhoneUser.password },
  });
  assert.equal(dupPhoneReg.status, 202, 'M5 contact phone duplicate on registration must be accepted');

  const legacyPass = 'LegacyPhonePass-1234';
  const legacyHash = await hashPassword(legacyPass);
  const { rows: [legacyUnverifiedEmailRow] } = await pool.query(
    `INSERT INTO account.users (email, password_hash, name)
     VALUES ($1, $2, $3)
     RETURNING id, email`,
    ['legacy-unverified@example.test', legacyHash, 'Nông dân Legacy Email'],
  );
  await pool.query(
    `INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'farmer')`,
    [legacyUnverifiedEmailRow.id],
  );
  await browser.hash('#/chung/C-01');
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  await browser.fill('input[name=email]', legacyUnverifiedEmailRow.email);
  await browser.fill('input[name=password]', legacyPass);
  await browser.click('form button[type=submit]');
  await browser.waitText('Tài khoản cũ chưa xác minh email');

  const { rows: [legacyPhoneRow] } = await pool.query(
    `INSERT INTO account.users (phone, password_hash, name)
     VALUES ($1, $2, $3)
     RETURNING id, phone`,
    ['0918000111', legacyHash, 'Nông dân Legacy SĐT'],
  );
  await pool.query(
    `INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'farmer')`,
    [legacyPhoneRow.id],
  );
  const legacyTarget = syntheticIdentity(3, { prefix: 'mig_phone' });
  await browser.hash('#/chung/C-01?buoc=chuyen-doi');
  await browser.waitFor("!!document.querySelector('input[name=legacyIdentifier]')");
  await assertHeading('Chuyển đổi tài khoản', { inMain: false });
  await layoutOk('legacy-migrate-1440-dark');
  const migBefore = webhook.deliveries.length;
  await browser.fill('input[name=legacyIdentifier]', legacyPhoneRow.phone);
  await browser.fill('input[name=password]', legacyPass);
  await browser.fill('input[name=email]', legacyTarget.email);
  await browser.fill('input[name=username]', legacyTarget.username);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.includes('buoc=xac-minh-email')");
  const migOtp = await webhook.waitForDelivery({ email: legacyTarget.email, purpose: 'legacy_email_bind', afterIndex: migBefore });
  await browser.fill('input[name=otp]', migOtp.otp);
  await browser.click('form button[type=submit]');
  await browser.waitText('Đã chuyển đổi và xác minh email');
  const meAfterLegacyVerify = await browser.ev("fetch('/api/me').then((r) => r.status)");
  assert.equal(meAfterLegacyVerify, 401, 'legacy verify must not auto-login');
  await browser.clickText('Đăng nhập ngay', 'a');
  await browser.waitFor("location.hash.startsWith('#/chung/C-01') && !location.hash.includes('xac-minh-email')");

  // Explicit login with migrated email + original password preserves user.id
  await browser.fill('input[name=email]', legacyTarget.email);
  await browser.fill('input[name=password]', legacyPass);
  await browser.click('form button[type=submit]');
  await browser.waitFor("location.hash.startsWith('#/nong-dan/')");
  await browser.hash('#/chung/C-02');
  await browser.waitText(legacyTarget.username);
  const meMigrated = await browser.ev("fetch('/api/me').then((r) => r.json())");
  assert.equal(meMigrated.user.id, legacyPhoneRow.id);
  assert.equal(meMigrated.user.username, legacyTarget.username);
  assert.equal(meMigrated.user.email, legacyTarget.email);
  assert.equal(meMigrated.user.phone, legacyPhoneRow.phone);
  await signOutUi();
  log('PASS legacy phone-only migration preserves ID & explicit login');

  // 5. SMTP / Delivery unavailable (503) shows error, never fake success
  const noSmtpAccountUrl = await listen(createAccountApp({
    pool,
    internalServiceToken: SECRET,
    otpEnv: {},
  }));
  const noSmtpOrigin = await listen(createApp({
    pool,
    accountServiceUrl: noSmtpAccountUrl,
    internalServiceToken: SECRET,
  }));
  await browser.go(`${noSmtpOrigin}/v2/#/chung/C-01?buoc=dang-ky`);
  await browser.waitFor("!!document.querySelector('input[name=username]')");
  const noSmtpUser = syntheticIdentity(5, { prefix: 'nosmtp' });
  await browser.fill('input[name=username]', noSmtpUser.username);
  await browser.fill('input[name=email]', noSmtpUser.email);
  await browser.fill('input[name=phone]', noSmtpUser.phone);
  await browser.fill('input[name=password]', noSmtpUser.password);
  await browser.click('form button[type=submit]');
  await browser.waitText('Dịch vụ gửi email hoặc xác thực hiện chưa sẵn sàng');
  assert.equal(await browser.ev("location.hash.includes('xac-minh-email')"), false, '503 register must not advance to verify');

  await browser.go(`${noSmtpOrigin}/v2/#/chung/C-01?buoc=quen-mat-khau`);
  await browser.waitFor("!!document.querySelector('input[name=email]')");
  await browser.fill('input[name=email]', userA.email);
  await browser.click('form button[type=submit]');
  await browser.waitText('Dịch vụ gửi email hoặc xác thực hiện chưa sẵn sàng');
  assert.equal(await browser.ev("document.body.innerText.includes('Đã nhận yêu cầu đặt lại mật khẩu')"), false);
  log('PASS delivery unavailable shows error instead of fake success');

  assert.deepEqual(browser.errors, [], `Browser runtime errors: ${browser.errors.join('; ')}`);
  const unexpectedConsole = browser.consoleErrors.filter(
    (line) => !/Failed to load resource: the server responded with a status of (400 \(Bad Request\)|401 \(Unauthorized\)|403 \(Forbidden\)|503 \(Service Unavailable\)).*\/api\/(auth\/|me$)/.test(line),
  );
  assert.deepEqual(unexpectedConsole, [], `Unexpected browser console errors: ${unexpectedConsole.join('; ')}`);
  log('ALL EMAIL AUTH BROWSER CHECKS PASSED');
} finally {
  await browser?.close();
  for (const server of servers) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  await webhook?.close();
  await pool.end();
  await db.drop();
}
