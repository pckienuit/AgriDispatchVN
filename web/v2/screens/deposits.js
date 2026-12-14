import { ApiError } from '../../api.js';
import { apiButton, apiForm, errorText, DEPOSIT_MESSAGES } from '../app/actions.js';
import { ui } from '../kit/ui.js';

const { h } = ui;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const currency = new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' });
const money = (value) => currency.format(BigInt(value));
const depositPath = (id) => `/api/bookings/${id}/deposit`;
const callPath = (id) => `/api/packages/${id}/deposit-call-confirmation`;
const get = async (ctx, path) => (await ctx.api.request('GET', path, { auth: true })).data;
const post = (ctx, path, body) => ctx.api.request('POST', path, { auth: true, body });
const blocked = {
  ...DEPOSIT_MESSAGES,
  HTX_CALL_NOT_CONFIRMED: 'Chờ HTX xác nhận đã gọi',
  BOOKING_UNAVAILABLE: 'Đơn chưa được giao máy hoặc đã hủy.',
  PACKAGE_NOT_CLAIMED: 'Chủ máy chưa nhận gói việc.',
  DEPOSIT_NOT_APPLICABLE: 'Đơn này không áp dụng cọc.',
  DISPUTE_OPEN: 'Tạm dừng ghi nhận cọc do đơn đang có khiếu nại.',
  PARTY_CONFLICT: 'Không thể ghi nhận cọc giữa cùng một tài khoản.',
};

function status(view) {
  if (view.deposit?.status === 'CONFIRMED') return ui.badge('Hai bên đã ghi nhận cọc', 'ok');
  if (view.deposit?.status === 'EXPIRED' || view.permissions.blockReason === 'DEPOSIT_EXPIRED') return ui.badge('Hết hạn cọc', 'warn');
  if (view.deposit?.status === 'REPORTED') return ui.badge('Chờ chủ máy xác nhận đã nhận cọc', 'warn');
  return ui.badge('Chưa báo chuyển cọc', 'outline');
}

function loadError(ctx, error) {
  if (!ctx.stale()) ui.clearToasts();
  return h('div', { class: 'stack-sm' },
    h('p', { role: 'alert', class: 'msg msg--error' }, errorText(error)),
    ui.button({ label: 'Tải lại thông tin cọc', kind: 'secondary', onClick: () => ctx.rerender() }));
}

const expiryLabel = (value) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ['Hạn cọc', ui.fmt.dateTime(ms)] : null;
};

const leftText = (ms) => {
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return hh ? `${hh} giờ ${mm} phút` : `${mm} phút ${s % 60} giây`;
};

// Counts down to the server's expiresAt. At zero the QR and report form hide locally and the farmer reloads to read
// the server state; no automatic reload, so a device clock that disagrees with the server cannot cause a loop.
function deadline(ctx, expiresAt, onExpire) {
  if (ctx?.stale?.()) return null;
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return null;
  let fired = false;
  const when = h('span', null, ` (hạn ${ui.fmt.dateTime(end)})`);
  return h('span', { class: 'farmer-deposit__deadline' }, ui.countdown(() => end - Date.now(), '', (ms) => {
    if (ctx?.stale?.()) return '';
    if (ms > 0) return `Còn ${leftText(ms)}`;
    if (!fired) {
      fired = true;
      when.textContent = ` lúc ${ui.fmt.dateTime(end)}`;
      globalThis.queueMicrotask(() => { if (!ctx?.stale?.()) onExpire?.(); });
    }
    return 'Đã hết hạn';
  }), when);
}

