// Product-only helpers on top of the demo kit: async API actions and error text. Demo actions were synchronous store calls.
import { ApiError, messageForError } from '../../api.js';
import { ui } from '../kit/ui.js';

const h = ui.h;

export const DEPOSIT_MESSAGES = {
  FIELD_INSPECTION_REQUIRED: 'HTX chưa có kết quả kiểm tra thực địa còn hiệu lực.',
  FIELD_INSPECTION_NOT_PASSED: 'Ruộng chưa đạt kiểm tra thực địa của HTX.',
  PROVIDER_BANK_ACCOUNT_REQUIRED: 'Chủ máy chưa cung cấp tài khoản nhận cọc.',
  DEPOSIT_EXPIRED: 'Đã hết hạn chuyển cọc.',
};

const V2_MESSAGES = {
  ...DEPOSIT_MESSAGES,
  INVALID_CREDENTIALS: 'Email hoặc mật khẩu không đúng.',
  CONFLICT: 'Tên người dùng đã được sử dụng. Hãy chọn tên người dùng khác.',
  EMAIL_NOT_VERIFIED: 'Tài khoản cũ chưa xác minh email. Hãy dùng biểu mẫu chuyển đổi tài khoản cũ.',
  INVALID_RESET_TOKEN: 'Liên kết đặt lại mật khẩu không hợp lệ, đã dùng hoặc đã hết hạn. Hãy yêu cầu liên kết mới.',
  ALREADY_VERIFIED: 'Tài khoản này đã xác minh email trước đó.',
  FORBIDDEN: 'Tài khoản này không có quyền làm thao tác này.',
  INVALID_STATE: 'Trạng thái đã đổi. Tải lại để xem tình hình mới nhất.',
  VERSION_CONFLICT: 'Nội dung vừa được người khác cập nhật. Tải lại rồi thử lại.',
  INVALID_REQUEST: 'Thông tin chưa hợp lệ. Kiểm tra lại rồi gửi.',
  INVALID_OTP: 'Mã không đúng, đã hết hạn, đã dùng hoặc đã hết lượt thử. Bấm Gửi lại mã để nhận mã mới.',
  SERVICE_UNAVAILABLE: 'Dịch vụ gửi email hoặc xác thực hiện chưa sẵn sàng. Vui lòng thử lại sau.',
  IDENTITY_UNAVAILABLE: 'Dịch vụ gửi email hoặc xác thực hiện chưa sẵn sàng. Vui lòng thử lại sau.',
};

export function isDeliveryUnavailableError(error) {
  return error instanceof ApiError && (error.code === 'SERVICE_UNAVAILABLE' || error.code === 'IDENTITY_UNAVAILABLE' || error.status === 503);
}

export function cooldownSecondsFrom(source) {
  const raw = source?.retryAfter;
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

export function errorText(error) {
  if (error instanceof ApiError && error.code === 'RATE_LIMITED' && error.retryAfter > 0) {
    return `Bạn thử quá nhiều lần. Thử lại sau khoảng ${Math.ceil(error.retryAfter / 60)} phút.`;
  }
  if (error instanceof ApiError && Object.hasOwn(V2_MESSAGES, error.code)) return V2_MESSAGES[error.code];
  return messageForError(error);
}

// Button that runs an API call. Disabled while pending so a double tap cannot send twice; shows the server's
// reason inline when refused. o: { label, icon, kind, size, block, confirm, run: async () => any, okText, onDone, hint }
export function apiButton(o) {
  const msg = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
  let busy = false;
  const btn = ui.button({ label: o.label, icon: o.icon, kind: o.kind || 'primary', size: o.size, block: o.block, disabled: o.disabled, onClick: () => { if (!busy) (o.confirm ? ask() : go()); } });
  async function go() {
    if (busy) return;
    busy = true;
    btn.setAttribute('aria-disabled', 'true');
    btn.setAttribute('aria-busy', 'true');
    msg.hidden = true;
    try {
      const result = await o.run();
      if (o.okText) ui.toast(o.okText, 'ok');
      if (o.onDone) await o.onDone(result);
    } catch (error) {
      ui.clearToasts();
      msg.textContent = errorText(error);
      msg.hidden = false;
      msg.focus?.();
    } finally {
      busy = false;
      if (btn.isConnected) {
        if (!o.disabled) btn.removeAttribute('aria-disabled');
        btn.removeAttribute('aria-busy');
      }
    }
  }
  function ask() {
    const cfg = typeof o.confirm === 'string' ? { title: o.confirm } : o.confirm;
    ui.confirm({ title: cfg.title, text: cfg.text, confirmLabel: cfg.confirmLabel || o.label, tone: o.kind === 'danger' ? 'danger' : cfg.tone, onConfirm: go });
  }
  return h('div', { class: 'action' + (o.block ? ' action--block' : '') }, btn, o.hint ? h('p', { class: 'small muted' }, o.hint) : null, msg);
}

// Form submit wrapper with the same busy and error handling. Returns the form element.
export function apiForm({ fields, submitLabel, run, onDone, className = 'stack', submitKind = 'primary' }) {
  const msg = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
  const submit = h('button', { class: `btn btn--${submitKind} btn--lg btn--block`, type: 'submit' }, submitLabel);
  let busy = false;
  const form = h('form', { class: className, novalidate: true, on: { submit: async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    submit.setAttribute('aria-disabled', 'true');
    submit.setAttribute('aria-busy', 'true');
    msg.hidden = true;
    try {
      const result = await run(new globalThis.FormData(form));
      if (onDone) await onDone(result);
    } catch (error) {
      ui.clearToasts();
      msg.textContent = error instanceof ApiError ? errorText(error) : String(error?.message || error);
      msg.hidden = false;
      msg.focus?.();
    } finally {
      busy = false;
      if (submit.isConnected) {
        submit.removeAttribute('aria-disabled');
        submit.removeAttribute('aria-busy');
      }
    }
  } } }, fields, msg, submit);
  return form;
}

// Visible label for synthetic or assumed numbers, as required by the data-integrity rule.
export function assumedBadge(text = 'Giả định') {
  return ui.badge(text, 'outline', 'flask');
}
