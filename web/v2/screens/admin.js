// Màn quản trị nền tảng A-01 (Duyệt hồ sơ) và A-03 (Trọng tài) trên API thật.
// Chỉ hiển thị dữ liệu và quyền từ máy chủ; nền tảng không giữ hay chuyển tiền.
import { ApiError } from '../../api.js';
import { ui } from '../kit/ui.js';
import { apiButton, apiForm, errorText } from '../app/actions.js';
import { url } from '../app/routes.js';
import { renderServiceManagement } from './service-management.js';

const h = ui.h;
const PAGE = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

// A-04 vùng đọc: nhãn và đơn vị lấy từ chính khóa của server/src/platform-controls.js
// (PLATFORM_PARAMETER_DEFAULTS), không đặt thêm ngữ nghĩa nghiệp vụ. Khóa lạ giữ nguyên
// khóa gốc và giá trị gốc để không mất dữ liệu. Ô JSON nhập vẫn giữ số thô.
const PARAM_READ = {
  clusterMinHa: ['Diện tích gom tối thiểu', 'ha'],
  clusterTargetHa: ['Diện tích gom mục tiêu', 'ha'],
  clusterMaxHa: ['Diện tích gom tối đa', 'ha'],
  droneMinHa: ['Diện tích tối thiểu cho drone', 'ha'],
  radiusM: ['Bán kính gom', 'm'],
  dtDays: ['Chênh lệch ngày chín tối đa', 'ngày'],
  tier1Km: ['Bán kính vòng 1', 'km'],
  tier2Km: ['Bán kính vòng 2', 'km'],
  round1Hours: ['Thời gian vòng 1', 'giờ'],
  basePerHa: ['Giá cơ bản', 'đ/ha'],
  muddyPerHa: ['Phụ phí ruộng lầy', 'đ/ha'],
  lodgedPerHa: ['Phụ phí lúa đổ', 'đ/ha'],
  lodgedThresholdPct: ['Ngưỡng lúa đổ', '%'],
  dieselBase: ['Giá dầu cơ sở', 'đ/lít'],
  dieselNow: ['Giá dầu hiện tại', 'đ/lít'],
  dieselLitersPerHa: ['Dầu tiêu thụ', 'lít/ha'],
  depositPct: ['Tỷ lệ đặt cọc', '%'],
  depositHours: ['Hạn đặt cọc', 'giờ'],
  disputeHours: ['Hạn khiếu nại', 'giờ'],
  platformFeePct: ['Phí nền tảng (giả định)', '%'],
  hubCommissionPct: ['Hoa hồng HTX (giả định)', '%'],
};

// Phản hồi tại ô nhập; máy chủ vẫn quyết định giá trị hợp lệ (platform-controls.js).
const PARAM_LIMITS = {
  clusterMinHa: [0.1, 10000], clusterTargetHa: [0.1, 10000], clusterMaxHa: [0.1, 10000],
  droneMinHa: [0.1, 10000], radiusM: [1, 100000], dtDays: [0, 365], tier1Km: [0, 1000], tier2Km: [0, 1000],
  round1Hours: [0, 168], basePerHa: [0, 100000000], muddyPerHa: [0, 100000000], lodgedPerHa: [0, 100000000],
  lodgedThresholdPct: [0, 100], dieselBase: [0, 1000000], dieselNow: [0, 1000000], dieselLitersPerHa: [0, 1000],
  depositPct: [0, 100], depositHours: [0, 720], disputeHours: [0, 720], platformFeePct: [0, 100], hubCommissionPct: [0, 100],
};

// Số vi-VN theo đúng số chữ số thập phân của giá trị gốc; giá trị không phải số giữ nguyên chuỗi.
export function paramReadText(key, value) {
  const meta = Object.hasOwn(PARAM_READ, key) ? PARAM_READ[key] : null;
  const raw = String(value);
  const decimals = raw.split('.')[1]?.length || 0;
  return {
    label: meta ? meta[0] : key,
    unit: meta ? meta[1] : '',
    num: typeof value === 'number' && Number.isFinite(value) && !raw.includes('e') ? ui.fmt.num(value, decimals) : raw,
  };
}

export function paramReadRow(key, value) {
  const read = paramReadText(key, value);
  return [
    read.unit ? h('span', { title: key }, read.label) : key,
    h('span', { class: 'param-read__value' }, read.num, read.unit ? h('span', { class: 'small muted' }, ` ${read.unit}`) : null),
  ];
}

const ROLE_LABEL = {
  farmer: 'Nông dân',
  provider: 'Chủ máy',
  operator: 'Thợ lái',
  coop: 'HTX điều phối',
  admin: 'Quản trị nền tảng',
};
const ROLE_ICON = {
  farmer: 'plant',
  provider: 'tractor',
  operator: 'identification-card',
  coop: 'buildings',
  admin: 'shield-check',
};
const REQUEST_STATUS = {
  PENDING: ['Chờ duyệt', 'idle'],
  APPROVED: ['Đã duyệt', 'ok'],
  REJECTED: ['Từ chối', 'error'],
};
const DISPUTE_REASONS = {
  AREA_MISMATCH: 'Diện tích không khớp',
  QUALITY: 'Chất lượng công việc',
  NO_SHOW: 'Không có mặt',
  PAYMENT: 'Thanh toán',
  OTHER: 'Lý do khác',
};
const DISPUTE_STATUS = {
  OPEN: ['Đang mở', 'warn'],
  RESOLVED: ['Đã giải quyết', 'ok'],
  CLOSED_UNRESOLVED: ['Đóng chưa giải quyết', 'error'],
  CLOSED: ['Đã đóng', 'muted'],
};
const CASE_EVENTS = {
  DISPUTE_OPENED: 'Mở khiếu nại',
  RESPONSE_ADDED: 'Phản hồi',
  MEDIATOR_ASSIGNED: 'Gán người hòa giải',
  MEDIATION_ESCALATED: 'Chuyển cấp lên Quản trị độc lập',
};
const PROPOSAL_EVENTS = {
  PROPOSED: 'Đề xuất phương án',
  CONSENTED: 'Đồng ý phương án',
  RESOLVED: 'Hai bên đồng ý phương án',
  CLOSED_UNRESOLVED: 'Đóng chưa giải quyết',
};
const EVIDENCE_TYPES = { 'image/jpeg': 'JPEG', 'image/png': 'PNG' };

const MEDIATION_LEVEL_LABELS = {
  HTX: 'Cấp HTX (sơ cấp)',
  ADMIN: 'Cấp Quản trị độc lập',
};

const MEDIATION_LEVEL_BADGE = {
  HTX: ['Cấp HTX', 'info'],
  ADMIN: ['Cấp Quản trị', 'warn'],
};

const CONFLICT_TYPE_LABELS = {
  PARTY_REQUEST: 'Yêu cầu chuyển cấp từ bên liên quan',
  AFFILIATION_CONFLICT: 'Có quan hệ gia đình, làm ăn hoặc thân quen với HTX',
  PARTY_CONFLICT: 'HTX là bên liên quan trực tiếp trong đơn',
  ROLE_OVERLAP: 'HTX kiêm nhiệm chủ máy hoặc thợ lái',
  MACHINE_CONFLICT: 'HTX có sở hữu máy móc liên quan',
  RECUSAL_REQUEST: 'Người hòa giải tự rút',
};