function vietqrCard(ctx, id, onExpire) {
  const result = h('div', { class: 'stack-sm', 'aria-live': 'polite' });
  const issue = apiButton({
    label: 'Hiện mã VietQR',
    hint: 'Hạn chuyển cọc bắt đầu khi tạo mã lần đầu.',
    run: () => post(ctx, `/api/bookings/${id}/vietqr`, {}),
    onDone({ data }) {
      if (ctx.stale()) return;
      const { vietqr, expiresAt } = data;
      if (!vietqr?.svg || !/^[1-9]\d*$/.test(vietqr.amountVnd)) throw new ApiError(502, 'BAD_RESPONSE');
      // Render SVG as an image, never as active DOM markup.
      result.replaceChildren(
        h('img', { src: `data:image/svg+xml,${encodeURIComponent(vietqr.svg)}`, alt: 'Mã VietQR chuyển cọc cho chủ máy', width: 224, height: 224, style: 'max-width:100%;height:auto' }),
        ui.kv([
          ['Ngân hàng', vietqr.bankName || vietqr.bankBin], ['Chủ tài khoản', vietqr.accountHolder],
          ['Số tài khoản', vietqr.accountNumber], ['Số tiền', money(vietqr.amountVnd)],
          ['Nội dung chuyển khoản', vietqr.description], ['Hạn cọc', deadline(ctx, expiresAt, onExpire) ?? 'Chưa rõ'],
        ]),
        vietqr.notice ? h('p', { class: 'small muted' }, vietqr.notice) : null,
      );
      issue.hidden = true;
    },
  });
  return ui.card({ title: 'Chuyển cọc cho chủ máy', body: h('div', { class: 'stack-sm' }, issue, result) });
}

export async function farmerDepositScreen(ctx) {
  const id = ctx.params.id;
  const back = ui.button({ label: 'Chi tiết đơn', kind: 'secondary', href: ctx.url('nong-dan', 'F-07', UUID.test(id ?? '') ? { id } : undefined) });
  if (!UUID.test(id ?? '')) return ui.empty({ title: 'Chưa chọn đơn', text: 'Mở mục cọc từ chi tiết đơn dịch vụ.', action: back });
  let view;
  try {
    view = await get(ctx, depositPath(id));
  } catch (error) {
    if (ctx.stale()) return h('div');
    if (error instanceof ApiError && error.status === 404) {
      ui.clearToasts();
      return ui.empty({ title: 'Không tìm thấy đơn', text: 'Đơn không tồn tại hoặc không thuộc tài khoản này.', action: back });
    }
    throw error;
  }
  if (ctx.stale()) return h('div');
  const { snapshot, permissions, htxCallConfirmation, deposit } = view;
  const form = permissions.canReport ? apiForm({
    fields: [ui.field({ label: 'Mã tham chiếu', input: ui.input({ name: 'reference', maxlength: 64 }), hint: '4-64 ký tự: chữ không dấu, số, dấu chấm, gạch ngang hoặc gạch dưới.' })],
    submitLabel: 'Báo đã chuyển cọc',
    async run(values) {
      const reference = String(values.get('reference') ?? '').trim();
      if (!/^[A-Za-z0-9._-]{4,64}$/.test(reference)) throw new Error('Nhập mã tham chiếu hợp lệ (4-64 ký tự).');
      return post(ctx, depositPath(id), { reference });
    },
    onDone: () => ctx.rerender(),
  }) : null;
  const expiredBox = h('div', { class: 'stack-sm', hidden: true });
  const qrCard = form ? vietqrCard(ctx, id, expire) : null;
  const reportCard = form ? ui.card({ title: 'Báo chuyển cọc', body: form }) : null;
  function expire() {
    if (ctx.stale()) return;
    if (qrCard) qrCard.hidden = true;
    if (reportCard) reportCard.hidden = true;
    expiredBox.replaceChildren(
      ui.note({ tone: 'warn', text: 'Đã đến hạn chuyển cọc. Không chuyển theo mã cũ; tải lại để xem trạng thái máy chủ ghi nhận.' }),
      ui.button({ label: 'Tải lại trạng thái cọc', kind: 'secondary', icon: 'arrows-clockwise', onClick: () => ctx.rerender() }));
    expiredBox.hidden = false;
  }
  const running = view.expiresAt && deposit?.status !== 'CONFIRMED' && permissions.blockReason !== 'DEPOSIT_EXPIRED';
  const transferBlocked = permissions.blockReason && !deposit;
  if (transferBlocked) ctx.setAction(ui.actionBar({ actions: [back] }));
  const warning = transferBlocked ? ui.banner({ tone: 'warn', title: 'Chưa chuyển cọc lúc này',
    text: `${blocked[permissions.blockReason] || 'Hiện chưa thể ghi nhận cọc.'} Chưa hiện mã VietQR và chưa nhận báo chuyển cọc.` }) : null;
  return h('div', { class: 'farmer farmer-deposit farmer-task farmer-task-grid stack' },
    h('div', { class: 'stack farmer-task-panel farmer-task-clear farmer-deposit__status' }, warning,
      ui.card({ title: 'Tình trạng cọc', body: h('div', { class: 'stack-sm' },
      status(view),
      ui.kv([
        ['Mức cọc giả định', `${snapshot.depositRatePercent}% (${money(snapshot.expectedDepositVnd)})`],
        deposit ? ['Số tiền đã báo', money(deposit.amountVnd)] : null,
        running ? ['Hạn cọc', deadline(ctx, view.expiresAt, expire)] : expiryLabel(view.expiresAt),
        htxCallConfirmation?.confirmed ? ['Cuộc gọi', 'HTX đã xác nhận'] : null,
      ]),
      deposit?.status === 'CONFIRMED' ? h('p', { class: 'muted' }, 'Khoản cọc đã xác nhận được trừ khi quyết toán.') : null,
      permissions.blockReason && deposit && !deposit.confirmedAt
        ? ui.note({ tone: 'warn', text: blocked[permissions.blockReason] || 'Hiện chưa thể ghi nhận cọc.' }) : null,
      !form && !deposit && !permissions.blockReason ? h('p', { class: 'muted' }, 'Tài khoản này không thể báo chuyển cọc cho đơn.') : null,
      expiredBox,
    ) }),
      ui.note({ tone: 'info', text: 'Ứng dụng chỉ ghi nhận xác nhận của hai bên. Không giữ tiền, không kiểm tra giao dịch ngân hàng.' })),
    h('div', { class: 'stack farmer-task-panel farmer-task-clear' }, qrCard, reportCard, transferBlocked ? null : back));
}

