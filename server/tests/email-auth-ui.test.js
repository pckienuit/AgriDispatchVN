import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createApiClient } from '../../web/api.js';
import { consumeResetTokenFromLocation, extractResetTokenFromHash, parseHash } from '../../web/v2/app/routes.js';

// Minimal DOM shim installed before importing ui.js/common.js because ui.js binds `globalThis.document` at load time.
class MockClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  _sync() { this.el._attrs.class = [...this.set].join(' '); }
  add(...names) { for (const n of names) if (n) this.set.add(n); this._sync(); }
  remove(...names) { for (const n of names) this.set.delete(n); this._sync(); }
  contains(n) { return this.set.has(n); }
  setFromString(s) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)); }
}

class MockText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.parentNode = null; }
}

class MockElement {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this._attrs = {};
    this.dataset = {};
    this.listeners = new Map();
    this.classList = new MockClassList(this);
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.checked = false;
    this.value = '';
    this.type = tag === 'input' ? 'text' : '';
    this.isConnected = true;
  }
  set className(v) { this.classList.setFromString(v); this._attrs.class = String(v || ''); }
  get className() { return this._attrs.class || ''; }
  set id(v) { this._attrs.id = String(v); }
  get id() { return this._attrs.id || ''; }
  set name(v) { this._attrs.name = String(v); }
  get name() { return this._attrs.name || ''; }
  set textContent(v) { this.children = v === '' || v === null || v === undefined ? [] : [new MockText(v)]; }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  setAttribute(k, v) {
    const val = String(v);
    this._attrs[k] = val;
    if (k === 'class') this.classList.setFromString(val);
    if (k === 'hidden') this.hidden = true;
    if (k === 'disabled') this.disabled = true;
    if (k === 'readonly') this.readOnly = true;
    if (k === 'type') this.type = val;
    if (k === 'value') this.value = val;
    if (k === 'checked') this.checked = true;
  }
  getAttribute(k) { return Object.hasOwn(this._attrs, k) ? this._attrs[k] : null; }
  removeAttribute(k) {
    delete this._attrs[k];
    if (k === 'hidden') this.hidden = false;
    if (k === 'disabled') this.disabled = false;
  }
  get firstChild() { return this.children[0] || null; }
  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined || n === false) continue;
      const node = typeof n === 'string' || typeof n === 'number' ? new MockText(n) : n;
      node.parentNode = this;
      this.children.push(node);
    }
  }
  prepend(...nodes) {
    const items = [];
    for (const n of nodes) {
      if (n === null || n === undefined || n === false) continue;
      const node = typeof n === 'string' || typeof n === 'number' ? new MockText(n) : n;
      node.parentNode = this;
      items.push(node);
    }
    this.children.unshift(...items);
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this.listeners.get(type);
    if (list) this.listeners.set(type, list.filter((fn) => fn !== listener));
  }
  dispatchEvent(evt) {
    evt.target = evt.target || this;
    let cur = this;
    while (cur) {
      for (const fn of cur.listeners.get(evt.type) || []) fn(evt);
      cur = cur.parentNode;
    }
  }
  click() { this.dispatchEvent({ type: 'click', preventDefault() {} }); }
  focus() {}
  matches(sel) {
    return sel.split(',').map((s) => s.trim()).some((part) => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      if (part.startsWith('#')) return this.id === part.slice(1);
      const attrMatch = part.match(/^([a-z0-9]+)?\[([^=\]]+)(?:=([^\]]+))?\]$/i);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        const got = this.getAttribute(attr);
        if (got === null) return false;
        return val === undefined ? true : got === val.replace(/^["']|["']$/g, '');
      }
      return this.tagName === part.toUpperCase();
    });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.nodeType === 1 && cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.nodeType === 1) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

if (!globalThis.document) {
  globalThis.Node = MockElement;
  globalThis.document = {
    createElement: (tag) => new MockElement(tag),
    createTextNode: (t) => new MockText(t),
    getElementById: () => null,
    documentElement: new MockElement('html'),
  };
}
globalThis.FormData = class MockFormData {
  constructor(form) {
    this._map = new Map();
    for (const el of form.querySelectorAll('input, select, textarea')) {
      if (el.name) this._map.set(el.name, el.value);
    }
  }
  get(k) { return this._map.has(k) ? this._map.get(k) : null; }
};

