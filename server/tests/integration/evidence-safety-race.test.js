import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const INTERNAL_SECRET = 'integration-evidence-race-secret-0123456';
const PASSWORD = 'evidence-race-integration-passphrase';

const authHeader = (token) => ({ Authorization: ['Bearer', token].join(' ') });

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

class HookableMemoryStore {
  constructor() {
    this.objects = new Map();
    this.onPut = null;
  }
  async put(key, bytes, contentType) {
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType, etag: `"${key.slice(-12)}"` });
    if (this.onPut) await this.onPut(key);
    return { etag: `"${key.slice(-12)}"`, versionId: null };
  }
  async get(key) {
    const item = this.objects.get(key);
    return item ? { bytes: Buffer.from(item.bytes), contentType: item.contentType, etag: item.etag } : null;
  }
  async remove(key) {
    return this.objects.delete(key);
  }
}

async function waitForBlockedLocker(pool, patterns) {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      `SELECT pid, wait_event_type, wait_event, state, left(query, 120) AS q FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND query ILIKE ANY($1::text[])`,
      [list],
    );
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  const snap = await pool.query(
    `SELECT pid, wait_event_type, wait_event, state, left(query, 120) AS q FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()`,
  );
  throw new Error(`Timed out waiting for lock waiter matching ${list.join(' | ')}; active=${JSON.stringify(snap.rows)}`);
}

async function setupAcceptanceFixture(t, { withCompletedShift = true } = {}) {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  t.after(() => db.drop());
  const pool = createPool(db.url);
  t.after(() => pool.end());
  await migrate(pool);
  await seedCatalog(pool);

  const store = new HookableMemoryStore();
  const accountUrl = await listen(t, createAccountApp({ pool, internalServiceToken: INTERNAL_SECRET }));
  const origin = await listen(t, createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));

  const farmer = await registerAndLogin(accountUrl, pool, 'race-farmer@example.test', 'Farmer', ['farmer']);
  const coop = await registerAndLogin(accountUrl, pool, 'race-coop@example.test', 'Coop', ['coop']);
  const provider = await registerAndLogin(accountUrl, pool, 'race-provider@example.test', 'Provider', ['provider']);
  const operator = await registerAndLogin(accountUrl, pool, 'race-operator@example.test', 'Operator', ['operator']);

  const fieldId = (await pool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa race', 'An Giang', 10000) RETURNING id",
    [farmer.id],
  )).rows[0].id;
  const bookingId = (await pool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-10T08:00:00Z'::timestamptz, '2026-12-10T12:00:00Z'::timestamptz,
            'Thửa race', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmer.id, fieldId, coop.id],
  )).rows[0].id;
  const machineId = (await pool.query(
    "INSERT INTO dispatch.machines(owner_id, name, machine_type) VALUES($1, 'Máy race', 'harvester') RETURNING id",
    [provider.id],
  )).rows[0].id;
  const pkgId = (await pool.query(
    `INSERT INTO dispatch.packages(
       coop_id, service_id, locality, window_start_at, window_end_at, provider_id, machine_id, operator_id, status
     )
     SELECT $1, service_id, 'An Giang', start_at, end_at, $2, $4, $5, 'CLAIMED'
       FROM dispatch.bookings WHERE id = $3
     RETURNING id`,
    [coop.id, provider.id, bookingId, machineId, operator.id],
  )).rows[0].id;
  await pool.query('INSERT INTO dispatch.package_bookings(package_id, booking_id) VALUES($1, $2)', [pkgId, bookingId]);
  await pool.query("UPDATE dispatch.bookings SET state = 'GROUPED' WHERE id = $1", [bookingId]);
  await pool.query("UPDATE dispatch.bookings SET state = 'ASSIGNED' WHERE id = $1", [bookingId]);

  const readinessSeq = (await pool.query(
    'INSERT INTO dispatch.readiness_events(booking_id, actor_id, drained, mature, intake_ready) VALUES($1, $2, true, true, true) RETURNING sequence',
    [bookingId, farmer.id],
  )).rows[0].sequence;
  await pool.query(
    `INSERT INTO dispatch.field_inspections(booking_id, package_id, reviewer_id, result, readiness_sequence, window_start_at, window_end_at)
     SELECT $1, id, $2, 'PASSED', $3, window_start_at, window_end_at FROM dispatch.packages WHERE id = $4`,
    [bookingId, coop.id, readinessSeq, pkgId],
  );

  let shiftId = null;
  if (withCompletedShift) {
    shiftId = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [pkgId])).rows[0].id;
    await pool.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [shiftId]);
  }

  return { pool, store, origin, farmer, coop, provider, operator, bookingId, pkgId, shiftId };
}