const BANK_PATH = '/api/provider/bank-account';
// Same rules as the API (docs/api-contracts/dev-25-30-vietqr-rules.md); the server stays the authority.
export function bankAccountInput(values) {
  const text = (name) => String(values.get(name) ?? '').trim();
  const input = { bankBin: text('bankBin'), bankName: text('bankName'), accountNumber: text('accountNumber'), accountHolder: text('accountHolder') };
  if (!/^\d{6}$/.test(input.bankBin)) return { error: 'Mã BIN ngân hàng gồm đúng 6 chữ số.' };
  if (!/^[A-Za-z0-9]{4,34}$/.test(input.accountNumber)) return { error: 'Số tài khoản gồm 4 đến 34 chữ hoặc số, không dấu cách.' };
  for (const [key, label] of [['bankName', 'Tên ngân hàng'], ['accountHolder', 'Tên chủ tài khoản']]) {
    if (!input[key] || [...input[key]].length > 120 || /\p{Cc}/u.test(input[key])) return { error: `${label} cần từ 1 đến 120 ký tự.` };
  }
  return { input };
}

// P-07: where the provider sets the account that F-09 turns into a VietQR. Returns null-free card in every state.
export async function bankAccountCard(ctx) {
  const title = 'Tài khoản nhận cọc';
  let account;
  try {
    account = (await get(ctx, BANK_PATH)).bankAccount;
  } catch (error) {
    if (ctx.stale()) return h('div');
    return ui.card({ title, body: loadError(ctx, error) });
  }
  if (ctx.stale()) return h('div');
  const field = (name, label, attrs, hint) => ui.field({ label, hint, required: true,
    input: ui.input({ name, value: account?.[name] ?? '', autocomplete: 'off', ...attrs }) });
  const form = apiForm({
    fields: [
      field('bankBin', 'Mã BIN ngân hàng', { inputmode: 'numeric', maxlength: 6 }, '6 chữ số theo danh sách ngân hàng NAPAS, ví dụ 970436.'),
      field('bankName', 'Tên ngân hàng', { maxlength: 120 }),
      field('accountNumber', 'Số tài khoản', { maxlength: 34 }, 'Chỉ chữ không dấu và số.'),
      field('accountHolder', 'Tên chủ tài khoản', { maxlength: 120 }),
    ],
    submitLabel: account ? 'Lưu thay đổi tài khoản' : 'Lưu tài khoản nhận cọc',
    submitKind: 'secondary',
    async run(values) {
      const { input, error } = bankAccountInput(values);
      if (error) throw new Error(error);
      return ctx.api.request('PUT', BANK_PATH, { auth: true, body: input });
    },
    onDone() {
      ctx.toast('Đã lưu tài khoản nhận cọc', 'ok');
      ctx.rerender();
    },
  });
  return ui.card({
    title,
    subtitle: 'Nông dân quét mã VietQR sinh từ tài khoản này để chuyển cọc trực tiếp cho bạn. Ứng dụng không giữ tiền và không đối chiếu với ngân hàng.',
    body: h('div', { class: 'stack-sm' },
      account
        ? ui.kv([['Đang dùng', `${account.bankName} · ${account.accountNumber} · ${account.accountHolder}`], ['Cập nhật', ui.fmt.dateTime(Date.parse(account.updatedAt))]])
        : ui.note({ tone: 'warn', text: 'Chưa có tài khoản nhận cọc nên nông dân chưa thể lấy mã VietQR.' }),
      h('details', { open: !account },
        h('summary', { class: 'bank-account-toggle' }, account ? 'Sửa tài khoản nhận cọc' : 'Nhập tài khoản nhận cọc'),
        form)),
  });
}