const { cooldownSecondsFrom, errorText, isDeliveryUnavailableError } = await import('../../web/v2/app/actions.js');
const {
  resetAuthUiStateForTests,
  screens,
  validateContactPhone,
  validateEmail,
  validateLegacyIdentifier,
  validateNewPassword,
  validateResetTokenFormat,
  validateUsername,
  validateVerificationOtp,
} = await import('../../web/v2/screens/common.js');

test('extractResetTokenFromHash extracts 43-char contract token on C-01 and builds a clean hash without token', () => {
  const token43 = 'A'.repeat(43);
  const out = extractResetTokenFromHash(`#/chung/C-01?buoc=dat-lai-mat-khau&token=${token43}&tiep=%2Fnong-dan%2FF-01`);
  assert.equal(out.token, token43);
  assert.equal(out.cleanHash, '#/chung/C-01?buoc=dat-lai-mat-khau&tiep=%2Fnong-dan%2FF-01');
  assert.equal(out.cleanHash.includes(token43), false);
  assert.equal(out.cleanHash.includes('token='), false);

  const legacyParam = extractResetTokenFromHash('#/chung/c-01?resetToken=tok_Secret_123');
  assert.equal(legacyParam.token, 'tok_Secret_123');
  assert.equal(legacyParam.cleanHash, '#/chung/c-01?buoc=dat-lai-mat-khau');

  const otherRoute = extractResetTokenFromHash(`#/nong-dan/F-01?token=${token43}`);
  assert.equal(otherRoute.token, null);
  assert.equal(otherRoute.cleanHash, '#/nong-dan/F-01');

  const none = extractResetTokenFromHash('#/chung/C-01?buoc=dang-ky');
  assert.equal(none.token, null);
  assert.equal(none.cleanHash, null);

  const parsed = parseHash(`#/chung/C-01?buoc=dat-lai-mat-khau&token=${token43}`);
  assert.equal(parsed.params.token, undefined);
  assert.equal(parsed.params.buoc, 'dat-lai-mat-khau');
});

test('consumeResetTokenFromLocation scrubs URL via history.replaceState before route handling', () => {
  const token43 = 'B'.repeat(43);
  const loc = {
    pathname: '/v2/',
    search: '',
    hash: `#/chung/C-01?buoc=dat-lai-mat-khau&token=${token43}`,
  };
  const replaced = [];
  const history = {
    replaceState(state, title, url) {
      replaced.push({ state, title, url });
    },
  };
  const token = consumeResetTokenFromLocation(loc, history);
  assert.equal(token, token43);
  assert.deepEqual(replaced, [{ state: null, title: '', url: '/v2/#/chung/C-01?buoc=dat-lai-mat-khau' }]);
});

test('email auth errorText and delivery-unavailable helpers follow contract without faking cooldowns', async () => {
  assert.equal(errorText(new ApiError(401, 'INVALID_CREDENTIALS')), 'Email hoặc mật khẩu không đúng.');
  assert.match(errorText(new ApiError(403, 'EMAIL_NOT_VERIFIED')), /xác minh/i);
  assert.match(errorText(new ApiError(400, 'INVALID_RESET_TOKEN')), /Liên kết đặt lại mật khẩu/);
  assert.match(errorText(new ApiError(503, 'SERVICE_UNAVAILABLE')), /chưa sẵn sàng/);
  assert.equal(isDeliveryUnavailableError(new ApiError(503, 'SERVICE_UNAVAILABLE')), true);
  assert.equal(isDeliveryUnavailableError(new ApiError(400, 'INVALID_OTP')), false);

  assert.equal(cooldownSecondsFrom(new ApiError(429, 'RATE_LIMITED', { retryAfter: 45 })), 45);
  assert.equal(cooldownSecondsFrom({ status: 202, data: { status: 'pending' } }), 0);
  assert.equal(cooldownSecondsFrom({ status: 202, data: { status: 'pending' }, retryAfter: 30 }), 30);

  const api = createApiClient({
    useSessionCookie: true,
    fetchImpl: async () => new globalThis.Response(JSON.stringify({ status: 'pending', expiresInSeconds: 600 }), {
      status: 202,
      headers: { 'Retry-After': '17' },
    }),
  });
  const res = await api.request('POST', '/api/auth/verify-email/resend', { body: { email: 'a@example.com' } });
  assert.equal(res.status, 202);
  assert.equal(res.retryAfter, 17);
});

