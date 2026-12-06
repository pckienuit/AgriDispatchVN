import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import pg from 'pg';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { bootstrapDatabase } from '../../scripts/bootstrap-db.js';
import { migrate } from '../../scripts/migrate.js';
import { reconcileEvidence } from '../../scripts/reconcile-evidence.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const INTERNAL_SECRET = 'integration-role-lock-race-secret-01234';
const PASSWORD = 'role-lock-race-integration-passphrase';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const authHeader = (token) => ({ Authorization: `Bearer ${token}` });
const randPw = () => `rt_${randomBytes(24).toString('base64url')}_A1!`;

function roleUrl(baseUrl, username, password) {
  const url = new URL(baseUrl);
  url.username = username;
  url.password = password;
  return url.href;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class MemoryStore {
  constructor() {
    this.objects = new Map();
    this.removes = [];
    this.onPut = null;
  }
  async put(key, bytes, contentType) {
    const etag = `"${key.slice(-12)}"`;
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType, etag });
    if (this.onPut) await this.onPut(key);
    return { etag, versionId: null };
  }
  async get(key) {
    const item = this.objects.get(key);
    return item ? { bytes: Buffer.from(item.bytes), contentType: item.contentType, etag: item.etag } : null;
  }
  async remove(key) {
    this.removes.push(key);
    return this.objects.delete(key);
  }
}

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function registerAndLogin(accountUrl, adminPool, email, name, roles = []) {
  const reg = await fetch(`${accountUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, name, password: PASSWORD }),
  });
  assert.equal(reg.status, 201);
  const { user } = await reg.json();
  for (const role of roles) {
    await adminPool.query('INSERT INTO account.user_roles(user_id, role) VALUES($1, $2) ON CONFLICT DO NOTHING', [user.id, role]);
  }
  const login = await fetch(`${accountUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  return { id: user.id, token: (await login.json()).token };
}

async function makePng(r, g, b) {
  return sharp({ create: { width: 32, height: 24, channels: 3, background: { r, g, b } } }).png().toBuffer();
}

async function waitForBlockedBy(adminPool, { blockerPid, waitEvent, queryPattern }) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const { rows } = await adminPool.query(
      `SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, left(query, 120) AS q
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND ($1::text IS NULL OR wait_event = $1)
          AND ($2::text IS NULL OR query ILIKE $2)
          AND ($3::int IS NULL OR $3 = ANY(pg_blocking_pids(pid)))`,
      [waitEvent ?? null, queryPattern ?? null, blockerPid ?? null],
    );
    if (rows.length > 0) return rows[0];
    await new Promise((r) => setTimeout(r, 15));
  }
  const snap = await adminPool.query(
    `SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, state, left(query, 120) AS q
       FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`,
  );
  throw new Error(`Timed out waiting for lock (waitEvent=${waitEvent}, pattern=${queryPattern}, blocker=${blockerPid}); active=${JSON.stringify(snap.rows)}`);
}

// Wraps pool.connect() so a test can observe the exact DB backend PID and pause right before COMMIT
// on a targeted SQL statement (after roles have already been read).
function createCommitHookPool(innerPool) {
  let hook = null;
  const waiters = new Set();
  return {
    setHook(nextHook) { hook = nextHook; },
    abortHooks() {
      hook = null;
      for (const w of waiters) w.resolve();
      waiters.clear();
    },
    query: (...args) => innerPool.query(...args),
    connect: async () => {
      const db = await innerPool.connect();
      const pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      return {
        query: async (sql, ...rest) => {
          const result = await db.query(sql, ...rest);
          if (hook && hook.match(sql)) {
            const active = hook;
            hook = null;
            const guard = deferred();
            waiters.add(guard);
            try {
              await Promise.race([active.onAfterQuery({ pid, sql, result }), guard.promise]);
            } finally {
              waiters.delete(guard);
            }
          }
          return result;
        },
        release: (broken) => db.release(broken),
      };
    },
  };
}

