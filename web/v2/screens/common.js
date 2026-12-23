// Man chung C-01 den C-04 tren API that. Dang nhap bang email da xac minh va mat khau.
import { ui } from '../kit/ui.js';
import { apiButton, apiForm, cooldownSecondsFrom, errorText, isDeliveryUnavailableError } from '../app/actions.js';
import { renderNotificationsPanel } from '../app/notification-stream.js';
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
  if (typeof value !== 'string' || !/^\/[a-z-]+(?:\/[a-zA-Z]-\d{2})(?:\?|$)/.test(value)) return null;
  const route = parseHash(value);
  if (route.kind !== 'screen' || !built.has(route.code) || !codeAllowedInRole(route.code, route.role.slug)
    || route.code === 'C-01' || route.code === 'C-04') return null;
  return url(route.role.slug, route.code, route.params);
}

function passwordInput({ id = 'login-password', name = 'password', autocomplete, placeholder = 'Nhập mật khẩu', what = 'mật khẩu' }) {
  const input = ui.input({ type: 'password', name, autocomplete, placeholder });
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

/* ---------- Validators ---------- */
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
const USERNAME_RE = /^[a-z0-9_]{3,30}$/;
const EMAIL_OTP_RE = /^\d{6}$/;
const RESET_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const PASSWORD_HINT = 'Tối thiểu 12 byte (tương đương 12 ký tự không dấu; mỗi chữ có dấu tiếng Việt chiếm 2 đến 3 byte), tối đa 128 byte.';
export function passwordMeterText(value) {
  const bytes = passwordBytes(value);
  return bytes < 12 ? `Còn thiếu ${12 - bytes} byte` : bytes <= 128 ? `Đạt độ dài (${bytes}/128 byte)` : 'Vượt giới hạn 128 byte, hãy rút ngắn bớt';
}

function validPhone(value) {
  const compact = String(value || '').replace(/[\s.-]/g, '');
  return String(value || '').length <= 32 && /^(?:0|\+?84)[35789]\d{8}$/.test(compact);
}

function normalizePhoneInput(value) {
  return String(value || '').trim().replace(/[\s.-]/g, '');
}

const passwordBytes = (value) => new globalThis.TextEncoder().encode(value).length;

export function validateEmail(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!normalized) return 'Nhập email.';
  if (normalized.length > 254 || !EMAIL_RE.test(normalized)) return 'Email không hợp lệ.';
  return null;
}

export function validateUsername(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!normalized) return 'Nhập tên người dùng.';
  if (!USERNAME_RE.test(normalized)) return 'Tên người dùng gồm 3 đến 30 ký tự chữ thường không dấu, số hoặc dấu gạch dưới (_).';
  return null;
}

export function validateContactPhone(value, required = true) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return required ? 'Nhập số điện thoại liên lạc.' : null;
  if (!validPhone(raw)) return 'Số điện thoại liên lạc không hợp lệ.';
  return null;
}

export function validateLegacyIdentifier(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return 'Nhập số điện thoại hoặc email của tài khoản cũ.';
  if (raw.includes('@')) {
    return raw.length <= 254 && EMAIL_RE.test(raw.toLowerCase()) ? null : 'Email hoặc số điện thoại tài khoản cũ không hợp lệ.';
  }
  return validPhone(raw) ? null : 'Email hoặc số điện thoại tài khoản cũ không hợp lệ.';
}

export function validateVerificationOtp(value) {
  const code = typeof value === 'string' ? value.trim() : '';
  if (!code) return 'Nhập mã xác minh 6 chữ số.';
  if (!EMAIL_OTP_RE.test(code)) return 'Mã xác minh gồm đúng 6 chữ số.';
  return null;
}

export function validateResetTokenFormat(value) {
  return typeof value === 'string' && RESET_TOKEN_RE.test(value.trim());
}

export function validateCurrentPassword(value, label = 'Mật khẩu') {
  const pass = typeof value === 'string' ? value : '';
  if (!pass) return `Nhập ${label.toLowerCase()}.`;
  if (passwordBytes(pass) > 128) return `${label} tối đa 128 byte UTF-8.`;
  return null;
}

export function validateNewPassword(value, label = 'Mật khẩu') {
  const pass = typeof value === 'string' ? value : '';
  if (!pass) return `Nhập ${label.toLowerCase()}.`;
  const bytes = passwordBytes(pass);
  if (bytes < 12) return `${label} cần ít nhất 12 byte UTF-8.`;
  if (bytes > 128) return `${label} tối đa 128 byte UTF-8.`;
  return null;
}

/* ---------- In-memory pending verification state (never URL or storage) ---------- */
let pendingVerification = null;
let lastLoginEmail = '';

