// Màn chung C-01 đến C-04 trên API thật. Bố cục theo demo v2 demo/app/common.js; đăng nhập bằng số điện thoại và
// mật khẩu theo quyết định D4, không gửi OTP.
import { ui } from '../kit/ui.js';
import { apiButton, apiForm } from '../app/actions.js';
import { NAV, ROLES, codeAllowedInRole, homeSlugFor, parseHash, url } from '../app/routes.js';

const h = ui.h;

const ROLE_INFO = {
  farmer: { name: 'Nông dân', desc: 'Khai báo thửa, đặt dịch vụ gặt, xác nhận ruộng, nghiệm thu.' },
  provider: { name: 'Chủ máy', desc: 'Nhận gói việc, quản lý máy và thợ, tuyển thợ, ghi nhận tiền.' },
  operator: { name: 'Thợ lái', desc: 'Tìm việc, ứng tuyển, chạy ca máy được giao.' },
  coop: { name: 'HTX điều phối', desc: 'Nhận ủy quyền, gom đơn thành gói, theo dõi hiện trường.' },
  admin: { name: 'Quản trị nền tảng', desc: 'Duyệt vai trò, phân công hòa giải độc lập.' },
};
const ROLE_ICON = { farmer: 'plant', provider: 'tractor', operator: 'identification-card', coop: 'users-three', admin: 'shield-check' };
const REQUESTABLE = ['provider', 'operator', 'coop'];
const REQUEST_STATUS = { PENDING: ['Chờ duyệt', 'idle'], APPROVED: ['Đã duyệt', 'ok'], REJECTED: ['Bị từ chối', 'error'] };

export function safeNext(value, built) {
  if (typeof value !== 'string' || !/^\/[a-z-]+\/[a-zA-Z]-\d{2}(?:\?|$)/.test(value)) return null;
  const route = parseHash(value);
  if (route.kind !== 'screen' || !built.has(route.code) || !codeAllowedInRole(route.code, route.role.slug)
    || route.code === 'C-01' || route.code === 'C-04') return null;
  return url(route.role.slug, route.code, route.params);
}

// Password box with the Hiện/Ẩn toggle from the Figma C-01. Returns { input, row }; the label must point at input.id.
// The toggle sits inside the box so the password field keeps the same width as the other fields.
function passwordInput({ id = 'login-password', name = 'password', autocomplete, placeholder = 'Nhập mật khẩu', what = 'mật khẩu' }) {
  const input = ui.input({ type: 'password', name, autocomplete, maxlength: 128, placeholder });
  input.id = id;
  const toggle = h('button', { class: 'btn btn--ghost password-toggle', type: 'button', 'aria-controls': id, 'aria-label': `Hiện ${what}` }, 'Hiện');
  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Ẩn' : 'Hiện';
    toggle.setAttribute('aria-label', `${show ? 'Ẩn' : 'Hiện'} ${what}`);
  });
  return { input, row: h('div', { class: 'password-wrap' }, input, toggle) };
}

/* ---------- C-01 ---------- */
function validPhone(value) {
  // Match the account API's accepted Vietnamese mobile formats before submitting.
  const compact = value.replace(/[\s.-]/g, '');
  return value.length <= 32 && /^(?:0|\+?84)[35789]\d{8}$/.test(compact);
}
const validEmail = (value) => value.length <= 254 && /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(value);
const passwordBytes = (value) => new globalThis.TextEncoder().encode(value).length;
const OTP = /^[A-Za-z0-9_-]{22}$/;