test('acceptance finalization waits for booking lock then re-queries fresh eligibility against concurrent dispute-open (child-table insert without booking UPDATE)', async (t) => {
  const { pool, store, origin, farmer, provider, bookingId } = await setupAcceptanceFixture(t);

  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 10, g: 110, b: 60 } } }).png().toBuffer();

  let writerDone;
  store.onPut = async () => {
    // Simulate openDispute holding FOR UPDATE OF b while upload Phase 2 finishes.
    const writer = await pool.connect();
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM dispatch.bookings WHERE id = $1 FOR UPDATE', [bookingId]);

    writerDone = (async () => {
      try {
        await waitForBlockedLocker(pool, ['%dispatch.bookings%FOR UPDATE%', '%b.id AS booking_id%']);
        await writer.query(
          "INSERT INTO dispatch.disputes(booking_id, claimant_id, respondent_id, reason, status) VALUES($1, $2, $3, 'QUALITY', 'OPEN')",
          [bookingId, farmer.id, provider.id],
        );
        await writer.query('COMMIT');
      } finally {
        writer.release();
      }
    })();
  };

  const res = await fetch(`${origin}/api/bookings/${bookingId}/acceptance-evidence`, {
    method: 'POST',
    headers: { ...authHeader(provider.token), 'Content-Type': 'image/png' },
    body: png,
  });
  await writerDone;

  const body = await res.json();
  assert.equal(res.status, 409, `expected 409 DISPUTE_OPEN, got ${res.status} ${JSON.stringify(body)}`);
  assert.equal(body.error.code, 'DISPUTE_OPEN');

  const rows = (await pool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'ACCEPTANCE' AND booking_id = $1", [bookingId])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'FAILED');
  assert.equal(store.objects.size, 0, 'failed upload must delete private object');
});

test('acceptance finalization waits for booking lock then re-queries fresh eligibility against concurrent last-consent (child-table insert without booking UPDATE)', async (t) => {
  const { pool, store, origin, farmer, provider, bookingId } = await setupAcceptanceFixture(t);
  await pool.query(
    'INSERT INTO dispatch.acceptances(booking_id, version, proposer_id, area_m2, total_vnd) VALUES($1, 1, $2, 10000, 1000000)',
    [bookingId, provider.id],
  );
  await pool.query(
    "INSERT INTO dispatch.acceptance_consents(booking_id, version, party, actor_id) VALUES($1, 1, 'provider', $2)",
    [bookingId, provider.id],
  );

  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 130, b: 90 } } }).png().toBuffer();

  let writerDone;
  store.onPut = async () => {
    const writer = await pool.connect();
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM dispatch.bookings WHERE id = $1 FOR UPDATE', [bookingId]);

    writerDone = (async () => {
      try {
        await waitForBlockedLocker(pool, ['%dispatch.bookings%FOR UPDATE%', '%b.id AS booking_id%']);
        await writer.query(
          "INSERT INTO dispatch.acceptance_consents(booking_id, version, party, actor_id) VALUES($1, 1, 'owner', $2)",
          [bookingId, farmer.id],
        );
        await writer.query('COMMIT');
      } finally {
        writer.release();
      }
    })();
  };

  const res = await fetch(`${origin}/api/bookings/${bookingId}/acceptance-evidence`, {
    method: 'POST',
    headers: { ...authHeader(provider.token), 'Content-Type': 'image/png' },
    body: png,
  });
  await writerDone;

  const body = await res.json();
  assert.equal(res.status, 409, `expected 409 ACCEPTANCE_AGREED, got ${res.status} ${JSON.stringify(body)}`);
  assert.equal(body.error.code, 'ACCEPTANCE_AGREED');

  const rows = (await pool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'ACCEPTANCE' AND booking_id = $1", [bookingId])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'FAILED');
  assert.equal(store.objects.size, 0, 'failed upload must delete private object');
});