export function resetAuthUiStateForTests() {
  pendingVerification = null;
  lastLoginEmail = '';
}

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
    errorBox,
    markInvalid(input) {
      input.closest('.field')?.classList.add('field--invalid');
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

function cooldownButton({ label, icon = 'arrows-clockwise', kind = 'secondary', initialCooldown = 0, run }) {
  const errBox = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
  const okBox = h('p', { class: 'msg msg--info', role: 'status', hidden: true });
  let busy = false;
  let remaining = 0;
  let timer = null;
  const btn = ui.button({ label, icon, kind, block: true, onClick: () => { if (!busy && remaining <= 0) void trigger(); } });

  function syncButton() {
    if (remaining > 0) {
      btn.textContent = `${label} (${remaining}s)`;
      btn.disabled = true;
      btn.setAttribute('aria-disabled', 'true');
    } else {
      btn.textContent = label;
      btn.disabled = busy;
      if (!busy) btn.removeAttribute('aria-disabled');
    }
  }

  function startCooldown(seconds) {
    if (!Number.isInteger(seconds) || seconds <= 0) return;
    remaining = seconds;
    globalThis.clearInterval(timer);
    syncButton();
    timer = globalThis.setInterval(() => {
      if (!btn.isConnected) {
        globalThis.clearInterval(timer);
        timer = null;
        return;
      }
      remaining = Math.max(0, remaining - 1);
      syncButton();
      if (remaining <= 0) {
        globalThis.clearInterval(timer);
        timer = null;
      }
    }, 1000);
    timer?.unref?.();
  }

  async function trigger() {
    busy = true;
    btn.setAttribute('aria-busy', 'true');
    btn.setAttribute('aria-disabled', 'true');
    errBox.hidden = true;
    okBox.hidden = true;
    try {
      const out = await run();
      const secs = cooldownSecondsFrom(out?.result);
      if (secs > 0) startCooldown(secs);
      okBox.textContent = out?.okText || 'Đã tiếp nhận yêu cầu gửi lại.';
      okBox.hidden = false;
    } catch (error) {
      const secs = cooldownSecondsFrom(error);
      if (secs > 0) startCooldown(secs);
      errBox.textContent = errorText(error);
      errBox.hidden = false;
      errBox.focus?.();
    } finally {
      busy = false;
      btn.removeAttribute('aria-busy');
      syncButton();
    }
  }

  if (initialCooldown > 0) startCooldown(initialCooldown);
  return h('div', { class: 'stack-sm' }, btn, okBox, errBox);
}

function authLinksFooter(note = 'AgriDispatch VN · Dữ liệu mẫu minh họa. ', { mobileNote = null, right = null, links = true } = {}) {
  return h('div', { class: 'auth-footer' },
    h('div', { class: 'auth-footer__text' },
      h('span', { class: 'auth-footer__note' + (mobileNote ? ' auth-desk-only' : '') }, note),
      mobileNote ? h('span', { class: 'auth-footer__note auth-mob-only' }, mobileNote) : null,
      right ? h('span', { class: 'auth-footer__end auth-desk-only' }, right) : null,
      links ? h('nav', { class: 'auth-links' + (links === 'mobile' ? ' auth-mob-only' : ''), 'aria-label': 'Khám phá AgriDispatch VN' },
        h('a', { class: 'auth-link', href: url('chung', 'C-05') }, 'Xem danh mục dịch vụ'),
        h('span', { class: 'auth-footer__sep', 'aria-hidden': 'true' }, ' · '),
        h('a', { class: 'auth-link', href: '/landing/' }, 'Giới thiệu nền tảng')) : null));
}

/* ---------- C-01 layout: Figma 2:69254 (login) / 2:69351 (register) two-column auth page ---------- */
function authTitleLine(item) {
  const [text, cls] = Array.isArray(item) ? item : [item, ''];
  return h('span', { class: 'auth-title-line' + (cls ? ' ' + cls : '') }, text);
}

function authIntro({ backHref, backLabel, title, lead, points, catalogEntry = false }) {
  const back = h('a', { class: 'auth-back', href: backHref }, ui.icon('arrow-left'), backLabel);
  return h('aside', { class: 'auth-intro' },
    catalogEntry
      // The public catalog is an approved guest journey: keep one real link where the accepted
      // layout already has 44px of vertical room, so no footer or card metric moves.
      ? h('nav', { class: 'row', 'aria-label': 'Khám phá AgriDispatch VN' },
        back,
        h('a', { class: 'auth-link', href: url('chung', 'C-05') }, 'Xem danh mục dịch vụ'))
      : back,
    h('h1', { tabindex: '-1' }, title.map(authTitleLine)),
    h('p', { class: 'auth-lede muted' }, lead),
    h('hr', { class: 'divider' }),
    h('ul', { class: 'auth-points' }, points.map(([name, desc]) => h('li', null,
      ui.icon('check'),
      h('div', null, h('strong', null, name), h('span', { class: 'muted' }, desc))))));
}

function authLinkRow(left, right, rightHref, rowClass) {
  return h('div', { class: 'auth-actions__row' + (rowClass ? ' ' + rowClass : '') },
    left ? h('span', { class: 'muted' }, left) : null,
    h('a', { class: 'auth-link auth-link--strong', href: rightHref }, right));
}

export const LOGIN_ACTION_LABEL = Object.freeze({
  signup: 'Đăng ký tài khoản mới',
  legacy: 'Chuyển đổi tài khoản cũ sang email',
  forgot: 'Quên mật khẩu?',
});
export const loginActionOrder = () => ['forgot', 'signup', 'legacy'];
const loginActionOrderWithDivider = () => ['forgot', 'divider', 'signup', 'legacy'];

export function errorActions({ signedIn, denied }) {
  const actions = [{ label: signedIn ? 'Về trang chính' : 'Đăng nhập', kind: 'primary', block: true, target: signedIn ? 'home' : 'login' }];
  if (signedIn && denied) actions.push({ label: 'Tài khoản và vai trò', kind: 'secondary', block: true, target: 'account' });
  return actions;
}

function authPage({ intro, panel, wide, footer, login = false }) {
  return h('div', { class: 'auth-wrap' + (login ? ' auth-wrap--login' : '') },
    h('div', { class: 'auth-page' + (wide ? ' auth-page--wide' : '') }, intro, panel),
    footer);
}

// One logical action order at every viewport. Recovery lives beside the remember control.
export function arrangeLoginActions() {
  const box = globalThis.document?.querySelector?.('.auth-actions[data-auth-order]');
  if (!box) return;
  const parts = {};
  for (const child of [...box.children]) {
    if (child.dataset?.authPart) parts[child.dataset.authPart] = child;
  }
  const order = loginActionOrderWithDivider();
  const desired = order.map((key) => parts[key]).filter(Boolean);
  if (desired.length === box.children.length && desired.every((el, i) => box.children[i] === el)) return;
  // appendChild moves nodes and blurs a focused action at the breakpoint; restore that same
  // control instead of letting focus fall to BODY or stealing it elsewhere.
  const focused = box.contains(globalThis.document.activeElement) ? globalThis.document.activeElement : null;
  for (const el of desired) box.appendChild(el);
  if (focused?.isConnected && globalThis.document.activeElement !== focused) focused.focus({ preventScroll: true });
}

/* ---------- C-01: verify email OTP ---------- */
function verifyEmailView(ctx) {
  ctx.setTitle?.('Xác minh email');
  const tiep = ctx.params.tiep;
  const loginHref = url('chung', 'C-01', { tiep });
  const registerHref = url('chung', 'C-01', { buoc: 'dang-ky', tiep });
  const legacyHref = url('chung', 'C-01', { buoc: 'chuyen-doi', tiep });

  const isLegacyPending = pendingVerification?.mode === 'legacy';
  if (!pendingVerification || !pendingVerification.email || (isLegacyPending ? !pendingVerification.challengeId : !pendingVerification.pendingId)) {
    return h('div', { class: 'stack auth-stack' },
      ui.empty({
        icon: 'envelope',
        title: 'Chưa có yêu cầu xác minh email đang chờ',
        text: 'Phiên xác minh tạm thời không còn trong trình duyệt (do tải lại trang hoặc mở trực tiếp). Hãy đăng ký lại hoặc mở biểu mẫu chuyển đổi tài khoản cũ để nhận mã mới.',
        action: h('div', { class: 'btn-row auth-empty-actions' },
          ui.button({ label: 'Đăng ký tài khoản mới', kind: 'primary', href: registerHref }),
          ui.button({ label: 'Chuyển đổi tài khoản cũ', kind: 'secondary', href: legacyHref }),
          ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', href: loginHref })),
      }),
      authLinksFooter());
  }

  const pending = pendingVerification;
  const isLegacy = pending.mode === 'legacy';
  const box = h('div', { class: 'stack auth-stack' });
  const emailInput = ui.input({ type: 'email', name: 'email', value: pending.email, autocomplete: 'email', maxlength: 254 });
  emailInput.readOnly = true;
  const otpInput = ui.input({ type: 'text', inputmode: 'numeric', name: 'otp', autocomplete: 'one-time-code', maxlength: 6, mono: true, placeholder: 'Ví dụ: 123456' });

  const conflictBox = h('div', { hidden: true },
    ui.banner({
      tone: 'warn',
      title: 'Tên người dùng vừa được tài khoản khác xác minh',
      text: 'Hãy quay lại đăng ký hoặc biểu mẫu chuyển đổi để chọn tên người dùng khác.',
      action: ui.button({ label: isLegacy ? 'Mở biểu mẫu chuyển đổi' : 'Đăng ký lại', kind: 'secondary', href: isLegacy ? legacyHref : registerHref }),
    }));

  const f = linkedForm({
    errorId: 'verify-email-error',
    submitLabel: 'Xác minh email',
    fields: [
      ui.field({ label: 'Email nhận mã', input: emailInput }),
      ui.field({ label: 'Mã OTP xác minh (6 chữ số)', hint: 'Nhập mã 6 chữ số nhận qua email (hiệu lực 10 phút). Nếu chưa thấy email, hãy kiểm tra thư rác hoặc gửi lại yêu cầu.', input: otpInput, required: true }),
    ],
    async run(data) {
      f.clearAll();
      conflictBox.hidden = true;
      const otp = String(data.get('otp') || '').trim();
      const otpErr = validateVerificationOtp(otp);
      if (otpErr) f.invalid(otpInput, otpErr);
      try {
        if (isLegacy) {
          await ctx.api.request('POST', '/api/auth/legacy-email/verify', { body: { challengeId: pending.challengeId, email: pending.email, otp } });
        } else {
          await ctx.api.request('POST', '/api/auth/verify-email', { body: { pendingId: pending.pendingId, email: pending.email, otp } });
        }
      } catch (error) {
        if (error?.code === 'INVALID_OTP') f.markInvalid(otpInput);
        if (error?.code === 'CONFLICT') conflictBox.hidden = false;
        throw error;
      }
    },
    onDone() {
      lastLoginEmail = pending.email;
      pendingVerification = null;
      if (isLegacy) ctx.session.clearLocalSession?.();
      ui.clear(box);
      box.append(
        ui.banner({
          tone: 'success',
          title: isLegacy ? 'Đã chuyển đổi và xác minh email' : 'Email đã được xác minh',
          text: isLegacy
            ? 'Tài khoản giữ nguyên mã người dùng, vai trò và dữ liệu cũ. Mọi phiên đăng nhập trước đó đã bị đăng xuất; hãy đăng nhập lại bằng email và mật khẩu.'
            : 'Tài khoản nông dân của bạn đã được tạo. Đăng nhập bằng email và mật khẩu để vào bàn làm việc.',
        }),
        ui.button({ label: 'Đăng nhập ngay', kind: 'primary', size: 'lg', block: true, href: loginHref }),
        authLinksFooter());
      ctx.toast(isLegacy ? 'Đã chuyển đổi tài khoản sang email' : 'Đã xác minh email', 'ok');
    },
  });

  const resendControl = isLegacy
    ? ui.button({
      label: pending.fromSignedInSession ? 'Quay lại tài khoản để gửi lại mã' : 'Gửi lại mã từ biểu mẫu chuyển đổi',
      kind: 'secondary',
      block: true,
      href: pending.fromSignedInSession ? url('chung', 'C-02') : legacyHref,
    })
    : cooldownButton({
      label: 'Gửi lại mã xác minh',
      run: async () => {
        const result = await ctx.api.request('POST', '/api/auth/verify-email/resend', {
          body: { pendingId: pending.pendingId, email: pending.email },
        });
        return { result, okText: 'Đã tiếp nhận yêu cầu gửi lại mã xác minh. Hãy kiểm tra hộp thư hoặc thử lại sau nếu chưa nhận được.' };
      },
    });

  box.append(
    ui.banner({
      tone: 'info',
      title: isLegacy ? 'Đang chờ xác minh chuyển đổi tài khoản' : 'Đang chờ xác minh email đăng ký',
      text: isLegacy
        ? `Yêu cầu chuyển đổi cho ${pending.email} đã được tiếp nhận và đang chờ xác minh. Hãy kiểm tra hộp thư để lấy mã 6 chữ số hoặc quay lại gửi lại yêu cầu. Tài khoản chưa đổi trước khi bạn hoàn tất OTP.`
        : `Yêu cầu đăng ký cho ${pending.email} đã được tiếp nhận và đang chờ xác minh. Nếu email hợp lệ và chưa được dùng, hãy kiểm tra hộp thư để lấy mã 6 chữ số hoặc bấm Gửi lại mã xác minh nếu chưa nhận được.`,
    }),
    conflictBox,
    ui.card({
      title: 'Nhập mã xác minh email',
      subtitle: pending.username ? `Tên người dùng dự kiến: ${pending.username}` : null,
      body: h('div', { class: 'stack-sm' }, f.form, resendControl),
    }),
    h('div', { class: 'stack-sm' },
      ui.button({ label: isLegacy ? 'Dùng thông tin chuyển đổi khác' : 'Đăng ký bằng email khác', kind: 'ghost', block: true, href: isLegacy ? legacyHref : registerHref }),
      ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref })),
    authLinksFooter());

  return box;
}

