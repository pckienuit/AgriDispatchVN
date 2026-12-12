// Quan ly luong thong bao SSE (DEV-55 / DEV-41) va man hinh C-03 tren API that.
// Giu cursor theo tai khoan trong bo nho va dat lai khi dang xuat; khong luu ben ngoai phien.
import { ApiError } from '../../api.js';
import { url } from './routes.js';

const MAX_INT64 = 9223372036854775807n;
const POSITIVE_ID_RE = /^[1-9]\d{0,18}$/;
const CURSOR_ID_RE = /^(0|[1-9]\d{0,18})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const NOTIFICATION_EVENT_TYPES = Object.freeze([
  'BOOKING_REQUESTED',
  'COORDINATOR_ASSIGNED',
  'BOOKING_GROUPED',
  'BOOKING_ASSIGNED',
  'BOOKING_CANCELLED',
  'PACKAGE_OPEN',
  'PACKAGE_CLAIMED',
  'PACKAGE_CANCELLED',
  'PACKAGE_RESCHEDULED',
  'SHIFT_STARTED',
  'SHIFT_PAUSED',
  'SHIFT_RESUMED',
  'SHIFT_COMPLETED',
  'ACCEPTANCE_PROPOSED',
  'ACCEPTANCE_CONSENTED',
  'DISPUTE_OPENED',
  'DISPUTE_RESPONSE_ADDED',
  'DISPUTE_MEDIATOR_ASSIGNED',
  'DISPUTE_MEDIATION_ESCALATED',
  'REMEDY_PROPOSED',
  'REMEDY_CONSENTED',
  'REMEDY_RESOLVED',
  'REMEDY_CLOSED_UNRESOLVED',
  'ROLE_REQUEST_PENDING',
  'ROLE_REQUEST_APPROVED',
  'ROLE_REQUEST_REJECTED',
]);

const EVENT_SET = new Set(NOTIFICATION_EVENT_TYPES);

const EVENT_LABELS = {
  BOOKING_REQUESTED: 'Có yêu cầu đặt dịch vụ mới',
  COORDINATOR_ASSIGNED: 'Đơn đã gán HTX điều phối',
  BOOKING_GROUPED: 'Đơn đã được gom vào gói',
  BOOKING_ASSIGNED: 'Đơn đã được gán máy và thợ',
  BOOKING_CANCELLED: 'Đơn dịch vụ đã hủy',
  PACKAGE_OPEN: 'Có gói việc mới đang mở',
  PACKAGE_CLAIMED: 'Gói việc đã có chủ máy nhận',
  PACKAGE_CANCELLED: 'Gói việc đã hủy',
  PACKAGE_RESCHEDULED: 'Gói việc đã được dời lịch',
  SHIFT_STARTED: 'Ca máy đã bắt đầu',
  SHIFT_PAUSED: 'Ca máy đang tạm dừng',
  SHIFT_RESUMED: 'Ca máy đã tiếp tục',
  SHIFT_COMPLETED: 'Ca máy đã hoàn thành',
  ACCEPTANCE_PROPOSED: 'Có đề nghị nghiệm thu mới',
  ACCEPTANCE_CONSENTED: 'Nghiệm thu đã được đồng ý',
  DISPUTE_OPENED: 'Có hồ sơ khiếu nại mới',
  DISPUTE_RESPONSE_ADDED: 'Khiếu nại có phản hồi mới',
  DISPUTE_MEDIATOR_ASSIGNED: 'Khiếu nại đã gán người hòa giải',
  DISPUTE_MEDIATION_ESCALATED: 'Khiếu nại đã chuyển cấp Quản trị',
  REMEDY_PROPOSED: 'Có phương án hòa giải mới',
  REMEDY_CONSENTED: 'Bên liên quan đã đồng ý phương án',
  REMEDY_RESOLVED: 'Khiếu nại đã hòa giải xong',
  REMEDY_CLOSED_UNRESOLVED: 'Khiếu nại đóng chưa giải quyết',
  ROLE_REQUEST_PENDING: 'Đã gửi yêu cầu cấp vai trò',
  ROLE_REQUEST_APPROVED: 'Yêu cầu vai trò đã được duyệt',
  ROLE_REQUEST_REJECTED: 'Yêu cầu vai trò bị từ chối',
};

