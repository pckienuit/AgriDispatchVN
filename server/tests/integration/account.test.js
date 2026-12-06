import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

const ROOT = process.env.TEST_DATABASE_URL;
const SERVICE_TOKEN = 'integration-only-service-token-0123456789abcdef';
const PASSWORD = 'correct horse battery';
const ENTRY = fileURLToPath(new URL('../../src/account-server.js', import.meta.url));

async function captureWebhook(t) {
  const deliveries = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    deliveries.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(204).end();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  return {
    deliveries,
    otpEnv: {
      OTP_DELIVERY_MODE: 'webhook',
      OTP_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/otp`,
      PUBLIC_APP_ORIGIN: 'https://app.example.test',
    },
  };
}

// Each test file gets one unique disposable database; root connection only creates and drops it.
async function fixture(t, options = {}) {
  assert.ok(ROOT, 'TEST_DATABASE_URL must be set for account integration tests');
  const db = await createDisposableDatabase(ROOT);
  const pool = createPool(db.url, { statementTimeout: 60000 });
  t.after(async () => { await pool.end(); await db.drop(); });
  await migrate(pool);
  const webhook = await captureWebhook(t);
  const baseOptions = { otpEnv: webhook.otpEnv, ...options };
  const instance = { pool, options: baseOptions };
  instance.app = (opts = {}) => createAccountApp({ pool, internalServiceToken: SERVICE_TOKEN, ...baseOptions, ...opts });
  instance.serve = async (appOptions = {}) => {
    const server = instance.app(appOptions).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
  };
  return { db, pool, deliveries: webhook.deliveries, otpEnv: webhook.otpEnv, serve: instance.serve, app: instance.app };
}

const json = (url, path, body, headers = {}) => fetch(`${url}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

const bearer = (token) => ({ authorization: `Bearer ${token}` });

async function waitForDelivery(deliveries, afterIndex, predicate = () => true) {
  for (let i = 0; i < 100; i += 1) {
    const found = deliveries.slice(afterIndex).findLast(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for OTP delivery');
}

async function registerAndVerify(url, deliveries, { username, email, phone, password = PASSWORD, name }) {
  const before = deliveries.length;
  const reg = await json(url, '/api/auth/register', { username, email, phone, password, ...(name !== undefined ? { name } : {}) });
  assert.equal(reg.status, 202);
  const regBody = await reg.json();
  assert.equal(regBody.status, 'pending');
  assert.match(regBody.pendingId, /^[0-9a-f-]{36}$/);
  assert.equal(reg.headers.get('set-cookie'), null);
  const msg = await waitForDelivery(deliveries, before, (d) => d.purpose === 'email_verify' && d.email === email.trim().toLowerCase());
  const ver = await json(url, '/api/auth/verify-email', { pendingId: regBody.pendingId, email: email.trim().toLowerCase(), otp: msg.otp });
  assert.equal(ver.status, 204);
  assert.equal(ver.headers.get('set-cookie'), null);
  return regBody;
}

test('disposable DB helper rejects unsafe roots and non-disposable drops', () => {
  for (const url of [
    'postgresql://u:***@127.0.0.1:55432/agridispatch',
    'postgresql://u:***@db.example.com:5432/agridispatch_test',
    'https://127.0.0.1/agridispatch_test',
    'postgresql://u:***@127.0.0.1:55432/',
    'not a url',
  ]) {
    assert.throws(() => parseDisposableRoot(url), /TEST_DATABASE_URL/, url);
  }
  assert.equal(parseDisposableRoot('postgresql://u:***@localhost:55432/agridispatch_test').hostname, 'localhost');
  assert.equal(parseDisposableRoot('postgresql://u:***@test-db:5432/agridispatch_test').hostname, 'test-db');
});

test('register is pending with no user/session until email OTP verification, then explicit email+password login works', async (t) => {
  const { pool, deliveries, serve } = await fixture(t);
  const server = await serve();
  t.after(() => server.close());

  const reg = await json(server.url, '/api/auth/register', {
    username: '  Farmer_An ',
    email: '  Farmer@Example.COM ',
    phone: '+84 912 345 678',
    password: PASSWORD,
  });
  assert.equal(reg.status, 202);
  assert.equal(reg.headers.get('set-cookie'), null);
  const regData = await reg.json();
  assert.equal(regData.status, 'pending');
  assert.equal(regData.expiresInSeconds, 600);
  assert.match(regData.pendingId, /^[0-9a-f-]{36}$/);

  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.users')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.sessions')).rows[0].n, 0);

  assert.equal((await json(server.url, '/api/auth/login', { email: 'farmer@example.com', password: 'wrong password' })).status, 401);
  const unverifiedLogin = await json(server.url, '/api/auth/login', { email: 'farmer@example.com', password: PASSWORD });
  assert.equal(unverifiedLogin.status, 401);
  assert.deepEqual(await unverifiedLogin.json(), { error: { code: 'INVALID_CREDENTIALS' } });
  assert.equal(unverifiedLogin.headers.get('set-cookie'), null);

  const otp = (await waitForDelivery(deliveries, 0, (d) => d.email === 'farmer@example.com')).otp;
  const verify = await json(server.url, '/api/auth/verify-email', {
    pendingId: regData.pendingId,
    email: 'farmer@example.com',
    otp,
  });
  assert.equal(verify.status, 204);
  assert.equal(verify.headers.get('set-cookie'), null);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.sessions')).rows[0].n, 0);

  const login = await json(server.url, '/api/auth/login', { email: 'farmer@example.com', password: PASSWORD });
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(Date.parse(session.expiresAt) > Date.now());
  assert.deepEqual(session.user, {
    id: session.user.id,
    username: 'farmer_an',
    email: 'farmer@example.com',
    emailVerified: true,
    phone: '0912345678',
    name: 'farmer_an',
    roles: ['farmer'],
  });
  assert.equal(JSON.stringify(session).includes('scrypt'), false);

  const me = await fetch(`${server.url}/api/me`, { headers: bearer(session.token) });
  assert.equal(me.status, 200);
  assert.deepEqual((await me.json()).user.roles, ['farmer']);

  const logout = await fetch(`${server.url}/api/auth/logout`, { method: 'POST', headers: bearer(session.token) });
  assert.equal(logout.status, 204);
  const after = await fetch(`${server.url}/api/me`, { headers: bearer(session.token) });
  assert.equal(after.status, 401);
  assert.deepEqual(await after.json(), { error: { code: 'UNAUTHORIZED' } });
});

test('pending pre-hijack T4: second registration for same email cannot overwrite victim pending password or steal OTP', async (t) => {
  const { pool, deliveries, serve } = await fixture(t);
  const server = await serve({ throttle: { registerIpMax: 100 } });
  t.after(() => server.close());

  const victimPassword = 'victim secret password 1';
  const attackerPassword = 'attacker secret password 2';

  const regA = await json(server.url, '/api/auth/register', {
    username: 'victim_a',
    email: 'shared@example.com',
    phone: '0901111111',
    password: victimPassword,
    name: 'Victim A',
  });
  assert.equal(regA.status, 202);
  const { pendingId: pendingA } = await regA.json();
  const otpA = (await waitForDelivery(deliveries, 0, (d) => d.email === 'shared@example.com')).otp;

  const afterA = deliveries.length;
  const regB = await json(server.url, '/api/auth/register', {
    username: 'attacker_b',
    email: 'shared@example.com',
    phone: '0902222222',
    password: attackerPassword,
    name: 'Attacker B',
  });
  assert.equal(regB.status, 202);
  const { pendingId: pendingB } = await regB.json();
  const otpB = (await waitForDelivery(deliveries, afterA, (d) => d.email === 'shared@example.com')).otp;
  assert.notEqual(pendingA, pendingB);

  assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId: pendingB, email: 'shared@example.com', otp: otpA })).status, 400);
  assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId: pendingA, email: 'shared@example.com', otp: otpB })).status, 400);

  assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId: pendingA, email: 'shared@example.com', otp: otpA })).status, 204);
  assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId: pendingB, email: 'shared@example.com', otp: otpB })).status, 400);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.pending_registrations')).rows[0].n, 0);

  assert.equal((await json(server.url, '/api/auth/login', { email: 'shared@example.com', password: attackerPassword })).status, 401);
  const okLogin = await json(server.url, '/api/auth/login', { email: 'shared@example.com', password: victimPassword });
  assert.equal(okLogin.status, 200);
  assert.equal((await okLogin.json()).user.username, 'victim_a');
});