/* ---------- C-01: register ---------- */
function registerView(ctx) {
  ctx.setTitle?.('Tạo tài khoản');
  const tiep = ctx.params.tiep;
  const loginHref = url('chung', 'C-01', { tiep });
  const verifyHref = url('chung', 'C-01', { buoc: 'xac-minh-email', tiep });

  const username = ui.input({ name: 'username', autocomplete: 'username', maxlength: 30, placeholder: 'Ví dụ: nongdan_01' });
  const mobileLayout = globalThis.matchMedia?.('(max-width: 959px)').matches === true;
  const email = ui.input({ type: 'email', inputmode: 'email', name: 'email', autocomplete: 'email', maxlength: 254, placeholder: mobileLayout ? 'Ví dụ: nongdan@example.com' : 'Ví dụ: ban@example.com' });
  const phone = ui.input({ type: 'tel', inputmode: 'tel', name: 'phone', autocomplete: 'tel', maxlength: 32, placeholder: 'Ví dụ: 0901 234 567' });
  const password = passwordInput({ id: 'register-password', autocomplete: 'new-password' });
  const meter = h('p', { id: 'register-password-meter', class: 'password-meter small', 'aria-live': 'polite' }, passwordMeterText(''));
  password.input.setAttribute('aria-describedby', meter.id);
  password.input.addEventListener('input', () => { meter.textContent = passwordMeterText(password.input.value); });

  const f = linkedForm({
    errorId: 'register-error',
    submitLabel: 'Đăng ký và nhận mã xác minh',
    fields: [
      h('div', { class: 'auth-row2' },
        ui.field({ label: 'Tên người dùng', hint: '3-30 ký tự thường không dấu, số hoặc _ (chỉ hiển thị).', input: username, required: true, requiredMark: true }),
        ui.field({ label: 'Email', hint: 'Đăng nhập và nhận mã OTP.', input: email, required: true, requiredMark: true })),
      ui.field({ label: 'Số điện thoại liên lạc', hint: 'Chỉ dùng để liên lạc, không dùng đăng nhập.', input: phone, required: true, requiredMark: true }),
      ui.field({ id: 'register-password', noId: true, label: 'Mật khẩu', hint: PASSWORD_HINT, input: password.row, required: true, requiredMark: true, fieldClass: 'field--password' }),
      meter,
      h('div', { class: 'auth-facts' },
        ui.banner({
          tone: 'info',
          title: 'Vai trò sau khi xác minh: Nông dân',
          text: 'Chủ máy, thợ lái hoặc cán bộ HTX gửi yêu cầu sau khi đăng nhập và cần quản trị viên duyệt.',
        }),
        ui.banner({
          tone: 'info',
          title: 'Mã OTP xác minh email',
          text: 'Mã 6 số qua email (hiệu lực 10 phút), sau đó đăng nhập lại bằng email và mật khẩu.',
        })),
    ],
    async run(data) {
      f.clearAll();
      const usernameVal = String(data.get('username') || '').trim().toLowerCase();
      const emailVal = String(data.get('email') || '').trim().toLowerCase();
      const phoneRaw = String(data.get('phone') || '').trim();
      const pass = String(data.get('password') || '');

      const uErr = validateUsername(usernameVal);
      if (uErr) f.invalid(username, uErr);
      const eErr = validateEmail(emailVal);
      if (eErr) f.invalid(email, eErr);
      const pErr = validateContactPhone(phoneRaw, true);
      if (pErr) f.invalid(phone, pErr);
      const passErr = validateNewPassword(pass, 'Mật khẩu');
      if (passErr) f.invalid(password.input, passErr);

      const phoneVal = normalizePhoneInput(phoneRaw);
      try {
        const { data: resData } = await ctx.api.request('POST', '/api/auth/register', {
          body: { username: usernameVal, email: emailVal, phone: phoneVal, password: pass },
        });
        return { pendingId: resData.pendingId, email: emailVal, username: usernameVal };
      } catch (error) {
        if (error?.code === 'CONFLICT') {
          f.markInvalid(username);
          f.submit.textContent = 'Thử lại';
        }
        throw error;
      }
    },
    onDone({ pendingId, email: emailVal, username: usernameVal }) {
      pendingVerification = { mode: 'register', pendingId, email: emailVal, username: usernameVal };
      lastLoginEmail = emailVal;
      ctx.toast('Đã tiếp nhận yêu cầu đăng ký. Hãy kiểm tra email để lấy mã xác minh', 'ok');
      ctx.go(verifyHref);
    },
  });

  password.input.setAttribute('aria-describedby', 'register-password-hint register-password-meter');
  return authPage({
    wide: true,
    intro: authIntro({
      backHref: loginHref,
      backLabel: 'Quay lại Đăng nhập',
      title: [['Tạo tài khoản mới', 'auth-title--desk'], ['Tạo tài khoản', 'auth-title--mob']],
      lead: [
        h('span', { class: 'auth-desk-only' }, 'Tài khoản mới có vai trò nông dân sau khi xác minh email; xác minh xong bạn đăng nhập lại.'),
        h('span', { class: 'auth-mob-only' }, 'Tài khoản mới có vai trò nông dân sau khi xác minh email. Không tự đăng nhập trước khi hoàn tất OTP; sau khi xác minh email, hãy đăng nhập bằng email và mật khẩu.'),
      ],
      points: [
        ['Nông dân · sau xác minh email', 'Khai báo thửa ruộng, xem giá công khai và đặt lịch gặt ngay sau khi tạo tài khoản.'],
        ['Số điện thoại liên lạc', 'Chỉ dùng để liên lạc khi điều phối dịch vụ, không dùng để đăng nhập.'],
        ['Email đã xác minh', 'Đăng nhập bằng email và mật khẩu sau khi hoàn tất OTP.'],
        ['Tên người dùng', '3-30 ký tự thường không dấu, số hoặc _; chỉ để hiển thị.'],
      ],
    }),
    panel: h('div', { class: 'auth-panel' },
      ui.card({
        title: [h('span', { class: 'auth-desk-only' }, 'Thông tin đăng ký'), h('span', { class: 'auth-mob-only' }, 'Tạo tài khoản mới')],
        subtitle: 'Nhập đầy đủ tên người dùng, email, số điện thoại liên lạc và mật khẩu.',
        body: h('div', { class: 'stack-sm auth-panel__body' },
          f.form,
          h('div', { class: 'auth-actions' },
            h('hr', { class: 'divider' }),
            authLinkRow('Đã có tài khoản?', 'Đăng nhập ngay', loginHref, 'auth-row--signup'),
            h('div', { class: 'auth-actions__row auth-row--legacy auth-mob-only' },
              h('span', { class: 'muted' }, 'Tài khoản cũ dùng SĐT?'),
              h('a', { class: 'auth-link auth-link--strong', href: url('chung', 'C-01', { buoc: 'chuyen-doi', tiep }) }, 'Chuyển đổi sang email')))),
      }),
      ),
    footer: authLinksFooter(
      'AgriDispatch VN · Tài khoản mới có vai trò nông dân sau khi xác minh email.',
      { mobileNote: 'AgriDispatch VN. Dữ liệu mẫu minh họa. Mật khẩu chỉ gửi tới máy chủ của hệ thống.', right: 'Xác minh OTP xong vẫn phải đăng nhập.', links: 'mobile' },
    ),
  });
}

