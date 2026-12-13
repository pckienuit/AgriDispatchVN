// Quan ly danh muc dich vu va don gia that (DEV-54 / DEV-41) cho Quan tri vien va Chu may.
// Chi dung API /api/services; giu nguyen nhan synthetic, chi gan real-labelled tu phan hoi may chu.
import { ApiError } from '../../api.js';
import { ui } from '../kit/ui.js';
import { apiButton, apiForm, errorText } from '../app/actions.js';

const h = ui.h;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_DIGITS_RE = /^[1-9]\d{0,15}$/;
const VND_FMT = new Intl.NumberFormat('vi-VN');

export const MAX_PRICE_PER_HA_VND = 9223372036854775n;
export const MACHINE_TYPES = Object.freeze(['harvester', 'tractor', 'drone']);

export const MACHINE_TYPE_LABELS = Object.freeze({
  harvester: 'Máy gặt đập liên hợp',
  tractor: 'Máy cày, bừa',
  drone: 'Drone phun thuốc',
});

const MACHINE_ICONS = {
  harvester: 'plant',
  tractor: 'tractor',
  drone: 'drone',
};

const FIELD_LABELS = {
  name: 'Tên dịch vụ',
  unit: 'Đơn vị tính',
  pricePerHaVnd: 'Đơn giá (VND/ha)',
  machineType: 'Loại máy',
  active: 'Trạng thái mở',
  description: 'Mô tả',
};

const sessionOwnedIds = new Map();
const sessionInactiveServices = new Map();

function scopedSet(store, userId, Factory) {
  const key = typeof userId === 'string' ? userId.toLowerCase() : '';
  if (!key) return new Factory();
  if (!store.has(key)) {
    while (store.size >= 8) store.delete(store.keys().next().value);
    store.set(key, new Factory());
  }
  return store.get(key);
}

export function validatePricePerHaVnd(value) {
  const raw = typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : (typeof value === 'string' ? value.trim() : '');
  if (!POSITIVE_DIGITS_RE.test(raw)) {
    return { error: 'Nhập đơn giá là số nguyên dương (không có dấu phân cách hoặc số 0 ở đầu).', value: null };
  }
  const big = BigInt(raw);
  if (big < 1n || big > MAX_PRICE_PER_HA_VND) {
    return { error: `Đơn giá tối đa là ${VND_FMT.format(MAX_PRICE_PER_HA_VND)} đ/ha.`, value: null };
  }
  return { error: null, value: raw };
}

export function formatServicePriceVnd(value) {
  const check = validatePricePerHaVnd(value);
  if (check.error) return 'Chưa rõ đơn giá';
  return `${VND_FMT.format(BigInt(check.value))} đ/ha`;
}

export function serviceDataLabelInfo(dataLabel) {
  if (dataLabel === 'real-labelled') {
    return { label: 'Giá thật', tone: 'ok', icon: 'seal-check', raw: 'real-labelled' };
  }
  if (dataLabel === 'synthetic') {
    return { label: 'Giá mô phỏng', tone: 'outline', icon: 'flask', raw: 'synthetic' };
  }
  return { label: 'Chưa có nhãn giá', tone: 'idle', icon: 'question', raw: 'unknown' };
}

function validateBoundedText(value, fieldLabel, max, { required = false } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.includes('\0')) return { error: `${fieldLabel} chứa ký tự không hợp lệ.`, value: null };
  if (!text) {
    if (required) return { error: `Nhập ${fieldLabel.toLowerCase()}.`, value: null };
    return { error: null, value: null };
  }
  if ([...text].length > max) return { error: `${fieldLabel} tối đa ${max} ký tự.`, value: null };
  return { error: null, value: text };
}

export function validateServiceCreateInput(raw = {}) {
  const nameCheck = validateBoundedText(raw.name, 'Tên dịch vụ', 160, { required: true });
  if (nameCheck.error) return { error: nameCheck.error, field: 'name', payload: null };

  const unit = typeof raw.unit === 'string' ? raw.unit.trim() : 'ha';
  if (unit !== 'ha') return { error: 'Hợp đồng API hiện tại chỉ hỗ trợ đơn vị ha.', field: 'unit', payload: null };

  const priceCheck = validatePricePerHaVnd(raw.pricePerHaVnd);
  if (priceCheck.error) return { error: priceCheck.error, field: 'pricePerHaVnd', payload: null };

  const machineType = typeof raw.machineType === 'string' ? raw.machineType.trim() : '';
  if (!MACHINE_TYPES.includes(machineType)) {
    return { error: 'Chọn loại máy hợp lệ (harvester, tractor hoặc drone).', field: 'machineType', payload: null };
  }

  const descCheck = validateBoundedText(raw.description, 'Mô tả', 1000, { required: false });
  if (descCheck.error) return { error: descCheck.error, field: 'description', payload: null };

  const active = raw.active === undefined ? true : Boolean(raw.active);

  return {
    error: null,
    field: null,
    payload: {
      name: nameCheck.value,
      unit: 'ha',
      pricePerHaVnd: priceCheck.value,
      machineType,
      active,
      description: descCheck.value,
    },
  };
}

