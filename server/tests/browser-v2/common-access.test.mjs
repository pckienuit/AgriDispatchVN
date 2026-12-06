// Browser check for shared access screens C-01 (phone + password sign-in, D4) and C-04 (unknown route vs wrong role).
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium at 390 and 1440 px.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[common-access]', ...args);
const SHOTS = process.env.COMMON_ACCESS_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-common-access-shots-')));
const PASSWORD = 'TestPass!12345';
const WRONG_PASSWORD = 'WrongPass!99999';
const PHONE = '0914000001';
const NAME = 'Thử nông dân C-01';
const WRONG_MSG = 'Số điện thoại hoặc mật khẩu không đúng.';
const EXPIRED_MSG = 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
const DENIED_TITLE = 'Tài khoản chưa có quyền xem nội dung này';
const NOT_FOUND_TITLE = 'Không tìm thấy trang này';
const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const pageErrors = [];
const consoleErrors = [];
const results = [];
let browser;
let origin;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function api(method, path, { token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function pressKey(key, code, windowsVirtualKeyCode) {
  const base = { key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(250);
}

// Returns the visible text and href of the first link or button with exactly this label.
const control = (label) => browser.ev(`(()=>{const el=[...document.querySelectorAll('a,button')].find(e=>e.textContent.trim()===${JSON.stringify(label)}&&e.offsetParent!==null);return el?{tag:el.tagName,href:el.getAttribute('href'),type:el.getAttribute('type')}:null})()`);
// Empty-state title (h3 inside main, kit ui.empty).
const heading = () => browser.ev("(document.querySelector('#main h3')||{}).textContent||null");
// Screen title (first h1; mobile frame puts it in header.mbar, outside #main).
const screenTitle = () => browser.ev("(document.querySelector('h1')||{}).textContent||null");
const hash = () => browser.ev('location.hash');

async function openBrowser(width) {
  if (browser) {
    pageErrors.push(...browser.errors);
    consoleErrors.push(...browser.consoleErrors);
    await browser.close();
  }
  browser = await open({ width, height: width < 760 ? 844 : 900, mobile: width < 760 });
  return browser;
}

async function shot(name) {
  const path = join(SHOTS, `${name}.png`);
  await browser.shot(path);
  return path;
}

async function layoutOk(name) {
  const layout = await browser.layout();
  assert.ok(layout.sw <= layout.w, `${name}: horizontal overflow ${JSON.stringify(layout)}`);
  assert.deepEqual(layout.wide, [], `${name}: elements past viewport ${JSON.stringify(layout)}`);
}

async function runFlow(width) {
  const tag = `${width}px`;
  await openBrowser(width);
  const b = browser;

  // C-04 unknown route while signed out is public: 404 page, not a login redirect.
  await b.go(`${origin}/v2/#/nong-dan/F-99`);
  await b.waitText(NOT_FOUND_TITLE);
  assert.equal(await heading(), NOT_FOUND_TITLE, `${tag} signed-out unknown route heading`);
  const signedOutLink = await control('Đăng nhập');
  assert.deepEqual(signedOutLink && { href: signedOutLink.href }, { href: '#/chung/C-01' }, `${tag} signed-out C-04 login link`);
  await layoutOk(`c04-unknown-out-${tag}`);
  results.push({ check: 'C-04 unknown route signed out', width: tag, link: '#/chung/C-01' });

  // Protected route while signed out: redirected to C-01 with the original route kept for resume.
  await b.go(`${origin}/v2/#/nong-dan/F-02`);
  await b.waitFor("location.hash.startsWith('#/chung/C-01') && location.hash.includes('tiep=')");
  const resume = await hash();
  assert.match(resume, /tiep=%2Fnong-dan%2FF-02$/, `${tag} resume target lost: ${resume}`);
  await b.waitFor('!!document.querySelector("input[name=phone]")');

  const invalid = () => b.ev("[...document.querySelectorAll('input')].filter(e => e.closest('.field--invalid') && e.getAttribute('aria-invalid') === 'true').map(e => e.name)");
  const submit = 'form button[type=submit]';
  // aria-describedby of an input, as the text of each element it points at (hint first, then the error banner).
  const described = (name) => b.ev(`(() => { const ids = document.querySelector('input[name=${name}]').getAttribute('aria-describedby'); return ids ? ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? 'MISSING ' + id) : []; })()`);
  const PHONE_HINT = 'Tài khoản cũ tạo bằng email thì nhập email.';
  assert.deepEqual(await described('phone'), [PHONE_HINT], `${tag} phone hint not linked`);
  await b.click(submit);
  await b.waitText('Nhập số điện thoại.');
  assert.deepEqual(await invalid(), ['phone'], `${tag} missing phone highlighted another input`);
  assert.deepEqual(await described('phone'), [PHONE_HINT, 'Nhập số điện thoại.'], `${tag} phone error not linked after the hint`);
  assert.deepEqual(await described('password'), [], `${tag} password linked to a phone error`);
  await b.fill('input[name=phone]', '123');
  assert.deepEqual(await invalid(), [], `${tag} editing phone did not clear its error`);
  assert.deepEqual(await described('phone'), [PHONE_HINT], `${tag} fixed phone still linked to the error`);
  assert.equal(await b.ev(`document.querySelector('${submit}').textContent`), 'Đăng nhập');
  assert.equal(await b.ev("document.querySelector('.msg--error').hidden"), true);
  await b.click(submit);
  await b.waitText('Số điện thoại không hợp lệ.');
  assert.deepEqual(await invalid(), ['phone']);
  await b.fill('input[name=phone]', '+84 914 000 001');
  await b.click(submit);
  await b.waitText('Nhập mật khẩu.');
  assert.deepEqual(await invalid(), ['password']);
  await b.fill('input[name=password]', '');
  await b.fill('input[name=phone]', '');

  assert.deepEqual(await control('Giới thiệu nền tảng'), { tag: 'A', href: '/landing/', type: null });
  await b.hash('#/chung/C-01?buoc=dang-ky');
  await b.fill('input[name=phone]', PHONE);
  await b.click(submit);
  await b.waitText('Nhập họ và tên.');
  assert.deepEqual(await invalid(), ['name']);
  await b.fill('input[name=name]', NAME);
  assert.deepEqual(await invalid(), []);
  await b.fill('input[name=password]', 'short');
  await b.click(submit);
  await b.waitText('Mật khẩu cần ít nhất 12 byte UTF-8.');
  assert.deepEqual(await invalid(), ['password']);
  assert.deepEqual(await described('password'), ['Từ 12 đến 128 byte UTF-8 (ít nhất 12 ký tự không dấu).', 'Mật khẩu cần ít nhất 12 byte UTF-8.'], `${tag} register password hint or error not linked`);
  await b.fill('input[name=password]', 'short-but-edited');
  assert.deepEqual(await described('password'), ['Từ 12 đến 128 byte UTF-8 (ít nhất 12 ký tự không dấu).'], `${tag} edited password still linked to the error`);
  // 6 x 2-byte UTF-8 chars = 12 bytes -> UI must allow registering with real API
  if (width === 390) {
    const utf8Phone = '0914000088';
    await b.fill('input[name=phone]', utf8Phone);
    await b.fill('input[name=name]', 'Thử UTF8 12 byte');
    await b.fill('input[name=password]', 'á'.repeat(6));
    await b.click(submit);
    await b.waitFor("location.hash.startsWith('#/nong-dan/F-01')");
    await b.ev("fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })");
    await b.send('Network.clearBrowserCookies');
    await b.send('Page.reload');
    await b.waitFor('document.readyState === "complete"');
    await b.hash('#/chung/C-01?buoc=dang-ky');
    await b.waitFor('!!document.querySelector("input[name=phone]")');
    await b.fill('input[name=phone]', '0914000099');
    await b.fill('input[name=name]', NAME);
    await b.fill('input[name=password]', 'ệ'.repeat(43));
    await b.click(submit);
    await b.waitText('Mật khẩu tối đa 128 byte UTF-8.');
  }
  await b.hash(resume);

  // Password box: same width and left edge as the phone box, toggle inside it, on top, at least 44 px, and it works.
  const box = await b.ev(`(() => {
    const r = (el) => { const x = el.getBoundingClientRect(); return { l: x.left, r: x.right, t: x.top, b: x.bottom, w: x.width, h: x.height }; };
    const toggle = document.querySelector('.password-toggle');
    const t = r(toggle);
    return { phone: r(document.querySelector('input[name=phone]')), pass: r(document.querySelector('input[name=password]')), t,
      onTop: document.elementFromPoint(t.l + t.w / 2, t.t + t.h / 2) === toggle };
  })()`);
  assert.ok(Math.abs(box.pass.l - box.phone.l) < 1 && Math.abs(box.pass.w - box.phone.w) < 1, `${tag} password box not aligned with phone ${JSON.stringify(box)}`);
  assert.ok(box.t.l >= box.pass.l && box.t.r <= box.pass.r && box.t.t >= box.pass.t && box.t.b <= box.pass.b, `${tag} toggle outside the password box ${JSON.stringify(box)}`);
  assert.ok(box.t.w >= 44 && box.t.h >= 44, `${tag} toggle smaller than 44 px ${JSON.stringify(box.t)}`);
  assert.equal(box.onTop, true, `${tag} something covers the show-password toggle`);
  await b.fill('input[name=password]', 'abc');
  await b.click('.password-toggle');
  assert.deepEqual(await b.ev("[document.querySelector('input[name=password]').type, document.querySelector('.password-toggle').textContent, document.querySelector('.password-toggle').getAttribute('aria-label')]"),
    ['text', 'Ẩn', 'Ẩn mật khẩu'], `${tag} toggle did not show the password`);
  await b.click('.password-toggle');
  assert.equal(await b.ev("document.querySelector('input[name=password]').type"), 'password', `${tag} toggle did not hide the password again`);
  await b.fill('input[name=password]', '');

  // Keyboard path: phone -> password -> Hiện toggle -> submit, reached with real Tab key events.
  await b.ev("document.querySelector('input[name=phone]').focus()");
  await pressKey('Tab', 'Tab', 9);
  assert.equal(await b.ev("document.activeElement.name"), 'password', `${tag} Tab from phone should reach password`);
  await pressKey('Tab', 'Tab', 9);
  assert.equal(await b.ev("document.activeElement.textContent"), 'Hiện', `${tag} Tab from password should reach the show-password toggle`);
  await pressKey('Tab', 'Tab', 9);
  assert.equal(await b.ev("document.activeElement.getAttribute('type')"), 'submit', `${tag} Tab from password should reach submit`);

  // Wrong password: actual server message, no authentication, stays on C-01.
  await b.fill('input[name=phone]', PHONE);
  await b.fill('input[name=password]', WRONG_PASSWORD);
  await b.click('form button[type=submit]');
  await b.waitText(WRONG_MSG);
  assert.equal(await b.ev("document.querySelector('.msg--error').getAttribute('role')"), 'alert', `${tag} error message should be role=alert`);
  assert.equal(await b.ev("document.querySelector('.msg--error').hidden"), false, `${tag} error message hidden`);
  assert.match(await hash(), /^#\/chung\/C-01/, `${tag} wrong password changed route`);
  assert.equal(await b.ev("!!document.querySelector('input[name=password]')"), true, `${tag} wrong password left form`);
  assert.equal(await b.ev("document.body.innerText.includes('Đăng xuất')"), false, `${tag} wrong password authenticated`);
  assert.deepEqual(await invalid(), ['phone', 'password']);
  assert.deepEqual(await described('password'), [WRONG_MSG], `${tag} wrong-password error not linked to password`);
  assert.deepEqual(await described('phone'), [PHONE_HINT, WRONG_MSG], `${tag} wrong-password error not linked to phone`);
  const shotWrong = await shot(`c01-wrong-password-${width}`);
  await layoutOk(`c01-wrong-${tag}`);
  await b.fill('input[name=password]', '');
  assert.deepEqual(await invalid(), ['phone']);
  assert.deepEqual(await described('password'), [], `${tag} cleared password still linked to the error`);
  await b.fill('input[name=phone]', '');
  assert.deepEqual(await invalid(), []);
  assert.equal(await b.ev("document.querySelector('.msg--error').hidden"), true);
  assert.equal(await b.ev(`document.querySelector('${submit}').textContent`), 'Đăng nhập');

  // Still unauthenticated: a protected route must redirect back to C-01, not render.
  await b.go(`${origin}/v2/#/nong-dan/F-02`);
  await b.waitFor("location.hash.startsWith('#/chung/C-01')");
  assert.equal(await b.ev("!!document.querySelector('input[name=password]')"), true, `${tag} protected route rendered after failed login`);

  // Correct password (retyped): resumes the stored protected route.
  await b.waitFor('!!document.querySelector("input[name=phone]")');
  await b.fill('input[name=phone]', PHONE);
  await b.fill('input[name=password]', PASSWORD);
  await b.click('form button[type=submit]');
  await b.waitFor("location.hash.startsWith('#/nong-dan/F-02')");
  await b.waitText('Thửa ruộng');
  assert.equal(await screenTitle(), 'Thửa ruộng', `${tag} resumed route heading`);
  await b.waitText('Đăng nhập thành công');
  assert.equal(await b.ev("document.body.innerText.includes('Đăng xuất') || document.body.innerText.includes('Thêm thửa')"), true, `${tag} resumed route not signed-in content`);
  await layoutOk(`f02-resumed-${tag}`);
  const shotResumed = await shot(`f02-resumed-${width}`);

  // C-04 wrong role on a registered route: farmer opens HTX screen (H-01). Distinct from unknown route.
  await b.go(`${origin}/v2/#/htx/H-01`);
  await b.waitText(DENIED_TITLE);
  assert.equal(await heading(), DENIED_TITLE, `${tag} denied heading`);
  assert.equal(await b.ev("document.body.innerText.includes('Không tìm thấy trang này')"), false, `${tag} denied page shows unknown-route copy`);
  const home = await control('Về trang chính');
  const account = await control('Tài khoản và vai trò');
  assert.deepEqual(home && { href: home.href }, { href: '#/nong-dan/F-01' }, `${tag} denied home link`);
  assert.deepEqual(account && { href: account.href }, { href: '#/chung/C-02' }, `${tag} denied account link`);
  assert.equal(await b.ev("!!document.querySelector('#main')") , true, `${tag} denied page missing main`);
  await layoutOk(`c04-denied-${tag}`);
  const shotDenied = await shot(`c04-denied-${width}`);
  results.push({ check: 'C-04 wrong role', width: tag, links: ['#/nong-dan/F-01', '#/chung/C-02'] });

  // Unknown route while signed in: different copy and home link only.
  await b.go(`${origin}/v2/#/nong-dan/F-99`);
  await b.waitText(NOT_FOUND_TITLE);
  assert.equal(await control('Tài khoản và vai trò'), null, `${tag} unknown route offers role-account link`);
  const shotUnknown = await shot(`c04-unknown-${width}`);
  await layoutOk(`c04-unknown-in-${tag}`);

  // Recovery link works: the denied page's account link opens C-02 with the signed-in user.
  await b.go(`${origin}/v2/#/htx/H-01`);
  await b.waitText(DENIED_TITLE);
  await b.click('a[href="#/chung/C-02"]');
  await b.waitFor("location.hash.startsWith('#/chung/C-02')");
  await b.waitText('Tài khoản');
  assert.equal(await b.ev("document.body.innerText.includes('Thử nông dân C-01')"), true, `${tag} C-02 missing user name`);

  // Session lost: the server revokes the session, the next protected call gets 401, and the app returns to C-01
  // with a clear message instead of showing stale signed-in content.
  const revoked = await pool.query('UPDATE account.sessions SET revoked_at = now() WHERE revoked_at IS NULL');
  assert.ok(revoked.rowCount >= 1, `${tag} no live session to revoke`);
  await b.hash('#/nong-dan/F-02');
  await b.waitFor("location.hash.startsWith('#/chung/C-01')");
  await b.waitText(EXPIRED_MSG);
  assert.equal(await b.ev("!!document.querySelector('input[name=password]')"), true, `${tag} expired session did not show the sign-in form`);
  assert.equal(await b.ev("document.body.innerText.includes('Đăng xuất')"), false, `${tag} expired session still looks signed in`);
  await layoutOk(`c01-session-expired-${tag}`);
  const shotExpired = await shot(`c01-session-expired-${width}`);

  results.push({ check: 'screenshots', width: tag, files: [shotWrong, shotResumed, shotDenied, shotUnknown, shotExpired] });
  log(`PASS ${tag}`, { hashes: [resume] });
}

try {
  await migrate(pool);
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 } }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  const reg = await api('POST', '/api/auth/register', { body: { phone: PHONE, password: PASSWORD, name: NAME } });
  assert.equal(reg.status, 201, `register: ${JSON.stringify(reg.data)}`);
  log('disposable DB + two-service API ready', { db: db.name });

  for (const width of [390, 1440]) await runFlow(width);

  pageErrors.push(...browser.errors);
  consoleErrors.push(...browser.consoleErrors);
  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
  // Only two deliberate 401s per width may be logged: the wrong-password login, and the call made after the session was revoked.
  const loginFailures = consoleErrors.filter((e) => /status of 401 \(Unauthorized\) \S*\/api\/auth\/login$/.test(e));
  const expiredCalls = consoleErrors.filter((e) => /status of 401 \(Unauthorized\) \S*\/api\/(?!auth\/login)\S+$/.test(e));
  assert.equal(loginFailures.length + expiredCalls.length, consoleErrors.length, `unexpected console errors: ${consoleErrors.join(' | ')}`);
  assert.equal(loginFailures.length, 2, `expected one login 401 per width, got ${loginFailures.length}`);
  // F-02 loads fields and services in parallel, so one revoked session can log more than one 401 per width.
  assert.ok(expiredCalls.length >= 2, `expected a revoked-session 401 at both widths, got ${expiredCalls.length}`);
  log('expected console errors (wrong-password and revoked-session 401 per width)', consoleErrors.length);
  log('PASS common access C-01/C-04', { shots: SHOTS, results: results.length });
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })));
      await pool.end();
    } finally {
      await db.drop();
    }
  }
}
