// Man hinh Chu may (P-01 den P-10) tren API that.
// Chi goi API hien co; khong gia lap GPS, telemetry, dat coc hay chuyen tien trong he thong.
import { ApiError } from '../../api.js';
import { ui } from '../kit/ui.js';
import { acceptanceEvidenceCard, disputeEvidenceCard, shiftEvidenceCard } from '../kit/evidence-upload.js';
import { apiForm, assumedBadge, errorText } from '../app/actions.js';
import { bankAccountCard, bankAccountReminder, providerDepositList } from './deposits.js';
import { renderServiceManagement } from './service-management.js';

const h = ui.h;
const providerPage = (name, ...children) => h('div', { class: `provider-page provider-page--${name} stack` }, ...children);
const PROVIDER_MOBILE = '(max-width: 760px)';

function onProviderBreakpoint(query, place) {
  const media = globalThis.matchMedia(query);
  const update = () => place(media.matches);
  update();
  media.addEventListener('change', update);
  ui._cleanups.push(() => media.removeEventListener('change', update));
}

function placeProviderNode(node, destination, before = null) {
  if (!node || node === before || (node.parentElement === destination && node.nextSibling === before)) return;
  const focused = node.ownerDocument.activeElement;
  destination.insertBefore(node, before);
  if (node.contains(focused)) focused.focus({ preventScroll: true });
}
function providerMetrics(rows) {
  const summary = ui.summaryLine(rows);
  summary.classList.add('provider-metrics');
  return summary;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const VND_NONNEG_RE = /^(0|[1-9][0-9]{0,14})$/;
const MAX_TEXT = 500;
const MAX_LONG_TEXT = 2000;
const MAX_AREA_M2 = 2147483647;
const PAGE_LIMIT = 100;
const MAX_OFFSET = 10000;

export const SERVICE_MACHINE_TYPE = {
  'harvest-combine': 'harvester',
  'tillage-tractor': 'tractor',
  'drone-spray': 'drone',
};

const MACHINE_TYPES = ['harvester', 'tractor', 'drone'];

const MACHINE_TYPE_LABEL = {
  harvester: 'Máy gặt đập liên hợp',
  tractor: 'Máy cày, bừa',
  drone: 'Drone phun thuốc',
};

const MACHINE_ICON = {
  harvester: 'tractor',
  tractor: 'wrench',
  drone: 'drone',
};

const MACHINE_STATUS_BADGE = {
  available: ['Sẵn sàng', 'ok'],
  unavailable: ['Tạm ngưng', 'muted'],
};

const PACKAGE_STATUS_BADGE = {
  OPEN: ['Đang mở', 'ok'],
  CLAIMED: ['Đã nhận', 'info'],
  CANCELLED: ['Đã hủy', 'muted'],
};

const JOB_STATUS_BADGE = {
  OPEN: ['Đang tuyển', 'ok'],
  CLOSED: ['Đã đóng', 'muted'],
};

const WAGE_TYPE_LABEL = { PER_HA: 'Theo ha', PER_SHIFT: 'Theo ca', NEGOTIABLE: 'Thỏa thuận' };
// 1 ha = 10.000 m². A per-shift wage states its length in hours (server field shiftHours, 1..24).
const WAGE_UNIT_LABEL = { PER_HA: '/ha', PER_SHIFT: '/ca' };

// SRS UC-OP-01 §2: a posting states task, wage with unit, pay due, and who bears lodging and travel.
// The server stores these on the job and freezes them; this list is what the UI refuses to publish without.
const JOB_TERM_FIELDS = [
  ['taskSummary', 'Nhiệm vụ'],
  ['experienceRequirement', 'Kinh nghiệm yêu cầu'],
  ['payDueAt', 'Hạn trả công'],
  ['lodgingResponsibility', 'Ăn ở'],
  ['travelResponsibility', 'Đi lại'],
  ['wageType', 'Hình thức tiền công'],
  ['machineType', 'Loại máy'],
];

// Mirrors the strict server gate for NEW postings: priced wages need an amount, per-shift needs hours.
export function jobMissingTerms(job) {
  if (!job) return JOB_TERM_FIELDS.map(([, label]) => label);
  const missing = JOB_TERM_FIELDS.filter(([key]) => !job[key]).map(([, label]) => label);
  if (job.wageType && job.wageType !== 'NEGOTIABLE' && !job.wageAmountVnd) missing.push('Mức tiền công');
  if (job.wageType === 'PER_SHIFT' && !job.shiftHours) missing.push('Số giờ mỗi ca');
  return missing;
}

// Expiry is derived by the API from ends_at <= now() (no stored EXPIRED status). A new application is refused past it.
export function jobExpired(job) {
  return Boolean(job?.expired);
}

// The same hiring workspace serves a machine owner (P-08/P-09) and a coop (H-10/H-11).
export function hiringNav(ctx) {
  const roles = Array.isArray(ctx?.user?.roles) ? ctx.user.roles : [];
  return roles.includes('provider')
    ? { role: 'chu-may', list: 'P-08', detail: 'P-09', posterLabel: 'Chủ máy' }
    : { role: 'htx', list: 'H-10', detail: 'H-11', posterLabel: 'Hợp tác xã' };
}

const APP_STATUS_BADGE = {
  APPLIED: ['Chờ chọn', 'info'],
  OFFERED: ['Đã gửi đề nghị', 'warn'],
  ACCEPTED: ['Đã nhận việc', 'ok'],
  WITHDRAWN: ['Thợ rút đơn', 'muted'],
};

const OFFER_STATUS_BADGE = {
  OFFERED: ['Chờ thợ trả lời', 'warn'],
  ACCEPTED: ['Đã nhận đề nghị', 'ok'],
  DECLINED: ['Thợ từ chối', 'stop'],
  WITHDRAWN: ['Đã rút', 'muted'],
};

const SHIFT_EVENT_LABEL = {
  SHIFT_STARTED: 'Bắt đầu ca',
  SHIFT_PAUSED: 'Tạm dừng ca',
  SHIFT_RESUMED: 'Tiếp tục ca',
  SHIFT_COMPLETED: 'Kết thúc ca',
};

const DISPUTE_REASON_LABEL = {
  AREA_MISMATCH: 'Sai diện tích',
  QUALITY: 'Chất lượng công việc',
  NO_SHOW: 'Không đến làm',
  PAYMENT: 'Thanh toán',
  OTHER: 'Khác',
};

const DISPUTE_EVENT_LABEL = {
  DISPUTE_OPENED: 'Mở khiếu nại',
  RESPONSE_ADDED: 'Phản hồi',
  MEDIATOR_ASSIGNED: 'Chỉ định hòa giải viên',
  MEDIATION_ESCALATED: 'Chuyển cấp hòa giải',
};

const DISPUTE_STATUS_BADGE = {
  OPEN: ['Đang mở', 'warn'],
  RESOLVED: ['Đã hòa giải', 'ok'],
  CLOSED_UNRESOLVED: ['Đóng chưa giải quyết', 'stop'],
};

const PAYMENT_STATUS_BADGE = {
  REPORTED: ['Chờ bạn xác nhận', 'warn'],
  CONFIRMED: ['Đã xác nhận nhận', 'ok'],
};

const REFUSAL_MESSAGES = {
  PACKAGE_UNAVAILABLE: 'Gói việc không còn mở hoặc vừa có chủ máy khác nhận.',
  MACHINE_UNAVAILABLE: 'Máy đã chọn đang tạm ngưng hoặc không đúng loại với dịch vụ của gói.',
  OPERATOR_NOT_AUTHORIZED: 'Thợ lái chưa có đề nghị đã nhận bao trọn khung giờ của gói, hoặc không còn vai trò thợ lái.',
  SCHEDULE_CONFLICT: 'Máy hoặc thợ lái đã bị trùng lịch với gói việc khác trong khung giờ này.',
  SHIFT_ACTIVE: 'Thợ lái đã bắt đầu ca máy nên không thể hủy gói hoặc dời lịch.',
  INVALID_REASON: 'Nhập lý do từ 1 đến 500 ký tự.',
  JOB_CLOSED: 'Tin tuyển đã đóng, không thể gửi thêm đề nghị.',
  APPLICATION_WITHDRAWN: 'Ứng viên đã rút đơn ứng tuyển.',
  CAPACITY_FULL: 'Tin tuyển đã đủ số lượng thợ nhận việc.',
  OPERATOR_SCHEDULE_CONFLICT: 'Thợ đã nhận việc khác trùng khung giờ này.',
  OFFER_NOT_ACCEPTED: 'Đề nghị chưa được thợ nhận nên chưa mở được bước công việc.',
  TERMS_AMENDMENT_PENDING: 'Đang có một bản sửa điều khoản chờ thợ xác nhận, chưa tạo bản mới được.',
  TERMS_PENDING: 'Điều khoản mới chưa được thợ xác nhận nên chưa bắt đầu được.',
  WORK_NOT_STARTED: 'Cả hai bên chưa xác nhận bắt đầu nên chưa ghi hoàn thành được.',
  WORK_NOT_COMPLETED: 'Công việc chưa được ghi hoàn thành nên chưa báo chuyển tiền được.',
  PAYMENT_NOT_REPORTED: 'Chưa có báo chuyển tiền nên chưa xác nhận được.',
  PAYMENT_NOT_CONFIRMED: 'Chỉ đánh giá được sau khi thợ xác nhận đã nhận tiền.',
  DISPUTE_OPEN: 'Đơn đang có tranh chấp hoặc đã đóng chưa giải quyết nên thao tác này bị khóa.',
  PARTY_CONFLICT: 'Chủ ruộng và chủ máy cùng một tài khoản nên không thể nghiệm thu hoặc dời lịch.',
  STALE_VERSION: 'Đã có phiên bản đề xuất mới hơn. Tải lại màn hình để xem bản mới nhất.',
  MEDIATOR_CHANGED: 'Người hòa giải đã thay đổi, phương án này không còn hiệu lực.',
  DISPUTE_NOT_OPEN: 'Vụ khiếu nại đã đóng.',
  PAYMENT_EXCEEDS_AGREED: 'Số tiền vượt quá phần còn lại có thể ghi nhận.',
  ALREADY_CONFIRMED: 'Khoản này đã được xác nhận trước đó.',
  SHIFT_NOT_COMPLETED: 'Thợ lái chưa kết thúc ca máy cho gói việc này.',
  ACCEPTANCE_AGREED: 'Nghiệm thu đã được hai bên đồng ý, không thể đề nghị thay thế.',
  STATE_CHANGED: 'Trạng thái dữ liệu vừa thay đổi. Tải lại màn hình rồi thử lại.',
  NOT_FOUND: 'Không tìm thấy dữ liệu hoặc tài khoản không có quyền truy cập.',
};

export function refusalText(code) {
  return Object.hasOwn(REFUSAL_MESSAGES, code) ? REFUSAL_MESSAGES[code] : null;
}

function withMappedRefusal(error) {
  if (error instanceof ApiError) {
    const msg = refusalText(error.code);
    if (msg) return new Error(msg);
  }
  return error;
}

function formatButtonError(error) {
  if (error instanceof ApiError) {
    return refusalText(error.code) || errorText(error);
  }
  return String(error?.message || error);
}

function pButton(opts) {
  const msg = h('p', { class: 'msg msg--error', role: 'alert', hidden: true });
  let busy = false;
  const btn = ui.button({
    label: opts.label,
    icon: opts.icon,
    kind: opts.kind || 'primary',
    size: opts.size,
    block: opts.block,
    disabled: opts.disabled,
    onClick: () => (opts.confirm ? ask() : go()),
  });
  async function go() {
    if (busy) return;
    busy = true;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    msg.hidden = true;
    try {
      const result = await opts.run();
      if (opts.okText) ui.toast(opts.okText, 'ok');
      if (opts.onDone) await opts.onDone(result);
    } catch (error) {
      if (msg.isConnected) ui.clearToasts();
      msg.textContent = formatButtonError(error);
      msg.hidden = false;
    } finally {
      busy = false;
      if (btn.isConnected) {
        btn.disabled = Boolean(opts.disabled);
        btn.removeAttribute('aria-busy');
      }
    }
  }
  function ask() {
    const cfg = typeof opts.confirm === 'string' ? { title: opts.confirm } : opts.confirm;
    ui.confirm({
      title: cfg.title,
      text: cfg.text,
      body: cfg.body,
      confirmLabel: cfg.confirmLabel || opts.label,
      tone: opts.kind === 'danger' ? 'danger' : cfg.tone,
      onConfirm: go,
    });
  }
  return h('div', { class: `action${opts.block ? ' action--block' : ''}` }, btn, opts.hint ? h('p', { class: 'small muted' }, opts.hint) : null, msg);
}

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function shortId(id) {
  return typeof id === 'string' ? id.slice(0, 8) : '';
}

function foldVi(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function formatDateTime(iso) {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '' : ui.fmt.dateTime(ms);
}

function formatWindow(startIso, endIso) {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '';
  const startText = ui.fmt.dateTime(startMs);
  const endText = ui.fmt.dateTime(endMs);
  if (startText.split(' ngày ')[1] === endText.split(' ngày ')[1]) {
    return `${ui.fmt.time(startMs)} đến ${endText}`;
  }
  return `${startText} đến ${endText}`;
}

function formatAreaM2(m2) {
  const n = Number(m2);
  if (!Number.isFinite(n)) return '';
  return `${ui.fmt.num(n, 0)} m² (${ui.fmt.ha(n / 10000)})`;
}

function formatVnd(value) {
  if (value === null || value === undefined || value === '') return '0 đ';
  const s = String(value).trim();
  if (/^-?\d+$/.test(s)) {
    return `${new Intl.NumberFormat('vi-VN').format(BigInt(s))} đ`;
  }
  const n = Number(s);
  return Number.isFinite(n) ? ui.fmt.vnd(n) : s;
}

function parseLocalDatetime(value) {
  const m = LOCAL_TIME_RE.exec(String(value ?? '').trim());
  if (!m) return null;
  const [y, mo, d, hh, mm] = m.slice(1).map(Number);
  const date = new Date(y, mo - 1, d, hh, mm);
  if (
    date.getFullYear() !== y
    || date.getMonth() !== mo - 1
    || date.getDate() !== d
    || date.getHours() !== hh
    || date.getMinutes() !== mm
  ) {
    return null;
  }
  return date.toISOString();
}

function parseDayStartMs(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0).getTime();
}

function parseDayEndMs(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
}

// Loads all pages within server offset ceiling (10000); fails closed when truncated.
export async function loadAllPages(fetchPage, limit = PAGE_LIMIT) {
  const out = [];
  for (let offset = 0; offset <= MAX_OFFSET; offset += limit) {
    const page = await fetchPage(offset, limit);
    const items = Array.isArray(page?.items) ? page.items : [];
    out.push(...items);
    if (items.length < limit) return out;
    if (offset + limit > MAX_OFFSET) {
      throw new Error('Danh sách quá dài vượt giới hạn phân trang của máy chủ.');
    }
  }
  return out;
}

/* ---------- Pure domain rules (exported for unit tests) ---------- */

export function filterAndSortPackages(items, servicesById, filters = {}) {
  const list = Array.isArray(items) ? items : [];
  const qNeedle = foldVi(filters.q);
  const fromMs = filters.from ? parseDayStartMs(filters.from) : null;
  const toMs = filters.to ? parseDayEndMs(filters.to) : null;
  const serviceId = filters.serviceId && filters.serviceId !== 'all' ? filters.serviceId : null;

  const filtered = list.filter((pkg) => {
    if (!pkg) return false;
    if (serviceId && pkg.serviceId !== serviceId) return false;
    const svc = servicesById instanceof Map ? servicesById.get(pkg.serviceId) : null;
    if (qNeedle) {
      const hay = `${foldVi(pkg.locality)} ${foldVi(svc?.name || '')} ${foldVi(pkg.id)}`;
      if (!hay.includes(qNeedle)) return false;
    }
    const startMs = Date.parse(pkg.window?.startAt);
    const endMs = Date.parse(pkg.window?.endAt);
    if (fromMs !== null && !Number.isNaN(endMs) && endMs < fromMs) return false;
    if (toMs !== null && !Number.isNaN(startMs) && startMs > toMs) return false;
    return true;
  });

  const sort = filters.sort || 'newest';
  return filtered.slice().sort((a, b) => {
    if (sort === 'start-asc') return Date.parse(a.window?.startAt) - Date.parse(b.window?.startAt);
    if (sort === 'bookings-desc') return (Number(b.bookingCount) || 0) - (Number(a.bookingCount) || 0);
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });
}

export function machineCompatibility(machine, serviceCode) {
  if (!machine) return { compatible: false, reason: 'Không tìm thấy máy.' };
  if (machine.status !== 'available') {
    return { compatible: false, reason: 'Máy đang tạm ngưng.' };
  }
  const expectedType = Object.hasOwn(SERVICE_MACHINE_TYPE, serviceCode) ? SERVICE_MACHINE_TYPE[serviceCode] : null;
  if (expectedType && machine.type !== expectedType) {
    return {
      compatible: false,
      reason: `Cần ${MACHINE_TYPE_LABEL[expectedType] || expectedType}.`,
    };
  }
  return { compatible: true, reason: null };
}

export function operatorCoversWindow(operatorRow, pkgWindow) {
  if (!operatorRow || !pkgWindow) return false;
  const opStart = Date.parse(operatorRow.startAt);
  const opEnd = Date.parse(operatorRow.endAt);
  const pkgStart = Date.parse(pkgWindow.startAt);
  const pkgEnd = Date.parse(pkgWindow.endAt);
  if ([opStart, opEnd, pkgStart, pkgEnd].some(Number.isNaN)) return false;
  return opStart <= pkgStart && opEnd >= pkgEnd;
}

export function validateMachineForm({ name, type }) {
  const errors = {};
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const nameLen = [...trimmedName].length;
  if (nameLen < 1 || nameLen > 120) {
    errors.name = 'Nhập tên máy từ 1 đến 120 ký tự.';
  }
  if (!MACHINE_TYPES.includes(type)) {
    errors.type = 'Chọn loại máy hợp lệ.';
  }
  if (Object.keys(errors).length) return { errors, payload: null };
  return { errors, payload: { name: trimmedName, type } };
}

export function validateJobForm({ title, locality, capacity, startLocal, endLocal }) {
  const errors = {};
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanLocality = typeof locality === 'string' ? locality.trim() : '';
  if ([...cleanTitle].length < 1 || [...cleanTitle].length > 120) {
    errors.title = 'Nhập tên công việc từ 1 đến 120 ký tự.';
  }
  if ([...cleanLocality].length < 1 || [...cleanLocality].length > 200) {
    errors.locality = 'Nhập địa phương từ 1 đến 200 ký tự.';
  }
  const capStr = String(capacity ?? '').trim();
  const capNum = /^[0-9]+$/.test(capStr) ? Number(capStr) : NaN;
  if (!Number.isSafeInteger(capNum) || capNum < 1 || capNum > 100) {
    errors.capacity = 'Số lượng thợ phải là số nguyên từ 1 đến 100.';
  }
  const startAt = parseLocalDatetime(startLocal);
  const endAt = parseLocalDatetime(endLocal);
  if (!startAt) errors.startLocal = 'Chọn thời gian bắt đầu hợp lệ.';
  if (!endAt) errors.endLocal = 'Chọn thời gian kết thúc hợp lệ.';
  if (startAt && endAt && Date.parse(endAt) <= Date.parse(startAt)) {
    errors.endLocal = 'Thời gian kết thúc phải sau thời gian bắt đầu.';
  }
  if (Object.keys(errors).length) return { errors, payload: null };
  return {
    errors,
    payload: {
      title: cleanTitle,
      locality: cleanLocality,
      capacity: capNum,
      startAt,
      endAt,
    },
  };
}

// Hard publish gate for the terms SRS UC-OP-01 §2 requires before applicants are accepted.
export function validateJobTermsInput(values = {}) {
  const errors = {};
  const requiredText = (value, max, field, label) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if ([...text].length < 1 || [...text].length > max) errors[field] = `${label} từ 1 đến ${max} ký tự.`;
    return text;
  };
  const taskSummary = requiredText(values.taskSummary, 1000, 'taskSummary', 'Nhập nhiệm vụ');
  const experienceRequirement = requiredText(values.experienceRequirement, 200, 'experienceRequirement', 'Ghi kinh nghiệm yêu cầu');
  const lodgingResponsibility = requiredText(values.lodgingResponsibility, 200, 'lodgingResponsibility', 'Ghi bên chịu ăn ở');
  const travelResponsibility = requiredText(values.travelResponsibility, 200, 'travelResponsibility', 'Ghi bên chịu đi lại');
  const payDueAt = parseLocalDatetime(values.payDueAtLocal);
  if (!payDueAt) errors.payDueAt = 'Chọn hạn trả công hợp lệ.';
  const wageType = ['PER_HA', 'PER_SHIFT', 'NEGOTIABLE'].includes(values.wageType) ? values.wageType : null;
  if (!wageType) errors.wageType = 'Chọn hình thức trả công, kể cả khi thỏa thuận.';
  const machineType = MACHINE_TYPES.includes(values.machineType) ? values.machineType : null;
  if (!machineType) errors.machineType = 'Chọn loại máy cần vận hành.';
  let wageAmountVnd = null;
  let shiftHours = null;
  if (wageType && wageType !== 'NEGOTIABLE') {
    const raw = String(values.wageAmountVnd ?? '').trim();
    const amount = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(amount) || amount < 1) errors.wageAmountVnd = 'Nhập mức tiền công là số nguyên dương.';
    else wageAmountVnd = amount;
  }
  if (wageType === 'PER_SHIFT') {
    const raw = String(values.shiftHours ?? '').trim();
    const hours = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(hours) || hours < 1 || hours > 24) errors.shiftHours = 'Nhập số giờ mỗi ca từ 1 đến 24.';
    else shiftHours = hours;
  }
  const requiredSkills = String(values.requiredSkills ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (requiredSkills.length > 30 || requiredSkills.some((s) => [...s].length > 80)) errors.requiredSkills = 'Tối đa 30 mục, mỗi mục 80 ký tự.';
  if (Object.keys(errors).length) return { errors, payload: null };
  return {
    errors,
    // NEGOTIABLE sends no amount and no hours: the contract forbids inventing a wage for a negotiated posting.
    payload: {
      taskSummary, experienceRequirement, lodgingResponsibility, travelResponsibility, payDueAt, wageType,
      wageAmountVnd, shiftHours, machineType, requiredSkills,
    },
  };
}

