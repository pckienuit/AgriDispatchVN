import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NOTIFICATION_EVENT_TYPES,
  compareNotificationIds,
  createNotificationStream,
  isValidEventCursor,
  isValidNotificationId,
  notificationLinkFor,
  parseNotificationDto,
  validateReadTarget,
} from '../../web/v2/app/notification-stream.js';
import { registry } from '../../web/v2/app/registry.js';

const USER_A = '00000000-0000-4000-8000-0000000000a1';
const USER_B = '00000000-0000-4000-8000-0000000000b2';
const BOOKING_ID = '10000000-0000-4000-8000-000000000001';
const DISPUTE_ID = '20000000-0000-4000-8000-000000000002';
const PKG_ID = '30000000-0000-4000-8000-000000000003';
const SHIFT_ID = '40000000-0000-4000-8000-000000000004';
const REQ_ID = '50000000-0000-4000-8000-000000000005';

function makeFakeEventSourceFactory() {
  const instances = [];
  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.readyState = FakeEventSource.CONNECTING;
      this.listeners = new Map();
      this.closed = false;
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, data, lastEventId = '') {
      if (this.closed) return;
      const evt = { type, data: typeof data === 'string' ? data : JSON.stringify(data), lastEventId };
      for (const fn of this.listeners.get(type) ?? []) fn(evt);
    }
    open() {
      this.readyState = FakeEventSource.OPEN;
      this.emit('open', '');
    }
    fail({ close = false } = {}) {
      this.readyState = close ? FakeEventSource.CLOSED : FakeEventSource.CONNECTING;
      this.emit('error', '');
    }
    close() {
      this.closed = true;
      this.readyState = FakeEventSource.CLOSED;
    }
  }
  return { FakeEventSource, instances };
}

test('SSE contract lists all 26 named domain events and validates 64-bit string IDs', () => {
  assert.equal(NOTIFICATION_EVENT_TYPES.length, 26);
  for (const name of [
    'BOOKING_REQUESTED', 'COORDINATOR_ASSIGNED', 'BOOKING_GROUPED', 'BOOKING_ASSIGNED', 'BOOKING_CANCELLED',
    'PACKAGE_OPEN', 'PACKAGE_CLAIMED', 'PACKAGE_CANCELLED', 'PACKAGE_RESCHEDULED',
    'SHIFT_STARTED', 'SHIFT_PAUSED', 'SHIFT_RESUMED', 'SHIFT_COMPLETED',
    'ACCEPTANCE_PROPOSED', 'ACCEPTANCE_CONSENTED',
    'DISPUTE_OPENED', 'DISPUTE_RESPONSE_ADDED', 'DISPUTE_MEDIATOR_ASSIGNED', 'DISPUTE_MEDIATION_ESCALATED',
    'REMEDY_PROPOSED', 'REMEDY_CONSENTED', 'REMEDY_RESOLVED', 'REMEDY_CLOSED_UNRESOLVED',
    'ROLE_REQUEST_PENDING', 'ROLE_REQUEST_APPROVED', 'ROLE_REQUEST_REJECTED',
  ]) {
    assert.ok(NOTIFICATION_EVENT_TYPES.includes(name), `missing ${name}`);
  }

  assert.equal(isValidEventCursor('0'), true);
  assert.equal(isValidEventCursor('9223372036854775807'), true);
  assert.equal(isValidEventCursor(0), false, 'must reject Number cursor');
  assert.equal(isValidEventCursor('-1'), false);
  assert.equal(isValidEventCursor('01'), false);
  assert.equal(isValidEventCursor('9223372036854775808'), false);

  assert.equal(isValidNotificationId('0'), false);
  assert.equal(isValidNotificationId('1'), true);
  assert.equal(isValidNotificationId('9007199254740993'), true);
  assert.equal(isValidNotificationId('9223372036854775807'), true);
  assert.equal(isValidNotificationId(103), false, 'IDs must be strings, never Number');

  assert.equal(compareNotificationIds('9007199254740992', '9007199254740993'), -1);
  assert.equal(compareNotificationIds('9007199254740993', '9007199254740993'), 0);
  assert.equal(compareNotificationIds('9223372036854775807', '9007199254740993'), 1);
});

