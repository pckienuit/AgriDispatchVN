import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import express from 'express';
import { hashPassword } from '../../src/auth/password.js';
import { createPool } from '../../src/db.js';
import { createRecruitmentRouter } from '../../src/recruitment.js';
import { createWorkforceRouter } from '../../src/workforce.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase, parseRootDatabaseUrl } from '../helpers/catalog-db.js';

// G2 delta: AC-OP-01..10 on recruitment terms, work, payment acknowledgment and two-way reviews.
parseRootDatabaseUrl(process.env.TEST_DATABASE_URL);

const id = (n) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PROVIDER_A = id(1);
const PROVIDER_B = id(2);
const COOP_A = id(3);
const FARMER_A = id(4);
const ADMIN_A = id(5);
const operatorId = (n) => id(100 + n);

const TEST_ACTORS = {
  'seam-provider-a': { id: PROVIDER_A, roles: ['provider'] },
  'seam-provider-b': { id: PROVIDER_B, roles: ['provider'] },
  'seam-coop-a': { id: COOP_A, roles: ['coop'] },
  'seam-farmer-a': { id: FARMER_A, roles: ['farmer'] },
  'seam-admin-a': { id: ADMIN_A, roles: ['admin'] },
  'seam-both-a': { id: id(9), roles: ['provider', 'operator'] },
};
for (let n = 1; n <= 8; n += 1) TEST_ACTORS[`seam-operator-${n}`] = { id: operatorId(n), roles: ['operator'] };

function seamAuthenticate(req, res, next) {
  const token = (req.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!Object.hasOwn(TEST_ACTORS, token)) return res.status(401).json({ error: { code: 'UNAUTHENTICATED' } });
  req.actor = TEST_ACTORS[token];
  return next();
}

const ctx = {};

before(async () => {
  ctx.disposable = await createDisposableDatabase(process.env.TEST_DATABASE_URL, { label: 'recruitmentflow' });
  ctx.pool = createPool(ctx.disposable.url, { statementTimeout: 60000 });
  ctx.applied = await migrate(ctx.pool);
  const hash = await hashPassword('synthetic-test-passphrase');
  for (const actor of Object.values(TEST_ACTORS)) {
    await ctx.pool.query('INSERT INTO account.users (id, email, name, password_hash) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
      [actor.id, `${actor.id}@example.com`, `Synthetic ${actor.roles[0]}`, hash]);
    for (const role of actor.roles) {
      await ctx.pool.query('INSERT INTO account.user_roles (user_id, role) VALUES ($1, $2) ON CONFLICT DO NOTHING', [actor.id, role]);
    }
  }
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.use(createRecruitmentRouter({ pool: ctx.pool, authenticate: seamAuthenticate }));
  app.use(createWorkforceRouter({ pool: ctx.pool, authenticate: seamAuthenticate }));
  app.use((error, req, res, _next) => res.status(500).json({ error: { code: error.code ?? 'INTERNAL_ERROR' } }));
  ctx.server = app.listen(0, '127.0.0.1');
  await once(ctx.server, 'listening');
  ctx.url = `http://127.0.0.1:${ctx.server.address().port}`;
});

after(async () => {
  if (ctx.server) await new Promise((resolve, reject) => ctx.server.close((error) => (error ? reject(error) : resolve())));
  if (ctx.pool) await ctx.pool.end();
  if (ctx.disposable) await ctx.disposable.drop();
});