// apiForm with the error banner on top (Figma C-01 failed state) linked to the fields it is about through
// aria-describedby. Editing a field unlinks it and hides the banner once no field is left invalid.
function linkedForm({ errorId, submitLabel, ...rest }) {
  const form = apiForm({ submitLabel, ...rest });
  const errorBox = form.querySelector('.msg--error');
  const submit = form.querySelector('button[type=submit]');
  errorBox.id = errorId;
  errorBox.classList.add('msg--banner');
  form.prepend(errorBox);
  function describe(input, linked) {
    const ids = new Set((input.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    if (linked) ids.add(errorId);
    else ids.delete(errorId);
    if (ids.size) input.setAttribute('aria-describedby', [...ids].join(' '));
    else input.removeAttribute('aria-describedby');
  }
  const api = {
    form,
    submit,
    markInvalid(input) {
      input.closest('.field').classList.add('field--invalid');
      input.setAttribute('aria-invalid', 'true');
      describe(input, true);
    },
    clearInvalid(input) {
      input.closest('.field')?.classList.remove('field--invalid');
      input.removeAttribute('aria-invalid');
      describe(input, false);
    },
    clearAll() {
      for (const input of form.querySelectorAll('[aria-invalid=true]')) api.clearInvalid(input);
      submit.textContent = submitLabel;
    },
    invalid(input, message) {
      api.markInvalid(input);
      throw new Error(message);
    },
  };
  form.addEventListener('input', ({ target }) => {
    if (!target.matches('input, textarea, select')) return;
    api.clearInvalid(target);
    submit.textContent = submitLabel;
    if (!form.querySelector('[aria-invalid=true]')) errorBox.hidden = true;
  });
  return api;
}

function login(ctx) {
  const register = ctx.params.buoc === 'dang-ky';
  const next = safeNext(ctx.params.tiep, ctx.built);
  if (ctx.session.isSignedIn()) {
    return h('div', { class: 'stack' },
      ui.banner({ tone: 'success', title: 'Bạn đang đăng nhập', text: `Tài khoản ${ctx.user.name}.` }),
      ui.button({ label: 'Về trang chính', kind: 'primary', size: 'lg', block: true, href: next || ctx.session.homeHash() }));
  }
  if (ctx.params.buoc === 'quen-mat-khau') return forgotPassword(ctx);
  const phone = ui.input({ type: register ? 'tel' : 'text', inputmode: register ? 'tel' : null, name: 'phone', autocomplete: register ? 'tel' : 'username', maxlength: 254, placeholder: 'Ví dụ: 0901 234 567' });
  const name = ui.input({ name: 'name', autocomplete: 'name', maxlength: 120 });
  const password = passwordInput({ autocomplete: register ? 'new-password' : 'current-password' });
  const submitLabel = register ? 'Tạo tài khoản' : 'Đăng nhập';
  const f = linkedForm({
    errorId: 'login-error',
    submitLabel,
    fields: [
      ui.field({ label: 'Số điện thoại', hint: register ? null : 'Tài khoản cũ tạo bằng email thì nhập email.', input: phone, required: true }),
      register ? ui.field({ label: 'Họ và tên', input: name, required: true }) : null,
      ui.field({ id: 'login-password', noId: true, label: 'Mật khẩu', hint: register ? 'Ít nhất 12 ký tự.' : null, input: password.row, required: true }),
    ],
    async run(data) {
      f.clearAll();
      const phoneValue = String(data.get('phone') || '').trim();
      const pass = String(data.get('password') || '');
      // Accounts created before phone sign-in still use their email as the identifier.
      const email = !register && phoneValue.includes('@');
      if (!phoneValue) f.invalid(phone, 'Nhập số điện thoại.');
      if (email ? !validEmail(phoneValue) : !validPhone(phoneValue)) f.invalid(phone, email ? 'Email không hợp lệ.' : 'Số điện thoại không hợp lệ.');
      const nameValue = register ? String(data.get('name') || '').trim() : '';
      if (register && !nameValue) f.invalid(name, 'Nhập họ và tên.');
      if (register && /\p{Cc}/u.test(nameValue)) f.invalid(name, 'Họ và tên không hợp lệ.');
      if (!pass) f.invalid(password.input, 'Nhập mật khẩu.');
      if (register && [...pass].length < 12) f.invalid(password.input, 'Mật khẩu cần ít nhất 12 ký tự.');
      if (passwordBytes(pass) > 128) f.invalid(password.input, 'Mật khẩu quá dài.');
      if (register) {
        const { data } = await ctx.api.request('POST', '/api/auth/register', { body: { phone: phoneValue, password: pass, name: nameValue } });
        return data;
      }
      const id = email ? { email: phoneValue } : { phone: phoneValue };
      try {
        const { data: sessionData } = await ctx.api.request('POST', '/api/auth/login', {
          body: { ...id, password: pass }, headers: { Prefer: 'session-cookie' },
        });
        return sessionData;
      } catch (error) {
        if (error?.code === 'INVALID_CREDENTIALS' && password.input.value === pass && phone.value.trim() === phoneValue) {
          f.markInvalid(password.input);
          f.markInvalid(phone);
          f.submit.textContent = 'Đăng nhập lại';
        }
        throw error;
      }
    },
    onDone(sessionData) {
      ctx.session.signIn(sessionData);
      ctx.toast(register ? 'Đã tạo tài khoản và đăng nhập' : 'Đăng nhập thành công', 'ok');
      ctx.go(next || ctx.session.homeHash());
    },
  });
  return h('div', { class: 'stack' },
    h('p', { class: 'muted' }, 'Dùng số điện thoại và mật khẩu đã đăng ký để vào đúng bàn làm việc theo vai trò của bạn.'),
    ui.card({
      title: register ? 'Tạo tài khoản' : 'Đăng nhập',
      subtitle: register ? 'Tài khoản mới có vai trò nông dân; vai trò khác xin thêm sau khi đăng nhập.' : null,
      body: register ? f.form : h('div', { class: 'stack-sm' }, f.form,
        ui.button({ label: 'Quên mật khẩu?', kind: 'ghost', block: true, href: url('chung', 'C-01', { buoc: 'quen-mat-khau', tiep: ctx.params.tiep }) })),
    }),
    register
      ? h('div', { class: 'stack-sm' }, h('span', null, 'Đã có tài khoản?'), ui.button({ label: 'Đăng nhập', kind: 'ghost', block: true, href: url('chung', 'C-01', { tiep: ctx.params.tiep }) }))
      : h('div', { class: 'stack-sm' },
        h('span', null, 'Chưa có tài khoản?'),
        ui.button({ label: 'Đăng ký tài khoản mới', kind: 'ghost', block: true, href: url('chung', 'C-01', { buoc: 'dang-ky', tiep: ctx.params.tiep }) }),
        ui.banner({ tone: 'info', text: 'Quản trị viên dùng tài khoản nội bộ do nền tảng cấp, đăng nhập tại đây.' })),
    h('nav', { class: 'auth-links', 'aria-label': 'Khám phá AgriDispatch VN' },
      ui.button({ label: 'Xem danh mục dịch vụ', kind: 'ghost', href: url('chung', 'C-05') }),
      ui.button({ label: 'Giới thiệu nền tảng', kind: 'ghost', href: '/landing/' })),
    h('p', { class: 'small muted' }, 'AgriDispatch VN. Dữ liệu mẫu minh họa. Mật khẩu chỉ gửi tới máy chủ của hệ thống.'));
}

/* ---------- C-01 · quên và đặt lại mật khẩu (DEV-53) ---------- */
// Two stages on one route. The phone or email stays in memory only, never in the URL.
// The API answers a code request the same way whether or not the account exists, so the screen does too.
const CODE_SENT = 'Nếu tài khoản tồn tại và nhận được mã, hãy kiểm tra kênh đã đăng ký.';

function forgotPassword(ctx) {
  const loginHref = url('chung', 'C-01', { tiep: ctx.params.tiep });
  const box = h('div', { class: 'stack' });
  const show = (...nodes) => { ui.clear(box); box.append(...nodes.filter(Boolean)); };
  const backToLogin = () => ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref });
  const requestCode = (identifier) => ctx.api.request('POST', '/api/auth/forgot-password', { body: { identifier } });

  function askIdentifier(previous) {
    const who = ui.input({ name: 'identifier', autocomplete: 'username', maxlength: 254, placeholder: 'Ví dụ: 0901 234 567', value: previous });
    const f = linkedForm({
      errorId: 'forgot-error',
      submitLabel: 'Gửi mã đặt lại',
      fields: [ui.field({ label: 'Số điện thoại hoặc email', hint: 'Nhập đúng số điện thoại hoặc email đã dùng khi đăng ký.', input: who, required: true })],
      async run(data) {
        f.clearAll();
        const identifier = String(data.get('identifier') || '').trim();
        if (!identifier) f.invalid(who, 'Nhập số điện thoại hoặc email.');
        if (!(identifier.includes('@') ? validEmail(identifier) : validPhone(identifier))) f.invalid(who, 'Số điện thoại hoặc email không hợp lệ.');
        await requestCode(identifier);
        return identifier;
      },
      onDone: enterCode,
    });
    show(ui.card({ title: 'Quên mật khẩu', subtitle: 'Hệ thống gửi mã đặt lại tới kênh đã đăng ký của tài khoản. Mã dùng một lần, hết hạn sau 15 phút.', body: f.form }), backToLogin());
  }

  function enterCode(identifier) {
    const code = ui.input({ name: 'otp', autocomplete: 'one-time-code', maxlength: 22, mono: true });
    const fresh = passwordInput({ id: 'reset-password', name: 'newPassword', autocomplete: 'new-password', placeholder: 'Ít nhất 12 ký tự', what: 'mật khẩu mới' });
    const f = linkedForm({
      errorId: 'reset-error',
      submitLabel: 'Đặt lại mật khẩu',
      fields: [
        ui.field({ label: 'Mã đặt lại', hint: 'Mã gồm 22 ký tự chữ, số, gạch nối hoặc gạch dưới. Chép nguyên mã, không thêm khoảng trắng.', input: code, required: true }),
        ui.field({ id: 'reset-password', noId: true, label: 'Mật khẩu mới', hint: 'Ít nhất 12 ký tự.', input: fresh.row, required: true }),
      ],
      async run(data) {
        f.clearAll();
        const otp = String(data.get('otp') || '').trim();
        const newPassword = String(data.get('newPassword') || '');
        if (!OTP.test(otp)) f.invalid(code, otp ? 'Mã đặt lại gồm đúng 22 ký tự chữ, số, gạch nối hoặc gạch dưới.' : 'Nhập mã đặt lại.');
        if ([...newPassword].length < 12) f.invalid(fresh.input, 'Mật khẩu mới cần ít nhất 12 ký tự.');
        if (passwordBytes(newPassword) > 128) f.invalid(fresh.input, 'Mật khẩu mới quá dài.');
        try {
          await ctx.api.request('POST', '/api/auth/reset-password', { body: { identifier, otp, newPassword } });
        } catch (error) {
          if (error?.code === 'INVALID_OTP') f.markInvalid(code);
          throw error;
        }
      },
      onDone: done,
    });
    const resend = apiButton({ label: 'Gửi lại mã', kind: 'secondary', block: true, icon: 'arrows-clockwise', run: () => requestCode(identifier), okText: 'Đã gửi lại yêu cầu. Mã mới thay cho mã cũ.' });
    show(
      ui.banner({ tone: 'info', title: 'Đã nhận yêu cầu', text: CODE_SENT }),
      ui.card({ title: 'Đặt lại mật khẩu', subtitle: `Tài khoản: ${identifier}`, body: f.form }),
      h('div', { class: 'stack-sm' }, resend,
        ui.button({ label: 'Dùng số điện thoại hoặc email khác', kind: 'ghost', block: true, onClick: () => askIdentifier(identifier) }),
        backToLogin()));
  }

  function done() {
    ctx.toast('Đã đặt lại mật khẩu', 'ok');
    show(
      ui.banner({ tone: 'success', title: 'Đã đặt lại mật khẩu', text: 'Mọi phiên đăng nhập cũ của tài khoản đã bị đăng xuất. Đăng nhập lại bằng mật khẩu mới.' }),
      ui.button({ label: 'Đăng nhập', kind: 'primary', size: 'lg', block: true, href: loginHref }));
  }

  askIdentifier('');
  return box;
}

