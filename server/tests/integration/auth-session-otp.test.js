import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { test } from 'node:test';
import { bootstrapDatabase } from '../../scripts/bootstrap-db.js';
import { migrate } from '../../scripts/migrate.js';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/password.js';
import { createPool } from '../../src/db.js';
import { createDisposableDatabase } from '../helpers/test-db.js';

const PASSWORD = 'synthetic original password';
const NEW_PASSWORD = 'synthetic replacement password';

async function captureWebhook(t, secret = '') {
  const delivered = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    delivered.push({ payload: JSON.parse(raw), signature: req.headers['x-otp-signature'], raw });
    res.writeHead(204).end();
  });
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  t.after(() => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    delivered,
    otpEnv: {
      OTP_DELIVERY_MODE: 'webhook',
      OTP_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/otp`,
      ...(secret ? { OTP_WEBHOOK_SECRET: secret } : {}),
      PUBLIC_APP_ORIGIN: 'https://app.example.test',
    },
  };
}

async function fixture(t, accountOptions = {}) {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const admin = createPool(db.url, { statementTimeout: 60000 });
  const suffix = randomBytes(8).toString('hex');
  const roles = { account: `acct_${suffix}`, booking: `book_${suffix}` };
  const passwords = { account: randomBytes(24).toString('hex'), booking: randomBytes(24).toString('hex') };
  const pools = [];
  const servers = [];
  const logs = [];
  t.after(async () => {
    for (const server of servers) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    await Promise.all(pools.map((pool) => pool.end()));
    await admin.end();
    await db.drop();
    const cluster = createPool(process.env.TEST_DATABASE_URL);
    try { await cluster.query(`DROP ROLE IF EXISTS ${roles.account}, ${roles.booking}`); } finally { await cluster.end(); }
  });
  await migrate(admin);
  await bootstrapDatabase(admin, { roles, passwords });
  function runtime(key) {
    const url = new URL(db.url);
    url.username = roles[key];
    url.password = passwords[key];
    const pool = createPool(url.href);
    pools.push(pool);
    return pool;
  }
  const listen = async (app) => {
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };
  const webhook = accountOptions.otpEnv ? null : await captureWebhook(t);
  const effectiveAccountOptions = {
    ...(webhook ? { otpEnv: webhook.otpEnv } : {}),
    ...accountOptions,
  };
  const internalServiceToken = randomBytes(32).toString('hex');
  const log = (entry) => logs.push(entry);
  const accountServiceUrl = await listen(createAccountApp({ pool: runtime('account'), internalServiceToken, log, ...effectiveAccountOptions }));
  const bookingPool = runtime('booking');
  const origin = await listen(createApp({ pool: bookingPool, accountServiceUrl, internalServiceToken, log }));
  function request(path, { method = 'GET', body, cookie, token, headers = {}, direct = false } = {}) {
    return fetch(`${direct ? accountServiceUrl : origin}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const post = (path, body, opts) => request(`/api/auth/${path}`, { ...opts, method: 'POST', body });
  return { admin, bookingPool, logs, post, request, listen, delivered: webhook?.delivered };
}

function cookieOf(response) {
  const header = response.headers.get('set-cookie');
  assert.match(header ?? '', /^agri_session=[\w-]{43}; .*Max-Age=28800/i);
  assert.match(header, /; Path=\//i);
  assert.match(header, /; HttpOnly/i);
  assert.match(header, /; SameSite=Lax/i);
  return header.split(';')[0];
}

async function deliveriesReach(items, count) {
  for (let tries = 0; tries < 100 && items.length < count; tries += 1) await delay(20);
  assert.equal(items.length, count, 'delivery count');
  return items.at(-1);
}

function loopback(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  t.after(() => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const email = 'session@example.test';
async function registerAndLogin(post, delivered, { username, email: userEmail = email, phone, password = PASSWORD, headers } = {}) {
  const before = delivered.length;
  const reg = await post('register', { username, email: userEmail, phone, name: 'Synthetic', password });
  assert.equal(reg.status, 202);
  const { pendingId } = await reg.json();
  const delivery = await deliveriesReach(delivered, before + 1);
  const ver = await post('verify-email', { pendingId, email: userEmail, otp: delivery.payload.otp });
  assert.equal(ver.status, 204);
  return post('login', { email: userEmail, password }, { headers });
}

async function error(response, status, code) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { error: { code } });
}

function extractResetToken(resetUrl) {
  const url = new URL(resetUrl);
  assert.equal(url.origin, 'https://app.example.test');
  assert.equal(url.pathname, '/v2/');
  assert.match(url.hash, /^#\/chung\/C-01\?buoc=dat-lai-mat-khau&token=[A-Za-z0-9_-]{43}$/);
  return url.hash.split('&token=')[1];
}

test('cookie survives F5 across account and booking APIs, isolates sessions, and clears on logout', async (t) => {
  const { admin, post, request, delivered } = await fixture(t);
  const firstLogin = await registerAndLogin(post, delivered, {
    username: 'session_u1',
    email,
    phone: '0901000001',
  });
  assert.equal(firstLogin.status, 200);
  const firstCookie = cookieOf(firstLogin);

  const loggedIn = await post('login', { email, password: PASSWORD }, { headers: { 'User-Agent': 'Synthetic browser', 'X-Forwarded-Proto': 'https' } });
  assert.equal(loggedIn.status, 200);
  assert.match(loggedIn.headers.get('set-cookie') ?? '', /; Secure/i);
  const cookie = cookieOf(loggedIn);
  const { token, user } = await loggedIn.json();
  assert.equal((await request('/v2/', { cookie })).status, 200);
  assert.deepEqual(await (await request('/api/me', { cookie })).json(), { user });
  assert.deepEqual(await (await request('/api/me', { cookie, direct: true })).json(), { user });
  assert.equal((await request('/api/fields', { cookie })).status, 200);
  assert.equal((await request('/api/role-requests', { cookie })).status, 200);
  await error(await request('/api/me', { cookie, token: 'A'.repeat(43) }), 401, 'UNAUTHORIZED');
  assert.equal((await request('/api/me', { token })).status, 200);
  assert.equal((await request('/api/me', { headers: { Prefer: 'anonymous' } })).status, 204);
  await error(await request('/api/me'), 401, 'UNAUTHORIZED');
  await error(await request('/api/auth/sessions/%2e%2e', { method: 'DELETE', cookie }), 404, 'NOT_FOUND');
  await error(await request('/api/auth/sessions/%2f', { method: 'DELETE', cookie }), 400, 'INVALID_REQUEST');

  const otherLogin = await registerAndLogin(post, delivered, {
    username: 'session_u2',
    email: 'other@example.test',
    phone: '0901000002',
  });
  const other = cookieOf(otherLogin);
  const { sessions: [foreign] } = await (await request('/api/auth/sessions', { cookie: other })).json();
  const { sessions } = await (await request('/api/auth/sessions', { cookie })).json();
  assert.equal(sessions.length, 2);
  const current = sessions.find((session) => session.isCurrent);
  assert.deepEqual(Object.keys(current).sort(), ['createdAt', 'expiresAt', 'id', 'ip', 'isCurrent', 'revokedAt', 'userAgent']);
  assert.equal(current.userAgent, 'Synthetic browser');
  assert.equal(current.ip, '127.0.0.0/24');
  assert.ok(sessions.every(({ id }) => id !== foreign.id));
  const revoke = (id, opts = {}) => request(`/api/auth/sessions/${id}`, { method: 'DELETE', cookie, ...opts });
  await error(await revoke(foreign.id), 404, 'NOT_FOUND');
  assert.equal((await request('/api/me', { cookie: other })).status, 200);
  await error(await revoke(current.id, { headers: { 'Sec-Fetch-Site': 'same-site' } }), 403, 'CROSS_ORIGIN_REQUEST');
  const old = sessions.find((session) => !session.isCurrent);
  assert.equal((await revoke(old.id)).status, 204);
  assert.equal((await request('/api/me', { cookie: firstCookie })).status, 401);
  const after = (await (await request('/api/auth/sessions', { cookie })).json()).sessions;
  assert.ok(after.find(({ id }) => id === old.id).revokedAt);
  await admin.query("UPDATE account.sessions SET created_at = now() - interval '1 day', expires_at = now() - interval '1 second' WHERE id = $1", [foreign.id]);
  assert.equal((await request('/api/fields', { cookie: other })).status, 401);

  const logout = await post('logout', undefined, { cookie });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie') ?? '', /^agri_session=; .*Expires=Thu, 01 Jan 1970/i);
  assert.equal((await request('/api/fields', { cookie })).status, 401);
  assert.equal((await request('/api/me', { token })).status, 401);
});

test('change password keeps current session and revokes others by default', async (t) => {
  const { post, request, delivered } = await fixture(t);
  const first = cookieOf(await registerAndLogin(post, delivered, { username: 'cp_user', email, phone: '0902000001' }));
  const browserLogin = await post('login', { email, password: PASSWORD }, { headers: { Prefer: 'session-cookie' } });
  const current = cookieOf(browserLogin);
  assert.deepEqual(Object.keys(await browserLogin.json()), ['expiresAt', 'user']);
  const change = (currentPassword, newPassword, options = {}) => post('change-password', { currentPassword, newPassword, ...options }, { cookie: current });
  await error(await change('wrong password', NEW_PASSWORD), 401, 'INVALID_CREDENTIALS');
  assert.equal((await change(PASSWORD, NEW_PASSWORD, { revokeOtherSessions: false })).status, 204);
  assert.equal((await request('/api/me', { cookie: first })).status, 200);
  assert.equal((await change(NEW_PASSWORD, `${NEW_PASSWORD} again`)).status, 204);
  assert.equal((await request('/api/me', { cookie: first })).status, 401);
  assert.equal((await request('/api/me', { cookie: current })).status, 200);
  await error(await post('login', { email, password: PASSWORD }), 401, 'INVALID_CREDENTIALS');
  assert.equal((await post('login', { email, password: `${NEW_PASSWORD} again` })).status, 200);
});

test('webhook delivers reset URL for verified email only; validate is non-mutating and atomic replay cannot reset twice', async (t) => {
  const secret = randomBytes(32).toString('hex');
  const webhook = await captureWebhook(t, secret);
  const { admin, bookingPool, logs, post, request } = await fixture(t, { otpEnv: webhook.otpEnv });

  const unverifiedEmail = 'legacy-unverified@example.test';
  await admin.query('INSERT INTO account.users (email, name, password_hash) VALUES ($1, $2, $3)', [
    unverifiedEmail, 'Legacy Unverified', await hashPassword(PASSWORD),
  ]);

  const firstLogin = await registerAndLogin(post, webhook.delivered, { username: 'reset_owner', email, phone: '0901234567' });
  const cookie = cookieOf(firstLogin);
  const { token, user } = await firstLogin.json();

  const forgot = (targetEmail) => post('forgot-password', { email: targetEmail });
  const unrecognized = await forgot('missing@example.test');
  const unverifiedForgot = await forgot(unverifiedEmail);
  const recognized = await forgot(` ${email.toUpperCase()} `);
  assert.equal(recognized.status, 202);
  assert.equal(unrecognized.status, 202);
  assert.equal(unverifiedForgot.status, 202);
  assert.deepEqual(await recognized.json(), await unrecognized.json());

  const first = await deliveriesReach(webhook.delivered, 2);
  assert.equal(first.signature, `sha256=${createHmac('sha256', secret).update(first.raw).digest('hex')}`);
  const { purpose, channel, email: deliveredEmail, resetUrl, expiresInSeconds } = first.payload;
  assert.equal(purpose, 'password_reset');
  assert.equal(channel, 'email');
  assert.equal(deliveredEmail, email);
  assert.equal(expiresInSeconds, 900);
  const resetToken1 = extractResetToken(resetUrl);

  const { rows: [row] } = await admin.query(`SELECT token_hash, attempts, used_at,
    extract(epoch FROM expires_at - now())::float8 AS seconds FROM account.password_reset_tokens WHERE user_id = $1`, [user.id]);
  assert.equal(row.token_hash, createHash('sha256').update(resetToken1).digest('hex'));
  assert.ok(row.seconds > 890 && row.seconds <= 900);
  assert.equal(row.used_at, null);
  await assert.rejects(bookingPool.query('SELECT token_hash FROM account.password_reset_tokens'), { code: '42501' });

  assert.deepEqual(await (await post('reset-password/validate', { token: resetToken1 })).json(), { valid: true });
  assert.deepEqual(await (await post('reset-password/validate', { token: resetToken1 })).json(), { valid: true });
  await error(await post('reset-password/validate', { token: 'A'.repeat(43) }), 400, 'INVALID_RESET_TOKEN');

  assert.equal((await forgot(email)).status, 202);
  const second = await deliveriesReach(webhook.delivered, 3);
  const resetToken2 = extractResetToken(second.payload.resetUrl);
  assert.notEqual(resetToken1, resetToken2);
  await error(await post('reset-password', { token: resetToken1, newPassword: NEW_PASSWORD }), 400, 'INVALID_RESET_TOKEN');

  const outcomes = await Promise.all([
    post('reset-password', { token: resetToken2, newPassword: NEW_PASSWORD }),
    post('reset-password', { token: resetToken2, newPassword: NEW_PASSWORD }),
  ]);
  assert.deepEqual(outcomes.map((response) => response.status).sort(), [204, 400]);
  await error(outcomes.find((response) => response.status === 400), 400, 'INVALID_RESET_TOKEN');
  await error(await post('reset-password', { token: resetToken2, newPassword: NEW_PASSWORD }), 400, 'INVALID_RESET_TOKEN');
  assert.equal((await request('/api/me', { cookie })).status, 401);
  assert.equal((await request('/api/fields', { token })).status, 401);
  await error(await post('login', { email, password: PASSWORD }), 401, 'INVALID_CREDENTIALS');
  assert.equal((await post('login', { email, password: NEW_PASSWORD })).status, 200);
  for (const value of [email, resetToken1, resetToken2, token, cookie, secret, PASSWORD, NEW_PASSWORD]) {
    assert.equal(JSON.stringify(logs).includes(value), false, 'request log must not contain sensitive data');
  }
});

test('SMTP sends verification OTP and reset URL to verified email; expired reset tokens are rejected', async (t) => {
  const delivered = [];
  const commands = [];
  const smtpUser = 'fixture-user';
  const smtpPass = randomBytes(16).toString('hex');
  const server = createTcpServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let data = null;
    socket.write('220 fixture ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\r\n')) >= 0;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data && line !== '.') { data.push(line); continue; }
        if (data) { delivered.push(data.join('\n')); data = null; socket.write('250 queued\r\n'); continue; }
        commands.push(line);
        if (line.startsWith('EHLO ')) socket.write('250-fixture\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN ')) socket.write('235 authenticated\r\n');
        else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) socket.write('250 accepted\r\n');
        else if (line === 'DATA') { data = []; socket.write('354 continue\r\n'); }
        else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('500 unexpected command\r\n');
      }
    });
  });
  const port = await loopback(t, server);
  const { admin, logs, post, request } = await fixture(t, {
    otpEnv: {
      OTP_DELIVERY_MODE: 'smtp',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(port),
      SMTP_TLS_MODE: 'plain',
      SMTP_FROM: 'reset@example.test',
      SMTP_USER: smtpUser,
      SMTP_PASS: smtpPass,
      PUBLIC_APP_ORIGIN: 'https://app.example.test',
    },
  });

  const reg = await post('register', { username: 'smtp_user', email, phone: '0903000001', password: PASSWORD });
  assert.equal(reg.status, 202);
  const { pendingId } = await reg.json();
  const otpMatch = (await deliveriesReach(delivered, 1)).match(/OTP: (\d{6})/);
  assert.ok(otpMatch, 'expected 6-digit OTP in SMTP email');
  assert.equal((await post('verify-email', { pendingId, email, otp: otpMatch[1] })).status, 204);
  const cookie = cookieOf(await post('login', { email, password: PASSWORD }));

  assert.equal((await post('forgot-password', { email })).status, 202);
  const firstResetUrl = (await deliveriesReach(delivered, 2)).match(/(https:\/\/app\.example\.test\/v2\/#\/chung\/C-01\?buoc=dat-lai-mat-khau&token=[A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(firstResetUrl);
  const firstToken = extractResetToken(firstResetUrl);
  await admin.query("UPDATE account.password_reset_tokens SET expires_at = now() - interval '1 second'");
  await error(await post('reset-password', { token: firstToken, newPassword: NEW_PASSWORD }), 400, 'INVALID_RESET_TOKEN');
  assert.equal((await request('/api/me', { cookie })).status, 200);

  assert.equal((await post('forgot-password', { email })).status, 202);
  const freshUrl = (await deliveriesReach(delivered, 3)).match(/(https:\/\/app\.example\.test\/v2\/#\/chung\/C-01\?buoc=dat-lai-mat-khau&token=[A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(freshUrl);
  const freshToken = extractResetToken(freshUrl);
  assert.equal((await post('reset-password', { token: freshToken, newPassword: NEW_PASSWORD })).status, 204);
  assert.equal((await request('/api/me', { cookie })).status, 401);
  await error(await post('reset-password', { token: freshToken, newPassword: NEW_PASSWORD }), 400, 'INVALID_RESET_TOKEN');
  assert.ok(commands.includes(`AUTH PLAIN ${Buffer.from(`\0${smtpUser}\0${smtpPass}`).toString('base64')}`));
  assert.ok(commands.includes('MAIL FROM:<reset@example.test>'));
  assert.ok(commands.includes(`RCPT TO:<${email}>`));
  for (const value of [email, otpMatch[1], firstToken, freshToken, smtpPass]) assert.equal(JSON.stringify(logs).includes(value), false);
});

test('forgot-password fails closed with 503 without delivery config and honors rate limits when configured', async (t) => {
  const unconfigured = await fixture(t, { otpEnv: { NODE_ENV: 'production' } });
  const failRes = await unconfigured.post('forgot-password', { email: 'any@example.test' });
  await error(failRes, 503, 'SERVICE_UNAVAILABLE');

  const { admin, post } = await fixture(t);
  for (let i = 0; i < 4; i += 1) {
    const result = await post('forgot-password', { email: ` ${email.toUpperCase()} ` });
    assert.equal(result.status, 202);
  }
  const { rows: [tokens] } = await admin.query('SELECT count(*)::int AS count FROM account.password_reset_tokens');
  assert.equal(tokens.count, 0);
  const { rows: [bucket] } = await admin.query('SELECT hits FROM account.rate_limits WHERE bucket = $1', [
    createHash('sha256').update(`forgot-password-id\0${email}`).digest('hex'),
  ]);
  assert.equal(bucket.hits, 4);
  for (let i = 0; i < 11; i += 1) assert.equal((await post('forgot-password', { email: `absent-${i}@example.test` })).status, 202);
  const { rows: [ipBucket] } = await admin.query('SELECT hits FROM account.rate_limits WHERE bucket = $1', [
    createHash('sha256').update('forgot-password-ip\0' + '127.0.0.1').digest('hex'),
  ]);
  assert.equal(ipBucket.hits, 15);

  const resetBody = { token: 'A'.repeat(43), newPassword: NEW_PASSWORD };
  for (let i = 0; i < 30; i += 1) await error(await post('reset-password', resetBody), 400, 'INVALID_RESET_TOKEN');
  const limited = await post('reset-password', resetBody);
  assert.equal(limited.headers.get('retry-after'), '900');
  await error(limited, 429, 'RATE_LIMITED');
});

test('legacy phone-only and legacy unverified email accounts migrate cleanly and revoke existing sessions', async (t) => {
  const { admin, delivered, post, request } = await fixture(t);
  const legacyHash = await hashPassword(PASSWORD);

  const phoneLegacyId = (await admin.query(
    'INSERT INTO account.users (phone, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
    ['0904441111', 'Legacy Phone', legacyHash],
  )).rows[0].id;
  await admin.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'farmer')", [phoneLegacyId]);
  const preSessionToken = randomBytes(32).toString('base64url');
  await admin.query(
    "INSERT INTO account.sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
    [createHash('sha256').update(preSessionToken).digest('hex'), phoneLegacyId],
  );

  assert.equal((await post('login', { phone: '0904441111', password: PASSWORD })).status, 400);

  const startPhone = await post('legacy-email/start', {
    legacyIdentifier: '+84 904 441 111',
    password: PASSWORD,
    email: 'migrated-phone@example.test',
    username: 'legacy_phone_u',
  });
  assert.equal(startPhone.status, 202);
  assert.equal(startPhone.headers.get('set-cookie'), null);
  const { challengeId: phoneChallengeId } = await startPhone.json();
  assert.match(phoneChallengeId, /^[0-9a-f-]{36}$/);
  const phoneMsg = await deliveriesReach(delivered, 1);
  assert.equal(phoneMsg.payload.purpose, 'legacy_email_bind');
  assert.equal(phoneMsg.payload.email, 'migrated-phone@example.test');

  assert.equal((await request('/api/me', { token: preSessionToken })).status, 200);
  const verifyPhone = await post('legacy-email/verify', {
    challengeId: phoneChallengeId,
    email: 'migrated-phone@example.test',
    otp: phoneMsg.payload.otp,
  });
  assert.equal(verifyPhone.status, 204);
  assert.equal(verifyPhone.headers.get('set-cookie'), null);
  assert.equal((await request('/api/me', { token: preSessionToken })).status, 401);

  const migratedLogin = await post('login', { email: 'migrated-phone@example.test', password: PASSWORD });
  assert.equal(migratedLogin.status, 200);
  const migratedUser = (await migratedLogin.json()).user;
  assert.equal(migratedUser.id, phoneLegacyId);
  assert.equal(migratedUser.username, 'legacy_phone_u');
  assert.equal(migratedUser.phone, '0904441111');
  assert.equal(migratedUser.emailVerified, true);

  await error(await post('legacy-email/start', {
    legacyIdentifier: 'migrated-phone@example.test',
    password: PASSWORD,
    email: 'other-email@example.test',
    username: 'other_name',
  }), 401, 'INVALID_CREDENTIALS');

  const emailLegacyId = (await admin.query(
    'INSERT INTO account.users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
    ['old-email@example.test', 'Legacy Email', legacyHash],
  )).rows[0].id;
  await admin.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'farmer')", [emailLegacyId]);

  await error(await post('login', { email: 'old-email@example.test', password: PASSWORD }), 403, 'EMAIL_NOT_VERIFIED');
  await error(await post('legacy-email/start', {
    legacyIdentifier: 'old-email@example.test',
    password: PASSWORD,
    email: 'old-email@example.test',
    username: 'legacy_email_u',
  }), 400, 'INVALID_REQUEST');

  const startEmail = await post('legacy-email/start', {
    legacyIdentifier: 'old-email@example.test',
    password: PASSWORD,
    email: 'old-email@example.test',
    username: 'legacy_email_u',
    phone: '0905552222',
  });
  assert.equal(startEmail.status, 202);
  const { challengeId: emailChallengeId } = await startEmail.json();
  assert.match(emailChallengeId, /^[0-9a-f-]{36}$/);
  const emailMsg = await deliveriesReach(delivered, 2);
  assert.equal((await post('legacy-email/verify', {
    challengeId: emailChallengeId,
    email: 'old-email@example.test',
    otp: emailMsg.payload.otp,
  })).status, 204);

  const loginEmailMigrated = await post('login', { email: 'old-email@example.test', password: PASSWORD });
  assert.equal(loginEmailMigrated.status, 200);
  const emailMigratedUser = (await loginEmailMigrated.json()).user;
  assert.equal(emailMigratedUser.id, emailLegacyId);
  assert.equal(emailMigratedUser.phone, '0905552222');
  assert.equal(emailMigratedUser.username, 'legacy_email_u');
});
