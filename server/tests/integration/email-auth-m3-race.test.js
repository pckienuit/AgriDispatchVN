import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/password.js';
import { deriveClientIdentityKey, signClientIdentity } from '../../src/client-identity.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { postJson, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';

const SECRET = 'synthetic-security-service-token-0123456789abcdef';

// Holds the first matching client query until released, so two transactions can be interleaved deterministically.
function gatePool(pool) {
  const gates = new Map();
  const hold = (needle) => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    gates.set(needle, { needle, promise, release, reached: false });
  };
  const release = (needle) => gates.get(needle)?.release();
  const reached = (needle) => gates.get(needle)?.reached === true;
  const wrap = (client) => ({
    query: async (sql, params) => {
      for (const gate of gates.values()) {
        if (!gate.reached && sql.includes(gate.needle)) {
          gate.reached = true;
          await gate.promise;
          break;
        }
      }
      return client.query(sql, params);
    },
    release: (...args) => client.release(...args),
  });
  return {
    pool: {
      query: (...args) => pool.query(...args),
      connect: async () => wrap(await pool.connect()),
      end: () => pool.end(),
    },
    hold,
    release,
    reached,
  };
}

async function setup(t, { throttle = {}, wrapPool = false } = {}) {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const pool = createPool(db.url);
  const webhook = await startOtpWebhook({ secret: 'webhook-hmac-secret-0123456789' });
  const servers = [];
  const gated = wrapPool ? gatePool(pool) : null;

  t.after(async () => {
    for (const server of servers) {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      });
    }
    await webhook.close();
    await pool.end();
    await db.drop();
  });

  await migrate(pool);
  await seedCatalog(pool);

  const accountApp = createAccountApp({
    pool: gated?.pool ?? pool,
    internalServiceToken: SECRET,
    requireSignedClientIdentity: true,
    otpEnv: { ...webhook.otpEnv, PUBLIC_APP_ORIGIN: 'http://127.0.0.1:8080' },
    throttle,
    log: () => {},
  });
  const accountServer = accountApp.listen(0, '127.0.0.1');
  servers.push(accountServer);
  if (!accountServer.listening) await once(accountServer, 'listening');
  const accountUrl = `http://127.0.0.1:${accountServer.address().port}`;

  const gatewayApp = createApp({
    pool,
    accountServiceUrl: accountUrl,
    internalServiceToken: SECRET,
    log: () => {},
  });
  const gatewayServer = gatewayApp.listen(0, '127.0.0.1');
  servers.push(gatewayServer);
  if (!gatewayServer.listening) await once(gatewayServer, 'listening');
  const gatewayUrl = `http://127.0.0.1:${gatewayServer.address().port}`;

  return { pool, webhook, gated, accountUrl, gatewayUrl };
}

function signedHeaders(address, path) {
  const requestId = randomUUID();
  return {
    'x-request-id': requestId,
    ...signClientIdentity({
      key: deriveClientIdentityKey(SECRET),
      address,
      method: 'POST',
      path,
      requestId,
    }),
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for gate');
    await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
  }
}

test('N1: parallel pending verify and legacy email bind never deadlock on the same email', async (t) => {
  const { pool, webhook, gated, gatewayUrl } = await setup(t, { wrapPool: true });
  const email = syntheticIdentity(1, { prefix: 'n1_reg' }).email;

  const regIdentity = syntheticIdentity(2, { prefix: 'n1_reg' });
  regIdentity.email = email;
  const reg = await postJson(`${gatewayUrl}/api/auth/register`, regIdentity);
  assert.equal(reg.status, 202);
  const verifyOtp = (await webhook.waitForDelivery({ email, purpose: 'email_verify' })).otp;

  const legacy = syntheticIdentity(3, { prefix: 'n1_leg' });
  await pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL)',
    [legacy.phone, 'Legacy N1 User', await hashPassword(legacy.password)],
  );
  const start = await postJson(`${gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: legacy.phone,
    password: legacy.password,
    email,
    username: legacy.username,
  });
  assert.equal(start.status, 202);
  const bindOtp = (await webhook.waitForDelivery({ email, purpose: 'legacy_email_bind' })).otp;

  gated.hold('INSERT INTO account.users');
  gated.hold('DELETE FROM account.pending_registrations WHERE email');

  const pendingVerify = postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: reg.json.pendingId,
    email,
    otp: verifyOtp,
  });
  await waitFor(() => gated.reached('INSERT INTO account.users'));

  const legacyVerify = postJson(`${gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: start.json.challengeId,
    email,
    otp: bindOtp,
  });
  // Legacy path reaches its pending DELETE while the pending verify is paused before INSERT.
  // With the advisory lock it stays blocked at transaction start instead.
  await new Promise((resolve) => globalThis.setTimeout(resolve, 300));
  gated.release('INSERT INTO account.users');
  gated.release('DELETE FROM account.pending_registrations WHERE email');

  const [a, b] = await Promise.all([pendingVerify, legacyVerify]);
  assert.notEqual(a.status, 503, `pending verify failed: ${a.text}`);
  assert.notEqual(b.status, 503, `legacy verify failed: ${b.text}`);
  assert.deepEqual([a.status, b.status].sort((x, y) => x - y), [204, 400]);
  const { rows: [users] } = await pool.query('SELECT count(*)::int AS n FROM account.users WHERE email = $1', [email]);
  assert.equal(users.n, 1);
});

