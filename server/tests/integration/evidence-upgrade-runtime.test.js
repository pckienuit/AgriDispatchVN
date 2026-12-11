import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { createLocalEvidenceStore } from '../../src/local-evidence-store.js';
import { ACCOUNT_TABLES, DISPATCH_TABLES } from '../../scripts/bootstrap-db.js';
import { hashPassword } from '../../src/auth/password.js';
import { migrate } from '../../scripts/migrate.js';
import { reconcileEvidence } from '../../scripts/reconcile-evidence.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const { makeThumbnail } = require('../../../functions/thumbnail/processor.cjs');

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
const INTERNAL_SECRET = 'integration-upgrade-runtime-secret-0123';
const PASSWORD = 'upgrade-runtime-integration-passphrase';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const authHeader = (token) => ({ Authorization: ['Bearer', token].join(' ') });
const randPw = () => `rt_${randomBytes(24).toString('base64url')}_A1!`;

function roleUrl(baseUrl, username, password) {
  const url = new URL(baseUrl);
  url.username = username;
  url.password = password;
  return url.href;
}

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function bootstrapPre033Roles(pool, { dbName, roles, passwords }) {
  const qAcc = `"${roles.account}"`;
  const qBook = `"${roles.booking}"`;
  const qDb = `"${dbName.replace(/"/g, '""')}"`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE ROLE ${qAcc} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${passwords.account}'`);
    await client.query(`CREATE ROLE ${qBook} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${passwords.booking}'`);
    await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await client.query(`REVOKE ALL ON DATABASE ${qDb} FROM ${qAcc}, ${qBook}`);
    await client.query(`GRANT CONNECT ON DATABASE ${qDb} TO ${qAcc}, ${qBook}`);
    await client.query(`REVOKE ALL ON SCHEMA public, account, dispatch FROM ${qAcc}, ${qBook}`);
    await client.query('REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA account, dispatch FROM PUBLIC');
    await client.query(`GRANT USAGE ON SCHEMA account TO ${qAcc}`);
    for (const table of ACCOUNT_TABLES) {
      if (table === 'pending_registrations' || table === 'email_verification_challenges') continue;
      await client.query(`REVOKE ALL ON TABLE account."${table}" FROM ${qAcc}, ${qBook}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE account."${table}" TO ${qAcc}`);
    }
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA account TO ${qAcc}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA account TO ${qAcc}`);
    await client.query(`GRANT USAGE ON SCHEMA dispatch TO ${qBook}`);
    // Only grant relations that exist in this pre-upgrade fixture; later migrations add their own tables.
    const present = new Set((await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'dispatch'")).rows.map((row) => row.table_name));
    for (const table of DISPATCH_TABLES) {
      if (!present.has(table)) continue;
      await client.query(`REVOKE ALL ON TABLE dispatch."${table}" FROM ${qAcc}, ${qBook}`);
      const privileges = ['provider_bank_accounts', 'deposit_holds', 'user_notifications'].includes(table) ? 'SELECT, INSERT, UPDATE' : 'SELECT, INSERT, UPDATE, DELETE';
      await client.query(`GRANT ${privileges} ON TABLE dispatch."${table}" TO ${qBook}`);
    }
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA dispatch TO ${qBook}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA dispatch TO ${qBook}`);
    await client.query(`GRANT USAGE ON SCHEMA account TO ${qBook}`);
    await client.query(`GRANT SELECT (id, name) ON TABLE account.users TO ${qBook}`);
    await client.query(`GRANT SELECT ON TABLE account.user_roles TO ${qBook}`);
    await client.query(`REVOKE ALL ON TABLE public.schema_migrations FROM ${qAcc}, ${qBook}`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function seedPre033User(pool, email, name, roles = []) {
  const pwHash = await hashPassword(PASSWORD);
  const { rows: [user] } = await pool.query(
    'INSERT INTO account.users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
    [email, name, pwHash],
  );
  for (const role of roles) {
    await pool.query('INSERT INTO account.user_roles(user_id, role) VALUES($1, $2) ON CONFLICT DO NOTHING', [user.id, role]);
  }
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await pool.query(
    "INSERT INTO account.sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
    [tokenHash, user.id],
  );
  return { id: user.id, token };
}

async function apiJson(origin, method, urlPath, token, body) {
  const res = await fetch(`${origin}${urlPath}`, {
    method,
    headers: {
      ...(token ? authHeader(token) : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function postImage(origin, urlPath, token, bytes, contentType = 'image/png') {
  const res = await fetch(`${origin}${urlPath}`, {
    method: 'POST',
    headers: { ...authHeader(token), 'Content-Type': contentType },
    body: bytes,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// Builds a PNG with valid signature, IHDR, zlib header, CRC-32, and IEND,
// whose IDAT stream fails pixel decoding in sharp/libvips.
function structurallyValidCorruptIdatPng() {
  const { crc32 } = require('node:zlib');
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data = Buffer.alloc(0)) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  // Valid zlib CMF/FLG (0x78, 0x9c -> (0x78*256+0x9c)%31 === 0) followed by invalid deflate blocks.
  const corruptIdat = Buffer.from([0x78, 0x9c, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', corruptIdat), chunk('IEND')]);
}

test('030->031->032 upgrade with seeded pre-031 evidence runs under least-privilege account_runtime and booking_runtime and enforces full scope matrix', async (t) => {
  const suffix = randomBytes(4).toString('hex');
  const migRole = `rt_upg_mig_${suffix}`;
  const roles = { account: `rt_upg_acc_${suffix}`, booking: `rt_upg_book_${suffix}` };
  const migPw = randPw();
  const passwords = { account: randPw(), booking: randPw() };

  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const rootPool = createPool(db.url, { statementTimeout: 60000 });
  const rootClient = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await rootClient.connect();

  t.after(async () => {
    for (const r of [roles.account, roles.booking]) {
      await rootPool.query(`DROP OWNED BY "${r}" CASCADE`).catch(() => {});
    }
    await rootPool.end().catch(() => {});
    await db.drop().catch(() => {});
    for (const r of [roles.account, roles.booking, migRole]) {
      await rootClient.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => {});
    }
    await rootClient.end().catch(() => {});
  });

  // Create non-superuser migrator owning the disposable database.
  await rootClient.query(`CREATE ROLE "${migRole}" LOGIN CREATEROLE PASSWORD '${migPw}'`);
  await rootClient.query(`ALTER DATABASE "${db.name}" OWNER TO "${migRole}"`);
  const migUrl = roleUrl(db.url, migRole, migPw);
  const migPool = createPool(migUrl, { statementTimeout: 60000 });
  t.after(() => migPool.end().catch(() => {}));

  // Verify migrator itself is NOT superuser.
  const migFlags = (await migPool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
  assert.equal(migFlags.rolsuper, false);
  assert.equal(migFlags.rolbypassrls, false);

  // Stage migrations 001..030 only to simulate pre-031 production state.
  const pre031Dir = await mkdtemp(path.join(tmpdir(), 'agri-pre031-'));
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'agri-upg-ev-'));
  t.after(() => rm(pre031Dir, { recursive: true, force: true }));
  t.after(() => rm(evidenceDir, { recursive: true, force: true }));

  const allMigNames = (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql')).sort();
  assert.ok(allMigNames.includes('030_realtime_notifications_blob.sql'));
  assert.ok(allMigNames.includes('031_evidence_contexts.sql'));
  for (const name of allMigNames) {
    if (name <= '030_realtime_notifications_blob.sql') {
      await copyFile(path.join(MIGRATIONS_DIR, name), path.join(pre031Dir, name));
    }
  }

  const appliedPre = await migrate(migPool, pre031Dir);
  assert.equal(appliedPre.includes('031_evidence_contexts.sql'), false);
  await seedCatalog(migPool);
  await bootstrapPre033Roles(migPool, { dbName: db.name, roles, passwords });

  const accPool = createPool(roleUrl(db.url, roles.account, passwords.account));
  const bookPool = createPool(roleUrl(db.url, roles.booking, passwords.booking));
  t.after(async () => { await accPool.end().catch(() => {}); await bookPool.end().catch(() => {}); });

  // Refuse superuser / elevated attributes on both runtime pools.
  const rtRoles = (await migPool.query(
    `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls
       FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
    [[roles.account, roles.booking]],
  )).rows;
  assert.equal(rtRoles.length, 2);
  for (const r of rtRoles) {
    assert.equal(r.rolsuper, false);
    assert.equal(r.rolinherit, false);
    assert.equal(r.rolcreaterole, false);
    assert.equal(r.rolcreatedb, false);
    assert.equal(r.rolcanlogin, true);
    assert.equal(r.rolreplication, false);
    assert.equal(r.rolbypassrls, false);
  }
  assert.equal((await accPool.query('SELECT current_user')).rows[0].current_user, roles.account);
  assert.equal((await bookPool.query('SELECT current_user')).rows[0].current_user, roles.booking);

  const store = createLocalEvidenceStore({ rootDir: evidenceDir });

  const farmer = await seedPre033User(migPool, 'upg-farmer@example.test', 'Farmer', ['farmer']);
  const coopOwner = await seedPre033User(migPool, 'upg-coop-owner@example.test', 'Coop Owner', ['farmer', 'coop']);
  const coop = await seedPre033User(migPool, 'upg-coop@example.test', 'Coop', ['coop']);
  const provider = await seedPre033User(migPool, 'upg-provider@example.test', 'Provider', ['provider']);
  const operator = await seedPre033User(migPool, 'upg-operator@example.test', 'Operator', ['operator']);
  const admin1 = await seedPre033User(migPool, 'upg-admin1@example.test', 'Admin 1', ['admin']);
  const admin2 = await seedPre033User(migPool, 'upg-admin2@example.test', 'Admin 2', ['admin']);
  const outsider = await seedPre033User(migPool, 'upg-outsider@example.test', 'Outsider', ['farmer', 'coop', 'provider', 'operator']);

  const pngPre = await sharp({ create: { width: 48, height: 32, channels: 3, background: { r: 15, g: 140, b: 60 } } }).png().toBuffer();
  const pngPrePending = await sharp({ create: { width: 48, height: 32, channels: 3, background: { r: 20, g: 120, b: 90 } } }).png().toBuffer();
  const pngA = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 40, g: 90, b: 180 } } }).png().toBuffer();
  const pngB = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 180, g: 70, b: 40 } } }).png().toBuffer();
  const pngC = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 90, g: 160, b: 40 } } }).png().toBuffer();

  // Seed pre-031 assigned booking + OPEN dispute, upload dispute evidence under booking_runtime BEFORE 031!
  const fieldId = (await migPool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa pre031', 'An Giang', 10000) RETURNING id",
    [farmer.id],
  )).rows[0].id;
  const oldBookingId = (await migPool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-01T08:00:00Z'::timestamptz, '2026-12-01T12:00:00Z'::timestamptz,
            'Thửa pre031', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmer.id, fieldId, coop.id],
  )).rows[0].id;
  const machineId = (await migPool.query(
    "INSERT INTO dispatch.machines(owner_id, name, machine_type) VALUES($1, 'Máy pre031', 'harvester') RETURNING id",
    [provider.id],
  )).rows[0].id;
  const oldPkgId = (await migPool.query(
    `INSERT INTO dispatch.packages(
       coop_id, service_id, locality, window_start_at, window_end_at, provider_id, machine_id, operator_id, status
     )
     SELECT $1, service_id, 'An Giang', start_at, end_at, $2, $4, $5, 'CLAIMED'
       FROM dispatch.bookings WHERE id = $3
     RETURNING id`,
    [coop.id, provider.id, oldBookingId, machineId, operator.id],
  )).rows[0].id;
  await migPool.query('INSERT INTO dispatch.package_bookings(package_id, booking_id) VALUES($1, $2)', [oldPkgId, oldBookingId]);
  await migPool.query("UPDATE dispatch.bookings SET state = 'GROUPED' WHERE id = $1", [oldBookingId]);
  await migPool.query("UPDATE dispatch.bookings SET state = 'ASSIGNED' WHERE id = $1", [oldBookingId]);

  const oldDisputeId = (await bookPool.query(
    "INSERT INTO dispatch.disputes(booking_id, claimant_id, respondent_id, reason, status) VALUES($1, $2, $3, 'QUALITY', 'OPEN') RETURNING id",
    [oldBookingId, farmer.id, provider.id],
  )).rows[0].id;

  // Seed pre-031 evidence row using the 013 INSERT shape (no context_type column exists yet),
  // executed under booking_runtime so the 013 trigger + runtime ACLs are exercised.
  const preEvId = randomUUID();
  const preHash = sha256(pngPre);
  const preKey = `${oldDisputeId}/${preEvId}/${preHash}`;
  await bookPool.query(
    `INSERT INTO dispatch.evidence(id, dispute_id, uploader_id, status, content_type, byte_size, width, height, sha256, object_key)
     VALUES($1, $2, $3, 'PENDING', 'image/png', $4, 48, 32, $5, $6)`,
    [preEvId, oldDisputeId, farmer.id, pngPre.length, preHash, preKey],
  );
  await bookPool.query("UPDATE dispatch.evidence SET status='UPLOADED', etag='\"pre031\"', uploaded_at=clock_timestamp() WHERE id=$1", [preEvId]);
  await store.put(preKey, pngPre, 'image/png');

  // Seed an old pre-031 PENDING row to test post-031 recovery under booking_runtime.
  const prePendingId = randomUUID();
  const prePendingHash = sha256(pngPrePending);
  const prePendingKey = `${oldDisputeId}/${prePendingId}/${prePendingHash}`;
  await migPool.query(
    `INSERT INTO dispatch.evidence(id, dispute_id, uploader_id, status, content_type, byte_size, width, height, sha256, object_key, created_at)
     VALUES($1, $2, $3, 'PENDING', 'image/png', $4, 48, 32, $5, $6, clock_timestamp() - interval '1 hour')`,
    [prePendingId, oldDisputeId, provider.id, pngPrePending.length, prePendingHash, prePendingKey],
  );
  await store.put(prePendingKey, pngPrePending, 'image/png');

  // Upgrade 030 -> 031 -> 032 -> 033 using the non-superuser migrator WITHOUT re-running bootstrapDatabase.
  const appliedUpgrade = await migrate(migPool, MIGRATIONS_DIR);
  assert.deepEqual(appliedUpgrade, ['031_evidence_contexts.sql', '032_user_roles_lock.sql', '033_email_verified_auth.sql', '034_recruitment_terms_workflow.sql', '035_recruitment_publish_and_mutual_completion.sql']);

  const accountUrl = await listen(t, createAccountApp({ pool: accPool, internalServiceToken: INTERNAL_SECRET }));
  const origin = await listen(t, createApp({ pool: bookPool, accountServiceUrl: accountUrl, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));

  // Verify schema_migrations checksums for 013, 030, 031, 032.
  const { rows: migRows } = await migPool.query(
    "SELECT name, checksum FROM schema_migrations WHERE name IN ('013_evidence.sql', '030_realtime_notifications_blob.sql', '031_evidence_contexts.sql', '032_user_roles_lock.sql') ORDER BY name",
  );
  assert.equal(migRows.length, 4);
  for (const row of migRows) {
    const diskSql = await readFile(path.join(MIGRATIONS_DIR, row.name), 'utf8');
    assert.equal(row.checksum, createHash('sha256').update(diskSql).digest('hex'), `checksum mismatch for ${row.name}`);
  }

  // Verify ACLs after 031/032 upgrade (CREATE OR REPLACE preserves ACLs on guard_evidence_insert;
  // 032 grants narrow EXECUTE on account.lock_user_roles(uuid) without widening user_roles table privileges).
  const { rows: [tableAcl] } = await migPool.query(
    `SELECT
       has_table_privilege($1, 'dispatch.evidence', 'SELECT') AS acc_sel,
       has_table_privilege($1, 'dispatch.evidence', 'INSERT') AS acc_ins,
       has_table_privilege($1, 'dispatch.evidence', 'UPDATE') AS acc_upd,
       has_table_privilege($1, 'dispatch.evidence', 'DELETE') AS acc_del,
       has_table_privilege($2, 'dispatch.evidence', 'SELECT') AS book_sel,
       has_table_privilege($2, 'dispatch.evidence', 'INSERT') AS book_ins,
       has_table_privilege($2, 'dispatch.evidence', 'UPDATE') AS book_upd,
       has_table_privilege($2, 'dispatch.evidence', 'DELETE') AS book_del,
       has_function_privilege($1, 'dispatch.guard_evidence_insert()', 'EXECUTE') AS acc_fn,
       has_function_privilege($2, 'dispatch.guard_evidence_insert()', 'EXECUTE') AS book_fn,
       has_function_privilege('public', 'dispatch.guard_evidence_insert()', 'EXECUTE') AS pub_fn,
       has_function_privilege($1, 'account.lock_user_roles(uuid)', 'EXECUTE') AS acc_role_lock_fn,
       has_function_privilege($2, 'account.lock_user_roles(uuid)', 'EXECUTE') AS book_role_lock_fn,
       has_function_privilege('public', 'account.lock_user_roles(uuid)', 'EXECUTE') AS pub_role_lock_fn,
       has_function_privilege($2, 'account.user_roles_lock_trigger()', 'EXECUTE') AS book_role_trig_fn,
       has_function_privilege('public', 'account.user_roles_lock_trigger()', 'EXECUTE') AS pub_role_trig_fn`,
    [roles.account, roles.booking],
  );
  assert.deepEqual(tableAcl, {
    acc_sel: false, acc_ins: false, acc_upd: false, acc_del: false,
    book_sel: true, book_ins: true, book_upd: true, book_del: true,
    acc_fn: false, book_fn: true, pub_fn: false,
    acc_role_lock_fn: true, book_role_lock_fn: true, pub_role_lock_fn: false,
    book_role_trig_fn: false, pub_role_trig_fn: false,
  });

  // Locking role membership for upload eligibility must not widen table grants: the booking role keeps SELECT
  // only on account.user_roles (FOR SHARE still fails 42501); concurrency is coordinated via account.lock_user_roles(uuid).
  const { rows: [roleAcl] } = await migPool.query(
    `SELECT has_table_privilege($1, 'account.user_roles', 'SELECT') AS sel,
            has_table_privilege($1, 'account.user_roles', 'INSERT') AS ins,
            has_table_privilege($1, 'account.user_roles', 'UPDATE') AS upd,
            has_table_privilege($1, 'account.user_roles', 'DELETE') AS del`,
    [roles.booking],
  );
  assert.deepEqual(roleAcl, { sel: true, ins: false, upd: false, del: false });
  await bookPool.query('SELECT role FROM account.user_roles WHERE user_id = $1', [provider.id]);
  await assert.rejects(() => bookPool.query('SELECT role FROM account.user_roles WHERE user_id = $1 FOR SHARE', [provider.id]), { code: '42501' });
  await assert.rejects(() => bookPool.query("UPDATE account.user_roles SET role = 'farmer' WHERE user_id = $1", [provider.id]), { code: '42501' });

  // Negative runtime role checks: account_runtime denied dispatch.evidence completely.
  await assert.rejects(() => accPool.query('SELECT * FROM dispatch.evidence LIMIT 1'), { code: '42501' });
  await assert.rejects(() => accPool.query('DELETE FROM dispatch.evidence'), { code: '42501' });
  await assert.rejects(
    () => accPool.query(
      "INSERT INTO dispatch.evidence(id, context_type, dispute_id, uploader_id, status, content_type, byte_size, width, height, sha256, object_key) VALUES(gen_random_uuid(), 'DISPUTE', $1, $2, 'PENDING', 'image/png', 10, 1, 1, repeat('a', 64), gen_random_uuid()::text || '/' || gen_random_uuid()::text || '/' || repeat('a', 64))",
      [oldDisputeId, farmer.id],
    ),
    { code: '42501' },
  );

  // booking_runtime trigger denies: DELETE forbidden, invalid INSERT rejected by 031 guard, immutable UPDATE rejected by 013 guard.
  await assert.rejects(() => bookPool.query('DELETE FROM dispatch.evidence WHERE id = $1', [preEvId]), { code: '23001' });
  await assert.rejects(
    () => bookPool.query(
      `INSERT INTO dispatch.evidence(id, context_type, dispute_id, uploader_id, status, content_type, byte_size, width, height, sha256, object_key)
       VALUES($1, 'DISPUTE', $2, $3, 'PENDING', 'image/png', 10, 1, 1, $4, $5)`,
      [randomUUID(), oldDisputeId, outsider.id, sha256(pngA), `${oldDisputeId}/${randomUUID()}/${sha256(pngA)}`],
    ),
    { code: '23001' },
  );
  await assert.rejects(
    () => bookPool.query("UPDATE dispatch.evidence SET context_type = 'ACCEPTANCE' WHERE id = $1", [preEvId]),
    { code: '23001' },
  );

  // Pre-031 uploaded evidence remains readable & valid via booking_runtime after 031 upgrade!
  const preList = await apiJson(origin, 'GET', `/api/disputes/${oldDisputeId}/evidence`, provider.token);
  assert.equal(preList.status, 200);
  assert.deepEqual(preList.data.items.map((x) => x.id), [preEvId]);
  const preContent = await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(provider.token) });
  assert.equal(preContent.status, 200);
  assert.equal(sha256(Buffer.from(await preContent.arrayBuffer())), sha256(pngPre));
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/thumbnail`, { headers: authHeader(provider.token) })).status, 200);

  // Pre-031 PENDING row can be reconciled under booking_runtime!
  assert.deepEqual(await reconcileEvidence(bookPool, store), { examined: 1, uploaded: 1, failed: 0, skipped: 0, errors: 0 });
  const postReconcileList = await apiJson(origin, 'GET', `/api/disputes/${oldDisputeId}/evidence`, farmer.token);
  assert.equal(postReconcileList.data.items.length, 2);

  // DISPUTE scope matrix on SAME saved preEvId (parties, active mediator, triage admin denied, mediator escalation/reassignment).
  assert.equal((await apiJson(origin, 'GET', `/api/disputes/${oldDisputeId}/evidence`, admin1.token)).status, 404);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(admin1.token) })).status, 404);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/thumbnail`, { headers: authHeader(admin1.token) })).status, 404);
  assert.equal((await postImage(origin, `/api/disputes/${oldDisputeId}/evidence`, admin1.token, pngA)).status, 404);

  // Assign HTX mediator (coop): gains read on same preEvId, 403 on POST.
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${oldDisputeId}/htx-mediator`, coop.token, {})).status, 200);
  assert.equal((await apiJson(origin, 'GET', `/api/disputes/${oldDisputeId}/evidence`, coop.token)).status, 200);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(coop.token) })).status, 200);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/thumbnail`, { headers: authHeader(coop.token) })).status, 200);
  assert.equal((await postImage(origin, `/api/disputes/${oldDisputeId}/evidence`, coop.token, pngA)).status, 403);

  // Escalate to ADMIN: old HTX mediator (coop) immediately loses read access (404)!
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${oldDisputeId}/escalate`, farmer.token, { reason: 'Chuyển cấp quản trị' })).status, 200);
  assert.equal((await apiJson(origin, 'GET', `/api/disputes/${oldDisputeId}/evidence`, coop.token)).status, 404);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(coop.token) })).status, 404);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/thumbnail`, { headers: authHeader(coop.token) })).status, 404);

  // Assign admin1 as mediator: admin1 reads same preEvId, admin2 denied (404).
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${oldDisputeId}/mediator`, admin1.token, { mediatorId: admin1.id })).status, 200);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(admin1.token) })).status, 200);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/thumbnail`, { headers: authHeader(admin1.token) })).status, 200);
  assert.equal((await postImage(origin, `/api/disputes/${oldDisputeId}/evidence`, admin1.token, pngA)).status, 403);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(admin2.token) })).status, 404);

  // Reassign mediator to admin2: admin1 immediately loses read access (404), admin2 gains read (200).
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${oldDisputeId}/mediator`, admin2.token, { mediatorId: admin2.id })).status, 200);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(admin1.token) })).status, 404);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/thumbnail`, { headers: authHeader(admin1.token) })).status, 404);
  assert.equal((await fetch(`${origin}/api/evidence/${preEvId}/content`, { headers: authHeader(admin2.token) })).status, 200);

  // New contexts (INSPECTION, SHIFT, ACCEPTANCE) under booking_runtime + account_runtime + full scope matrix!
  const b2 = (await migPool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-02T08:00:00Z'::timestamptz, '2026-12-02T12:00:00Z'::timestamptz,
            'Thửa 031', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmer.id, fieldId, coop.id],
  )).rows[0].id;

  // Unpackaged booking: coop sees canUpload=false and POST returns 409 BOOKING_UNAVAILABLE.
  const prePkgInsp = await apiJson(origin, 'GET', `/api/bookings/${b2}/inspection-evidence`, coop.token);
  assert.equal(prePkgInsp.status, 200);
  assert.equal(prePkgInsp.data.canUpload, false);
  assert.equal((await postImage(origin, `/api/bookings/${b2}/inspection-evidence`, coop.token, pngA)).status, 409);

  // Coop-only booking owner (without farmer role, and not coordinator) is out of inspection scope (matches GET /inspections).
  const coopFieldId = (await migPool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa coop', 'An Giang', 10000) RETURNING id",
    [coopOwner.id],
  )).rows[0].id;
  const coopOwnedBooking = (await migPool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-03T08:00:00Z'::timestamptz, '2026-12-03T12:00:00Z'::timestamptz,
            'Thửa coop', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [coopOwner.id, coopFieldId, coop.id],
  )).rows[0].id;
  // Owner read on inspection requires the farmer role (matches GET /api/bookings/:id/inspections,
  // which gates isFarmer AND owner_id). Roles come from live introspection, so revocation is immediate.
  assert.equal((await apiJson(origin, 'GET', `/api/bookings/${coopOwnedBooking}/inspection-evidence`, coopOwner.token)).status, 200);
  await migPool.query("DELETE FROM account.user_roles WHERE user_id = $1 AND role = 'farmer'", [coopOwner.id]);
  assert.equal((await apiJson(origin, 'GET', `/api/bookings/${coopOwnedBooking}/inspection-evidence`, coopOwner.token)).status, 404);
  await migPool.query("INSERT INTO account.user_roles(user_id, role) VALUES($1, 'farmer') ON CONFLICT DO NOTHING", [coopOwner.id]);
  assert.equal((await apiJson(origin, 'GET', `/api/bookings/${coopOwnedBooking}/inspection-evidence`, coopOwner.token)).status, 200);

  // Group and claim b2.
  const pkg2 = (await migPool.query(
    `INSERT INTO dispatch.packages(
       coop_id, service_id, locality, window_start_at, window_end_at, provider_id, machine_id, operator_id, status
     )
     SELECT $1, service_id, 'An Giang', start_at, end_at, $2, $4, $5, 'CLAIMED'
       FROM dispatch.bookings WHERE id = $3
     RETURNING id`,
    [coop.id, provider.id, b2, machineId, operator.id],
  )).rows[0].id;
  await migPool.query('INSERT INTO dispatch.package_bookings(package_id, booking_id) VALUES($1, $2)', [pkg2, b2]);
  await migPool.query("UPDATE dispatch.bookings SET state = 'GROUPED' WHERE id = $1", [b2]);
  await migPool.query("UPDATE dispatch.bookings SET state = 'ASSIGNED' WHERE id = $1", [b2]);

  // INSPECTION upload + read matrix.
  const inspUp = await postImage(origin, `/api/bookings/${b2}/inspection-evidence`, coop.token, pngA);
  assert.equal(inspUp.status, 201);
  const inspId = inspUp.data.evidence.id;

  // Start shift -> INSPECTION freezes, historical reads stay open for coop + farmer!
  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${b2}/readiness`, farmer.token, { drained: true, mature: true, intakeReady: true })).status, 200);
  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${b2}/inspections`, coop.token, { result: 'PASSED' })).status, 201);
  const shiftRes = await apiJson(origin, 'POST', `/api/packages/${pkg2}/shifts/start`, operator.token, {});
  assert.equal(shiftRes.status, 201);
  const shiftId = shiftRes.data.shift.id;

  assert.equal((await postImage(origin, `/api/bookings/${b2}/inspection-evidence`, coop.token, pngB)).status, 409);
  for (const allowed of [coop, farmer]) {
    const l = await apiJson(origin, 'GET', `/api/bookings/${b2}/inspection-evidence`, allowed.token);
    assert.equal(l.status, 200);
    assert.equal(l.data.canUpload, false);
    assert.equal((await fetch(`${origin}/api/evidence/${inspId}/content`, { headers: authHeader(allowed.token) })).status, 200);
    assert.equal((await fetch(`${origin}/api/evidence/${inspId}/thumbnail`, { headers: authHeader(allowed.token) })).status, 200);
  }
  for (const denied of [provider, operator, admin1, outsider]) {
    assert.equal((await apiJson(origin, 'GET', `/api/bookings/${b2}/inspection-evidence`, denied.token)).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${inspId}/content`, { headers: authHeader(denied.token) })).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${inspId}/thumbnail`, { headers: authHeader(denied.token) })).status, 404);
  }

  // SHIFT upload + complete freeze + historical read matrix.
  const shiftUp = await postImage(origin, `/api/shifts/${shiftId}/evidence`, operator.token, pngB);
  assert.equal(shiftUp.status, 201);
  const shiftEvId = shiftUp.data.evidence.id;
  assert.equal((await apiJson(origin, 'POST', `/api/shifts/${shiftId}/complete`, operator.token, { areaM2: 10000 })).status, 200);
  assert.equal((await postImage(origin, `/api/shifts/${shiftId}/evidence`, operator.token, pngC)).status, 409);
  for (const allowed of [operator, coop, provider]) {
    const l = await apiJson(origin, 'GET', `/api/shifts/${shiftId}/evidence`, allowed.token);
    assert.equal(l.status, 200);
    assert.equal(l.data.canUpload, false);
    assert.equal((await fetch(`${origin}/api/evidence/${shiftEvId}/content`, { headers: authHeader(allowed.token) })).status, 200);
    assert.equal((await fetch(`${origin}/api/evidence/${shiftEvId}/thumbnail`, { headers: authHeader(allowed.token) })).status, 200);
  }
  for (const denied of [farmer, admin1, outsider]) {
    assert.equal((await apiJson(origin, 'GET', `/api/shifts/${shiftId}/evidence`, denied.token)).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${shiftEvId}/content`, { headers: authHeader(denied.token) })).status, 404);
  }

  // ACCEPTANCE upload + agreement freeze + historical read matrix.
  const accUp = await postImage(origin, `/api/bookings/${b2}/acceptance-evidence`, farmer.token, pngC);
  assert.equal(accUp.status, 201);
  const accEvId = accUp.data.evidence.id;

  // Pending ACCEPTANCE row reconciled under booking_runtime!
  const recAccId = randomUUID();
  const recAccHash = sha256(pngA);
  const recAccKey = `${b2}/${recAccId}/${recAccHash}`;
  await migPool.query(
    `INSERT INTO dispatch.evidence(id, context_type, booking_id, uploader_id, status, content_type, byte_size, width, height, sha256, object_key, created_at)
     VALUES($1, 'ACCEPTANCE', $2, $3, 'PENDING', 'image/png', $4, 40, 30, $5, $6, clock_timestamp() - interval '1 hour')`,
    [recAccId, b2, provider.id, pngA.length, recAccHash, recAccKey],
  );
  await store.put(recAccKey, pngA, 'image/png');
  assert.deepEqual(await reconcileEvidence(bookPool, store), { examined: 1, uploaded: 1, failed: 0, skipped: 0, errors: 0 });

  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${b2}/acceptance`, provider.token, { areaM2: 10000, totalVnd: '1200000' })).status, 201);
  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${b2}/acceptance/1/consent`, provider.token, {})).status, 200);
  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${b2}/acceptance/1/consent`, farmer.token, {})).status, 200);
  assert.equal((await postImage(origin, `/api/bookings/${b2}/acceptance-evidence`, farmer.token, pngB)).status, 409);

  for (const allowed of [farmer, provider, coop]) {
    const l = await apiJson(origin, 'GET', `/api/bookings/${b2}/acceptance-evidence`, allowed.token);
    assert.equal(l.status, 200);
    assert.equal(l.data.canUpload, false);
    assert.equal(l.data.items.length, 2);
    assert.equal((await fetch(`${origin}/api/evidence/${accEvId}/content`, { headers: authHeader(allowed.token) })).status, 200);
    assert.equal((await fetch(`${origin}/api/evidence/${accEvId}/thumbnail`, { headers: authHeader(allowed.token) })).status, 200);
  }
  for (const denied of [operator, admin1, outsider]) {
    assert.equal((await apiJson(origin, 'GET', `/api/bookings/${b2}/acceptance-evidence`, denied.token)).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${accEvId}/content`, { headers: authHeader(denied.token) })).status, 404);
  }
});