const ROLE_TARGETS = {
  booking: { 'nong-dan': 'F-07', htx: 'H-02' },
  package: { 'chu-may': 'P-02', htx: 'H-05' },
  shift: { 'tho-lai': 'O-01', 'chu-may': 'P-06', htx: 'H-06' },
  acceptance: { 'nong-dan': 'F-11', 'chu-may': 'P-07', htx: 'H-06' },
  dispute: { 'nong-dan': 'F-13', 'chu-may': 'P-10', htx: 'H-08', 'quan-tri': 'A-03' },
  role_request: { 'quan-tri': 'A-01' },
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isValidNotificationId(value) {
  if (typeof value !== 'string' || !POSITIVE_ID_RE.test(value)) return false;
  return BigInt(value) <= MAX_INT64;
}

export function isValidEventCursor(value) {
  if (typeof value !== 'string' || !CURSOR_ID_RE.test(value)) return false;
  return BigInt(value) <= MAX_INT64;
}

export function compareNotificationIds(a, b) {
  if (!isValidNotificationId(a) || !isValidNotificationId(b)) {
    throw new Error('INVALID_NOTIFICATION_ID');
  }
  const ba = BigInt(a);
  const bb = BigInt(b);
  if (ba < bb) return -1;
  if (ba > bb) return 1;
  return 0;
}

export function validateReadTarget(target) {
  if (!isPlainObject(target)) return { ok: false, error: 'INVALID_READ_TARGET' };
  const keys = Object.keys(target);
  if (keys.length !== 1) return { ok: false, error: 'INVALID_READ_TARGET' };
  const key = keys[0];
  if (key === 'all') {
    return target.all === true
      ? { ok: true, payload: { all: true } }
      : { ok: false, error: 'INVALID_READ_TARGET' };
  }
  if (key === 'id' || key === 'upToId') {
    return isValidNotificationId(target[key])
      ? { ok: true, payload: { [key]: target[key] } }
      : { ok: false, error: 'INVALID_READ_TARGET' };
  }
  return { ok: false, error: 'INVALID_READ_TARGET' };
}

export function parseNotificationDto(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isValidNotificationId(raw.id)) return null;
  if (typeof raw.eventType !== 'string' || !EVENT_SET.has(raw.eventType)) return null;
  if (typeof raw.title !== 'string' || !raw.title.trim()) return null;
  if (typeof raw.createdAt !== 'string' || !INSTANT_RE.test(raw.createdAt) || !Number.isFinite(Date.parse(raw.createdAt))) {
    return null;
  }
  const readAt = raw.readAt === null || raw.readAt === undefined
    ? null
    : (typeof raw.readAt === 'string' && INSTANT_RE.test(raw.readAt) && Number.isFinite(Date.parse(raw.readAt)) ? raw.readAt : null);
  if (raw.readAt !== null && raw.readAt !== undefined && readAt === null) return null;
  const entityType = raw.entityType === null || raw.entityType === undefined
    ? null
    : (typeof raw.entityType === 'string' ? raw.entityType : null);
  const entityId = raw.entityId === null || raw.entityId === undefined
    ? null
    : (typeof raw.entityId === 'string' ? raw.entityId : null);
  const body = raw.body === null || raw.body === undefined
    ? null
    : (typeof raw.body === 'string' ? raw.body : null);
  const payload = isPlainObject(raw.payload) ? raw.payload : {};
  return {
    id: raw.id,
    eventType: raw.eventType,
    entityType,
    entityId,
    title: raw.title,
    body,
    payload,
    createdAt: raw.createdAt,
    readAt,
  };
}