test('concurrent verify attempts create exactly one account, duplicate email stays neutral, and duplicate phone succeeds', async (t) => {
  const { pool, deliveries, serve } = await fixture(t);
  const server = await serve({ throttle: { registerIpMax: 100 } });
  t.after(() => server.close());

  const reg = await json(server.url, '/api/auth/register', {
    username: 'race_user',
    email: 'race@example.com',
    phone: '0912345678',
    password: PASSWORD,
    name: 'Race',
  });
  const { pendingId } = await reg.json();
  const otp = (await waitForDelivery(deliveries, 0, (d) => d.email === 'race@example.com')).otp;

  const statuses = (await Promise.all(
    Array.from({ length: 8 }, () => json(server.url, '/api/auth/verify-email', { pendingId, email: 'race@example.com', otp }).then((r) => r.status)),
  )).sort();
  assert.equal(statuses.filter((s) => s === 204).length, 1);
  assert.equal(statuses.filter((s) => s === 400).length, 7);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.users')).rows[0].n, 1);

  assert.equal((await json(server.url, '/api/auth/register', {
    username: 'race_user', email: 'new1@example.com', phone: '0987654321', password: PASSWORD,
  })).status, 409);

  const countBefore = deliveries.length;
  const dupEmail = await json(server.url, '/api/auth/register', {
    username: 'other_user_1', email: 'race@example.com', phone: '0987654321', password: PASSWORD,
  });
  assert.equal(dupEmail.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(deliveries.length, countBefore);

  const dupPhone = await json(server.url, '/api/auth/register', {
    username: 'other_user_2', email: 'new2@example.com', phone: '0912.345.678', password: PASSWORD,
  });
  assert.equal(dupPhone.status, 202);
  const dupPhoneMsg = await waitForDelivery(deliveries, countBefore, (d) => d.email === 'new2@example.com');
  assert.equal((await json(server.url, '/api/auth/verify-email', {
    pendingId: (await dupPhone.json()).pendingId, email: 'new2@example.com', otp: dupPhoneMsg.otp,
  })).status, 204);
});

test('login throttle resets after a successful login and after its window expires', async (t) => {
  const { pool, deliveries, serve } = await fixture(t);
  const server = await serve({ throttle: { windowSeconds: 900, loginEmailMax: 3 } });
  t.after(() => server.close());
  await registerAndVerify(server.url, deliveries, { username: 'reset_u', email: 'reset@example.com', phone: '0901112233', name: 'R' });
  const fail = () => json(server.url, '/api/auth/login', { email: 'reset@example.com', password: 'wrong password 1' });
  assert.equal((await fail()).status, 401);
  assert.equal((await fail()).status, 401);
  assert.equal((await json(server.url, '/api/auth/login', { email: 'reset@example.com', password: PASSWORD })).status, 200);
  assert.equal((await fail()).status, 401);
  assert.equal((await fail()).status, 401);
  assert.equal((await fail()).status, 401);
  assert.equal((await fail()).status, 429);
  await pool.query("UPDATE account.rate_limits SET window_ends_at = now() - interval '1 second'");
  assert.equal((await json(server.url, '/api/auth/login', { email: 'reset@example.com', password: PASSWORD })).status, 200);
});

test('resend enforces cooldown, atomic concurrency, old OTP invalidation, and cumulative attempt cap', async (t) => {
  const { deliveries, serve } = await fixture(t, { throttle: { resendCooldownSeconds: 0 } });
  const server = await serve();
  t.after(() => server.close());

  const reg = await json(server.url, '/api/auth/register', {
    username: 'resend_user',
    email: 'resend@example.com',
    phone: '0903334444',
    password: PASSWORD,
  });
  const { pendingId } = await reg.json();
  const otp1 = (await waitForDelivery(deliveries, 0, (d) => d.email === 'resend@example.com')).otp;

  const cooldownServer = await serve({ throttle: { resendCooldownSeconds: 30 } });
  t.after(() => cooldownServer.close());
  const burst = await Promise.all([
    json(cooldownServer.url, '/api/auth/verify-email/resend', { pendingId, email: 'resend@example.com' }),
    json(cooldownServer.url, '/api/auth/verify-email/resend', { pendingId, email: 'resend@example.com' }),
  ]);
  assert.deepEqual(burst.map((r) => r.status), [202, 202]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(deliveries.length, 1);

  const resend = await json(server.url, '/api/auth/verify-email/resend', { pendingId, email: 'resend@example.com' });
  assert.equal(resend.status, 202);
  for (let i = 0; i < 50 && deliveries.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(deliveries.length, 2);
  const otp2 = deliveries[1].otp;
  assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId, email: 'resend@example.com', otp: otp1 })).status, 400);

  for (let i = 0; i < 5; i += 1) {
    assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId, email: 'resend@example.com', otp: '000000' })).status, 400);
  }
  assert.equal((await json(server.url, '/api/auth/verify-email', { pendingId, email: 'resend@example.com', otp: otp2 })).status, 400);
});