export function validateAcceptanceProposal({ areaM2, totalVnd, note }) {
  const errors = {};
  const areaStr = String(areaM2 ?? '').trim();
  const areaNum = /^[0-9]+$/.test(areaStr) ? Number(areaStr) : NaN;
  if (!Number.isSafeInteger(areaNum) || areaNum < 1 || areaNum > MAX_AREA_M2) {
    errors.areaM2 = 'Nhập diện tích thực tế (m²) là số nguyên dương.';
  }
  const vndStr = String(totalVnd ?? '').trim();
  if (!VND_NONNEG_RE.test(vndStr)) {
    errors.totalVnd = 'Nhập tổng tiền (đồng) là số nguyên không âm.';
  }
  const cleanNote = typeof note === 'string' ? note.trim() : '';
  if ([...cleanNote].length > MAX_TEXT) {
    errors.note = 'Ghi chú tối đa 500 ký tự.';
  }
  if (Object.keys(errors).length) return { errors, payload: null };
  return {
    errors,
    payload: cleanNote
      ? { areaM2: areaNum, totalVnd: vndStr, note: cleanNote }
      : { areaM2: areaNum, totalVnd: vndStr },
  };
}

export function applicationStatusKey(application) {
  if (!application) return 'APPLIED';
  if (application.activeOffer?.status === 'ACCEPTED') return 'ACCEPTED';
  return application.status || 'APPLIED';
}

export function applicationCanOffer(job, application) {
  if (!job || !application) return false;
  if (job.status !== 'OPEN') return false;
  if (application.status === 'WITHDRAWN') return false;
  return !application.activeOffer;
}

export function disputeActions(actorId, dispute) {
  if (!actorId || !dispute) return { respond: false, isParty: false };
  const isParty = actorId === dispute.claimantId || actorId === dispute.respondentId;
  return {
    respond: dispute.status === 'OPEN' && actorId === dispute.respondentId,
    isParty,
  };
}

export function disputeCanConsentProposal(actorId, dispute, proposal) {
  if (!actorId || !dispute || !proposal) return false;
  if (dispute.status !== 'OPEN') return false;
  if (actorId !== dispute.claimantId && actorId !== dispute.respondentId) return false;
  if (proposal.mediatorId !== dispute.mediatorId) return false;
  const consents = Array.isArray(proposal.consents) ? proposal.consents : [];
  return !consents.some((c) => c.actorId === actorId);
}

/* ---------- Shared data loaders ---------- */

async function loadServicesMap(ctx) {
  const items = await loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/services?limit=${limit}&offset=${offset}`);
    return data;
  });
  return new Map(items.map((s) => [s.id, s]));
}

async function loadAllPackages(ctx) {
  return loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/packages?limit=${limit}&offset=${offset}`, { auth: true });
    return data;
  });
}

// P-07: one authorized aggregate page per 100 bookings; detail stays lazy on the opened booking.
// The index carries the aggregate REPORTED count; the detail carries at most PAYMENT_LIST_LIMIT rows.
// Keep the aggregate while replacing the rest so a settlement with more than 200 reports is not undercounted.
export function mergeSettlementPayments(indexPayments, detailPayments) {
  return { ...detailPayments, reportedCount: indexPayments?.reportedCount ?? detailPayments?.reportedCount };
}

async function loadSettlementIndex(ctx) {
  return loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/provider/settlements?limit=${limit}&offset=${offset}`, { auth: true });
    return data;
  });
}

async function loadMachines(ctx) {
  return loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/machines?limit=${limit}&offset=${offset}`, { auth: true });
    return data;
  });
}

async function loadDispatchOperators(ctx) {
  return loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/dispatch/operators?limit=${limit}&offset=${offset}`, { auth: true });
    return data;
  });
}

async function loadMyJobs(ctx) {
  return loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/jobs/mine?limit=${limit}&offset=${offset}`, { auth: true });
    return data;
  });
}