export function notificationEventLabel(eventType) {
  return Object.hasOwn(EVENT_LABELS, eventType) ? EVENT_LABELS[eventType] : 'Có cập nhật mới';
}

export function notificationLinkFor(item, roleSlug, built) {
  if (!item || typeof item.entityType !== 'string' || !(built instanceof Set)) return null;
  if (item.entityType === 'role_request' && roleSlug !== 'quan-tri') {
    return built.has('C-02') ? url(roleSlug || 'chung', 'C-02') : null;
  }
  const map = ROLE_TARGETS[item.entityType];
  if (!map || !Object.hasOwn(map, roleSlug)) return null;
  const code = map[roleSlug];
  if (!built.has(code)) return null;
  if (typeof item.entityId !== 'string' || !UUID_RE.test(item.entityId)) return null;
  const id = item.entityId.toLowerCase();
  if (code === 'H-08') return url(roleSlug, code, { id, hang: 'cua-toi' });
  if (code === 'H-02' || code === 'H-06' || code === 'P-06') return url(roleSlug, code);
  return url(roleSlug, code, { id });
}

export function createNotificationStream({
  api,
  EventSourceImpl = globalThis.EventSource,
  BroadcastChannelImpl = globalThis.BroadcastChannel,
  onUnauthorized = () => {},
  baseDelayMs = 1500,
  maxDelayMs = 30000,
  maxItems = 200,
  maxSeenIds = 500,
} = {}) {
  if (!api || typeof api.request !== 'function') throw new TypeError('createNotificationStream requires api.request');

  const cursorsByAccount = new Map();
  const subscribers = new Set();
  const MAX_ACCOUNTS = 8;

  let activeUserId = null;
  let cursor = '0';
  let unreadCount = 0;
  let status = 'idle';
  let items = [];
  const seenSet = new Set();
  const seenQueue = [];
  let es = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let generation = 0;
  let bc = null;
  let windowBound = false;

  if (typeof BroadcastChannelImpl === 'function') {
    try {
      bc = new BroadcastChannelImpl('agridispatch-notifications');
      bc.addEventListener('message', (event) => {
        const msg = event?.data;
        if (!isPlainObject(msg) || !activeUserId) return;
        if (msg.userId !== activeUserId) return;
        if (msg.type === 'logout') {
          resetAll({ broadcast: false });
          return;
        }
        if (msg.type === 'read' && Number.isInteger(msg.unreadCount) && msg.unreadCount >= 0) {
          unreadCount = msg.unreadCount;
          if (msg.target) applyLocalRead(msg.target);
          emitChange();
        }
      });
    } catch {
      bc = null;
    }
  }

  function rememberCursor(userId, nextCursor) {
    if (!userId || !isValidEventCursor(nextCursor)) return;
    if (cursorsByAccount.has(userId)) cursorsByAccount.delete(userId);
    cursorsByAccount.set(userId, nextCursor);
    while (cursorsByAccount.size > MAX_ACCOUNTS) {
      const oldest = cursorsByAccount.keys().next().value;
      cursorsByAccount.delete(oldest);
    }
  }

  function trackSeen(id) {
    if (seenSet.has(id)) return false;
    seenSet.add(id);
    seenQueue.push(id);
    while (seenQueue.length > maxSeenIds) {
      const evicted = seenQueue.shift();
      seenSet.delete(evicted);
    }
    return true;
  }

  function mergeItems(incoming) {
    if (!incoming.length) return;
    const byId = new Map();
    for (const it of items) byId.set(it.id, it);
    for (const raw of incoming) {
      const parsed = parseNotificationDto(raw);
      if (!parsed) continue;
      trackSeen(parsed.id);
      const prev = byId.get(parsed.id);
      byId.set(parsed.id, prev ? { ...prev, ...parsed, readAt: parsed.readAt ?? prev.readAt } : parsed);
    }
    items = [...byId.values()]
      .sort((a, b) => compareNotificationIds(b.id, a.id))
      .slice(0, maxItems);
  }

  function applyLocalRead(target, readIso = new Date().toISOString()) {
    if (!isPlainObject(target)) return;
    if (target.all === true) {
      items = items.map((it) => (it.readAt ? it : { ...it, readAt: readIso }));
      return;
    }
    if (isValidNotificationId(target.id)) {
      items = items.map((it) => (it.id === target.id && !it.readAt ? { ...it, readAt: readIso } : it));
      return;
    }
    if (isValidNotificationId(target.upToId)) {
      items = items.map((it) => (!it.readAt && compareNotificationIds(it.id, target.upToId) <= 0 ? { ...it, readAt: readIso } : it));
    }
  }

  function getState() {
    return {
      userId: activeUserId,
      cursor,
      unreadCount,
      status,
      items: items.slice(),
    };
  }

  function emitChange() {
    const snap = getState();
    for (const fn of subscribers) {
      try { fn(snap); } catch { /* bo qua loi listener */ }
    }
  }

  function clearTimers() {
    if (reconnectTimer !== null) {
      globalThis.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSource() {
    if (es) {
      try { es.close(); } catch { /* bo qua */ }
      es = null;
    }
  }

  function handleDomainEvent(event) {
    if (!activeUserId) return;
    let parsed;
    try {
      const raw = JSON.parse(event.data);
      parsed = parseNotificationDto(raw);
    } catch {
      return;
    }
    if (!parsed) return;
    if (event.lastEventId && event.lastEventId !== parsed.id) return;
    const isNew = trackSeen(parsed.id);
    if (BigInt(parsed.id) > BigInt(cursor)) {
      cursor = parsed.id;
      rememberCursor(activeUserId, cursor);
    }
    if (!isNew) return;
    mergeItems([parsed]);
    emitChange();
  }

  function handleUnreadSync(event) {
    if (!activeUserId) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!isPlainObject(payload) || !Number.isInteger(payload.unreadCount) || payload.unreadCount < 0) return;
    unreadCount = payload.unreadCount;
    emitChange();
  }

  function scheduleReconnect(expectedGen) {
    if (!activeUserId || expectedGen !== generation || reconnectTimer !== null) return;
    if (globalThis.navigator?.onLine === false) {
      status = 'offline';
      emitChange();
      return;
    }
    const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(reconnectAttempt, 6)));
    reconnectAttempt++;
    status = 'reconnecting';
    emitChange();
    reconnectTimer = globalThis.setTimeout(async () => {
      reconnectTimer = null;
      if (!activeUserId || expectedGen !== generation) return;
      try {
        await loadNotifications({ limit: 20, offset: 0 });
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          // The 401 may belong to an account that was switched while this request was in flight.
          if (expectedGen !== generation || !activeUserId) return;
          resetAll();
          onUnauthorized();
          return;
        }
        status = 'error';
        emitChange();
        scheduleReconnect(expectedGen);
        return;
      }
      if (!activeUserId || expectedGen !== generation) return;
      openEventSource(expectedGen);
    }, delay);
  }

  function openEventSource(expectedGen = generation) {
    if (!activeUserId || expectedGen !== generation || typeof EventSourceImpl !== 'function') return;
    closeSource();
    const streamUrl = cursor !== '0'
      ? `/api/events/stream?lastEventId=${encodeURIComponent(cursor)}`
      : '/api/events/stream';
    status = 'connecting';
    emitChange();
    const source = new EventSourceImpl(streamUrl);
    es = source;

    source.addEventListener('open', () => {
      if (es !== source || expectedGen !== generation) return;
      reconnectAttempt = 0;
      status = 'connected';
      emitChange();
    });

    for (const type of NOTIFICATION_EVENT_TYPES) {
      source.addEventListener(type, (event) => {
        if (es !== source || expectedGen !== generation) return;
        handleDomainEvent(event);
      });
    }

    source.addEventListener('unread_sync', (event) => {
      if (es !== source || expectedGen !== generation) return;
      handleUnreadSync(event);
    });

    source.addEventListener('error', () => {
      if (es !== source || expectedGen !== generation) return;
      const closedCode = EventSourceImpl.CLOSED ?? 2;
      if (source.readyState === closedCode) {
        closeSource();
        scheduleReconnect(expectedGen);
      } else {
        // The native EventSource keeps retrying while offline; do not hide the offline state behind "reconnecting".
        status = globalThis.navigator?.onLine === false ? 'offline' : 'reconnecting';
        emitChange();
      }
    });
  }

  function bindWindowListeners() {
    if (windowBound || typeof globalThis.addEventListener !== 'function') return;
    windowBound = true;
    globalThis.addEventListener('online', () => {
      if (!activeUserId) return;
      const onlineGen = generation;
      const onlineUser = activeUserId;
      clearTimers();
      reconnectAttempt = 0;
      void loadNotifications({ limit: 20, offset: 0 }).then(
        () => { if (onlineGen === generation && activeUserId === onlineUser && !es) openEventSource(onlineGen); },
        (error) => {
          if (onlineGen !== generation || activeUserId !== onlineUser) return;
          if (error instanceof ApiError && error.status === 401) {
            resetAll();
            onUnauthorized();
          }
        },
      );
    });
    globalThis.addEventListener('offline', () => {
      if (!activeUserId) return;
      status = 'offline';
      emitChange();
    });
    globalThis.addEventListener('pagehide', () => {
      closeSource();
      clearTimers();
    });
  }

  async function loadNotifications({ limit = 20, offset = 0 } = {}) {
    if (!activeUserId) return { items: [], limit, offset, unreadCount: 0 };
    const reqGen = generation;
    const { data } = await api.request('GET', `/api/notifications?limit=${limit}&offset=${offset}`, { auth: true });
    if (reqGen !== generation || !activeUserId) return { items: [], limit, offset, unreadCount: 0 };
    if (!isPlainObject(data) || !Array.isArray(data.items) || !Number.isInteger(data.unreadCount) || data.unreadCount < 0) {
      throw new ApiError(502, 'BAD_RESPONSE');
    }
    const parsed = data.items.map(parseNotificationDto).filter(Boolean);
    if (offset === 0) {
      mergeItems(parsed);
      if (cursor === '0' && parsed.length > 0) {
        let highest = cursor;
        for (const it of parsed) {
          if (BigInt(it.id) > BigInt(highest)) highest = it.id;
        }
        cursor = highest;
        rememberCursor(activeUserId, cursor);
      }
    }
    unreadCount = data.unreadCount;
    emitChange();
    return {
      items: parsed,
      limit: data.limit ?? limit,
      offset: data.offset ?? offset,
      unreadCount: data.unreadCount,
    };
  }

  async function markRead(target) {
    const check = validateReadTarget(target);
    if (!check.ok) throw new Error(check.error);
    if (!activeUserId) throw new ApiError(401, 'UNAUTHENTICATED');
    const reqGen = generation;
    const reqUser = activeUserId;
    let data;
    try {
      ({ data } = await api.request('POST', '/api/notifications/read', { auth: true, body: check.payload }));
    } catch (error) {
      // A 401 for the previous account must not reset the stream of the account now signed in.
      if (error instanceof ApiError && error.status === 401) {
        if (reqGen === generation && activeUserId === reqUser) {
          resetAll();
          onUnauthorized();
        }
        return { unreadCount: 0 };
      }
      throw error;
    }
    if (reqGen !== generation || !activeUserId) return { unreadCount: 0 };
    if (!isPlainObject(data) || !Number.isInteger(data.unreadCount) || data.unreadCount < 0) {
      throw new ApiError(502, 'BAD_RESPONSE');
    }
    unreadCount = data.unreadCount;
    applyLocalRead(check.payload);
    emitChange();
    bc?.postMessage({ type: 'read', userId: activeUserId, unreadCount, target: check.payload });
    return { unreadCount };
  }

  function resetAll({ broadcast = true } = {}) {
    const prevUser = activeUserId;
    generation++;
    clearTimers();
    closeSource();
    if (prevUser) cursorsByAccount.delete(prevUser);
    activeUserId = null;
    cursor = '0';
    unreadCount = 0;
    status = 'idle';
    items = [];
    seenSet.clear();
    seenQueue.length = 0;
    reconnectAttempt = 0;
    emitChange();
    if (broadcast && prevUser) bc?.postMessage({ type: 'logout', userId: prevUser });
  }

  async function syncAccount(user) {
    const nextId = typeof user?.id === 'string' && UUID_RE.test(user.id) ? user.id.toLowerCase() : null;
    if (!nextId) {
      resetAll();
      return;
    }
    if (activeUserId === nextId && es && es.readyState !== (EventSourceImpl?.CLOSED ?? 2)) {
      return;
    }
    if (activeUserId !== nextId) {
      if (activeUserId) cursorsByAccount.delete(activeUserId);
      generation++;
      clearTimers();
      closeSource();
      activeUserId = nextId;
      cursor = cursorsByAccount.get(nextId) || '0';
      unreadCount = 0;
      items = [];
      seenSet.clear();
      seenQueue.length = 0;
      reconnectAttempt = 0;
      emitChange();
    }
    bindWindowListeners();
    const myGen = generation;
    try {
      await loadNotifications({ limit: 20, offset: 0 });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // Only the account that issued this request may be reset by its 401.
        if (myGen === generation && activeUserId === nextId) {
          resetAll();
          onUnauthorized();
        }
        return;
      }
      if (myGen === generation) {
        status = 'error';
        emitChange();
      }
    }
    if (myGen === generation && activeUserId === nextId) openEventSource(myGen);
  }

  function subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  function destroy() {
    resetAll({ broadcast: false });
    subscribers.clear();
    try { bc?.close(); } catch { /* bo qua */ }
    bc = null;
  }

  return {
    syncAccount,
    resetAll,
    reset: resetAll,
    onSignOut: resetAll,
    loadNotifications,
    markRead,
    subscribe,
    getState,
    reconnectNow: () => {
      if (!activeUserId) return;
      clearTimers();
      reconnectAttempt = 0;
      openEventSource(generation);
    },
    destroy,
  };
}