test('pure auth validators enforce exact email, username, contact phone, OTP, and 43-char reset token rules', () => {
  assert.equal(validateEmail(''), 'Nhập email.');
  assert.equal(validateEmail('not-an-email'), 'Email không hợp lệ.');
  assert.equal(validateEmail(' NongDan@Example.COM '), null);

  assert.equal(validateUsername(''), 'Nhập tên người dùng.');
  assert.equal(validateUsername('ab'), 'Tên người dùng gồm 3 đến 30 ký tự chữ thường không dấu, số hoặc dấu gạch dưới (_).');
  assert.equal(validateUsername('bad-name!'), 'Tên người dùng gồm 3 đến 30 ký tự chữ thường không dấu, số hoặc dấu gạch dưới (_).');
  assert.equal(validateUsername(' Nong_Dan_01 '), null);

  assert.equal(validateContactPhone(''), 'Nhập số điện thoại liên lạc.');
  assert.equal(validateContactPhone('', false), null);
  assert.equal(validateContactPhone('12345'), 'Số điện thoại liên lạc không hợp lệ.');
  assert.equal(validateContactPhone('0901 234 567'), null);
  assert.equal(validateContactPhone('+84901234567'), null);

  assert.equal(validateLegacyIdentifier(''), 'Nhập số điện thoại hoặc email của tài khoản cũ.');
  assert.equal(validateLegacyIdentifier('0901234567'), null);
  assert.equal(validateLegacyIdentifier('legacy@example.com'), null);
  assert.equal(validateLegacyIdentifier('bad_id'), 'Email hoặc số điện thoại tài khoản cũ không hợp lệ.');

  assert.equal(validateVerificationOtp(''), 'Nhập mã xác minh 6 chữ số.');
  assert.equal(validateVerificationOtp('12345'), 'Mã xác minh gồm đúng 6 chữ số.');
  assert.equal(validateVerificationOtp('abcdef'), 'Mã xác minh gồm đúng 6 chữ số.');
  assert.equal(validateVerificationOtp(' 123456 '), null);

  assert.equal(validateResetTokenFormat('A'.repeat(43)), true);
  assert.equal(validateResetTokenFormat('A'.repeat(42)), false);
  assert.equal(validateResetTokenFormat('A'.repeat(42) + '!'), false);
  assert.equal(validateNewPassword('matkhau123456'), null);
});

// Reset module auth UI state cleanly around each DOM scenario.
function withMockDom(fn) {
  return Promise.resolve().then(fn).finally(() => {
    resetAuthUiStateForTests();
  });
}

function makeCtx({ params = {}, user = null, resetToken = null, apiHandler } = {}) {
  const { ui } = { ui: null };
  void ui;
  let currentToken = resetToken;
  const calls = [];
  const navigated = [];
  const clearedSessions = [];
  const titles = [];
  return {
    calls,
    navigated,
    clearedSessions,
    titles,
    build: async () => {
      const { ui: kit } = await import('../../web/v2/kit/ui.js');
      const { url } = await import('../../web/v2/app/routes.js');
      const built = new Set(['C-01', 'C-02', 'C-04', 'C-05', 'F-01']);
      return {
        code: user ? 'C-02' : 'C-01',
        role: { slug: 'chung', name: 'Chung', frame: 'mobile', apiRole: null },
        params,
        user,
        built,
        ui: kit,
        h: kit.h,
        url,
        toast() {},
        go(hash) { navigated.push(hash); },
        rerender() {},
        stale: () => false,
        setTitle(title) { titles.push(title); },
        setAction() {},
        notif: { subscribe: () => () => {}, getState: () => ({ items: [], unreadCount: 0 }) },
        session: {
          isSignedIn: () => Boolean(user),
          homeHash: () => '#/nong-dan/F-01',
          signIn() {},
          signOut() {},
          clearLocalSession() { clearedSessions.push(true); },
          logout: async () => {},
          refreshUser: async () => user,
        },
        authReset: {
          hasToken: () => Boolean(currentToken),
          getToken: () => currentToken,
          clearToken: () => { currentToken = null; },
        },
        api: {
          async request(method, path, opts = {}) {
            calls.push({ method, path, opts });
            return apiHandler(method, path, opts);
          },
        },
      };
    },
  };
}