async function loadShifts(ctx) {
  return loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/shifts?limit=${limit}&offset=${offset}`, { auth: true });
    return { items: data?.shifts };
  });
}

function packageAccessWarning(pkg) {
  if (!pkg.accessSummary?.narrowRoad && !pkg.accessSummary?.lowBridgeLoad) return null;
  const warning = ui.note({ tone: 'warn', text: h('span', null,
    h('strong', null, 'Hạn chế xe fooc.'), ' Hỏi HTX về tuyến khác hoặc phương án trung chuyển trước khi nhận gói.') });
  warning.classList.add('provider-access-warning');
  return warning;
}

function servicePriceNode(svc) {
  if (!svc) return h('span', { class: 'muted' }, 'Chưa rõ dịch vụ');
  return h('div', { class: 'stack-sm' },
    h('strong', null, svc.name),
    h('div', { class: 'row' },
      h('span', { class: 'small muted' }, `${formatVnd(svc.pricePerHaVnd)}/ha`),
      svc.dataLabel === 'synthetic' ? assumedBadge('Giá mô phỏng') : null));
}

/* ---------- P-01: Bảng tin gói việc ---------- */

async function feed(ctx) {
  const [packages, servicesById, bankReminder] = await Promise.all([
    loadAllPackages(ctx),
    loadServicesMap(ctx),
    bankAccountReminder(ctx),
  ]);

  const openPackages = packages.filter((p) => p.status === 'OPEN');
  const myPackages = packages.filter((p) => p.status !== 'OPEN');
  const openBookingTotal = openPackages.reduce((sum, p) => sum + (Number(p.bookingCount) || 0), 0);

  const filterState = {
    serviceId: 'all',
    q: '',
    from: '',
    to: '',
    sort: 'newest',
  };

  const serviceOptions = [['all', 'Tất cả dịch vụ'], ...Array.from(servicesById.values()).map((s) => [s.id, s.name])];
  const sortOptions = [
    ['newest', 'Mới tạo gần đây'],
    ['start-asc', 'Ngày bắt đầu sớm nhất'],
    ['bookings-desc', 'Nhiều đơn nhất'],
  ];

  const listWrap = h('div', { class: 'stack' });
  const serviceSel = ui.select({
    name: 'serviceId',
    value: filterState.serviceId,
    options: serviceOptions,
    on: { change(e) { filterState.serviceId = e.target.value; paintOpen(); } },
  });
  const searchIn = ui.input({
    name: 'q',
    value: filterState.q,
    on: { input(e) { filterState.q = e.target.value; paintOpen(); } },
  });
  searchIn.placeholder = 'Xã, huyện, tỉnh...';
  const fromIn = ui.input({
    type: 'date',
    name: 'from',
    value: filterState.from,
    on: { change(e) { filterState.from = e.target.value; paintOpen(); } },
  });
  const toIn = ui.input({
    type: 'date',
    name: 'to',
    value: filterState.to,
    on: { change(e) { filterState.to = e.target.value; paintOpen(); } },
  });
  const sortSel = ui.select({
    name: 'sort',
    value: filterState.sort,
    options: sortOptions,
    on: { change(e) { filterState.sort = e.target.value; paintOpen(); } },
  });

  function resetFilters() {
    filterState.serviceId = 'all';
    filterState.q = '';
    filterState.from = '';
    filterState.to = '';
    filterState.sort = 'newest';
    serviceSel.value = 'all';
    searchIn.value = '';
    fromIn.value = '';
    toIn.value = '';
    sortSel.value = 'newest';
    paintOpen();
  }

  let status = 'all';
  const resultCount = h('p', { class: 'sr-only', role: 'status' });
  const filters = h('details', { class: 'provider-feed__advanced' },
    h('summary', { class: 'btn btn--secondary' }, 'Lọc và sắp xếp'),
    h('div', { class: 'provider-filter' },
      h('p', { class: 'small muted provider-feed__filter-hint' }, 'Áp dụng cho gói đang mở.'),
      ui.field({ label: 'Dịch vụ', input: serviceSel }),
      ui.field({ label: 'Địa phương', input: searchIn }),
      ui.field({ label: 'Từ ngày', input: fromIn }),
      ui.field({ label: 'Đến ngày', input: toIn }),
      ui.field({ label: 'Sắp xếp', input: sortSel }),
      ui.button({ label: 'Đặt lại', kind: 'ghost', onClick: resetFilters })));
  const scopes = [
    ['all', `Tất cả (${packages.length})`],
    ['open', `Đang mở nhận (${openPackages.length})`],
    ['mine', `Gói việc của bạn (${myPackages.length})`],
  ].map(([value, label]) => h('button', {
    type: 'button', class: 'btn btn--secondary', 'aria-pressed': String(status === value),
    on: { click() {
      status = value;
      scopes.forEach((b) => b.setAttribute('aria-pressed', String(b === this)));
      filters.hidden = status === 'mine';
      paintOpen();
    } },
  }, label));

  function paintOpen() {
    const open = filterAndSortPackages(openPackages, servicesById, filterState);
    const rows = [...(status === 'mine' ? [] : open), ...(status === 'open' ? [] : myPackages)];
    const hasFilter = filterState.serviceId !== 'all' || filterState.q || filterState.from || filterState.to;
    const missingOpen = status !== 'mine' && !open.length;
    resultCount.textContent = `${rows.length} gói việc đang hiển thị`;
    listWrap.replaceChildren(
      ...[missingOpen ? ui.empty({
        icon: 'package',
        title: hasFilter ? 'Không có gói việc khớp bộ lọc' : 'Chưa có gói việc đang mở',
        text: hasFilter ? 'Thử xóa bộ lọc để xem lại toàn bộ gói việc đang mở.'
          : 'HTX chưa mở gói việc mới hoặc các gói hiện có đã được nhận.',
        action: hasFilter
          ? ui.button({ label: 'Xóa bộ lọc', icon: 'arrows-clockwise', kind: 'secondary', onClick: resetFilters })
          : ui.button({ label: 'Quản lý đội máy', icon: 'wrench', kind: 'secondary', href: ctx.url('chu-may', 'P-04') }),
      }) : null,
      status === 'mine' && !rows.length ? ui.empty({ icon: 'package', title: 'Bạn chưa có gói việc nào đã nhận hoặc đã hủy' }) : null,
      rows.length ? h('ul', { class: 'provider-feed__list', 'aria-label': 'Danh sách gói việc' }, rows.map((p) => h('li', { class: 'provider-feed__item' },
        h('div', { class: 'provider-feed__id stack-sm' }, h('strong', { class: 'mono' }, `Gói ${shortId(p.id)}`),
          ui.badge(...(PACKAGE_STATUS_BADGE[p.status] || [p.status, 'outline']))),
        h('div', { class: 'stack-sm' }, h('h2', null, p.locality), servicePriceNode(servicesById.get(p.serviceId))),
        h('dl', { class: 'provider-feed__stats' },
          h('div', null, h('dt', null, 'Số đơn'), h('dd', null, p.bookingCount)),
          h('div', null, h('dt', null, 'Khung thời gian'), h('dd', null, formatWindow(p.window?.startAt, p.window?.endAt)))),
        h('div', { class: 'provider-feed__actions' },
          ui.button({ label: 'Chi tiết', kind: 'secondary', href: ctx.url('chu-may', 'P-02', { id: p.id }) }),
          p.status === 'OPEN' ? ui.button({ label: 'Nhận việc', kind: 'primary', href: ctx.url('chu-may', 'P-03', { id: p.id }) }) : null,
          p.status === 'CLAIMED' ? ui.button({ label: 'Ca máy', kind: 'ghost', href: ctx.url('chu-may', 'P-06', { goi: p.id }) }) : null)))) : null].filter(Boolean));
  }

  paintOpen();
  const hasSamplePrice = [...servicesById.values()].some((s) => s.dataLabel === 'synthetic' && packages.some((p) => p.serviceId === s.id));
  return h('section', { class: 'provider-page provider-feed stack', 'aria-labelledby': 'provider-feed-title' },
    h('header', { class: 'provider-feed__head' },
      h('div', { class: 'stack-sm' }, h('h1', { id: 'provider-feed-title' }, 'Bảng tin gói việc'),
        h('p', { class: 'muted' }, 'Xem gói HTX đang mở và theo dõi gói việc của bạn.')),
      h('p', { class: 'muted' }, `${openBookingTotal} đơn trong gói mở · ${myPackages.filter((p) => p.status === 'CLAIMED').length} gói đã nhận`)),
    h('div', { class: 'provider-feed__controls' },
      h('div', { class: 'btn-row provider-feed__scopes', role: 'group', 'aria-label': 'Trạng thái gói việc' }, scopes), filters),
    hasSamplePrice ? h('div', { class: 'provider-feed__price' }, ui.note({ tone: 'warn', text: 'Giá có nhãn mô phỏng chỉ để tham khảo, không phải báo giá chính thức.' })) : null,
    bankReminder ? h('div', { class: 'provider-feed__bank' }, bankReminder) : null,
    resultCount,
    listWrap);
}

/* ---------- P-02: Chi tiết gói việc & dời lịch ---------- */

async function packageDetail(ctx) {
  let targetId = ctx.params.id;
  if (targetId === undefined) {
    const all = await loadAllPackages(ctx);
    const first = all.find((p) => p.status === 'OPEN') || all[0];
    if (!first) {
      return ui.empty({
        icon: 'package',
        title: 'Chưa có gói việc để xem',
        text: 'Quay lại bảng tin gói việc khi HTX mở gói mới.',
        action: ui.button({ label: 'Về bảng tin gói việc', kind: 'primary', href: ctx.url('chu-may', 'P-01') }),
      });
    }
    targetId = first.id;
  }

  if (!isUuid(targetId)) {
    return ui.empty({
      icon: 'magnifying-glass',
      title: 'Không tìm thấy gói việc',
      text: 'Mã gói việc không hợp lệ.',
      action: ui.button({ label: 'Về bảng tin gói việc', href: ctx.url('chu-may', 'P-01') }),
    });
  }
  const pkgId = targetId.toLowerCase();

  let pkg;
  const servicesById = await loadServicesMap(ctx);
  try {
    const { data } = await ctx.api.request('GET', `/api/packages/${pkgId}`, { auth: true });
    pkg = data?.package;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      if (!ctx.stale()) ui.clearToasts();
      return ui.empty({
        icon: 'magnifying-glass',
        title: 'Gói việc không tồn tại',
        text: 'Gói này có thể đã được chủ máy khác nhận hoặc không thuộc phạm vi tài khoản của bạn.',
        action: ui.button({ label: 'Về bảng tin gói việc', href: ctx.url('chu-may', 'P-01') }),
      });
    }
    throw error;
  }

  const svc = servicesById.get(pkg.serviceId);
  const bookingIds = Array.isArray(pkg.bookingIds) ? pkg.bookingIds : [];

  let postponement = null;
  let shiftForPkg = null;
  if (pkg.status !== 'OPEN') {
    const [postRes, shifts] = await Promise.all([
      ctx.api.request('GET', `/api/packages/${pkg.id}/postponement`, { auth: true }).catch((err) => {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }),
      loadShifts(ctx),
    ]);
    postponement = postRes?.data || null;
    shiftForPkg = shifts.find((s) => s.packageId === pkg.id) || null;
  }

  const actions = [];
  const claimLink = pkg.status === 'OPEN' ? ui.button({
    label: 'Nhận gói việc', icon: 'check', kind: 'primary', href: ctx.url('chu-may', 'P-03', { id: pkg.id }),
  }) : null;
  if (pkg.status === 'CLAIMED') {
    if (shiftForPkg) {
      actions.push(ui.button({ label: 'Xem ca máy', icon: 'tractor', kind: 'secondary', href: ctx.url('chu-may', 'P-06', { id: shiftForPkg.id }) }));
    }
    if (bookingIds.length) {
      actions.push(ui.button({ label: 'Nghiệm thu và tiền', icon: 'hand-coins', kind: 'primary', href: ctx.url('chu-may', 'P-07', { id: bookingIds[0] }) }));
    }
  }
  const boardLink = ui.button({ label: 'Bảng tin', icon: 'arrow-left', kind: 'ghost', href: ctx.url('chu-may', 'P-01') });
  ctx.setAction(ui.actionBar({
    info: `${pkg.locality} · ${bookingIds.length} đơn`,
    actions: [boardLink, ...actions],
  }));

  function buildPostponementSection() {
    if (!postponement) return null;
    const { permissions, latest, history } = postponement;
    const kids = [];

    if (latest) {
      kids.push(ui.card({
        title: `Đề xuất dời lịch phiên bản ${latest.version}`,
        subtitle: latest.appliedAt ? `Đã áp dụng lúc ${formatDateTime(latest.appliedAt)}` : 'Đang chờ đủ các bên đồng ý',
        actions: ui.badge(
          latest.appliedAt ? 'Đã áp dụng' : (latest.ownConsented ? 'Bạn đã đồng ý' : 'Chờ bạn đồng ý'),
          latest.appliedAt ? 'ok' : (latest.ownConsented ? 'info' : 'warn'),
        ),
        body: h('div', { class: 'stack' },
          ui.kv([
            ['Khung giờ cũ', formatWindow(latest.oldStartAt, latest.oldEndAt)],
            ['Khung giờ đề xuất', formatWindow(latest.startAt, latest.endAt)],
            ['Lý do', latest.reason],
            ['Tiến độ đồng ý', `${latest.consentedCount}/${latest.requiredCount} bên liên quan`],
            ['Trạng thái của bạn', latest.ownConsented ? 'Đã đồng ý' : 'Chưa đồng ý'],
          ]),
          permissions?.canConsent
            ? pButton({
              label: `Đồng ý dời lịch phiên bản ${latest.version}`,
              icon: 'check',
              kind: 'primary',
              size: 'lg',
              confirm: {
                title: `Đồng ý dời lịch phiên bản ${latest.version}?`,
                text: `Khi đủ ${latest.requiredCount} bên đồng ý, khung giờ gói việc sẽ chuyển sang ${formatWindow(latest.startAt, latest.endAt)}.`,
                confirmLabel: 'Đồng ý dời lịch',
              },
              run: () => ctx.api.request('POST', `/api/packages/${pkg.id}/postponement/${latest.version}/consent`, { auth: true, body: {} }),
              okText: 'Đã ghi nhận đồng ý dời lịch',
              onDone: () => ctx.rerender(),
            })
            : null),
      }));
    } else {
      kids.push(ui.note({ tone: 'info', text: 'Chưa có đề xuất dời lịch nào cho gói việc này.' }));
    }

    if (permissions?.canPropose) {
      const startIn = ui.input({ type: 'datetime-local', name: 'startLocal' });
      const endIn = ui.input({ type: 'datetime-local', name: 'endLocal' });
      const reasonIn = ui.textarea({ name: 'reason', rows: 2, maxlength: MAX_TEXT });
      kids.push(ui.card({
        title: 'Đề xuất dời lịch mới',
        subtitle: 'Tất cả chủ ruộng trong gói và chủ máy phải đồng ý cùng một phiên bản. HTX có thể đề xuất, không đồng ý thay.',
        body: apiForm({
          fields: [
            ui.field({ label: 'Bắt đầu mới', input: startIn, required: true }),
            ui.field({ label: 'Kết thúc mới', input: endIn, required: true }),
            ui.field({ label: 'Lý do dời lịch', hint: 'Từ 1 đến 500 ký tự.', input: reasonIn, required: true }),
          ],
          submitLabel: 'Gửi đề xuất dời lịch',
          submitKind: 'secondary',
          async run(fd) {
            const startAt = parseLocalDatetime(fd.get('startLocal'));
            const endAt = parseLocalDatetime(fd.get('endLocal'));
            const reason = String(fd.get('reason') || '').trim();
            if (!startAt || !endAt || Date.parse(endAt) <= Date.parse(startAt)) {
              throw new Error('Chọn khung giờ bắt đầu và kết thúc mới hợp lệ.');
            }
            if ([...reason].length < 1 || [...reason].length > MAX_TEXT) {
              throw new Error('Nhập lý do từ 1 đến 500 ký tự.');
            }
            try {
              return await ctx.api.request('POST', `/api/packages/${pkg.id}/postponement`, {
                auth: true,
                body: { startAt, endAt, reason },
              });
            } catch (error) {
              throw withMappedRefusal(error);
            }
          },
          onDone() {
            ctx.toast('Đã gửi đề xuất dời lịch', 'ok');
            ctx.rerender();
          },
        }),
      }));
    }

    if (Array.isArray(history) && history.length > 1) {
      kids.push(ui.card({
        title: 'Lịch sử đề xuất dời lịch',
        body: ui.timeline(history.map((item) => ({
          done: Boolean(item.appliedAt),
          title: `Phiên bản ${item.version}: ${formatWindow(item.startAt, item.endAt)}`,
          meta: `${item.reason} · ${item.consentedCount}/${item.requiredCount} đồng ý`,
        }))),
      }));
    }

    return ui.section('Dời lịch gói việc', ...kids);
  }

  function buildCancelCard() {
    if (pkg.status !== 'CLAIMED' || shiftForPkg) return null;
    const reasonIn = ui.textarea({ name: 'reason', rows: 2, maxlength: MAX_TEXT });
    return ui.card({
      title: 'Hủy nhận gói việc',
      subtitle: 'Chỉ hủy được trước khi thợ lái bắt đầu ca máy.',
      body: apiForm({
        fields: [
          ui.field({ label: 'Lý do hủy nhận gói', hint: 'Từ 1 đến 500 ký tự.', input: reasonIn, required: true }),
        ],
        submitLabel: 'Xác nhận hủy nhận gói',
        submitKind: 'secondary',
        async run(fd) {
          const reason = String(fd.get('reason') || '').trim();
          if ([...reason].length < 1 || [...reason].length > MAX_TEXT) {
            throw new Error('Nhập lý do hủy từ 1 đến 500 ký tự.');
          }
          try {
            return await ctx.api.request('POST', `/api/packages/${pkg.id}/cancel`, {
              auth: true,
              body: { reason },
            });
          } catch (error) {
            throw withMappedRefusal(error);
          }
        },
        onDone() {
          ctx.toast('Đã hủy nhận gói việc', 'ok');
          ctx.rerender();
        },
      }),
    });
  }

  const boardReturn = h('nav', { class: 'provider-package__return', 'aria-label': 'Quay lại bảng tin gói việc' });
  const page = providerPage('package',
    boardReturn,
    ui.screenHead({
      title: `Gói việc ${shortId(pkg.id)}`,
      sub: pkg.locality,
      actions: [ui.badge(...(PACKAGE_STATUS_BADGE[pkg.status] || [pkg.status, 'outline']))],
    }),
    packageAccessWarning(pkg),
    providerMetrics([
      ['Số đơn', bookingIds.length],
      ['Dịch vụ', svc?.name ?? shortId(pkg.serviceId)],
      ['Khung thời gian', formatWindow(pkg.window?.startAt, pkg.window?.endAt)],
    ]),
    h('div', { class: 'split provider-split' },
      h('div', { class: 'stack' },
        bookingIds.length && pkg.accessSummary ? ui.card({
          title: 'Đường vào và đất ruộng',
          subtitle: 'Tổng hợp theo đơn từ khai báo của nông dân. Kiểm tra thực địa trước khi chọn máy và đường vận chuyển.',
          body: ui.kv([
              ['Đường dưới 3 m', `${pkg.accessSummary.narrowRoad} đơn`],
              ['Cầu dưới 5 tấn', `${pkg.accessSummary.lowBridgeLoad} đơn`],
              ['Đất sình lầy', `${pkg.accessSummary.boggySoil} đơn`],
              ['Có bến ghe', `${pkg.accessSummary.boatDock} đơn`],
              ['Chưa đủ thông tin', `${pkg.accessSummary.incomplete} đơn`],
          ]),
        }) : null,
        ui.card({
          title: `Các đơn trong gói (${bookingIds.length})`,
          subtitle: 'Thông tin liên hệ chủ ruộng được giữ riêng tư ở bước bảng tin; khi nhận gói bạn xem nghiệm thu và thanh toán theo từng mã đơn.',
          body: bookingIds.length
            ? ui.list(bookingIds.map((bid, idx) => h('div', { class: 'row row--between' },
              h('div', { class: 'stack-sm' },
                h('strong', null, `Đơn #${idx + 1}`),
                h('span', { class: 'small muted mono' }, bid)),
              pkg.status === 'CLAIMED'
                ? ui.button({ label: 'Nghiệm thu & Tiền', size: 'sm', kind: 'secondary', href: ctx.url('chu-may', 'P-07', { id: bid }) })
                : null)))
            : h('p', { class: 'muted' }, 'Gói chưa có đơn.'),
        })),
        ui.card({
          title: 'Thông tin gói việc',
          body: h('div', { class: 'stack' }, ui.kv([
            ['Mã gói', h('span', { class: 'mono small' }, pkg.id)],
            ['Trạng thái', ui.badge(...(PACKAGE_STATUS_BADGE[pkg.status] || [pkg.status, 'outline']))],
            ['Địa phương', pkg.locality],
            ['Dịch vụ', servicePriceNode(svc)],
            ['Khung thời gian', formatWindow(pkg.window?.startAt, pkg.window?.endAt)],
            ['Tạo lúc', formatDateTime(pkg.createdAt)],
            shiftForPkg ? ['Ca máy', ui.link(`Ca ${shortId(shiftForPkg.id)} (${shiftForPkg.status})`, ctx.url('chu-may', 'P-06', { id: shiftForPkg.id }), 'caret-right')] : null,
          ]), claimLink),
        })),
    pkg.status === 'CLAIMED' && bookingIds.length ? await providerDepositList(ctx, bookingIds) : null,
    buildPostponementSection(),
    buildCancelCard());
  if (!ctx.stale()) {
    const card = claimLink?.parentElement;
    const bar = ctx.getAction();
    bar.classList.add('provider-package__dock');
    const slots = bar.querySelector('.actionbar__actions');
    onProviderBreakpoint('(761px <= width < 1100px)', (tablet) => {
      placeProviderNode(boardLink, tablet ? slots : boardReturn, tablet ? slots.firstChild : null);
    });
    onProviderBreakpoint(PROVIDER_MOBILE, (mobile) => {
      placeProviderNode(claimLink, mobile ? slots : card);
      bar.hidden = mobile && slots.childElementCount === 0;
    });
  }
  return page;
}

/* ---------- P-03: Nhận việc (chọn máy và thợ lái) ---------- */

async function claim(ctx) {
  let targetId = ctx.params.id;
  if (targetId === undefined) {
    const all = await loadAllPackages(ctx);
    const openPkg = all.find((p) => p.status === 'OPEN');
    if (!openPkg) {
      return ui.empty({
        icon: 'package',
        title: 'Không có gói việc đang mở để nhận',
        text: 'Quay lại bảng tin gói việc khi HTX mở gói mới.',
        action: ui.button({ label: 'Về bảng tin gói việc', kind: 'primary', href: ctx.url('chu-may', 'P-01') }),
      });
    }
    targetId = openPkg.id;
  }

  if (!isUuid(targetId)) {
    return ui.empty({
      icon: 'magnifying-glass',
      title: 'Không tìm thấy gói việc',
      text: 'Mã gói việc không hợp lệ.',
      action: ui.button({ label: 'Về bảng tin gói việc', href: ctx.url('chu-may', 'P-01') }),
    });
  }
  const pkgId = targetId.toLowerCase();

  let pkgRes;
  try {
    pkgRes = await ctx.api.request('GET', `/api/packages/${pkgId}`, { auth: true });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      if (!ctx.stale()) ui.clearToasts();
      return ui.empty({
        icon: 'magnifying-glass',
        title: 'Gói việc không tồn tại',
        action: ui.button({ label: 'Về bảng tin gói việc', href: ctx.url('chu-may', 'P-01') }),
      });
    }
    throw error;
  }

  const pkg = pkgRes.data?.package;
  const [servicesById, machines, operatorRows] = await Promise.all([
    loadServicesMap(ctx),
    loadMachines(ctx),
    loadDispatchOperators(ctx),
  ]);
  const svc = servicesById.get(pkg.serviceId);

  if (pkg.status !== 'OPEN') {
    return h('div', { class: 'stack' },
      ui.banner({
        tone: pkg.status === 'CLAIMED' ? 'success' : 'warn',
        title: pkg.status === 'CLAIMED' ? 'Gói việc đã được nhận' : 'Gói việc đã bị hủy',
        text: `${pkg.locality} · ${formatWindow(pkg.window?.startAt, pkg.window?.endAt)}`,
        action: ui.button({ label: 'Xem chi tiết gói', kind: 'primary', href: ctx.url('chu-may', 'P-02', { id: pkg.id }) }),
      }),
      ui.button({ label: 'Về bảng tin gói việc', kind: 'ghost', href: ctx.url('chu-may', 'P-01') }));
  }

  // Group operator rows by operator id (one operator may have accepted multiple jobs).
  const operatorsMap = new Map();
  for (const row of operatorRows) {
    if (!row || !row.id) continue;
    const existing = operatorsMap.get(row.id) || { id: row.id, name: row.name, windows: [] };
    existing.windows.push({ jobId: row.jobId, startAt: row.startAt, endAt: row.endAt });
    operatorsMap.set(row.id, existing);
  }
  const operators = Array.from(operatorsMap.values());

  const sortedMachines = [...machines].sort((a, b) => Number(machineCompatibility(b, svc?.code).compatible) - Number(machineCompatibility(a, svc?.code).compatible));
  const sortedOperators = [...operators].sort((a, b) => Number(b.windows.some((w) => operatorCoversWindow(w, pkg.window))) - Number(a.windows.some((w) => operatorCoversWindow(w, pkg.window))));

  const firstCompatibleMachine = sortedMachines.find((m) => machineCompatibility(m, svc?.code).compatible) || sortedMachines[0] || null;
  const firstCoveringOperator = sortedOperators.find((op) => op.windows.some((w) => operatorCoversWindow(w, pkg.window))) || sortedOperators[0] || null;

  let pickedMachineId = firstCompatibleMachine?.id || null;
  let pickedOperatorId = firstCoveringOperator?.id || null;

  const machineNodes = h('div', { class: 'stack-sm' });
  const operatorNodes = h('div', { class: 'stack-sm' });
  const summaryNode = h('div', { class: 'stack-sm' });

  function paintSelections() {
    machineNodes.textContent = '';
    if (!machines.length) {
      machineNodes.appendChild(ui.empty({
        icon: 'wrench',
        title: 'Bạn chưa khai báo máy nào',
        text: 'Thêm máy vào Đội máy trước khi nhận gói việc.',
        action: ui.button({ label: 'Tới Đội máy', kind: 'primary', href: ctx.url('chu-may', 'P-04') }),
      }));
    } else {
      for (const m of sortedMachines) {
        const compat = machineCompatibility(m, svc?.code);
        machineNodes.appendChild(ui.pick({
          control: 'radio',
          name: 'machineId',
          value: m.id,
          selected: pickedMachineId === m.id,
          icon: MACHINE_ICON[m.type] || 'wrench',
          title: m.name,
          meta: MACHINE_TYPE_LABEL[m.type] || m.type,
          reasons: [
            compat.compatible
              ? { tone: 'ok', text: 'Phù hợp dịch vụ và sẵn sàng' }
              : { tone: 'warn', text: compat.reason },
          ],
          onSelect(val) {
            pickedMachineId = val;
            paintSummary();
          },
        }));
      }
    }

    operatorNodes.textContent = '';
    if (!operators.length) {
      operatorNodes.appendChild(ui.empty({
        icon: 'users',
        title: 'Chưa có thợ lái nhận đề nghị',
        text: 'Đăng tin tuyển thợ và gửi đề nghị để thợ đồng ý trước khi gán vào gói.',
        action: ui.button({ label: 'Tới Tuyển thợ', kind: 'primary', href: ctx.url('chu-may', 'P-08') }),
      }));
    } else {
      for (const op of sortedOperators) {
        const covers = op.windows.some((w) => operatorCoversWindow(w, pkg.window));
        operatorNodes.appendChild(ui.pick({
          control: 'radio',
          name: 'operatorId',
          value: op.id,
          selected: pickedOperatorId === op.id,
          icon: 'user',
          title: op.name,
          meta: op.windows.map((w) => formatWindow(w.startAt, w.endAt)).join(' · '),
          reasons: [
            covers
              ? { tone: 'ok', text: 'Bao trọn khung giờ của gói' }
              : { tone: 'warn', text: 'Chưa bao trọn khung giờ của gói' },
          ],
          onSelect(val) {
            pickedOperatorId = val;
            paintSummary();
          },
        }));
      }
    }
  }

  function paintSummary() {
    summaryNode.textContent = '';
    const m = machines.find((x) => x.id === pickedMachineId);
    const op = operators.find((x) => x.id === pickedOperatorId);
    summaryNode.appendChild(ui.kv([
      ['Gói việc', `${pkg.locality} (${shortId(pkg.id)})`],
      ['Dịch vụ', svc ? svc.name : shortId(pkg.serviceId)],
      ['Khung giờ', formatWindow(pkg.window?.startAt, pkg.window?.endAt)],
      ['Máy đã chọn', m ? `${m.name} (${MACHINE_TYPE_LABEL[m.type] || m.type})` : 'Chưa chọn'],
      ['Thợ lái đã chọn', op ? op.name : 'Chưa chọn'],
    ]));
  }

  paintSelections();
  paintSummary();

  const claimBtn = pButton({
    label: 'Xác nhận nhận gói việc',
    icon: 'check',
    kind: 'primary',
    size: 'lg',
    confirm: {
      title: 'Xác nhận nhận gói việc này?',
      get body() {
        return h('div', { class: 'stack-sm' },
          h('p', null, 'Khi nhận gói, hệ thống sẽ giữ lịch máy và thợ lái trong khung giờ dưới đây.'),
          packageAccessWarning(pkg), summaryNode.cloneNode(true));
      },
      confirmLabel: 'Nhận gói việc',
    },
    async run() {
      if (!pickedMachineId) throw new Error('Chọn một máy trước khi nhận gói việc.');
      if (!pickedOperatorId) throw new Error('Chọn một thợ lái trước khi nhận gói việc.');
      return ctx.api.request('POST', `/api/packages/${pkg.id}/claim`, {
        auth: true,
        body: { machineId: pickedMachineId, operatorId: pickedOperatorId },
      });
    },
    okText: 'Đã nhận gói việc và giữ lịch máy cùng thợ',
    onDone() {
      ctx.go(ctx.url('chu-may', 'P-02', { id: pkg.id }));
    },
  });

  const bar = ui.actionBar({
    info: `${pkg.locality} · ${pkg.bookingCount} đơn`,
    actions: [
      ui.button({ label: 'Chi tiết gói', icon: 'arrow-left', kind: 'ghost', href: ctx.url('chu-may', 'P-02', { id: pkg.id }) }),
    ],
  });
  bar.classList.add('provider-claim__dock');
  ctx.setAction(bar);
  const inlineAction = h('div', { class: 'btn-row provider-claim__inline' }, claimBtn);
  if (!ctx.stale()) onProviderBreakpoint(PROVIDER_MOBILE, (mobile) => {
    placeProviderNode(claimBtn, mobile ? bar.querySelector('.actionbar__actions') : inlineAction);
  });

  const summaryCard = ui.card({
    title: 'Tóm tắt nhận gói',
    body: h('div', { class: 'stack' }, summaryNode, inlineAction),
  });
  summaryCard.classList.add('provider-claim__summary');
  return providerPage('claim',
    ui.screenHead({ title: 'Nhận gói việc', sub: pkg.locality }),
    packageAccessWarning(pkg),
    providerMetrics([
      ['Số đơn', pkg.bookingCount],
      ['Dịch vụ', svc?.name ?? shortId(pkg.serviceId)],
      ['Khung thời gian', formatWindow(pkg.window?.startAt, pkg.window?.endAt)],
    ]),
    h('div', { class: 'cols-2' },
      ui.card({
        title: '1. Chọn máy thực hiện',
        subtitle: svc ? `Dịch vụ yêu cầu ${MACHINE_TYPE_LABEL[SERVICE_MACHINE_TYPE[svc.code]] || 'máy phù hợp'}.` : null,
        body: machineNodes,
      }),
      ui.card({
        title: '2. Chọn thợ lái',
        subtitle: 'Thợ phải đồng ý đề nghị tuyển dụng có khung giờ bao trọn gói việc.',
        body: operatorNodes,
      })),
    summaryCard);
}