/* ---------- C-01: forgot password (email-only reset link) ---------- */
function forgotPasswordView(ctx) {
  ctx.setTitle?.('Đặt lại mật khẩu');
  const loginHref = url('chung', 'C-01', { tiep: ctx.params.tiep });
  const box = h('div', { class: 'stack auth-stack' });

  function renderSent(emailVal, initialResult) {
    ui.clear(box);
    const resend = cooldownButton({
      label: 'Gửi lại liên kết đặt lại',
      initialCooldown: cooldownSecondsFrom(initialResult),
      run: async () => {
        const result = await ctx.api.request('POST', '/api/auth/forgot-password', { body: { email: emailVal } });
        return { result, okText: 'Đã tiếp nhận yêu cầu đặt lại mật khẩu. Nếu email hợp lệ và chưa quá giới hạn, hệ thống sẽ gửi liên kết qua email.' };
      },
    });
    box.append(
      ui.banner({
        tone: 'info',
        title: 'Đã nhận yêu cầu đặt lại mật khẩu',
        text: 'Nếu email đã được đăng ký và xác minh, hệ thống sẽ gửi liên kết đặt lại mật khẩu một lần qua email (hết hạn sau 15 phút). Hãy kiểm tra hộp thư hoặc thử lại nếu chưa nhận được.',
      }),
      h('div', { class: 'stack-sm' },
        resend,
        ui.button({ label: 'Nhập email khác', kind: 'ghost', block: true, onClick: () => renderAsk(emailVal) }),
        ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref })),
      authLinksFooter());
  }

  function renderAsk(previous = '') {
    ui.clear(box);
    const email = ui.input({ type: 'email', inputmode: 'email', name: 'email', autocomplete: 'email', maxlength: 254, placeholder: 'Ví dụ: nongdan@example.com', value: previous });
    const f = linkedForm({
      errorId: 'forgot-error',
      submitLabel: 'Gửi liên kết đặt lại mật khẩu',
      fields: [
        ui.field({ label: 'Email đã xác minh', hint: 'Chỉ gửi liên kết tới email đã xác minh. Số điện thoại không dùng để khôi phục mật khẩu.', input: email, required: true }),
      ],
      async run(data) {
        f.clearAll();
        const emailVal = String(data.get('email') || '').trim().toLowerCase();
        const eErr = validateEmail(emailVal);
        if (eErr) f.invalid(email, eErr);
        const result = await ctx.api.request('POST', '/api/auth/forgot-password', { body: { email: emailVal } });
        return { emailVal, result };
      },
      onDone({ emailVal, result }) {
        renderSent(emailVal, result);
      },
    });

    box.append(
      ui.card({
        title: 'Quên mật khẩu',
        subtitle: 'Hệ thống gửi liên kết đặt lại mật khẩu qua email. Nếu dịch vụ gửi thư chưa sẵn sàng, lỗi sẽ hiển thị trực tiếp bên dưới.',
        body: f.form,
      }),
      ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref }),
      authLinksFooter());
  }

  renderAsk(lastLoginEmail || '');
  return box;
}