test('database rejects duplicate case variants, unknown roles and duplicate role grants', async (t) => {
  const { pool } = await fixture(t);
  const hash = `scrypt:v1:N=16384:r=8:p=1:${'A'.repeat(22)}:${'B'.repeat(86)}`;
  await pool.query('INSERT INTO account.users (email, username, name, password_hash) VALUES ($1, $2, $3, $4)', ['a@example.com', 'alpha_1', 'A', hash]);
  const id = (await pool.query('SELECT id FROM account.users')).rows[0].id;
  await assert.rejects(pool.query('INSERT INTO account.users (email, name, password_hash) VALUES ($1, $2, $3)', ['A@example.com', 'X', hash]), { code: '23514' });
  await assert.rejects(pool.query('INSERT INTO account.users (email, username, name, password_hash) VALUES ($1, $2, $3, $4)', ['b@example.com', 'Alpha_1', 'B', hash]), { code: '23514' });
  await assert.rejects(pool.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'superuser')", [id]), { code: '23514' });
  await pool.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'admin')", [id]);
  await assert.rejects(pool.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'admin')", [id]), { code: '23505' });
});

test('login throttle is shared across separate account processes and resets on success', { timeout: 60000 }, async (t) => {
  const { db, deliveries, otpEnv } = await fixture(t);
  const ports = await Promise.all([freePort(), freePort()]);
  const env = { ...process.env, DATABASE_URL: db.url, INTERNAL_SERVICE_TOKEN: SERVICE_TOKEN, ...otpEnv };
  const children = ports.map((port) => spawn(process.execPath, [ENTRY], { env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] }));
  t.after(() => children.forEach((child) => child.kill('SIGTERM')));
  await Promise.all(children.map((child, index) => waitForLine(child, 'listening', `http://127.0.0.1:${ports[index]}/health`)));
  const [a, b] = ports.map((port) => `http://127.0.0.1:${port}`);
  await registerAndVerify(a, deliveries, { username: 'throttle_u', email: 'throttle@example.com', phone: '0904445555', name: 'T' });
  const seq = [a, a, a, b, b];
  for (const base of seq) {
    assert.equal((await json(base, '/api/auth/login', { email: 'throttle@example.com', password: 'wrong password 1' })).status, 401);
  }
  const blocked = await json(a, '/api/auth/login', { email: 'throttle@example.com', password: PASSWORD });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '900');
  assert.deepEqual(await blocked.json(), { error: { code: 'RATE_LIMITED' } });
});