/* ---------- P-04: Đội máy & Dịch vụ ---------- */

async function fleet(ctx) {
  const section = ctx.params?.muc === 'dich-vu' ? 'services' : 'machines';
  const switcher = ui.tabs({
    active: section,
    items: [
      { value: 'machines', label: 'Đội máy' },
      { value: 'services', label: 'Dịch vụ & đơn giá' },
    ],
    onChange(next) {
      ctx.go(ctx.url('chu-may', 'P-04', { muc: next === 'services' ? 'dich-vu' : null }));
    },
  });

  if (section === 'services') {
    return providerPage('services',
      ui.screenHead({
        title: 'Dịch vụ và đơn giá của chủ máy',
        sub: 'Khai báo dịch vụ giá thật (real-labelled). Chủ máy chỉ chỉnh sửa hoặc ngừng mở dịch vụ do mình tạo; dữ liệu mô phỏng giữ nguyên nhãn riêng.',
      }),
      switcher,
      await renderServiceManagement(ctx));
  }

  const machines = await loadMachines(ctx);
  let selectedType = 'harvester';

  const typeField = ui.choices({
    name: 'type',
    label: 'Loại máy',
    value: selectedType,
    options: MACHINE_TYPES.map((t) => ({ value: t, label: MACHINE_TYPE_LABEL[t] })),
    onChange(val) { selectedType = val; },
  });
  const nameIn = ui.input({ name: 'name', maxlength: 120 });
  nameIn.placeholder = 'Ví dụ: Kubota DC-70 Plus #1';

  const addForm = apiForm({
    fields: [
      ui.field({ label: 'Loại máy', input: typeField, noId: true, required: true }),
      ui.field({ label: 'Tên gọi máy', hint: 'Từ 1 đến 120 ký tự.', input: nameIn, required: true }),
    ],
    submitLabel: 'Thêm máy vào đội',
    submitKind: 'primary',
    async run(fd) {
      const check = validateMachineForm({
        name: fd.get('name'),
        type: fd.get('type') || selectedType,
      });
      if (!check.payload) {
        throw new Error(Object.values(check.errors)[0]);
      }
      try {
        return await ctx.api.request('POST', '/api/machines', {
          auth: true,
          body: check.payload,
        });
      } catch (error) {
        throw withMappedRefusal(error);
      }
    },
    onDone() {
      ctx.toast('Đã thêm máy mới', 'ok');
      ctx.rerender();
    },
  });

  const register = h('section', { class: 'provider-jump', tabindex: '-1', 'aria-labelledby': 'provider-machine-register' },
    ui.card({
      title: h('span', { id: 'provider-machine-register' }, 'Khai báo máy mới'),
      subtitle: 'Máy thêm mới mặc định ở trạng thái sẵn sàng.',
      body: addForm,
    }));
  return providerPage('fleet',
    ui.screenHead({
      title: 'Đội máy',
      sub: `${machines.length} máy đã khai báo`,
      actions: [ui.button({ label: 'Khai báo máy mới', icon: 'plus', kind: 'primary', onClick: () => register.focus() })],
    }),
    switcher,
    providerMetrics([
      ['Tổng số máy', machines.length],
      ['Đang sẵn sàng', machines.filter((m) => m.status === 'available').length],
      ['Máy gặt', machines.filter((m) => m.type === 'harvester').length],
    ]),
    ui.card({
      title: 'Danh sách máy',
      body: ui.table({
        caption: 'Đội máy của chủ máy',
        rows: machines,
        emptyTitle: 'Chưa có máy nào',
        emptyText: 'Khai báo máy đầu tiên ở khung bên dưới để sẵn sàng nhận gói việc.',
        cols: [
          {
            label: 'Tên máy',
            render: (m) => h('div', { class: 'stack-sm' },
              h('span', { class: 'provider-strong' }, m.name),
              h('span', { class: 'small muted mono' }, shortId(m.id))),
          },
          {
            label: 'Loại máy',
            render: (m) => MACHINE_TYPE_LABEL[m.type] || m.type,
          },
          {
            label: 'Trạng thái',
            render: (m) => ui.badge(...(MACHINE_STATUS_BADGE[m.status] || [m.status, 'outline'])),
          },
          {
            label: 'Khai báo lúc',
            render: (m) => h('span', { class: 'small muted' }, formatDateTime(m.createdAt)),
          },
        ],
      }),
    }),
    register);
}

/* ---------- P-05: Thợ của tôi ---------- */

async function operatorsScreen(ctx) {
  const [operatorRows, jobs, wageRes, shiftRes] = await Promise.all([
    loadDispatchOperators(ctx),
    loadMyJobs(ctx),
    ctx.api.request('GET', '/api/workforce/wages?limit=100&offset=0', { auth: true }),
    ctx.api.request('GET', '/api/shifts?limit=100&offset=0', { auth: true }),
  ]);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));

  const byOperator = new Map();
  for (const row of operatorRows) {
    if (!row || !row.id) continue;
    const entry = byOperator.get(row.id) || { id: row.id, name: row.name, commitments: [] };
    entry.commitments.push({
      jobId: row.jobId,
      job: jobsById.get(row.jobId) || null,
      startAt: row.startAt,
      endAt: row.endAt,
    });
    byOperator.set(row.id, entry);
  }
  const uniqueOps = Array.from(byOperator.values());
  const profiles = await Promise.all(uniqueOps.map(async (op) => {
    try { return [op.id, (await ctx.api.request('GET', `/api/workforce/operators/${op.id}`, { auth: true })).data.profile]; }
    catch { return [op.id, null]; }
  }));
  const profileById = new Map(profiles);
  const reportedShiftIds = new Set(wageRes.data.items.map((w) => w.shiftId));
  const wageForms = (shiftRes.data.shifts || []).filter((s) => s.status === 'COMPLETED' && !reportedShiftIds.has(s.id)).map((shift) => {
    const amount = ui.input({ name: `amount-${shift.id}`, type: 'number', min: 1, step: 1, inputmode: 'numeric' });
    const note = ui.input({ name: `note-${shift.id}`, maxlength: 500 });
    return ui.card({ title: `Ca ${shortId(shift.id)}`, subtitle: 'Ghi nhận thỏa thuận ngoài ứng dụng', body: apiForm({ fields: [ui.field({ label: 'Tiền công, đồng', input: amount, required: true }), ui.field({ label: 'Ghi chú', input: note })], submitLabel: 'Báo đã thanh toán ngoài ứng dụng', async run(fd) { const v=String(fd.get(`amount-${shift.id}`)).trim(); if (!/^[1-9][0-9]{0,14}$/.test(v)) throw new Error('Nhập số tiền dương hợp lệ.'); return ctx.api.request('POST', `/api/shifts/${shift.id}/wage-report`, { auth:true, body:{amountVnd:v,note:String(fd.get(`note-${shift.id}`)).trim() || undefined} }); }, onDone(){ctx.toast('Đã ghi báo cáo. Thợ lái sẽ xác nhận riêng.', 'ok');ctx.rerender();} }) });
  });
  const wageItems = wageRes.data.items.map((w) => h('div', { class:'stack-sm' }, h('strong',null,`Ca ${shortId(w.shiftId)} · ${formatVnd(w.amountVnd)}`), h('span',{class:'small muted'},w.note || 'Không có ghi chú'), w.acknowledged ? ui.badge('Thợ đã xác nhận', 'ok') : ui.badge('Chờ thợ xác nhận', 'warn')));

  return providerPage('operators',
    ui.screenHead({
      title: 'Thợ của tôi',
      sub: `${uniqueOps.length} thợ đã nhận đề nghị`,
      actions: [
        ui.button({ label: 'Đăng tin tuyển thợ', icon: 'megaphone', kind: 'primary', href: ctx.url('chu-may', 'P-08') }),
      ],
    }),
    ui.note({
      tone: 'info',
      text: 'Danh sách gồm những thợ đã đồng ý đề nghị nhận việc của bạn và đang giữ vai trò thợ lái.',
    }),
    uniqueOps.length
      ? ui.card({
        title: 'Thợ sẵn sàng gán ca',
        body: ui.table({
          caption: 'Danh sách thợ lái đã nhận đề nghị',
          rows: uniqueOps,
          cols: [
            {
              label: 'Thợ lái',
              render: (op) => h('div', { class: 'stack-sm' },
                h('span', { class: 'provider-strong' }, op.name),
                h('span', { class: 'small muted mono' }, shortId(op.id))),
            },
            {
              label: 'Hồ sơ và chứng chỉ',
              render: (op) => profileById.get(op.id) ? h('div', { class: 'small stack-sm' },
                  h('div', null, `Kỹ năng tự khai: ${profileById.get(op.id).skills.join(', ') || 'Chưa khai'}`),
                  ...profileById.get(op.id).certifications.map((cert) => h('div', { class: 'muted' }, `${cert.name}, hạn ${cert.expiresAt}, ${cert.verificationStatus === 'VERIFIED' ? 'đã được quản trị viên xác minh' : cert.verificationStatus === 'REJECTED' ? 'không được xác minh' : 'chưa xác minh'}`)))
                  : h('span', { class: 'small muted' }, 'Chưa có hồ sơ tự khai.'),
            },
            {
              label: 'Số đợt nhận việc',
              align: 'r',
              render: (op) => String(op.commitments.length),
            },
            {
              label: 'Khung thời gian đã nhận',
              render: (op) => h('div', { class: 'stack-sm' }, op.commitments.map((c) => h('div', { class: 'row row--between' },
                h('span', { class: 'small' }, `${c.job ? c.job.title : `Tin ${shortId(c.jobId)}`} · ${formatWindow(c.startAt, c.endAt)}`),
                ui.link('Xem tin', ctx.url('chu-may', 'P-09', { id: c.jobId }), 'caret-right')))),
            },
          ],
        }),
      })
      : ui.empty({
        icon: 'users',
        title: 'Chưa có thợ nào nhận đề nghị',
        text: 'Đăng tin tuyển thợ, xem ứng viên và gửi đề nghị để thợ đồng ý nhận việc.',
        action: ui.button({ label: 'Tới Tuyển thợ', icon: 'megaphone', kind: 'primary', href: ctx.url('chu-may', 'P-08') }),
      }),
    ui.card({ title: 'Tiền công ngoài ứng dụng', body: h('div',{class:'stack'}, ...wageForms, wageItems.length ? ui.list(wageItems) : h('p',{class:'muted'},'Chưa có bản ghi tiền công.')) }));
}

/* ---------- P-06: Ca máy ---------- */

async function shiftsScreen(ctx) {
  const { id, goi: packageId } = ctx.params;
  const missingShift = (text) => ui.empty({
    icon: 'magnifying-glass',
    title: 'Không tìm thấy ca máy',
    text,
    action: ui.button({ label: 'Về danh sách ca máy', href: ctx.url('chu-may', 'P-06') }),
  });
  if (id !== undefined && !isUuid(id)) return missingShift('Mã ca máy không hợp lệ.');
  if (packageId !== undefined && !isUuid(packageId)) return missingShift('Mã gói việc không hợp lệ.');
  const requestedId = id?.toLowerCase();
  const requestedPackageId = packageId?.toLowerCase();
  const [allShifts, packages, servicesById] = await Promise.all([
    loadShifts(ctx),
    loadAllPackages(ctx),
    loadServicesMap(ctx),
  ]);
  const pkgById = new Map(packages.map((p) => [p.id, p]));
  const shifts = requestedPackageId ? allShifts.filter((s) => s.packageId === requestedPackageId) : allShifts;
  const currentSummary = requestedId ? shifts.find((s) => s.id === requestedId) : shifts[0];
  if (!currentSummary && requestedId) return missingShift('Ca máy không tồn tại hoặc không thuộc phạm vi tài khoản của bạn.');
  if (!currentSummary && requestedPackageId) {
    const pkg = pkgById.get(requestedPackageId);
    if (!pkg) return missingShift('Không tìm thấy gói việc trong phạm vi tài khoản của bạn.');
    return providerPage('shifts',
      ui.screenHead({ title: 'Ca máy', sub: pkg.locality }),
      ui.empty({
        icon: 'tractor',
        title: 'Chưa có ca máy cho gói việc này',
        text: 'Bạn có thể kiểm tra điều kiện bắt đầu ca trong chi tiết gói việc.',
        action: ui.button({ label: 'Xem chi tiết gói', href: ctx.url('chu-may', 'P-02', { id: pkg.id }) }),
      }));
  }

  if (!currentSummary) {
    return providerPage('shifts',
      ui.screenHead({ title: 'Ca máy', sub: 'Chưa có ca nào' }),
      ui.empty({
        icon: 'tractor',
        title: 'Chưa có ca máy nào chạy',
        text: 'Sau khi bạn nhận gói việc và chủ ruộng xác nhận đủ 3 điều kiện sẵn sàng, thợ lái mới bắt đầu ca.',
        action: ui.button({ label: 'Xem bảng tin gói việc', kind: 'primary', href: ctx.url('chu-may', 'P-01') }),
      }));
  }

  const shiftRes = await ctx.api.request('GET', `/api/shifts/${currentSummary.id}`, { auth: true }).catch((err) => {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  });
  if (ctx.stale()) return h('div');
  if (!shiftRes) return missingShift('Ca đã thay đổi hoặc không còn thuộc phạm vi tài khoản của bạn.');
  const detail = shiftRes.data?.shift || currentSummary;
  const [pkgRes, shiftEvCard] = await Promise.all([
    currentSummary.packageId
      ? ctx.api.request('GET', `/api/packages/${currentSummary.packageId}`, { auth: true }).catch(() => null)
      : Promise.resolve(null),
    shiftEvidenceCard(ctx, currentSummary.id, {
      title: 'Ảnh hiện trường ca máy',
      subtitle: 'Ảnh do thợ lái tải lên trong ca (chỉ xem).',
    }),
  ]);
  if (ctx.stale()) return h('div');
  const pkgForDetail = pkgRes?.data?.package || pkgById.get(currentSummary.packageId);

  const svcForDetail = pkgForDetail ? servicesById.get(pkgForDetail.serviceId) : null;
  const events = Array.isArray(detail?.events) ? detail.events : [];

  return providerPage('shifts',
    ui.screenHead({
      title: 'Ca máy',
      sub: `${shifts.length} ca đã ghi nhận`,
    }),
    providerMetrics([
      ['Đang chạy', shifts.filter((s) => s.status === 'RUNNING').length],
      ['Tạm dừng', shifts.filter((s) => s.status === 'PAUSED').length],
      ['Đã xong', shifts.filter((s) => s.status === 'COMPLETED').length],
    ]),
    ui.note({
      tone: 'info',
      text: 'Chủ máy theo dõi tiến độ và nhật ký ca tại đây. Thợ lái là người thực hiện bắt đầu, tạm dừng và kết thúc ca.',
    }),
    ui.card({
        title: 'Danh sách ca máy',
        body: ui.table({
          caption: 'Danh sách ca máy của chủ máy',
          rows: shifts,
          cols: [
            {
              label: 'Trạng thái',
              render: (s) => ui.shiftBadge(s.status),
            },
            {
              label: 'Gói việc',
              render: (s) => {
                const p = pkgById.get(s.packageId);
                return h('div', { class: 'stack-sm' },
                  h('span', { class: s.id === detail?.id ? 'provider-strong provider-cur' : 'provider-strong' }, p ? p.locality : `Gói ${shortId(s.packageId)}`),
                  h('span', { class: 'small muted mono' }, shortId(s.id)));
              },
            },
            {
              label: 'Bắt đầu',
              render: (s) => h('span', { class: 'small' }, formatDateTime(s.startedAt)),
            },
            {
              label: 'Diện tích báo',
              align: 'r',
              render: (s) => (s.areaM2 ? formatAreaM2(s.areaM2) : 'Chưa chốt'),
            },
            {
              label: 'Thao tác',
              render: (s) => ui.button({
                label: s.id === detail?.id ? 'Đang xem' : 'Chi tiết',
                size: 'sm',
                kind: s.id === detail?.id ? 'primary' : 'secondary',
                href: ctx.url('chu-may', 'P-06', { id: s.id }),
              }),
            },
          ],
        }),
      }),
      detail
        ? h('div', { class: 'provider-related' },
          ui.card({
            title: `Chi tiết ca ${shortId(detail.id)}`,
            actions: ui.shiftBadge(detail.status),
            body: h('div', { class: 'stack' },
              ui.kv([
                ['Gói việc', ui.link(pkgForDetail ? pkgForDetail.locality : shortId(detail.packageId), ctx.url('chu-may', 'P-02', { id: detail.packageId }), 'caret-right')],
                svcForDetail ? ['Dịch vụ', svcForDetail.name] : null,
                ['Bắt đầu lúc', formatDateTime(detail.startedAt)],
                detail.completedAt ? ['Kết thúc lúc', formatDateTime(detail.completedAt)] : null,
                detail.areaM2 ? ['Diện tích đã làm', formatAreaM2(detail.areaM2)] : null,
                detail.note ? ['Ghi chú sau ca', detail.note] : null,
              ]),
              detail.status === 'COMPLETED' && pkgForDetail?.bookingIds?.length
                ? ui.button({
                  label: 'Tới Nghiệm thu và tiền',
                  icon: 'hand-coins',
                  kind: 'primary',
                  href: ctx.url('chu-may', 'P-07', { id: pkgForDetail.bookingIds[0] }),
                })
                : null),
          }),
          ui.card({
            title: 'Nhật ký ca máy',
            body: events.length
              ? ui.timeline(events.map((ev) => {
                const bits = [];
                if (ev.reason) bits.push(`Lý do: ${ev.reason}`);
                if (ev.areaM2) bits.push(`Diện tích: ${formatAreaM2(ev.areaM2)}`);
                if (ev.note) bits.push(`Ghi chú: ${ev.note}`);
                bits.push(formatDateTime(ev.createdAt));
                return {
                  done: ev.eventType === 'SHIFT_COMPLETED',
                  now: ev.eventType !== 'SHIFT_COMPLETED',
                  title: SHIFT_EVENT_LABEL[ev.eventType] || ev.eventType,
                  meta: bits.filter(Boolean).join(' · '),
                };
              }))
              : h('p', { class: 'muted' }, 'Chưa có sự kiện nào.'),
          }),
          shiftEvCard)
        : null);
}