/* ---------- C-01: reset password from fragment link ---------- */
function resetPasswordView(ctx) {
  ctx.setTitle?.('Đặt lại mật khẩu');
  const tiep = ctx.params.tiep;
  const loginHref = url('chung', 'C-01', { tiep });
  const forgotHref = url('chung', 'C-01', { buoc: 'quen-mat-khau', tiep });
  const box = h('div', { class: 'stack auth-stack' });

  function renderMissingOrExpired(title, text) {
    ui.clear(box);
    box.append(
      ui.banner({ tone: 'error', title, text }),
      h('div', { class: 'stack-sm' },
        ui.button({ label: 'Yêu cầu liên kết đặt lại mới', kind: 'primary', size: 'lg', block: true, href: forgotHref }),
        ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref })),
      authLinksFooter());
  }

  const token = ctx.authReset?.getToken?.() || null;
  if (!token) {
    renderMissingOrExpired(
      'Không còn liên kết đặt lại mật khẩu',
      'Liên kết đặt lại chỉ giữ tạm thời trong bộ nhớ của trang và sẽ bị xóa khi tải lại trang. Hãy yêu cầu liên kết mới qua email.',
    );
    return box;
  }

  if (!validateResetTokenFormat(token)) {
    ctx.authReset?.clearToken?.();
    renderMissingOrExpired(
      'Liên kết đặt lại mật khẩu không hợp lệ',
      'Mã đặt lại trong đường dẫn không đúng định dạng. Hãy yêu cầu liên kết mới qua email.',
    );
    return box;
  }

  function renderForm() {
    ui.clear(box);
    const fresh = passwordInput({ id: 'reset-new-password', name: 'newPassword', autocomplete: 'new-password', placeholder: 'Tối thiểu 12 ký tự không dấu', what: 'mật khẩu mới' });
    const f = linkedForm({
      errorId: 'reset-password-error',
      submitLabel: 'Đặt lại mật khẩu',
      fields: [
        ui.field({ id: 'reset-new-password', noId: true, label: 'Mật khẩu mới', hint: PASSWORD_HINT, input: fresh.row, required: true }),
      ],
      async run(data) {
        f.clearAll();
        const newPassword = String(data.get('newPassword') || '');
        const passErr = validateNewPassword(newPassword, 'Mật khẩu mới');
        if (passErr) f.invalid(fresh.input, passErr);
        try {
          await ctx.api.request('POST', '/api/auth/reset-password', { body: { token, newPassword } });
        } catch (error) {
          if (error?.code === 'INVALID_RESET_TOKEN') {
            ctx.authReset?.clearToken?.();
            renderMissingOrExpired(
              'Liên kết đặt lại mật khẩu đã hết hạn hoặc đã dùng',
              'Mỗi liên kết chỉ dùng một lần trong 15 phút. Hãy yêu cầu liên kết mới qua email.',
            );
            return false;
          }
          throw error;
        }
        return true;
      },
      onDone(ok) {
        if (ok === false) return;
        ctx.authReset?.clearToken?.();
        ctx.toast('Đã đặt lại mật khẩu', 'ok');
        ui.clear(box);
        box.append(
          ui.banner({
            tone: 'success',
            title: 'Đã đặt lại mật khẩu',
            text: 'Mọi phiên đăng nhập cũ của tài khoản đã bị đăng xuất. Đăng nhập lại bằng email và mật khẩu mới.',
          }),
          ui.button({ label: 'Đăng nhập', kind: 'primary', size: 'lg', block: true, href: loginHref }),
          authLinksFooter());
      },
    });
    box.append(
      ui.card({
        title: 'Đặt lại mật khẩu mới',
        subtitle: 'Liên kết hợp lệ và chưa được sử dụng. Nhập mật khẩu mới để hoàn tất.',
        body: f.form,
      }),
      ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref }),
      authLinksFooter());
  }

  function verifyTokenBeforeForm() {
    ui.clear(box);
    box.append(ui.loading('Đang kiểm tra liên kết đặt lại mật khẩu...'));
    void ctx.api.request('POST', '/api/auth/reset-password/validate', { body: { token } })
      .then(() => {
        if (ctx.stale()) return;
        renderForm();
      })
      .catch((error) => {
        if (ctx.stale()) return;
        if (error?.code === 'INVALID_RESET_TOKEN' || error?.code === 'INVALID_REQUEST') {
          ctx.authReset?.clearToken?.();
          renderMissingOrExpired(
            'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn',
            'Liên kết có thể đã quá 15 phút, đã được dùng hoặc bị thay thế bởi liên kết mới hơn.',
          );
          return;
        }
        ui.clear(box);
        box.append(
          ui.errorState({
            title: 'Chưa kiểm tra được liên kết đặt lại',
            text: errorText(error),
            retry: verifyTokenBeforeForm,
          }),
          ui.button({ label: 'Quay lại đăng nhập', kind: 'ghost', block: true, href: loginHref }));
      });
  }

  verifyTokenBeforeForm();
  return box;
}