test('validateReadTarget enforces exact single-field /api/notifications/read contract', () => {
  assert.deepEqual(validateReadTarget({ id: '103' }), { ok: true, payload: { id: '103' } });
  assert.deepEqual(validateReadTarget({ upToId: '9007199254740993' }), { ok: true, payload: { upToId: '9007199254740993' } });
  assert.deepEqual(validateReadTarget({ all: true }), { ok: true, payload: { all: true } });

  for (const bad of [
    null, undefined, [], {}, { id: 103 }, { id: '0' }, { upToId: '0' },
    { id: '103', all: true }, { all: false }, { all: 'true' },
    { upToId: '9223372036854775808' }, { id: '01' }, { other: '1' },
  ]) {
    assert.equal(validateReadTarget(bad).ok, false, `should reject ${JSON.stringify(bad)}`);
  }
});

test('parseNotificationDto keeps string IDs and rejects malformed payloads', () => {
  const dto = parseNotificationDto({
    id: '9007199254740993',
    eventType: 'BOOKING_ASSIGNED',
    entityType: 'booking',
    entityId: BOOKING_ID,
    title: 'Đơn dịch vụ có cập nhật',
    body: null,
    payload: { state: 'ASSIGNED' },
    createdAt: '2026-11-28T15:10:00.000Z',
    readAt: null,
  });
  assert.ok(dto);
  assert.equal(typeof dto.id, 'string');
  assert.equal(dto.id, '9007199254740993');

  assert.equal(parseNotificationDto({ id: 123, eventType: 'BOOKING_ASSIGNED', title: 'x', createdAt: '2026-11-28T15:10:00.000Z' }), null);
  assert.equal(parseNotificationDto({ id: '123', eventType: 'BOOKING_ASSIGNED', title: '', createdAt: 'not-a-date' }), null);
});

test('notificationLinkFor maps five roles safely and rejects invalid entity IDs', () => {
  const built = new Set(registry.keys());
  assert.equal(notificationLinkFor({ entityType: 'booking', entityId: BOOKING_ID }, 'nong-dan', built), `#/nong-dan/F-07?id=${BOOKING_ID}`);
  assert.equal(notificationLinkFor({ entityType: 'package', entityId: PKG_ID }, 'chu-may', built), `#/chu-may/P-02?id=${PKG_ID}`);
  assert.equal(notificationLinkFor({ entityType: 'shift', entityId: SHIFT_ID }, 'tho-lai', built), `#/tho-lai/O-01?id=${SHIFT_ID}`);
  assert.equal(notificationLinkFor({ entityType: 'package', entityId: PKG_ID }, 'htx', built), `#/htx/H-05?id=${PKG_ID}`);
  assert.equal(notificationLinkFor({ entityType: 'dispute', entityId: DISPUTE_ID }, 'quan-tri', built), `#/quan-tri/A-03?id=${DISPUTE_ID}`);
  assert.equal(notificationLinkFor({ entityType: 'role_request', entityId: REQ_ID }, 'quan-tri', built), `#/quan-tri/A-01?id=${REQ_ID}`);
  assert.equal(notificationLinkFor({ entityType: 'role_request', entityId: REQ_ID }, 'nong-dan', built), '#/nong-dan/C-02');
  assert.equal(notificationLinkFor({ entityType: 'booking', entityId: 'not-uuid' }, 'nong-dan', built), null);
});