test('N2: resend with full delivery queue preserves the old valid code', async (t) => {
  const { webhook, gatewayUrl } = await setup(t, {
    throttle: { resendCooldownSeconds: 0, registerIpMax: 100, emailGlobalMax: 200 },
  });
  const target = syntheticIdentity(1, { prefix: 'n2_t' });
  const reg = await postJson(`${gatewayUrl}/api/auth/register`, target);
  assert.equal(reg.status, 202);
  const first = await webhook.waitForDelivery({ email: target.email, purpose: 'email_verify' });

  webhook.setDelay(1500);
  const fillers = [];
  for (let i = 0; i < 16; i += 1) {
    fillers.push(postJson(`${gatewayUrl}/api/auth/register`, syntheticIdentity(10 + i, { prefix: `n2_f${i}` })));
  }
  const fillerResponses = await Promise.all(fillers);
  for (const response of fillerResponses) assert.equal(response.status, 202);

  const resend = await postJson(`${gatewayUrl}/api/auth/verify-email/resend`, {
    pendingId: reg.json.pendingId,
    email: target.email,
  });
  assert.equal(resend.status, 202);

  const verify = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: reg.json.pendingId,
    email: target.email,
    otp: first.otp,
  });
  assert.equal(verify.status, 204, `old code was revoked: ${verify.text}`);

  webhook.setDelay(0);
  await new Promise((resolve) => globalThis.setTimeout(resolve, 1700));
});

test('R2: one caller cannot consume another caller registration delivery budget', async (t) => {
  const { webhook, accountUrl } = await setup(t);
  const attackerIp = '198.51.100.23';
  const legitIp = '203.0.113.44';

  // Existing legitimate pending survives attacker registrations for the same email.
  const victim = syntheticIdentity(1, { prefix: 'r2_v' });
  const legitReg = await postJson(`${accountUrl}/api/auth/register`, victim, signedHeaders(legitIp, '/api/auth/register'));
  assert.equal(legitReg.status, 202);
  const legitOtp = (await webhook.waitForDelivery({ email: victim.email, purpose: 'email_verify' })).otp;

  for (let i = 0; i < 5; i += 1) {
    const spam = syntheticIdentity(20 + i, { prefix: `r2_a${i}` });
    spam.email = victim.email;
    const res = await postJson(`${accountUrl}/api/auth/register`, spam, signedHeaders(attackerIp, '/api/auth/register'));
    assert.equal(res.status, 202);
  }
  const stillValid = await postJson(`${accountUrl}/api/auth/verify-email`, {
    pendingId: legitReg.json.pendingId,
    email: victim.email,
    otp: legitOtp,
  }, signedHeaders(legitIp, '/api/auth/verify-email'));
  assert.equal(stillValid.status, 204, `attacker invalidated legit pending code: ${stillValid.text}`);

  // Fresh email: attacker exhausts its own source budget, legit caller still receives a code.
  const target = syntheticIdentity(2, { prefix: 'r2_t' });
  for (let i = 0; i < 5; i += 1) {
    const spam = syntheticIdentity(30 + i, { prefix: `r2_b${i}` });
    spam.email = target.email;
    const res = await postJson(`${accountUrl}/api/auth/register`, spam, signedHeaders(attackerIp, '/api/auth/register'));
    assert.equal(res.status, 202);
  }
  await waitFor(() => webhook.deliveries.filter((d) => d.email === target.email).length >= 5);
  const legitTarget = syntheticIdentity(3, { prefix: 'r2_ok' });
  legitTarget.email = target.email;
  const legitRes = await postJson(`${accountUrl}/api/auth/register`, legitTarget, signedHeaders(legitIp, '/api/auth/register'));
  assert.equal(legitRes.status, 202);
  const delivery = await webhook.waitForDelivery({
    email: target.email,
    purpose: 'email_verify',
    afterIndex: webhook.deliveries.length,
    timeoutMs: 2000,
  });
  const verified = await postJson(`${accountUrl}/api/auth/verify-email`, {
    pendingId: legitRes.json.pendingId,
    email: target.email,
    otp: delivery.otp,
  }, signedHeaders(legitIp, '/api/auth/verify-email'));
  assert.equal(verified.status, 204, `legit registration was suppressed: ${verified.text}`);
});