export function validateServicePatchInput(raw = {}, existing = null) {
  const payload = {};
  if (raw.name !== undefined) {
    const nameCheck = validateBoundedText(raw.name, 'Tên dịch vụ', 160, { required: true });
    if (nameCheck.error) return { error: nameCheck.error, field: 'name', payload: null };
    if (!existing || nameCheck.value !== existing.name) payload.name = nameCheck.value;
  }
  if (raw.unit !== undefined) {
    const unit = typeof raw.unit === 'string' ? raw.unit.trim() : '';
    if (unit !== 'ha') return { error: 'Hợp đồng API hiện tại chỉ hỗ trợ đơn vị ha.', field: 'unit', payload: null };
    if (!existing || unit !== (existing.unit || 'ha')) payload.unit = unit;
  }
  if (raw.pricePerHaVnd !== undefined) {
    const priceCheck = validatePricePerHaVnd(raw.pricePerHaVnd);
    if (priceCheck.error) return { error: priceCheck.error, field: 'pricePerHaVnd', payload: null };
    if (!existing || priceCheck.value !== String(existing.pricePerHaVnd)) payload.pricePerHaVnd = priceCheck.value;
  }
  if (raw.active !== undefined) {
    const active = Boolean(raw.active);
    if (!existing || active !== Boolean(existing.active)) payload.active = active;
  }
  if (raw.description !== undefined) {
    const descCheck = validateBoundedText(raw.description, 'Mô tả', 1000, { required: false });
    if (descCheck.error) return { error: descCheck.error, field: 'description', payload: null };
    const prevDesc = existing?.description ?? null;
    if (!existing || descCheck.value !== prevDesc) payload.description = descCheck.value;
  }

  if (Object.keys(payload).length === 0) {
    return { error: 'Chưa có thay đổi nào so với dữ liệu hiện tại.', field: null, payload: null };
  }
  return { error: null, field: null, payload };
}

export function canManageServices(user) {
  const roles = Array.isArray(user?.roles) ? user.roles : [];
  return roles.includes('admin') || roles.includes('provider');
}

export function canModifyService(user, service, ownedIds = null) {
  if (!canManageServices(user)) {
    return { allowed: false, uncertainOwner: false, reason: 'Chỉ Quản trị viên hoặc Chủ máy mới có quyền thao tác danh mục dịch vụ.' };
  }
  const roles = user.roles;
  if (roles.includes('admin')) return { allowed: true, uncertainOwner: false, reason: null };
  if (service?.dataLabel !== 'real-labelled') {
    return { allowed: false, uncertainOwner: false, reason: 'Dịch vụ mô phỏng do hệ thống tạo; chỉ Quản trị viên mới được chỉnh sửa hoặc ngừng mở.' };
  }
  if (ownedIds instanceof Set && !ownedIds.has(service.id)) {
    return {
      allowed: true,
      uncertainOwner: true,
      reason: 'Chỉ sửa hoặc ngừng được dịch vụ do tài khoản của bạn tạo; máy chủ sẽ từ chối nếu thuộc chủ máy khác.',
    };
  }
  return { allowed: true, uncertainOwner: false, reason: null };
}

export function serviceRefusalText(error) {
  if (error instanceof ApiError) {
    if (error.code === 'FORBIDDEN') return 'Tài khoản này không có quyền quản lý danh mục dịch vụ.';
    if (error.code === 'UNAUTHENTICATED') return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
    if (error.code === 'NOT_FOUND') return 'Không tìm thấy dịch vụ này, dịch vụ đã ngừng mở hoặc không thuộc quyền sở hữu của bạn.';
    if (error.code === 'UNKNOWN_FIELD') return 'Dữ liệu gửi lên có trường không được phép sửa (ví dụ loại máy hoặc nhãn nguồn).';
    if (error.code === 'INVALID_BODY') return 'Nội dung cập nhật chưa hợp lệ hoặc chưa có thay đổi.';
    if (error.code === 'INVALID_ID') return 'Mã dịch vụ không đúng định dạng UUID.';
    if (error.code === 'VALIDATION_FAILED') {
      const label = error.field && FIELD_LABELS[error.field];
      return label ? `${label} chưa hợp lệ theo quy tắc máy chủ.` : 'Thông tin dịch vụ chưa hợp lệ. Kiểm tra lại rồi gửi.';
    }
  }
  return errorText(error);
}