/* ---------- C-01: one-time legacy account migration (phone or unverified email) ---------- */
function legacyMigrationView(ctx) {
  ctx.setTitle?.('Chuyển đổi tài khoản');
  const tiep = ctx.params.tiep;
  const loginHref = url('chung', 'C-01', { tiep });
  const verifyHref = url('chung', 'C-01', { buoc: 'xac-minh-email', tiep });

  const legacyIdentifier = ui.input({ name: 'legacyIdentifier', autocomplete: 'username', maxlength: 254, placeholder: 'Ví dụ: 0901 234 567 hoặc cu@example.com' });
  const password = passwordInput({ id: 'legacy-current-password', name: 'password', autocomplete: 'current-password', placeholder: 'Mật khẩu của tài khoản cũ', what: 'mật khẩu hiện tại' });
  const email = ui.input({ type: 'email', inputmode: 'email', name: 'email', autocomplete: 'email', maxlength: 254, placeholder: 'Ví dụ: moi@example.com' });
  const username = ui.input({ name: 'username', autocomplete: 'username', maxlength: 30, placeholder: 'Ví dụ: nongdan_01' });
  const phone = ui.input({ type: 'tel', inputmode: 'tel', name: 'phone', autocomplete: 'tel', maxlength: 32, placeholder: 'Bỏ trống nếu tài khoản cũ đã có SĐT' });

  const f = linkedForm({
    errorId: 'legacy-migration-error',
    submitLabel: 'Gửi mã xác minh chuyển đổi',
    fields: [
      ui.field({ label: 'Số điện thoại hoặc email tài khoản cũ', hint: 'Chỉ dùng một lần để xác định tài khoản cũ cần chuyển đổi; không dùng để đăng nhập thường.', input: legacyIdentifier, required: true }),
      ui.field({ id: 'legacy-current-password', noId: true, label: 'Mật khẩu hiện tại', input: password.row, required: true }),
      ui.field({ label: 'Email xác minh và đăng nhập', hint: 'Nếu tài khoản cũ đã có email chưa xác minh, phải nhập đúng email đó.', input: email, required: true }),
      ui.field({ label: 'Tên người dùng', hint: '3 đến 30 ký tự chữ thường không dấu, số hoặc gạch dưới (_). Chỉ dùng để hiển thị.', input: username, required: true }),
      ui.field({ label: 'Số điện thoại liên lạc (nếu tài khoản cũ chưa có SĐT)', hint: 'Chỉ bắt buộc khi tài khoản cũ chưa có số điện thoại; không dùng để đăng nhập.', input: phone }),
    ],
    async run(data) {
      f.clearAll();
      const idRaw = String(data.get('legacyIdentifier') || '').trim();
      const pass = String(data.get('password') || '');
      const emailVal = String(data.get('email') || '').trim().toLowerCase();
      const usernameVal = String(data.get('username') || '').trim().toLowerCase();
      const phoneRaw = String(data.get('phone') || '').trim();

      const idErr = validateLegacyIdentifier(idRaw);
      if (idErr) f.invalid(legacyIdentifier, idErr);
      const passErr = validateCurrentPassword(pass, 'Mật khẩu hiện tại');
      if (passErr) f.invalid(password.input, passErr);
      const eErr = validateEmail(emailVal);
      if (eErr) f.invalid(email, eErr);
      const uErr = validateUsername(usernameVal);
      if (uErr) f.invalid(username, uErr);
      const pErr = validateContactPhone(phoneRaw, false);
      if (pErr) f.invalid(phone, pErr);

      const legacyIdNormalized = idRaw.includes('@') ? idRaw.toLowerCase() : normalizePhoneInput(idRaw);
      const body = {
        legacyIdentifier: legacyIdNormalized,
        password: pass,
        email: emailVal,
        username: usernameVal,
        ...(phoneRaw ? { phone: normalizePhoneInput(phoneRaw) } : {}),
      };

      try {
        const { data: resData } = await ctx.api.request('POST', '/api/auth/legacy-email/start', { body });
        return { challengeId: resData.challengeId, email: emailVal, username: usernameVal };
      } catch (error) {
        if (error?.code === 'INVALID_CREDENTIALS') {
          f.markInvalid(legacyIdentifier);
          f.markInvalid(password.input);
        } else if (error?.code === 'CONFLICT') {
          f.markInvalid(username);
        }
        throw error;
      }
    },
    onDone({ challengeId, email: emailVal, username: usernameVal }) {
      pendingVerification = { mode: 'legacy', challengeId, email: emailVal, username: usernameVal, fromSignedInSession: false };
      lastLoginEmail = emailVal;
      ctx.toast('Đã tiếp nhận yêu cầu chuyển đổi. Hãy kiểm tra email để lấy mã xác minh', 'ok');
      ctx.go(verifyHref);
    },
  });

  return h('div', { class: 'stack auth-stack' },
    ui.banner({
      tone: 'info',
      title: 'Chuyển đổi tài khoản cũ sang email',
      text: 'Giữ nguyên mã người dùng, vai trò và toàn bộ dữ liệu cũ. Sau khi xác minh OTP, mọi phiên cũ sẽ đăng xuất để bạn đăng nhập bằng email.',
    }),
    ui.card({
      title: 'Xác thực tài khoản cũ một lần',
      subtitle: 'Không tự cấp quyền quản trị và không tạo phiên đăng nhập trước khi hoàn tất mã OTP.',
      body: f.form,
    }),
    ui.button({ label: 'Quay lại đăng nhập bằng email', kind: 'ghost', block: true, href: loginHref }),
    authLinksFooter());
}