async function setupRuntimeEnv(t) {
  const suffix = randomBytes(4).toString('hex');
  const roles = { account: `rt_rl_acc_${suffix}`, booking: `rt_rl_book_${suffix}` };
  const passwords = { account: randPw(), booking: randPw() };
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const migPool = createPool(db.url, { statementTimeout: 60000 });
  const rootClient = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await rootClient.connect();

  t.after(async () => {
    bookPool.abortHooks();
    await accPool.end().catch(() => {});
    await rawBookPool.end().catch(() => {});
    for (const r of [roles.account, roles.booking]) {
      await migPool.query(`DROP OWNED BY "${r}" CASCADE`).catch(() => {});
    }
    await migPool.end().catch(() => {});
    await db.drop().catch(() => {});
    for (const r of [roles.account, roles.booking]) {
      await rootClient.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => {});
    }
    await rootClient.end().catch(() => {});
  });

  await migrate(migPool);
  await seedCatalog(migPool);
  await bootstrapDatabase(migPool, { roles, passwords });

  const accPool = createPool(roleUrl(db.url, roles.account, passwords.account));
  const rawBookPool = createPool(roleUrl(db.url, roles.booking, passwords.booking));
  const bookPool = createCommitHookPool(rawBookPool);

  const store = new MemoryStore();
  const accountUrl = await listen(t, createAccountApp({ pool: accPool, internalServiceToken: INTERNAL_SECRET }));
  const origin = await listen(t, createApp({ pool: bookPool, accountServiceUrl: accountUrl, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));

  const farmer = await registerAndLogin(accountUrl, accPool, 'race-farmer@example.test', 'Farmer', ['farmer']);
  const coop = await registerAndLogin(accountUrl, accPool, 'race-coop@example.test', 'Coop', ['coop']);
  const provider = await registerAndLogin(accountUrl, accPool, 'race-provider@example.test', 'Provider', ['provider']);
  const operator = await registerAndLogin(accountUrl, accPool, 'race-operator@example.test', 'Operator', ['operator']);
  const admin = await registerAndLogin(accountUrl, accPool, 'race-admin@example.test', 'Admin', ['admin']);

  return { db, migPool, accPool, rawBookPool, bookPool, roles, store, accountUrl, origin, farmer, coop, provider, operator, admin };
}

async function seedChain(migPool, { farmerId, coopId, providerId, operatorId }, { withShift = false, completeShift = false } = {}) {
  const fieldId = (await migPool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa lock-race', 'An Giang', 10000) RETURNING id",
    [farmerId],
  )).rows[0].id;
  const bookingId = (await migPool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-15T08:00:00Z'::timestamptz, '2026-12-15T12:00:00Z'::timestamptz,
            'Thửa lock-race', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmerId, fieldId, coopId],
  )).rows[0].id;
  const machineId = (await migPool.query(
    "INSERT INTO dispatch.machines(owner_id, name, machine_type) VALUES($1, 'Máy lock-race', 'harvester') RETURNING id",
    [providerId],
  )).rows[0].id;
  const pkgId = (await migPool.query(
    `INSERT INTO dispatch.packages(
       coop_id, service_id, locality, window_start_at, window_end_at, provider_id, machine_id, operator_id, status
     )
     SELECT $1, service_id, 'An Giang', start_at, end_at, $2, $4, $5, 'CLAIMED'
       FROM dispatch.bookings WHERE id = $3
     RETURNING id`,
    [coopId, providerId, bookingId, machineId, operatorId],
  )).rows[0].id;
  await migPool.query('INSERT INTO dispatch.package_bookings(package_id, booking_id) VALUES($1, $2)', [pkgId, bookingId]);
  await migPool.query("UPDATE dispatch.bookings SET state = 'GROUPED' WHERE id = $1", [bookingId]);
  await migPool.query("UPDATE dispatch.bookings SET state = 'ASSIGNED' WHERE id = $1", [bookingId]);

  let shiftId = null;
  if (withShift || completeShift) {
    const rSeq = (await migPool.query(
      "INSERT INTO dispatch.readiness_events(booking_id, drained, mature, intake_ready, actor_id) VALUES($1, true, true, true, $2) RETURNING sequence",
      [bookingId, farmerId],
    )).rows[0].sequence;
    await migPool.query(
      `INSERT INTO dispatch.field_inspections(booking_id, package_id, reviewer_id, result, readiness_sequence, window_start_at, window_end_at)
       SELECT $1, $2, $3, 'PASSED', $4, window_start_at, window_end_at FROM dispatch.packages WHERE id = $2`,
      [bookingId, pkgId, coopId, rSeq],
    );
    shiftId = (await migPool.query(
      "INSERT INTO dispatch.shifts(package_id, status, completed_at, area_m2) VALUES($1, $2, $3, $4) RETURNING id",
      [pkgId, completeShift ? 'COMPLETED' : 'RUNNING', completeShift ? new Date('2026-12-15T12:00:00Z') : null, completeShift ? 10000 : null],
    )).rows[0].id;
  }
  return { bookingId, pkgId, shiftId };
}