async function call(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${ctx.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

function futureUtc(dayOffset, hour = 0) {
  const base = new Date(Date.now() + (dayOffset + 30) * 86400e3);
  const y = base.getUTCFullYear();
  const m = String(base.getUTCMonth() + 1).padStart(2, '0');
  const d = String(base.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}T${String(hour).padStart(2, '0')}:00:00Z`;
}

function jobBody(overrides = {}) {
  return {
    title: 'Tuyển thợ gặt mô phỏng',
    locality: 'Xã Thoại Giang',
    capacity: 1,
    startAt: futureUtc(0, 1),
    endAt: futureUtc(0, 5),
    wageType: 'PER_HA',
    wageAmountVnd: 450000,
    machineType: 'harvester',
    requiredSkills: ['DC-70'],
    taskSummary: 'Gặt thửa 1,2 ha, lúa OM5451',
    payDueAt: futureUtc(2, 0),
    lodgingResponsibility: 'Bên tuyển hỗ trợ chỗ ở tại xã',
    travelResponsibility: 'Thợ tự túc di chuyển trong bán kính 10 km',
    experienceRequirement: 'Đã vận hành máy gặt tối thiểu 1 vụ',
    ...overrides,
  };
}

async function createJob(token, overrides) {
  const response = await call('/api/jobs', { method: 'POST', token, body: jobBody(overrides) });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.job;
}

async function apply(jobId, n) {
  const response = await call(`/api/jobs/${jobId}/applications`, { method: 'POST', token: `seam-operator-${n}`, body: {} });
  assert.ok([200, 201].includes(response.status), JSON.stringify(response.body));
  return response.body.application.id;
}

async function offer(applicationId, token = 'seam-provider-a') {
  const response = await call(`/api/applications/${applicationId}/offers`, { method: 'POST', token, body: {} });
  assert.ok([200, 201].includes(response.status), JSON.stringify(response.body));
  return response.body.offer;
}

async function acceptedOffer(jobOverrides, n = 1, poster = 'seam-provider-a') {
  const job = await createJob(poster, jobOverrides);
  const applicationId = await apply(job.id, n);
  const created = await offer(applicationId, poster);
  const accepted = await call(`/api/offers/${created.id}/accept`, { method: 'POST', token: `seam-operator-${n}`, body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  return { job, offerId: created.id, operatorToken: `seam-operator-${n}`, poster };
}

test('migration 034 and 035 add the workflow tables and publish columns once', async () => {
  assert.ok(ctx.applied.includes('034_recruitment_terms_workflow.sql'));
  assert.ok(ctx.applied.includes('035_recruitment_publish_and_mutual_completion.sql'));
  assert.deepEqual(await migrate(ctx.pool), []);
  const tables = (await ctx.pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'dispatch'")).rows.map((row) => row.table_name);
  for (const name of ['offer_term_versions', 'offer_term_consents', 'offer_work', 'offer_payments', 'recruitment_reviews']) assert.ok(tables.includes(name), name);
  const columns = (await ctx.pool.query("SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = 'dispatch'")).rows.map((row) => row.name);
  for (const name of ['jobs.experience_requirement', 'jobs.shift_hours', 'offer_work.provider_completed_at', 'offer_work.operator_completed_at']) assert.ok(columns.includes(name), name);
});

test('AC-OP co-op can post jobs; other roles and non-owners are refused', async () => {
  const job = await createJob('seam-coop-a', { capacity: 2 });
  assert.equal(job.posterRole, 'coop');
  assert.equal(job.providerId, undefined);
  const mine = await call('/api/jobs/mine', { token: 'seam-coop-a' });
  assert.equal(mine.status, 200);
  assert.ok(mine.body.items.some((item) => item.id === job.id));
  assert.deepEqual((await call('/api/jobs/mine', { token: 'seam-provider-a' })).body.items, []);
  assert.deepEqual(await call(`/api/jobs/${job.id}/close`, { method: 'POST', token: 'seam-provider-a' }), { status: 404, body: { error: { code: 'NOT_FOUND' } } });
  assert.equal((await call(`/api/jobs/${job.id}/applications`, { token: 'seam-coop-a' })).status, 200);
  for (const token of ['seam-operator-1', 'seam-farmer-a', 'seam-admin-a']) {
    assert.equal((await call('/api/jobs', { method: 'POST', token, body: jobBody() })).status, 403, token);
  }
  // A co-op can hire through the same offer path.
  const applicationId = await apply(job.id, 2);
  const created = await offer(applicationId, 'seam-coop-a');
  assert.equal(created.terms.values.taskSummary, 'Gặt thửa 1,2 ha, lúa OM5451');
});

test('AC-OP-02/03 job reads filter by machine, area and window and expose the terms a worker needs', async () => {
  const unique = 'Xã Vĩnh Thuận';
  const job = await createJob('seam-provider-a', { locality: unique, capacity: 3, machineType: 'tractor' });
  for (const [key, value] of Object.entries({
    taskSummary: 'Gặt thửa 1,2 ha, lúa OM5451',
    payDueAt: futureUtc(2, 0).replace('Z', '.000Z'),
    lodgingResponsibility: 'Bên tuyển hỗ trợ chỗ ở tại xã',
    travelResponsibility: 'Thợ tự túc di chuyển trong bán kính 10 km',
    wageType: 'PER_HA',
    wageAmountVnd: '450000',
    machineType: 'tractor',
  })) assert.equal(job[key], value, key);
  assert.equal(job.expired, false);

  const byArea = await call(`/api/jobs?q=${encodeURIComponent(unique)}`);
  assert.deepEqual(byArea.body.items.map((item) => item.id), [job.id]);
  assert.equal((await call('/api/jobs?machineType=tractor&q=' + encodeURIComponent(unique))).body.items.length, 1);
  assert.equal((await call('/api/jobs?machineType=drone&q=' + encodeURIComponent(unique))).body.items.length, 0);
  assert.equal((await call('/api/jobs?q=' + encodeURIComponent(unique) + `&from=${futureUtc(0, 4)}&to=${futureUtc(0, 6)}`)).body.items.length, 1);
  assert.equal((await call('/api/jobs?q=' + encodeURIComponent(unique) + `&from=${futureUtc(1, 0)}&to=${futureUtc(2, 0)}`)).body.items.length, 0);
  assert.deepEqual(await call('/api/jobs?machineType=excavator'), { status: 400, body: { error: { code: 'VALIDATION_FAILED', field: 'machineType' } } });
  assert.deepEqual(await call(`/api/jobs?from=${futureUtc(1, 0)}&to=${futureUtc(0, 0)}`), { status: 400, body: { error: { code: 'VALIDATION_FAILED', field: 'to' } } });
  for (const item of (await call('/api/jobs')).body.items) {
    for (const key of ['providerId', 'provider_id', 'operatorId']) assert.equal(item[key], undefined, key);
  }

  const past = await createJob('seam-provider-a', { startAt: '2026-01-01T01:00:00Z', endAt: '2026-01-01T05:00:00Z' });
  assert.equal(past.expired, true);
  const openOnly = await call('/api/jobs?openOnly=1&q=' + encodeURIComponent('Xã Thoại Giang'));
  assert.ok(openOnly.body.items.every((item) => item.status === 'OPEN'));
});

test('AC-OP-04 repeated and post-withdrawal applications stay one row', async () => {
  const job = await createJob('seam-provider-a', { capacity: 2 });
  const first = await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: { note: 'lần 1' } });
  assert.equal(first.status, 201);
  const second = await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: { note: 'lần 2' } });
  assert.equal(second.status, 200);
  assert.equal(second.body.application.id, first.body.application.id);
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM dispatch.applications WHERE job_id = $1', [job.id])).rows[0].n, 1);

  const withdrawn = await call(`/api/applications/${first.body.application.id}/withdraw`, { method: 'POST', token: 'seam-operator-1', body: { reason: 'Trùng lịch gia đình' } });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.application.status, 'WITHDRAWN');
  const reason = (await ctx.pool.query("SELECT reason FROM dispatch.recruitment_events WHERE action = 'application.withdrawn' AND entity_id = $1", [first.body.application.id])).rows[0].reason;
  assert.equal(reason, 'Trùng lịch gia đình');

  const again = await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: {} });
  assert.equal(again.status, 200);
  assert.equal(again.body.application.id, first.body.application.id);
  assert.equal(again.body.application.status, 'APPLIED');
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM dispatch.applications WHERE job_id = $1', [job.id])).rows[0].n, 1);
});

test('AC-OP-05 an offered worker is not hired: no seat, no work, no schedule lock', async () => {
  const job = await createJob('seam-provider-a', { capacity: 1 });
  const applicationId = await apply(job.id, 1);
  const created = await offer(applicationId);
  assert.equal(created.status, 'OFFERED');
  assert.equal((await call(`/api/jobs/${job.id}`)).body.job.acceptedCount, 0);
  assert.deepEqual(await call(`/api/offers/${created.id}/work/start`, { method: 'POST', token: 'seam-operator-1', body: {} }),
    { status: 409, body: { error: { code: 'OFFER_NOT_ACCEPTED' } } });
  // A second overlapping job is still acceptable while the first offer is unanswered.
  const other = await createJob('seam-provider-a', { startAt: futureUtc(0, 2), endAt: futureUtc(0, 6) });
  const otherOffer = await offer(await apply(other.id, 1));
  assert.equal((await call(`/api/offers/${otherOffer.id}/accept`, { method: 'POST', token: 'seam-operator-1', body: {} })).status, 200);
});

test('AC-OP-06 overlapping work is refused at acceptance across jobs; adjacent windows are allowed', async () => {
  const first = await createJob('seam-provider-a', { startAt: futureUtc(1, 1), endAt: futureUtc(1, 5) });
  const firstOffer = await offer(await apply(first.id, 2));
  assert.equal((await call(`/api/offers/${firstOffer.id}/accept`, { method: 'POST', token: 'seam-operator-2', body: {} })).status, 200);

  const overlap = await createJob('seam-provider-a', { startAt: futureUtc(1, 4), endAt: futureUtc(1, 8) });
  const overlapOffer = await offer(await apply(overlap.id, 2));
  assert.deepEqual(await call(`/api/offers/${overlapOffer.id}/accept`, { method: 'POST', token: 'seam-operator-2', body: {} }),
    { status: 409, body: { error: { code: 'OPERATOR_SCHEDULE_CONFLICT' } } });
  assert.equal((await ctx.pool.query("SELECT count(*)::int AS n FROM dispatch.offers WHERE operator_id = $1 AND status = 'ACCEPTED'", [operatorId(2)])).rows[0].n, 1);

  const adjacent = await createJob('seam-provider-a', { startAt: futureUtc(1, 5), endAt: futureUtc(1, 9) });
  const adjacentOffer = await offer(await apply(adjacent.id, 2));
  assert.equal((await call(`/api/offers/${adjacentOffer.id}/accept`, { method: 'POST', token: 'seam-operator-2', body: {} })).status, 200);
});

test('AC-OP-06 simultaneous accepts on overlapping jobs yield exactly one commitment', async () => {
  const left = await createJob('seam-provider-a', { startAt: futureUtc(2, 1), endAt: futureUtc(2, 5) });
  const right = await createJob('seam-provider-b', { startAt: futureUtc(2, 3), endAt: futureUtc(2, 7) });
  const leftOffer = await offer(await apply(left.id, 3), 'seam-provider-a');
  const rightOffer = await offer(await apply(right.id, 3), 'seam-provider-b');
  const results = await Promise.all([
    call(`/api/offers/${leftOffer.id}/accept`, { method: 'POST', token: 'seam-operator-3', body: {} }),
    call(`/api/offers/${rightOffer.id}/accept`, { method: 'POST', token: 'seam-operator-3', body: {} }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409], JSON.stringify(results));
  assert.equal(results.find((result) => result.status === 409).body.error.code, 'OPERATOR_SCHEDULE_CONFLICT');
  assert.equal((await ctx.pool.query("SELECT count(*)::int AS n FROM dispatch.offers WHERE operator_id = $1 AND status = 'ACCEPTED'", [operatorId(3)])).rows[0].n, 1);
});

test('AC-OP-07 term changes need a new version and both consents before they take effect', async () => {
  const { offerId, operatorToken } = await acceptedOffer({ startAt: futureUtc(3, 1), endAt: futureUtc(3, 5) }, 4);
  let current = (await call(`/api/offers/${offerId}`, { token: operatorToken })).body.offer;
  assert.equal(current.termsVersion, 1);
  assert.equal(current.termsEffectiveVersion, 1);
  assert.deepEqual(current.terms.consentedBy, ['operator', 'provider']);

  const proposed = await call(`/api/offers/${offerId}/terms`, { method: 'POST', token: 'seam-provider-a', body: { wageAmountVnd: 520000 } });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  current = proposed.body.offer;
  assert.equal(current.termsVersion, 2);
  assert.equal(current.termsEffectiveVersion, 1);
  assert.equal(current.terms.values.wageAmountVnd, '520000');
  assert.deepEqual(current.terms.consentedBy, ['provider']);
  assert.deepEqual(await call(`/api/offers/${offerId}/work/start`, { method: 'POST', token: operatorToken, body: {} }),
    { status: 409, body: { error: { code: 'TERMS_PENDING' } } });
  assert.deepEqual(await call(`/api/offers/${offerId}/terms`, { method: 'POST', token: 'seam-provider-a', body: { wageAmountVnd: 600000 } }),
    { status: 409, body: { error: { code: 'TERMS_AMENDMENT_PENDING' } } });

  const consented = await call(`/api/offers/${offerId}/terms/consent`, { method: 'POST', token: operatorToken, body: {} });
  assert.equal(consented.status, 200);
  assert.equal(consented.body.offer.termsEffectiveVersion, 2);
  assert.equal(consented.body.offer.terms.values.wageAmountVnd, '520000');
  assert.equal((await call(`/api/offers/${offerId}/terms/consent`, { method: 'POST', token: operatorToken, body: {} })).status, 200);

  const versions = (await ctx.pool.query('SELECT version, terms FROM dispatch.offer_term_versions WHERE offer_id = $1 ORDER BY version', [offerId])).rows;
  assert.deepEqual(versions.map((row) => row.version), [1, 2]);
  assert.equal(versions[0].terms.wageAmountVnd, '450000');
  await assert.rejects(ctx.pool.query('UPDATE dispatch.offer_term_versions SET terms = $2 WHERE offer_id = $1', [offerId, { wageAmountVnd: '1' }]), (error) => error.code === '23001');
  await assert.rejects(ctx.pool.query('DELETE FROM dispatch.offer_term_consents WHERE offer_id = $1', [offerId]), (error) => error.code === '23001');
});

test('AC-OP-08 completion, payment report and payee acknowledgment are separate milestones', async () => {
  const { offerId, operatorToken } = await acceptedOffer({ startAt: futureUtc(4, 1), endAt: futureUtc(4, 5) }, 5);
  assert.deepEqual(await call(`/api/offers/${offerId}/work/complete`, { method: 'POST', token: operatorToken, body: {} }),
    { status: 409, body: { error: { code: 'WORK_NOT_STARTED' } } });

  const posterStart = await call(`/api/offers/${offerId}/work/start`, { method: 'POST', token: 'seam-provider-a', body: {} });
  assert.equal(posterStart.status, 200, JSON.stringify(posterStart.body));
  assert.ok(posterStart.body.offer.work.providerStartedAt);
  assert.equal(posterStart.body.offer.work.startedAt, null);
  const operatorStart = await call(`/api/offers/${offerId}/work/start`, { method: 'POST', token: operatorToken, body: {} });
  assert.equal(operatorStart.status, 200, JSON.stringify(operatorStart.body));
  assert.ok(operatorStart.body.offer.work.startedAt);

  const operatorDone = await call(`/api/offers/${offerId}/work/complete`, { method: 'POST', token: operatorToken, body: { note: 'Xong 1,2 ha' } });
  assert.equal(operatorDone.status, 200);
  assert.equal(operatorDone.body.offer.work.completedAt, null, 'one side alone does not complete the engagement');
  assert.ok(operatorDone.body.offer.work.operatorCompletedAt);
  assert.equal(operatorDone.body.offer.work.completionNote, 'Xong 1,2 ha');
  const completed = await call(`/api/offers/${offerId}/work/complete`, { method: 'POST', token: 'seam-provider-a', body: {} });
  assert.equal(completed.status, 200);
  assert.ok(completed.body.offer.work.providerCompletedAt);
  assert.ok(completed.body.offer.work.completedAt);
  assert.equal(completed.body.offer.work.completionNote, 'Xong 1,2 ha');
  assert.equal(completed.body.offer.work.payment, null, 'completion must not imply payment');

  assert.equal((await call(`/api/offers/${offerId}/pay/report`, { method: 'POST', token: operatorToken, body: { amountVnd: '600000' } })).status, 403);
  assert.deepEqual(await call(`/api/offers/${offerId}/pay/confirm`, { method: 'POST', token: operatorToken, body: {} }),
    { status: 409, body: { error: { code: 'PAYMENT_NOT_REPORTED' } } });
  const reported = await call(`/api/offers/${offerId}/pay/report`, { method: 'POST', token: 'seam-provider-a', body: { amountVnd: '600000' } });
  assert.equal(reported.status, 200);
  assert.equal(reported.body.offer.work.payment.amountVnd, '600000');
  assert.equal(reported.body.offer.work.payment.confirmedAt, null);
  const earlyReview = await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: 'seam-provider-a', body: { rating: 5 } });
  assert.equal(earlyReview.status, 201, 'reviews need both completions, not a payment confirmation');

  const confirmed = await call(`/api/offers/${offerId}/pay/confirm`, { method: 'POST', token: operatorToken, body: {} });
  assert.equal(confirmed.status, 200);
  assert.ok(confirmed.body.offer.work.payment.confirmedAt);
  assert.equal(confirmed.body.offer.work.payment.reportedAt !== null, true);
});

test('two-way reviews unlock after both sides confirm completion and stay one per side', async () => {
  const { offerId, operatorToken } = await acceptedOffer({ startAt: futureUtc(5, 1), endAt: futureUtc(5, 5) }, 6);
  await call(`/api/offers/${offerId}/work/start`, { method: 'POST', token: 'seam-provider-a', body: {} });
  await call(`/api/offers/${offerId}/work/start`, { method: 'POST', token: operatorToken, body: {} });
  assert.equal((await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: 'seam-provider-a', body: { rating: 5 } })).status, 409);
  await call(`/api/offers/${offerId}/work/complete`, { method: 'POST', token: operatorToken, body: {} });
  assert.equal((await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: 'seam-provider-a', body: { rating: 5 } })).status, 409);
  await call(`/api/offers/${offerId}/work/complete`, { method: 'POST', token: 'seam-provider-a', body: {} });

  assert.deepEqual(await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: 'seam-provider-a', body: { rating: 6 } }),
    { status: 400, body: { error: { code: 'VALIDATION_FAILED', field: 'rating' } } });
  assert.equal((await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: 'seam-provider-a', body: { rating: 5, comment: 'Đúng hẹn' } })).status, 201);
  assert.equal((await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: operatorToken, body: { rating: 4 } })).status, 201);
  const replay = await call(`/api/offers/${offerId}/reviews`, { method: 'POST', token: 'seam-provider-a', body: { rating: 1 } });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.reviews.length, 2);
  assert.deepEqual(replay.body.reviews.map((row) => row.authorParty).sort(), ['operator', 'provider']);
  assert.deepEqual(await call(`/api/offers/${offerId}/reviews`, { token: 'seam-provider-b' }),
    { status: 404, body: { error: { code: 'NOT_FOUND' } } });
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM dispatch.recruitment_reviews WHERE offer_id = $1', [offerId])).rows[0].n, 2);
  // Payment stays a separate, later state and is not required for the reviews above.
  assert.equal((await call(`/api/offers/${offerId}/pay/report`, { method: 'POST', token: 'seam-provider-a', body: { amountVnd: '540000' } })).status, 200);
  assert.equal((await call(`/api/offers/${offerId}/pay/confirm`, { method: 'POST', token: operatorToken, body: {} })).status, 200);
});

test('AC-OP-09 non-participants cannot read, amend or review an engagement', async () => {
  const { offerId } = await acceptedOffer({ startAt: futureUtc(6, 1), endAt: futureUtc(6, 5) }, 7);
  for (const [method, path, body] of [
    ['GET', `/api/offers/${offerId}`, undefined],
    ['POST', `/api/offers/${offerId}/terms`, { wageAmountVnd: 1 }],
    ['GET', `/api/offers/${offerId}/reviews`, undefined],
    ['POST', `/api/offers/${offerId}/work/start`, {}],
  ]) {
    assert.deepEqual(await call(path, { method, token: 'seam-provider-b', body }), { status: 404, body: { error: { code: 'NOT_FOUND' } } }, path);
  }
  assert.equal((await call(`/api/offers/${offerId}`, { method: 'GET', token: 'seam-operator-8' })).status, 404);
  assert.equal((await call(`/api/offers/${offerId}`, { token: 'seam-operator-7' })).status, 200);
  assert.equal((await call(`/api/jobs/${(await call(`/api/offers/${offerId}`, { token: 'seam-operator-7' })).body.offer.jobId}/applications`, { token: 'seam-operator-7' })).status, 403);
});

test('AC-OP-10 withdrawal and close reasons are kept in history', async () => {
  const job = await createJob('seam-provider-a', { startAt: futureUtc(7, 1), endAt: futureUtc(7, 5) });
  const closed = await call(`/api/jobs/${job.id}/close`, { method: 'POST', token: 'seam-provider-a', body: { reason: 'Đã đủ thợ qua kênh khác' } });
  assert.equal(closed.status, 200);
  const event = (await ctx.pool.query("SELECT reason, to_status FROM dispatch.recruitment_events WHERE action = 'job.closed' AND entity_id = $1", [job.id])).rows[0];
  assert.deepEqual(event, { reason: 'Đã đủ thợ qua kênh khác', to_status: 'CLOSED' });
  assert.deepEqual(await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: {} }),
    { status: 409, body: { error: { code: 'JOB_CLOSED' } } });
  assert.deepEqual(await call(`/api/jobs/${job.id}/close`, { method: 'POST', token: 'seam-provider-a', body: { reason: 'x'.repeat(501) } }),
    { status: 400, body: { error: { code: 'VALIDATION_FAILED', field: 'reason' } } });
});

test('AC-OP-01 an operator without any machine keeps a profile and can apply', async () => {
  const profile = await call('/api/workforce/profile', {
    method: 'PUT',
    token: 'seam-operator-8',
    body: { skills: ['Máy gặt DC-93'], certifications: [] },
  });
  assert.equal(profile.status, 200);
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM dispatch.machines WHERE owner_id = $1', [operatorId(8)])).rows[0].n, 0);
  const job = await createJob('seam-provider-a', { startAt: futureUtc(8, 1), endAt: futureUtc(8, 5) });
  assert.equal((await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-8', body: {} })).status, 201);
});

test('F1 publish requires complete machine, wage unit, task, pay deadline, lodging, travel and experience terms', async () => {
  for (const field of ['taskSummary', 'payDueAt', 'lodgingResponsibility', 'travelResponsibility', 'experienceRequirement', 'machineType', 'wageType']) {
    const body = jobBody();
    delete body[field];
    assert.deepEqual(await call('/api/jobs', { method: 'POST', token: 'seam-provider-a', body }),
      { status: 400, body: { error: { code: 'VALIDATION_FAILED', field } } }, field);
  }
  const noWage = jobBody();
  delete noWage.wageAmountVnd;
  assert.deepEqual(await call('/api/jobs', { method: 'POST', token: 'seam-provider-a', body: noWage }),
    { status: 400, body: { error: { code: 'VALIDATION_FAILED', field: 'wageAmountVnd' } } });
  assert.deepEqual(await call('/api/jobs', { method: 'POST', token: 'seam-provider-a', body: jobBody({ wageType: 'PER_SHIFT' }) }),
    { status: 400, body: { error: { code: 'VALIDATION_FAILED', field: 'shiftHours' } } });
  const negotiable = await call('/api/jobs', { method: 'POST', token: 'seam-provider-a', body: jobBody({ wageType: 'NEGOTIABLE', wageAmountVnd: undefined }) });
  assert.equal(negotiable.status, 201);
  assert.equal(negotiable.body.job.wageAmountVnd, null);

  // Old rows stay readable; only new creates are strict.
  const legacy = (await ctx.pool.query(
    "INSERT INTO dispatch.jobs(provider_id,title,locality,capacity,start_at,end_at) VALUES($1,'Tin cũ','Xã cũ',1,'2027-03-01T01:00:00Z','2027-03-01T05:00:00Z') RETURNING id",
    [PROVIDER_A],
  )).rows[0].id;
  const read = await call(`/api/jobs/${legacy}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.job.taskSummary, null);
  assert.equal(read.body.job.expired, false);
});