/* ---------- C-01: main entry ---------- */
function login(ctx) {
  const buoc = ctx.params.buoc || '';
  const next = safeNext(ctx.params.tiep, ctx.built);

  // Public reset link and active legacy OTP completion must still work even if another session is open.
  if (buoc === 'dat-lai-mat-khau') return resetPasswordView(ctx);
  if (buoc === 'xac-minh-email' && pendingVerification?.mode === 'legacy') return verifyEmailView(ctx);

  if (ctx.session.isSignedIn()) {
    ctx.setTitle?.('Đăng nhập');
    return h('div', { class: 'stack' },
      ui.banner({ tone: 'success', title: 'Bạn đang đăng nhập', text: `Tài khoản ${ctx.user.name}.` }),
      ctx.user?.emailVerified === false
        ? ui.button({ label: 'Xác minh email cho tài khoản cũ', kind: 'secondary', size: 'lg', block: true, href: url('chung', 'C-02') })
        : null,
      ui.button({ label: 'Về trang chính', kind: 'primary', size: 'lg', block: true, href: next || ctx.session.homeHash() }));
  }

  if (buoc === 'dang-ky') return registerView(ctx);
  if (buoc === 'xac-minh-email') return verifyEmailView(ctx);
  if (buoc === 'quen-mat-khau') return forgotPasswordView(ctx);
  if (buoc === 'chuyen-doi') return legacyMigrationView(ctx);

  ctx.setTitle?.('Đăng nhập');

  const email = ui.input({
    type: 'email',
    inputmode: 'email',
    name: 'email',
    autocomplete: 'email',
    maxlength: 254,
    placeholder: 'Ví dụ: nongdan@example.com',
    value: lastLoginEmail,
  });
  const password = passwordInput({ autocomplete: 'current-password' });
  const remember = h('input', { id: 'login-remember', type: 'checkbox', checked: true, 'aria-describedby': 'login-remember-hint' });
  const forgotHref = url('chung', 'C-01', { buoc: 'quen-mat-khau', tiep: ctx.params.tiep });
  const rememberRow = h('div', { class: 'auth-remember-row' },
    h('label', { class: 'auth-remember', for: 'login-remember' }, remember, 'Ghi nhớ đăng nhập'),
    h('a', { class: 'auth-forgot auth-link auth-link--strong', href: forgotHref }, LOGIN_ACTION_LABEL.forgot));
  remember.addEventListener('change', () => {
    email.autocomplete = remember.checked ? 'email' : 'off';
    password.input.autocomplete = remember.checked ? 'current-password' : 'off';
    lastLoginEmail = remember.checked ? email.value : '';
  });
  email.addEventListener('input', () => { lastLoginEmail = remember.checked ? email.value : ''; });
  const unverifiedBox = h('div', { class: 'stack-sm', hidden: true },
    ui.banner({
      tone: 'warn',
      title: 'Tài khoản cũ chưa xác minh email',
      text: 'Email của tài khoản cũ này chưa được xác minh. Hãy dùng biểu mẫu chuyển đổi tài khoản cũ để gắn email đã xác minh và kích hoạt đăng nhập.',
      action: h('div', { class: 'btn-row' },
        ui.button({ label: 'Chuyển đổi tài khoản cũ', kind: 'secondary', href: url('chung', 'C-01', { buoc: 'chuyen-doi', tiep: ctx.params.tiep }) })),
    }));

  const f = linkedForm({
    errorId: 'login-error',
    submitLabel: 'Đăng nhập',
    fields: [
      ui.field({ label: 'Email', hint: 'Đăng nhập bằng email đã xác minh. Số điện thoại chỉ dùng để liên lạc.', hintHidden: true, input: email, required: true, requiredMark: true }),
      ui.field({ id: 'login-password', noId: true, label: 'Mật khẩu', input: password.row, required: true, requiredMark: true }),
      rememberRow,
      h('p', { id: 'login-remember-hint', class: 'small muted' }, 'Trình duyệt nhớ gợi ý đăng nhập; không kéo dài phiên.'),
    ],
    async run(data) {
      f.clearAll();
      unverifiedBox.hidden = true;
      const emailVal = String(data.get('email') || '').trim().toLowerCase();
      const pass = String(data.get('password') || '');
      const eErr = validateEmail(emailVal);
      if (eErr) f.invalid(email, eErr);
      const pErr = validateCurrentPassword(pass, 'Mật khẩu');
      if (pErr) f.invalid(password.input, pErr);

      try {
        const { data: sessionData } = await ctx.api.request('POST', '/api/auth/login', {
          body: { email: emailVal, password: pass },
          headers: { Prefer: 'session-cookie' },
        });
        return sessionData;
      } catch (error) {
        if (error?.code === 'INVALID_CREDENTIALS' && password.input.value === pass && email.value.trim().toLowerCase() === emailVal) {
          f.markInvalid(password.input);
          f.markInvalid(email);
          f.submit.textContent = 'Đăng nhập lại';
        } else if (error?.code === 'EMAIL_NOT_VERIFIED') {
          f.markInvalid(email);
          unverifiedBox.hidden = false;
        }
        throw error;
      }
    },
    onDone(sessionData) {
      pendingVerification = null;
      lastLoginEmail = remember.checked ? email.value.trim().toLowerCase() : '';
      ctx.session.signIn(sessionData);
      ctx.toast('Đăng nhập thành công', 'ok');
      ctx.go(next || ctx.session.homeHash());
    },
  });

  const registerHref = url('chung', 'C-01', { buoc: 'dang-ky', tiep: ctx.params.tiep });
  const legacyHref = url('chung', 'C-01', { buoc: 'chuyen-doi', tiep: ctx.params.tiep });
  f.form.classList.add('auth-form--login');
  globalThis.setTimeout(arrangeLoginActions, 0);
  const signupRow = h('div', { class: 'auth-actions__row auth-row--signup' },
    h('span', { class: 'muted' }, 'Chưa có tài khoản?'),
    h('a', { class: 'auth-link auth-link--strong', href: registerHref }, LOGIN_ACTION_LABEL.signup));
  signupRow.dataset.authPart = 'signup';

  const legacyRow = h('div', { class: 'auth-actions__row auth-row--legacy' },
    h('a', { class: 'auth-link auth-link--strong', href: legacyHref }, LOGIN_ACTION_LABEL.legacy));
  legacyRow.dataset.authPart = 'legacy';

  return authPage({
    login: true,
    intro: authIntro({
      backHref: '/landing/',
      backLabel: 'Quay lại Trang chủ',
      catalogEntry: true,
      title: ['Đăng nhập', 'AgriDispatch VN'],
      lead: 'Dùng email đã xác minh và mật khẩu để vào đúng bàn làm việc theo vai trò của bạn.',
      points: [
        ['Nông dân & Thợ lái', 'Dùng trực tiếp trên điện thoại ngoài đồng, nút thao tác tối thiểu 48 px.'],
        ['Hợp tác xã & Chủ máy', 'Dùng bàn điều phối trên máy tính để gom cụm, chào việc và phân công đội máy.'],
        ['Tài khoản Quản trị', 'Cấp nội bộ từ hệ thống, không mở đăng ký công khai và không tự phê duyệt.'],
      ],
    }),
    panel: h('div', { class: 'auth-panel' },
      unverifiedBox,
      ui.card({
        title: 'Đăng nhập',
        subtitle: null,
        body: h('div', { class: 'stack-sm auth-panel__body' },
          f.form,
          h('div', { class: 'auth-actions', 'data-auth-order': '' },
            h('hr', { class: 'divider', 'data-auth-part': 'divider' }),
            signupRow,
            legacyRow),
          h('p', { class: 'auth-note' }, 'Quản trị viên dùng tài khoản nội bộ do nền tảng cấp, đăng nhập',
            h('span', { class: 'auth-mob-only' }, ' bằng email'), ' tại đây.')),
      }),
      ),
    footer: authLinksFooter('AgriDispatch VN · Dữ liệu mẫu minh họa. ', { links: false }),
  });
}

