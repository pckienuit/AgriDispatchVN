// P-07 aggregate read: one authorized page replaces two per-booking settlement reads.
// Uses a disposable PostgreSQL 17 database on loopback. Synthetic identities only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import express from 'express';
import { createAcceptanceRouter } from '../../src/acceptance.js';
import { createSettlementsRouter } from '../../src/settlements.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FARMER = id(1);
const COOP = id(2);
const PROVIDER = id(3);
const OTHER_PROVIDER = id(4);
const OPERATOR = id(5);
const MACHINE = id(20);
const OTHER_MACHINE = id(21);
const HASH = `scrypt:v1:N=16384:r=8:p=1:${'A'.repeat(22)}:${'A'.repeat(86)}`;
const ACTORS = {
  [FARMER]: ['farmer'],
  [COOP]: ['coop'],
  [PROVIDER]: ['provider'],
  [OTHER_PROVIDER]: ['provider'],
  [OPERATOR]: ['operator'],
};

// TEST SEAM ONLY: bearer token equals a synthetic user ID.
function testAuthenticate(req, res, next) {
  const user = req.get('authorization')?.slice(7);
  if (!ACTORS[user]) return res.status(401).json({ error: { code: 'UNAUTHENTICATED' } });
  req.actor = { id: user, roles: ACTORS[user] };
  return next();
}

const ctx = {};
const servers = [];
let serviceId = null;
const dayAt = (hour) => `2027-01-02T${String(hour).padStart(2, '0')}:00:00Z`;

async function call(method, path, actor, payload) {
  const headers = { authorization: `Bearer ${actor}` };
  let body;
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  const res = await fetch(`${ctx.url}${path}`, { method, headers, body });
  const text = await res.text();
  const isJson = res.headers.get('content-type')?.includes('application/json');
  return { status: res.status, body: isJson && text ? JSON.parse(text) : null };
}
const get = (path, actor) => call('GET', path, actor);

async function booking(owner = FARMER) {
  const field = (await ctx.pool.query(
    "INSERT INTO dispatch.fields (owner_id, name, locality, area_m2) VALUES ($1, 'Synthetic P07 field', 'Demo', 10000) RETURNING id",
    [owner],
  )).rows[0].id;
  const { rows } = await ctx.pool.query(
    `INSERT INTO dispatch.bookings (owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
       service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id, state)
     SELECT $1, $2, id, $3, $4, 'Synthetic P07 field', 10000, code, name, data_label, price_per_ha_vnd,
       floor((price_per_ha_vnd::numeric * 10000 + 5000) / 10000)::bigint, $5, 'ASSIGNED'
       FROM dispatch.services WHERE id = $6 RETURNING id`,
    [owner, field, dayAt(8), dayAt(12), COOP, serviceId],
  );
  return rows[0].id;
}

async function packageWith(provider, status, bookingIds) {
  const { rows } = await ctx.pool.query(
    `INSERT INTO dispatch.packages (coop_id, service_id, locality, window_start_at, window_end_at, status,
       provider_id, machine_id, operator_id)
     VALUES ($1, $2, 'Demo', $3, $4, $5, $6, $7, $8) RETURNING id`,
    [COOP, serviceId, dayAt(8), dayAt(12), status,
      status === 'OPEN' ? null : provider,
      status === 'OPEN' ? null : (provider === OTHER_PROVIDER ? OTHER_MACHINE : MACHINE),
      status === 'OPEN' ? null : OPERATOR],
  );
  const packageId = rows[0].id;
  for (const bookingId of bookingIds) {
    await ctx.pool.query('INSERT INTO dispatch.package_bookings (package_id, booking_id) VALUES ($1, $2)', [packageId, bookingId]);
  }
  return packageId;
}

async function propose(bookingId, totalVnd, consents) {
  await ctx.pool.query(
    'INSERT INTO dispatch.acceptances (booking_id, version, proposer_id, area_m2, total_vnd) VALUES ($1, 1, $2, 10000, $3)',
    [bookingId, PROVIDER, totalVnd],
  );
  for (const party of consents) {
    const actor = party === 'owner' ? FARMER : PROVIDER;
    await ctx.pool.query(
      'INSERT INTO dispatch.acceptance_consents (booking_id, version, party, actor_id) VALUES ($1, 1, $2, $3)',
      [bookingId, party, actor],
    );
  }
}