export function createNotificationController({ api, url: urlFor = url, ...options } = {}) {
  const stream = createNotificationStream({ api, ...options });
  return {
    ...stream,
    renderTopbarButton({ roleSlug = 'chung', onOpen } = {}) {
      const count = stream.getState().unreadCount;
      return {
        count,
        href: urlFor(roleSlug, 'C-03'),
        onClick: (event) => {
          event?.preventDefault?.();
          onOpen?.(urlFor(roleSlug, 'C-03'));
        },
      };
    },
  };
}

export function renderNotificationTopbarButton({ controller, ui, roleSlug = 'chung', current = false, onOpen } = {}) {
  if (!controller?.getState || !ui?.unreadBell) return null;
  const info = controller.renderTopbarButton({ roleSlug, onOpen });
  return ui.unreadBell({ count: info.count, href: info.href, current, onClick: info.onClick });
}

export function installTopbarHook(ui, stream, { getRoleSlug = () => 'chung', getUser = () => null, getCurrentCode = () => null } = {}) {
  if (!ui || typeof ui.setNotificationSlot !== 'function' || !stream) {
    throw new TypeError('installTopbarHook requires ui and stream');
  }
  const trackedBells = new Set();

  function updateBellNode(el, count) {
    const badge = el.querySelector?.('.notif-badge');
    if (badge) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.hidden = count === 0;
      badge.dataset.unread = String(count);
    }
    const aria = count > 0 ? `Thông báo, ${count} chưa đọc` : 'Thông báo';
    el.setAttribute?.('aria-label', aria);
    el.setAttribute?.('title', aria);
  }

  const unsub = stream.subscribe((state) => {
    for (const el of trackedBells) {
      if (el.isConnected === false) {
        trackedBells.delete(el);
        continue;
      }
      updateBellNode(el, state.unreadCount);
    }
  });

  ui.setNotificationSlot(() => {
    if (!getUser()) return null;
    const roleSlug = getRoleSlug() || 'chung';
    const count = stream.getState().unreadCount;
    const bell = ui.unreadBell({
      count,
      href: url(roleSlug, 'C-03'),
      current: getCurrentCode() === 'C-03',
    });
    trackedBells.add(bell);
    return bell;
  });

  return () => {
    unsub();
    trackedBells.clear();
    ui.setNotificationSlot(null);
  };
}