/* ---------- P-07: Nghiệm thu và Tiền ngoài hệ thống ---------- */

function acceptanceStatusLabel(accData) {
  if (!accData) return ['Chưa có dữ liệu', 'muted'];
  if (accData.permissions?.blockedByDispute) return ['Khóa tranh chấp', 'stop'];
  const acc = accData.acceptance;
  if (!acc) return ['Chưa đề nghị', 'outline'];
  if (acc.agreed) return ['Đã đồng ý hai bên', 'ok'];
  if (!acc.consents?.provider) return ['Chờ bạn đồng ý', 'warn'];
  return ['Chờ chủ ruộng đồng ý', 'info'];
}

async function fetchBookingSettlement(ctx, bookingId) {
  const [accRes, payRes] = await Promise.all([
    ctx.api.request('GET', `/api/bookings/${bookingId}/acceptance`, { auth: true }),
    ctx.api.request('GET', `/api/bookings/${bookingId}/payments`, { auth: true }),
  ]);
  return {
    bookingId,
    acceptanceData: accRes.data,
    paymentsData: payRes.data,
  };
}

async function money(ctx) {
  if (ctx.params.id !== undefined && !isUuid(ctx.params.id)) {
    return ui.empty({
      icon: 'magnifying-glass',
      title: 'Không tìm thấy đơn thanh toán',
      text: 'Mã đơn không hợp lệ.',
      action: ui.button({ label: 'Về danh sách Tiền', href: ctx.url('chu-may', 'P-07') }),
    });
  }

  const [index, bankCard] = await Promise.all([loadSettlementIndex(ctx), bankAccountCard(ctx)]);
  const requestedId = ctx.params.id ? ctx.params.id.toLowerCase() : null;

  const bookingMeta = new Map();
  const settlements = index.map((row) => {
    bookingMeta.set(row.bookingId, { id: row.packageId, locality: row.packageLocality, status: row.packageStatus });
    return {
      bookingId: row.bookingId,
      acceptanceData: { acceptance: row.acceptance, permissions: row.permissions },
      paymentsData: { payments: [], summary: row.paymentSummary, reportedCount: row.reportedCount },
    };
  });

  if (requestedId && !bookingMeta.has(requestedId)) {
    bookingMeta.set(requestedId, null);
    settlements.push({ bookingId: requestedId, acceptanceData: null, paymentsData: null });
  }

  if (!settlements.length) {
    return providerPage('money',
      ui.screenHead({ title: 'Nghiệm thu và tiền', sub: 'Chưa có đơn được giao' }),
      ui.note({
        tone: 'info',
        text: 'Nền tảng chỉ ghi nhận chuyển tiền ngoài hệ thống; không giữ, không thu hộ và không chuyển tiền.',
      }),
      bankCard,
      ui.empty({
        icon: 'hand-coins',
        title: 'Chưa có đơn nào để nghiệm thu hoặc ghi nhận tiền',
        text: 'Nhận gói việc ở Bảng tin gói việc để theo dõi các đơn trong gói.',
        action: ui.button({ label: 'Tới Bảng tin gói việc', kind: 'primary', href: ctx.url('chu-may', 'P-01') }),
      }));
  }

  const notFound = () => {
    if (!ctx.stale()) ui.clearToasts();
    return ui.empty({
      icon: 'magnifying-glass',
      title: 'Không tìm thấy đơn hoặc không thuộc gói bạn nhận',
      action: ui.button({ label: 'Về danh sách Tiền', href: ctx.url('chu-may', 'P-07') }),
    });
  };

  const selected = (requestedId ? settlements.find((s) => s.bookingId === requestedId) : null) || settlements[0];
  try {
    const detail = await fetchBookingSettlement(ctx, selected.bookingId);
    selected.paymentsData = mergeSettlementPayments(selected.paymentsData, detail.paymentsData);
    selected.acceptanceData = detail.acceptanceData;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return notFound();
    throw err;
  }

  const acceptanceEvCard = await acceptanceEvidenceCard(ctx, selected.bookingId, {
    title: 'Ảnh hồ sơ nghiệm thu',
    subtitle: 'Ảnh bổ trợ hiện trường; không phải bằng chứng thanh toán.',
  });
  if (ctx.stale()) return h('div');

  let totalConfirmed = 0n;
  let totalReportedCount = 0;
  let waitingAcceptanceCount = 0;
  for (const s of settlements) {
    const sum = s.paymentsData?.summary;
    if (sum?.confirmedVnd && /^\d+$/.test(String(sum.confirmedVnd))) {
      totalConfirmed += BigInt(sum.confirmedVnd);
    }
    const pays = Array.isArray(s.paymentsData?.payments) ? s.paymentsData.payments : [];
    totalReportedCount += Number.isInteger(s.paymentsData?.reportedCount)
      ? s.paymentsData.reportedCount
      : pays.filter((p) => p.status === 'REPORTED').length;
    if (s.acceptanceData?.acceptance && !s.acceptanceData.acceptance.agreed) {
      waitingAcceptanceCount += 1;
    }
  }

  const accData = selected.acceptanceData;
  const acc = accData?.acceptance || null;
  const perms = accData?.permissions || {};
  const payData = selected.paymentsData || { payments: [], summary: null };
  const payments = Array.isArray(payData.payments) ? payData.payments : [];
  const paySummary = payData.summary;
  const pkgInfo = bookingMeta.get(selected.bookingId);

  const areaIn = ui.input({
    type: 'number',
    name: 'areaM2',
    inputmode: 'numeric',
    min: 1,
    max: MAX_AREA_M2,
    step: 1,
    value: acc?.areaM2 ? String(acc.areaM2) : '',
  });
  const totalVndIn = ui.input({
    type: 'number',
    name: 'totalVnd',
    inputmode: 'numeric',
    min: 0,
    step: 1,
    value: acc?.totalVnd ? String(acc.totalVnd) : '',
  });
  const accNoteIn = ui.textarea({
    name: 'note',
    rows: 2,
    maxlength: MAX_TEXT,
    value: acc?.note || '',
  });

  const proposeForm = perms.canPropose
    ? apiForm({
      fields: [
        ui.note({ tone: 'info', text: 'Gửi đề nghị mới sẽ tạo phiên bản nghiệm thu mới; hai bên cần tự bấm đồng ý.' }),
        ui.field({ label: 'Diện tích thực tế (m²)', hint: 'Số nguyên dương, ví dụ 15000 cho 1,5 ha.', input: areaIn, required: true }),
        ui.field({ label: 'Tổng tiền thỏa thuận (đồng)', hint: 'Số nguyên không âm bằng VNĐ.', input: totalVndIn, required: true }),
        ui.field({ label: 'Ghi chú nghiệm thu', hint: 'Không bắt buộc, tối đa 500 ký tự.', input: accNoteIn }),
      ],
      submitLabel: acc ? 'Gửi đề nghị thay thế' : 'Gửi đề nghị nghiệm thu',
      submitKind: 'secondary',
      async run(fd) {
        const check = validateAcceptanceProposal({
          areaM2: fd.get('areaM2'),
          totalVnd: fd.get('totalVnd'),
          note: fd.get('note'),
        });
        if (!check.payload) throw new Error(Object.values(check.errors)[0]);
        try {
          return await ctx.api.request('POST', `/api/bookings/${selected.bookingId}/acceptance`, {
            auth: true,
            body: check.payload,
          });
        } catch (error) {
          throw withMappedRefusal(error);
        }
      },
      onDone() {
        ctx.toast('Đã gửi đề nghị nghiệm thu', 'ok');
        ctx.rerender();
      },
    })
    : null;

  return providerPage('money',
    ui.screenHead({
      title: 'Nghiệm thu và tiền',
      sub: `${settlements.length} đơn trong các gói đã nhận`,
      actions: [
        ui.button({ label: 'Phản hồi khiếu nại', icon: 'scales', kind: 'secondary', href: ctx.url('chu-may', 'P-10') }),
      ],
    }),
    ui.banner({
      tone: 'info',
      title: 'Chỉ ghi nhận chuyển tiền ngoài hệ thống',
      text: 'Nền tảng không giữ tiền, không thu hộ và không chuyển khoản. Chỉ bấm xác nhận khi bạn đã thực sự nhận đủ tiền ngoài hệ thống.',
    }),
    providerMetrics([
      ['Tổng đơn', settlements.length],
      ['Chờ nghiệm thu', waitingAcceptanceCount],
      ['Thanh toán thêm chờ xác nhận', totalReportedCount],
      ['Thanh toán thêm đã xác nhận', formatVnd(totalConfirmed.toString())],
    ]),
    ui.card({
        title: 'Danh sách đơn',
        body: ui.table({
          caption: 'Các đơn trong gói đã nhận',
          rows: settlements,
          cols: [
            {
              label: 'Đơn / Gói',
              render: (s) => {
                const p = bookingMeta.get(s.bookingId);
                return h('div', { class: 'stack-sm' },
                  h('span', { class: s.bookingId === selected.bookingId ? 'provider-strong provider-cur mono' : 'provider-strong mono' }, shortId(s.bookingId)),
                  h('span', { class: 'small muted' }, p ? p.locality : 'Đơn liên quan'));
              },
            },
            {
              label: 'Nghiệm thu',
              render: (s) => ui.badge(...acceptanceStatusLabel(s.acceptanceData)),
            },
            {
              label: 'Thanh toán thêm',
              align: 'r',
              render: (s) => {
                const rep = Number.isInteger(s.paymentsData?.reportedCount)
                  ? s.paymentsData.reportedCount
                  : (s.paymentsData?.payments || []).filter((p) => p.status === 'REPORTED').length;
                return h('div', { class: 'stack-sm' },
                  h('span', null, formatVnd(s.paymentsData?.summary?.confirmedVnd || '0')),
                  rep > 0 ? ui.badge(`${rep} chờ`, 'warn') : null);
              },
            },
            {
              label: 'Thao tác',
              render: (s) => ui.button({
                label: s.bookingId === selected.bookingId ? 'Đang xem' : 'Mở',
                size: 'sm',
                kind: s.bookingId === selected.bookingId ? 'primary' : 'secondary',
                href: ctx.url('chu-may', 'P-07', { id: s.bookingId }),
              }),
            },
          ],
        }),
      }),
    perms.blockedByDispute
      ? ui.banner({
        tone: 'warn',
        title: 'Đơn đang bị khóa bởi tranh chấp',
        text: 'Không thể gửi hoặc đồng ý nghiệm thu hay xác nhận chuyển tiền khi tranh chấp đang mở hoặc đóng chưa giải quyết.',
        action: ui.button({ label: 'Xem khiếu nại', kind: 'secondary', href: ctx.url('chu-may', 'P-10') }),
      }) : null,
    h('div', { class: 'provider-related' },
        ui.card({
          title: `Nghiệm thu đơn ${shortId(selected.bookingId)}`,
          subtitle: pkgInfo ? `${pkgInfo.locality} · Gói ${shortId(pkgInfo.id)}` : null,
          actions: ui.badge(...acceptanceStatusLabel(accData)),
          body: h('div', { class: 'stack' },
            acc
              ? ui.kv([
                ['Phiên bản', `v${acc.version}`],
                ['Diện tích nghiệm thu', formatAreaM2(acc.areaM2)],
                ['Tổng tiền đề nghị', formatVnd(acc.totalVnd)],
                acc.note ? ['Ghi chú', acc.note] : null,
                ['Đề nghị lúc', formatDateTime(acc.proposedAt)],
                ['Chủ ruộng đồng ý', acc.consents?.owner ? 'Đã đồng ý' : 'Chưa đồng ý'],
                ['Chủ máy đồng ý', acc.consents?.provider ? 'Đã đồng ý' : 'Chưa đồng ý'],
              ])
              : h('p', { class: 'muted' }, perms.canPropose
                ? 'Chưa có đề nghị nghiệm thu. Bạn có thể gửi đề nghị bên dưới.'
                : 'Chưa có đề nghị nghiệm thu. Cần thợ lái kết thúc ca máy trước khi gửi đề nghị.'),
            acc && !acc.consents?.provider && !perms.blockedByDispute && perms.party === 'provider'
              ? pButton({
                label: `Đồng ý nghiệm thu v${acc.version}`,
                icon: 'check',
                kind: 'primary',
                size: 'lg',
                block: true,
                confirm: {
                  title: `Đồng ý nghiệm thu phiên bản ${acc.version}?`,
                  text: `Diện tích ${formatAreaM2(acc.areaM2)} với tổng tiền ${formatVnd(acc.totalVnd)}.`,
                  confirmLabel: 'Đồng ý nghiệm thu',
                },
                run: () => ctx.api.request('POST', `/api/bookings/${selected.bookingId}/acceptance/${acc.version}/consent`, { auth: true, body: {} }),
                okText: 'Đã đồng ý nghiệm thu',
                onDone: () => ctx.rerender(),
              })
              : null,
            proposeForm),
        }),
        ui.card({
          title: 'Ghi nhận chuyển tiền ngoài hệ thống',
          subtitle: 'Chủ máy chỉ xác nhận sau khi đối chiếu khoản chuyển ngoài ứng dụng.',
          body: h('div', { class: 'stack' },
            BigInt(paySummary?.excessConfirmedVnd ?? '0') > 0n
              ? ui.note({ tone: 'warn', text: `Đã ghi nhận dư ${formatVnd(paySummary.excessConfirmedVnd)}. Hai bên đối chiếu ngoài hệ thống; ứng dụng không tự hoàn tiền.` }) : null,
            paySummary
              ? ui.kv([
                ['Đã thỏa thuận', formatVnd(paySummary.agreedVnd)],
                ['Cọc đã xác nhận', formatVnd(paySummary.confirmedDepositVnd ?? '0')],
                ['Cọc chờ xác nhận', formatVnd(paySummary.reportedDepositVnd ?? '0')],
                ['Thanh toán thêm đã xác nhận', formatVnd(paySummary.confirmedVnd)],
                ['Thanh toán thêm chờ xác nhận', formatVnd(paySummary.reportedVnd)],
                ['Còn lại chưa xác nhận', formatVnd(paySummary.outstandingVnd)],
              ])
              : h('p', { class: 'small muted' }, 'Sau khi hai bên đồng ý nghiệm thu, chủ ruộng có thể báo các khoản đã chuyển ngoài hệ thống tại đây.'),
            payments.length
              ? ui.list(payments.map((p) => h('div', { class: 'stack-sm' },
                h('div', { class: 'row row--between' },
                  h('strong', null, formatVnd(p.amountVnd)),
                  ui.badge(...(PAYMENT_STATUS_BADGE[p.status] || [p.status, 'outline']))),
                h('div', { class: 'small muted' }, `Khai báo lúc ${formatDateTime(p.createdAt)}${p.confirmedAt ? ` · Xác nhận lúc ${formatDateTime(p.confirmedAt)}` : ''}`),
                p.status === 'REPORTED' && !perms.blockedByDispute && perms.party === 'provider'
                  ? pButton({
                    label: 'Xác nhận đã nhận ngoài hệ thống',
                    icon: 'check',
                    kind: 'primary',
                    confirm: {
                      title: 'Xác nhận đã nhận khoản tiền này?',
                      text: `Chỉ xác nhận khi bạn đã thực sự nhận ${formatVnd(p.amountVnd)} bên ngoài hệ thống.`,
                      confirmLabel: 'Đã nhận đủ',
                    },
                    run: () => ctx.api.request('POST', `/api/payments/${p.id}/confirm`, { auth: true, body: {} }),
                    okText: 'Đã xác nhận nhận tiền',
                    onDone: () => ctx.rerender(),
                  })
                  : null)))
              : h('p', { class: 'muted' }, 'Chưa có khoản chuyển tiền nào được khai báo.')),
        })),
    acceptanceEvCard,
    bankCard);
}