test('C-01 login is email+password only, register uses pendingId in memory, and verify completes with no auto-session', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    const loginHarness = makeCtx({ params: {} });
    const loginNode = c01.render(await loginHarness.build());
    const loginInputs = loginNode.querySelectorAll('input');
    assert.deepEqual(loginInputs.filter((i) => i.type !== 'checkbox').map((i) => i.name), ['email', 'password']);
    assert.equal(loginInputs.find((i) => i.id === 'login-remember').checked, true);
    assert.equal(loginInputs[0].type, 'email');
    assert.equal(loginNode.textContent.includes('6 chữ số đăng nhập'), false);

    // Register flow -> 202 with pendingId -> memory-only verify -> 204 (no auto-login)
    const regHarness = makeCtx({
      params: { buoc: 'dang-ky' },
      apiHandler: async (method, path, opts) => {
        if (path === '/api/auth/register') {
          assert.deepEqual(opts.body, {
            username: 'nongdan_01',
            email: 'nongdan@example.com',
            phone: '0901234567',
            password: 'matkhau-du-dai-123',
          });
          return { status: 202, data: { status: 'pending', pendingId: '11111111-1111-4111-8111-111111111111', expiresInSeconds: 600 } };
        }
        if (path === '/api/auth/verify-email') {
          assert.deepEqual(opts.body, {
            pendingId: '11111111-1111-4111-8111-111111111111',
            email: 'nongdan@example.com',
            otp: '654321',
          });
          return { status: 204, data: null };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });
    const regCtx = await regHarness.build();
    const regNode = c01.render(regCtx);
    const regForm = regNode.querySelector('form');
    regForm.querySelector('input[name="username"]').value = 'NongDan_01';
    regForm.querySelector('input[name="email"]').value = 'NongDan@Example.com';
    regForm.querySelector('input[name="phone"]').value = '0901 234 567';
    regForm.querySelector('input[name="password"]').value = 'matkhau-du-dai-123';
    regForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(regHarness.navigated.at(-1), '#/chung/C-01?buoc=xac-minh-email');
    assert.equal(regHarness.navigated.at(-1).includes('11111111'), false);

    const verifyCtx = await makeCtx({
      params: { buoc: 'xac-minh-email' },
      apiHandler: regCtx.api.request,
    }).build();
    const verifyNode = c01.render(verifyCtx);
    assert.equal(verifyNode.textContent.includes('đã được gửi'), false);
    assert.match(verifyNode.textContent, /đã được tiếp nhận.*kiểm tra hộp thư/i);
    const verifyForm = verifyNode.querySelector('form');
    verifyForm.querySelector('input[name="otp"]').value = '654321';
    verifyForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.match(verifyNode.textContent, /Email đã được xác minh/);
    assert.match(verifyNode.textContent, /Đăng nhập/);
  });
});

test('C-01 verify reload without memory pendingId asks user to restart registration safely, and 503 never fakes delivery', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    const missingCtx = await makeCtx({ params: { buoc: 'xac-minh-email' } }).build();
    const missingNode = c01.render(missingCtx);
    assert.equal(missingNode.querySelector('form'), null);
    assert.match(missingNode.textContent, /đăng ký lại|tải lại/i);

    const reg503Harness = makeCtx({
      params: { buoc: 'dang-ky' },
      apiHandler: async () => { throw new ApiError(503, 'SERVICE_UNAVAILABLE'); },
    });
    const reg503Node = c01.render(await reg503Harness.build());
    const reg503Form = reg503Node.querySelector('form');
    reg503Form.querySelector('input[name="username"]').value = 'smtp_off_01';
    reg503Form.querySelector('input[name="email"]').value = 'a@example.com';
    reg503Form.querySelector('input[name="phone"]').value = '0901234567';
    reg503Form.querySelector('input[name="password"]').value = 'matkhau-du-dai-123';
    reg503Form.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(reg503Form.querySelector('.msg--error').hidden, false);
    assert.match(reg503Form.querySelector('.msg--error').textContent, /chưa sẵn sàng/);
    assert.equal(reg503Harness.navigated.length, 0);

    const forgotHarness = makeCtx({
      params: { buoc: 'quen-mat-khau' },
      apiHandler: async () => { throw new ApiError(503, 'SERVICE_UNAVAILABLE'); },
    });
    const forgotNode = c01.render(await forgotHarness.build());
    const forgotForm = forgotNode.querySelector('form');
    forgotForm.querySelector('input[name="email"]').value = 'a@example.com';
    forgotForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    const errEl = forgotForm.querySelector('.msg--error');
    assert.equal(errEl.hidden, false);
    assert.match(errEl.textContent, /chưa sẵn sàng/);
    assert.equal(forgotNode.textContent.includes('Đã nhận yêu cầu đặt lại mật khẩu'), false);
  });
});