function validServiceDto(s) {
  return s && typeof s === 'object' && UUID_RE.test(s.id || '') && typeof s.name === 'string' && typeof s.pricePerHaVnd === 'string';
}

function serviceIconName(service) {
  if (service?.machineType && MACHINE_ICONS[service.machineType]) return MACHINE_ICONS[service.machineType];
  if (service?.code === 'harvest-combine') return 'plant';
  if (service?.code === 'tillage-tractor') return 'tractor';
  if (service?.code === 'drone-spray') return 'drone';
  return 'wrench';
}

function serviceCard(ctx, service, { owned, inactiveStore, onChanged, isEditing, onToggleEdit }) {
  const labelInfo = serviceDataLabelInfo(service.dataLabel);
  const perm = canModifyService(ctx.user, service, owned);
  const machineLabel = service.machineType ? (MACHINE_TYPE_LABELS[service.machineType] || service.machineType) : 'Dữ liệu hạt giống (không đổi được loại máy)';

  const kvRows = [
    ['Đơn giá', h('span', { class: 'num' }, formatServicePriceVnd(service.pricePerHaVnd))],
    ['Nhãn nguồn dữ liệu', h('span', { class: 'row' }, ui.badge(labelInfo.label, labelInfo.tone, labelInfo.icon), h('code', { class: 'small' }, labelInfo.raw))],
    ['Loại máy', machineLabel],
    ['Đơn vị', service.unit || 'ha'],
    ['Mã dịch vụ', h('span', { class: 'mono', title: service.id }, service.code || service.id.slice(0, 8))],
    service.description ? ['Mô tả', h('span', { class: 'admin-wrap-text' }, service.description)] : null,
  ];

  let actionNode;
  let editPanel = null;

  if (!perm.allowed) {
    actionNode = h('div', { class: 'stack-sm' },
      ui.note({ tone: 'info', icon: 'lock', text: perm.reason }),
      h('div', { class: 'btn-row' },
        ui.button({ label: 'Chỉnh sửa', icon: 'pencil-simple-line', kind: 'secondary', disabled: true, title: perm.reason }),
        ui.button({ label: 'Ngừng mở', icon: 'prohibit', kind: 'danger', disabled: true, title: perm.reason })));
  } else if (service.active === false) {
    const reactivateAlert = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
    actionNode = h('div', { class: 'stack-sm' },
      apiButton({
        label: 'Bật lại dịch vụ',
        icon: 'check',
        kind: 'primary',
        async run() {
          reactivateAlert.hidden = true;
          try {
            const { data } = await ctx.api.request('PATCH', `/api/services/${service.id}`, { auth: true, body: { active: true } });
            inactiveStore.delete(service.id);
            owned.add(service.id);
            return data.service;
          } catch (err) {
            ui.clearToasts();
            reactivateAlert.textContent = serviceRefusalText(err);
            reactivateAlert.hidden = false;
            reactivateAlert.focus?.();
            return null;
          }
        },
        onDone(res) {
          if (!res) return;
          ctx.toast('Đã bật lại dịch vụ trên danh mục công khai.', 'ok');
          onChanged();
        },
      }),
      reactivateAlert);
  } else {
    const editBtn = ui.button({
      label: isEditing ? 'Đóng biểu mẫu sửa' : 'Chỉnh sửa',
      icon: isEditing ? 'x' : 'pencil-simple-line',
      kind: 'secondary',
      onClick: () => onToggleEdit(isEditing ? null : service.id),
    });

    const deactAlert = h('p', { class: 'msg msg--error', role: 'alert', tabindex: '-1', hidden: true });
    const deactivateBtn = apiButton({
      label: 'Ngừng mở',
      icon: 'prohibit',
      kind: 'danger',
      confirm: {
        title: 'Ngừng mở dịch vụ này?',
        text: `"${service.name}" sẽ không còn xuất hiện trên danh mục công khai và không thể đặt đơn mới. Các đơn đã tạo trước đó vẫn giữ nguyên đơn giá.`,
        confirmLabel: 'Ngừng mở',
      },
      async run() {
        deactAlert.hidden = true;
        try {
          const { data } = await ctx.api.request('DELETE', `/api/services/${service.id}`, { auth: true });
          if (data?.service) inactiveStore.set(service.id, data.service);
          return data?.service;
        } catch (err) {
          ui.clearToasts();
          deactAlert.textContent = serviceRefusalText(err);
          deactAlert.hidden = false;
          deactAlert.focus?.();
          return null;
        }
      },
      onDone(res) {
        if (!res) return;
        ctx.toast('Đã ngừng mở dịch vụ.', 'ok');
        onChanged();
      },
    });

    actionNode = h('div', { class: 'stack-sm' },
      perm.uncertainOwner ? ui.note({ tone: 'info', text: perm.reason }) : null,
      h('div', { class: 'btn-row' }, editBtn, deactivateBtn),
      deactAlert);

    if (isEditing) {
      const nameIn = ui.input({ name: 'name', maxlength: 160, value: service.name });
      const priceIn = ui.input({ name: 'pricePerHaVnd', inputmode: 'numeric', maxlength: 16, mono: true, value: String(service.pricePerHaVnd) });
      const descIn = ui.textarea({ name: 'description', rows: 2, maxlength: 1000, value: service.description || '' });
      const activeIn = h('input', { type: 'checkbox', name: 'active', checked: service.active !== false });
      const editForm = apiForm({
        submitLabel: 'Lưu thay đổi dịch vụ',
        fields: [
          ui.note({ tone: 'info', text: `Loại máy (${machineLabel}) và nhãn nguồn (${labelInfo.raw}) không thể thay đổi sau khi tạo.` }),
          ui.field({ label: 'Tên dịch vụ', required: true, input: nameIn }),
          ui.field({ label: 'Đơn giá (VND/ha)', hint: 'Số nguyên dương tối đa 9.223.372.036.854.775 đ/ha.', required: true, input: priceIn }),
          ui.field({ label: 'Mô tả', hint: 'Xóa trắng để gỡ mô tả.', input: descIn }),
          h('label', { class: 'choice' },
            activeIn,
            h('span', null,
              h('span', { class: 'choice__title' }, 'Đang mở trên danh mục công khai'),
              h('span', { class: 'choice__desc' }, 'Bỏ chọn để tạm ngừng nhận đơn mới cho dịch vụ này.'))),
        ],
        async run(fd) {
          const check = validateServicePatchInput({
            name: String(fd.get('name') ?? ''),
            unit: service.unit || 'ha',
            pricePerHaVnd: String(fd.get('pricePerHaVnd') ?? ''),
            active: activeIn.checked,
            description: String(fd.get('description') ?? ''),
          }, service);
          if (check.error) throw new Error(check.error);
          try {
            const { data } = await ctx.api.request('PATCH', `/api/services/${service.id}`, { auth: true, body: check.payload });
            if (data?.service?.active === false) inactiveStore.set(service.id, data.service);
            else inactiveStore.delete(service.id);
            owned.add(service.id);
            return data?.service;
          } catch (err) {
            throw new Error(serviceRefusalText(err), { cause: err });
          }
        },
        onDone() {
          if (ctx.stale()) return;
          ctx.toast('Đã cập nhật dịch vụ và đơn giá.', 'ok');
          onToggleEdit(null);
          onChanged();
        },
      });
      editPanel = h('div', { class: 'service-edit-box' }, editForm);
    }
  }

  return ui.card({
    title: h('span', { class: 'service-title' }, ui.icon(serviceIconName(service)), h('span', { class: 'admin-wrap-text' }, service.name)),
    subtitle: service.active === false ? 'Đã ngừng mở (không nhận đơn mới)' : 'Đang mở đặt dịch vụ',
    actions: ui.badge(labelInfo.label, labelInfo.tone, labelInfo.icon),
    body: h('div', { class: 'stack' }, ui.kv(kvRows), actionNode, editPanel),
  });
}