/* ---------- C-02 · đổi mật khẩu và phiên đăng nhập (DEV-53) ---------- */
function changePasswordCard(ctx) {
  const current = passwordInput({ id: 'current-password', name: 'currentPassword', autocomplete: 'current-password', placeholder: 'Mật khẩu đang dùng', what: 'mật khẩu hiện tại' });
  const fresh = passwordInput({ id: 'new-password', name: 'newPassword', autocomplete: 'new-password', placeholder: 'Ít nhất 12 ký tự', what: 'mật khẩu mới' });
  const others = h('input', { type: 'checkbox', name: 'revokeOtherSessions', checked: true });
  const f = linkedForm({
    errorId: 'change-password-error',
    submitLabel: 'Đổi mật khẩu',
    submitKind: 'secondary',
    fields: [
      ui.field({ id: 'current-password', noId: true, label: 'Mật khẩu hiện tại', input: current.row, required: true }),
      ui.field({ id: 'new-password', noId: true, label: 'Mật khẩu mới', hint: 'Ít nhất 12 ký tự.', input: fresh.row, required: true }),
      h('label', { class: 'choice' }, others, h('span', null,
        h('span', { class: 'choice__title' }, 'Đăng xuất khỏi các thiết bị khác'),
        h('span', { class: 'choice__desc' }, 'Nên chọn nếu bạn nghi người khác biết mật khẩu cũ. Thiết bị này vẫn giữ đăng nhập.'))),
    ],
    async run(data) {
      f.clearAll();
      const currentPassword = String(data.get('currentPassword') || '');
      const newPassword = String(data.get('newPassword') || '');
      const revokeOtherSessions = others.checked;
      if (!currentPassword) f.invalid(current.input, 'Nhập mật khẩu hiện tại.');
      if (passwordBytes(currentPassword) > 128) f.invalid(current.input, 'Mật khẩu hiện tại quá dài.');
      if ([...newPassword].length < 12) f.invalid(fresh.input, 'Mật khẩu mới cần ít nhất 12 ký tự.');
      if (passwordBytes(newPassword) > 128) f.invalid(fresh.input, 'Mật khẩu mới quá dài.');
      try {
        // auth:false still sends the session cookie; it keeps a wrong current password (401) from signing the person out.
        await ctx.api.request('POST', '/api/auth/change-password', { body: { currentPassword, newPassword, revokeOtherSessions } });
      } catch (error) {
        if (error?.code === 'INVALID_CREDENTIALS') f.invalid(current.input, 'Mật khẩu hiện tại không đúng.');
        if (error?.status === 401) {
          ctx.session.signOut('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
          return false;
        }
        throw error;
      }
      return revokeOtherSessions;
    },
    onDone(revoked) {
      if (revoked === false) return;
      ctx.toast(revoked ? 'Đã đổi mật khẩu và đăng xuất các thiết bị khác' : 'Đã đổi mật khẩu', 'ok');
      ctx.rerender();
    },
  });
  return ui.card({ title: 'Đổi mật khẩu', subtitle: 'Cần mật khẩu hiện tại. Quên mật khẩu thì đăng xuất rồi chọn Quên mật khẩu ở màn đăng nhập.', body: f.form });
}

// Short, readable device name from the browser's user agent; the server already trims it to 160 characters.
function deviceName(ua) {
  if (!ua) return 'Thiết bị không rõ';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Trình duyệt khác';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone hoặc iPad' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'hệ điều hành khác';
  return `${browser} trên ${os}`;
}

function sessionStatus(s, now) {
  if (s.revokedAt) return ['Đã thu hồi', 'idle'];
  if (Date.parse(s.expiresAt) <= now) return ['Đã hết hạn', 'idle'];
  return s.isCurrent ? ['Phiên này', 'ok'] : ['Đang hoạt động', 'info'];
}

function sessionsCard(ctx, sessions) {
  const now = Date.now();
  const rows = sessions.map((s) => {
    const [label, tone] = sessionStatus(s, now);
    const active = label === 'Đang hoạt động';
    const revoke = active ? apiButton({
      label: 'Thu hồi',
      kind: 'secondary',
      size: 'sm',
      confirm: { title: 'Thu hồi phiên đăng nhập này?', text: `${deviceName(s.userAgent)} sẽ phải đăng nhập lại.`, confirmLabel: 'Thu hồi' },
      async run() {
        try {
          await ctx.api.request('DELETE', `/api/auth/sessions/${s.id}`, { auth: true });
          return true;
        } catch (error) {
          if (error?.code === 'NOT_FOUND') return false;
          throw error;
        }
      },
      onDone(revoked) {
        ctx.toast(revoked ? 'Đã thu hồi phiên đăng nhập' : 'Phiên này đã hết hạn hoặc đã bị thu hồi trước đó', 'ok');
        ctx.rerender();
      },
    }) : null;
    return h('div', { class: 'row row--between row--top session-row' },
      h('div', { class: 'grow' },
        h('div', null, deviceName(s.userAgent)),
        h('div', { class: 'small muted' }, `Đăng nhập ${ui.fmt.dateTime(Date.parse(s.createdAt))}. Hết hạn ${ui.fmt.dateTime(Date.parse(s.expiresAt))}.`),
        h('div', { class: 'small muted' }, `Mạng: ${s.ip || 'không rõ'}`)),
      h('div', { class: 'stack-sm session-row__side' }, ui.badge(label, tone), revoke));
  });
  return ui.card({
    title: 'Phiên đăng nhập',
    subtitle: 'Các thiết bị đang hoặc vừa đăng nhập tài khoản này, tối đa 20 phiên. Mạng chỉ hiện phần đầu địa chỉ IP.',
    body: rows.length ? ui.list(rows) : h('p', { class: 'muted' }, 'Chưa có phiên đăng nhập nào khác.'),
  });
}

/* ---------- C-02 ---------- */
function roleHome(slug) {
  const first = (NAV[slug] || [])[0];
  return first ? url(slug, first[2]) : null;
}

async function account(ctx) {
  const user = await ctx.session.refreshUser();
  const [{ data }, { data: sessionData }] = await Promise.all([
    ctx.api.request('GET', '/api/role-requests?limit=20&offset=0', { auth: true }),
    ctx.api.request('GET', '/api/auth/sessions', { auth: true }),
  ]);
  const requests = Array.isArray(data?.items) ? data.items : [];
  const pending = new Set(requests.filter((r) => r.status === 'PENDING').map((r) => r.role));
  const roles = ROLES.filter((r) => r.apiRole && user.roles.includes(r.apiRole));

  const themeSeg = ui.segmented({
    label: 'Giao diện', value: ui.theme.get(),
    items: [{ value: 'light', label: 'Sáng' }, { value: 'auto', label: 'Tự động' }, { value: 'dark', label: 'Tối' }],
    onChange(v) { ui.theme.set(v); ctx.rerender(); },
  });

  themeSeg.classList.add('account-theme');
  const roleList = ui.list(roles.map((r) => ui.listItem({ title: ROLE_INFO[r.apiRole].name, meta: ROLE_INFO[r.apiRole].desc, href: roleHome(r.slug), icon: ROLE_ICON[r.apiRole], right: ui.badge('Đã có quyền', 'ok') })));
  roleList.classList.add('account-roles');

  const canRequest = REQUESTABLE.filter((r) => !user.roles.includes(r) && !pending.has(r));
  let picked = canRequest[0] || null;

  ctx.setAction(ui.actionBar({
    info: user.name,
    actions: [apiButton({ label: 'Đăng xuất', kind: 'secondary', run: () => ctx.session.logout() })],
  }));

  return h('div', { class: 'card-grid' },
    h('p', { class: 'muted' }, 'Mỗi tài khoản có thể giữ nhiều vai trò. Chọn bàn làm việc bạn muốn mở ngay bây giờ hoặc gửi yêu cầu kích hoạt thêm vai trò.'),
    ui.card({ title: 'Tài khoản', body: ui.kv([
      ['Họ và tên', user.name],
      user.phone ? ['Số điện thoại', user.phone] : null,
      user.email ? ['Email', user.email] : null,
    ]) }),
    ui.card({ title: 'Vai trò làm việc', subtitle: 'Chọn 1 vai trò để vào màn hình chính tương ứng.', body: roleList }),
    ui.card({ title: 'Xin thêm vai trò', subtitle: 'Quản trị nền tảng duyệt từng yêu cầu. Chưa có bước kiểm giấy tờ.', body: canRequest.length
      ? h('div', { class: 'stack-sm' },
        ui.choices({ name: 'role', label: 'Vai trò muốn xin', value: picked, options: canRequest.map((r) => ({ value: r, label: ROLE_INFO[r].name, desc: ROLE_INFO[r].desc })), onChange(v) { picked = v; } }),
        apiButton({ label: 'Gửi yêu cầu', icon: 'paper-plane-tilt', run: () => ctx.api.request('POST', '/api/role-requests', { auth: true, body: { role: picked } }), okText: 'Đã gửi yêu cầu, chờ quản trị duyệt', onDone: () => ctx.rerender() }))
      : h('p', { class: 'muted' }, pending.size ? 'Bạn đang có yêu cầu chờ duyệt.' : 'Bạn đã có đủ các vai trò có thể xin.') }),
    requests.length ? ui.card({ title: 'Lịch sử yêu cầu vai trò', body: ui.list(requests.map((r) => h('div', { class: 'row row--between' },
      h('div', null, h('div', null, ROLE_INFO[r.role]?.name || r.role), h('div', { class: 'small muted' }, ui.fmt.dateTime(Date.parse(r.createdAt))), r.decisionReason ? h('div', { class: 'small' }, `Lý do: ${r.decisionReason}`) : null),
      ui.badge(...(REQUEST_STATUS[r.status] || [r.status, 'outline']))))) }) : null,
    changePasswordCard(ctx),
    sessionsCard(ctx, Array.isArray(sessionData?.sessions) ? sessionData.sessions : []),
    ui.card({ title: 'Hiển thị', body: ui.field({ label: 'Giao diện', input: themeSeg }) }),
    ui.link('Hoạt động gần đây', url(ctx.role.slug === 'chung' ? (homeSlugFor(user) || 'chung') : ctx.role.slug, 'C-03'), 'bell'));
}

/* ---------- C-03 ---------- */
// Feed links point at cloud-UI routes (#booking/<id>); map them to the v2 screen for the role being viewed.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TARGET = {
  booking: { 'nong-dan': 'F-07' },
  job: { 'chu-may': 'P-09', 'tho-lai': 'O-04' },
  shift: { 'tho-lai': 'O-01', 'chu-may': 'P-06', htx: 'H-06' },
  dispute: { 'nong-dan': 'F-13', 'chu-may': 'P-10', htx: 'H-08', 'quan-tri': 'A-03' },
};
export function v2LinkFor(href, roleSlug, built) {
  const m = /^#(booking|job|shift|dispute)\/(.+)$/.exec(href || '');
  if (!m || !UUID.test(m[2])) return null;
  const code = TARGET[m[1]][roleSlug];
  return code && built.has(code) ? url(roleSlug, code, { id: m[2].toLowerCase(), hang: code === 'H-08' ? 'cua-toi' : null }) : null;
}