test('HTTP INSPECTION: role delete after role read before finalization COMMIT blocks until upload commits (linearizable before revoke)', async (t) => {
  const { migPool, accPool, bookPool, store, origin, farmer, coop, provider, operator } = await setupRuntimeEnv(t);
  const { bookingId } = await seedChain(migPool, { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id });
  const png = await makePng(10, 20, 30);

  const readyToCommit = deferred();
  const allowCommit = deferred();
  t.after(() => allowCommit.resolve());
  let uploadPid = null;

  bookPool.setHook({
    match: (sql) => typeof sql === 'string' && sql.includes("UPDATE dispatch.evidence SET status='UPLOADED'"),
    onAfterQuery: async ({ pid }) => {
      uploadPid = pid;
      readyToCommit.resolve();
      await allowCommit.promise;
    },
  });

  const uploadPromise = fetch(`${origin}/api/bookings/${bookingId}/inspection-evidence`, {
    method: 'POST',
    headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
    body: png,
  });

  await readyToCommit.promise;
  assert.ok(uploadPid);

  let revokeFinished = false;
  const revokePromise = accPool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id]).then((res) => {
    revokeFinished = true;
    return res;
  });

  await waitForBlockedBy(migPool, { blockerPid: uploadPid, waitEvent: 'advisory', queryPattern: '%DELETE FROM account.user_roles%' });
  assert.equal(revokeFinished, false, 'role delete must block until upload transaction commits');

  allowCommit.resolve();
  const [uploadRes, revokeRes] = await Promise.all([uploadPromise, revokePromise]);
  assert.equal(uploadRes.status, 201);
  assert.equal(revokeRes.rowCount, 1);

  const row = (await migPool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'INSPECTION' AND booking_id = $1", [bookingId])).rows[0];
  assert.equal(row.status, 'UPLOADED');
  assert.equal(store.objects.size, 1);
});

test('HTTP INSPECTION: uncommitted role delete blocks finalization until revoke commits, then fails closed', async (t) => {
  const { migPool, accPool, store, origin, farmer, coop, provider, operator } = await setupRuntimeEnv(t);
  const { bookingId } = await seedChain(migPool, { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id });
  const png = await makePng(40, 50, 60);

  const revoker = await accPool.connect();
  let revokerPid;
  let uploadPromise;
  try {
    revokerPid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    store.onPut = async () => {
      await revoker.query('BEGIN');
      const del = await revoker.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id]);
      assert.equal(del.rowCount, 1);
    };

    uploadPromise = fetch(`${origin}/api/bookings/${bookingId}/inspection-evidence`, {
      method: 'POST',
      headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
      body: png,
    });

    await waitForBlockedBy(migPool, { blockerPid: revokerPid, waitEvent: 'advisory', queryPattern: '%lock_user_roles%' });
    await revoker.query('COMMIT');
  } finally {
    await revoker.query('ROLLBACK').catch(() => {});
    revoker.release();
  }

  const res = await uploadPromise;
  const body = await res.json();
  assert.equal(res.status, 404);
  assert.equal(body.error.code, 'NOT_FOUND');

  const row = (await migPool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'INSPECTION' AND booking_id = $1", [bookingId])).rows[0];
  assert.equal(row.status, 'FAILED');
  assert.equal(store.objects.size, 0);
});