const STATUS_BADGE = {
  connected: ['Trực tiếp', 'ok', 'broadcast'],
  connecting: ['Đang nối', 'info', 'arrows-clockwise'],
  reconnecting: ['Đang nối lại', 'warn', 'arrows-clockwise'],
  offline: ['Ngoại tuyến', 'stop', 'wifi-slash'],
  error: ['Gián đoạn', 'error', 'warning'],
  idle: ['Chờ kết nối', 'outline', 'clock'],
};

export async function renderNotificationsPanel(ctx, stream) {
  const h = ctx.h;
  const ui = ctx.ui;
  const offset = Math.max(0, Math.min(10000, Number.parseInt(ctx.params?.tu || '0', 10) || 0));
  const roleSlug = ctx.role?.slug || 'chung';

  const pageData = await stream.loadNotifications({ limit: 20, offset });
  if (ctx.stale()) return h('div');

  const container = h('div', { class: 'stack' });
  const listBox = h('div', { class: 'stack-sm' });
  const summaryBox = h('div', { class: 'notif-head' });

  function buildBody(state) {
    const displayedItems = offset === 0
      ? (state.items.length ? state.items.slice(0, 20) : pageData.items)
      : pageData.items;
    const unread = state.unreadCount;
    const [statusLabel, statusTone, statusIcon] = STATUS_BADGE[state.status] || STATUS_BADGE.idle;

    const markAllBtn = unread > 0 ? ui.button({
      label: 'Đánh dấu tất cả đã đọc',
      icon: 'check-circle',
      kind: 'secondary',
      size: 'sm',
      onClick: async () => {
        try {
          await stream.markRead({ all: true });
          ctx.toast('Đã đánh dấu tất cả thông báo là đã đọc.', 'ok');
        } catch (err) {
          ctx.toast(err?.message || 'Chưa cập nhật được trạng thái đã đọc.', 'error');
        }
      },
    }) : null;

    const newestUnread = displayedItems.find((it) => !it.readAt);
    const markPageBtn = newestUnread && offset > 0 ? ui.button({
      label: 'Đánh dấu tới mục mới nhất trang này',
      kind: 'ghost',
      size: 'sm',
      onClick: async () => {
        try {
          await stream.markRead({ upToId: newestUnread.id });
        } catch (err) {
          ctx.toast(err?.message || 'Chưa cập nhật được trạng thái đã đọc.', 'error');
        }
      },
    }) : null;

    summaryBox.replaceChildren(
      ui.summaryLine([
        ['Chưa đọc', unread],
        ['Trang này', displayedItems.length],
        ['Luồng sự kiện', ui.badge(statusLabel, statusTone, statusIcon)],
      ]),
      h('div', { class: 'btn-row' }, markAllBtn, markPageBtn,
        state.status === 'error' || state.status === 'offline'
          ? ui.button({ label: 'Kết nối lại', icon: 'arrows-clockwise', kind: 'ghost', size: 'sm', onClick: () => stream.reconnectNow() })
          : null),
    );

    const pager = h('div', { class: 'btn-row notif-pager' },
      offset > 0 ? ui.button({ label: 'Mới hơn', icon: 'arrow-left', href: url(roleSlug, 'C-03', { tu: Math.max(0, offset - 20) || null }) }) : null,
      pageData.items.length === 20 ? ui.button({ label: 'Cũ hơn', icon: 'arrow-right', href: url(roleSlug, 'C-03', { tu: offset + 20 }) }) : null);

    if (!displayedItems.length) {
      listBox.replaceChildren(ui.empty({
        icon: 'bell',
        title: offset ? 'Không còn thông báo cũ hơn' : 'Chưa có thông báo mới',
        text: 'Khi đơn, gói việc, ca máy, nghiệm thu, khiếu nại hoặc yêu cầu vai trò thay đổi, thông báo sẽ hiện ngay tại đây.',
        action: offset ? pager : null,
      }));
      return;
    }

    const listNode = ui.list(displayedItems.map((it) => {
      const targetHref = notificationLinkFor(it, roleSlug, ctx.built);
      const isUnread = !it.readAt;
      const markOneBtn = isUnread ? ui.button({
        label: 'Đã đọc',
        icon: 'check',
        kind: 'ghost',
        size: 'sm',
        onClick: async () => {
          try {
            await stream.markRead({ id: it.id });
          } catch (err) {
            ctx.toast(err?.message || 'Chưa đánh dấu đã đọc được.', 'error');
          }
        },
      }) : null;

      return h('div', { class: 'notif-item' + (isUnread ? ' notif-item--unread' : ''), data: { notifId: it.id } },
        h('div', { class: 'notif-item__top' },
          h('div', { class: 'notif-item__title' }, notificationEventLabel(it.eventType)),
          ui.badge(isUnread ? 'Chưa đọc' : 'Đã đọc', isUnread ? 'info' : 'outline')),
        it.title ? h('p', { class: 'small' }, it.title) : null,
        h('div', { class: 'small muted' }, `${ui.fmt.dateTime(Date.parse(it.createdAt))} · Mã #${it.id}`),
        (targetHref || markOneBtn) ? h('div', { class: 'notif-item__actions' },
          targetHref ? ui.button({ label: 'Mở chi tiết', icon: 'caret-right', kind: 'secondary', size: 'sm', href: targetHref }) : null,
          markOneBtn) : null);
    }));
    // Same-route SSE updates redraw the list; keep keyboard focus on the same item action instead of dropping it to body.
    const active = globalThis.document?.activeElement;
    const focused = active && listBox.contains(active) ? active : null;
    const focusKey = focused ? {
      notifId: focused.closest('[data-notif-id]')?.dataset.notifId ?? null,
      tag: focused.tagName,
      label: (focused.textContent || '').trim(),
    } : null;
    listBox.replaceChildren(listNode, pager);
    if (focusKey) {
      const scope = focusKey.notifId
        ? listBox.querySelector(`[data-notif-id="${focusKey.notifId}"]`)
        : listBox;
      const target = [...(scope?.querySelectorAll('a.btn, button.btn') ?? [])]
        .find((el) => el.tagName === focusKey.tag && (el.textContent || '').trim() === focusKey.label);
      try { target?.focus({ preventScroll: true }); } catch { /* bo qua */ }
    }
  }

  buildBody(stream.getState());
  const unsub = stream.subscribe((nextState) => {
    if (!container.isConnected || ctx.stale()) return;
    buildBody(nextState);
  });
  if (Array.isArray(ui._cleanups)) ui._cleanups.push(unsub);

  container.append(
    h('p', { class: 'small muted' }, 'Thông báo cập nhật theo thời gian thực qua kết nối an toàn của tài khoản. Đọc danh sách không tự đánh dấu đã đọc.'),
    summaryBox,
    listBox,
  );
  return container;
}