async function activity(ctx) {
  const offset = Math.max(0, Math.min(10000, Number.parseInt(ctx.params.tu || '0', 10) || 0));
  const { data } = await ctx.api.request('GET', `/api/activity?limit=20&offset=${offset}`, { auth: true });
  const items = Array.isArray(data?.items) ? data.items : [];
  const roleSlug = ctx.role.slug;
  const pager = h('div', { class: 'btn-row' },
    offset > 0 ? ui.button({ label: 'Mới hơn', icon: 'arrow-left', href: url(roleSlug, 'C-03', { tu: Math.max(0, offset - 20) || null }) }) : null,
    items.length === 20 ? ui.button({ label: 'Cũ hơn', icon: 'arrow-right', href: url(roleSlug, 'C-03', { tu: offset + 20 }) }) : null);
  if (!items.length) return ui.empty({ icon: 'bell', title: offset ? 'Không còn hoạt động cũ hơn' : 'Chưa có hoạt động', text: 'Khi đơn, ca máy, tin tuyển hay khiếu nại của bạn đổi trạng thái, dòng hoạt động sẽ hiện ở đây.', action: offset ? pager : null });
  return h('div', { class: 'stack' },
    h('p', { class: 'small muted' }, 'Danh sách ghi lại thay đổi trên các việc của bạn. Hệ thống chưa gửi Zalo hay tin nhắn.'),
    ui.list(items.map((it) => {
      const href = v2LinkFor(it.href, roleSlug, ctx.built);
      return ui.listItem({ title: it.text, meta: ui.fmt.dateTime(Date.parse(it.createdAt)), href, icon: 'bell' });
    })),
    pager);
}