test('HTTP SHIFT and ACCEPTANCE: role revocation races serialize via lock_user_roles and fail closed when revoked first', async (t) => {
  const { migPool, accPool, bookPool, store, origin, farmer, coop, provider, operator } = await setupRuntimeEnv(t);
  const shiftChain = await seedChain(migPool, { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id }, { withShift: true });
  const accChain = await seedChain(migPool, { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id }, { completeShift: true });

  // 1) SHIFT linearizable before revoke: pause upload before COMMIT -> operator delete blocks -> upload 201 -> revoke completes.
  const readyShift = deferred();
  const allowShiftCommit = deferred();
  t.after(() => allowShiftCommit.resolve());
  let shiftUploadPid = null;
  bookPool.setHook({
    match: (sql) => typeof sql === 'string' && sql.includes("UPDATE dispatch.evidence SET status='UPLOADED'"),
    onAfterQuery: async ({ pid }) => {
      shiftUploadPid = pid;
      readyShift.resolve();
      await allowShiftCommit.promise;
    },
  });
  const shiftUploadP = fetch(`${origin}/api/shifts/${shiftChain.shiftId}/evidence`, {
    method: 'POST',
    headers: { ...authHeader(operator.token), 'Content-Type': 'image/png' },
    body: await makePng(11, 22, 33),
  });
  await readyShift.promise;
  let opRevoked = false;
  const opRevokeP = accPool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'operator'", [operator.id]).then((r) => { opRevoked = true; return r; });
  await waitForBlockedBy(migPool, { blockerPid: shiftUploadPid, waitEvent: 'advisory', queryPattern: '%DELETE FROM account.user_roles%' });
  assert.equal(opRevoked, false);
  allowShiftCommit.resolve();
  const [shiftRes, opRevRes] = await Promise.all([shiftUploadP, opRevokeP]);
  assert.equal(shiftRes.status, 201);
  assert.equal(opRevRes.rowCount, 1);

  // 2) SHIFT revoke first -> next upload blocks during finalization -> commits FAILED + removes object.
  await migPool.query("INSERT INTO account.user_roles(user_id, role) VALUES($1, 'operator') ON CONFLICT DO NOTHING", [operator.id]);
  const revShift = await accPool.connect();
  let shiftFailP;
  try {
    const pid = (await revShift.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    store.onPut = async () => {
      await revShift.query('BEGIN');
      await revShift.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'operator'", [operator.id]);
    };
    shiftFailP = fetch(`${origin}/api/shifts/${shiftChain.shiftId}/evidence`, {
      method: 'POST',
      headers: { ...authHeader(operator.token), 'Content-Type': 'image/png' },
      body: await makePng(44, 55, 66),
    });
    await waitForBlockedBy(migPool, { blockerPid: pid, waitEvent: 'advisory', queryPattern: '%lock_user_roles%' });
    await revShift.query('COMMIT');
  } finally {
    store.onPut = null;
    await revShift.query('ROLLBACK').catch(() => {});
    revShift.release();
  }
  const shiftFailRes = await shiftFailP;
  assert.equal(shiftFailRes.status, 404);
  const shiftRows = (await migPool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'SHIFT' AND shift_id = $1 ORDER BY created_at", [shiftChain.shiftId])).rows;
  assert.deepEqual(shiftRows.map((r) => r.status), ['UPLOADED', 'FAILED']);

  // 3) ACCEPTANCE revoke provider first -> upload blocks -> fails closed 404 + FAILED + object removed.
  const revAcc = await accPool.connect();
  let accFailP;
  try {
    const pid = (await revAcc.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    store.onPut = async () => {
      await revAcc.query('BEGIN');
      await revAcc.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'provider'", [provider.id]);
    };
    accFailP = fetch(`${origin}/api/bookings/${accChain.bookingId}/acceptance-evidence`, {
      method: 'POST',
      headers: { ...authHeader(provider.token), 'Content-Type': 'image/png' },
      body: await makePng(77, 88, 99),
    });
    await waitForBlockedBy(migPool, { blockerPid: pid, waitEvent: 'advisory', queryPattern: '%lock_user_roles%' });
    await revAcc.query('COMMIT');
  } finally {
    store.onPut = null;
    await revAcc.query('ROLLBACK').catch(() => {});
    revAcc.release();
  }
  const accFailRes = await accFailP;
  assert.equal(accFailRes.status, 404);
  const accRow = (await migPool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'ACCEPTANCE' AND booking_id = $1", [accChain.bookingId])).rows[0];
  assert.equal(accRow.status, 'FAILED');
});

test('reconcileEvidence: role delete after liveActor read blocks until settle COMMIT, and revoke first fails closed across role-dependent contexts while DISPUTE stays identity-based', async (t) => {
  const { migPool, accPool, bookPool, store, farmer, coop, provider, operator } = await setupRuntimeEnv(t);
  const c1 = await seedChain(migPool, { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id });
  const c2 = await seedChain(migPool, { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id }, { completeShift: true });

  const insertOldPending = async ({ contextType, targetId, uploaderId, bytes }) => {
    const id = randomUUID();
    const digest = sha256(bytes);
    const key = `${targetId}/${id}/${digest}`;
    const col = contextType === 'DISPUTE' ? 'dispute_id' : contextType === 'SHIFT' ? 'shift_id' : 'booking_id';
    await migPool.query(
      `INSERT INTO dispatch.evidence(id, context_type, ${col}, uploader_id, status, content_type, byte_size, width, height, sha256, object_key, created_at)
       VALUES($1, $2, $3, $4, 'PENDING', 'image/png', $5, 32, 24, $6, $7, clock_timestamp() - interval '1 hour')`,
      [id, contextType, targetId, uploaderId, bytes.length, digest, key],
    );
    await store.put(key, bytes, 'image/png');
    return { id, key };
  };

  // Case A: reconcile reads roles -> pause before COMMIT -> role delete blocks until settle commits UPLOADED.
  const p1 = await insertOldPending({ contextType: 'INSPECTION', targetId: c1.bookingId, uploaderId: coop.id, bytes: await makePng(1, 2, 3) });
  const readySettle = deferred();
  const allowSettleCommit = deferred();
  t.after(() => allowSettleCommit.resolve());
  let settlePid = null;
  bookPool.setHook({
    match: (sql) => typeof sql === 'string' && sql.includes("UPDATE dispatch.evidence SET status='UPLOADED'"),
    onAfterQuery: async ({ pid }) => {
      settlePid = pid;
      readySettle.resolve();
      await allowSettleCommit.promise;
    },
  });
  const recP = reconcileEvidence(bookPool, store);
  await readySettle.promise;
  let delDone = false;
  const delP = accPool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id]).then((r) => { delDone = true; return r; });
  await waitForBlockedBy(migPool, { blockerPid: settlePid, waitEvent: 'advisory', queryPattern: '%DELETE FROM account.user_roles%' });
  assert.equal(delDone, false);
  allowSettleCommit.resolve();
  assert.deepEqual(await recP, { examined: 1, uploaded: 1, failed: 0, skipped: 0, errors: 0 });
  assert.equal((await delP).rowCount, 1);
  assert.equal((await migPool.query('SELECT status FROM dispatch.evidence WHERE id = $1', [p1.id])).rows[0].status, 'UPLOADED');

  // Case B: uncommitted farmer role delete blocks ACCEPTANCE reconcile, then commits -> reconcile fails closed.
  const p2 = await insertOldPending({ contextType: 'ACCEPTANCE', targetId: c2.bookingId, uploaderId: farmer.id, bytes: await makePng(4, 5, 6) });
  const revFarmer = await accPool.connect();
  let recFailP;
  try {
    const pid = (await revFarmer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await revFarmer.query('BEGIN');
    await revFarmer.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'farmer'", [farmer.id]);
    recFailP = reconcileEvidence(bookPool, store);
    await waitForBlockedBy(migPool, { blockerPid: pid, waitEvent: 'advisory', queryPattern: '%lock_user_roles%' });
    await revFarmer.query('COMMIT');
  } finally {
    await revFarmer.query('ROLLBACK').catch(() => {});
    revFarmer.release();
  }
  assert.deepEqual(await recFailP, { examined: 1, uploaded: 0, failed: 1, skipped: 0, errors: 0 });
  assert.equal((await migPool.query('SELECT status FROM dispatch.evidence WHERE id = $1', [p2.id])).rows[0].status, 'FAILED');
  assert.equal(store.objects.has(p2.key), false);

  // Case C: DISPUTE stays identity-based even when all roles of farmer are revoked.
  const disputeId = (await migPool.query(
    "INSERT INTO dispatch.disputes(booking_id, claimant_id, respondent_id, reason, status) VALUES($1, $2, $3, 'QUALITY', 'OPEN') RETURNING id",
    [c2.bookingId, farmer.id, provider.id],
  )).rows[0].id;
  const p3 = await insertOldPending({ contextType: 'DISPUTE', targetId: disputeId, uploaderId: farmer.id, bytes: await makePng(7, 8, 9) });
  assert.deepEqual(await reconcileEvidence(bookPool, store), { examined: 1, uploaded: 1, failed: 0, skipped: 0, errors: 0 });
  assert.equal((await migPool.query('SELECT status FROM dispatch.evidence WHERE id = $1', [p3.id])).rows[0].status, 'UPLOADED');
});

test('trigger/app lock parity, runtime privileges, and multi-user DML + role-requests interaction avoid inversion', async (t) => {
  const { migPool, accPool, rawBookPool, roles, accountUrl, admin, farmer, coop } = await setupRuntimeEnv(t);

  // 1) booking_runtime can execute account.lock_user_roles(uuid), cannot execute trigger fn, and keeps SELECT-only on user_roles.
  const { rows: [privs] } = await migPool.query(
    `SELECT
       has_function_privilege($1, 'account.lock_user_roles(uuid)', 'EXECUTE') AS acc_lock,
       has_function_privilege($2, 'account.lock_user_roles(uuid)', 'EXECUTE') AS book_lock,
       has_function_privilege('public', 'account.lock_user_roles(uuid)', 'EXECUTE') AS pub_lock,
       has_function_privilege($2, 'account.user_roles_lock_trigger()', 'EXECUTE') AS book_trig,
       has_function_privilege('public', 'account.user_roles_lock_trigger()', 'EXECUTE') AS pub_trig,
       has_table_privilege($2, 'account.user_roles', 'SELECT') AS book_sel,
       has_table_privilege($2, 'account.user_roles', 'INSERT') AS book_ins,
       has_table_privilege($2, 'account.user_roles', 'UPDATE') AS book_upd,
       has_table_privilege($2, 'account.user_roles', 'DELETE') AS book_del`,
    [roles.account, roles.booking],
  );
  assert.deepEqual(privs, {
    acc_lock: true, book_lock: true, pub_lock: false,
    book_trig: false, pub_trig: false,
    book_sel: true, book_ins: false, book_upd: false, book_del: false,
  });
  await assert.rejects(() => rawBookPool.query('SELECT role FROM account.user_roles WHERE user_id = $1 FOR SHARE', [coop.id]), { code: '42501' });
  await assert.rejects(() => accPool.query('SELECT * FROM dispatch.evidence LIMIT 1'), { code: '42501' });

  // 2) Exact same DB lock key (classid, objid, objsubid) between app lock_user_roles(uuid) and DELETE/INSERT/UPDATE trigger.
  const readAdvisoryLock = async (client) => (await client.query(
    "SELECT classid, objid, objsubid, mode FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()",
  )).rows;

  const bookClient = await rawBookPool.connect();
  const accClient = await accPool.connect();
  try {
    await bookClient.query('BEGIN');
    await bookClient.query('SELECT account.lock_user_roles($1)', [coop.id]);
    const appLocks = await readAdvisoryLock(bookClient);
    await bookClient.query('COMMIT');
    assert.equal(appLocks.length, 1);

    await accClient.query('BEGIN');
    await accClient.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id]);
    const delLocks = await readAdvisoryLock(accClient);
    await accClient.query('ROLLBACK');
    assert.deepEqual(delLocks, appLocks);

    await accClient.query('BEGIN');
    await accClient.query("UPDATE account.user_roles SET granted_by = $2 WHERE user_id = $1 AND role = 'coop'", [coop.id, admin.id]);
    const updLocks = await readAdvisoryLock(accClient);
    await accClient.query('ROLLBACK');
    assert.deepEqual(updLocks, appLocks);

    // 3) Role-request approval (account writer locking admin FOR SHARE -> INSERT user_roles) fires the lock trigger too.
    const reqRes = await fetch(`${accountUrl}/api/role-requests`, {
      method: 'POST',
      headers: { ...authHeader(farmer.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'operator' }),
    });
    assert.equal(reqRes.status, 201);
    const requestId = (await reqRes.json()).request.id;

    // Hold lock_user_roles(farmer.id) in bookClient -> admin approval must wait on farmer's advisory lock, then succeed after COMMIT.
    await bookClient.query('BEGIN');
    await bookClient.query('SELECT account.lock_user_roles($1)', [farmer.id]);
    const bookPid = (await bookClient.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let approveDone = false;
    const approveP = fetch(`${accountUrl}/api/admin/role-requests/${requestId}/approve`, {
      method: 'POST',
      headers: { ...authHeader(admin.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => { approveDone = true; return r; });
    await waitForBlockedBy(migPool, { blockerPid: bookPid, waitEvent: 'advisory', queryPattern: '%INSERT INTO account.user_roles%' });
    assert.equal(approveDone, false);
    await bookClient.query('COMMIT');
    const approveRes = await approveP;
    assert.equal(approveRes.status, 200);

    // 4) Multi-user DELETE acquires distinct advisory locks for each affected user in sorted order (no inversion).
    await accClient.query('BEGIN');
    await accClient.query('DELETE FROM account.user_roles WHERE user_id = ANY($1::uuid[])', [[farmer.id, coop.id]]);
    const multiLocks = await readAdvisoryLock(accClient);
    await accClient.query('ROLLBACK');
    assert.equal(multiLocks.length, 2);
  } finally {
    await bookClient.query('ROLLBACK').catch(() => {});
    await accClient.query('ROLLBACK').catch(() => {});
    bookClient.release();
    accClient.release();
  }
});