async function pay(bookingId, amountVnd, reference, confirmed) {
  const paymentId = (await ctx.pool.query(
    'INSERT INTO dispatch.payments (booking_id, acceptance_version, payer_id, amount_vnd, reference) VALUES ($1, 1, $2, $3, $4) RETURNING id',
    [bookingId, FARMER, amountVnd, reference],
  )).rows[0].id;
  await ctx.pool.query(
    "INSERT INTO dispatch.payment_events (payment_id, event_type, actor_id) VALUES ($1, 'PAYMENT_REPORTED', $2)",
    [paymentId, FARMER],
  );
  if (confirmed) {
    await ctx.pool.query(
      "INSERT INTO dispatch.payment_events (payment_id, event_type, actor_id) VALUES ($1, 'PAYMENT_CONFIRMED', $2)",
      [paymentId, PROVIDER],
    );
  }
}

function listen(pool) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));
  app.use(createAcceptanceRouter({ pool, authenticate: testAuthenticate }));
  app.use(createSettlementsRouter({ pool, authenticate: testAuthenticate }));
  app.use((error, req, res, _next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_JSON' } });
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  return once(server, 'listening').then(() => `http://127.0.0.1:${server.address().port}`);
}

before(async () => {
  ctx.disposable = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  ctx.pool = createPool(ctx.disposable.url, { statementTimeout: 60000 });
  await migrate(ctx.pool);
  await seedCatalog(ctx.pool);
  for (const [user, roles] of Object.entries(ACTORS)) {
    await ctx.pool.query('INSERT INTO account.users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)',
      [user, `${user}@example.com`, `Synthetic ${roles[0]}`, HASH]);
    for (const role of roles) await ctx.pool.query('INSERT INTO account.user_roles (user_id, role) VALUES ($1, $2)', [user, role]);
  }
  serviceId = (await ctx.pool.query("SELECT id FROM dispatch.services WHERE code = 'tillage-tractor'")).rows[0].id;
  await ctx.pool.query("INSERT INTO dispatch.machines (id, owner_id, name, machine_type) VALUES ($1, $2, 'Synthetic P07 machine', 'tractor')", [MACHINE, PROVIDER]);
  await ctx.pool.query("INSERT INTO dispatch.machines (id, owner_id, name, machine_type) VALUES ($1, $2, 'Synthetic other machine', 'tractor')", [OTHER_MACHINE, OTHER_PROVIDER]);

  // Provider 3: 25 claimed bookings in package A; one extra in a CANCELLED package must stay visible.
  const owned = [];
  for (let i = 0; i < 25; i += 1) owned.push(await booking());
  ctx.packageA = await packageWith(PROVIDER, 'CLAIMED', owned);
  const cancelled = await booking();
  ctx.packageD = await packageWith(PROVIDER, 'CANCELLED', [cancelled]);
  ctx.cancelledBooking = cancelled;

  // Booking 1: agreed acceptance, one confirmed and one reported payment, plus a confirmed deposit.
  await propose(owned[0], '900000', ['owner', 'provider']);
  await pay(owned[0], '200000', 'P07-CONFIRMED-1', true);
  await pay(owned[0], '100000', 'P07-REPORTED-1', false);
  await ctx.pool.query(
    "INSERT INTO dispatch.package_call_confirmations (package_id, coop_id) VALUES ($1, $2)",
    [ctx.packageA, COOP],
  );
  await ctx.pool.query(
    `INSERT INTO dispatch.deposits (booking_id, package_id, payer_id, payee_id, booking_total_vnd, expected_deposit_vnd, amount_vnd, reference)
     VALUES ($1, $2, $3, $4, 900000, 90000, 90000, 'P07-DEPOSIT-1')`,
    [owned[0], ctx.packageA, FARMER, PROVIDER],
  );
  const depositId = (await ctx.pool.query("SELECT id FROM dispatch.deposits WHERE booking_id = $1", [owned[0]])).rows[0].id;
  await ctx.pool.query(
    "INSERT INTO dispatch.deposit_holds (booking_id, deposit_expires_at) VALUES ($1, now() + interval '1 day')",
    [owned[0]],
  );
  await ctx.pool.query(
    "INSERT INTO dispatch.deposit_events (deposit_id, event_type, actor_id) VALUES ($1, 'DEPOSIT_REPORTED', $2)",
    [depositId, FARMER],
  );
  await ctx.pool.query(
    "INSERT INTO dispatch.deposit_events (deposit_id, event_type, actor_id) VALUES ($1, 'DEPOSIT_CONFIRMED', $2)",
    [depositId, PROVIDER],
  );

  // Booking 2: owner consent only, so no financial summary yet.
  await propose(owned[1], '80000', ['owner']);
  ctx.bookings = owned;

  // Other provider sees only its own claimed package.
  const otherBookings = [await booking(), await booking()];
  ctx.packageB = await packageWith(OTHER_PROVIDER, 'CLAIMED', otherBookings);

  // OPEN package of provider 3 is not part of the claimed settlement list.
  ctx.openBooking = await booking();
  await packageWith(PROVIDER, 'OPEN', [ctx.openBooking]);

  ctx.url = await listen(ctx.pool);
});

after(async () => {
  for (const server of servers) {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }
  if (ctx.pool) await ctx.pool.end();
  if (ctx.disposable) await ctx.disposable.drop();
});

test('provider settlement index is scoped, paged and excludes OPEN packages', async () => {
  assert.equal((await get('/api/provider/settlements', FARMER)).status, 403);
  assert.equal((await get('/api/provider/settlements', COOP)).status, 403);

  const first = await get('/api/provider/settlements?limit=10&offset=0', PROVIDER);
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 10);
  assert.equal(first.body.limit, 10);
  assert.equal(first.body.offset, 0);

  const all = await get('/api/provider/settlements?limit=100&offset=0', PROVIDER);
  assert.equal(all.status, 200);
  assert.equal(all.body.items.length, 26);
  assert.ok(!all.body.items.some((item) => item.bookingId === ctx.openBooking));
  assert.ok(all.body.items.some((item) => item.bookingId === ctx.cancelledBooking));

  const second = await get('/api/provider/settlements?limit=10&offset=10', PROVIDER);
  assert.equal(second.status, 200);
  const overlap = new Set(first.body.items.map((item) => item.bookingId));
  assert.ok(second.body.items.every((item) => !overlap.has(item.bookingId)));

  const other = await get('/api/provider/settlements?limit=100&offset=0', OTHER_PROVIDER);
  assert.equal(other.status, 200);
  assert.equal(other.body.items.length, 2);
  assert.ok(other.body.items.every((item) => item.packageId === ctx.packageB));

  assert.equal((await get('/api/provider/settlements?limit=1000', PROVIDER)).status, 400);
});

