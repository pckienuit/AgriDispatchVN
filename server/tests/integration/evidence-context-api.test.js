import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { createLocalEvidenceStore } from '../../src/local-evidence-store.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const INTERNAL_SECRET = 'integration-evidence-context-secret-012345';
const PASSWORD = 'evidence-context-integration-passphrase';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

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

async function apiJson(origin, method, urlPath, token, body) {
  const res = await fetch(`${origin}${urlPath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': contentType,
    },
    body: bytes,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('evidence contexts enforce role authority, workflow gates, DB trigger guards, independent caps, and private blob reads across PG17', async (t) => {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  t.after(() => db.drop());
  const pool = createPool(db.url);
  t.after(() => pool.end());
  await migrate(pool);
  await seedCatalog(pool);

  const rootDir = await mkdtemp(path.join(tmpdir(), 'agri-ev-ctx-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const store = createLocalEvidenceStore({ rootDir });

  const accountUrl = await listen(t, createAccountApp({ pool, internalServiceToken: INTERNAL_SECRET }));
  const origin = await listen(t, createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: INTERNAL_SECRET, evidenceStore: store }));

  const farmer = await registerAndLogin(accountUrl, pool, 'ctx-farmer@example.test', 'Farmer', ['farmer']);
  const coop = await registerAndLogin(accountUrl, pool, 'ctx-coop@example.test', 'Coop', ['coop']);
  const provider = await registerAndLogin(accountUrl, pool, 'ctx-provider@example.test', 'Provider', ['provider']);
  const operator = await registerAndLogin(accountUrl, pool, 'ctx-operator@example.test', 'Operator', ['operator']);
  const admin = await registerAndLogin(accountUrl, pool, 'ctx-admin@example.test', 'Admin', ['admin']);
  const outsider = await registerAndLogin(accountUrl, pool, 'ctx-outsider@example.test', 'Outsider', ['farmer', 'coop', 'provider', 'operator']);

  const pngA = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 30, g: 120, b: 50 } } }).png().toBuffer();
  const pngB = await sharp({ create: { width: 50, height: 40, channels: 3, background: { r: 200, g: 140, b: 30 } } }).png().toBuffer();
  const jpgC = await sharp({ create: { width: 60, height: 45, channels: 3, background: { r: 20, g: 90, b: 180 } } }).jpeg().toBuffer();

  // Seed field -> booking -> coordinator -> package -> claim
  const fieldId = (await pool.query(
    "INSERT INTO dispatch.fields(owner_id, name, locality, area_m2) VALUES($1, 'Thửa mẫu', 'An Giang', 10000) RETURNING id",
    [farmer.id],
  )).rows[0].id;
  const bookingId = (await pool.query(
    `INSERT INTO dispatch.bookings(
       owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id
     )
     SELECT $1, $2, id, '2026-12-10T08:00:00Z'::timestamptz, '2026-12-10T12:00:00Z'::timestamptz,
            'Thửa mẫu', 10000, code, name, data_label, price_per_ha_vnd, price_per_ha_vnd, $3
       FROM dispatch.services WHERE code = 'harvest-combine'
     RETURNING id`,
    [farmer.id, fieldId, coop.id],
  )).rows[0].id;

  // Before grouping: coop cannot upload inspection evidence (409 BOOKING_UNAVAILABLE)
  assert.equal((await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, coop.token, pngA)).status, 409);

  const machineId = (await pool.query(
    "INSERT INTO dispatch.machines(owner_id, name, machine_type) VALUES($1, 'Máy gặt mẫu', 'harvester') RETURNING id",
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

  // 1. INSPECTION CONTEXT
  const inspUp = await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, coop.token, pngA);
  assert.equal(inspUp.status, 201);
  const inspEvId = inspUp.data.evidence.id;

  // Dedupe replay returns 200 with same ID
  const inspReplay = await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, coop.token, pngA);
  assert.equal(inspReplay.status, 200);
  assert.equal(inspReplay.data.evidence.id, inspEvId);

  // Farmer can read list + thumbnail + content, cannot upload (403)
  const inspFarmerList = await apiJson(origin, 'GET', `/api/bookings/${bookingId}/inspection-evidence`, farmer.token);
  assert.equal(inspFarmerList.status, 200);
  assert.equal(inspFarmerList.data.canUpload, false);
  assert.equal(inspFarmerList.data.items.length, 1);
  assert.equal((await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, farmer.token, pngB)).status, 403);
  assert.equal((await fetch(`${origin}/api/evidence/${inspEvId}/thumbnail`, { headers: { Authorization: `Bearer ${farmer.token}` } })).status, 200);
  const contentRes = await fetch(`${origin}/api/evidence/${inspEvId}/content`, { headers: { Authorization: `Bearer ${farmer.token}` } });
  assert.equal(contentRes.status, 200);
  assert.equal(sha256(Buffer.from(await contentRes.arrayBuffer())), sha256(pngA));

  // Outsiders, admin, provider, operator get 404 on list and binary reads
  for (const who of [outsider, admin, provider, operator]) {
    assert.equal((await apiJson(origin, 'GET', `/api/bookings/${bookingId}/inspection-evidence`, who.token)).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${inspEvId}/content`, { headers: { Authorization: `Bearer ${who.token}` } })).status, 404);
  }

  // Record readiness & PASSED inspection, then start shift -> inspection freezes
  await apiJson(origin, 'POST', `/api/bookings/${bookingId}/readiness`, farmer.token, { drained: true, mature: true, intakeReady: true });
  await apiJson(origin, 'POST', `/api/bookings/${bookingId}/inspections`, coop.token, { result: 'PASSED' });
  const shiftStart = await apiJson(origin, 'POST', `/api/packages/${pkgId}/shifts/start`, operator.token, {});
  assert.equal(shiftStart.status, 201);
  const shiftId = shiftStart.data.shift.id;

  // Inspection upload after shift started returns 409 SHIFT_STARTED, DB trigger also enforces
  const inspAfterShift = await postImage(origin, `/api/bookings/${bookingId}/inspection-evidence`, coop.token, pngB);
  assert.equal(inspAfterShift.status, 409);
  assert.equal(inspAfterShift.data.error.code, 'SHIFT_STARTED');
  await assert.rejects(
    pool.query(
      `INSERT INTO dispatch.evidence(id, context_type, booking_id, uploader_id, status, content_type, byte_size, width, height, sha256, object_key)
       VALUES($1, 'INSPECTION', $2, $3, 'PENDING', 'image/png', 100, 10, 10, $4, $5)`,
      [randomUUID(), bookingId, coop.id, sha256(pngB), `${bookingId}/${randomUUID()}/${sha256(pngB)}`],
    ),
    (e) => e.code === '23001',
  );

  // 2. SHIFT CONTEXT
  // Before shift completes, acceptance evidence is blocked (409 SHIFT_NOT_COMPLETED)
  const accBeforeShift = await postImage(origin, `/api/bookings/${bookingId}/acceptance-evidence`, farmer.token, pngB);
  assert.equal(accBeforeShift.status, 409);
  assert.equal(accBeforeShift.data.error.code, 'SHIFT_NOT_COMPLETED');

  // Operator uploads while RUNNING
  const shiftUp1 = await postImage(origin, `/api/shifts/${shiftId}/evidence`, operator.token, pngB);
  assert.equal(shiftUp1.status, 201);
  const shiftEvId = shiftUp1.data.evidence.id;

  // Pause shift, operator can still upload while PAUSED
  assert.equal((await apiJson(origin, 'POST', `/api/shifts/${shiftId}/pause`, operator.token, { reason: 'Mưa nhỏ' })).status, 200);
  const shiftUp2 = await postImage(origin, `/api/shifts/${shiftId}/evidence`, operator.token, jpgC, 'image/jpeg');
  assert.equal(shiftUp2.status, 201);

  // Coop and Provider read shift evidence (canUpload: false), cannot upload (403); farmer/admin/outsider get 404
  for (const reader of [coop, provider]) {
    const lst = await apiJson(origin, 'GET', `/api/shifts/${shiftId}/evidence`, reader.token);
    assert.equal(lst.status, 200);
    assert.equal(lst.data.canUpload, false);
    assert.equal(lst.data.items.length, 2);
    assert.equal((await postImage(origin, `/api/shifts/${shiftId}/evidence`, reader.token, pngA)).status, 403);
    assert.equal((await fetch(`${origin}/api/evidence/${shiftEvId}/thumbnail`, { headers: { Authorization: `Bearer ${reader.token}` } })).status, 200);
  }
  for (const hidden of [farmer, admin, outsider]) {
    assert.equal((await apiJson(origin, 'GET', `/api/shifts/${shiftId}/evidence`, hidden.token)).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${shiftEvId}/content`, { headers: { Authorization: `Bearer ${hidden.token}` } })).status, 404);
  }

  // Resume and complete shift -> shift upload freezes (409 SHIFT_ALREADY_COMPLETED)
  assert.equal((await apiJson(origin, 'POST', `/api/shifts/${shiftId}/resume`, operator.token, {})).status, 200);
  assert.equal((await apiJson(origin, 'POST', `/api/shifts/${shiftId}/complete`, operator.token, { areaM2: 10000 })).status, 200);
  const shiftAfterDone = await postImage(origin, `/api/shifts/${shiftId}/evidence`, operator.token, pngA);
  assert.equal(shiftAfterDone.status, 409);
  assert.equal(shiftAfterDone.data.error.code, 'SHIFT_ALREADY_COMPLETED');

  // 3. ACCEPTANCE CONTEXT (same bookingId as inspection, independent list & cap!)
  const accUpFarmer = await postImage(origin, `/api/bookings/${bookingId}/acceptance-evidence`, farmer.token, pngB);
  assert.equal(accUpFarmer.status, 201);
  const accUpProvider = await postImage(origin, `/api/bookings/${bookingId}/acceptance-evidence`, provider.token, jpgC, 'image/jpeg');
  assert.equal(accUpProvider.status, 201);
  const accEvId = accUpProvider.data.evidence.id;

  // Inspection list on same booking still has only its 1 inspection item; acceptance list has 2 items
  assert.equal((await apiJson(origin, 'GET', `/api/bookings/${bookingId}/inspection-evidence`, farmer.token)).data.items.length, 1);
  const accListCoop = await apiJson(origin, 'GET', `/api/bookings/${bookingId}/acceptance-evidence`, coop.token);
  assert.equal(accListCoop.status, 200);
  assert.equal(accListCoop.data.canUpload, false);
  assert.equal(accListCoop.data.items.length, 2);
  assert.equal((await postImage(origin, `/api/bookings/${bookingId}/acceptance-evidence`, coop.token, pngA)).status, 403);
  for (const hidden of [operator, admin, outsider]) {
    assert.equal((await apiJson(origin, 'GET', `/api/bookings/${bookingId}/acceptance-evidence`, hidden.token)).status, 404);
    assert.equal((await fetch(`${origin}/api/evidence/${accEvId}/content`, { headers: { Authorization: `Bearer ${hidden.token}` } })).status, 404);
  }

  // Open dispute -> acceptance evidence freezes (409 DISPUTE_OPEN) while dispute evidence opens!
  const openedDispute = await apiJson(origin, 'POST', `/api/bookings/${bookingId}/disputes`, farmer.token, {
    reason: 'QUALITY',
    details: 'Kiểm tra chất lượng thu hoạch trước khi chốt nghiệm thu.',
  });
  assert.equal(openedDispute.status, 201);
  const disputeId = openedDispute.data.dispute.id;
  const accDuringDispute = await postImage(origin, `/api/bookings/${bookingId}/acceptance-evidence`, provider.token, pngA);
  assert.equal(accDuringDispute.status, 409);
  assert.equal(accDuringDispute.data.error.code, 'DISPUTE_OPEN');

  // Dispute upload still works for dispute party
  const dispUp = await postImage(origin, `/api/disputes/${disputeId}/evidence`, provider.token, pngA);
  assert.equal(dispUp.status, 201);

  // Resolve dispute via HTX mediation API -> propose & both consent acceptance -> acceptance evidence locks (409 ACCEPTANCE_AGREED)
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${disputeId}/htx-mediator`, coop.token, {})).status, 200);
  const medProp = await apiJson(origin, 'POST', `/api/disputes/${disputeId}/proposals`, coop.token, { text: 'Hoàn thiện vệ sinh ruộng, giữ nguyên đơn giá.' });
  assert.equal(medProp.status, 201);
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${disputeId}/proposals/1/consent`, farmer.token, {})).status, 200);
  assert.equal((await apiJson(origin, 'POST', `/api/disputes/${disputeId}/proposals/1/consent`, provider.token, {})).status, 200);
  const propRes = await apiJson(origin, 'POST', `/api/bookings/${bookingId}/acceptance`, provider.token, { areaM2: 10000, totalVnd: '1200000' });
  assert.equal(propRes.status, 201);
  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${bookingId}/acceptance/1/consent`, provider.token, {})).status, 200);
  assert.equal((await apiJson(origin, 'POST', `/api/bookings/${bookingId}/acceptance/1/consent`, farmer.token, {})).status, 200);
  const accAfterAgree = await postImage(origin, `/api/bookings/${bookingId}/acceptance-evidence`, farmer.token, pngA);
  assert.equal(accAfterAgree.status, 409);
  assert.equal(accAfterAgree.data.error.code, 'ACCEPTANCE_AGREED');
});