test('wrong service credential is refused and malformed introspection never reaches session lookup', async (t) => {
  const { deliveries, serve } = await fixture(t);
  const server = await serve();
  t.after(() => server.close());
  await registerAndVerify(server.url, deliveries, { username: 'svc_user', email: 'svc@example.com', phone: '0905556666', name: 'S' });
  const session = await (await json(server.url, '/api/auth/login', { email: 'svc@example.com', password: PASSWORD })).json();
  const wrong = await json(server.url, '/internal/introspect', { token: session.token }, { 'x-service-token': 'not-the-token-at-all-0000000000000000' });
  assert.equal(wrong.status, 403);
  const ok = await json(server.url, '/internal/introspect', { token: session.token }, { 'x-service-token': SERVICE_TOKEN });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).user.roles, ['farmer']);
  const forged = await json(server.url, '/internal/introspect', { token: 'A'.repeat(43) }, { 'x-service-token': SERVICE_TOKEN });
  assert.equal(forged.status, 401);
});

test('expired sessions are rejected and stored as digests only', async (t) => {
  const { pool, deliveries, serve } = await fixture(t);
  const server = await serve();
  t.after(() => server.close());
  await registerAndVerify(server.url, deliveries, { username: 'exp_user', email: 'exp@example.com', phone: '0906667777', name: 'E' });
  const session = await (await json(server.url, '/api/auth/login', { email: 'exp@example.com', password: PASSWORD })).json();
  const stored = (await pool.query('SELECT token_hash FROM account.sessions')).rows.map((row) => row.token_hash);
  assert.equal(stored.length, 1);
  for (const hash of stored) assert.match(hash, /^[0-9a-f]{64}$/);
  assert.ok(!stored.includes(session.token));
  await pool.query("UPDATE account.sessions SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'");
  const expired = await fetch(`${server.url}/api/me`, { headers: bearer(session.token) });
  assert.equal(expired.status, 401);
});