function createServiceCard(ctx, { owned, inactiveStore, onChanged }) {
  const nameIn = ui.input({ name: 'name', maxlength: 160, placeholder: 'Ví dụ: Gặt lúa liên hợp vụ Đông Xuân' });
  const typeSel = ui.select({
    name: 'machineType',
    value: 'harvester',
    options: MACHINE_TYPES.map((t) => [t, MACHINE_TYPE_LABELS[t]]),
  });
  const priceIn = ui.input({ name: 'pricePerHaVnd', inputmode: 'numeric', maxlength: 16, mono: true, placeholder: 'Ví dụ: 2500000' });
  const descIn = ui.textarea({ name: 'description', rows: 2, maxlength: 1000, placeholder: 'Điều kiện mặt bằng, phạm vi phục vụ (không bắt buộc)' });
  const activeIn = h('input', { type: 'checkbox', name: 'active', checked: true });

  const form = apiForm({
    submitLabel: 'Tạo dịch vụ giá thật',
    fields: [
      ui.note({ tone: 'info', icon: 'seal-check', text: 'Dịch vụ tạo qua biểu mẫu này luôn được máy chủ gắn nhãn nguồn real-labelled. Đơn vị chuẩn là ha.' }),
      ui.field({ label: 'Tên dịch vụ', required: true, hint: 'Từ 1 đến 160 ký tự.', input: nameIn }),
      ui.field({ label: 'Loại máy', required: true, hint: 'Không thể đổi sau khi tạo.', input: typeSel }),
      ui.field({ label: 'Đơn giá (VND/ha)', required: true, hint: 'Chuỗi số nguyên dương, tối đa 9.223.372.036.854.775 đ/ha.', input: priceIn }),
      ui.field({ label: 'Mô tả', hint: 'Tối đa 1000 ký tự, có thể bỏ trống.', input: descIn }),
      h('label', { class: 'choice' },
        activeIn,
        h('span', null,
          h('span', { class: 'choice__title' }, 'Mở ngay trên danh mục công khai'),
          h('span', { class: 'choice__desc' }, 'Nếu bỏ chọn, dịch vụ lưu ở trạng thái tạm ngừng và chỉ bật lại sau theo mã ID.'))),
    ],
    async run(fd) {
      const check = validateServiceCreateInput({
        name: String(fd.get('name') ?? ''),
        unit: 'ha',
        pricePerHaVnd: String(fd.get('pricePerHaVnd') ?? ''),
        machineType: String(fd.get('machineType') ?? ''),
        active: activeIn.checked,
        description: String(fd.get('description') ?? ''),
      });
      if (check.error) throw new Error(check.error);
      try {
        const { data } = await ctx.api.request('POST', '/api/services', { auth: true, body: check.payload });
        if (!validServiceDto(data?.service)) throw new ApiError(502, 'BAD_RESPONSE');
        owned.add(data.service.id);
        if (data.service.active === false) inactiveStore.set(data.service.id, data.service);
        return data.service;
      } catch (err) {
        throw new Error(serviceRefusalText(err), { cause: err });
      }
    },
    onDone() {
      if (ctx.stale()) return;
      ctx.toast('Đã tạo dịch vụ mới với nhãn giá thật (real-labelled).', 'ok');
      onChanged();
    },
  });

  const card = ui.card({
    title: 'Thêm dịch vụ và đơn giá thật',
    subtitle: 'Dùng cho Quản trị viên hoặc Chủ máy khai báo dịch vụ mới.',
    body: form,
  });
  card.classList.add('service-create-card');
  return card;
}