test('C-01 keeps pending/401 login neutral, handles legacy 403 EMAIL_NOT_VERIFIED, 409 conflict, and Retry-After resend cooldown', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    const pending401Harness = makeCtx({
      params: {},
      apiHandler: async () => { throw new ApiError(401, 'INVALID_CREDENTIALS'); },
    });
    const pending401Node = c01.render(await pending401Harness.build());
    const pending401Form = pending401Node.querySelector('form');
    pending401Form.querySelector('input[name="email"]').value = 'pending@example.com';
    pending401Form.querySelector('input[name="password"]').value = 'chosen-password-123';
    pending401Form.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.match(pending401Form.querySelector('.msg--error').textContent, /Email hoặc mật khẩu không đúng/);
    const hiddenUnverified = pending401Node.querySelectorAll('.banner').filter((b) => b.textContent.includes('Tài khoản cũ chưa xác minh email'));
    assert.equal(hiddenUnverified.length, 1);
    assert.equal(hiddenUnverified[0].parentNode.hidden, true);

    const loginHarness = makeCtx({
      params: {},
      apiHandler: async () => { throw new ApiError(403, 'EMAIL_NOT_VERIFIED'); },
    });
    const loginNode = c01.render(await loginHarness.build());
    const loginForm = loginNode.querySelector('form');
    const emailInput = loginForm.querySelector('input[name="email"]');
    emailInput.value = 'unverified@example.com';
    loginForm.querySelector('input[name="password"]').value = 'some-password-123';
    loginForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(emailInput.getAttribute('aria-invalid'), 'true');
    assert.equal(emailInput.getAttribute('aria-describedby').includes('login-error'), true);
    assert.match(loginForm.querySelector('.msg--error').textContent, /Tài khoản cũ chưa xác minh email/);
    const visibleLegacyBanner = loginNode.querySelectorAll('.banner').find((b) => b.textContent.includes('Tài khoản cũ chưa xác minh email'));
    assert.equal(visibleLegacyBanner.parentNode.hidden, false);
    assert.equal(visibleLegacyBanner.textContent.includes('Đăng ký mới'), false);

    // Register -> verify hits 409 CONFLICT (race) and resend hits 429 Retry-After: 12
    const raceHarness = makeCtx({
      params: { buoc: 'dang-ky' },
      apiHandler: async (method, path) => {
        if (path === '/api/auth/register') {
          return { status: 202, data: { status: 'pending', pendingId: '22222222-2222-4222-8222-222222222222', expiresInSeconds: 600 } };
        }
        if (path === '/api/auth/verify-email') {
          throw new ApiError(409, 'CONFLICT');
        }
        if (path === '/api/auth/verify-email/resend') {
          throw new ApiError(429, 'RATE_LIMITED', { retryAfter: 12 });
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });
    const regCtx = await raceHarness.build();
    const regNode = c01.render(regCtx);
    const regForm = regNode.querySelector('form');
    regForm.querySelector('input[name="username"]').value = 'race_user';
    regForm.querySelector('input[name="email"]').value = 'race@example.com';
    regForm.querySelector('input[name="phone"]').value = '0901234567';
    regForm.querySelector('input[name="password"]').value = 'matkhau-du-dai-123';
    regForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));

    const verifyNode = c01.render(await makeCtx({ params: { buoc: 'xac-minh-email' }, apiHandler: regCtx.api.request }).build());
    verifyNode.querySelector('input[name="otp"]').value = '123456';
    verifyNode.querySelector('form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.match(verifyNode.textContent, /Tên người dùng vừa được tài khoản khác xác minh/);

    const resendBtn = verifyNode.querySelectorAll('button').find((b) => b.textContent.includes('Gửi lại mã xác minh'));
    resendBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resendBtn.textContent, 'Gửi lại mã xác minh (12s)');
    assert.equal(resendBtn.getAttribute('aria-disabled'), 'true');
    // Stop interval by detaching mock element
    resendBtn.isConnected = false;
  });
});