/* ---------- P-08: Tuyển thợ ---------- */

// Điều khoản tin tuyển dùng chung cho P-08/H-10 (danh sách tin) và P-09/H-11 (chi tiết ứng viên).
function jobTermsText(j, includeMachine = true) {
  const wage = j.wageType ? (WAGE_TYPE_LABEL[j.wageType] || j.wageType) : 'Chưa nêu tiền công';
  const amount = j.wageAmountVnd ? ` · ${formatVnd(j.wageAmountVnd)}${WAGE_UNIT_LABEL[j.wageType] || ''}` : '';
  const hours = j.wageType === 'PER_SHIFT' && j.shiftHours ? ` · ${j.shiftHours} giờ/ca` : '';
  const machine = includeMachine && j.machineType ? ` · ${MACHINE_TYPE_LABEL[j.machineType] || j.machineType}` : '';
  return `${wage}${amount}${hours}${machine}`;
}

function jobSkillsText(j) {
  return (j.requiredSkills || []).length ? `Kỹ năng: ${j.requiredSkills.join(', ')}` : null;
}

// AC-OP-03 rows: schedule, task, wage with unit or negotiation, pay due, lodging and travel responsibility.
function jobTermRows(j, windowText) {
  return [
    ['Bên tuyển', j.posterRole === 'coop' ? 'Hợp tác xã' : 'Chủ máy'],
    ['Địa bàn', j.locality],
    ['Thời gian dự kiến', windowText],
    ['Nhiệm vụ', j.taskSummary || 'Chưa mô tả'],
    ['Kinh nghiệm yêu cầu', j.experienceRequirement || 'Chưa nêu'],
    ['Tiền công', j.wageType === 'NEGOTIABLE' ? 'Thỏa thuận, hai bên chốt khi nhận việc' : jobTermsText(j)],
    ['Hạn trả công', j.payDueAt ? formatDateTime(j.payDueAt) : 'Chưa nêu'],
    ['Ăn ở', j.lodgingResponsibility || 'Chưa nêu'],
    ['Đi lại', j.travelResponsibility || 'Chưa nêu'],
  ];
}

const hiringDateClock = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