function reactivateByIdDisclosure(ctx, { owned, inactiveStore, onChanged }) {
  const idIn = ui.input({ name: 'serviceId', maxlength: 36, mono: true, placeholder: 'UUID dịch vụ đã ngừng mở' });
  const form = apiForm({
    submitLabel: 'Bật lại dịch vụ theo mã',
    submitKind: 'secondary',
    fields: [
      ui.field({ label: 'Mã UUID dịch vụ', hint: 'API công khai chỉ liệt kê dịch vụ đang mở. Nhập UUID để bật lại dịch vụ đã tắt trước đó.', required: true, input: idIn }),
    ],
    async run(fd) {
      const id = String(fd.get('serviceId') ?? '').trim().toLowerCase();
      if (!UUID_RE.test(id)) throw new Error('Mã UUID dịch vụ không hợp lệ.');
      try {
        const { data } = await ctx.api.request('PATCH', `/api/services/${id}`, { auth: true, body: { active: true } });
        inactiveStore.delete(id);
        owned.add(id);
        return data?.service;
      } catch (err) {
        throw new Error(serviceRefusalText(err), { cause: err });
      }
    },
    onDone() {
      if (ctx.stale()) return;
      ctx.toast('Đã bật lại dịch vụ.', 'ok');
      onChanged();
    },
  });

  return h('details', { class: 'admin-details' },
    h('summary', { class: 'row' }, ui.icon('caret-right'), h('span', null, 'Bật lại dịch vụ đã ngừng mở theo mã UUID')),
    h('div', { class: 'stack-sm' }, form));
}