test('F2/F13 expired jobs block new and revived applications but an existing active retry returns the same row', async () => {
  const expired = await createJob('seam-provider-a', { startAt: '2026-01-01T01:00:00Z', endAt: '2026-01-01T05:00:00Z' });
  assert.deepEqual(await call(`/api/jobs/${expired.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: {} }),
    { status: 409, body: { error: { code: 'JOB_EXPIRED' } } });

  const live = await createJob('seam-provider-a', { startAt: '2027-03-02T01:00:00Z', endAt: '2027-03-02T05:00:00Z' });
  const first = await call(`/api/jobs/${live.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: {} });
  assert.equal(first.status, 201);
  await ctx.pool.query("UPDATE dispatch.jobs SET start_at = now() - interval '2 minutes', end_at = now() - interval '1 minute' WHERE id = $1", [live.id]);
  const retry = await call(`/api/jobs/${live.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: {} });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.application.id, first.body.application.id);
  assert.deepEqual(await call(`/api/jobs/${live.id}/applications`, { method: 'POST', token: 'seam-operator-2', body: {} }),
    { status: 409, body: { error: { code: 'JOB_EXPIRED' } } });

  const closed = await createJob('seam-provider-a', { startAt: '2027-03-03T01:00:00Z', endAt: '2027-03-03T05:00:00Z' });
  const beforeClose = await call(`/api/jobs/${closed.id}/applications`, { method: 'POST', token: 'seam-operator-3', body: {} });
  assert.equal(beforeClose.status, 201);
  assert.equal((await call(`/api/jobs/${closed.id}/close`, { method: 'POST', token: 'seam-provider-a', body: {} })).status, 200);
  const closedRetry = await call(`/api/jobs/${closed.id}/applications`, { method: 'POST', token: 'seam-operator-3', body: {} });
  assert.equal(closedRetry.status, 200);
  assert.equal(closedRetry.body.application.id, beforeClose.body.application.id);
  assert.deepEqual(await call(`/api/jobs/${closed.id}/applications`, { method: 'POST', token: 'seam-operator-4', body: {} }),
    { status: 409, body: { error: { code: 'JOB_CLOSED' } } });
});

test('F3 a full job blocks new applications and withdrawn revival while active retries stay idempotent', async () => {
  const job = await createJob('seam-provider-a', { capacity: 1, startAt: '2027-03-04T01:00:00Z', endAt: '2027-03-04T05:00:00Z' });
  const app = await apply(job.id, 1);
  const made = await offer(app);
  assert.equal((await call(`/api/offers/${made.id}/accept`, { method: 'POST', token: 'seam-operator-1', body: {} })).status, 200);
  assert.equal((await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-1', body: {} })).status, 200);
  assert.deepEqual(await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-operator-2', body: {} }),
    { status: 409, body: { error: { code: 'CAPACITY_FULL' } } });

  const revival = await createJob('seam-provider-a', { capacity: 1, startAt: '2027-03-05T01:00:00Z', endAt: '2027-03-05T05:00:00Z' });
  const withdrawn = await apply(revival.id, 3);
  assert.equal((await call(`/api/applications/${withdrawn}/withdraw`, { method: 'POST', token: 'seam-operator-3', body: {} })).status, 200);
  const winner = await offer(await apply(revival.id, 4));
  assert.equal((await call(`/api/offers/${winner.id}/accept`, { method: 'POST', token: 'seam-operator-4', body: {} })).status, 200);
  assert.deepEqual(await call(`/api/jobs/${revival.id}/applications`, { method: 'POST', token: 'seam-operator-3', body: {} }),
    { status: 409, body: { error: { code: 'CAPACITY_FULL' } } });
});

test('F7 self-dealing is refused for apply, offer and accept, and a self review is a 409 not a 500', async () => {
  const job = await createJob('seam-both-a', { startAt: '2027-03-06T01:00:00Z', endAt: '2027-03-06T05:00:00Z' });
  assert.deepEqual(await call(`/api/jobs/${job.id}/applications`, { method: 'POST', token: 'seam-both-a', body: {} }),
    { status: 409, body: { error: { code: 'SELF_DEALING' } } });

  await ctx.pool.query("INSERT INTO dispatch.applications(job_id,operator_id,status) VALUES($1,$2,'OFFERED')", [job.id, id(9)]);
  assert.deepEqual(await call(`/api/applications/${(await ctx.pool.query('SELECT id FROM dispatch.applications WHERE job_id=$1 AND operator_id=$2', [job.id, id(9)])).rows[0].id}/offers`,
    { method: 'POST', token: 'seam-both-a', body: {} }),
  { status: 409, body: { error: { code: 'SELF_DEALING' } } });

  const acceptJob = await createJob('seam-both-a', { startAt: '2027-03-07T01:00:00Z', endAt: '2027-03-07T05:00:00Z' });
  const application = (await ctx.pool.query("INSERT INTO dispatch.applications(job_id,operator_id,status) VALUES($1,$2,'OFFERED') RETURNING id", [acceptJob.id, id(9)])).rows[0].id;
  const offerRow = (await ctx.pool.query("INSERT INTO dispatch.offers(application_id,job_id,operator_id,status) VALUES($1,$2,$3,'OFFERED') RETURNING id", [application, acceptJob.id, id(9)])).rows[0].id;
  assert.deepEqual(await call(`/api/offers/${offerRow}/accept`, { method: 'POST', token: 'seam-both-a', body: {} }),
    { status: 409, body: { error: { code: 'SELF_DEALING' } } });

  const reviewJob = await createJob('seam-both-a', { startAt: '2027-03-08T01:00:00Z', endAt: '2027-03-08T05:00:00Z' });
  const reviewApplication = (await ctx.pool.query("INSERT INTO dispatch.applications(job_id,operator_id,status) VALUES($1,$2,'OFFERED') RETURNING id", [reviewJob.id, id(9)])).rows[0].id;
  const reviewOffer = (await ctx.pool.query("INSERT INTO dispatch.offers(application_id,job_id,operator_id,status,responded_at) VALUES($1,$2,$3,'ACCEPTED',now()) RETURNING id", [reviewApplication, reviewJob.id, id(9)])).rows[0].id;
  await ctx.pool.query("INSERT INTO dispatch.offer_work(offer_id,provider_started_at,operator_started_at,started_at,provider_completed_at,operator_completed_at,completed_at,completed_by) VALUES($1,now(),now(),now(),now(),now(),now(),$2)", [reviewOffer, id(9)]);
  assert.deepEqual(await call(`/api/offers/${reviewOffer}/reviews`, { method: 'POST', token: 'seam-both-a', body: { rating: 5 } }),
    { status: 409, body: { error: { code: 'SELF_DEALING' } } });
});

test('database constraints refuse malformed terms, work, payment and review rows', async () => {
  const { offerId } = await acceptedOffer({ startAt: '2026-12-29T01:00:00Z', endAt: '2026-12-29T05:00:00Z' }, 8);
  await assert.rejects(ctx.pool.query('INSERT INTO dispatch.offer_term_versions (offer_id, version, terms, proposed_by) VALUES ($1, 1, $2, $3)', [offerId, { a: 1 }, PROVIDER_A]), (error) => error.code === '23505');
  await assert.rejects(ctx.pool.query("INSERT INTO dispatch.offer_term_consents (offer_id, version, party, actor_id) VALUES ($1, 9, 'provider', $2)", [offerId, PROVIDER_A]), (error) => error.code === '23503');
  await assert.rejects(ctx.pool.query('INSERT INTO dispatch.offer_work (offer_id, completed_at, completed_by) VALUES ($1, now(), $2)', [offerId, PROVIDER_A]), (error) => error.code === '23514');
  await ctx.pool.query("INSERT INTO dispatch.offer_work (offer_id, provider_started_at, operator_started_at, started_at, completion_note) VALUES ($1, now(), now(), now(), 'Ghi chú gốc')", [offerId]);
  await assert.rejects(ctx.pool.query('UPDATE dispatch.offer_work SET started_at = now() WHERE offer_id = $1', [offerId]), (error) => error.code === '23001');
  await assert.rejects(ctx.pool.query("UPDATE dispatch.offer_work SET completion_note = 'Đổi' WHERE offer_id = $1", [offerId]), (error) => error.code === '23001');
  await assert.rejects(ctx.pool.query("UPDATE dispatch.jobs SET experience_requirement = 'Đổi' WHERE id = (SELECT job_id FROM dispatch.offers WHERE id = $1)", [offerId]), (error) => error.code === '23001');
  await assert.rejects(ctx.pool.query('INSERT INTO dispatch.offer_payments (offer_id, amount_vnd, reported_by, confirmed_by) VALUES ($1, 1000, $2, $3)', [offerId, PROVIDER_A, operatorId(8)]), (error) => error.code === '23514');
  await assert.rejects(ctx.pool.query("INSERT INTO dispatch.recruitment_reviews (offer_id, author_id, subject_id, author_party, rating) VALUES ($1, $2, $3, 'provider', 9)", [offerId, PROVIDER_A, operatorId(8)]), (error) => error.code === '23514');
  await assert.rejects(ctx.pool.query("UPDATE dispatch.jobs SET wage_amount_vnd = 1 WHERE id = (SELECT job_id FROM dispatch.offers WHERE id = $1)", [offerId]), (error) => error.code === '23001');
});