test('C-02 shows legacy link card for signed-in unverified legacy user and requires phone when phone is null', async () => {
  await withMockDom(async () => {
    const c02 = screens.find((s) => s.code === 'C-02');
    const legacyUser = {
      id: '00000000-0000-4000-8000-000000000099',
      username: null,
      email: 'old@example.com',
      emailVerified: false,
      phone: null,
      name: 'Nông dân cũ',
      roles: ['farmer'],
    };
    const harness = makeCtx({
      user: legacyUser,
      apiHandler: async (method, path, opts) => {
        if (path === '/api/role-requests?limit=20&offset=0') return { status: 200, data: { items: [] } };
        if (path === '/api/auth/sessions') return { status: 200, data: { sessions: [] } };
        if (path === '/api/auth/legacy-email/link') {
          assert.equal(opts.auth, true);
          assert.deepEqual(opts.body, {
            email: 'old@example.com',
            username: 'nongdan_cu',
            phone: '0912345678',
          });
          return { status: 202, data: { status: 'pending', challengeId: '44444444-4444-4444-8444-444444444444', expiresInSeconds: 600 } };
        }
        if (path === '/api/auth/legacy-email/verify') {
          assert.deepEqual(opts.body, {
            challengeId: '44444444-4444-4444-8444-444444444444',
            email: 'old@example.com',
            otp: '654321',
          });
          return { status: 204, data: null };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });
    const linkCtx = await harness.build();
    const node = await c02.render(linkCtx);
    assert.match(node.textContent, /Xác minh email cho tài khoản cũ/);
    assert.match(node.textContent, /chưa xác minh/);
    const linkForm = node.querySelectorAll('form')[0];
    linkForm.querySelector('input[name="username"]').value = 'nongdan_cu';
    linkForm.querySelector('input[name="phone"]').value = '0912 345 678';
    linkForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(harness.navigated.at(-1), '#/chung/C-01?buoc=xac-minh-email');
    assert.equal(harness.navigated.at(-1).includes('44444444'), false);

    const c01 = screens.find((s) => s.code === 'C-01');
    const verifyNode = c01.render(await makeCtx({ params: { buoc: 'xac-minh-email' }, user: legacyUser, apiHandler: linkCtx.api.request }).build());
    verifyNode.querySelector('input[name="otp"]').value = '654321';
    verifyNode.querySelector('form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.match(verifyNode.textContent, /Đã chuyển đổi và xác minh email/);
  });
});

test('C-01 reset password validates 43-char token without consuming it, handles missing/expired token, and submits newPassword', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    const missingTokenNode = c01.render(await makeCtx({ params: { buoc: 'dat-lai-mat-khau' }, resetToken: null }).build());
    assert.equal(missingTokenNode.querySelector('form'), null);
    assert.match(missingTokenNode.textContent, /Yêu cầu liên kết/);

    const token43 = 'C'.repeat(43);
    const resetHarness = makeCtx({
      params: { buoc: 'dat-lai-mat-khau' },
      resetToken: token43,
      apiHandler: async (method, path, opts) => {
        if (path === '/api/auth/reset-password/validate') {
          assert.deepEqual(opts.body, { token: token43 });
          return { status: 200, data: { valid: true } };
        }
        if (path === '/api/auth/reset-password') {
          assert.deepEqual(opts.body, { token: token43, newPassword: 'matkhau-moi-12345' });
          return { status: 204, data: null };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });
    const resetCtx = await resetHarness.build();
    const resetNode = c01.render(resetCtx);
    await new Promise((r) => setTimeout(r, 10));
    const resetForm = resetNode.querySelector('form');
    assert.ok(resetForm);
    resetForm.querySelector('input[name="newPassword"]').value = 'matkhau-moi-12345';
    resetForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resetCtx.authReset.hasToken(), false);
    assert.match(resetNode.textContent, /Đã đặt lại mật khẩu/);
  });
});

test('C-01 legacy migration supports phone or email proof and revokes local session after legacy verify', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    const legacyHarness = makeCtx({
      params: { buoc: 'chuyen-doi' },
      apiHandler: async (method, path, opts) => {
        if (path === '/api/auth/legacy-email/start') {
          assert.deepEqual(opts.body, {
            legacyIdentifier: '0909888777',
            password: 'old-password-123',
            email: 'moi@example.com',
            username: 'cu_nong_dan',
          });
          return { status: 202, data: { status: 'pending', challengeId: '33333333-3333-4333-8333-333333333333', expiresInSeconds: 600 } };
        }
        if (path === '/api/auth/legacy-email/verify') {
          assert.deepEqual(opts.body, {
            challengeId: '33333333-3333-4333-8333-333333333333',
            email: 'moi@example.com',
            otp: '112233',
          });
          return { status: 204, data: null };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });
    const startCtx = await legacyHarness.build();
    const startNode = c01.render(startCtx);
    const startForm = startNode.querySelector('form');
    startForm.querySelector('input[name="legacyIdentifier"]').value = '0909 888 777';
    startForm.querySelector('input[name="password"]').value = 'old-password-123';
    startForm.querySelector('input[name="email"]').value = 'Moi@Example.com';
    startForm.querySelector('input[name="username"]').value = 'Cu_Nong_Dan';
    startForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(legacyHarness.navigated.at(-1), '#/chung/C-01?buoc=xac-minh-email');
    assert.equal(legacyHarness.navigated.at(-1).includes('33333333'), false);

    const verifyHarness = makeCtx({
      params: { buoc: 'xac-minh-email' },
      user: { id: 'u1', name: 'Old', roles: ['farmer'], emailVerified: false },
      apiHandler: startCtx.api.request,
    });
    const verifyNode = c01.render(await verifyHarness.build());
    assert.equal(verifyNode.textContent.includes('đã được gửi'), false);
    assert.match(verifyNode.textContent, /đã được tiếp nhận.*kiểm tra hộp thư/i);
    verifyNode.querySelector('input[name="otp"]').value = '112233';
    verifyNode.querySelector('form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(verifyHarness.clearedSessions.length, 1);
    assert.match(verifyNode.textContent, /Đăng nhập/);
  });
});

test('C-01 legacy verify rejects missing in-memory challengeId safely without submitting', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    const noChallenge = makeCtx({
      params: { buoc: 'xac-minh-email' },
      apiHandler: async () => { throw new Error('Should not call verify without challengeId'); },
    });
    // Start legacy flow with missing challengeId (malformed 202) -> verify view stays guarded.
    const startHarness = makeCtx({
      params: { buoc: 'chuyen-doi' },
      apiHandler: async () => ({ status: 202, data: { status: 'pending', expiresInSeconds: 600 } }),
    });
    const startNode = c01.render(await startHarness.build());
    const startForm = startNode.querySelector('form');
    startForm.querySelector('input[name="legacyIdentifier"]').value = '0909888777';
    startForm.querySelector('input[name="password"]').value = 'old-password-123';
    startForm.querySelector('input[name="email"]').value = 'moi@example.com';
    startForm.querySelector('input[name="username"]').value = 'cu_nong_dan';
    startForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));

    const guardedNode = c01.render(await noChallenge.build());
    assert.equal(guardedNode.querySelector('form'), null);
    assert.match(guardedNode.textContent, /Chưa có yêu cầu xác minh email đang chờ/);
    assert.equal(noChallenge.calls.length, 0);
  });
});