// P-01 reminder only; the form itself lives in P-07. A failed read stays silent so the feed still loads.
export async function bankAccountReminder(ctx) {
  try {
    if ((await get(ctx, BANK_PATH)).bankAccount) return null;
  } catch {
    return null;
  }
  return ui.note({ tone: 'warn', text: 'Bạn chưa khai báo tài khoản nhận cọc, nông dân chưa thể lấy mã VietQR cho các gói bạn nhận.',
    action: ui.button({ label: 'Khai báo tài khoản', kind: 'secondary', size: 'sm', href: ctx.url('chu-may', 'P-07') }) });
}

export async function coopDepositCallCard(ctx, packageId) {
  let view;
  try {
    view = await get(ctx, callPath(packageId));
  } catch (error) {
    if (ctx.stale()) return h('div');
    return ui.card({ title: 'Cuộc gọi xác nhận cọc', body: loadError(ctx, error) });
  }
  if (ctx.stale()) return h('div');
  return ui.card({ title: 'Cuộc gọi xác nhận cọc', body: view.confirmed
    ? h('p', null, 'HTX đã xác nhận cuộc gọi')
    : view.canConfirm
      ? apiButton({
        label: 'Ghi nhận đã gọi',
        hint: 'Chỉ ghi nhận sau khi đã gọi xác nhận với các bên.',
        run: () => post(ctx, callPath(packageId), {}),
        onDone: () => ctx.rerender(),
      })
      : h('p', { class: 'muted' }, 'Gói này chưa thể ghi nhận cuộc gọi.') });
}

export async function providerDepositList(ctx, bookingIds) {
  const rows = await Promise.all(bookingIds.map(async (id, index) => {
    let view;
    try {
      view = await get(ctx, depositPath(id));
    } catch (error) {
      return h('div', { class: 'stack-sm' }, h('strong', null, `Đơn ${index + 1}`), loadError(ctx, error));
    }
    return h('div', { class: 'stack-sm' },
      h('strong', null, `Đơn ${index + 1}`),
      status(view),
      view.deposit ? h('p', null, `Số tiền đã báo: ${money(view.deposit.amountVnd)}`) : null,
      view.permissions.blockReason && view.deposit?.status !== 'CONFIRMED'
        ? h('p', { class: 'muted' }, blocked[view.permissions.blockReason] || 'Hiện chưa thể ghi nhận cọc.') : null,
      view.permissions.canConfirm ? apiButton({
        label: 'Xác nhận đã nhận cọc', kind: 'secondary',
        confirm: { title: 'Xác nhận khoản cọc', text: 'Chỉ xác nhận nếu đã đối chiếu và nhận đúng số tiền ngoài ứng dụng.' },
        run: () => post(ctx, `/api/deposits/${view.deposit.id}/confirm`, {}),
        onDone: () => ctx.rerender(),
      }) : null);
  }));
  if (ctx.stale()) return h('div');
  return ui.card({
    title: 'Cọc ngoài hệ thống',
    subtitle: 'Bản ghi của hai bên, không phải xác nhận từ ngân hàng.',
    body: ui.list(rows),
  });
}