test('R3: registration deliveries cap at 20 per mailbox across distributed sources and keep valid challenges', async (t) => {
  const { webhook, accountUrl } = await setup(t, { throttle: { resendCooldownSeconds: 0 } });
  const target = syntheticIdentity(1, { prefix: 'r3_mailbox' });
  const mailboxCount = () => webhook.deliveries.filter((d) => d.email === target.email).length;

  let first;
  for (let i = 0; i < 25; i += 1) {
    const attempt = syntheticIdentity(100 + i, { prefix: `r3_spread${i}` });
    attempt.email = target.email;
    const res = await postJson(
      `${accountUrl}/api/auth/register`,
      attempt,
      signedHeaders(`203.0.113.${i + 1}`, '/api/auth/register'),
    );
    assert.equal(res.status, 202);
    if (i < 20) {
      const delivery = await webhook.waitForDelivery({ email: target.email, purpose: 'email_verify', afterIndex: i });
      if (i === 0) first = { pendingId: res.json.pendingId, delivery };
    }
  }
  await waitFor(() => mailboxCount() >= 20);
  await new Promise((resolve) => globalThis.setTimeout(resolve, 250));
  assert.equal(mailboxCount(), 20, `mailbox received ${mailboxCount()} deliveries, expected 20`);

  // A full mailbox must return neutral 202 without rotating the pending challenge.
  const resend = await postJson(
    `${accountUrl}/api/auth/verify-email/resend`,
    { pendingId: first.pendingId, email: target.email },
    signedHeaders('198.51.100.200', '/api/auth/verify-email/resend'),
  );
  assert.equal(resend.status, 202);
  const stillValid = await postJson(
    `${accountUrl}/api/auth/verify-email`,
    { pendingId: first.pendingId, email: target.email, otp: first.delivery.otp },
    signedHeaders('198.51.100.200', '/api/auth/verify-email'),
  );
  assert.equal(stillValid.status, 204, `mailbox cap revoked a valid pending code: ${stillValid.text}`);

  // Another recipient still receives its own code after the first mailbox is exhausted.
  const other = syntheticIdentity(200, { prefix: 'r3_other' });
  const otherBase = webhook.deliveries.length;
  const otherReg = await postJson(
    `${accountUrl}/api/auth/register`,
    other,
    signedHeaders('192.0.2.10', '/api/auth/register'),
  );
  assert.equal(otherReg.status, 202);
  await webhook.waitForDelivery({ email: other.email, purpose: 'email_verify', afterIndex: otherBase, timeoutMs: 2000 });

  // A single signed source still has its own 5-per-mailbox budget.
  const shared = syntheticIdentity(300, { prefix: 'r3_shared' });
  const sharedBase = webhook.deliveries.length;
  for (let i = 0; i < 6; i += 1) {
    const attempt = syntheticIdentity(400 + i, { prefix: `r3_same${i}` });
    attempt.email = shared.email;
    const res = await postJson(
      `${accountUrl}/api/auth/register`,
      attempt,
      signedHeaders('198.51.100.99', '/api/auth/register'),
    );
    assert.equal(res.status, 202);
    if (i < 5) {
      await webhook.waitForDelivery({ email: shared.email, purpose: 'email_verify', afterIndex: sharedBase + i });
    }
  }
  await waitFor(() => webhook.deliveries.length - sharedBase >= 5);
  await new Promise((resolve) => globalThis.setTimeout(resolve, 250));
  assert.equal(webhook.deliveries.length - sharedBase, 5, 'per-source 5-per-mailbox budget regressed');
});
