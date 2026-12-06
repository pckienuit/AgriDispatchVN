import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { reconcileEvidence } from '../../scripts/reconcile-evidence.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const INTERNAL_SECRET = 'integration-reconcile-ctx-secret-01234';
const PASSWORD = 'reconcile-ctx-integration-passphrase';
const HOUR = 3600000;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const authHeader = (token) => ({ Authorization: 'Bearer ' + token });

// Waits until some backend of this database is blocked on a lock, so the test can commit a concurrent change
// while the caller is provably parked on a lock wait.
async function waitForLockWait(pool, pattern) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query ILIKE $1`,
      [pattern],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`No backend waited on ${pattern}`);
}

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function registerAndLogin(accountUrl, pool, email, name, roles = []) {
  const reg = await fetch(`${accountUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, name, password: PASSWORD }),
  });
  assert.equal(reg.status, 201);
  const { user } = await reg.json();
  for (const role of roles) {
    await pool.query('INSERT INTO account.user_roles(user_id, role) VALUES($1, $2) ON CONFLICT DO NOTHING', [user.id, role]);
  }
  const login = await fetch(`${accountUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  return { id: user.id, token: (await login.json()).token };
}

class MemoryStore {
  constructor(pool) {
    this.pool = pool;
    this.objects = new Map();
    this.removes = [];
    this.statusAtRemove = [];
  }
  async put(key, bytes, contentType) {
    const etag = `"${key.slice(-12)}"`;
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType, etag });
    return { etag, versionId: null };
  }
  async get(key) {
    const object = this.objects.get(key);
    return object ? { bytes: Buffer.from(object.bytes), contentType: object.contentType, etag: object.etag } : null;
  }
  async remove(key) {
    this.removes.push(key);
    const row = (await this.pool.query('SELECT status FROM dispatch.evidence WHERE object_key=$1', [key])).rows[0];
    this.statusAtRemove.push(row?.status ?? null);
    return this.objects.delete(key);
  }
}

async function makePng(r, g, b, width = 32, height = 24) {
  return sharp({ create: { width, height, channels: 3, background: { r, g, b } } }).png().toBuffer();
}

async function setupEnv(t) {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  t.after(() => db.drop());
  const pool = createPool(db.url);
  t.after(() => pool.end());
  await migrate(pool);
  await seedCatalog(pool);
  const store = new MemoryStore(pool);
  const accountUrl = await listen(t, createAccountApp({ pool, internalServiceToken: INTERNAL_SECRET }));
  const origin = await listen(t, createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));
  const farmer = await registerAndLogin(accountUrl, pool, 'rec-farmer@example.test', 'Farmer', ['farmer']);
  const coop = await registerAndLogin(accountUrl, pool, 'rec-coop@example.test', 'Coop', ['coop']);
  const provider = await registerAndLogin(accountUrl, pool, 'rec-provider@example.test', 'Provider', ['provider']);
  const operator = await registerAndLogin(accountUrl, pool, 'rec-operator@example.test', 'Operator', ['operator']);
  return { pool, store, origin, farmer, coop, provider, operator };
}

async function createChain(pool, { farmerId, coopId, providerId, operatorId }, dayOffset = 0) {
  const day = new Date(Date.UTC(2026, 11, 1) + dayOffset * 86400000).toISOString().slice(0, 10);
  const fieldId = (await pool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa rec', 'An Giang', 10000) RETURNING id",
    [farmerId],
  )).rows[0].id;
  const bookingId = (await pool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, $4::timestamptz, $5::timestamptz,
            'Thửa rec', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmerId, fieldId, coopId, `${day}T08:00Z`, `${day}T12:00Z`],
  )).rows[0].id;
  const machineId = (await pool.query(
    "INSERT INTO dispatch.machines(owner_id, name, machine_type) VALUES($1, 'Máy rec', 'harvester') RETURNING id",
    [providerId],
  )).rows[0].id;
  const pkgId = (await pool.query(
    `INSERT INTO dispatch.packages(
       coop_id, service_id, locality, window_start_at, window_end_at, provider_id, machine_id, operator_id, status
     )
     SELECT $1, service_id, 'An Giang', start_at, end_at, $2, $4, $5, 'CLAIMED'
       FROM dispatch.bookings WHERE id = $3
     RETURNING id`,
    [coopId, providerId, bookingId, machineId, operatorId],
  )).rows[0].id;
  await pool.query('INSERT INTO dispatch.package_bookings(package_id, booking_id) VALUES($1, $2)', [pkgId, bookingId]);
  await pool.query("UPDATE dispatch.bookings SET state = 'GROUPED' WHERE id = $1", [bookingId]);
  await pool.query("UPDATE dispatch.bookings SET state = 'ASSIGNED' WHERE id = $1", [bookingId]);
  return { bookingId, pkgId };
}

async function addPassedInspection(pool, bookingId, pkgId, farmerId, coopId) {
  const seq = (await pool.query(
    'INSERT INTO dispatch.readiness_events(booking_id, actor_id, drained, mature, intake_ready) VALUES($1, $2, true, true, true) RETURNING sequence',
    [bookingId, farmerId],
  )).rows[0].sequence;
  await pool.query(
    `INSERT INTO dispatch.field_inspections(booking_id, package_id, reviewer_id, result, readiness_sequence, window_start_at, window_end_at)
     SELECT $1, id, $2, 'PASSED', $3, window_start_at, window_end_at FROM dispatch.packages WHERE id = $4`,
    [bookingId, coopId, seq, pkgId],
  );
}

async function insertPendingContext(pool, { contextType, targetId, uploaderId, bytes, width = 32, height = 24, ageMs = HOUR, digest }) {
  const id = randomUUID();
  const hash = digest ?? sha256(bytes);
  const key = `${targetId}/${id}/${hash}`;
  const targetCol = contextType === 'DISPUTE' ? 'dispute_id' : contextType === 'SHIFT' ? 'shift_id' : 'booking_id';
  await pool.query(
    `INSERT INTO dispatch.evidence(id, context_type, ${targetCol}, uploader_id, status, content_type, byte_size, width, height, sha256, object_key, created_at)
     VALUES($1, $2, $3, $4, 'PENDING', 'image/png', $5, $6, $7, $8, $9, clock_timestamp() - ($10::int * interval '1 millisecond'))`,
    [id, contextType, targetId, uploaderId, bytes.length, width, height, hash, key, ageMs],
  );
  return { id, key };
}

const rowOf = async (pool, id) => (await pool.query('SELECT status, etag, uploaded_at FROM dispatch.evidence WHERE id = $1', [id])).rows[0];

test('reconcileEvidence settles INSPECTION, SHIFT, ACCEPTANCE, and DISPUTE PENDING rows without starving later rows', async (t) => {
  const { pool, store, farmer, coop, provider, operator } = await setupEnv(t);
  const actors = { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id };

  const c1 = await createChain(pool, actors, 1);
  const c2 = await createChain(pool, actors, 2);
  await addPassedInspection(pool, c2.bookingId, c2.pkgId, farmer.id, coop.id);
  const shiftId = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c2.pkgId])).rows[0].id;

  const c3 = await createChain(pool, actors, 3);
  await addPassedInspection(pool, c3.bookingId, c3.pkgId, farmer.id, coop.id);
  const doneShiftId = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c3.pkgId])).rows[0].id;
  await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [doneShiftId]);

  const c4 = await createChain(pool, actors, 4);
  const disputeId = (await pool.query(
    "INSERT INTO dispatch.disputes(booking_id, claimant_id, respondent_id, reason, status) VALUES($1, $2, $3, 'QUALITY', 'OPEN') RETURNING id",
    [c4.bookingId, farmer.id, provider.id],
  )).rows[0].id;

  // Older new-context PENDING rows sit ahead of the DISPUTE row.
  const bInsp = await makePng(10, 20, 30);
  const bShift = await makePng(40, 50, 60);
  const bAcc = await makePng(70, 80, 90);
  const bDisp = await makePng(100, 110, 120);

  const insp = await insertPendingContext(pool, { contextType: 'INSPECTION', targetId: c1.bookingId, uploaderId: coop.id, bytes: bInsp, ageMs: 4 * HOUR });
  const shift = await insertPendingContext(pool, { contextType: 'SHIFT', targetId: shiftId, uploaderId: operator.id, bytes: bShift, ageMs: 3 * HOUR });
  const acc = await insertPendingContext(pool, { contextType: 'ACCEPTANCE', targetId: c3.bookingId, uploaderId: farmer.id, bytes: bAcc, ageMs: 2 * HOUR });
  const disp = await insertPendingContext(pool, { contextType: 'DISPUTE', targetId: disputeId, uploaderId: farmer.id, bytes: bDisp, ageMs: HOUR });

  for (const [k, b] of [[insp.key, bInsp], [shift.key, bShift], [acc.key, bAcc], [disp.key, bDisp]]) {
    await store.put(k, b, 'image/png');
  }

  // Run with limit 2 twice: first batch settles INSPECTION + SHIFT (no skip!), second batch settles ACCEPTANCE + DISPUTE!
  const r1 = await reconcileEvidence(pool, store, { limit: 2 });
  assert.deepEqual(r1, { examined: 2, uploaded: 2, failed: 0, skipped: 0, errors: 0 });
  const r2 = await reconcileEvidence(pool, store, { limit: 2 });
  assert.deepEqual(r2, { examined: 2, uploaded: 2, failed: 0, skipped: 0, errors: 0 });

  for (const row of [insp, shift, acc, disp]) {
    const after = await rowOf(pool, row.id);
    assert.equal(after.status, 'UPLOADED');
    assert.equal(after.etag, store.objects.get(row.key).etag);
    assert.notEqual(after.uploaded_at, null);
  }
  assert.deepEqual(store.removes, []);
});

test('reconcileEvidence marks ineligible or invalid new-context PENDING rows FAILED and removes objects only after commit', async (t) => {
  const { pool, store, farmer, coop, provider, operator } = await setupEnv(t);
  const actors = { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id };

  // 1. INSPECTION after shift started -> FAILED + deleted
  const c1 = await createChain(pool, actors, 1);
  const b1 = await makePng(11, 22, 33);
  const r1 = await insertPendingContext(pool, { contextType: 'INSPECTION', targetId: c1.bookingId, uploaderId: coop.id, bytes: b1 });
  await store.put(r1.key, b1, 'image/png');
  await addPassedInspection(pool, c1.bookingId, c1.pkgId, farmer.id, coop.id);
  await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING')", [c1.pkgId]);

  // 2. SHIFT after shift completed -> FAILED + deleted
  const c2 = await createChain(pool, actors, 2);
  await addPassedInspection(pool, c2.bookingId, c2.pkgId, farmer.id, coop.id);
  const s2 = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c2.pkgId])).rows[0].id;
  const b2 = await makePng(44, 55, 66);
  const r2 = await insertPendingContext(pool, { contextType: 'SHIFT', targetId: s2, uploaderId: operator.id, bytes: b2 });
  await store.put(r2.key, b2, 'image/png');
  await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [s2]);

  // 3. ACCEPTANCE after dispute opened -> FAILED + deleted
  const c3 = await createChain(pool, actors, 3);
  await addPassedInspection(pool, c3.bookingId, c3.pkgId, farmer.id, coop.id);
  const s3 = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c3.pkgId])).rows[0].id;
  await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [s3]);
  const b3 = await makePng(77, 88, 99);
  const r3 = await insertPendingContext(pool, { contextType: 'ACCEPTANCE', targetId: c3.bookingId, uploaderId: provider.id, bytes: b3 });
  await store.put(r3.key, b3, 'image/png');
  await pool.query("INSERT INTO dispatch.disputes(booking_id, claimant_id, respondent_id, reason, status) VALUES($1, $2, $3, 'QUALITY', 'OPEN')", [c3.bookingId, farmer.id, provider.id]);

  // 4. ACCEPTANCE after both consents -> FAILED + deleted
  const c4 = await createChain(pool, actors, 4);
  await addPassedInspection(pool, c4.bookingId, c4.pkgId, farmer.id, coop.id);
  const s4 = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c4.pkgId])).rows[0].id;
  await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [s4]);
  const b4 = await makePng(111, 122, 133);
  const r4 = await insertPendingContext(pool, { contextType: 'ACCEPTANCE', targetId: c4.bookingId, uploaderId: farmer.id, bytes: b4 });
  await store.put(r4.key, b4, 'image/png');
  await pool.query('INSERT INTO dispatch.acceptances(booking_id, version, proposer_id, area_m2, total_vnd) VALUES($1, 1, $2, 10000, 1000000)', [c4.bookingId, provider.id]);
  await pool.query("INSERT INTO dispatch.acceptance_consents(booking_id, version, party, actor_id) VALUES($1, 1, 'provider', $2), ($1, 1, 'owner', $3)", [c4.bookingId, provider.id, farmer.id]);

  // 5. Missing object for ACCEPTANCE -> FAILED, NO delete
  const c5 = await createChain(pool, actors, 5);
  await addPassedInspection(pool, c5.bookingId, c5.pkgId, farmer.id, coop.id);
  const s5 = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c5.pkgId])).rows[0].id;
  await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [s5]);
  const b5 = await makePng(144, 155, 166);
  const r5 = await insertPendingContext(pool, { contextType: 'ACCEPTANCE', targetId: c5.bookingId, uploaderId: farmer.id, bytes: b5 });

  // 6. Hash mismatch for SHIFT -> FAILED + deleted
  const c6 = await createChain(pool, actors, 6);
  await addPassedInspection(pool, c6.bookingId, c6.pkgId, farmer.id, coop.id);
  const s6 = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c6.pkgId])).rows[0].id;
  const b6 = await makePng(177, 188, 199);
  const r6 = await insertPendingContext(pool, { contextType: 'SHIFT', targetId: s6, uploaderId: operator.id, bytes: b6, digest: sha256(b5) });
  await store.put(r6.key, b6, 'image/png');

  const res = await reconcileEvidence(pool, store, { limit: 20 });
  assert.deepEqual(res, { examined: 6, uploaded: 0, failed: 6, skipped: 0, errors: 0 });
  for (const r of [r1, r2, r3, r4, r5, r6]) {
    assert.equal((await rowOf(pool, r.id)).status, 'FAILED');
  }
  assert.deepEqual(store.removes.sort(), [r1.key, r2.key, r3.key, r4.key, r6.key].sort());
  assert.deepEqual(store.statusAtRemove, ['FAILED', 'FAILED', 'FAILED', 'FAILED', 'FAILED']);
  assert.equal(store.objects.size, 0);
});

test('unknown COMMIT outcome for new context never deletes object, and HTTP crash-unknown PENDING counts toward cap until reconciled', async (t) => {
  const { pool, store, origin, farmer, coop, provider, operator } = await setupEnv(t);
  const actors = { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id };

  // Part A: unknown COMMIT during reconcile on SHIFT context leaves object intact and DB ends UPLOADED.
  const c1 = await createChain(pool, actors, 1);
  await addPassedInspection(pool, c1.bookingId, c1.pkgId, farmer.id, coop.id);
  const shiftId = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c1.pkgId])).rows[0].id;
  const bShift = await makePng(20, 40, 60);
  const pendingShift = await insertPendingContext(pool, { contextType: 'SHIFT', targetId: shiftId, uploaderId: operator.id, bytes: bShift });
  await store.put(pendingShift.key, bShift, 'image/png');

  const uncertainPool = {
    query: (...a) => pool.query(...a),
    connect: async () => {
      const db = await pool.connect();
      return {
        query: async (sql, ...a) => {
          const r = await db.query(sql, ...a);
          if (sql === 'COMMIT') throw new Error('Synthetic lost commit response');
          return r;
        },
        release: (bad) => db.release(bad),
      };
    },
  };
  assert.deepEqual(await reconcileEvidence(uncertainPool, store), { examined: 1, uploaded: 0, failed: 0, skipped: 0, errors: 1 });
  assert.equal((await rowOf(pool, pendingShift.id)).status, 'UPLOADED');
  assert.deepEqual(store.removes, []);
  assert.equal(store.objects.has(pendingShift.key), true);

  // Part B: 9 uploaded + 1 stuck PENDING on ACCEPTANCE hits cap (10); same-hash retry returns 409 UPLOAD_PENDING;
  // after reconcile settles valid PENDING -> UPLOADED, retry returns 200 and list shows all 10.
  const c2 = await createChain(pool, actors, 2);
  await addPassedInspection(pool, c2.bookingId, c2.pkgId, farmer.id, coop.id);
  const doneShift = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [c2.pkgId])).rows[0].id;
  await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [doneShift]);

  for (let i = 1; i <= 9; i += 1) {
    const img = await makePng(i * 20, 10, 10);
    const up = await fetch(`${origin}/api/bookings/${c2.bookingId}/acceptance-evidence`, {
      method: 'POST',
      headers: { ...authHeader(farmer.token), 'Content-Type': 'image/png' },
      body: img,
    });
    assert.equal(up.status, 201);
  }

  const stuckImg = await makePng(220, 220, 220);
  const stuckRow = await insertPendingContext(pool, { contextType: 'ACCEPTANCE', targetId: c2.bookingId, uploaderId: farmer.id, bytes: stuckImg });
  await store.put(stuckRow.key, stuckImg, 'image/png');

  // Same-hash retry hits 409 UPLOAD_PENDING; 11th distinct image hits 409 EVIDENCE_LIMIT.
  const pendingRetry = await fetch(`${origin}/api/bookings/${c2.bookingId}/acceptance-evidence`, {
    method: 'POST',
    headers: { ...authHeader(farmer.token), 'Content-Type': 'image/png' },
    body: stuckImg,
  });
  assert.equal(pendingRetry.status, 409);
  assert.equal((await pendingRetry.json()).error.code, 'UPLOAD_PENDING');

  const extraImg = await makePng(250, 250, 250);
  const limitRes = await fetch(`${origin}/api/bookings/${c2.bookingId}/acceptance-evidence`, {
    method: 'POST',
    headers: { ...authHeader(provider.token), 'Content-Type': 'image/png' },
    body: extraImg,
  });
  assert.equal(limitRes.status, 409);
  assert.equal((await limitRes.json()).error.code, 'EVIDENCE_LIMIT');

  // Reconcile recovers stuckRow -> UPLOADED; same-hash retry now returns 200 with same ID.
  assert.deepEqual(await reconcileEvidence(pool, store), { examined: 1, uploaded: 1, failed: 0, skipped: 0, errors: 0 });
  const recoveredRetry = await fetch(`${origin}/api/bookings/${c2.bookingId}/acceptance-evidence`, {
    method: 'POST',
    headers: { ...authHeader(farmer.token), 'Content-Type': 'image/png' },
    body: stuckImg,
  });
  assert.equal(recoveredRetry.status, 200);
  assert.equal((await recoveredRetry.json()).evidence.id, stuckRow.id);

  // Part C: corrupt/missing stuck PENDING on INSPECTION occupies cap slot until reconcile marks FAILED,
  // freeing both the cap slot and the dedupe slot for retry!
  const c3 = await createChain(pool, actors, 3);
  for (let i = 1; i <= 9; i += 1) {
    const img = await makePng(5, i * 22, 5);
    const up = await fetch(`${origin}/api/bookings/${c3.bookingId}/inspection-evidence`, {
      method: 'POST',
      headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
      body: img,
    });
    assert.equal(up.status, 201);
  }
  const missingImg = await makePng(99, 99, 99);
  await insertPendingContext(pool, { contextType: 'INSPECTION', targetId: c3.bookingId, uploaderId: coop.id, bytes: missingImg });

  const blockedCap = await fetch(`${origin}/api/bookings/${c3.bookingId}/inspection-evidence`, {
    method: 'POST',
    headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
    body: extraImg,
  });
  assert.equal(blockedCap.status, 409);
  assert.equal((await blockedCap.json()).error.code, 'EVIDENCE_LIMIT');

  assert.deepEqual(await reconcileEvidence(pool, store), { examined: 1, uploaded: 0, failed: 1, skipped: 0, errors: 0 });

  // Now retry uploading missingImg -> succeeds 201!
  const retriedOk = await fetch(`${origin}/api/bookings/${c3.bookingId}/inspection-evidence`, {
    method: 'POST',
    headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
    body: missingImg,
  });
  assert.equal(retriedOk.status, 201);

  // Part D: HTTP POST Phase 3 COMMIT failure retains private object when DB result is uncertain;
  // and uploader role revocation causes reconcileEvidence to mark PENDING -> FAILED and remove object.
  const c4 = await createChain(pool, actors, 4);
  const c4Img = await makePng(12, 34, 56);
  let failNextCommit = false;
  const commitDropPool = {
    query: (...a) => pool.query(...a),
    connect: async () => {
      const db = await pool.connect();
      return {
        query: async (sql, ...a) => {
          const r = await db.query(sql, ...a);
          if (failNextCommit && sql === 'COMMIT') {
            failNextCommit = false;
            throw new Error('Synthetic Phase 3 lost COMMIT');
          }
          return r;
        },
        release: (bad) => db.release(bad),
      };
    },
  };
  const acctUrl2 = await listen(t, createAccountApp({ pool, internalServiceToken: INTERNAL_SECRET }));
  const origin2 = await listen(t, createApp({ pool: commitDropPool, accountServiceUrl: acctUrl2, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));
  const storeOnPutOrig = store.put.bind(store);
  store.put = async (key, bytes, ct) => {
    const out = await storeOnPutOrig(key, bytes, ct);
    failNextCommit = true;
    return out;
  };
  const uncertainHttp = await fetch(`${origin2}/api/bookings/${c4.bookingId}/inspection-evidence`, {
    method: 'POST',
    headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
    body: c4Img,
  });
  store.put = storeOnPutOrig;
  assert.equal(uncertainHttp.status, 500);
  const c4Row = (await pool.query("SELECT id, status, object_key FROM dispatch.evidence WHERE context_type = 'INSPECTION' AND booking_id = $1", [c4.bookingId])).rows[0];
  assert.equal(c4Row.status, 'UPLOADED');
  assert.equal(store.objects.has(c4Row.object_key), true, 'unknown Phase 3 COMMIT must NOT delete private object');
  const contentAfter = await fetch(`${origin2}/api/evidence/${c4Row.id}/content`, { headers: authHeader(farmer.token) });
  assert.equal(contentAfter.status, 200);

  // Role revocation test: pending INSPECTION row whose uploader lost 'coop' role is marked FAILED and deleted.
  const c5 = await createChain(pool, actors, 5);
  const c5Img = await makePng(65, 43, 21);
  const revokedRow = await insertPendingContext(pool, { contextType: 'INSPECTION', targetId: c5.bookingId, uploaderId: coop.id, bytes: c5Img });
  await store.put(revokedRow.key, c5Img, 'image/png');
  await pool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id]);
  assert.deepEqual(await reconcileEvidence(pool, store), { examined: 1, uploaded: 0, failed: 1, skipped: 0, errors: 0 });
  assert.equal((await rowOf(pool, revokedRow.id)).status, 'FAILED');
  assert.equal(store.objects.has(revokedRow.key), false);
});

test('recovery reads roles after the case locks, so a revocation committed while it waited for the package lock fails closed', async (t) => {
  const { pool, store, farmer, coop, provider, operator } = await setupEnv(t);
  const actors = { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id };
  const chain = await createChain(pool, actors, 1);
  const bytes = await makePng(15, 25, 35);
  const pending = await insertPendingContext(pool, { contextType: 'INSPECTION', targetId: chain.bookingId, uploaderId: coop.id, bytes });
  await store.put(pending.key, bytes, 'image/png');

  const hold = await pool.connect();
  let recovery;
  try {
    await hold.query('BEGIN');
    await hold.query('SELECT id FROM dispatch.packages WHERE id = $1 FOR UPDATE', [chain.pkgId]);
    recovery = reconcileEvidence(pool, store);
    // Reconcile is parked on the package lock (it loads the package before booking and before roles).
    await waitForLockWait(pool, '%FOR UPDATE OF p%');
    assert.equal((await pool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id])).rowCount, 1);
    await hold.query('COMMIT');
  } finally {
    await hold.query('ROLLBACK').catch(() => {});
    hold.release();
  }

  assert.deepEqual(await recovery, { examined: 1, uploaded: 0, failed: 1, skipped: 0, errors: 0 });
  assert.equal((await rowOf(pool, pending.id)).status, 'FAILED');
  assert.deepEqual(store.removes, [pending.key]);
  assert.deepEqual(store.statusAtRemove, ['FAILED']);
  assert.equal(store.objects.has(pending.key), false);
  assert.equal((await pool.query("SELECT 1 FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id])).rowCount, 0);
});

test('recovery keeps DISPUTE party access identity based when the uploader no longer holds any upload role', async (t) => {
  const { pool, store, farmer, coop, provider, operator } = await setupEnv(t);
  const actors = { farmerId: farmer.id, coopId: coop.id, providerId: provider.id, operatorId: operator.id };
  const chain = await createChain(pool, actors, 1);
  const disputeId = (await pool.query(
    "INSERT INTO dispatch.disputes(booking_id, claimant_id, respondent_id, reason, status) VALUES($1, $2, $3, 'QUALITY', 'OPEN') RETURNING id",
    [chain.bookingId, farmer.id, provider.id],
  )).rows[0].id;
  const bytes = await makePng(95, 85, 75);
  const pending = await insertPendingContext(pool, { contextType: 'DISPUTE', targetId: disputeId, uploaderId: farmer.id, bytes });
  await store.put(pending.key, bytes, 'image/png');
  await pool.query("DELETE FROM account.user_roles WHERE user_id = $1", [farmer.id]);
  await pool.query("INSERT INTO account.user_roles(user_id, role) VALUES($1, 'operator')", [farmer.id]);

  assert.deepEqual(await reconcileEvidence(pool, store), { examined: 1, uploaded: 1, failed: 0, skipped: 0, errors: 0 });
  assert.equal((await rowOf(pool, pending.id)).status, 'UPLOADED');
  assert.deepEqual(store.removes, []);
});