test('C-01 sets dynamic outer page title per active auth step via ctx.setTitle', async () => {
  await withMockDom(async () => {
    const c01 = screens.find((s) => s.code === 'C-01');
    assert.equal(c01.title, 'Đăng nhập');

    const loginHarness = makeCtx({ params: {} });
    c01.render(await loginHarness.build());
    assert.equal(loginHarness.titles.at(-1), 'Đăng nhập');

    const regHarness = makeCtx({ params: { buoc: 'dang-ky' } });
    c01.render(await regHarness.build());
    assert.equal(regHarness.titles.at(-1), 'Tạo tài khoản');

    const verifyHarness = makeCtx({ params: { buoc: 'xac-minh-email' } });
    c01.render(await verifyHarness.build());
    assert.equal(verifyHarness.titles.at(-1), 'Xác minh email');

    const forgotHarness = makeCtx({ params: { buoc: 'quen-mat-khau' } });
    c01.render(await forgotHarness.build());
    assert.equal(forgotHarness.titles.at(-1), 'Đặt lại mật khẩu');

    const resetHarness = makeCtx({ params: { buoc: 'dat-lai-mat-khau' }, resetToken: null });
    c01.render(await resetHarness.build());
    assert.equal(resetHarness.titles.at(-1), 'Đặt lại mật khẩu');

    const signedInRegHarness = makeCtx({
      params: { buoc: 'dang-ky' },
      user: { id: 'u1', name: 'Farmer', roles: ['farmer'], emailVerified: true },
    });
    c01.render(await signedInRegHarness.build());
    assert.equal(signedInRegHarness.titles.at(-1), 'Đăng nhập');
  });
});