export async function renderServiceManagement(ctx, { onRefresh } = {}) {
  if (!canManageServices(ctx.user)) {
    return ui.banner({
      tone: 'warn',
      icon: 'lock',
      title: 'Không có quyền quản lý danh mục dịch vụ',
      text: 'Chỉ Quản trị viên hoặc Chủ máy mới được tạo, chỉnh sửa hoặc ngừng mở dịch vụ và đơn giá.',
    });
  }

  const owned = scopedSet(sessionOwnedIds, ctx.user?.id, Set);
  const inactiveStore = scopedSet(sessionInactiveServices, ctx.user?.id, Map);
  const refresh = typeof onRefresh === 'function' ? onRefresh : () => ctx.rerender();

  let editingId = null;
  const wrap = h('div', { class: 'stack service-mgmt' });

  let data;
  try {
    ({ data } = await ctx.api.request('GET', '/api/services?limit=100&offset=0', { auth: true }));
  } catch (err) {
    return ui.errorState({
      title: 'Chưa tải được danh mục dịch vụ',
      text: serviceRefusalText(err),
      retry: refresh,
    });
  }

  const activeItems = Array.isArray(data?.items) ? data.items.filter(validServiceDto) : null;
  if (!activeItems) {
    return ui.errorState({ title: 'Máy chủ trả về danh mục không hợp lệ', text: 'Thử tải lại để đồng bộ với máy chủ.', retry: refresh });
  }

  const activeIds = new Set(activeItems.map((s) => s.id));
  for (const id of inactiveStore.keys()) {
    if (activeIds.has(id)) inactiveStore.delete(id);
  }

  const realCount = activeItems.filter((s) => s.dataLabel === 'real-labelled').length;
  const synthCount = activeItems.filter((s) => s.dataLabel === 'synthetic').length;
  const inactiveItems = [...inactiveStore.values()];

  const listContainer = h('div', { class: 'stack' });
  function paintList() {
    const cards = activeItems.map((s) => serviceCard(ctx, s, {
      owned,
      inactiveStore,
      onChanged: refresh,
      isEditing: editingId === s.id,
      onToggleEdit(nextId) {
        editingId = nextId;
        paintList();
      },
    }));

    const activeNode = cards.length
      ? h('div', { class: 'card-grid service-mgmt__active' }, cards)
      : ui.empty({
        icon: 'tractor',
        title: 'Chưa có dịch vụ nào đang mở',
        text: 'Tạo dịch vụ đầu tiên ở biểu mẫu bên cạnh để công khai đơn giá thật (real-labelled).',
      });

    const inactiveNode = inactiveItems.length
      ? ui.card({
        title: 'Dịch vụ vừa ngừng mở trong phiên này',
        subtitle: 'Các dịch vụ này đã tắt khỏi danh mục công khai nhưng vẫn giữ nguyên cho đơn cũ.',
        body: h('div', { class: 'stack' }, inactiveItems.map((s) => serviceCard(ctx, s, {
          owned,
          inactiveStore,
          onChanged: refresh,
          isEditing: false,
          onToggleEdit() {},
        }))),
      })
      : null;

    listContainer.replaceChildren(...[
      activeNode,
      inactiveNode,
      reactivateByIdDisclosure(ctx, { owned, inactiveStore, onChanged: refresh }),
    ].filter(Boolean));
  }

  paintList();

  wrap.append(
    ui.summaryLine([
      ['Đang mở', activeItems.length],
      ['Giá thật (real-labelled)', realCount],
      ['Giá mô phỏng (synthetic)', synthCount],
    ]),
    ui.note({
      tone: 'info',
      text: 'Dữ liệu mô phỏng (synthetic) giữ nguyên nhãn cảnh báo. Chủ máy chỉ sửa hoặc ngừng được dịch vụ thật do mình tạo; Quản trị viên quản lý toàn bộ.',
    }),
    h('div', { class: 'admin-split admin-split--wide' },
      listContainer,
      h('div', { class: 'admin-sticky' }, createServiceCard(ctx, { owned, inactiveStore, onChanged: refresh }))),
  );

  return wrap;
}