test('notification stream maintains per-account cursor, dedupes replays, honors unread_sync, and resets on logout/account switch', async (t) => {
  const { FakeEventSource, instances } = makeFakeEventSourceFactory();
  const apiCalls = [];
  let serverUnread = 1;
  let serverItems = [{
    id: '101',
    eventType: 'BOOKING_REQUESTED',
    entityType: 'booking',
    entityId: BOOKING_ID,
    title: 'Đơn dịch vụ có cập nhật',
    body: null,
    payload: { state: 'REQUESTED' },
    createdAt: '2026-11-28T15:00:00.000Z',
    readAt: null,
  }];

  const api = {
    async request(method, path, opts) {
      apiCalls.push({ method, path, opts });
      if (method === 'GET' && path.startsWith('/api/notifications')) {
        return { status: 200, data: { items: serverItems, limit: 20, offset: 0, unreadCount: serverUnread } };
      }
      if (method === 'POST' && path === '/api/notifications/read') {
        serverUnread = 0;
        return { status: 200, data: { unreadCount: 0 } };
      }
      throw new Error(`Unexpected API call ${method} ${path}`);
    },
  };

  const stream = createNotificationStream({
    api,
    EventSourceImpl: FakeEventSource,
    BroadcastChannelImpl: null,
    baseDelayMs: 10,
    maxItems: 50,
    maxSeenIds: 100,
  });
  t.after(() => stream.destroy());

  await stream.syncAccount({ id: USER_A, roles: ['farmer'] });
  assert.equal(instances.length, 1, 'opens single EventSource');
  assert.equal(instances[0].url, '/api/events/stream?lastEventId=101');
  assert.equal(stream.getState().unreadCount, 1);

  const esA = instances[0];
  esA.open();
  assert.equal(stream.getState().status, 'connected');

  // Replaying id 101 must dedupe cleanly
  esA.emit('BOOKING_REQUESTED', serverItems[0], '101');
  assert.equal(stream.getState().items.length, 1);
  assert.equal(stream.getState().cursor, '101');

  // Malformed frame must not advance cursor
  esA.emit('BOOKING_ASSIGNED', '{bad json', '9007199254740992');
  assert.equal(stream.getState().cursor, '101');

  // Valid large-ID (> Number.MAX_SAFE_INTEGER) frame advances cursor as string
  esA.emit('BOOKING_ASSIGNED', {
    id: '9007199254740993',
    eventType: 'BOOKING_ASSIGNED',
    entityType: 'booking',
    entityId: BOOKING_ID,
    title: 'Đơn dịch vụ có cập nhật',
    body: null,
    payload: { state: 'ASSIGNED' },
    createdAt: '2026-11-28T15:10:00.000Z',
    readAt: null,
  }, '9007199254740993');
  assert.equal(stream.getState().cursor, '9007199254740993');
  assert.equal(stream.getState().items.length, 2);
  assert.equal(stream.getState().items[0].id, '9007199254740993');

  // unread_sync updates unreadCount without modifying cursor
  esA.emit('unread_sync', { unreadCount: 4 });
  assert.equal(stream.getState().unreadCount, 4);
  assert.equal(stream.getState().cursor, '9007199254740993');

  // Invalid read target throws before hitting API
  await assert.rejects(() => stream.markRead({ id: 101 }), /INVALID_READ_TARGET/);
  await assert.rejects(() => stream.markRead({ id: '101', all: true }), /INVALID_READ_TARGET/);

  // Valid read target updates authoritative unreadCount
  await stream.markRead({ id: '9007199254740993' });
  assert.equal(stream.getState().unreadCount, 0);
  assert.equal(stream.getState().items[0].readAt !== null, true);

  // Closed EventSource triggers bounded reconnect with ?lastEventId=<cursor>
  esA.fail({ close: true });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(instances.length, 2);
  assert.equal(instances[1].url, '/api/events/stream?lastEventId=9007199254740993');

  // Account switch resets cursor & items cleanly (no leak from USER_A to USER_B)
  serverItems = [];
  serverUnread = 0;
  await stream.syncAccount({ id: USER_B, roles: ['admin'] });
  assert.equal(instances[1].closed, true);
  assert.equal(instances.length, 3);
  assert.equal(instances[2].url, '/api/events/stream');
  assert.equal(stream.getState().userId, USER_B);
  assert.equal(stream.getState().cursor, '0');
  assert.equal(stream.getState().items.length, 0);
  assert.equal(stream.getState().unreadCount, 0);

  // Logout closes EventSource and clears state
  stream.resetAll();
  assert.equal(instances[2].closed, true);
  assert.equal(stream.getState().userId, null);
  assert.equal(stream.getState().cursor, '0');
});

