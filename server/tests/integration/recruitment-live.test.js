import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';

test('real account roles protect recruitment and concurrent HTTP accepts consume one slot', async (t) => {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const pool = createPool(db.url);
  const servers = [];
  t.after(async () => {
    for (const server of servers) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await pool.end(); await db.drop();
  });
  await migrate(pool);
  const secret = 'synthetic-service-credential-0123456789abcdef';
  const listen = async (app) => {
    const server = app.listen(0, '127.0.0.1'); servers.push(server); await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };
  const webhook = await startOtpWebhook();
  t.after(() => webhook.close());
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, otpEnv: webhook.otpEnv }));
  const url = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  const post = async (path, body, token) => {
    const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const session = async (name, role) => {
    const idInput = syntheticIdentity(name, { prefix: 'recr', password: 'synthetic-test-passphrase' });
    const created = await createVerifiedSession(url, {
      ...idInput,
      email: `${name}@example.com`,
      name,
      pool,
      roles: role === 'farmer' ? [] : [role],
      webhook,
    });
    return created.token;
  };
  const provider = await session('synthetic-provider', 'provider');
  const operators = await Promise.all([session('synthetic-operator-a', 'operator'), session('synthetic-operator-b', 'operator')]);
  // Window stays ahead of the server clock so the job is not already expired when applications open.
  const windowStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const windowEnd = new Date(windowStart.getTime() + 4 * 60 * 60 * 1000);
  const jobInput = {
    title: 'Tuyển thợ mô phỏng',
    locality: 'Địa bàn mô phỏng',
    capacity: 1,
    startAt: windowStart.toISOString(),
    endAt: windowEnd.toISOString(),
    wageType: 'PER_SHIFT',
    wageAmountVnd: 500000,
    shiftHours: 4,
    machineType: 'harvester',
    taskSummary: 'Gặt mô phỏng 1 ha lúa, ruộng khô có bờ bao',
    payDueAt: new Date(windowEnd.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    lodgingResponsibility: 'Bên tuyển hỗ trợ chỗ ở tại xã',
    travelResponsibility: 'Bên tuyển hỗ trợ chi phí đi lại',
    experienceRequirement: 'Có kinh nghiệm vận hành máy gặt',
  };
  assert.equal((await post('/api/jobs', jobInput, operators[0])).status, 403);
  const created = await post('/api/jobs', jobInput, provider);
  assert.equal(created.status, 201); const jobId = created.body.job.id;
  const offers = [];
  for (const operator of operators) {
    const application = await post(`/api/jobs/${jobId}/applications`, {}, operator);
    assert.equal(application.status, 201);
    const offer = await post(`/api/applications/${application.body.application.id}/offers`, {}, provider);
    assert.equal(offer.status, 201); offers.push(offer.body.offer.id);
  }
  const accepted = await Promise.all(operators.map((token, i) => post(`/api/offers/${offers[i]}/accept`, {}, token)));
  assert.deepEqual(accepted.map((r) => r.status).sort(), [200, 409]);
  const winner = accepted.findIndex((r) => r.status === 200);
  assert.equal((await post(`/api/offers/${offers[winner]}/accept`, {}, operators[winner])).status, 200);
  assert.equal((await pool.query("SELECT count(*)::integer n FROM dispatch.offers WHERE status='ACCEPTED' AND job_id=$1", [jobId])).rows[0].n, 1);
  assert.equal((await post(`/api/offers/${offers[winner]}/decline`, {}, provider)).status, 403);
});