test('aggregate totals and acceptance match the unchanged per-booking detail APIs', async () => {
  const bookingId = ctx.bookings[0];
  const index = await get('/api/provider/settlements?limit=100&offset=0', PROVIDER);
  const row = index.body.items.find((item) => item.bookingId === bookingId);
  assert.ok(row, 'aggregate includes booking 1');
  assert.equal(row.acceptance.version, 1);
  assert.equal(row.acceptance.agreed, true);
  assert.equal(row.acceptance.totalVnd, '900000');
  assert.equal(row.paymentSummary.agreedVnd, '900000');
  assert.equal(row.paymentSummary.confirmedVnd, '200000');
  assert.equal(row.paymentSummary.reportedVnd, '100000');
  assert.equal(row.paymentSummary.confirmedDepositVnd, '90000');
  assert.equal(row.paymentSummary.reportedDepositVnd, '0');
  assert.equal(row.paymentSummary.outstandingVnd, '610000');
  assert.equal(row.paymentSummary.availableToReportVnd, '510000');
  assert.equal(row.reportedCount, 1);

  const acceptance = await get(`/api/bookings/${bookingId}/acceptance`, PROVIDER);
  assert.equal(acceptance.status, 200);
  assert.deepEqual(acceptance.body.acceptance, row.acceptance);
  const payments = await get(`/api/bookings/${bookingId}/payments`, PROVIDER);
  assert.equal(payments.status, 200);
  assert.deepEqual(payments.body.summary, row.paymentSummary);
  assert.equal(payments.body.payments.filter((p) => p.status === 'REPORTED').length, row.reportedCount);

  const waiting = index.body.items.find((item) => item.bookingId === ctx.bookings[1]);
  assert.equal(waiting.acceptance.agreed, false);
  assert.equal(waiting.acceptance.consents.owner, true);
  assert.equal(waiting.acceptance.consents.provider, false);
  assert.equal(waiting.paymentSummary, null);
  assert.equal(waiting.reportedCount, 0);
});

test('foreign provider cannot read another provider booking through either endpoint', async () => {
  assert.equal((await get(`/api/bookings/${ctx.bookings[0]}/acceptance`, OTHER_PROVIDER)).status, 404);
  assert.equal((await get(`/api/bookings/${ctx.bookings[0]}/payments`, OTHER_PROVIDER)).status, 404);
});

test('aggregate carries the same dispute block as the detail read', async () => {
  const bookingId = ctx.bookings[2];
  await ctx.pool.query(
    `INSERT INTO dispatch.disputes (booking_id, claimant_id, respondent_id, reason, status)
     VALUES ($1, $2, $3, 'OTHER', 'OPEN')`,
    [bookingId, FARMER, PROVIDER],
  );
  const index = await get('/api/provider/settlements?limit=100&offset=0', PROVIDER);
  const row = index.body.items.find((item) => item.bookingId === bookingId);
  assert.equal(row.permissions.blockedByDispute, true);
  const detail = await get(`/api/bookings/${bookingId}/acceptance`, PROVIDER);
  assert.equal(detail.body.permissions.blockedByDispute, true);
  assert.equal(detail.body.acceptance, null);
});