test('inspection finalization waits for package lock then re-queries fresh shift presence against concurrent shift start', async (t) => {
  const { pool, store, origin, coop, bookingId, pkgId } = await setupAcceptanceFixture(t, { withCompletedShift: false });

  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 50, g: 90, b: 140 } } }).png().toBuffer();

  let writerDone;
  store.onPut = async () => {
    const writer = await pool.connect();
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM dispatch.packages WHERE id = $1 FOR UPDATE', [pkgId]);

    writerDone = (async () => {
      try {
        await waitForBlockedLocker(pool, '%dispatch.packages%FOR UPDATE%');
        await writer.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING')", [pkgId]);
        await writer.query('COMMIT');
      } finally {
        writer.release();
      }
    })();
  };

  const res = await fetch(`${origin}/api/bookings/${bookingId}/inspection-evidence`, {
    method: 'POST',
    headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
    body: png,
  });
  await writerDone;

  const body = await res.json();
  assert.equal(res.status, 409, `expected 409 SHIFT_STARTED, got ${res.status} ${JSON.stringify(body)}`);
  assert.equal(body.error.code, 'SHIFT_STARTED');

  const rows = (await pool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'INSPECTION' AND booking_id = $1", [bookingId])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'FAILED');
  assert.equal(store.objects.size, 0);
});

test('shift finalization waits for shift lock then re-queries fresh status against concurrent shift completion', async (t) => {
  const { pool, store, origin, operator, pkgId } = await setupAcceptanceFixture(t, { withCompletedShift: false });
  const shiftId = (await pool.query("INSERT INTO dispatch.shifts(package_id, status) VALUES($1, 'RUNNING') RETURNING id", [pkgId])).rows[0].id;

  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 70, g: 80, b: 90 } } }).png().toBuffer();

  let writerDone;
  store.onPut = async () => {
    const writer = await pool.connect();
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM dispatch.shifts WHERE id = $1 FOR UPDATE', [shiftId]);

    writerDone = (async () => {
      try {
        await waitForBlockedLocker(pool, ['%dispatch.shifts%FOR UPDATE%']);
        await writer.query("UPDATE dispatch.shifts SET status = 'COMPLETED', completed_at = now(), area_m2 = 10000 WHERE id = $1", [shiftId]);
        await writer.query('COMMIT');
      } finally {
        writer.release();
      }
    })();
  };

  const res = await fetch(`${origin}/api/shifts/${shiftId}/evidence`, {
    method: 'POST',
    headers: { ...authHeader(operator.token), 'Content-Type': 'image/png' },
    body: png,
  });
  await writerDone;

  const body = await res.json();
  assert.equal(res.status, 409, `expected 409 SHIFT_ALREADY_COMPLETED, got ${res.status} ${JSON.stringify(body)}`);
  assert.equal(body.error.code, 'SHIFT_ALREADY_COMPLETED');

  const rows = (await pool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'SHIFT' AND shift_id = $1", [shiftId])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'FAILED');
  assert.equal(store.objects.size, 0);
});

test('inspection finalization re-reads roles after the case lock, so a revocation committed during the storage phase fails closed', async (t) => {
  const { pool, store, origin, coop, bookingId } = await setupAcceptanceFixture(t, { withCompletedShift: false });

  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 45, g: 60, b: 75 } } }).png().toBuffer();

  // The request already authenticated as coop, then the administrative revocation commits before finalization.
  store.onPut = async () => {
    assert.equal((await pool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'coop'", [coop.id])).rowCount, 1);
  };

  const res = await fetch(`${origin}/api/bookings/${bookingId}/inspection-evidence`, {
    method: 'POST',
    headers: { ...authHeader(coop.token), 'Content-Type': 'image/png' },
    body: png,
  });

  const body = await res.json();
  assert.equal(res.status, 404, `expected 404 NOT_FOUND, got ${res.status} ${JSON.stringify(body)}`);
  assert.equal(body.error.code, 'NOT_FOUND');

  const rows = (await pool.query("SELECT status FROM dispatch.evidence WHERE context_type = 'INSPECTION' AND booking_id = $1", [bookingId])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'FAILED');
  assert.equal(store.objects.size, 0, 'refused finalization must delete the private object');
});