/* ---------- C-04 ---------- */
function errorPage(ctx) {
  const denied = ctx.params.loai === 'khong-co-quyen';
  const signedIn = ctx.session.isSignedIn();
  const reason = ctx.params.ly_do ? `${ctx.params.ly_do}. ` : '';
  return h('div', { class: 'stack' },
    ui.empty({
      icon: denied ? 'lock' : 'question',
      title: denied ? 'Tài khoản chưa có quyền xem nội dung này' : 'Không tìm thấy trang này',
      text: denied ? 'Màn này thuộc vai trò khác. Xin thêm vai trò ở mục Tài khoản, hoặc đăng nhập đúng tài khoản.' : `${reason}Đường dẫn có thể đã đổi hoặc bị gõ sai.`,
      action: h('div', { class: 'btn-row' },
        signedIn ? ui.button({ label: 'Về trang chính', kind: 'primary', href: ctx.session.homeHash() }) : ui.button({ label: 'Đăng nhập', kind: 'primary', href: url('chung', 'C-01') }),
        signedIn && denied ? ui.button({ label: 'Tài khoản và vai trò', href: url('chung', 'C-02') }) : null),
    }));
}

export const screens = [
  { code: 'C-01', title: 'Đăng nhập', render: login },
  { code: 'C-02', title: 'Tài khoản và vai trò', render: account },
  { code: 'C-03', title: 'Hoạt động gần đây', render: activity },
  { code: 'C-04', title: 'Không mở được trang', render: errorPage },
];