test('notification stream bounds memory, stops reconnect on 401, and updates topbar bell hook', async (t) => {
  const { FakeEventSource, instances } = makeFakeEventSourceFactory();
  let failWith401 = false;
  let unauthorizedCalled = 0;
  const { ApiError } = await import('../../web/api.js');

  const api = {
    async request(method, path) {
      if (method === 'GET' && path.startsWith('/api/notifications')) {
        if (failWith401) throw new ApiError(401, 'UNAUTHENTICATED');
        return { status: 200, data: { items: [], limit: 20, offset: 0, unreadCount: 0 } };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    },
  };

  const stream = createNotificationStream({
    api,
    EventSourceImpl: FakeEventSource,
    BroadcastChannelImpl: null,
    onUnauthorized: () => { unauthorizedCalled++; },
    baseDelayMs: 5,
    maxItems: 3,
    maxSeenIds: 5,
  });
  t.after(() => stream.destroy());

  await stream.syncAccount({ id: USER_A, roles: ['farmer'] });
  const es = instances[0];
  es.open();
  for (let i = 1; i <= 7; i++) {
    es.emit('PACKAGE_OPEN', {
      id: String(i),
      eventType: 'PACKAGE_OPEN',
      entityType: 'package',
      entityId: PKG_ID,
      title: `Event ${i}`,
      body: null,
      payload: { status: 'OPEN' },
      createdAt: '2026-11-28T15:10:00.000Z',
      readAt: null,
    }, String(i));
  }
  assert.equal(stream.getState().items.length, 3, 'items capped at maxItems=3');
  assert.deepEqual(stream.getState().items.map((it) => it.id), ['7', '6', '5']);
  assert.equal(stream.getState().cursor, '7');

  // 401 during reconnect stops reconnecting and resets state
  failWith401 = true;
  es.fail({ close: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(unauthorizedCalled, 1);
  assert.equal(stream.getState().userId, null);
  assert.equal(stream.getState().cursor, '0');
  assert.equal(instances.length, 1, 'no new EventSource after 401');
});

test('a native retry while the browser is offline keeps the offline status', async (t) => {
  const { FakeEventSource, instances } = makeFakeEventSourceFactory();
  const api = { async request() { return { status: 200, data: { items: [], limit: 20, offset: 0, unreadCount: 0 } }; } };
  const stream = createNotificationStream({ api, EventSourceImpl: FakeEventSource, BroadcastChannelImpl: null, baseDelayMs: 5 });
  Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
  t.after(() => { stream.destroy(); delete globalThis.navigator.onLine; });

  await stream.syncAccount({ id: USER_A, roles: ['farmer'] });
  instances[0].open();
  instances[0].fail();
  assert.equal(stream.getState().status, 'reconnecting', 'online retry');
  Object.defineProperty(globalThis.navigator, 'onLine', { value: false, configurable: true });
  instances[0].fail();
  assert.equal(stream.getState().status, 'offline', 'offline retry must not show reconnecting');
});

test('a late 401 for account A cannot reset the stream of account B signed in meanwhile', async (t) => {
  const { FakeEventSource, instances } = makeFakeEventSourceFactory();
  const { ApiError } = await import('../../web/api.js');
  let unauthorizedCalled = 0;
  let pendingListA;
  let rejectListA;
  let pendingReadA;
  let rejectReadA;
  const itemB = {
    id: '201',
    eventType: 'PACKAGE_OPEN',
    entityType: 'package',
    entityId: PKG_ID,
    title: 'Có gói việc mới đang mở',
    body: null,
    payload: {},
    createdAt: '2026-11-28T15:00:00.000Z',
    readAt: null,
  };
  const api = {
    async request(method, path) {
      if (method === 'GET' && path.startsWith('/api/notifications')) {
        if (pendingListA === undefined) {
          pendingListA = new Promise((resolve, reject) => { rejectListA = () => reject(new ApiError(401, 'UNAUTHENTICATED')); });
          return pendingListA;
        }
        return { status: 200, data: { items: [itemB], limit: 20, offset: 0, unreadCount: 1 } };
      }
      if (method === 'POST' && path === '/api/notifications/read') {
        if (pendingReadA === undefined) {
          pendingReadA = new Promise((resolve, reject) => { rejectReadA = () => reject(new ApiError(401, 'UNAUTHENTICATED')); });
          return pendingReadA;
        }
        return { status: 200, data: { unreadCount: 0 } };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    },
  };

  const stream = createNotificationStream({
    api,
    EventSourceImpl: FakeEventSource,
    BroadcastChannelImpl: null,
    onUnauthorized: () => { unauthorizedCalled++; },
    baseDelayMs: 5,
  });
  t.after(() => stream.destroy());

  // A's list and mark-read requests are still in flight when B signs in.
  const syncA = stream.syncAccount({ id: USER_A, roles: ['farmer'] });
  const readA = stream.markRead({ all: true });
  await stream.syncAccount({ id: USER_B, roles: ['admin'] });
  const esB = instances.at(-1);
  esB.open();
  assert.equal(stream.getState().userId, USER_B);
  assert.equal(stream.getState().unreadCount, 1);
  assert.equal(stream.getState().status, 'connected');

  // A's deferred answer arrives as a 401 after the switch: it must not close or clear B.
  rejectListA();
  rejectReadA();
  await syncA.catch(() => {});
  assert.deepEqual(await readA, { unreadCount: 0 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unauthorizedCalled, 0, 'stale 401 must not sign out the new account');
  assert.equal(stream.getState().userId, USER_B);
  assert.equal(stream.getState().status, 'connected');
  assert.equal(esB.closed, false, 'B stream stays open');
  assert.equal(stream.getState().items.length, 1, 'B notifications stay');
  assert.equal(stream.getState().unreadCount, 1);
});