const REFUSALS = {
  SELF_APPROVAL_FORBIDDEN: 'Bạn không thể tự duyệt hoặc tự từ chối yêu cầu của chính mình.',
  REQUEST_DECIDED: 'Yêu cầu này đã được quyết định trước đó. Tải lại danh sách để xem trạng thái mới.',
  RECUSAL_REQUIRED: 'Bạn có liên quan đến vụ việc nên không thể hòa giải hoặc gán người hòa giải.',
  PARTY_CONFLICT: 'Không thể chọn người này làm người hòa giải vì có liên quan đến vụ việc.',
  INVALID_MEDIATOR: 'Người được chọn không đủ điều kiện làm người hòa giải.',
  DISPUTE_NOT_OPEN: 'Vụ việc đã đóng. Tải lại để xem trạng thái mới.',
  STATE_CHANGED: 'Dữ liệu vừa thay đổi do thao tác khác. Tải lại trước khi thử lại.',
  STALE_VERSION: 'Phương án đã có phiên bản mới. Tải lại để xem phiên bản mới nhất.',
  MEDIATOR_CHANGED: 'Người hòa giải đã thay đổi. Tải lại trước khi thao tác.',
  VALIDATION_FAILED: 'Nội dung chưa hợp lệ. Kiểm tra độ dài và thông tin rồi thử lại.',
  INVALID_REQUEST: 'Lý do hoặc dữ liệu chưa hợp lệ (tối đa 500 ký tự, không chứa ký tự điều khiển).',
  INVALID_ID: 'Mã hồ sơ hoặc vụ việc không hợp lệ.',
  NOT_FOUND: 'Không tìm thấy mục này hoặc bạn không có quyền xem.',
  THUMBNAIL_PENDING: 'Ảnh thu nhỏ đang được chuẩn bị. Thử lại sau.',
  CONTENT_UNAVAILABLE: 'Không tải được ảnh gốc lúc này. Thử lại sau.',
  STORAGE_UNAVAILABLE: 'Kho lưu trữ ảnh chưa sẵn sàng. Thử lại sau.',
  ESCALATION_REQUIRED: 'Vụ việc đang ở cấp hòa giải HTX. Cần lập biên bản chuyển cấp lên Quản trị trước khi gán người hòa giải độc lập.',
  ALREADY_ESCALATED: 'Vụ việc đã được chuyển cấp lên Quản trị trước đó. Tải lại để xem trạng thái mới.',
  ESCALATED_TO_ADMIN: 'Vụ việc đã chuyển lên cấp Quản trị, không thể thao tác ở cấp HTX.',
  ROLE_OVERLAP: 'Tài khoản có vai trò kiêm nhiệm xung đột lợi ích với vụ việc này.',
  MACHINE_CONFLICT: 'Tài khoản có sở hữu máy móc liên quan đến đơn này.',
  HTX_NOT_RELATED: 'HTX không phụ trách đơn này.',
  REPORT_NOT_REVIEWABLE_OR_CONFLICT: 'Báo cáo này đã được xử lý trước đó hoặc bạn có liên quan đến tin tuyển/báo cáo.',
  JOB_NOT_OPEN: 'Tin tuyển này đã đóng trước đó.',
  REPORTER_NOT_ALLOWED: 'Tài khoản này không được phép thực hiện thao tác báo cáo tin tuyển.',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const isInstant = (v) => typeof v === 'string' && INSTANT.test(v) && Number.isFinite(Date.parse(v));
const nullable = (v, fn) => v === null || fn(v);
const shortId = (id) => (typeof id === 'string' ? id.slice(0, 8) : '');
const fmtTime = (iso) => ui.fmt.dateTime(Date.parse(iso));
const badResponse = () => new ApiError(502, 'BAD_RESPONSE');

function parseOffset(value) {
  const n = Number.parseInt(value || '0', 10);
  if (!Number.isSafeInteger(n) || n < 0) return 0;
  return Math.min(10000, n);
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} MB`;
}

// ---- Pure helpers (exported for unit checks) ----

export function refusalText(code) {
  return typeof code === 'string' && Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : null;
}

function apiRefusalMessage(error) {
  if (error instanceof ApiError) {
    const known = refusalText(error.code);
    if (known) return known;
  }
  return errorText(error);
}

export function reasonInput(value) {
  if (typeof value !== 'string') return { error: 'Nhập lý do từ chối.', payload: null };
  const reason = value.trim();
  const len = [...reason].length;
  if (len < 1) return { error: 'Nhập lý do từ chối.', payload: null };
  if (len > 500) return { error: 'Lý do từ chối tối đa 500 ký tự.', payload: null };
  if (/\p{Cc}/u.test(reason)) return { error: 'Lý do không được chứa ký tự điều khiển.', payload: null };
  return { error: null, payload: { reason } };
}

function bounded2000(value, emptyMsg) {
  if (typeof value !== 'string') return { error: emptyMsg, text: null };
  const text = value.trim();
  const len = [...text].length;
  if (len < 1) return { error: emptyMsg, text: null };
  if (len > 2000) return { error: 'Nội dung tối đa 2000 ký tự.', text: null };
  return { error: null, text };
}

export function proposalInput(value) {
  const { error, text } = bounded2000(value, 'Nhập nội dung phương án trước khi gửi.');
  return { error, payload: text === null ? null : { text } };
}

export function closeInput(value) {
  const { error, text } = bounded2000(value, 'Nhập lý do đóng chưa giải quyết.');
  return { error, payload: text === null ? null : { reason: text } };
}

export function escalationInput({ reason, conflictType } = {}) {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  const len = [...trimmed].length;
  if (len < 1) return { error: 'Nhập lý do chuyển cấp lên Quản trị.', payload: null };
  if (len > 2000) return { error: 'Lý do chuyển cấp tối đa 2000 ký tự.', payload: null };
  if (conflictType !== undefined && conflictType !== null && conflictType !== '') {
    if (typeof conflictType !== 'string' || !Object.hasOwn(CONFLICT_TYPE_LABELS, conflictType)) {
      return { error: 'Loại lý do chuyển cấp không hợp lệ.', payload: null };
    }
    return { error: null, payload: { reason: trimmed, conflictType } };
  }
  return { error: null, payload: { reason: trimmed } };
}

export function canAssignMediator(actor, dispute) {
  if (!isObj(actor) || !isObj(dispute) || dispute.status !== 'OPEN') return false;
  if (!Array.isArray(actor.roles) || !actor.roles.includes('admin')) return false;
  return actor.id !== dispute.claimantId && actor.id !== dispute.respondentId;
}

export function canMediate(actor, dispute) {
  if (!isObj(actor) || !isObj(dispute) || dispute.status !== 'OPEN') return false;
  if (!Array.isArray(actor.roles) || !actor.roles.includes('admin')) return false;
  return actor.id === dispute.mediatorId;
}

export function disputeRoleOf(actor, dispute) {
  if (actor?.id === dispute?.claimantId) return 'claimant';
  if (actor?.id === dispute?.respondentId) return 'respondent';
  if (actor?.id === dispute?.mediatorId) return 'mediator';
  return 'reviewer';
}

export function consentLines(dispute, latestProposal) {
  if (!isObj(dispute) || !isObj(latestProposal) || !Array.isArray(latestProposal.consents)) return null;
  const byActor = new Map(latestProposal.consents.map((c) => [c.actorId, c.at]));
  return [
    { label: 'Bên khiếu nại', actorId: dispute.claimantId, done: byActor.has(dispute.claimantId), at: byActor.get(dispute.claimantId) || null },
    { label: 'Bên bị khiếu nại', actorId: dispute.respondentId, done: byActor.has(dispute.respondentId), at: byActor.get(dispute.respondentId) || null },
  ];
}

const validRoleRequest = (r) => isObj(r) && isUuid(r.id) && isUuid(r.userId)
  && typeof r.userName === 'string' && r.userName.trim() !== ''
  && typeof r.role === 'string' && Object.hasOwn(REQUEST_STATUS, r.status)
  && isInstant(r.createdAt) && nullable(r.decidedAt, isInstant)
  && nullable(r.decisionReason, (v) => typeof v === 'string') && typeof r.canDecide === 'boolean';

export function queuePage(data, expectedOffset) {
  if (!isObj(data) || !Array.isArray(data.items) || data.limit !== PAGE || data.offset !== expectedOffset) return null;
  if (!data.items.every(validRoleRequest)) return null;
  return { items: data.items, limit: data.limit, offset: data.offset };
}

const validReviewItem = (r) => isObj(r) && isUuid(r.id) && isUuid(r.bookingId)
  && Object.hasOwn(DISPUTE_REASONS, r.reason) && Object.hasOwn(DISPUTE_STATUS, r.status);

export function reviewPage(data, expectedOffset) {
  if (!isObj(data) || !Array.isArray(data.items) || data.limit !== PAGE || data.offset !== expectedOffset) return null;
  if (!data.items.every(validReviewItem)) return null;
  return { items: data.items, limit: data.limit, offset: data.offset };
}

const validDispute = (d) => isObj(d) && isUuid(d.id) && isUuid(d.bookingId)
  && isUuid(d.claimantId) && isUuid(d.respondentId)
  && Object.hasOwn(DISPUTE_REASONS, d.reason) && Object.hasOwn(DISPUTE_STATUS, d.status)
  && nullable(d.mediatorId, isUuid) && isInstant(d.createdAt);

export function disputeListPage(data, expectedOffset) {
  if (!isObj(data) || !Array.isArray(data.items) || data.limit !== PAGE || data.offset !== expectedOffset) return null;
  if (!data.items.every(validDispute)) return null;
  return { items: data.items, limit: data.limit, offset: data.offset };
}

const validCaseEvent = (e) => isObj(e) && Number.isSafeInteger(e.sequence)
  && Object.hasOwn(CASE_EVENTS, e.type) && isUuid(e.actorId) && isObj(e.data) && isInstant(e.createdAt);

function parseDetail(data, expectedId) {
  if (!isObj(data) || !validDispute(data.dispute) || data.dispute.id !== expectedId) return null;
  if (!Array.isArray(data.events) || !data.events.every(validCaseEvent)) return null;
  const escalations = Array.isArray(data.escalations) ? data.escalations : [];
  return { dispute: data.dispute, events: data.events, escalations };
}

const validConsent = (c) => isObj(c) && isUuid(c.actorId) && isInstant(c.at);
const validProposal = (p) => isObj(p) && Number.isSafeInteger(p.version) && p.version >= 1
  && typeof p.text === 'string' && p.text.trim() !== ''
  && isUuid(p.mediatorId) && isInstant(p.createdAt)
  && Array.isArray(p.consents) && p.consents.every(validConsent);
const validProposalEvent = (e) => isObj(e) && Object.hasOwn(PROPOSAL_EVENTS, e.event_type)
  && nullable(e.version, (v) => Number.isSafeInteger(v) && v >= 1)
  && isUuid(e.actor_id) && nullable(e.details, (v) => typeof v === 'string') && isInstant(e.created_at);

function parseProposals(data, expectedId) {
  const d = data?.dispute;
  if (!isObj(data) || !isObj(d) || d.id !== expectedId || !isUuid(d.bookingId) || !Object.hasOwn(DISPUTE_STATUS, d.status)) return null;
  if (typeof d.obligationsDisputed !== 'boolean' || !nullable(d.closedAt, isInstant) || !nullable(d.closureReason, (v) => typeof v === 'string')) return null;
  if (!Array.isArray(data.proposals) || !data.proposals.every(validProposal)) return null;
  if (!Array.isArray(data.events) || !data.events.every(validProposalEvent)) return null;
  return { closure: d, proposals: data.proposals, remedyEvents: data.events };
}

function parseMediators(data) {
  if (!isObj(data) || !Array.isArray(data.items)) return null;
  const ok = data.items.every((m) => isObj(m) && isUuid(m.id) && typeof m.name === 'string' && m.name.trim() !== '');
  return ok ? data.items : null;
}

function parseEvidencePage(data) {
  if (!isObj(data) || !Array.isArray(data.items)) return null;
  if (typeof data.canUpload !== 'boolean' || typeof data.storageAvailable !== 'boolean') return null;
  const ok = data.items.every((it) => isObj(it) && isUuid(it.id) && it.status === 'UPLOADED'
    && Object.hasOwn(EVIDENCE_TYPES, it.contentType)
    && Number.isSafeInteger(it.byteSize) && it.byteSize >= 0
    && Number.isSafeInteger(it.width) && it.width > 0
    && Number.isSafeInteger(it.height) && it.height > 0 && isInstant(it.createdAt));
  return ok ? data : null;
}

function registerCleanup(fn) {
  if (Array.isArray(ui._cleanups)) ui._cleanups.push(fn);
}

// ---- A-01: Duyệt hồ sơ (hàng chờ xin vai trò) ----

const approvalDesktop = '(min-width: 1101px)';
const compactAdmin = '(max-width: 760px)';

function compactAdminQueue(card, label, open, fallback, controls) {
  const compact = globalThis.matchMedia(compactAdmin);
  const summary = h('summary', null, label);
  const details = h('details', { class: 'admin-queue-disclosure', open: !compact.matches || open }, summary, card);
  const wrapper = controls ? h('div', { class: 'admin-case-queue-wrap stack-sm' }, details) : details;
  const place = () => {
    const active = globalThis.document.activeElement;
    if (controls) {
      const slot = compact.matches ? wrapper : card.querySelector('.admin-wide-case-tabs');
      if (controls.parentElement !== slot) {
        slot.prepend(controls);
        if (controls.contains(active)) active.focus();
      }
    }
    if (compact.matches) return;
    details.open = true;
    if (active === summary) ([...card.querySelectorAll('a, button')].find((el) => el.checkVisibility()) || fallback)?.focus();
  };
  place();
  compact.addEventListener('change', place);
  registerCleanup(() => compact.removeEventListener('change', place));
  return wrapper;
}
let approvalFilters;
const searchKey = (text) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd').trim();

function requestedIds() {
  // The router drops oversized values and later duplicates. Never treat those as a missing ID.
  const hash = globalThis.location.hash;
  const start = hash.indexOf('?');
  return start < 0 ? [] : new globalThis.URLSearchParams(hash.slice(start + 1)).getAll('id');
}

function roleRequestDecisionCard(ctx, item, onDecision) {
  const statusInfo = REQUEST_STATUS[item.status] || [item.status, 'outline'];
  const kv = ui.kv([
    ['Người nộp', item.userName],
    ['Mã tài khoản', h('span', { class: 'mono', title: item.userId }, shortId(item.userId))],
    ['Vai trò xin cấp', ROLE_LABEL[item.role] || item.role],
    ['Gửi lúc', fmtTime(item.createdAt)],
    item.decidedAt ? ['Quyết định lúc', fmtTime(item.decidedAt)] : null,
    item.decisionReason ? ['Lý do từ chối', item.decisionReason] : null,
  ]);

  let decisionNode;
  if (item.canDecide && item.status === 'PENDING' && item.userId.toLowerCase() !== ctx.user.id.toLowerCase()) {
    const approveAlert = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
    const approveBtn = apiButton({
      label: 'Duyệt vai trò',
      icon: 'seal-check',
      kind: 'primary',
      confirm: {
        title: 'Xác nhận duyệt vai trò',
        text: `Cấp vai trò ${ROLE_LABEL[item.role] || item.role} cho ${item.userName}? Sau khi duyệt, màn hình này chưa có thao tác thu hồi.`,
        confirmLabel: 'Duyệt',
      },
      async run() {
        if (ctx.stale() || approveAlert.parentElement?.closest('[hidden]')) return;
        approveAlert.hidden = true;
        try {
          await ctx.api.request('POST', `/api/admin/role-requests/${item.id}/approve`, { auth: true, body: {} });
          if (ctx.stale()) return;
          ctx.toast(`Đã duyệt vai trò cho ${item.userName}.`, 'ok');
          onDecision(item.id);
        } catch (error) {
          if (ctx.stale()) return;
          if (error instanceof ApiError && refusalText(error.code)) {
            ui.clearToasts();
            approveAlert.textContent = refusalText(error.code);
            approveAlert.hidden = false;
            approveAlert.focus();
            return;
          }
          throw error;
        }
      },
    });

    const rejectBox = h('div', { class: 'admin-reject stack-sm', hidden: true });
    const showRejectBtn = ui.button({
      label: 'Từ chối kèm lý do',
      icon: 'x-circle',
      kind: 'secondary',
      onClick() {
        rejectBox.hidden = false;
        showRejectBtn.hidden = true;
        rejectBox.querySelector('textarea')?.focus();
      },
    });

    const reasonArea = ui.textarea({ name: 'reason', rows: 3, maxlength: 500 });
    const rejectForm = apiForm({
      submitLabel: 'Xác nhận từ chối',
      submitKind: 'danger',
      fields: [
        ui.field({
          label: 'Lý do từ chối',
          hint: 'Bắt buộc, từ 1 đến 500 ký tự. Người nộp sẽ đọc được lý do này.',
          required: true,
          input: reasonArea,
        }),
      ],
      async run(formData) {
        if (ctx.stale() || rejectBox.closest('[hidden]')) return false;
        const { error, payload } = reasonInput(String(formData.get('reason') ?? ''));
        if (error) {
          reasonArea.focus();
          throw new Error(error);
        }
        try {
          await ctx.api.request('POST', `/api/admin/role-requests/${item.id}/reject`, { auth: true, body: payload });
        } catch (err) {
          throw new Error(apiRefusalMessage(err), { cause: err });
        }
      },
      onDone(sent) {
        if (sent === false || ctx.stale()) return;
        ctx.toast(`Đã từ chối yêu cầu của ${item.userName}.`, 'ok');
        onDecision(item.id);
      },
    });
    const cancelReject = ui.button({
      label: 'Hủy',
      kind: 'ghost',
      onClick() {
        rejectBox.hidden = true;
        showRejectBtn.hidden = false;
        showRejectBtn.focus();
      },
    });
    rejectBox.append(rejectForm, cancelReject);

    decisionNode = h('div', { class: 'stack-sm' },
      ui.note({ tone: 'info', text: 'Duyệt xong, vai trò có hiệu lực ngay. Kiểm tra thông tin người nộp trước khi quyết định.' }),
      h('div', { class: 'btn-row' }, approveBtn, showRejectBtn),
      approveAlert,
      rejectBox);
  } else if (item.status === 'PENDING' && item.userId.toLowerCase() === ctx.user.id.toLowerCase()) {
    decisionNode = ui.banner({
      tone: 'warn',
      icon: 'lock',
      title: 'Không thể tự quyết định',
      text: 'Bạn không thể tự duyệt hoặc tự từ chối yêu cầu của chính mình. Một quản trị viên khác cần xử lý yêu cầu này.',
    });
  } else if (item.status === 'PENDING') {
    decisionNode = ui.note({ tone: 'info', icon: 'lock', text: 'Bạn không có quyền quyết định yêu cầu này.' });
  } else {
    decisionNode = ui.note({
      tone: item.status === 'APPROVED' ? 'success' : 'info',
      text: item.status === 'APPROVED' ? 'Yêu cầu đã được duyệt.' : 'Yêu cầu đã được từ chối.',
    });
  }

  return ui.card({
    title: h('span', null, h('span', { class: 'admin-desktop-only' }, 'Kiểm tra yêu cầu vai trò'),
      h('span', { class: 'admin-compact-only' }, item.userName)),
    subtitle: h('span', { class: 'admin-wide-note' }, `Xin vai trò ${ROLE_LABEL[item.role] || item.role}`),
    actions: ui.badge(...statusInfo),
    body: h('div', { class: 'stack' }, kv, h('hr', { class: 'divider' }), decisionNode),
  });
}

// Chứng chỉ tự khai của thợ lái: quản trị viên xác minh nội bộ, không phải chứng nhận pháp lý.
const CERT_STATUS = {
  UNVERIFIED: ['Chưa xác minh', 'warn'],
  VERIFIED: ['Đã xác minh nội bộ', 'ok'],
  REJECTED: ['Không xác minh', 'error'],
};
const CERT_PAGE = 20;

const validCertificate = (c) => isObj(c) && isUuid(c.id) && isUuid(c.operatorId)
  && typeof c.name === 'string' && c.name.trim() !== ''
  && typeof c.expiresAt === 'string' && Object.hasOwn(CERT_STATUS, c.verificationStatus)
  && nullable(c.reviewedAt, isInstant) && Array.isArray(c.skills);

// Trang chứng chỉ không khớp đúng limit/offset đã gửi thì coi là lỗi, không lẫn vào hàng chờ vai trò.
function certificatePage(data, expectedOffset) {
  if (!isObj(data) || !Array.isArray(data.items) || data.limit !== CERT_PAGE || data.offset !== expectedOffset) return null;
  if (!data.items.every(validCertificate)) return null;
  return { items: data.items, limit: data.limit, offset: data.offset };
}

function certificateReviewCard(ctx, cert) {
  const [label, tone] = CERT_STATUS[cert.verificationStatus] || [cert.verificationStatus, 'outline'];
  const certAlert = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
  const actions = cert.verificationStatus === 'UNVERIFIED'
    ? h('div', { class: 'stack-sm' },
      h('div', { class: 'btn-row' },
        apiButton({
          label: 'Xác minh chứng chỉ',
          icon: 'seal-check',
          kind: 'primary',
          size: 'sm',
          confirm: { title: 'Xác nhận xác minh chứng chỉ', text: `Đánh dấu "${cert.name}" là đã xác minh nội bộ? Việc này không phải chứng nhận pháp lý.`, confirmLabel: 'Xác minh' },
          async run() {
            certAlert.hidden = true;
            try {
              return await ctx.api.request('POST', `/api/admin/workforce/certifications/${cert.id}/review`, { auth: true, body: { status: 'VERIFIED' } });
            } catch (err) {
              if (ctx.stale()) return null;
              ui.clearToasts();
              certAlert.textContent = apiRefusalMessage(err);
              certAlert.hidden = false;
              certAlert.focus?.();
              return null;
            }
          },
          onDone: (res) => { if (res && !ctx.stale()) ctx.rerender(); },
        }),
        apiButton({
          label: 'Không xác minh',
          icon: 'x-circle',
          kind: 'danger',
          size: 'sm',
          confirm: { title: 'Xác nhận không xác minh', text: `Ghi nhận "${cert.name}" không đủ bằng chứng để xác minh? Thợ lái vẫn thấy trạng thái này.`, confirmLabel: 'Không xác minh' },
          async run() {
            certAlert.hidden = true;
            try {
              return await ctx.api.request('POST', `/api/admin/workforce/certifications/${cert.id}/review`, { auth: true, body: { status: 'REJECTED' } });
            } catch (err) {
              if (ctx.stale()) return null;
              ui.clearToasts();
              certAlert.textContent = apiRefusalMessage(err);
              certAlert.hidden = false;
              certAlert.focus?.();
              return null;
            }
          },
          onDone: (res) => { if (res && !ctx.stale()) ctx.rerender(); },
        })),
      certAlert)
    : ui.note({ tone: cert.verificationStatus === 'VERIFIED' ? 'success' : 'info', text: cert.reviewedAt ? `Đã quyết định lúc ${fmtTime(cert.reviewedAt)}.` : 'Đã có quyết định.' });
  return h('li', { class: 'stack-sm' },
    h('div', { class: 'row row--between row--top row--nowrap' },
      h('strong', { class: 'admin-wrap-text' }, cert.name),
      ui.badge(label, tone)),
    ui.kv([
      ['Thợ lái', h('span', { class: 'mono', title: cert.operatorId }, shortId(cert.operatorId))],
      ['Hết hạn', cert.expiresAt],
      ['Kỹ năng tự khai', cert.skills.length ? cert.skills.join(', ') : 'Chưa khai'],
    ]),
    actions);
}

function certificateQueueSection(ctx, certResult, certOffset, base) {
  if (certResult.error) {
    if (!ctx.stale()) ui.clearToasts();
    return ui.card({
      title: 'Chứng chỉ tự khai chờ xem xét',
      body: ui.errorState({ title: 'Chưa tải được hàng chờ chứng chỉ', text: apiRefusalMessage(certResult.error), retry: () => ctx.rerender() }),
    });
  }
  const items = certResult.items;
  const pending = items.filter((c) => c.verificationStatus === 'UNVERIFIED').length;
  const pageNum = Math.floor(certOffset / CERT_PAGE) + 1;
  const pager = h('div', { class: 'btn-row' },
    certOffset > 0 ? ui.button({ label: 'Trang trước', icon: 'arrow-left', ariaLabel: 'Trang trước chứng chỉ', href: url('quan-tri', 'A-01', { ...base, ct: Math.max(0, certOffset - CERT_PAGE) || null }) }) : null,
    items.length === CERT_PAGE ? ui.button({ label: 'Trang sau', icon: 'arrow-right', ariaLabel: 'Trang sau chứng chỉ', href: url('quan-tri', 'A-01', { ...base, ct: certOffset + CERT_PAGE }) }) : null);
  return ui.card({
    title: 'Chứng chỉ tự khai chờ xem xét',
    subtitle: 'Chỉ xác minh nội bộ, không thay thế chứng nhận của cơ quan có thẩm quyền.',
    body: h('div', { class: 'stack' },
      ui.summaryLine([['Trang chứng chỉ', pageNum], ['Hiển thị', items.length], ['Chưa xác minh trên trang này', pending]]),
      items.length
        ? h('ul', { class: 'list' }, items.map((c) => certificateReviewCard(ctx, c)))
        : ui.empty({ icon: 'seal-check', title: certOffset ? 'Không còn chứng chỉ ở trang này' : 'Chưa có chứng chỉ tự khai', text: certOffset ? 'Quay lại trang trước để xem chứng chỉ khác.' : 'Khi thợ lái khai chứng chỉ ở hồ sơ, mục này sẽ hiện ra.' }),
      pager),
  });
}

async function roleRequestsScreen(ctx) {
  ctx.setAction(null);
  const offset = parseOffset(ctx.params.tu);
  const certOffset = parseOffset(ctx.params.ct);
  const [{ data }, certResult] = await Promise.all([
    ctx.api.request('GET', `/api/admin/role-requests?limit=${PAGE}&offset=${offset}`, { auth: true }),
    ctx.api.request('GET', `/api/admin/workforce/certifications?limit=${CERT_PAGE}&offset=${certOffset}`, { auth: true }).then(
      (res) => {
        const page = certificatePage(res.data, certOffset);
        return page ? { items: page.items } : { error: badResponse() };
      },
      (error) => ({ error }),
    ),
  ]);
  const page = queuePage(data, offset);
  if (!page) throw badResponse();

  if (ctx.stale()) return null;
  const items = page.items;
  const ids = requestedIds();
  const id = ids.length === 1 && isUuid(ids[0]) ? ids[0].toLowerCase() : null;
  const selected = ids.length ? items.find((r) => r.id.toLowerCase() === id) : items[0];
  const pendingCount = items.filter((r) => r.status === 'PENDING').length;
  const pageNum = Math.floor(offset / PAGE) + 1;
  const keepRole = { tu: offset || null, id: id || (ids.length ? 'khong-hop-le' : null) };
  const pageUrl = (to, itemId) => url('quan-tri', 'A-01', { tu: to || null, ct: certOffset || null, id: itemId });

  const desktop = globalThis.matchMedia(approvalDesktop);
  // ponytail: page-local filtering only until the list API supports search; keep names out of URLs/storage.
  if (approvalFilters?.owner !== ctx.user.id) approvalFilters = { owner: ctx.user.id, name: '', role: '', status: '' };
  const filters = approvalFilters;
  const summary = h('div', { class: 'admin-approval-summary', role: 'status' });
  const scope = 'Tìm và lọc trong trang đang xem, không áp dụng cho chứng chỉ tự khai.';
  const search = h('input', { id: 'approval-name', class: 'input', name: 'approval-name', type: 'search', autocomplete: 'off', maxlength: 160,
    value: filters.name, placeholder: 'Tìm tên người nộp trên trang này', 'aria-label': 'Tìm tên người nộp trên trang này', 'aria-describedby': 'approval-scope', on: { input: repaint } });
  const roles = [...new Set(['provider', 'operator', 'coop', ...items.map((r) => r.role), ...(filters.role ? [filters.role] : [])])];
  const role = ui.select({ name: 'approval-role', value: filters.role,
    options: [['', 'Vai trò: Tất cả'], ...roles.map((r) => [r, ROLE_LABEL[r] || r])], on: { change: repaint } });
  role.setAttribute('aria-label', 'Vai trò xin cấp');
  const status = ui.select({ name: 'approval-status', value: filters.status,
    options: [['', 'Trạng thái: Tất cả'], ...Object.entries(REQUEST_STATUS).map(([key, [label]]) => [key, label])], on: { change: repaint } });
  status.setAttribute('aria-label', 'Trạng thái yêu cầu');
  const toolbar = h('div', { class: 'admin-approval-toolbar admin-desktop-only', role: 'search', 'aria-label': 'Tìm và lọc yêu cầu vai trò' },
    h('div', { class: 'admin-approval-controls' }, h('div', { class: 'admin-approval-search' }, ui.icon('magnifying-glass'), search), role, status),
    h('p', { id: 'approval-scope', class: 'small muted' }, scope));

  const rows = items.map((r) => ui.pick({
    title: r.userName,
    meta: h('span', { class: 'admin-queue-meta' },
      h('span', null, ROLE_LABEL[r.role] || r.role, r.status === 'PENDING' && r.userId === ctx.user.id ? ' · Yêu cầu của bạn' : ''),
      h('time', { datetime: r.createdAt }, fmtTime(r.createdAt))),
    icon: ROLE_ICON[r.role] || 'user',
    right: ui.badge(...REQUEST_STATUS[r.status]),
    selected: r === selected,
    control: 'none',
    onSelect() { ctx.go(pageUrl(offset, r.id)); },
  }));
  const list = h('div', { class: 'admin-role-list', role: 'group', 'aria-label': 'Yêu cầu vai trò' },
    h('div', { class: 'admin-role-list__labels', 'aria-hidden': 'true' },
      h('span', null, 'Người nộp'), h('span', null, 'Vai trò'), h('span', null, 'Ngày nộp'), h('span', null, 'Trạng thái')),
    rows);
  const emptyResults = ui.empty({ icon: 'magnifying-glass', title: 'Không có hồ sơ phù hợp trên trang này',
    text: 'Đổi bộ lọc hoặc chuyển trang để tìm tiếp.' });
  const pager = h('div', { class: 'btn-row admin-approval-pager' },
    offset > 0 ? ui.button({ label: 'Trang trước', icon: 'arrow-left', href: pageUrl(Math.max(0, offset - PAGE)) }) : null,
    items.length === PAGE && offset + PAGE <= 10000 ? ui.button({ label: 'Trang sau', icon: 'arrow-right', href: pageUrl(offset + PAGE) }) : null,
    ui.button({ label: 'Tải lại', icon: 'arrows-clockwise', kind: 'ghost', onClick: () => ctx.rerender() }));
  const leftCard = ui.card({ title: 'Danh sách yêu cầu', ariaLabel: 'Danh sách yêu cầu vai trò',
    body: h('div', { class: 'stack-sm' }, items.length ? [list, emptyResults] : ui.empty({
      icon: 'seal-check', title: offset ? 'Không còn yêu cầu ở trang này' : 'Chưa có yêu cầu vai trò nào',
      text: offset ? 'Quay lại trang trước để xem các yêu cầu khác.' : 'Khi người dùng gửi yêu cầu vai trò mới, hồ sơ sẽ hiện ở đây.',
    }), pager) });
  leftCard.classList.add('admin-approval-list');

  const detail = selected ? roleRequestDecisionCard(ctx, selected, (itemId) => {
    if (id === itemId.toLowerCase()) ctx.rerender();
    else ctx.go(pageUrl(offset, itemId));
  }) : ui.card({ body: ui.empty({ icon: 'seal-check',
    title: ids.length ? (id ? 'Yêu cầu không có trên trang này' : 'Mã yêu cầu không hợp lệ') : 'Chưa chọn yêu cầu',
    text: 'Chọn một yêu cầu ở danh sách để xem chi tiết.',
  }) });
  const filteredDetail = ui.card({ body: ui.empty({ icon: 'seal-check', title: 'Hồ sơ đang chọn không khớp bộ lọc',
    text: 'Chọn hồ sơ trong kết quả hoặc đổi bộ lọc để xem lại hồ sơ đang chọn.' }) });

  function repaint() {
    Object.assign(filters, { name: search.value, role: role.value, status: status.value });
    const name = searchKey(filters.name);
    let visible = 0;
    rows.forEach((row, index) => {
      const r = items[index];
      row.hidden = desktop.matches && ((!searchKey(r.userName).includes(name))
        || (filters.role && r.role !== filters.role) || (filters.status && r.status !== filters.status));
      visible += Number(!row.hidden);
    });
    list.hidden = visible === 0;
    emptyResults.hidden = visible !== 0;
    detail.hidden = Boolean(selected && rows[items.indexOf(selected)].hidden);
    filteredDetail.hidden = !detail.hidden;
    summary.replaceChildren(ui.summaryLine([
      ['Trang', pageNum], ['Hiển thị', visible], ['Chờ duyệt trên trang', pendingCount], ['Đã quyết định trên trang', items.length - pendingCount],
    ]));
  }
  repaint();
  desktop.addEventListener('change', repaint);
  registerCleanup(() => desktop.removeEventListener('change', repaint));
  const queue = compactAdminQueue(leftCard, `Danh sách yêu cầu (${items.length})`, !selected, search);

  return h('div', { class: 'stack admin-screen admin-role-queue' },
    ui.screenHead({
      title: h('span', null, h('span', { class: 'admin-desktop-only' }, 'Hàng chờ duyệt hồ sơ'), h('span', { class: 'admin-compact-only' }, 'Duyệt hồ sơ vai trò')),
      sub: h('span', null,
        h('span', { class: 'admin-desktop-only' }, 'Duyệt hồ sơ vai trò cho chủ máy, thợ lái và hợp tác xã.'),
        h('span', { class: 'admin-compact-only' }, 'Duyệt vai trò chủ máy, thợ lái và HTX. Không tự duyệt yêu cầu của mình.')),
    }),
    toolbar,
    summary,
    h('div', { class: 'admin-split admin-dossier-queue' }, queue, h('div', { class: 'admin-sticky admin-approval-detail' }, detail, filteredDetail)),
    certificateQueueSection(ctx, certResult, certOffset, keepRole),
    h('p', { class: 'small muted admin-approval-footer admin-desktop-only' }, 'Quản trị viên không tự duyệt hồ sơ của mình. Hàng chờ vai trò không dùng để xác minh ảnh CCCD.'));
}

// ---- A-03: Trọng tài tranh chấp ----

function freezeBanner(status) {
  if (status === 'OPEN') {
    return ui.banner({
      tone: 'warn',
      title: 'Vụ việc đang mở',
      text: 'Tạm chặn ghi nhận tài chính khi vụ việc đang mở. Nếu đóng mà chưa giải quyết, vẫn chặn. Nền tảng không giữ tiền.',
    });
  }
  if (status === 'CLOSED_UNRESOLVED') {
    return ui.banner({
      tone: 'error',
      title: 'Đã đóng chưa giải quyết',
      text: 'Nghĩa vụ vẫn đang tranh chấp, tiếp tục chặn ghi nhận tài chính. Không phải công nợ hay lệnh thanh toán.',
    });
  }
  if (status === 'RESOLVED') {
    return ui.banner({
      tone: 'success',
      title: 'Hai bên đã đồng ý phương án',
      text: 'Đồng ý phương án là ghi nhận ý kiến hai bên, không phải thi hành tự động. Hệ thống không tự hoàn tiền hay trừ tiền.',
    });
  }
  return ui.banner({ tone: 'info', title: 'Vụ việc đã đóng', text: 'Không thể thao tác thêm.' });
}

function actorLabelInDispute(dispute, actorId) {
  if (actorId === dispute.claimantId) return 'Bên khiếu nại';
  if (actorId === dispute.respondentId) return 'Bên bị khiếu nại';
  return 'Quản trị viên';
}

function eventDetailText(e) {
  if (typeof e.data?.details === 'string' && e.data.details) return e.data.details;
  if (typeof e.data?.text === 'string' && e.data.text) return e.data.text;
  if (typeof e.data?.mediatorId === 'string') return `Người hòa giải: ${shortId(e.data.mediatorId)}`;
  return '';
}

function evidenceSection(ctx, dispute) {
  const isMediator = ctx.user.id === dispute.mediatorId;
  const isParty = ctx.user.id === dispute.claimantId || ctx.user.id === dispute.respondentId;
  if (!isMediator && !isParty) {
    return ui.card({
      title: 'Bằng chứng ảnh',
      body: ui.note({
        tone: 'info',
        icon: 'lock',
        text: 'Ảnh bằng chứng chỉ mở cho hai bên của đơn và quản trị viên được gán làm người hòa giải.',
      }),
    });
  }

  const box = h('div', { class: 'stack-sm', role: 'region', 'aria-label': 'Danh sách bằng chứng ảnh' }, ui.loading('Đang tải danh sách ảnh'));
  const objectUrls = new Set();
  registerCleanup(() => {
    for (const u of objectUrls) globalThis.URL.revokeObjectURL(u);
    objectUrls.clear();
  });

  async function openOriginalModal(item, index) {
    try {
      const blob = await ctx.api.binary(`/api/evidence/${item.id}/content`);
      if (ctx.stale() || !box.isConnected) return;
      const objUrl = globalThis.URL.createObjectURL(blob);
      objectUrls.add(objUrl);
      const img = h('img', {
        src: objUrl,
        alt: `Ảnh bằng chứng ${index + 1}`,
        style: 'max-width: 100%; height: auto; display: block; border-radius: 6px;',
      });
      const m = ui.modal({
        title: `Ảnh bằng chứng ${index + 1}`,
        body: h('div', { class: 'stack-sm' },
          img,
          h('p', { class: 'small muted' }, `${EVIDENCE_TYPES[item.contentType]}, ${item.width} x ${item.height} px, ${formatBytes(item.byteSize)}.`)),
        onClose() {
          globalThis.URL.revokeObjectURL(objUrl);
          objectUrls.delete(objUrl);
        },
      });
      m.el.classList.add('admin-modal');
    } catch (error) {
      if (ctx.stale()) return;
      ctx.toast(apiRefusalMessage(error), 'error');
    }
  }

  async function loadThumb(item, index, slot) {
    slot.replaceChildren(h('span', { class: 'small muted' }, 'Đang tải ảnh thu nhỏ...'));
    try {
      const blob = await ctx.api.binary(`/api/evidence/${item.id}/thumbnail`);
      if (ctx.stale() || !slot.isConnected) return;
      const objUrl = globalThis.URL.createObjectURL(blob);
      objectUrls.add(objUrl);
      const width = Math.min(240, item.width);
      const height = Math.max(1, Math.round((item.height * width) / item.width));
      slot.replaceChildren(h('img', {
        src: objUrl,
        alt: `Ảnh thu nhỏ bằng chứng ${index + 1}`,
        width,
        height,
        style: 'max-width: 100%; height: auto; border-radius: 6px;',
      }));
    } catch (error) {
      if (!ctx.stale() && slot.isConnected) {
        ui.clearToasts();
        slot.replaceChildren(h('p', { class: 'small muted', role: 'alert' }, apiRefusalMessage(error)));
      }
    }
  }

  (async () => {
    try {
      const { data } = await ctx.api.request('GET', `/api/disputes/${dispute.id}/evidence?limit=20&offset=0`, { auth: true });
      if (ctx.stale() || !box.isConnected) return;
      const page = parseEvidencePage(data);
      if (!page) throw badResponse();
      if (!page.items.length) {
        box.replaceChildren(ui.empty({ icon: 'image', title: 'Chưa có bằng chứng ảnh', text: 'Hai bên chưa tải ảnh nào lên vụ việc này.' }));
        return;
      }
      const list = h('div', { class: 'stack-sm' }, page.items.map((item, idx) => {
        const thumbSlot = h('div');
        return ui.card({
          flat: true,
          title: `Ảnh ${idx + 1}`,
          subtitle: `${EVIDENCE_TYPES[item.contentType]} · ${item.width} x ${item.height} px · ${formatBytes(item.byteSize)} · ${fmtTime(item.createdAt)}`,
          body: h('div', { class: 'stack-sm' },
            h('div', { class: 'btn-row' },
              ui.button({ label: 'Xem ảnh thu nhỏ', icon: 'image', size: 'sm', onClick: () => loadThumb(item, idx, thumbSlot) }),
              ui.button({ label: 'Xem ảnh gốc', icon: 'arrows-out', size: 'sm', kind: 'secondary', onClick: () => openOriginalModal(item, idx) })),
            thumbSlot),
        });
      }));
      box.replaceChildren(list);
    } catch (error) {
      if (!ctx.stale() && box.isConnected) {
        ui.clearToasts();
        box.replaceChildren(ui.note({ tone: 'error', text: apiRefusalMessage(error) }));
      }
    }
  })();

  return ui.card({
    title: 'Bằng chứng ảnh',
    subtitle: 'Ảnh riêng tư do hai bên tải lên; người hòa giải xem để đối chiếu.',
    body: box,
  });
}

function escalationTraceCard(dispute, escalations = []) {
  const level = dispute.mediationLevel === 'ADMIN' ? 'ADMIN' : 'HTX';
  const badge = MEDIATION_LEVEL_BADGE[level] || ['Cấp HTX', 'info'];
  const rows = [
    ['Cấp hòa giải hiện tại', MEDIATION_LEVEL_LABELS[level] || level],
  ];
  const latestEsc = escalations.length ? escalations[escalations.length - 1] : null;
  if (dispute.escalatedAt || latestEsc) {
    rows.push(['Thời điểm chuyển cấp', fmtTime(dispute.escalatedAt || latestEsc.createdAt)]);
    const conflictCode = dispute.escalationConflictType || latestEsc?.conflictType;
    if (conflictCode) {
      rows.push(['Căn cứ chuyển cấp', CONFLICT_TYPE_LABELS[conflictCode] || conflictCode]);
    }
    const reasonText = dispute.escalationReason || latestEsc?.reason;
    if (reasonText) {
      rows.push(['Lý do chuyển cấp', reasonText]);
    }
    const escActor = dispute.escalatedBy || latestEsc?.actorId;
    if (escActor) {
      rows.push(['Người lập biên bản', actorLabelInDispute(dispute, escActor)]);
    }
    if (latestEsc?.previousMediatorId) {
      rows.push(['Người hòa giải HTX trước đó', h('span', { class: 'mono', title: latestEsc.previousMediatorId }, shortId(latestEsc.previousMediatorId))]);
    }
  }

  return ui.card({
    title: 'Hồ sơ cấp hòa giải và chuyển cấp',
    subtitle: 'Theo dõi tiến trình từ cấp HTX lên Quản trị viên độc lập.',
    actions: ui.badge(...badge),
    body: h('div', { class: 'stack-sm' },
      ui.kv(rows),
      level === 'HTX'
        ? ui.note({
          tone: 'info',
          text: 'Vụ việc đang ở cấp HTX. Nếu có xung đột lợi ích hoặc có yêu cầu chuyển cấp, cần lập biên bản chuyển cấp có căn cứ trước khi gán Quản trị viên độc lập.',
        })
        : null),
  });
}

function assignMediatorCard(ctx, dispute) {
  if (dispute.mediationLevel === 'HTX') {
    const conflictSel = ui.select({
      name: 'conflictType',
      value: 'PARTY_REQUEST',
      options: [
        ['PARTY_REQUEST', CONFLICT_TYPE_LABELS.PARTY_REQUEST],
        ['AFFILIATION_CONFLICT', CONFLICT_TYPE_LABELS.AFFILIATION_CONFLICT],
        ['PARTY_CONFLICT', CONFLICT_TYPE_LABELS.PARTY_CONFLICT],
        ['ROLE_OVERLAP', CONFLICT_TYPE_LABELS.ROLE_OVERLAP],
        ['MACHINE_CONFLICT', CONFLICT_TYPE_LABELS.MACHINE_CONFLICT],
        ['RECUSAL_REQUEST', CONFLICT_TYPE_LABELS.RECUSAL_REQUEST],
      ],
    });
    const reasonArea = ui.textarea({
      name: 'reason',
      rows: 3,
      maxlength: 2000,
      placeholder: 'Ghi rõ căn cứ xung đột lợi ích hoặc lý do chuyển cấp lên Quản trị...',
    });
    const escalateForm = apiForm({
      submitLabel: 'Lập biên bản chuyển cấp lên Quản trị',
      submitKind: 'primary',
      fields: [
        ui.note({
          tone: 'warn',
          icon: 'warning',
          text: 'Vụ việc đang ở cấp hòa giải HTX. Theo quy định bảo đảm tính độc lập, cần lập biên bản chuyển cấp có lý do rõ ràng trước khi gán Quản trị viên hòa giải.',
        }),
        ui.field({
          label: 'Căn cứ chuyển cấp',
          hint: 'Chọn căn cứ xung đột hoặc yêu cầu chuyển cấp từ bên liên quan.',
          input: conflictSel,
        }),
        ui.field({
          label: 'Lý do chuyển cấp lên Quản trị',
          hint: 'Tối đa 2000 ký tự. Biên bản sẽ được lưu vào lịch sử vụ việc.',
          required: true,
          input: reasonArea,
        }),
      ],
      async run(formData) {
        const { error, payload } = escalationInput({
          reason: String(formData.get('reason') || ''),
          conflictType: String(formData.get('conflictType') || ''),
        });
        if (error) {
          reasonArea.focus();
          throw new Error(error);
        }
        try {
          await ctx.api.request('POST', `/api/disputes/${dispute.id}/escalate`, { auth: true, body: payload });
        } catch (err) {
          throw new Error(apiRefusalMessage(err), { cause: err });
        }
      },
      onDone() {
        if (ctx.stale()) return;
        ctx.toast('Đã lập biên bản chuyển cấp lên Quản trị độc lập.', 'ok');
        ctx.rerender();
      },
    });

    return ui.card({
      title: 'Chuyển cấp lên Quản trị độc lập',
      subtitle: 'Cần lập biên bản chuyển cấp trước khi gán người hòa giải quản trị.',
      body: escalateForm,
    });
  }

  const box = h('div', { class: 'stack-sm' }, ui.loading('Đang tải danh sách quản trị viên'));

  (async () => {
    try {
      const { data } = await ctx.api.request('GET', `/api/dispute-review/${dispute.id}/mediators?limit=20&offset=0`, { auth: true });
      if (ctx.stale() || !box.isConnected) return;
      const mediators = parseMediators(data);
      if (!mediators) throw badResponse();
      if (!mediators.length) {
        box.replaceChildren(ui.note({
          tone: 'warn',
          text: 'Chưa có quản trị viên nào độc lập với cả hai bên của vụ việc này.',
        }));
        return;
      }
      const select = ui.select({
        name: 'mediatorId',
        value: dispute.mediatorId && mediators.some((m) => m.id === dispute.mediatorId) ? dispute.mediatorId : mediators[0].id,
        options: mediators.map((m) => [m.id, m.id === ctx.user.id ? `${m.name} (bạn)` : m.name]),
      });
      const form = apiForm({
        submitLabel: dispute.mediatorId ? 'Đổi người hòa giải' : 'Gán người hòa giải',
        fields: [
          ui.field({
            label: 'Quản trị viên độc lập',
            hint: 'Máy chủ kiểm tra lại người được chọn không phải chủ đơn, điều phối, chủ máy hay thợ lái của đơn.',
            required: true,
            input: select,
          }),
        ],
        async run(formData) {
          const mediatorId = String(formData.get('mediatorId') || '');
          if (!isUuid(mediatorId)) throw new Error('Chọn quản trị viên hợp lệ.');
          try {
            await ctx.api.request('POST', `/api/disputes/${dispute.id}/mediator`, { auth: true, body: { mediatorId } });
          } catch (error) {
            throw new Error(apiRefusalMessage(error), { cause: error });
          }
        },
        onDone() {
          if (ctx.stale()) return;
          ctx.toast('Đã gán người hòa giải.', 'ok');
          ctx.rerender();
        },
      });
      box.replaceChildren(form);
    } catch (error) {
      if (!ctx.stale() && box.isConnected) {
        ui.clearToasts();
        box.replaceChildren(ui.note({ tone: 'error', text: apiRefusalMessage(error) }));
      }
    }
  })();

  return ui.card({
    title: 'Gán người hòa giải độc lập',
    subtitle: 'Người hòa giải phải đứng ngoài cả hai bên. Gán người hòa giải không tự đồng ý thay bên nào.',
    body: box,
  });
}

function proposalCard(dispute, proposal, latest) {
  const isLatest = latest && proposal.version === latest.version;
  const consents = consentLines(dispute, proposal) || [];
  const staleMediator = isLatest && proposal.mediatorId !== dispute.mediatorId;

  return ui.card({
    flat: true,
    title: `Phiên bản ${proposal.version}`,
    subtitle: `Đề xuất lúc ${fmtTime(proposal.createdAt)}`,
    actions: ui.badge(isLatest ? 'Mới nhất' : 'Đã thay thế', isLatest ? 'info' : 'outline'),
    body: h('div', { class: 'stack-sm' },
      h('p', null, proposal.text),
      staleMediator
        ? ui.note({ tone: 'warn', text: 'Người hòa giải đã thay đổi sau phiên bản này. Hai bên chờ phương án mới để đồng ý.' })
        : null,
      ui.kv(consents.map((c) => [
        c.label,
        c.done ? ui.badge(`Đã đồng ý lúc ${fmtTime(c.at)}`, 'ok', 'check-circle') : ui.badge('Chưa đồng ý', 'idle', 'clock'),
      ]))),
  });
}

function mediatorActionsCard(ctx, dispute) {
  if (dispute.status !== 'OPEN') {
    return ui.card({
      title: 'Thao tác hòa giải',
      body: ui.note({ tone: 'info', text: 'Vụ việc đã kết thúc, không thể gửi phương án hoặc đóng thêm.' }),
    });
  }
  if (!canMediate(ctx.user, dispute)) {
    return ui.card({
      title: 'Thao tác hòa giải',
      body: ui.note({
        tone: 'info',
        icon: 'scales',
        text: dispute.mediatorId
          ? 'Chỉ quản trị viên đang được gán làm người hòa giải mới được đề xuất phương án hoặc đóng chưa giải quyết.'
          : 'Vụ việc chưa có người hòa giải. Gán quản trị viên độc lập trước khi đề xuất phương án.',
      }),
    });
  }

  const proposalArea = ui.textarea({ name: 'text', rows: 4, maxlength: 2000 });
  const proposeForm = apiForm({
    submitLabel: 'Gửi phương án mới',
    fields: [
      ui.field({
        label: 'Nội dung phương án hòa giải',
        hint: 'Tối đa 2000 ký tự. Gửi phiên bản mới chỉ lưu đề xuất văn bản; hai bên phải tự đồng ý độc lập trên phiên bản này.',
        required: true,
        input: proposalArea,
      }),
    ],
    async run(formData) {
      const { error, payload } = proposalInput(String(formData.get('text') ?? ''));
      if (error) {
        proposalArea.focus();
        throw new Error(error);
      }
      try {
        await ctx.api.request('POST', `/api/disputes/${dispute.id}/proposals`, { auth: true, body: payload });
      } catch (err) {
        throw new Error(apiRefusalMessage(err), { cause: err });
      }
    },
    onDone() {
      if (ctx.stale()) return;
      ctx.toast('Đã gửi phiên bản phương án mới.', 'ok');
      ctx.rerender();
    },
  });

  const closeArea = ui.textarea({ name: 'reason', rows: 3, maxlength: 2000 });
  const confirmCheck = h('input', { type: 'checkbox', name: 'confirmClose', value: '1' });
  const closeForm = apiForm({
    submitLabel: 'Đóng chưa giải quyết',
    submitKind: 'danger',
    fields: [
      ui.field({
        label: 'Lý do đóng chưa giải quyết',
        hint: 'Tối đa 2000 ký tự. Ghi rõ lý do không thể thống nhất; thao tác này không thể hoàn tác.',
        required: true,
        input: closeArea,
      }),
      h('label', { class: 'choice' },
        confirmCheck,
        h('span', null,
          h('span', { class: 'choice__title' }, 'Xác nhận đóng chưa giải quyết'),
          h('span', { class: 'choice__desc' }, 'Không tạo công nợ, không thanh toán, đơn tiếp tục bị chặn ghi nhận tài chính.'))),
    ],
    async run(formData) {
      if (formData.get('confirmClose') !== '1') {
        confirmCheck.focus();
        throw new Error('Đánh dấu ô xác nhận trước khi đóng chưa giải quyết.');
      }
      const { error, payload } = closeInput(String(formData.get('reason') ?? ''));
      if (error) {
        closeArea.focus();
        throw new Error(error);
      }
      try {
        await ctx.api.request('POST', `/api/disputes/${dispute.id}/close-unresolved`, { auth: true, body: payload });
      } catch (err) {
        throw new Error(apiRefusalMessage(err), { cause: err });
      }
    },
    onDone() {
      if (ctx.stale()) return;
      ctx.toast('Đã đóng vụ việc chưa giải quyết.', 'ok');
      ctx.rerender();
    },
  });

  return ui.card({
    title: 'Thao tác của người hòa giải',
    subtitle: 'Bạn đang là người hòa giải độc lập của vụ việc này.',
    body: h('div', { class: 'stack' },
      proposeForm,
      h('details', { class: 'admin-details' },
        h('summary', { class: 'row' }, ui.icon('caret-right'), h('span', null, 'Đóng chưa giải quyết')),
        h('div', { class: 'stack-sm' },
          ui.note({ tone: 'warn', text: 'Đóng chưa giải quyết không phải thỏa thuận và không tạo công nợ.' }),
          closeForm))),
  });
}

async function disputeDetailNode(ctx, disputeId) {
  let detail;
  let propData;
  try {
    const [detailRes, proposalRes] = await Promise.all([
      ctx.api.request('GET', `/api/disputes/${disputeId}`, { auth: true }),
      ctx.api.request('GET', `/api/disputes/${disputeId}/proposals`, { auth: true }),
    ]);
    detail = parseDetail(detailRes.data, disputeId);
    propData = parseProposals(proposalRes.data, disputeId);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
      if (!ctx.stale()) ui.clearToasts();
      return ui.empty({
        icon: 'gavel',
        title: 'Không mở được vụ việc này',
        text: apiRefusalMessage(error),
        action: ui.button({ label: 'Về hàng chờ trọng tài', kind: 'primary', href: url('quan-tri', 'A-03') }),
      });
    }
    throw error;
  }
  if (!detail || !propData) throw badResponse();

  const { dispute, events, escalations } = detail;
  const { closure, proposals, remedyEvents } = propData;
  const statusInfo = DISPUTE_STATUS[dispute.status] || [dispute.status, 'outline'];
  const levelKey = dispute.mediationLevel === 'ADMIN' ? 'ADMIN' : 'HTX';
  const levelBadge = MEDIATION_LEVEL_BADGE[levelKey] || ['Cấp HTX', 'info'];
  const roleKey = disputeRoleOf(ctx.user, dispute);
  const roleBadgeText = {
    mediator: 'Bạn là người hòa giải',
    reviewer: 'Đang xem xét (chưa gán hòa giải)',
    claimant: 'Bạn là bên khiếu nại',
    respondent: 'Bạn là bên bị khiếu nại',
  }[roleKey];
  const latest = proposals.reduce((top, p) => (!top || p.version > top.version ? p : top), null);

  const infoCard = ui.card({
    title: h('span', { title: dispute.id }, `Vụ việc ${shortId(dispute.id)}`),
    subtitle: DISPUTE_REASONS[dispute.reason] || dispute.reason,
    actions: h('div', { class: 'btn-row' },
      ui.badge(...statusInfo),
      ui.badge(...levelBadge),
      ui.badge(roleBadgeText, roleKey === 'mediator' ? 'info' : 'outline')),
    body: h('div', { class: 'stack' },
      freezeBanner(dispute.status),
      ui.kv([
        ['Mã đơn', h('span', { class: 'mono', title: dispute.bookingId }, shortId(dispute.bookingId))],
        ['Cấp hòa giải', MEDIATION_LEVEL_LABELS[levelKey] || levelKey],
        ['Mở lúc', fmtTime(dispute.createdAt)],
        ['Người hòa giải', dispute.mediatorId
          ? (dispute.mediatorId === ctx.user.id ? 'Bạn (đã gán)' : h('span', { class: 'mono', title: dispute.mediatorId }, shortId(dispute.mediatorId)))
          : 'Chưa gán'],
        closure.closedAt ? ['Đóng lúc', fmtTime(closure.closedAt)] : null,
        closure.closureReason ? ['Lý do đóng', closure.closureReason] : null,
        closure.closedAt ? ['Nghĩa vụ tranh chấp', closure.obligationsDisputed ? 'Còn tranh chấp (chặn ghi nhận tài chính)' : 'Không'] : null,
      ])),
  });

  const timelineItems = [
    ...events.map((e) => ({
      seq: Number(e.sequence) || 0,
      time: e.createdAt,
      title: `${CASE_EVENTS[e.type] || e.type} (${actorLabelInDispute(dispute, e.actorId)})`,
      text: eventDetailText(e),
    })),
    ...(escalations || []).map((esc) => ({
      seq: Number(esc.sequence) || 0,
      time: esc.createdAt,
      title: `Chuyển cấp lên Quản trị độc lập (${actorLabelInDispute(dispute, esc.actorId)})`,
      text: [
        esc.conflictType ? `Căn cứ: ${CONFLICT_TYPE_LABELS[esc.conflictType] || esc.conflictType}` : null,
        esc.reason ? `Lý do: ${esc.reason}` : null,
        esc.previousMediatorId ? `Người hòa giải HTX trước đó: ${shortId(esc.previousMediatorId)}` : null,
      ].filter(Boolean).join(' · '),
    })),
  ].sort((a, b) => a.seq - b.seq);

  const timelineCard = ui.card({
    title: 'Diễn biến và phản hồi',
    subtitle: 'Mỗi phản hồi và biên bản chuyển cấp là một mục bất biến theo trình tự.',
    body: timelineItems.length
      ? ui.list(timelineItems.map((item) => h('div', { class: 'stack-sm' },
        h('div', { class: 'row row--between' },
          h('strong', null, item.title),
          h('span', { class: 'small muted' }, fmtTime(item.time))),
        item.text ? h('p', null, item.text) : null)))
      : ui.empty({ icon: 'file-text', title: 'Chưa có diễn biến', text: 'Diễn biến khiếu nại và phản hồi sẽ hiện ở đây.' }),
  });

  const proposalsCard = ui.card({
    title: 'Phương án hòa giải và đồng ý của hai bên',
    subtitle: 'Hai bên tự đồng ý độc lập trên đúng phiên bản mới nhất; nền tảng không tự thanh toán.',
    body: h('div', { class: 'stack' },
      proposals.length
        ? proposals.map((p) => proposalCard(dispute, p, latest))
        : ui.empty({ icon: 'scales', title: 'Chưa có phương án nào', text: 'Người hòa giải được gán có thể đề xuất phiên bản phương án đầu tiên.' }),
      remedyEvents.length
        ? h('details', { class: 'admin-details' },
          h('summary', { class: 'row' }, ui.icon('caret-right'), h('span', null, `Lịch sử sự kiện phương án (${remedyEvents.length})`)),
          ui.list(remedyEvents.map((e) => h('div', { class: 'stack-sm' },
            h('div', { class: 'row row--between' },
              h('span', null, `${PROPOSAL_EVENTS[e.event_type]}${e.version ? ` phiên bản ${e.version}` : ''} (${actorLabelInDispute(dispute, e.actor_id)})`),
              h('span', { class: 'small muted' }, fmtTime(e.created_at))),
            e.details ? h('p', { class: 'small' }, e.details) : null))))
        : null),
  });

  return h('div', { class: 'stack admin-case-detail' },
    infoCard,
    escalationTraceCard(dispute, escalations),
    h('div', { class: 'admin-case-panels' },
      evidenceSection(ctx, dispute),
      h('div', { class: 'stack' },
        canAssignMediator(ctx.user, dispute) ? assignMediatorCard(ctx, dispute) : null,
        mediatorActionsCard(ctx, dispute),
        proposalsCard)),
    timelineCard);
}

async function disputeReviewScreen(ctx) {
  ctx.setAction(null);
  const tab = ctx.params.hang === 'hoa-giai' ? 'mine' : 'review';
  const capFilter = ctx.params.cap === 'admin' ? 'admin' : (ctx.params.cap === 'htx' ? 'htx' : 'all');
  const offset = parseOffset(ctx.params.tu);
  const rawSel = ctx.params.id;
  if (rawSel && !isUuid(rawSel)) {
    return ui.empty({
      icon: 'gavel',
      title: 'Mã vụ việc không hợp lệ',
      text: 'Đường dẫn không đúng định dạng.',
      action: ui.button({ label: 'Về hàng chờ trọng tài', kind: 'primary', href: url('quan-tri', 'A-03') }),
    });
  }

  const [revRes, mineRes] = await Promise.all([
    ctx.api.request('GET', `/api/dispute-review?limit=${PAGE}&offset=${tab === 'review' ? offset : 0}`, { auth: true }),
    ctx.api.request('GET', `/api/disputes?limit=${PAGE}&offset=${tab === 'mine' ? offset : 0}`, { auth: true }),
  ]);
  const revPage = reviewPage(revRes.data, tab === 'review' ? offset : 0);
  const minePage = disputeListPage(mineRes.data, tab === 'mine' ? offset : 0);
  if (!revPage || !minePage) throw badResponse();

  const htxItems = revPage.items.filter((it) => it.mediationLevel !== 'ADMIN');
  const adminItems = revPage.items.filter((it) => it.mediationLevel === 'ADMIN');
  const filteredReview = capFilter === 'admin' ? adminItems : (capFilter === 'htx' ? htxItems : revPage.items);
  const activeItems = tab === 'mine' ? minePage.items : filteredReview;
  const rawPageLen = tab === 'mine' ? minePage.items.length : revPage.items.length;
  const selectedId = (rawSel && rawSel.toLowerCase()) || activeItems[0]?.id || null;

  const listNodes = activeItems.map((item) => {
    const statusInfo = DISPUTE_STATUS[item.status] || [item.status, 'outline'];
    const levelKey = item.mediationLevel === 'ADMIN' ? 'ADMIN' : 'HTX';
    const levelBadge = MEDIATION_LEVEL_BADGE[levelKey] || ['Cấp HTX', 'info'];
    const metaText = tab === 'mine'
      ? `Đơn ${shortId(item.bookingId)} · ${fmtTime(item.createdAt)}`
      : levelKey === 'ADMIN'
        ? `Đơn ${shortId(item.bookingId)} · Cấp Quản trị · Sẵn sàng gán hòa giải`
        : `Đơn ${shortId(item.bookingId)} · Cấp HTX · Cần chuyển cấp trước khi gán`;
    return ui.pick({
      title: DISPUTE_REASONS[item.reason] || item.reason,
      meta: h('span', { class: 'row' }, ui.badge(...statusInfo), ui.badge(...levelBadge), h('span', null, metaText)),
      icon: 'gavel',
      selected: Boolean(selectedId && selectedId === item.id.toLowerCase()),
      control: 'none',
      onSelect() {
        ctx.go(url('quan-tri', 'A-03', {
          hang: tab === 'mine' ? 'hoa-giai' : null,
          cap: tab === 'review' && capFilter !== 'all' ? capFilter : null,
          tu: offset || null,
          id: item.id,
        }));
      },
    });
  });

  const pager = h('div', { class: 'btn-row' },
    offset > 0 ? ui.button({
      label: 'Trang trước',
      icon: 'arrow-left',
      href: url('quan-tri', 'A-03', {
        hang: tab === 'mine' ? 'hoa-giai' : null,
        cap: tab === 'review' && capFilter !== 'all' ? capFilter : null,
        tu: Math.max(0, offset - PAGE) || null,
      }),
    }) : null,
    rawPageLen === PAGE ? ui.button({
      label: 'Trang sau',
      icon: 'arrow-right',
      href: url('quan-tri', 'A-03', {
        hang: tab === 'mine' ? 'hoa-giai' : null,
        cap: tab === 'review' && capFilter !== 'all' ? capFilter : null,
        tu: offset + PAGE,
      }),
    }) : null,
    ui.button({ label: 'Tải lại', icon: 'arrows-clockwise', kind: 'ghost', onClick: () => ctx.rerender() }),
  );

  const subFilterTabs = tab === 'review'
    ? ui.tabs({
      active: capFilter,
      items: [
        { value: 'all', label: `Tất cả (${revPage.items.length})` },
        { value: 'admin', label: `Cấp Quản trị (${adminItems.length})` },
        { value: 'htx', label: `Cấp HTX (${htxItems.length})` },
      ],
      onChange(next) {
        ctx.go(url('quan-tri', 'A-03', { cap: next === 'all' ? null : next, tu: offset || null }));
      },
    })
    : null;

  const metrics = ui.summaryLine([
    ['Chờ xem xét (trang này)', revPage.items.length],
    ['Cấp Quản trị (sẵn sàng gán)', adminItems.length],
    ['Cấp HTX (chờ chuyển cấp)', htxItems.length],
    ['Tôi hòa giải / liên quan', minePage.items.length],
  ]);
  const wideMetrics = h('div', { class: 'admin-dispute-metrics' }, metrics);
  const compactMetrics = h('div', { class: 'admin-compact-case-metrics' });
  const metricBreakpoint = globalThis.matchMedia(compactAdmin);
  const moveMetrics = () => (metricBreakpoint.matches ? compactMetrics : wideMetrics).append(metrics);
  const caseTabs = ui.tabs({
    active: tab,
    items: [
      { value: 'review', label: `Xem xét (${revPage.items.length})` },
      { value: 'mine', label: `Tôi hòa giải (${minePage.items.length})` },
    ],
    onChange(next) {
      ctx.go(url('quan-tri', 'A-03', { hang: next === 'mine' ? 'hoa-giai' : null }));
    },
  });
  caseTabs.setAttribute('aria-label', 'Hàng chờ tranh chấp');
  subFilterTabs?.setAttribute('aria-label', 'Cấp hòa giải');
  const leftCard = ui.card({
    title: 'Danh sách vụ việc',
    body: h('div', { class: 'stack-sm' },
      h('div', { class: 'admin-wide-case-tabs' }), compactMetrics,
      activeItems.length
        ? h('div', { class: 'stack-sm', role: 'group', 'aria-label': 'Danh sách tranh chấp' }, listNodes)
        : ui.empty({
          icon: 'gavel',
          title: tab === 'mine' ? 'Chưa có vụ việc bạn hòa giải' : 'Không có vụ việc phù hợp',
          text: tab === 'mine'
            ? 'Vụ việc bạn được gán làm người hòa giải sẽ hiện ở đây kể cả sau khi đóng.'
            : (capFilter === 'all' ? 'Vụ việc đang mở mà bạn không liên quan sẽ hiện ở đây.' : 'Không có vụ việc nào ở cấp lọc này trên trang hiện tại.'),
        }),
      pager),
  });

  const rightNode = selectedId
    ? await disputeDetailNode(ctx, selectedId)
    : ui.empty({ icon: 'gavel', title: 'Chưa chọn vụ việc', text: 'Chọn một vụ việc ở danh sách để xem diễn biến, chuyển cấp, gán người hòa giải hoặc đề xuất phương án.' });

  if (ctx.stale()) return null;
  leftCard.classList.add('admin-dispute-queue');
  moveMetrics();
  metricBreakpoint.addEventListener('change', moveMetrics);
  registerCleanup(() => metricBreakpoint.removeEventListener('change', moveMetrics));
  const queue = compactAdminQueue(leftCard, `Danh sách vụ việc (${activeItems.length})`, !selectedId || !activeItems.length, null,
    h('div', { class: 'stack-sm admin-case-tabs' }, caseTabs, subFilterTabs));
  return h('div', { class: 'stack admin-screen admin-disputes' },
    ui.screenHead({
      title: 'Trọng tài tranh chấp',
      sub: 'Kiểm tra hồ sơ chuyển cấp và gán người hòa giải độc lập.',
    }),
    wideMetrics,
    h('div', { class: 'admin-split' }, queue, rightNode));
}

function parameterField(input, options) {
  const field = ui.field({ ...options, input, requiredMark: true });
  const hint = input.getAttribute('aria-describedby');
  const error = h('p', { class: 'field__error', id: `${input.id}-error`, role: 'alert', hidden: true });
  field.append(error);
  function feedback(text = '') {
    error.textContent = text;
    error.hidden = !text;
    field.classList.toggle('field--invalid', Boolean(text));
    if (text) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    const described = [hint, text ? error.id : null].filter(Boolean).join(' ');
    if (described) input.setAttribute('aria-describedby', described);
    else input.removeAttribute('aria-describedby');
  }
  input.addEventListener('input', () => feedback());
  return { field, feedback, fail(text) {
    feedback(text);
    input.focus({ preventScroll: true });
    field.scrollIntoView({ block: 'center' });
    return false;
  } };
}

function parameterNumberError(key, value) {
  if (!Object.hasOwn(PARAM_LIMITS, key)) return `Khóa JSON không được hỗ trợ: ${key}.`;
  const [label, unit] = PARAM_READ[key];
  const [min, max] = PARAM_LIMITS[key];
  if (!Number.isFinite(value)) return `${label} phải là một số hữu hạn.`;
  if (value < min || value > max) {
    return `${label} phải từ ${paramReadText(key, min).num} đến ${paramReadText(key, max).num} ${unit}.`;
  }
  return '';
}

async function platformParametersScreen(ctx) {
  const section = ctx.params.muc === 'dich-vu' ? 'services' : 'params';
  const switcher = h('nav', { class: 'seg admin-settings-switcher', 'aria-label': 'Mục cài đặt' },
    h('a', { href: url('quan-tri', 'A-04'), 'aria-current': section === 'params' ? 'page' : null }, 'Tham số vận hành'),
    h('a', { href: url('quan-tri', 'A-04', { muc: 'dich-vu' }), 'aria-current': section === 'services' ? 'page' : null }, 'Danh mục dịch vụ & đơn giá'));
  if (section === 'services') {
    return h('div', { class: 'stack admin-screen admin-settings' },
      ui.screenHead({ title: 'Danh mục dịch vụ và đơn giá', sub: 'Quản trị viên tạo, chỉnh sửa và ngừng mở dịch vụ giá thật (real-labelled). Dữ liệu mô phỏng giữ nguyên nhãn riêng.' }),
      switcher,
      await renderServiceManagement(ctx));
  }

  const { data } = await ctx.api.request('GET', '/api/admin/platform-parameters', { auth: true });
  const entries = Object.entries(data.effective.values || {});
  const dispatchKeys = new Set(['clusterMinHa', 'clusterTargetHa', 'clusterMaxHa', 'droneMinHa', 'radiusM', 'dtDays', 'tier1Km', 'tier2Km', 'round1Hours', 'depositHours', 'disputeHours']);
  const groups = [
    ['Gom cụm, điều phối và thời hạn', entries.filter(([key]) => dispatchKeys.has(key))],
    ['Đơn giá, phụ phí và tỷ lệ', entries.filter(([key]) => Object.hasOwn(PARAM_READ, key) && !dispatchKeys.has(key))],
    ['Tham số khác', entries.filter(([key]) => !Object.hasOwn(PARAM_READ, key))],
  ];
  const readback = h('div', { class: 'stack' }, groups.filter(([, rows]) => rows.length).map(([label, rows]) => {
    const list = ui.kv(rows.map(([key, value]) => paramReadRow(key, value)));
    list.classList.add('param-read');
    return h('div', { class: 'stack-sm' }, h('h3', null, label), list);
  }));
  if (ctx.stale()) return null;
  const note = ui.textarea({ name: 'note', rows: 1, maxlength: 500 });
  const noteField = parameterField(note, { label: 'Lý do thay đổi', required: true });
  const valuesArea = ui.textarea({ name: 'values', rows: 3, maxlength: 4000, value: JSON.stringify(data.effective.values || {}, null, 2) });
  const jsonField = parameterField(valuesArea, { label: 'Tham số dạng JSON', required: true,
    hint: 'Dùng khóa được hỗ trợ và số trong giới hạn máy chủ.' });
  const editorMode = globalThis.matchMedia(approvalDesktop);
  const jsonSummary = h('summary', null, 'Tham số dạng JSON (tất cả giá trị)');
  const advanced = h('details', { class: 'admin-param-json', open: !editorMode.matches }, jsonSummary, jsonField.field);
  const quickHelp = h('p', { class: 'small muted', id: 'admin-param-quick-help', hidden: true },
    'Sửa JSON trước khi dùng các ô nhập nhanh.');
  const quick = new Map();
  for (const key of ['clusterMinHa', 'tier1Km', 'round1Hours']) {
    if (typeof data.effective.values?.[key] !== 'number') continue;
    const [label, unit] = PARAM_READ[key];
    const [min, max] = PARAM_LIMITS[key];
    const input = ui.input({ name: key, type: 'number', min, max, step: 'any', value: data.effective.values[key] });
    const field = parameterField(input, { label: `${label} (${unit})` });
    quick.set(key, { input, ...field });
    input.addEventListener('input', () => {
      const values = parseDraft();
      if (input.readOnly || !values) return;
      // Keep the invalid draft across a breakpoint change; never send a null value.
      values[key] = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : null;
      valuesArea.value = JSON.stringify(values, null, 2);
      jsonField.feedback();
    });
  }
  const quickValues = h('fieldset', { class: 'admin-param-quick admin-desktop-only', 'aria-describedby': quickHelp.id },
    h('legend', null, 'Gom cụm và phát gói'), quickHelp, [...quick.values()].map(({ field }) => field));

  function parseDraft() {
    try {
      const values = JSON.parse(valuesArea.value);
      return isObj(values) ? values : null;
    } catch { return null; }
  }
  function syncQuick() {
    const values = parseDraft();
    // Re-serializing an unrepresentable number would silently turn it into null.
    const locked = !values || Object.values(values).some((value) => value !== null && !Number.isFinite(value));
    quickHelp.hidden = !locked;
    for (const [key, { input, feedback }] of quick) {
      input.readOnly = locked;
      input.value = Number.isFinite(values?.[key]) ? values[key] : '';
      feedback();
    }
  }
  valuesArea.addEventListener('input', syncQuick);
  syncQuick();
  const compactRead = globalThis.matchMedia(compactAdmin);
  const preview = ui.kv(['radiusM', 'clusterMinHa'].filter((key) => Object.hasOwn(data.effective.values || {}, key))
    .map((key) => paramReadRow(key, data.effective.values[key])));
  preview.classList.add('admin-param-preview');
  const summary = h('summary', null, preview.childElementCount ? preview : null,
    h('span', { class: preview.childElementCount ? 'sr-only' : null }, 'Xem tất cả giá trị'), ui.icon('caret-right'));
  const valuesReadback = h('details', { class: 'admin-param-readback', open: !compactRead.matches }, summary, readback);
  const expandReadback = () => {
    if (!compactRead.matches) valuesReadback.open = true;
  };
  compactRead.addEventListener('change', expandReadback);
  registerCleanup(() => compactRead.removeEventListener('change', expandReadback));
  const toggleEditor = () => {
    if (editorMode.matches) return;
    const active = globalThis.document.activeElement;
    advanced.open = true;
    if (active === jsonSummary || quickValues.contains(active)) valuesArea.focus();
  };
  editorMode.addEventListener('change', toggleEditor);
  registerCleanup(() => editorMode.removeEventListener('change', toggleEditor));

  function jsonError(text) {
    advanced.open = true;
    return jsonField.fail(text);
  }
  const form = apiForm({ submitLabel: 'Lưu phiên bản giả định', fields: [quick.size ? quickValues : null, advanced, noteField.field], async run() {
    if (ctx.stale()) return false;
    const values = parseDraft();
    if (!values) return jsonError('JSON chưa hợp lệ. Nhập một đối tượng gồm các cặp khóa và giá trị.');
    const entries = Object.entries(values);
    if (!entries.length) return jsonError('Nhập ít nhất một tham số JSON.');
    for (const [key, value] of entries) {
      const error = parameterNumberError(key, value);
      if (!error) continue;
      const target = quick.get(key);
      if (editorMode.matches && target && !target.input.readOnly) {
        return target.fail(value === null ? `Nhập ${PARAM_READ[key][0].toLowerCase()}.` : error);
      }
      return jsonError(error);
    }
    const reason = note.value.trim();
    if (!reason) return noteField.fail('Nhập lý do thay đổi.');
    if ([...reason].length > 500) return noteField.fail('Lý do thay đổi tối đa 500 ký tự.');
    await ctx.api.request('PUT', '/api/admin/platform-parameters', { auth: true, body: { values, note: reason } });
    return true;
  }, onDone(saved) { if (saved && !ctx.stale()) { ctx.toast('Đã lưu phiên bản tham số.', 'ok'); ctx.rerender(); } } });
  return h('div', { class: 'stack admin-screen admin-settings' },
    ui.screenHead({ title: 'Tham số vận hành', sub: 'Quản lý các giá trị giả định.' }),
    switcher,
    h('div', { class: 'admin-param-warning' }, ui.banner({ tone: 'warn', text: 'Chưa xác nhận qua khảo sát. Không phải mức phí thực thu.' })),
    h('div', { class: 'admin-settings-panels' },
      ui.card({ title: `Phiên bản ${data.effective.version}`, subtitle: data.effective.createdAt ? fmtTime(data.effective.createdAt) : 'Chưa lưu phiên bản', body: valuesReadback }),
      ui.card({ title: 'Cập nhật tham số', body: form })),
    ui.card({ title: 'Lịch sử phiên bản', body: ui.table({
      rows: data.history,
      emptyTitle: 'Chưa có phiên bản tham số đã lưu',
      emptyText: 'Các thay đổi tham số giả định sẽ được lưu theo phiên bản tại đây.',
      cols: [
        { key: 'version', label: 'Phiên bản' },
        { key: 'note', label: 'Lý do', render: (r) => h('span', { class: 'admin-wrap-text' }, r.note || '') },
        { key: 'created_at', label: 'Thời điểm', render: (r) => h('span', { class: 'small muted', title: r.created_at }, isInstant(r.created_at) ? fmtTime(r.created_at) : String(r.created_at || '')) },
      ],
    }) }));
}

const COMPLIANCE_SOURCE = new Map([
  ['recruitment', 'Tuyển thợ'],
  ['job_report', 'Báo cáo tin tuyển'],
  ['parameters', 'Tham số vận hành'],
]);
const COMPLIANCE_ACTION = new Map([
  ['PARAMETERS_CHANGED', 'Đã lưu phiên bản tham số giả định'], ['PARAMETERS_UPDATED', 'Đã cập nhật tham số giả định'],
  ['JOB_CLOSED', 'Đã đóng tin tuyển'],
  ['job.created', 'Đăng tin tuyển thợ'], ['job.closed', 'Đóng tin tuyển thợ'],
  ['application.created', 'Thợ nộp đơn ứng tuyển'], ['application.offered', 'Gửi đề nghị nhận việc'],
  ['application.withdrawn', 'Thợ rút đơn ứng tuyển'],
  ['offer.created', 'Tạo đề nghị nhận việc'],
  ['offer.accepted', 'Thợ đồng ý nhận việc'], ['offer.declined', 'Thợ từ chối đề nghị'],
]);
const COMPLIANCE_STATUS = new Map([
  ['OPEN', ['Đang mở', 'info']], ['CLOSED', ['Đã đóng', 'outline']],
  ['APPLIED', ['Đã ứng tuyển', 'idle']], ['OFFERED', ['Đã gửi đề nghị', 'warn']],
  ['ACCEPTED', ['Đã nhận việc', 'ok']], ['DECLINED', ['Đã từ chối', 'outline']],
  ['WITHDRAWN', ['Đã rút đơn', 'outline']], ['REVIEWED', ['Đã xem xét', 'ok']],
  ['DISMISSED', ['Đã bác', 'outline']],
]);
const REPORT_EVENT = new Map([
  ['OPEN', 'Đã nhận báo cáo tin tuyển'], ['REVIEWED', 'Đã xem xét báo cáo tin tuyển'],
  ['DISMISSED', 'Đã bác báo cáo tin tuyển'],
]);

async function complianceScreen(ctx) {
  const { data } = await ctx.api.request('GET', '/api/admin/compliance-status', { auth: true });
  const items = Array.isArray(data?.items) ? data.items : [];
  return h('div', { class: 'stack admin-screen admin-compliance' },
    ui.screenHead({ title: 'Trạng thái tuân thủ', sub: 'Danh sách sự kiện đã lưu để theo dõi vận hành.' }),
    ui.banner({ tone: 'warn', title: 'Không phải chứng nhận pháp lý', text: 'Chỉ xem tối đa 200 sự kiện mới nhất từ các nhật ký được kết nối.' }),
    items.length ? h('dl', { class: 'admin-compliance-metrics admin-desktop-only', 'aria-label': 'Tóm tắt sự kiện đã tải' },
      [['Sự kiện đã tải', items.length], ['Nguồn nhật ký', new Set(items.map((r) => r.source).filter(Boolean)).size],
        ['Sự kiện mới nhất', isInstant(items[0].created_at) ? fmtTime(items[0].created_at) : 'Không có thời điểm']]
        .map(([label, value]) => h('div', null, h('dt', null, label), h('dd', null, value)))) : null,
    ui.card({ title: 'Nhật ký sự kiện', body: ui.table({
      rows: items,
      emptyTitle: 'Chưa có sự kiện tuân thủ nào',
      emptyText: 'Nhật ký thay đổi tham số, tuyển dụng và báo cáo tin tuyển sẽ hiện ở đây.',
      cols: [
        { key: 'source', label: 'Nguồn', render: (r) => h('span', { class: 'admin-wrap-text', title: r.source || '' }, COMPLIANCE_SOURCE.get(r.source) || r.source || '') },
        { key: 'action', label: 'Sự kiện', render: (r) => {
          const action = r.source === 'job_report' ? REPORT_EVENT.get(r.action) : COMPLIANCE_ACTION.get(r.action);
          return h('span', { class: 'admin-wrap-text' }, action ? h('strong', { class: 'admin-log-label' }, action) : null,
            h('span', { class: action ? 'admin-log-code small muted' : 'admin-log-code' }, r.action || 'Không có mã sự kiện'));
        } },
        { key: 'to_status', label: 'Trạng thái', render: (r) => {
          const st = COMPLIANCE_STATUS.get(r.to_status);
          return st ? ui.badge(st[0], st[1]) : h('span', { class: 'admin-wrap-text' }, r.to_status || '');
        } },
        { key: 'created_at', label: 'Thời điểm', render: (r) => h('span', { class: 'small muted', title: r.created_at }, isInstant(r.created_at) ? fmtTime(r.created_at) : String(r.created_at || '')) },
      ],
    }) }));
}

async function jobReportsScreen(ctx) {
  const limit = 20;
  const ids = requestedIds();
  const explicitId = ids.length > 0;
  const reportId = ids.length === 1 && isUuid(ids[0]) ? ids[0].toLowerCase() : null;
  const rawOffset = Number(ctx.params.offset ?? 0);
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 10000 ? rawOffset : 0;
  let data;
  try {
    ({ data } = await ctx.api.request('GET', `/api/admin/job-reports?limit=${limit}&offset=${offset}`, { auth: true }));
  } catch (err) {
    if (err instanceof ApiError && (err.status === 403 || err.status === 401)) {
      return ui.empty({ icon: 'lock', title: 'Không có quyền xem báo cáo tin tuyển', text: apiRefusalMessage(err) });
    }
    return ui.errorState({ title: 'Chưa tải được danh sách báo cáo', text: apiRefusalMessage(err), retry: () => ctx.rerender() });
  }
  const items = Array.isArray(data?.items) ? data.items : null;
  if (!items) throw badResponse();
  if (ctx.stale()) return null;
  const statuses = { OPEN: ['Chờ xem xét', 'warn'], REVIEWED: ['Đã xem xét', 'ok'], DISMISSED: ['Đã bác báo cáo', 'outline'] };
  const selected = explicitId ? (reportId && items.find((r) => r.id === reportId)) : items[0];
  const reportStatus = (r) => statuses[r.status] ?? ['Chưa rõ', 'outline'];
  const pending = items.filter((r) => r.status === 'OPEN').length;
  const detail = (r) => {
    const note = ui.textarea({ name: 'reviewNote', rows: 2, maxlength: 1000 });
    const reviewAlert = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
    const decide = (label, status) => apiButton({
      label, kind: status === 'REVIEWED' ? 'primary' : 'secondary',
      async run() {
        if (ctx.stale()) return null;
        reviewAlert.hidden = true;
        const noteText = note.value.trim();
        if ([...noteText].length > 1000) {
          ui.clearToasts();
          reviewAlert.textContent = 'Ghi chú xét duyệt tối đa 1000 ký tự.';
          reviewAlert.hidden = false;
          note.focus();
          return null;
        }
        try {
          return await ctx.api.request('POST', `/api/admin/job-reports/${r.id}/review`, { auth: true, body: { status, note: noteText } });
        } catch (err) {
          if (ctx.stale()) return null;
          ui.clearToasts();
          reviewAlert.textContent = apiRefusalMessage(err);
          reviewAlert.hidden = false;
          reviewAlert.focus?.();
          return null;
        }
      },
      onDone: (res) => { if (res && !ctx.stale()) ctx.rerender(); },
    });
    const review = r.status === 'OPEN' ? h('div', { class: 'stack-sm admin-report-actions' },
      h('h3', null, 'Xem xét báo cáo'),
      ui.field({ label: 'Ghi chú xét duyệt', hint: 'Không bắt buộc, tối đa 1000 ký tự.', input: note }),
      h('div', { class: 'btn-row' }, decide('Ghi nhận đã xem xét', 'REVIEWED'), decide('Bác báo cáo', 'DISMISSED')),
      reviewAlert) : null;
    const reason = ui.textarea({ name: 'closeReason', rows: 2, maxlength: 1000 });
    const closeAlert = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
    const close = r.job_status === 'OPEN' ? h('div', { class: 'stack-sm admin-report-actions' },
      h('h3', null, 'Đóng tin đang mở'),
      h('p', { class: 'small muted' }, 'Tin ngừng nhận hồ sơ mới. Các đề nghị đã được nhận vẫn giữ nguyên.'),
      ui.field({ label: 'Lý do đóng tin', hint: 'Bắt buộc, từ 1 đến 1000 ký tự.', input: reason, required: true }),
      apiButton({
        label: 'Đóng tin tuyển', kind: 'danger',
        confirm: {
          title: 'Đóng tin tuyển?',
          text: h('span', { class: 'admin-wrap-text' }, `“${r.title}” (mã tin: ${r.job_id}). Tin ngừng nhận hồ sơ mới. Các đề nghị đã được nhận vẫn giữ nguyên.`),
        },
        async run() {
          if (ctx.stale()) return null;
          closeAlert.hidden = true;
          const text = reason.value.trim();
          if (!text || [...text].length > 1000) {
            ui.clearToasts();
            closeAlert.textContent = 'Nhập lý do đóng tin từ 1 đến 1000 ký tự.';
            closeAlert.hidden = false;
            reason.focus();
            return null;
          }
          try {
            return await ctx.api.request('POST', `/api/admin/jobs/${r.job_id}/close`, { auth: true, body: { reason: text } });
          } catch (err) {
            if (ctx.stale()) return null;
            ui.clearToasts();
            closeAlert.textContent = apiRefusalMessage(err);
            closeAlert.hidden = false;
            closeAlert.focus?.();
            return null;
          }
        },
        onDone: (res) => { if (res && !ctx.stale()) ctx.rerender(); },
      }),
      closeAlert) : null;
    const [stLabel, stTone] = reportStatus(r);
    return ui.card({ title: h('span', { class: 'admin-wrap-text' }, r.title), body: h('div', { class: 'stack-sm' },
      h('div', { class: 'row' }, ui.badge(stLabel, stTone), ui.badge(r.job_status === 'OPEN' ? 'Tin đang mở' : 'Tin đã đóng', r.job_status === 'OPEN' ? 'info' : 'outline')),
      h('div', { class: 'admin-report-facts' }, ui.kv([
        ['Mã tin', h('span', { class: 'mono' }, shortId(r.job_id))],
        ['Mã báo cáo', h('span', { class: 'mono' }, shortId(r.id))],
        isInstant(r.created_at) ? ['Ngày báo', h('time', { datetime: r.created_at }, fmtTime(r.created_at))] : null,
      ])),
      h('p', { class: 'admin-wrap-text' }, r.reason),
      r.review_note ? h('p', { class: 'muted admin-wrap-text' }, `Ghi chú: ${r.review_note}`) : null,
      review,
      close) });
  };
  const pageUrl = (pageOffset) => {
    const href = url('quan-tri', 'A-06', { offset: pageOffset || null, id: reportId });
    // Keep invalid selection explicit without copying malformed input into links.
    return explicitId && !reportId ? `${href}${pageOffset ? '&' : '?'}id=` : href;
  };
  const pager = h('div', { class: 'btn-row' },
    offset > 0 ? ui.button({ label: 'Trang trước', icon: 'arrow-left', href: pageUrl(Math.max(0, offset - limit)) }) : null,
    items.length === limit && offset + limit <= 10000 ? ui.button({ label: 'Trang sau', icon: 'arrow-right', href: pageUrl(offset + limit) }) : null,
    ui.button({ label: 'Tải lại', icon: 'arrows-clockwise', kind: 'ghost', onClick: () => ctx.rerender() }));
  const queue = ui.card({ title: h('span', null, 'Hàng chờ báo cáo', h('span', { class: 'admin-desktop-only' }, ` (${pending} chờ xem xét trên trang này)`)), body: h('div', { class: 'stack-sm' },
    items.length ? ui.table({ caption: 'Báo cáo tin tuyển trên trang này', rows: items, cols: [
      { label: 'Tin tuyển', render: (r) => h('a', {
        class: 'admin-queue-link', href: url('quan-tri', 'A-06', { offset: offset || null, id: r.id }),
        'aria-current': r === selected ? 'true' : null,
      }, r.title, h('span', { class: 'small muted' }, `Mã báo cáo: ${shortId(r.id)}`)) },
      { key: 'reason', label: 'Nội dung báo cáo' },
      { label: 'Gửi lúc', render: (r) => isInstant(r.created_at) ? h('time', { datetime: r.created_at }, fmtTime(r.created_at)) : 'Chưa có thời điểm' },
      { label: 'Trạng thái báo cáo', render: (r) => ui.badge(...reportStatus(r)) },
    ] }) : ui.empty({ icon: 'flag', title: 'Không có báo cáo trên trang này', text: 'Báo cáo do thợ gửi sẽ hiện ở đây.' }),
    pager) });
  queue.classList.add('admin-report-queue');
  const queueSection = selected ? compactAdminQueue(queue, `Hàng chờ báo cáo (${items.length})`, false) : queue;
  return h('div', { class: 'stack admin-screen admin-moderation' },
    ui.screenHead({ title: 'Báo cáo tin tuyển', sub: 'Xem xét báo cáo không tự đóng tin hoặc thay đổi đề nghị đã được nhận.' }),
    ui.summaryLine([['Trang', Math.floor(offset / limit) + 1], ['Hiển thị', items.length], ['Chờ xem xét', items.filter((r) => r.status === 'OPEN').length]]),
    explicitId && !selected ? h('div', { class: 'admin-report-selection-warning', role: 'status' }, ui.banner({
      tone: 'warn',
      title: reportId ? 'Báo cáo được yêu cầu không có trên trang này' : 'Mã báo cáo không hợp lệ',
      text: items.length ? 'Chọn báo cáo trong hàng chờ hoặc chuyển trang để tìm.' : 'Chuyển trang hoặc tải lại hàng chờ để tìm báo cáo.',
    })) : null,
    selected ? h('div', { class: 'admin-split' }, queueSection, detail(selected)) : queue);
}

export const screens = [
  { code: 'A-01', title: 'Duyệt hồ sơ', render: roleRequestsScreen },
  { code: 'A-03', title: 'Trọng tài', render: disputeReviewScreen },
  { code: 'A-04', title: 'Tham số vận hành', render: platformParametersScreen },
  { code: 'A-05', title: 'Trạng thái tuân thủ', render: complianceScreen },
  { code: 'A-06', title: 'Báo cáo tin tuyển', render: jobReportsScreen },
];