/* ---------- C-02: legacy link card for existing signed-in legacy accounts ---------- */
function legacyLinkCard(ctx, user) {
  const email = ui.input({
    type: 'email',
    inputmode: 'email',
    name: 'email',
    autocomplete: 'email',
    maxlength: 254,
    value: user.email || '',
    placeholder: 'Ví dụ: nongdan@example.com',
  });
  if (user.email) email.readOnly = true;

  const username = ui.input({
    name: 'username',
    autocomplete: 'username',
    maxlength: 30,
    value: user.username || '',
    placeholder: 'Ví dụ: nongdan_01',
  });

  const needsPhone = !user.phone;
  const phone = needsPhone
    ? ui.input({ type: 'tel', inputmode: 'tel', name: 'phone', autocomplete: 'tel', maxlength: 32, placeholder: 'Ví dụ: 0901 234 567' })
    : null;

  const f = linkedForm({
    errorId: 'legacy-link-error',
    submitLabel: 'Gửi mã OTP xác minh email',
    submitKind: 'primary',
    fields: [
      ui.field({
        label: 'Email đăng nhập',
        hint: user.email ? 'Tài khoản đã có email này; xác minh OTP để kích hoạt đăng nhập bằng email.' : 'Nếu hợp lệ, yêu cầu mã xác minh 6 chữ số sẽ được gửi tới email này.',
        input: email,
        required: true,
      }),
      ui.field({
        label: 'Tên người dùng',
        hint: '3 đến 30 ký tự chữ thường không dấu, số hoặc gạch dưới (_).',
        input: username,
        required: true,
      }),
      needsPhone
        ? ui.field({ label: 'Số điện thoại liên lạc', hint: 'Bắt buộc bổ sung vì tài khoản cũ chưa có số điện thoại.', input: phone, required: true })
        : null,
    ],
    async run(data) {
      f.clearAll();
      const emailVal = String(data.get('email') || '').trim().toLowerCase();
      const usernameVal = String(data.get('username') || '').trim().toLowerCase();
      const phoneRaw = needsPhone ? String(data.get('phone') || '').trim() : '';

      const eErr = validateEmail(emailVal);
      if (eErr) f.invalid(email, eErr);
      const uErr = validateUsername(usernameVal);
      if (uErr) f.invalid(username, uErr);
      if (needsPhone) {
        const pErr = validateContactPhone(phoneRaw, true);
        if (pErr) f.invalid(phone, pErr);
      }

      const body = {
        email: emailVal,
        username: usernameVal,
        ...(needsPhone ? { phone: normalizePhoneInput(phoneRaw) } : {}),
      };
      try {
        const { data: resData } = await ctx.api.request('POST', '/api/auth/legacy-email/link', { auth: true, body });
        return { challengeId: resData.challengeId, email: emailVal, username: usernameVal };
      } catch (error) {
        if (error?.code === 'CONFLICT') f.markInvalid(username);
        if (isDeliveryUnavailableError(error)) f.markInvalid(email);
        throw error;
      }
    },
    onDone({ challengeId, email: emailVal, username: usernameVal }) {
      pendingVerification = { mode: 'legacy', challengeId, email: emailVal, username: usernameVal, fromSignedInSession: true };
      lastLoginEmail = emailVal;
      ctx.toast('Đã tiếp nhận yêu cầu xác minh. Hãy kiểm tra email để lấy mã OTP', 'ok');
      ctx.go(url('chung', 'C-01', { buoc: 'xac-minh-email' }));
    },
  });

  return ui.card({
    tone: 'warn',
    title: 'Xác minh email cho tài khoản cũ',
    subtitle: 'Tài khoản này chưa xác minh email. Sau khi hoàn tất mã OTP, các phiên hiện tại sẽ đăng xuất để bạn đăng nhập lại bằng email và mật khẩu.',
    body: f.form,
  });
}

/* ---------- C-02: doi mat khau va phien dang nhap ---------- */
function changePasswordCard(ctx) {
  const current = passwordInput({ id: 'current-password', name: 'currentPassword', autocomplete: 'current-password', placeholder: 'Mật khẩu đang dùng', what: 'mật khẩu hiện tại' });
  const fresh = passwordInput({ id: 'new-password', name: 'newPassword', autocomplete: 'new-password', placeholder: 'Tối thiểu 12 ký tự không dấu', what: 'mật khẩu mới' });
  const others = h('input', { type: 'checkbox', name: 'revokeOtherSessions', checked: true });
  const f = linkedForm({
    errorId: 'change-password-error',
    submitLabel: 'Đổi mật khẩu',
    submitKind: 'secondary',
    fields: [
      ui.field({ id: 'current-password', noId: true, label: 'Mật khẩu hiện tại', input: current.row, required: true }),
      ui.field({ id: 'new-password', noId: true, label: 'Mật khẩu mới', hint: PASSWORD_HINT, input: fresh.row, required: true }),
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
      if (passwordBytes(currentPassword) > 128) f.invalid(current.input, 'Mật khẩu hiện tại tối đa 128 byte UTF-8.');
      const passErr = validateNewPassword(newPassword, 'Mật khẩu mới');
      if (passErr) f.invalid(fresh.input, passErr);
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
  return ui.card({ title: 'Đổi mật khẩu', subtitle: 'Cần mật khẩu hiện tại. Quên mật khẩu thì đăng xuất rồi chọn Quên mật khẩu để nhận liên kết qua email.', body: f.form });
}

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

  const emailLabel = user.email
    ? `${user.email} (${user.emailVerified ? 'đã xác minh' : 'chưa xác minh'})`
    : 'Chưa liên kết';

  return h('div', { class: 'card-grid' },
    h('p', { class: 'muted' }, 'Chọn vai trò làm việc hoặc gửi yêu cầu thêm vai trò.'),
    user.emailVerified === false ? legacyLinkCard(ctx, user) : null,
    ui.card({ title: 'Tài khoản', body: ui.kv([
      user.username ? ['Tên người dùng', user.username] : ['Tên người dùng', 'Chưa thiết lập'],
      ['Họ và tên', user.name],
      ['Email', emailLabel],
      ['Số điện thoại liên lạc', user.phone || 'Chưa có'],
    ]) }),
    ui.card({ title: 'Vai trò làm việc', body: roleList }),
    ui.card({ title: 'Xin thêm vai trò', subtitle: 'Quản trị duyệt từng yêu cầu; chưa kiểm giấy tờ.', body: canRequest.length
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
async function activity(ctx) {
  if (!ctx.notif) {
    throw new Error('Luồng thông báo chưa được khởi tạo trong ứng dụng.');
  }
  return renderNotificationsPanel(ctx, ctx.notif);
}

/* ---------- C-04 ---------- */
function errorPage(ctx) {
  const denied = ctx.params.loai === 'khong-co-quyen';
  const signedIn = ctx.session.isSignedIn();
  const reason = ctx.params.ly_do ? `${ctx.params.ly_do}. ` : '';
  const actions = errorActions({ signedIn, denied });
  return h('div', { class: 'stack common-error-page' },
    ui.empty({
      icon: denied ? 'lock' : 'question',
      title: denied ? 'Tài khoản chưa có quyền xem nội dung này' : 'Không tìm thấy trang này',
      text: denied ? 'Màn này thuộc vai trò khác. Xin thêm vai trò ở mục Tài khoản, hoặc đăng nhập đúng tài khoản.' : `${reason}Đường dẫn có thể đã đổi hoặc bị gõ sai.`,
      action: h('div', { class: 'stack-sm common-error-page__actions' }, actions.map((action) => {
        const target = action.target === 'home' ? ctx.session.homeHash() : action.target === 'account' ? url('chung', 'C-02') : url('chung', 'C-01');
        const button = ui.button({ label: action.label, kind: action.kind, block: action.block, href: target });
        button.dataset.commonErrorAction = action.target;
        return button;
      })),
    }));
}

export const screens = [
  { code: 'C-01', title: 'Đăng nhập', render: login },
  { code: 'C-02', title: 'Tài khoản và vai trò', render: account },
  { code: 'C-03', title: 'Hoạt động gần đây', render: activity },
  { code: 'C-04', title: 'Không mở được trang', render: errorPage },
];