function hiringDateTime(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const { day, month, year, hour, minute } = Object.fromEntries(hiringDateClock.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${day}/${month}/${year} ${hour}:${minute}`;
}

function hiringJobTerms(j) {
  return [
    ['Hình thức trả công', WAGE_TYPE_LABEL[j.wageType] || 'Chưa nêu'],
    ['Mức tiền công', j.wageType === 'NEGOTIABLE' ? 'Hai bên chốt khi nhận việc'
      : j.wageAmountVnd ? `${formatVnd(j.wageAmountVnd)}${WAGE_UNIT_LABEL[j.wageType] || ''}` : 'Chưa nêu'],
    j.wageType === 'PER_SHIFT' && j.shiftHours ? ['Số giờ mỗi ca', j.shiftHours] : null,
    ['Hạn trả công', j.payDueAt ? hiringDateTime(j.payDueAt) : 'Chưa nêu'],
    ['Kinh nghiệm yêu cầu', j.experienceRequirement || 'Chưa nêu'],
    ['Ăn ở', j.lodgingResponsibility || 'Chưa nêu'],
    ['Đi lại', j.travelResponsibility || 'Chưa nêu'],
    ['Nhiệm vụ', j.taskSummary || 'Chưa mô tả'],
    jobSkillsText(j) ? ['Kỹ năng', j.requiredSkills.join(', ')] : null,
    ['Loại máy', MACHINE_TYPE_LABEL[j.machineType] || j.machineType || 'Chưa nêu'],
    ['Bên tuyển', j.posterRole === 'coop' ? 'Hợp tác xã' : 'Chủ máy'],
  ];
}

function jobStateBadge(j) {
  return jobExpired(j) ? ['Hết hạn', 'warn'] : (JOB_STATUS_BADGE[j.status] || [j.status, 'outline']);
}

// AC-OP-10: expired and incomplete postings show state and reason, and nothing is rewritten retroactively.
function jobStateNotes(j, figma = false) {
  const missing = jobMissingTerms(j);
  return [
    jobExpired(j) ? ui.note({ tone: 'warn', text: figma
      ? `Tin không nhận ứng tuyển mới sau ${hiringDateTime(j.endAt)}. Tin chưa đóng, vẫn xem được lịch sử ứng tuyển.`
      : 'Tin đã quá ngày kết thúc nên không nhận ứng tuyển mới. Tin vẫn giữ nguyên để tra cứu lịch sử.' }) : null,
    missing.length ? ui.note({ tone: 'warn', text: `Tin thiếu thông tin bắt buộc: ${missing.join(', ')}. Tin đã đăng thì điều khoản không sửa được; hãy đóng tin và đăng tin mới đầy đủ.` }) : null,
  ];
}

function hiringPage(content, summary) {
  const head = content[0];
  head.querySelector('h1').tabIndex = -1;
  return h('div', { class: 'hiring-figma' },
    h('div', { class: 'hiring-content stack' }, content),
    h('footer', { class: 'hiring-footer' }, h('div', null, `AgriDispatch VN · ${summary}`)));
}

function hiringMetrics(rows) {
  return h('dl', { class: 'hiring-metrics' }, rows.map(([label, value]) => h('div', null,
    h('dt', null, label), h('dd', null, value))));
}

async function recruit(ctx) {
  const nav = hiringNav(ctx);
  const figma = ctx.code === 'H-10';
  const jobs = await loadMyJobs(ctx);
  const liveJobs = jobs.filter((j) => j.status === 'OPEN' && !jobExpired(j));

  const titleIn = ui.input({ name: 'title', maxlength: 120 });
  titleIn.placeholder = 'Ví dụ: Tuyển 2 thợ lái máy gặt vụ Đông Xuân';
  const localityIn = ui.input({ name: 'locality', maxlength: 200 });
  localityIn.placeholder = 'Ví dụ: Thoại Sơn, An Giang';
  const capIn = ui.input({ type: 'number', name: 'capacity', inputmode: 'numeric', min: 1, max: 100, step: 1, value: '1' });
  const startIn = ui.input({ type: 'datetime-local', name: 'startLocal' });
  const endIn = ui.input({ type: 'datetime-local', name: 'endLocal' });
  const wageTypeIn = ui.select({ name: 'wageType', options: [['', 'Chọn hình thức'], ['PER_HA', 'Theo ha'], ['PER_SHIFT', 'Theo ca'], ['NEGOTIABLE', 'Thỏa thuận']] });
  const wageAmountIn = ui.input({ type: 'number', name: 'wageAmountVnd', min: 1, step: 1, inputmode: 'numeric' });
  const machineTypeIn = ui.select({ name: 'machineType', options: [['', 'Chọn loại máy'], ['harvester', 'Máy gặt'], ['tractor', 'Máy kéo'], ['drone', 'Drone']] });
  const skillsIn = ui.input({ name: 'requiredSkills', maxlength: 1000, placeholder: 'Ví dụ: vận hành DC-70, sửa cầu' });
  const experienceIn = ui.input({ name: 'experienceRequirement', maxlength: 200, placeholder: 'Ví dụ: tối thiểu 2 vụ gặt lúa' });
  const shiftHoursIn = ui.input({ type: 'number', name: 'shiftHours', inputmode: 'numeric', min: 1, max: 24, step: 1, placeholder: '8' });
  const taskIn = ui.textarea({ name: 'taskSummary', rows: 3, maxlength: 1000, placeholder: 'Ví dụ: Gặt 1,2 ha lúa OM5451, ruộng khô, có bờ bao' });
  const payDueIn = ui.input({ type: 'datetime-local', name: 'payDueAtLocal' });
  const lodgingIn = ui.input({ name: 'lodgingResponsibility', maxlength: 200, placeholder: 'Ví dụ: Bên tuyển hỗ trợ chỗ ở tại xã' });
  const travelIn = ui.input({ name: 'travelResponsibility', maxlength: 200, placeholder: 'Ví dụ: Thợ tự túc đi lại trong bán kính 10 km' });
  const field = (o) => hiringField(figma, o);

  const createForm = apiForm({
    className: figma ? 'stack hiring-create' : 'provider-recruit-form stack',
    fields: [
      ui.note({ tone: 'info', text: 'Ứng tuyển chưa giữ chỗ. Chỉ khi bạn gửi đề nghị và thợ bấm nhận, một chỗ mới được tính.' }),
      field({ label: 'Tiêu đề tin tuyển', input: titleIn, required: true }),
      field({ label: 'Địa bàn làm việc', input: localityIn, required: true }),
      field({ label: 'Số lượng thợ cần tuyển', input: capIn, required: true }),
      field({ label: 'Bắt đầu dự kiến', input: startIn, required: true }),
      field({ label: 'Kết thúc dự kiến', input: endIn, required: true }),
      field({ label: 'Loại máy cần vận hành', input: machineTypeIn, required: true }),
      field({ label: 'Nhiệm vụ cụ thể', hint: 'Nêu thửa, diện tích, loại lúa và điều kiện ruộng. Tin đã đăng không sửa được.', input: taskIn, required: true }),
      field({ label: 'Hình thức trả công', hint: 'Chọn Thỏa thuận nếu chưa chốt mức tiền; không hiển thị mức giả định.', input: wageTypeIn, required: true }),
      ui.field({ label: 'Mức tiền công, đồng', hint: 'Bắt buộc khi trả theo ha hoặc theo ca. 1 ha = 10.000 m².', input: wageAmountIn }),
      ui.field({ label: 'Số giờ mỗi ca', hint: 'Bắt buộc khi trả theo ca, từ 1 đến 24 giờ.', input: shiftHoursIn }),
      field({ label: 'Hạn trả công', input: payDueIn, required: true }),
      field({ label: 'Kinh nghiệm yêu cầu', input: experienceIn, required: true }),
      field({ label: 'Ăn ở do bên nào chịu', input: lodgingIn, required: true }),
      field({ label: 'Đi lại do bên nào chịu', input: travelIn, required: true }),
      ui.field({ label: 'Kỹ năng cần có', hint: 'Không bắt buộc, phân cách bằng dấu phẩy.', input: skillsIn }),
      ui.note({ tone: 'info', text: 'Yêu cầu tuyển do bên tuyển tự khai, không phải xác nhận chứng chỉ.' }),
    ],
    submitLabel: 'Đăng tin tuyển thợ',
    submitKind: 'primary',
    async run(fd) {
      const check = validateJobForm({
        title: fd.get('title'),
        locality: fd.get('locality'),
        capacity: fd.get('capacity'),
        startLocal: fd.get('startLocal'),
        endLocal: fd.get('endLocal'),
      });
      if (!check.payload) throw new Error(Object.values(check.errors)[0]);
      const terms = validateJobTermsInput({
        taskSummary: fd.get('taskSummary'),
        experienceRequirement: fd.get('experienceRequirement'),
        shiftHours: fd.get('shiftHours'),
        lodgingResponsibility: fd.get('lodgingResponsibility'),
        travelResponsibility: fd.get('travelResponsibility'),
        payDueAtLocal: fd.get('payDueAtLocal'),
        wageType: String(fd.get('wageType') || ''),
        wageAmountVnd: fd.get('wageAmountVnd'),
        machineType: String(fd.get('machineType') || ''),
        requiredSkills: fd.get('requiredSkills'),
      });
      if (!terms.payload) throw new Error(Object.values(terms.errors)[0]);
      try {
        return await ctx.api.request('POST', '/api/jobs', { auth: true, body: { ...check.payload, ...terms.payload } });
      } catch (error) {
        throw withMappedRefusal(error);
      }
    },
    onDone() {
      ctx.toast('Đã đăng tin tuyển thợ', 'ok');
      ctx.rerender();
    },
  });
  const metrics = [
    ['Đang tuyển', liveJobs.length],
    ['Hết hạn', jobs.filter((j) => jobExpired(j)).length],
    ['Tổng ứng viên', jobs.reduce((s, j) => s + (Number(j.applicationCount) || 0), 0)],
    ['Đã nhận việc', jobs.reduce((s, j) => s + (Number(j.acceptedCount) || 0), 0)],
  ];
  const policy = ui.note({ tone: 'info', text: 'Tin chỉ được đăng khi đủ nhiệm vụ, tiền công kèm đơn vị, hạn trả công và bên chịu ăn ở, đi lại. Hết ngày kết thúc, tin tự hiện trạng thái hết hạn và không nhận ứng tuyển mới.' });
  const records = jobs.map((j) => h('div', { class: 'stack-sm' },
    h('div', { class: figma ? 'row hiring-record-head' : 'row row--between' },
      h('strong', null, j.title),
      ui.badge(...jobStateBadge(j))),
    h('div', { class: 'small muted' }, `${j.locality} · ${formatWindow(j.startAt, j.endAt)}`),
    figma ? ui.kv([
      ['Tiền công', jobTermsText(j, false)],
      ['Hạn trả công', j.payDueAt ? hiringDateTime(j.payDueAt) : 'Chưa nêu'],
      ['Ăn ở', j.lodgingResponsibility || 'Chưa nêu'],
      ['Đi lại', j.travelResponsibility || 'Chưa nêu'],
      ['Loại máy', MACHINE_TYPE_LABEL[j.machineType] || j.machineType || 'Chưa nêu'],
    ]) : [
      h('div', { class: 'small muted' }, jobTermsText(j)),
      h('div', { class: 'small muted' }, `Hạn trả công: ${j.payDueAt ? formatDateTime(j.payDueAt) : 'chưa nêu'} · Ăn ở: ${j.lodgingResponsibility || 'chưa nêu'} · Đi lại: ${j.travelResponsibility || 'chưa nêu'}`),
    ],
    h('div', { class: 'small muted' }, `Kinh nghiệm: ${j.experienceRequirement || 'chưa nêu'}`),
    j.taskSummary ? h('div', { class: 'small' }, `Nhiệm vụ: ${j.taskSummary}`) : null,
    jobSkillsText(j) ? h('div', { class: 'small muted' }, jobSkillsText(j)) : null,
    h('div', { class: figma ? 'small hiring-count' : 'small' }, `Đã nhận: ${j.acceptedCount}/${j.capacity} · Ứng viên: ${j.applicationCount}`),
    ...jobStateNotes(j, figma),
    h('div', { class: 'btn-row' },
      ui.button({ label: `Xem ứng viên (${j.applicationCount})`, size: 'sm', kind: 'primary', href: ctx.url(nav.role, nav.detail, { id: j.id }) }),
      j.status === 'OPEN'
        ? pButton({
          label: 'Đóng tin',
          size: 'sm',
          kind: 'secondary',
          confirm: {
            title: 'Đóng tin tuyển này?',
            text: 'Sau khi đóng tin, thợ sẽ không nộp thêm ứng tuyển và các đề nghị đang chờ không thể bấm nhận.',
            confirmLabel: 'Đóng tin',
          },
          run: () => ctx.api.request('POST', `/api/jobs/${j.id}/close`, { auth: true, body: {} }),
          okText: 'Đã đóng tin tuyển',
          onDone: () => ctx.rerender(),
        })
        : null)));
  const recordCard = ui.card({
    title: 'Tin tuyển của bạn',
    body: records.length
      ? (figma ? h('ul', { class: 'list hiring-jobs' }, records.map((record) => h('li', null, record))) : ui.list(records))
      : ui.empty({
        icon: 'megaphone',
        title: 'Chưa có tin tuyển thợ nào',
        text: figma ? 'Đăng tin đầu tiên ở khung bên cạnh để tìm thợ lái phù hợp khung giờ gói việc.' : 'Đăng tin đầu tiên để tìm thợ lái phù hợp khung giờ gói việc.',
      }),
  });
  if (ctx.code === 'P-08') {
    const list = h('section', { class: 'provider-jump', tabindex: '-1', 'aria-label': 'Tin tuyển của bạn' }, recordCard);
    const postCard = ui.card({ title: 'Đăng tin tuyển mới', body: createForm });
    const overview = h('aside', { class: 'stack' }, policy, providerMetrics(metrics));
    const split = h('div', { class: 'split provider-split' }, postCard, overview);
    const createLink = ui.button({ label: 'Tạo tin mới', icon: 'plus', kind: 'primary', onClick: () => titleIn.focus() });
    createLink.classList.add('provider-recruit__create');
    const page = providerPage('recruit',
      ui.screenHead({ title: 'Đăng tin tuyển thợ', sub: `${jobs.length} tin đã đăng`, actions: [
        createLink,
        ui.button({ label: 'Xem tin đã đăng', kind: 'secondary', onClick: () => list.focus() }),
        ui.button({ label: 'Thợ của tôi', icon: 'users', kind: 'secondary', href: ctx.url('chu-may', 'P-05') }),
      ] }), split, list);
    if (!ctx.stale()) onProviderBreakpoint(PROVIDER_MOBILE, (mobile) => {
      if (mobile) {
        placeProviderNode(overview, page, split);
        placeProviderNode(list, page, split);
      } else {
        placeProviderNode(overview, split);
        placeProviderNode(list, page);
      }
    });
    return page;
  }
  const content = [
    ui.screenHead({
      title: 'Tuyển thợ',
      sub: `${jobs.length} tin đã đăng · bên tuyển: ${nav.posterLabel}`,
      actions: nav.role === 'chu-may'
        ? [ui.button({ label: 'Thợ của tôi', icon: 'users', kind: 'secondary', href: ctx.url('chu-may', 'P-05') })]
        : [],
    }),
    figma ? [policy, hiringMetrics(metrics)] : [ui.summaryLine(metrics), policy],
    h('div', { class: figma ? 'hiring-rails' : 'split provider-split' },
      recordCard,
      h('aside', { class: 'provider-aside' },
        ui.card({
          title: 'Đăng tin tuyển mới',
          body: createForm,
        }))),
  ];
  return figma ? hiringPage(content, 'Tuyển thợ') : h('div', { class: 'stack' }, content);
}

function hiringField(figma, options) {
  if (figma && options.required) options.input.required = true;
  return ui.field(figma ? { ...options, requiredMark: true } : options);
}

/* ---------- P-09: Ứng viên và đề nghị ---------- */

// Employer side of the accepted offer: amend terms (both consents), start, complete, report the manual transfer, review.
// Shape follows GET /api/offers/:id; a pending amendment keeps the previous effective version in force.
function providerOfferJourney(ctx, offer, reviews, figma) {
  if (!offer || offer.status !== 'ACCEPTED') return null;
  const work = offer.work || {};
  const payment = work.payment || null;
  const terms = offer.terms || null;
  const values = terms?.values || {};
  const pending = Boolean(terms && !terms.effective);
  const wage = values.wageType === 'NEGOTIABLE'
    ? 'Thỏa thuận, hai bên chốt trực tiếp'
    : `${WAGE_TYPE_LABEL[values.wageType] || 'Chưa nêu'}${values.wageAmountVnd ? ` · ${formatVnd(values.wageAmountVnd)}${WAGE_UNIT_LABEL[values.wageType] || ''}` : ''}${values.wageType === 'PER_SHIFT' && values.shiftHours ? ` · ${values.shiftHours} giờ/ca` : ''}`;

  const termRows = [
    ['Điều khoản', terms ? `Bản ${terms.version}${terms.effective ? ' · hai bên đã đồng ý' : ' · chờ thợ xác nhận'}` : 'Chưa có bản điều khoản'],
    ['Tiền công', wage],
    ['Hạn trả công', values.payDueAt ? (figma ? hiringDateTime(values.payDueAt) : formatDateTime(values.payDueAt)) : 'Chưa nêu'],
    ['Nhiệm vụ', values.taskSummary || 'Chưa mô tả'],
    ['Kinh nghiệm yêu cầu', values.experienceRequirement || 'Chưa nêu'],
    ['Ăn ở', values.lodgingResponsibility || 'Chưa nêu'],
    ['Đi lại', values.travelResponsibility || 'Chưa nêu'],
  ];
  const workRows = [
    ['Bắt đầu', work.startedAt ? 'Cả hai đã xác nhận' : work.operatorStartedAt ? 'Thợ đã xác nhận, chờ bạn' : work.providerStartedAt ? 'Bạn đã xác nhận, chờ thợ' : 'Chưa bắt đầu'],
    ['Hoàn thành', work.completedAt ? `Đã ghi hoàn thành${work.completionNote ? `: ${work.completionNote}` : ''}`
        : figma && work.providerCompletedAt ? 'Bạn đã xác nhận, chờ thợ'
          : figma && work.operatorCompletedAt ? 'Thợ đã xác nhận, chờ bạn' : 'Chưa'],
    [figma ? 'Chuyển tiền ngoài hệ thống' : 'Tiền công', payment
        ? (payment.confirmedAt ? `Thợ đã xác nhận nhận ${formatVnd(payment.amountVnd)}` : `Đã báo chuyển ${formatVnd(payment.amountVnd)}, chờ thợ xác nhận`)
        : 'Chưa báo chuyển tiền'],
  ];
  const pendingNotice = !pending ? null : ui.note({ tone: 'warn', text: figma
    ? `Bản điều khoản ${terms.version} chờ thợ xác nhận.${work.startedAt ? '' : ' Chưa thể xác nhận bắt đầu cho đến khi đủ đồng thuận.'}`
    : `Bản điều khoản ${terms.version} chưa có hiệu lực cho tới khi thợ xác nhận. Chưa bắt đầu công việc được.` });
  // DTO returns only the latest values, so don't label proposed values as the earlier effective version.
  const termsSection = figma ? h('section', { class: 'stack-sm' },
    h('h4', null, 'Điều khoản hiệu lực'),
    pending ? h('p', { class: 'small' }, offer.termsEffectiveVersion
      ? `Bản ${offer.termsEffectiveVersion} vẫn có hiệu lực. Nội dung bên dưới là bản đề xuất.` : 'Chưa có bản điều khoản hiệu lực.') : null,
    pending ? h('h4', null, 'Điều khoản đề xuất') : null,
    ui.kv(termRows), pendingNotice) : null;
  const nodes = figma ? [termsSection, h('section', { class: 'stack-sm' }, h('h4', null, 'Tiến độ và tiền công'), ui.kv(workRows))]
    : [ui.kv([...termRows, ...workRows]), pendingNotice];

  if (!work.startedAt && !(figma && pending)) {
    nodes.push(pButton({
      label: 'Xác nhận bắt đầu công việc',
      icon: 'play',
      kind: 'secondary',
      run: () => ctx.api.request('POST', `/api/offers/${offer.id}/work/start`, { auth: true, body: {} }),
      okText: 'Đã xác nhận bắt đầu',
      onDone: () => ctx.rerender(),
    }));
  }

  if (work.startedAt && !work.completedAt) {
    const completeForm = apiForm({
      fields: [ui.field({ label: 'Ghi chú hoàn thành (không bắt buộc)', input: ui.textarea({ name: 'note', maxlength: MAX_TEXT }) })],
      submitLabel: 'Ghi hoàn thành công việc',
      submitKind: 'secondary',
      async run(fd) {
        const note = String(fd.get('note') || '').trim();
        try {
          return await ctx.api.request('POST', `/api/offers/${offer.id}/work/complete`, { auth: true, body: note ? { note } : {} });
        } catch (error) {
          throw withMappedRefusal(error);
        }
      },
      onDone() { ctx.toast('Đã ghi hoàn thành', 'ok'); ctx.rerender(); },
    });
    nodes.push(figma ? h('section', { class: 'stack-sm hiring-completion' }, h('h4', null, 'Hoàn thành công việc'), completeForm) : completeForm);
  }

  if (work.completedAt && !payment) {
    nodes.push(apiForm({
      fields: [
        ui.note({ tone: 'info', text: 'Chỉ ghi nhận khoản bạn đã chuyển ngoài ứng dụng. Nền tảng không giữ tiền và không đối soát ngân hàng; thợ xác nhận nhận tiền riêng.' }),
        ui.field({ label: 'Số tiền đã chuyển, đồng', input: ui.input({ name: 'amountVnd', inputmode: 'numeric', maxlength: 15, placeholder: 'Ví dụ: 1200000' }), required: true }),
      ],
      submitLabel: 'Báo đã chuyển tiền',
      submitKind: 'primary',
      async run(fd) {
        const amountVnd = String(fd.get('amountVnd') || '').trim();
        if (!/^[1-9][0-9]{0,14}$/.test(amountVnd)) throw new Error('Nhập số tiền là số nguyên dương, không có dấu phân cách.');
        try {
          return await ctx.api.request('POST', `/api/offers/${offer.id}/pay/report`, { auth: true, body: { amountVnd } });
        } catch (error) {
          throw withMappedRefusal(error);
        }
      },
      onDone() { ctx.toast('Đã báo chuyển tiền, chờ thợ xác nhận', 'ok'); ctx.rerender(); },
    }));
  }

  nodes.push(reviewsSection(ctx, offer, reviews, 'provider'));

  if (terms && !pending) {
    const field = (o) => hiringField(figma, o);
    const task = field({ label: 'Nhiệm vụ', hint: figma ? 'Tối đa 1.000 ký tự.' : null, input: ui.textarea({ name: 'taskSummary', rows: 3, maxlength: 1000, value: values.taskSummary || '' }), required: true });
    const experience = field({ label: 'Kinh nghiệm yêu cầu', hint: figma ? 'Tối đa 200 ký tự.' : null, input: ui.input({ name: 'experienceRequirement', maxlength: 200, value: values.experienceRequirement || '' }), required: true });
    const fixedWage = values.wageType === 'PER_HA' || values.wageType === 'PER_SHIFT';
    const amount = field({ label: figma && fixedWage ? `Mức tiền công (đ${WAGE_UNIT_LABEL[values.wageType]})` : 'Mức tiền công, đồng',
      hint: figma && fixedWage ? 'Nhập số nguyên dương.' : 'Để trống nếu trả theo thỏa thuận.',
      input: ui.input({ name: 'wageAmountVnd', type: 'number', min: 1, step: 1, inputmode: 'numeric', value: values.wageAmountVnd || '' }), required: figma && fixedWage });
    const hours = values.wageType === 'PER_SHIFT'
      ? field({ label: 'Số giờ mỗi ca', hint: figma ? 'Từ 1 đến 24 giờ.' : null,
        input: ui.input({ name: 'shiftHours', type: 'number', min: 1, max: 24, step: 1, inputmode: 'numeric', value: values.shiftHours || '' }), required: true })
      : null;
    const deadline = field({ label: 'Hạn trả công', hint: figma && values.payDueAt ? `Hạn đang hiệu lực: ${hiringDateTime(values.payDueAt)}.` : null,
      input: ui.input({ name: 'payDueAtLocal', type: 'datetime-local' }), required: true });
    const lodging = field({ label: 'Ăn ở do bên nào chịu', hint: figma ? 'Tối đa 200 ký tự.' : null, input: ui.input({ name: 'lodgingResponsibility', maxlength: 200, value: values.lodgingResponsibility || '' }), required: true });
    const travel = field({ label: 'Đi lại do bên nào chịu', hint: figma ? 'Tối đa 200 ký tự.' : null, input: ui.input({ name: 'travelResponsibility', maxlength: 200, value: values.travelResponsibility || '' }), required: true });
    const info = ui.note({ tone: 'info', text: figma
      ? 'Sau khi gửi, bản mới chờ thợ xác nhận. Bản đang có hiệu lực giữ nguyên cho tới khi cả hai bên xác nhận bản mới.'
      : 'Mỗi lần sửa tạo một bản điều khoản mới. Bản đang có hiệu lực vẫn giữ nguyên cho tới khi cả hai bên xác nhận bản mới.' });
    const editFields = figma ? [
      info,
      h('div', { class: 'hiring-field-group' }, task, experience),
      h('div', { class: 'hiring-field-group' },
        h('div', { class: 'hiring-pay-mode' },
          h('p', null, h('strong', null, 'Hình thức trả công: '), WAGE_TYPE_LABEL[values.wageType] || 'Chưa nêu'),
          h('p', { class: 'field__hint' }, 'Không đổi trong lần sửa này.')),
        amount, hours, deadline),
      h('div', { class: 'hiring-field-group' }, lodging, travel),
    ] : [info, task, amount, hours, experience, deadline, lodging, travel];
    nodes.push(h('details', { class: figma ? 'hiring-amend' : 'stack-sm' },
      h('summary', { class: 'small muted' }, 'Sửa điều khoản đã thỏa thuận (cần thợ xác nhận lại)'),
      apiForm({
        fields: editFields,
        className: figma ? 'stack hiring-amend-form' : 'stack',
        submitLabel: 'Gửi bản điều khoản mới',
        submitKind: figma ? 'primary' : 'secondary',
        async run(fd) {
          const terms2 = validateJobTermsInput({
            taskSummary: fd.get('taskSummary'),
            experienceRequirement: fd.get('experienceRequirement'),
            shiftHours: fd.get('shiftHours') ?? values.shiftHours,
            lodgingResponsibility: fd.get('lodgingResponsibility'),
            travelResponsibility: fd.get('travelResponsibility'),
            payDueAtLocal: fd.get('payDueAtLocal'),
            wageType: values.wageType,
            wageAmountVnd: fd.get('wageAmountVnd'),
            machineType: values.machineType,
            requiredSkills: (values.requiredSkills || []).join(', '),
          });
          if (!terms2.payload) throw new Error(Object.values(terms2.errors)[0]);
          const body = {
            taskSummary: terms2.payload.taskSummary,
            experienceRequirement: terms2.payload.experienceRequirement,
            shiftHours: terms2.payload.shiftHours,
            payDueAt: terms2.payload.payDueAt,
            lodgingResponsibility: terms2.payload.lodgingResponsibility,
            travelResponsibility: terms2.payload.travelResponsibility,
          };
          const amountRaw = String(fd.get('wageAmountVnd') || '').trim();
          if (amountRaw) body.wageAmountVnd = Number(amountRaw);
          try {
            return await ctx.api.request('POST', `/api/offers/${offer.id}/terms`, { auth: true, body });
          } catch (error) {
            throw withMappedRefusal(error);
          }
        },
        onDone() { ctx.toast('Đã gửi bản điều khoản mới, chờ thợ xác nhận', 'ok'); ctx.rerender(); },
      })));
  }

  return h('div', { class: figma ? 'hiring-journey stack' : 'stack-sm' }, nodes);
}

async function applicantsScreen(ctx) {
  const nav = hiringNav(ctx);
  const figma = ctx.code === 'H-11';
  if ((figma ? ctx.params.id : ctx.params.id !== undefined) && !isUuid(ctx.params.id)) {
    return ui.empty({
      icon: 'magnifying-glass',
      title: 'Không tìm thấy tin tuyển',
      text: 'Mã tin tuyển không hợp lệ.',
      action: ui.button({ label: 'Về Tuyển thợ', href: ctx.url(nav.role, nav.list) }),
    });
  }

  const notFound = () => ui.empty({
    icon: 'magnifying-glass',
    title: 'Tin tuyển không tồn tại hoặc không thuộc tài khoản này',
    action: ui.button({ label: 'Về Tuyển thợ', href: ctx.url(nav.role, nav.list) }),
  });
  const jobs = await loadMyJobs(ctx);
  const requestedId = ctx.params.id?.toLowerCase();
  const requestedJob = requestedId ? jobs.find((j) => j.id === requestedId) : null;
  if (!figma && requestedId && !requestedJob) return notFound();

  if (!jobs.length) {
    return ui.empty({
      icon: 'megaphone',
      title: 'Bạn chưa đăng tin tuyển thợ nào',
      text: 'Đăng tin tuyển thợ trước để xem danh sách ứng viên và gửi đề nghị.',
      action: ui.button({ label: 'Tới Tuyển thợ', kind: 'primary', href: ctx.url(nav.role, nav.list) }),
    });
  }

  const selectedJob = requestedJob || jobs.find((j) => j.applicationCount > 0) || jobs[0];

  const [applications, operatorRows] = await Promise.all([
    loadAllPages(async (offset, limit) => {
      const { data } = await ctx.api.request('GET', `/api/jobs/${selectedJob.id}/applications?limit=${limit}&offset=${offset}`, { auth: true });
      return data;
    }).catch((err) => {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }),
    // /api/dispatch/operators is provider-only; a coop poster lists applicants without private operator names.
    nav.role === 'chu-may' ? loadDispatchOperators(ctx) : [],
  ]);
  if (!applications) {
    if (!ctx.stale()) ui.clearToasts();
    return notFound();
  }
  const opNameById = new Map(operatorRows.map((o) => [o.id, o.name]));

  // Accepted offers carry the terms/work/payment state; load only those, one authorized read each.
  const offerById = new Map();
  const reviewsByOffer = new Map();
  for (const app of applications) {
    if (app.activeOffer?.status !== 'ACCEPTED') continue;
    try {
      const [offerRes, reviewRes] = await Promise.all([
        ctx.api.request('GET', `/api/offers/${app.activeOffer.id}`, { auth: true }),
        ctx.api.request('GET', `/api/offers/${app.activeOffer.id}/reviews`, { auth: true }),
      ]);
      offerById.set(app.activeOffer.id, offerRes.data?.offer ?? null);
      reviewsByOffer.set(app.activeOffer.id, Array.isArray(reviewRes.data?.items) ? reviewRes.data.items : []);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      offerById.set(app.activeOffer.id, null);
    }
  }
  if (ctx.stale()) return h('div');

  const jobSwitcher = jobs.length > 1
    ? ui.select({
      name: 'jobId',
      value: selectedJob.id,
      options: jobs.map((j) => [j.id, `${j.title} (${j.applicationCount} ứng viên)`]),
      on: { change(e) { ctx.go(ctx.url(nav.role, nav.detail, { id: e.target.value })); } },
    })
    : null;

  const provider = ctx.code === 'P-09';
  const records = applications.map((app) => {
    const statusKey = applicationStatusKey(app);
    const badgeSpec = APP_STATUS_BADGE[statusKey] || [statusKey, 'outline'];
    const offerBadge = app.activeOffer ? (OFFER_STATUS_BADGE[app.activeOffer.status] || [app.activeOffer.status, 'outline']) : null;
    const opName = opNameById.get(app.operatorId);
    const canOffer = applicationCanOffer(selectedJob, app);

    const recordHead = [
      h('div', { class: figma ? 'row hiring-record-head' : 'row row--between' },
        h('div', { class: 'stack-sm' },
          h('strong', null, opName || `Ứng viên ${shortId(app.operatorId)}`),
          figma ? null : h('span', { class: 'small muted mono' }, app.operatorId)),
        h('div', { class: 'row' },
          ui.badge(...badgeSpec),
          offerBadge && statusKey !== 'ACCEPTED' && !(figma && statusKey === 'OFFERED') ? ui.badge(...offerBadge) : null)),
      figma ? h('div', { class: 'small muted hiring-id' }, 'Mã ứng viên: ', h('span', { class: 'mono' }, app.operatorId)) : null,
      app.note ? h('p', { class: 'small' }, `Lời nhắn: ${app.note}`) : h('p', { class: 'small muted' }, 'Không có lời nhắn kèm theo.'),
      h('div', { class: 'small muted' }, `Ứng tuyển lúc ${formatDateTime(app.createdAt)}`),
      jobExpired(selectedJob) && canOffer
        ? ui.note({ tone: 'warn', text: 'Tin đã quá ngày kết thúc nên không nhận đơn ứng tuyển mới. Đơn đã có vẫn gửi đề nghị và xử lý tiếp được.' })
        : null,
      figma && app.activeOffer?.status === 'OFFERED'
        ? ui.note({ tone: 'info', text: 'Lịch chỉ khóa khi thợ chấp nhận đề nghị và tin tuyển còn chỗ.' }) : null];
    const offerAction = canOffer
        ? pButton({
          label: 'Gửi đề nghị nhận việc',
          icon: 'paper-plane-tilt',
          kind: 'primary',
          confirm: {
            title: 'Gửi đề nghị cho ứng viên này?',
            text: 'Lịch của thợ chỉ khóa khi thợ tự bấm chấp nhận đề nghị và tin tuyển còn chỗ.',
            confirmLabel: 'Gửi đề nghị',
          },
          run: () => ctx.api.request('POST', `/api/applications/${app.id}/offers`, { auth: true, body: {} }),
          okText: 'Đã gửi đề nghị nhận việc',
          onDone: () => ctx.rerender(),
        })
        : null;
    return h('div', { class: 'stack-sm' },
      provider ? h('div', { class: 'provider-applicant' }, h('div', { class: 'stack-sm' }, recordHead), offerAction) : [...recordHead, offerAction],
      providerOfferJourney(ctx, offerById.get(app.activeOffer?.id), reviewsByOffer.get(app.activeOffer?.id) || [], figma),
      statusKey === 'ACCEPTED' && nav.role === 'chu-may'
        ? ui.link('Thợ đã sẵn sàng, xem trong Thợ của tôi', ctx.url('chu-may', 'P-05'), 'caret-right')
        : null);
  });
  const metrics = [
    ['Trạng thái tin', jobStateBadge(selectedJob)[0]],
    ['Đã nhận việc', `${selectedJob.acceptedCount}/${selectedJob.capacity}`],
    ['Tổng ứng viên', applications.length],
  ];
  const empty = records.length ? null : ui.empty({
    icon: 'users',
    title: 'Chưa có ứng viên nào cho tin này',
    text: 'Khi thợ lái bấm ứng tuyển ở màn Tìm việc, hồ sơ sẽ hiện ở đây.',
  });
  const content = [
    ui.screenHead({
      title: 'Ứng viên và đề nghị',
      sub: selectedJob.title,
      actions: [
        ui.button({ label: 'Về Tuyển thợ', icon: 'arrow-left', kind: 'ghost', href: ctx.url(nav.role, nav.list) }),
        selectedJob.status === 'OPEN'
          ? pButton({
            label: 'Đóng tin',
            kind: 'secondary',
            confirm: {
              title: 'Đóng tin tuyển này?',
              text: 'Thợ chưa đồng ý đề nghị sẽ không thể nhận việc trên tin này nữa.',
              confirmLabel: 'Đóng tin',
            },
            run: () => ctx.api.request('POST', `/api/jobs/${selectedJob.id}/close`, { auth: true, body: {} }),
            okText: 'Đã đóng tin tuyển',
            onDone: () => ctx.rerender(),
          })
          : null,
      ].filter(Boolean),
    }),
  ];
  const switchField = jobSwitcher ? ui.field({ label: 'Chọn tin tuyển', input: jobSwitcher }) : null;
  if (provider) {
    const applicantList = records.length ? ui.list(records) : empty;
    if (records.length) applicantList.classList.add('provider-applicants__list');
    const candidates = ui.card({ title: `Ứng viên (${applications.length})`, body: applicantList });
    const terms = ui.card({
      title: 'Chi tiết tin tuyển',
      subtitle: `${selectedJob.locality} · ${formatWindow(selectedJob.startAt, selectedJob.endAt)}`,
      body: h('div', { class: 'stack-sm' },
        ui.kv(jobTermRows(selectedJob, formatWindow(selectedJob.startAt, selectedJob.endAt))),
        jobSkillsText(selectedJob) ? h('div', { class: 'small muted' }, jobSkillsText(selectedJob)) : null,
        ...jobStateNotes(selectedJob, false)),
    });
    const page = providerPage('applicants', content,
      ui.note({ tone: 'info', text: 'Gửi đề nghị không khóa lịch. Lịch chỉ khóa khi thợ chấp nhận và tin tuyển còn chỗ.' }),
      switchField, providerMetrics(metrics), candidates, terms);
    if (!ctx.stale()) onProviderBreakpoint(PROVIDER_MOBILE, (mobile) => {
      placeProviderNode(terms, page, mobile ? candidates : null);
    });
    return page;
  }
  content.push(
    switchField,
    figma ? hiringMetrics(metrics) : ui.summaryLine(metrics),
    ui.card({
      title: selectedJob.title,
      subtitle: `${selectedJob.locality} · ${formatWindow(selectedJob.startAt, selectedJob.endAt)}`,
      actions: ui.badge(...jobStateBadge(selectedJob)),
      body: h('div', { class: figma ? 'hiring-job-detail' : 'stack-sm' },
        ui.kv(figma ? hiringJobTerms(selectedJob) : jobTermRows(selectedJob, formatWindow(selectedJob.startAt, selectedJob.endAt))),
        !figma && jobSkillsText(selectedJob) ? h('div', { class: 'small muted' }, jobSkillsText(selectedJob)) : null,
        ...jobStateNotes(selectedJob, figma),
        figma ? h('section', { class: 'hiring-applicant-section' },
          h('h3', null, `Ứng viên (${applications.length})`),
          records.length ? h('ul', { class: 'list hiring-applications' }, records.map((record) => h('li', null, record))) : empty)
          : records.length ? ui.list(records) : empty),
    }),
  );
  return figma ? hiringPage(content, 'Ứng viên và đề nghị') : h('div', { class: 'stack' }, content);
}

/* ---------- P-10: Phản hồi khiếu nại ---------- */

async function disputeScreen(ctx) {
  if (ctx.params.id !== undefined && !isUuid(ctx.params.id)) {
    return ui.empty({
      icon: 'magnifying-glass',
      title: 'Không tìm thấy vụ khiếu nại',
      text: 'Mã khiếu nại không hợp lệ.',
      action: ui.button({ label: 'Về danh sách khiếu nại', href: ctx.url('chu-may', 'P-10') }),
    });
  }

  const disputes = await loadAllPages(async (offset, limit) => {
    const { data } = await ctx.api.request('GET', `/api/disputes?limit=${limit}&offset=${offset}`, { auth: true });
    return data;
  });

  if (!disputes.length) {
    return providerPage('dispute',
      ui.screenHead({ title: 'Phản hồi khiếu nại', sub: 'Chưa có vụ khiếu nại nào' }),
      ui.empty({
        icon: 'scales',
        title: 'Chưa có khiếu nại nào',
        text: 'Khi có khiếu nại liên quan đến đơn bạn nhận, hồ sơ sẽ hiện ở đây để phản hồi và xem phương án hòa giải.',
      }));
  }

  const requestedId = ctx.params.id ? ctx.params.id.toLowerCase() : null;
  const targetId = requestedId || disputes[0].id;

  let detailRes;
  let proposalsRes;
  try {
    [detailRes, proposalsRes] = await Promise.all([
      ctx.api.request('GET', `/api/disputes/${targetId}`, { auth: true }),
      ctx.api.request('GET', `/api/disputes/${targetId}/proposals`, { auth: true }),
    ]);
  } catch (err) {
    if (ctx.stale()) return h('div');
    if (err instanceof ApiError && err.status === 404) {
      ui.clearToasts();
      return ui.empty({
        icon: 'magnifying-glass',
        title: 'Không tìm thấy vụ khiếu nại',
        action: ui.button({ label: 'Về danh sách khiếu nại', href: ctx.url('chu-may', 'P-10') }),
      });
    }
    throw err;
  }
  if (ctx.stale()) return h('div');

  const dispute = detailRes.data?.dispute;
  const events = Array.isArray(detailRes.data?.events) ? detailRes.data.events : [];
  const proposals = Array.isArray(proposalsRes.data?.proposals) ? proposalsRes.data.proposals : [];
  const disputeEvCard = await disputeEvidenceCard(ctx, dispute.id, {
    title: 'Chứng cứ hình ảnh',
  });
  if (ctx.stale()) return h('div');

  const acts = disputeActions(ctx.user.id, dispute);
  const latestProposal = proposals.length ? proposals[proposals.length - 1] : null;
  const canConsentLatest = disputeCanConsentProposal(ctx.user.id, dispute, latestProposal);

  const responseInput = ui.voiceField({
    name: 'text',
    rows: 3,
    maxlength: MAX_LONG_TEXT,
    label: 'Nội dung phản hồi',
    hint: 'Từ 1 đến 2000 ký tự.',
  });

  const respondForm = acts.respond
    ? apiForm({
      fields: [responseInput],
      submitLabel: 'Gửi phản hồi',
      submitKind: 'primary',
      async run(fd) {
        const text = String(fd.get('text') || '').trim();
        if ([...text].length < 1 || [...text].length > MAX_LONG_TEXT) {
          throw new Error('Nhập nội dung phản hồi từ 1 đến 2000 ký tự.');
        }
        try {
          return await ctx.api.request('POST', `/api/disputes/${dispute.id}/responses`, {
            auth: true,
            body: { text },
          });
        } catch (error) {
          throw withMappedRefusal(error);
        }
      },
      onDone() {
        ctx.toast('Đã gửi phản hồi khiếu nại', 'ok');
        ctx.rerender();
      },
    })
    : null;

  const response = respondForm ? ui.section('Phản hồi của chủ máy', respondForm) : null;
  const inline = h('div', { class: 'provider-dispute__response' }, response);
  const afterEvidence = h('div', { class: 'provider-dispute__response' });
  if (!ctx.stale()) onProviderBreakpoint(PROVIDER_MOBILE, (mobile) => {
    placeProviderNode(response, mobile ? afterEvidence : inline);
  });

  return providerPage('dispute',
    ui.screenHead({
      title: 'Phản hồi khiếu nại',
      sub: `${disputes.length} vụ liên quan`,
    }),
    h('div', { class: 'split provider-split' },
      h('div', { class: 'stack' },
        ui.card({
          title: `Hồ sơ ${DISPUTE_REASON_LABEL[dispute.reason] || dispute.reason}`,
          subtitle: `Đơn ${shortId(dispute.bookingId)}`,
          actions: ui.badge(...(DISPUTE_STATUS_BADGE[dispute.status] || [dispute.status, 'outline'])),
          body: h('div', { class: 'stack' },
            ui.kv([
              ['Mã khiếu nại', h('span', { class: 'small mono' }, dispute.id)],
              ['Đơn liên quan', ui.link(`Đơn ${shortId(dispute.bookingId)}`, ctx.url('chu-may', 'P-07', { id: dispute.bookingId }), 'caret-right')],
              ['Vai trò của bạn', ctx.user.id === dispute.respondentId ? 'Bên bị khiếu nại' : (ctx.user.id === dispute.claimantId ? 'Bên gửi khiếu nại' : 'Bên liên quan')],
              ['Hòa giải viên', dispute.mediatorId ? `Đã chỉ định (${shortId(dispute.mediatorId)})` : 'Chưa chỉ định'],
              dispute.closureReason ? ['Lý do đóng', dispute.closureReason] : null,
            ]),
            dispute.status === 'CLOSED_UNRESOLVED'
              ? ui.note({ tone: 'warn', text: 'Vụ việc đóng chưa giải quyết; nghiệm thu và ghi nhận chuyển tiền của đơn này vẫn đang khóa.' })
              : null,
            inline,
            ui.section('Diễn biến khiếu nại',
              events.length
                ? ui.timeline(events.map((ev) => ({
                  done: ev.type !== 'DISPUTE_OPENED',
                  now: ev.type === 'DISPUTE_OPENED',
                  title: DISPUTE_EVENT_LABEL[ev.type] || ev.type,
                  meta: [ev.data?.details || ev.data?.text || ev.data?.reason, formatDateTime(ev.createdAt)].filter(Boolean).join(' · '),
                })))
                : h('p', { class: 'muted' }, 'Chưa có diễn biến nào.'))),
        })),
      h('aside', { class: 'stack' },
        disputeEvCard,
        afterEvidence,
        ui.card({
          title: 'Phương án hòa giải',
          body: h('div', { class: 'stack' },
            proposals.length
              ? proposals.map((p) => h('div', { class: 'provider-box stack-sm' },
                h('div', { class: 'row row--between' },
                  h('strong', null, `Phương án v${p.version}`),
                  h('span', { class: 'small muted' }, `${(p.consents || []).length}/2 bên đồng ý`)),
                h('p', null, p.text),
                h('div', { class: 'small muted' }, `Đưa ra lúc ${formatDateTime(p.createdAt)}`)))
              : h('p', { class: 'muted' }, 'Chưa có phương án hòa giải nào từ hòa giải viên.'),
            canConsentLatest && latestProposal
              ? pButton({
                label: `Đồng ý phương án v${latestProposal.version}`,
                icon: 'check',
                kind: 'primary',
                size: 'lg',
                block: true,
                confirm: {
                  title: `Đồng ý phương án hòa giải v${latestProposal.version}?`,
                  text: 'Khi cả hai bên đồng ý, vụ khiếu nại chuyển sang Đã hòa giải.',
                  confirmLabel: 'Đồng ý phương án',
                },
                run: () => ctx.api.request('POST', `/api/disputes/${dispute.id}/proposals/${latestProposal.version}/consent`, { auth: true, body: {} }),
                okText: 'Đã đồng ý phương án hòa giải',
                onDone: () => ctx.rerender(),
              })
              : null),
        }))),
    ui.card({
        title: 'Danh sách khiếu nại',
        body: ui.table({
          caption: 'Các vụ khiếu nại liên quan',
          rows: disputes,
          cols: [
            {
              label: 'Vụ / Lý do',
              render: (d) => h('div', { class: 'stack-sm' },
                h('span', { class: d.id === dispute.id ? 'provider-strong provider-cur' : 'provider-strong' }, DISPUTE_REASON_LABEL[d.reason] || d.reason),
                h('span', { class: 'small muted mono' }, `Đơn ${shortId(d.bookingId)}`)),
            },
            {
              label: 'Trạng thái',
              render: (d) => ui.badge(...(DISPUTE_STATUS_BADGE[d.status] || [d.status, 'outline'])),
            },
            {
              label: 'Tạo lúc',
              render: (d) => h('span', { class: 'small muted' }, formatDateTime(d.createdAt)),
            },
            {
              label: 'Thao tác',
              render: (d) => ui.button({
                label: d.id === dispute.id ? 'Đang xem' : 'Mở',
                size: 'sm',
                kind: d.id === dispute.id ? 'primary' : 'secondary',
                href: ctx.url('chu-may', 'P-10', { id: d.id }),
              }),
            },
          ],
        }),
      }));
}

// Owner decision: both sides must independently record completion before reviews unlock.
// Receipt of money is displayed separately and never gates a review. Until the server exposes the two split
// markers (`providerCompletedAt` / `operatorCompletedAt`), the single `completedAt` marker is read as both.
export function completionState(work) {
  if (!work) return { providerDone: false, operatorDone: false, started: false };
  const started = Boolean(work.startedAt);
  const hasSplit = Object.hasOwn(work, 'providerCompletedAt') || Object.hasOwn(work, 'operatorCompletedAt');
  const providerDone = hasSplit ? Boolean(work.providerCompletedAt) : Boolean(work.completedAt);
  const operatorDone = hasSplit ? Boolean(work.operatorCompletedAt) : Boolean(work.completedAt);
  return { providerDone, operatorDone, started };
}

export function reviewsUnlocked(work) {
  const state = completionState(work);
  return state.providerDone && state.operatorDone;
}

// One card per offer, reused by the employer and the worker screen: lists both participants' reviews from the
// single GET /api/offers/:id/reviews response already loaded, and offers the caller's own form once.
export function reviewsSection(ctx, offer, reviews, party) {
  if (!offer || !reviewsUnlocked(offer.work)) return null;
  const rows = Array.isArray(reviews) ? reviews : [];
  const mine = rows.find((row) => row.authorParty === party);
  const list = rows.length
    ? ui.list(rows.map((row) => h('div', { class: 'stack-sm' },
      h('strong', null, `${row.authorParty === 'provider' ? 'Bên tuyển' : 'Thợ lái'} đánh giá ${row.rating}/5`),
      row.comment ? h('p', { class: 'small' }, row.comment) : null)))
    : h('p', { class: 'small muted' }, 'Chưa bên nào gửi đánh giá.');
  return ui.card({
    title: 'Đánh giá hai chiều',
    subtitle: 'Mở sau khi cả hai bên xác nhận hoàn thành công việc. Tình trạng nhận tiền hiển thị riêng ở mục tiền công; điểm thấp không tự động trừ tiền hay phạt.',
    body: h('div', { class: 'stack-sm' },
      list,
      mine
        ? ui.note({ tone: 'info', text: `Bạn đã đánh giá ${mine.rating}/5.` })
        : apiForm({
          fields: [
            ui.field({ label: party === 'provider' ? 'Điểm cho thợ' : 'Điểm cho bên tuyển', input: ui.select({ name: 'rating', options: [['5', '5 - Rất tốt'], ['4', '4 - Tốt'], ['3', '3 - Bình thường'], ['2', '2 - Chưa tốt'], ['1', '1 - Kém']] }) }),
            ui.field({ label: 'Nhận xét (không bắt buộc)', input: ui.textarea({ name: 'comment', maxlength: 1000 }) }),
          ],
          submitLabel: 'Gửi đánh giá',
          submitKind: 'secondary',
          async run(fd) {
            const comment = String(fd.get('comment') || '').trim();
            try {
              return await ctx.api.request('POST', `/api/offers/${offer.id}/reviews`, { auth: true, body: { rating: Number(fd.get('rating')), ...(comment ? { comment } : {}) } });
            } catch (error) {
              throw withMappedRefusal(error);
            }
          },
          onDone() { ctx.toast('Đã gửi đánh giá', 'ok'); ctx.rerender(); },
        })),
  });
}

// The coop hiring screens (H-10/H-11) in coop.js reuse these two renderers so one workspace serves both posters.
export { recruit, applicantsScreen };

export const screens = [
  { code: 'P-01', title: 'Bảng tin gói việc', render: feed },
  { code: 'P-02', title: 'Chi tiết gói việc', render: packageDetail },
  { code: 'P-03', title: 'Nhận gói việc', render: claim },
  { code: 'P-04', title: 'Đội máy', render: fleet },
  { code: 'P-05', title: 'Thợ của tôi', render: operatorsScreen },
  { code: 'P-06', title: 'Ca máy', render: shiftsScreen },
  { code: 'P-07', title: 'Nghiệm thu và tiền', render: money },
  { code: 'P-08', title: 'Tuyển thợ', render: recruit },
  { code: 'P-09', title: 'Ứng viên và đề nghị', render: applicantsScreen },
  { code: 'P-10', title: 'Phản hồi khiếu nại', render: disputeScreen },
];