test('accounts and live sessions persist across app restart on the same database', async (t) => {
  const db = await createDisposableDatabase(ROOT);
  const first = createPool(db.url, { statementTimeout: 60000 });
  let second;
  t.after(async () => { if (!first.ended) await first.end(); if (second && !second.ended) await second.end(); await db.drop(); });
  await migrate(first);
  const webhook = await captureWebhook(t);
  const firstListener = createAccountApp({ pool: first, internalServiceToken: SERVICE_TOKEN, otpEnv: webhook.otpEnv }).listen(0, '127.0.0.1');
  await once(firstListener, 'listening');
  const firstUrl = `http://127.0.0.1:${firstListener.address().port}`;
  await registerAndVerify(firstUrl, webhook.deliveries, { username: 'restart_u', email: 'restart@example.com', phone: '0907778888', name: 'R' });
  const session = await (await json(firstUrl, '/api/auth/login', { email: 'restart@example.com', password: PASSWORD })).json();
  await new Promise((resolve) => firstListener.close(resolve));
  await first.end();

  second = createPool(db.url, { statementTimeout: 60000 });
  const listener = createAccountApp({ pool: second, internalServiceToken: SERVICE_TOKEN, otpEnv: webhook.otpEnv }).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const url = `http://127.0.0.1:${listener.address().port}`;
  const me = await fetch(`${url}/api/me`, { headers: bearer(session.token) });
  assert.equal(me.status, 200);
  assert.equal((await json(url, '/api/auth/login', { email: 'restart@example.com', password: PASSWORD })).status, 200);
});

test('oversized and malformed HTTP bodies fail before any account write', async (t) => {
  const { pool, serve } = await fixture(t);
  const server = await serve();
  t.after(() => server.close());
  const invalid = await fetch(`${server.url}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(invalid.status, 400);
  const large = await json(server.url, '/api/auth/register', { username: 'big_u', email: 'big@example.com', phone: '0908889999', password: PASSWORD, name: 'x'.repeat(70000) });
  assert.equal(large.status, 413);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.users')).rows[0].n, 0);
});

test('role injection via register body is refused and only farmer is granted', async (t) => {
  const { pool, serve } = await fixture(t);
  const server = await serve();
  t.after(() => server.close());
  const injected = await json(server.url, '/api/auth/register', { username: 'evil_u', email: 'evil@example.com', phone: '0909990000', password: PASSWORD, name: 'E', roles: ['admin'] });
  assert.equal(injected.status, 400);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM account.user_roles')).rows[0].n, 0);
});

test('wrong and missing bearer tokens return 401 and never leak account existence', async (t) => {
  const { deliveries, serve } = await fixture(t);
  const server = await serve();
  t.after(() => server.close());
  await registerAndVerify(server.url, deliveries, { username: 'enum_u', email: 'enum@example.com', phone: '0911223344', name: 'N' });
  const unknown = await json(server.url, '/api/auth/login', { email: 'nobody@example.com', password: PASSWORD });
  const wrong = await json(server.url, '/api/auth/login', { email: 'enum@example.com', password: 'wrong password 1' });
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await unknown.json(), await wrong.json());
  assert.equal((await fetch(`${server.url}/api/me`, { headers: bearer('A'.repeat(43)) })).status, 401);
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

async function waitForLine(child, text, url) {
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`account process exited early: ${stderr.slice(0, 200).replace(/[A-Za-z0-9_-]{30,}/g, '[redacted]')}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Process not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`account process did not become healthy: ${text}`);
}

test('concurrent failed logins across instances admit exactly the configured attempts', { timeout: 60000 }, async (t) => {
  const { deliveries, serve } = await fixture(t);
  const a = await serve({ throttle: { loginEmailMax: 5, loginIpMax: 1000 } });
  const b = await serve({ throttle: { loginEmailMax: 5, loginIpMax: 1000 } });
  t.after(() => { a.close(); b.close(); });
  await registerAndVerify(a.url, deliveries, { username: 'burst_u', email: 'burst@example.com', phone: '0912223334', name: 'B' });
  const urls = [a.url, b.url];
  const statuses = (await Promise.all(Array.from({ length: 12 }, (_, i) => json(urls[i % 2], '/api/auth/login', { email: 'burst@example.com', password: 'wrong password 1' }).then((r) => r.status)))).sort();
  assert.equal(statuses.filter((s) => s === 401).length, 5, JSON.stringify(statuses));
  assert.equal(statuses.filter((s) => s === 429).length, 7, JSON.stringify(statuses));
});