test('non-inline thumbnail mode (EVIDENCE_INLINE_THUMBNAILS=false) handles THUMBNAIL_PENDING, corrupt IDAT decode failure, and Function output', async (t) => {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  t.after(() => db.drop());
  const pool = createPool(db.url);
  t.after(() => pool.end());
  await migrate(pool);
  await seedCatalog(pool);

  const rootDir = await mkdtemp(path.join(tmpdir(), 'agri-noninline-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  // thumbnailer: null + inlineThumbnails undefined simulates EVIDENCE_INLINE_THUMBNAILS=false.
  const store = createLocalEvidenceStore({ rootDir, thumbnailer: null });
  assert.equal(Boolean(store.inlineThumbnails), false);

  const webhook = await startOtpWebhook();
  t.after(() => webhook.close());
  const accountUrl = await listen(t, createAccountApp({ pool, internalServiceToken: INTERNAL_SECRET, otpEnv: webhook.otpEnv }));
  const origin = await listen(t, createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));

  const registerAndLogin = async (email, name, roles = []) => {
    const idInput = syntheticIdentity(name, { prefix: 'evni', password: PASSWORD });
    const session = await createVerifiedSession(accountUrl, { ...idInput, email, name, pool, roles, webhook });
    return { id: session.id, token: session.token };
  };
  const farmer = await registerAndLogin('ni-farmer@example.test', 'Farmer', ['farmer']);
  const coop = await registerAndLogin('ni-coop@example.test', 'Coop', ['coop']);
  const fieldId = (await pool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa ni', 'An Giang', 10000) RETURNING id",
    [farmer.id],
  )).rows[0].id;
  const bookingId = (await pool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-04T08:00:00Z'::timestamptz, '2026-12-04T12:00:00Z'::timestamptz,
            'Thửa ni', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmer.id, fieldId, coop.id],
  )).rows[0].id;
  const pkgId = (await pool.query(
    `INSERT INTO dispatch.packages(coop_id, service_id, locality, window_start_at, window_end_at, status)
     SELECT $1, service_id, 'An Giang', start_at, end_at, 'OPEN' FROM dispatch.bookings WHERE id = $2 RETURNING id`,
    [coop.id, bookingId],
  )).rows[0].id;
  await pool.query('INSERT INTO dispatch.package_bookings(package_id, booking_id) VALUES($1, $2)', [pkgId, bookingId]);
  await pool.query("UPDATE dispatch.bookings SET state = 'GROUPED' WHERE id = $1", [bookingId]);

  // 1. Structurally valid PNG with corrupt IDAT: non-inline upload stores original (201 UPLOADED),
  // thumbnail returns 404 THUMBNAIL_PENDING, and async thumbnail processor rejects pixels as INVALID_IMAGE.
  const badIdatPng = structurallyValidCorruptIdatPng();
  const badUp = await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, coop.token, badIdatPng);
  assert.equal(badUp.status, 201);
  const badId = badUp.data.evidence.id;

  const badThumb = await fetch(`${origin}/api/evidence/${badId}/thumbnail`, { headers: authHeader(farmer.token) });
  assert.equal(badThumb.status, 404);
  assert.equal((await badThumb.json()).error.code, 'THUMBNAIL_PENDING');

  const badContent = await fetch(`${origin}/api/evidence/${badId}/content`, { headers: authHeader(farmer.token) });
  assert.equal(badContent.status, 200);
  assert.equal(sha256(Buffer.from(await badContent.arrayBuffer())), sha256(badIdatPng));

  const badKey = (await pool.query('SELECT object_key FROM dispatch.evidence WHERE id = $1', [badId])).rows[0].object_key;
  await assert.rejects(() => makeThumbnail(badIdatPng, badKey), { code: 'INVALID_IMAGE' });

  // 2. Valid PNG with EXIF/large dims: initially 404 THUMBNAIL_PENDING; once Function writes thumbnail, returns 200 JPEG stripped.
  const validPng = await sharp({ create: { width: 640, height: 320, channels: 3, background: { r: 30, g: 150, b: 70 } } }).png().toBuffer();
  const okUp = await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, coop.token, validPng);
  assert.equal(okUp.status, 201);
  const okId = okUp.data.evidence.id;

  const pendingThumb = await fetch(`${origin}/api/evidence/${okId}/thumbnail`, { headers: authHeader(farmer.token) });
  assert.equal(pendingThumb.status, 404);
  assert.equal((await pendingThumb.json()).error.code, 'THUMBNAIL_PENDING');

  const okKey = (await pool.query('SELECT object_key FROM dispatch.evidence WHERE id = $1', [okId])).rows[0].object_key;
  const generated = await makeThumbnail(validPng, okKey);
  await store.putThumbnail(okKey, generated.bytes);

  const readyThumb = await fetch(`${origin}/api/evidence/${okId}/thumbnail`, { headers: authHeader(farmer.token) });
  assert.equal(readyThumb.status, 200);
  assert.equal(readyThumb.headers.get('content-type'), 'image/jpeg');
  const thumbMeta = await sharp(Buffer.from(await readyThumb.arrayBuffer())).metadata();
  assert.equal(thumbMeta.width, 320);
  assert.equal(thumbMeta.height, 160);
});
