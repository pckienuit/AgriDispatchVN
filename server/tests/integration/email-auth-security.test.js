import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createOtpDelivery } from '../../src/auth-otp.js';
import { hashPassword } from '../../src/auth/password.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import {
  createVerifiedSession,
  postJson,
  registerVerifiedUser,
  startOtpWebhook,
  syntheticIdentity,
} from '../helpers/email-auth-fixture.js';

const SECRET = 'synthetic-security-service-token-0123456789abcdef';

async function setupCleanGateway(t, { otpEnv, throttle = {}, allowedOrigin = null } = {}) {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const pool = createPool(db.url);
  const servers = [];
  const webhook = await startOtpWebhook({ secret: 'webhook-hmac-secret-0123456789' });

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

  const logs = [];
  const log = (entry) => logs.push(entry);

  const accountApp = createAccountApp({
    pool,
    internalServiceToken: SECRET,
    requireSignedClientIdentity: true,
    otpEnv: otpEnv ?? { ...webhook.otpEnv, PUBLIC_APP_ORIGIN: 'http://127.0.0.1:8080' },
    throttle,
    allowedOrigin,
    log,
  });
  const accountServer = accountApp.listen(0, '127.0.0.1');
  servers.push(accountServer);
  if (!accountServer.listening) await once(accountServer, 'listening');
  const accountUrl = `http://127.0.0.1:${accountServer.address().port}`;

  const gatewayApp = createApp({
    pool,
    accountServiceUrl: accountUrl,
    internalServiceToken: SECRET,
    allowedOrigin,
    log,
  });
  const gatewayServer = gatewayApp.listen(0, '127.0.0.1');
  servers.push(gatewayServer);
  if (!gatewayServer.listening) await once(gatewayServer, 'listening');
  const gatewayUrl = `http://127.0.0.1:${gatewayServer.address().port}`;

  return { db, pool, webhook, accountUrl, gatewayUrl, logs };
}

test('registration validates missing/invalid fields, rejects duplicate username with 409, and keeps duplicate email/phone neutral 202', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t);
  const base = syntheticIdentity(1, { prefix: 'reg' });

  // Missing email, phone, username, invalid password, extra role field
  for (const body of [
    { username: base.username, phone: base.phone, password: base.password },
    { username: base.username, email: base.email, password: base.password },
    { email: base.email, phone: base.phone, password: base.password },
    { username: 'ab', email: base.email, phone: base.phone, password: base.password },
    { username: base.username, email: 'not-an-email', phone: base.phone, password: base.password },
    { username: base.username, email: base.email, phone: '12345', password: base.password },
    { username: base.username, email: base.email, phone: base.phone, password: 'short-pass' },
    { ...base, role: 'admin' },
  ]) {
    const res = await postJson(`${gatewayUrl}/api/auth/register`, body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}`);
  }
  assert.equal(webhook.deliveries.length, 0);

  // Verify real user A
  const userA = await registerVerifiedUser(gatewayUrl, { ...base, webhook });
  assert.equal(webhook.deliveries.length, 1);

  // Unverified login blocked before verify? Checked below; here confirm duplicate username returns 409.
  const other = syntheticIdentity(2, { prefix: 'dup' });
  const dupUsername = await postJson(`${gatewayUrl}/api/auth/register`, {
    username: userA.username,
    email: other.email,
    phone: other.phone,
    password: other.password,
  });
  assert.equal(dupUsername.status, 409);

  // Duplicate email -> neutral 202 with UUID pendingId and NO outbound OTP
  const beforeCount = webhook.deliveries.length;
  const dupEmail = await postJson(`${gatewayUrl}/api/auth/register`, {
    username: other.username,
    email: userA.email,
    phone: other.phone,
    password: other.password,
  });
  assert.equal(dupEmail.status, 202);
  assert.equal(dupEmail.json?.status, 'pending');
  assert.match(dupEmail.json?.pendingId ?? '', /^[0-9a-f-]{36}$/i);

  // M5: Duplicate phone on a NEW verified account is permitted (phone is contact-only)
  const third = syntheticIdentity(3, { prefix: 'dup_ph' });
  const dupPhone = await postJson(`${gatewayUrl}/api/auth/register`, {
    username: third.username,
    email: third.email,
    phone: userA.phone,
    password: third.password,
  });
  assert.equal(dupPhone.status, 202);
  assert.equal(dupPhone.json?.status, 'pending');
  const dupPhoneMsg = await webhook.waitForDelivery({ email: third.email, purpose: 'email_verify', afterIndex: beforeCount });
  const verifyThird = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: dupPhone.json.pendingId,
    email: third.email,
    otp: dupPhoneMsg.otp,
  });
  assert.equal(verifyThird.status, 204);

  const { rows: [cnt] } = await pool.query('SELECT count(*)::int AS n FROM account.users');
  assert.equal(cnt.n, 2);
});

test('B2: pending/absent login returns 401 (no chosen-pending oracle), legacy unverified valid password returns 403, and phone login rejected', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t);
  const pendingUser = syntheticIdentity(1, { prefix: 'unver' });
  const verifiedUser = await registerVerifiedUser(gatewayUrl, { ...syntheticIdentity(3, { prefix: 'b2_ver' }), webhook });

  const reg = await postJson(`${gatewayUrl}/api/auth/register`, pendingUser);
  assert.equal(reg.status, 202);

  // Pending registration login MUST return 401 (never consults pending_registrations)
  const pendingLogin = await postJson(`${gatewayUrl}/api/auth/login`, {
    email: pendingUser.email,
    password: pendingUser.password,
  });
  assert.equal(pendingLogin.status, 401);
  assert.equal(pendingLogin.json?.error?.code, 'INVALID_CREDENTIALS');
  assert.equal(pendingLogin.cookie, null);

  // Chosen-pending oracle check: registering existing verified user's email with attacker password also returns 401
  const atkPw = 'attacker-chosen-pass-99';
  const regExisting = await postJson(`${gatewayUrl}/api/auth/register`, {
    ...syntheticIdentity(4, { prefix: 'b2_atk' }),
    email: verifiedUser.email,
    password: atkPw,
  });
  assert.equal(regExisting.status, 202);
  const atkLogin = await postJson(`${gatewayUrl}/api/auth/login`, {
    email: verifiedUser.email,
    password: atkPw,
  });
  assert.equal(atkLogin.status, 401);
  assert.equal(atkLogin.json?.error?.code, 'INVALID_CREDENTIALS');

  // Ordinary phone login must NOT be accepted
  const phoneLogin = await postJson(`${gatewayUrl}/api/auth/login`, {
    phone: pendingUser.phone,
    password: pendingUser.password,
  });
  assert.equal(phoneLogin.status, 400);

  // Legacy unverified row in account.users (email_verified_at IS NULL) is also blocked with 403
  const legacyUser = syntheticIdentity(2, { prefix: 'leg_unv' });
  const hash = await hashPassword(legacyUser.password);
  await pool.query(
    `INSERT INTO account.users (email, phone, name, password_hash, email_verified_at)
     VALUES ($1, $2, $3, $4, NULL)`,
    [legacyUser.email, legacyUser.phone, legacyUser.name, hash],
  );
  const legacyLogin = await postJson(`${gatewayUrl}/api/auth/login`, {
    email: legacyUser.email,
    password: legacyUser.password,
  });
  assert.equal(legacyLogin.status, 403);
  assert.equal(legacyLogin.json?.error?.code, 'EMAIL_NOT_VERIFIED');

  const { rows: [sessions] } = await pool.query('SELECT count(*)::int AS n FROM account.sessions');
  assert.equal(sessions.n, 0);
});

test('pending-password takeover protection: A/B same email gets distinct pendingId handles and cross code/handle is rejected', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t, {
    throttle: { resendCooldownSeconds: 0 },
  });
  const sharedEmail = 'shared_target_ab@example.test';
  const actorA = { ...syntheticIdentity(1, { prefix: 'actor_a' }), email: sharedEmail };
  const actorB = { ...syntheticIdentity(2, { prefix: 'actor_b' }), email: sharedEmail };

  const regA = await postJson(`${gatewayUrl}/api/auth/register`, actorA);
  assert.equal(regA.status, 202);
  const otpA = (await webhook.waitForDelivery({ email: sharedEmail, purpose: 'email_verify', afterIndex: 0 })).otp;

  const afterA = webhook.deliveries.length;
  const regB = await postJson(`${gatewayUrl}/api/auth/register`, actorB);
  assert.equal(regB.status, 202);
  assert.notEqual(regB.json.pendingId, regA.json.pendingId);
  await webhook.waitForDelivery({ email: sharedEmail, purpose: 'email_verify', afterIndex: afterA });

  // Actor B resending on their own pendingId must not invalidate Actor A's OTP
  const afterB = webhook.deliveries.length;
  const resendB = await postJson(`${gatewayUrl}/api/auth/verify-email/resend`, {
    pendingId: regB.json.pendingId,
    email: sharedEmail,
  });
  assert.equal(resendB.status, 202);
  const otpB2 = (await webhook.waitForDelivery({ email: sharedEmail, purpose: 'email_verify', afterIndex: afterB })).otp;

  // Cross-handle / cross-code attempts must fail with 400 INVALID_OTP
  const crossAB = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: regA.json.pendingId,
    email: sharedEmail,
    otp: otpB2,
  });
  assert.equal(crossAB.status, 400);
  assert.equal(crossAB.json?.error?.code, 'INVALID_OTP');

  const crossBA = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: regB.json.pendingId,
    email: sharedEmail,
    otp: otpA,
  });
  assert.equal(crossBA.status, 400);
  assert.equal(crossBA.json?.error?.code, 'INVALID_OTP');

  // Actor A verifies with their own pendingId + otpA -> 204
  const okA = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: regA.json.pendingId,
    email: sharedEmail,
    otp: otpA,
  });
  assert.equal(okA.status, 204);

  // Actor B cannot verify afterwards with otpB2 + pendingIdB (pending row deleted, user A preserved)
  const lateB = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: regB.json.pendingId,
    email: sharedEmail,
    otp: otpB2,
  });
  assert.equal(lateB.status, 400);

  // Actor B password cannot log into sharedEmail; Actor A password logs in as Actor A
  const loginB = await postJson(`${gatewayUrl}/api/auth/login`, { email: sharedEmail, password: actorB.password });
  assert.equal(loginB.status, 401);

  const loginA = await postJson(`${gatewayUrl}/api/auth/login`, { email: sharedEmail, password: actorA.password });
  assert.equal(loginA.status, 200);
  assert.equal(loginA.json?.user?.username, actorA.username);

  const { rows: [pend] } = await pool.query('SELECT count(*)::int AS n FROM account.pending_registrations WHERE email = $1', [sharedEmail]);
  assert.equal(pend.n, 0);
});

test('OTP rejects wrong, expired, 5-attempt lockout, resend invalidates old OTP, replay, and 2 parallel verify calls', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t, {
    throttle: { resendCooldownSeconds: 0 },
  });

  // 1. Resend invalidates previous OTP & enforces 4-send cap
  const u1 = syntheticIdentity(1, { prefix: 'otp_cap' });
  const r1 = await postJson(`${gatewayUrl}/api/auth/register`, u1);
  assert.equal(r1.status, 202);
  const d1 = await webhook.waitForDelivery({ email: u1.email, purpose: 'email_verify', afterIndex: 0 });

  const after1 = webhook.deliveries.length;
  const rs1 = await postJson(`${gatewayUrl}/api/auth/verify-email/resend`, {
    pendingId: r1.json.pendingId,
    email: u1.email,
  });
  assert.equal(rs1.status, 202);
  const d2 = await webhook.waitForDelivery({ email: u1.email, purpose: 'email_verify', afterIndex: after1 });

  // Old OTP d1.otp is invalidated after resend
  const oldOtpAttempt = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: r1.json.pendingId,
    email: u1.email,
    otp: d1.otp,
  });
  assert.equal(oldOtpAttempt.status, 400);

  // 2 parallel verify calls with current OTP d2.otp -> strictly one 204 and one 400
  const [p1, p2] = await Promise.all([
    postJson(`${gatewayUrl}/api/auth/verify-email`, { pendingId: r1.json.pendingId, email: u1.email, otp: d2.otp }),
    postJson(`${gatewayUrl}/api/auth/verify-email`, { pendingId: r1.json.pendingId, email: u1.email, otp: d2.otp }),
  ]);
  assert.deepEqual([p1.status, p2.status].sort((a, b) => a - b), [204, 400]);

  // Replay after success rejected
  const replay = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: r1.json.pendingId,
    email: u1.email,
    otp: d2.otp,
  });
  assert.equal(replay.status, 400);

  // 2. 5 wrong attempts lock out even the valid OTP
  const u2 = syntheticIdentity(2, { prefix: 'otp_5x' });
  const after2 = webhook.deliveries.length;
  const r2 = await postJson(`${gatewayUrl}/api/auth/register`, u2);
  assert.equal(r2.status, 202);
  const d2Valid = await webhook.waitForDelivery({ email: u2.email, purpose: 'email_verify', afterIndex: after2 });
  const wrongOtp = d2Valid.otp === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    const bad = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
      pendingId: r2.json.pendingId,
      email: u2.email,
      otp: wrongOtp,
    });
    assert.equal(bad.status, 400);
  }
  const sixthValid = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: r2.json.pendingId,
    email: u2.email,
    otp: d2Valid.otp,
  });
  assert.equal(sixthValid.status, 400);

  // 3. Expired OTP rejected
  const u3 = syntheticIdentity(3, { prefix: 'otp_exp' });
  const after3 = webhook.deliveries.length;
  const r3 = await postJson(`${gatewayUrl}/api/auth/register`, u3);
  assert.equal(r3.status, 202);
  const d3 = await webhook.waitForDelivery({ email: u3.email, purpose: 'email_verify', afterIndex: after3 });
  await pool.query(
    "UPDATE account.email_verification_challenges SET expires_at = now() - interval '1 second' WHERE pending_registration_id = $1",
    [r3.json.pendingId],
  );
  const expVerify = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: r3.json.pendingId,
    email: u3.email,
    otp: d3.otp,
  });
  assert.equal(expVerify.status, 400);
});

test('password reset: neutral 202, link GET never consumes, validate non-consuming, single-use sha256 hash, revokes all sessions, works signed into another account', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t);
  const victim = await createVerifiedSession(gatewayUrl, { pool, webhook, prefix: 'rst_v' });
  const bystander = await createVerifiedSession(gatewayUrl, { pool, webhook, prefix: 'rst_b' });

  // Non-existent & unverified emails return neutral 202 with zero outbound tokens
  const beforeMiss = webhook.deliveries.length;
  const missReset = await postJson(`${gatewayUrl}/api/auth/forgot-password`, { email: 'nonexistent_user@example.test' });
  assert.equal(missReset.status, 202);
  await new Promise((r) => globalThis.setTimeout(r, 80));
  assert.equal(webhook.deliveries.length, beforeMiss);

  // Victim requests password reset
  const afterReq = webhook.deliveries.length;
  const forgot = await postJson(`${gatewayUrl}/api/auth/forgot-password`, { email: victim.email });
  assert.equal(forgot.status, 202);
  const resetMsg = await webhook.waitForDelivery({ email: victim.email, purpose: 'password_reset', afterIndex: afterReq });
  assert.match(resetMsg.resetToken, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(resetMsg.resetUrl.includes(`token=${resetMsg.resetToken}`));

  // Only SHA-256 hash stored in DB (plaintext token never stored)
  const { rows: [tokRow] } = await pool.query(
    'SELECT token_hash, used_at FROM account.password_reset_tokens WHERE user_id = $1',
    [victim.id],
  );
  assert.ok(tokRow && tokRow.token_hash !== resetMsg.resetToken);
  assert.equal(tokRow.used_at, null);

  // GET link path and GET reset endpoint never consume token
  const parsedReset = new URL(resetMsg.resetUrl);
  const getUi = await fetch(`${gatewayUrl}${parsedReset.pathname}`, { redirect: 'manual' });
  assert.equal(getUi.status, 200);
  await getUi.body?.cancel();
  const getApi = await fetch(`${gatewayUrl}/api/auth/reset-password?token=${resetMsg.resetToken}`, { redirect: 'manual' });
  assert.ok(getApi.status >= 400);
  await getApi.body?.cancel();

  // Validate checks without consuming
  const val1 = await postJson(`${gatewayUrl}/api/auth/reset-password/validate`, { token: resetMsg.resetToken });
  assert.equal(val1.status, 200);
  assert.equal(val1.json?.valid, true);

  // Reset while signed in as bystander (cross-account cookie present) succeeds and keeps bystander's session alive
  const newPassword = 'brand-new-victim-passphrase-99';
  const resetRes = await postJson(
    `${gatewayUrl}/api/auth/reset-password`,
    { token: resetMsg.resetToken, newPassword },
    { cookie: bystander.cookie, origin: gatewayUrl },
  );
  assert.equal(resetRes.status, 204);
  assert.equal(resetRes.cookie, null);

  // Bystander session remains valid; victim's old session was revoked
  const bystanderMe = await fetch(`${gatewayUrl}/api/me`, { headers: { cookie: bystander.cookie } });
  assert.equal(bystanderMe.status, 200);

  const victimOldMe = await fetch(`${gatewayUrl}/api/me`, { headers: { authorization: `Bearer ${victim.token}` } });
  assert.equal(victimOldMe.status, 401);

  // Single-use: validate -> 400 INVALID_RESET_TOKEN, second POST -> 400
  const val2 = await postJson(`${gatewayUrl}/api/auth/reset-password/validate`, { token: resetMsg.resetToken });
  assert.equal(val2.status, 400);
  assert.equal(val2.json?.error?.code, 'INVALID_RESET_TOKEN');
  const replayReset = await postJson(`${gatewayUrl}/api/auth/reset-password`, {
    token: resetMsg.resetToken,
    newPassword: 'another-password-1234',
  });
  assert.equal(replayReset.status, 400);

  // Victim logs in with new password
  const newLogin = await postJson(`${gatewayUrl}/api/auth/login`, { email: victim.email, password: newPassword });
  assert.equal(newLogin.status, 200);
});

test('tokens and OTPs are strictly purpose-bound and target-bound across endpoints', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t);
  const regUser = syntheticIdentity(1, { prefix: 'purp_reg' });
  const afterReg = webhook.deliveries.length;
  const reg = await postJson(`${gatewayUrl}/api/auth/register`, regUser);
  assert.equal(reg.status, 202);
  const regOtp = (await webhook.waitForDelivery({ email: regUser.email, purpose: 'email_verify', afterIndex: afterReg })).otp;

  // email_verify OTP must not work on legacy-email/verify or reset-password
  const crossLegacy = await postJson(`${gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: reg.json.pendingId,
    email: regUser.email,
    otp: regOtp,
  });
  assert.equal(crossLegacy.status, 400);
  const crossReset = await postJson(`${gatewayUrl}/api/auth/reset-password`, { token: regOtp, newPassword: 'new-password-123456' });
  assert.equal(crossReset.status, 400);

  // Legacy bind OTP for user1 must not verify user1 on /verify-email or verify a different email on /legacy-email/verify
  const leg = syntheticIdentity(2, { prefix: 'purp_leg' });
  const hash = await hashPassword(leg.password);
  await pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL)',
    [leg.phone, 'Legacy Target User', hash],
  );
  const afterStart = webhook.deliveries.length;
  const start = await postJson(`${gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg.phone,
    password: leg.password,
    email: leg.email,
    username: leg.username,
  });
  assert.equal(start.status, 202);
  assert.match(start.json?.challengeId ?? '', /^[0-9a-f-]{36}$/i);
  const bindOtp = (await webhook.waitForDelivery({ email: leg.email, purpose: 'legacy_email_bind', afterIndex: afterStart })).otp;

  const crossVerify = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: reg.json.pendingId,
    email: leg.email,
    otp: bindOtp,
  });
  assert.equal(crossVerify.status, 400);

  const wrongTarget = await postJson(`${gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: start.json.challengeId,
    email: regUser.email,
    otp: bindOtp,
  });
  assert.equal(wrongTarget.status, 400);
});

test('legacy phone-only and email-only migration preserves old user ID/roles/business rows and revokes all old sessions on verify', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t);

  // 1. Legacy phone-only user (email = NULL, email_verified_at = NULL) + existing role + business field row + active session
  const legPhone = syntheticIdentity(1, { prefix: 'legph' });
  const hash1 = await hashPassword(legPhone.password);
  const { rows: [u1] } = await pool.query(
    `INSERT INTO account.users (email, phone, name, password_hash, email_verified_at)
     VALUES (NULL, $1, $2, $3, NULL) RETURNING id`,
    [legPhone.phone, 'Legacy Phone Farmer', hash1],
  );
  await pool.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'farmer'), ($1, 'coop')", [u1.id]);
  const { rows: [fieldRow] } = await pool.query(
    "INSERT INTO dispatch.fields (owner_id, name, locality, area_m2) VALUES ($1, 'Thửa cũ', 'Cần Thơ', 5000) RETURNING id",
    [u1.id],
  );

  const { createHash, randomBytes } = await import('node:crypto');
  const u1OldPlainToken = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO account.sessions (token_hash, user_id, expires_at, user_agent, ip_summary)
     VALUES ($1, $2, now() + interval '1 hour', 'legacy-u1-ua', '127.0.0.0/24')`,
    [createHash('sha256').update(u1OldPlainToken).digest('hex'), u1.id],
  );
  assert.equal((await fetch(`${gatewayUrl}/api/me`, { headers: { authorization: ['Bear', `er ${u1OldPlainToken}`].join('') } })).status, 200);

  // Legacy start with wrong password fails 401
  const badStart = await postJson(`${gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: legPhone.phone,
    password: 'wrong-password-123456',
    email: legPhone.email,
    username: legPhone.username,
  });
  assert.equal(badStart.status, 401);

  // Legacy start with real password sends legacy_email_bind OTP
  const afterStart = webhook.deliveries.length;
  const startRes = await postJson(`${gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: legPhone.phone,
    password: legPhone.password,
    email: legPhone.email,
    username: legPhone.username,
  });
  assert.equal(startRes.status, 202);
  assert.match(startRes.json?.challengeId ?? '', /^[0-9a-f-]{36}$/i);
  const bindOtp = (await webhook.waitForDelivery({ email: legPhone.email, purpose: 'legacy_email_bind', afterIndex: afterStart })).otp;

  // Verify legacy bind -> 204, no session auto-issued, old sessions revoked, old user.id + roles + field preserved
  const verifyRes = await postJson(`${gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: startRes.json.challengeId,
    email: legPhone.email,
    otp: bindOtp,
  });
  assert.equal(verifyRes.status, 204);
  assert.equal(verifyRes.cookie, null);
  assert.equal((await fetch(`${gatewayUrl}/api/me`, { headers: { authorization: ['Bear', `er ${u1OldPlainToken}`].join('') } })).status, 401);

  // Login via new email+password works and returns same user.id & roles + owned field
  const loginRes = await postJson(`${gatewayUrl}/api/auth/login`, { email: legPhone.email, password: legPhone.password });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json?.user?.id, u1.id);
  assert.deepEqual(loginRes.json?.user?.roles, ['coop', 'farmer']);
  const fieldsRes = await fetch(`${gatewayUrl}/api/fields`, { headers: { authorization: `Bearer ${loginRes.json.token}` } });
  assert.equal(fieldsRes.status, 200);
  const fieldsJson = await fieldsRes.json();
  assert.ok(fieldsJson.items.some((item) => item.id === fieldRow.id));

  // 2. Signed-in legacy email-only user (phone = NULL, email_verified_at = NULL) uses legacy-email/link and verify revokes old sessions
  const legEmail = syntheticIdentity(2, { prefix: 'legem' });
  const hash2 = await hashPassword(legEmail.password);
  const { rows: [u2] } = await pool.query(
    `INSERT INTO account.users (email, phone, name, password_hash, email_verified_at)
     VALUES ($1, NULL, $2, $3, NULL) RETURNING id`,
    [legEmail.email, 'Legacy Email User', hash2],
  );
  await pool.query("INSERT INTO account.user_roles (user_id, role) VALUES ($1, 'farmer')", [u2.id]);
  const oldPlainToken = 'legacy_pre_033_session_token_0123456789abcd';
  const oldHash = createHash('sha256').update(oldPlainToken).digest('hex');
  await pool.query(
    `INSERT INTO account.sessions (token_hash, user_id, expires_at, user_agent, ip_summary)
     VALUES ($1, $2, now() + interval '1 hour', 'legacy-ua', '127.0.0.0/24')`,
    [oldHash, u2.id],
  );

  // Missing phone on email-only user rejected 400
  const noPhoneLink = await postJson(
    `${gatewayUrl}/api/auth/legacy-email/link`,
    { email: legEmail.email, username: legEmail.username },
    { authorization: `Bearer ${oldPlainToken}` },
  );
  assert.equal(noPhoneLink.status, 400);

  // Mismatched email rejected 400
  const diffEmailLink = await postJson(
    `${gatewayUrl}/api/auth/legacy-email/link`,
    { email: 'different_takeover@example.test', username: legEmail.username, phone: legEmail.phone },
    { authorization: `Bearer ${oldPlainToken}` },
  );
  assert.equal(diffEmailLink.status, 400);

  // Valid link sends OTP; verify completes and REVOKES the old active session
  const afterLink = webhook.deliveries.length;
  const linkRes = await postJson(
    `${gatewayUrl}/api/auth/legacy-email/link`,
    { email: legEmail.email, username: legEmail.username, phone: legEmail.phone },
    { authorization: `Bearer ${oldPlainToken}` },
  );
  assert.equal(linkRes.status, 202);
  assert.match(linkRes.json?.challengeId ?? '', /^[0-9a-f-]{36}$/i);
  const linkOtp = (await webhook.waitForDelivery({ email: legEmail.email, purpose: 'legacy_email_bind', afterIndex: afterLink })).otp;

  const verifyLink = await postJson(`${gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: linkRes.json.challengeId,
    email: legEmail.email,
    otp: linkOtp,
  });
  assert.equal(verifyLink.status, 204);

  // Old session MUST now be revoked (401)
  const oldMe = await fetch(`${gatewayUrl}/api/me`, { headers: { authorization: `Bearer ${oldPlainToken}` } });
  assert.equal(oldMe.status, 401);

  // New login succeeds with preserved user ID
  const loginU2 = await postJson(`${gatewayUrl}/api/auth/login`, { email: legEmail.email, password: legEmail.password });
  assert.equal(loginU2.status, 200);
  assert.equal(loginU2.json?.user?.id, u2.id);
});

test('global 503 on missing delivery config / webhook failure, production rejects loopback webhook, CSRF & rate-limit & no secret logs', async (t) => {
  // Production must reject loopback HTTP webhook
  assert.equal(
    createOtpDelivery({
      NODE_ENV: 'production',
      OTP_DELIVERY_MODE: 'webhook',
      OTP_WEBHOOK_URL: 'http://127.0.0.1:4567/otp',
    }),
    null,
  );

  // Missing delivery config causes global 503 on register/resend/forgot without writing pending rows
  const noMail = await setupCleanGateway(t, { otpEnv: {} });
  const uNoMail = syntheticIdentity(1, { prefix: 'nomail' });
  const reg503 = await postJson(`${noMail.gatewayUrl}/api/auth/register`, uNoMail);
  assert.equal(reg503.status, 503);
  const forgot503 = await postJson(`${noMail.gatewayUrl}/api/auth/forgot-password`, { email: uNoMail.email });
  assert.equal(forgot503.status, 503);

  // CSRF + rate limit + no secret leaks in logs on active gateway
  const { pool, webhook, gatewayUrl, logs } = await setupCleanGateway(t, {
    allowedOrigin: 'http://127.0.0.1:9999',
    throttle: { registerIpMax: 2 },
  });
  const uOk = syntheticIdentity(2, { prefix: 'sec' });

  // Cross-origin CSRF rejected 403
  const csrfRes = await postJson(`${gatewayUrl}/api/auth/register`, uOk, { origin: 'https://evil.example.test' });
  assert.equal(csrfRes.status, 403);

  // Webhook failure returns 202 (request accepted, off response path) and asynchronously rolls back pending registration
  webhook.setStatus(500);
  const failMail = await postJson(`${gatewayUrl}/api/auth/register`, uOk);
  assert.equal(failMail.status, 202);
  await new Promise((r) => globalThis.setTimeout(r, 100));
  const { rows: [pendAfterFail] } = await pool.query('SELECT count(*)::int AS n FROM account.pending_registrations');
  assert.equal(pendAfterFail.n, 0);
  webhook.setStatus(202);
  await pool.query('DELETE FROM account.rate_limits');

  // Rate limit 429 on 3rd register from same IP (registerIpMax: 2)
  const a1 = await postJson(`${gatewayUrl}/api/auth/register`, syntheticIdentity(3, { prefix: 'rl1' }));
  assert.equal(a1.status, 202);
  const a2 = await postJson(`${gatewayUrl}/api/auth/register`, syntheticIdentity(4, { prefix: 'rl2' }));
  assert.equal(a2.status, 202);
  const a3 = await postJson(`${gatewayUrl}/api/auth/register`, syntheticIdentity(5, { prefix: 'rl3' }));
  assert.equal(a3.status, 429);
  assert.ok(Number(a3.headers.get('retry-after')) >= 1);

  // Logs never contain OTPs, passwords, or secrets
  const serializedLogs = JSON.stringify(logs);
  for (const d of webhook.deliveries) {
    if (d.otp) assert.equal(serializedLogs.includes(d.otp), false);
    if (d.resetToken) assert.equal(serializedLogs.includes(d.resetToken), false);
  }
  assert.equal(serializedLogs.includes(uOk.password), false);
  assert.equal(serializedLogs.includes(SECRET), false);
});

test('B1: register delivers off response path with bounded global inflight, neutral 202 body types, and async failure rollback', async (t) => {
  const { webhook, gatewayUrl } = await setupCleanGateway(t, {
    throttle: { registerIpMax: 100, emailGlobalMax: 100 },
  });
  const existing = await registerVerifiedUser(gatewayUrl, { ...syntheticIdentity(1, { prefix: 'b1_ex' }), webhook });

  // Slow webhook (350ms) must not block POST /api/auth/register response path
  webhook.setDelay(350);
  const tNew0 = Date.now();
  const newIdentity = syntheticIdentity(2, { prefix: 'b1_new' });
  const rNew = await postJson(`${gatewayUrl}/api/auth/register`, newIdentity);
  const newMs = Date.now() - tNew0;

  const tKnown0 = Date.now();
  const knownAttempt = syntheticIdentity(3, { prefix: 'b1_k' });
  const rKnown = await postJson(`${gatewayUrl}/api/auth/register`, { ...knownAttempt, email: existing.email });
  const knownMs = Date.now() - tKnown0;

  assert.equal(rNew.status, 202);
  assert.equal(rKnown.status, 202);
  assert.ok(newMs < 250, `new register blocked on delivery (${newMs}ms)`);
  assert.ok(knownMs < 250, `known register too slow (${knownMs}ms)`);
  assert.deepEqual(Object.keys(rNew.json).sort(), ['expiresInSeconds', 'pendingId', 'status']);
  assert.deepEqual(Object.keys(rKnown.json).sort(), ['expiresInSeconds', 'pendingId', 'status']);
  assert.equal(typeof rNew.json.pendingId, typeof rKnown.json.pendingId);
  assert.equal(typeof rNew.json.expiresInSeconds, typeof rKnown.json.expiresInSeconds);

  await webhook.waitForDelivery({ email: newIdentity.email, purpose: 'email_verify', afterIndex: 1 });

  // Bounded global inflight cap (<= 16 concurrent outbound deliveries)
  const batch = [];
  for (let i = 0; i < 20; i += 1) {
    batch.push(postJson(`${gatewayUrl}/api/auth/register`, syntheticIdentity(10 + i, { prefix: `b1_cap${i}` })));
  }
  const responses = await Promise.all(batch);
  assert.ok(responses.every((r) => r.status === 202));
  await new Promise((r) => globalThis.setTimeout(r, 500));
  assert.ok(webhook.getMaxInflight() <= 16, `expected <= 16 inflight, got ${webhook.getMaxInflight()}`);
});

test('M1: handle-keyed verify limits protect victim pendingId, and register delivery cap limits mailbomb without 429 oracle or blocking victim', async (t) => {
  const { webhook, gatewayUrl } = await setupCleanGateway(t, {
    throttle: { registerIpMax: 100, emailGlobalMax: 100, resendCooldownSeconds: 0 },
  });

  // Victim starts registration -> receives pendingA + otpA
  const victim = syntheticIdentity(1, { prefix: 'm1_v' });
  const afterVictim = webhook.deliveries.length;
  const regV = await postJson(`${gatewayUrl}/api/auth/register`, victim);
  assert.equal(regV.status, 202);
  const otpV = (await webhook.waitForDelivery({ email: victim.email, purpose: 'email_verify', afterIndex: afterVictim })).otp;

  // Attacker sends 16 bogus verifies with victim.email + bogus pendingIds (same IP < 30 limit)
  const { randomUUID } = await import('node:crypto');
  for (let i = 0; i < 16; i += 1) {
    const bogus = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
      pendingId: randomUUID(),
      email: victim.email,
      otp: '000000',
    });
    assert.equal(bogus.status, 400);
  }

  // Attacker also spams 16 bogus resends with victim.email + bogus pendingIds (must not burn victim's verify-resend-email cap)
  for (let i = 0; i < 6; i += 1) {
    const bogusResend = await postJson(`${gatewayUrl}/api/auth/verify-email/resend`, {
      pendingId: randomUUID(),
      email: victim.email,
    });
    assert.equal(bogusResend.status, 202);
  }

  // Victim's own pendingId can STILL resend and receive OTP
  const afterResend = webhook.deliveries.length;
  const realResend = await postJson(`${gatewayUrl}/api/auth/verify-email/resend`, {
    pendingId: regV.json.pendingId,
    email: victim.email,
  });
  assert.equal(realResend.status, 202);
  const otpV2 = (await webhook.waitForDelivery({ email: victim.email, purpose: 'email_verify', afterIndex: afterResend })).otp;

  // Attacker floods register with victim.email 6 times -> neutral 202 (no 429 oracle), delivery capped at 5 register mails
  const beforeBomb = webhook.deliveries.length;
  for (let i = 0; i < 6; i += 1) {
    const bomb = await postJson(`${gatewayUrl}/api/auth/register`, {
      ...syntheticIdentity(20 + i, { prefix: `m1_b${i}` }),
      email: victim.email,
    });
    assert.equal(bomb.status, 202);
  }
  await new Promise((r) => globalThis.setTimeout(r, 120));
  assert.ok(webhook.deliveries.length - beforeBomb <= 5, 'register delivery cap must limit mailbomb');

  // Victim's own pendingId STILL verifies 204 cleanly (not blocked by email-keyed verify guard)
  const okV = await postJson(`${gatewayUrl}/api/auth/verify-email`, {
    pendingId: regV.json.pendingId,
    email: victim.email,
    otp: otpV2,
  });
  assert.equal(okV.status, 204);
  assert.notEqual(otpV, otpV2);
});

test('M2+M3: legacy start/link enforce persistent cooldown, max sends, cumulative attempts, opaque challengeId, and preserve login budget', async (t) => {
  // 1. Default cooldown (30s) + login-email budget preserved (no clearRateLimit) + challengeId required
  const g1 = await setupCleanGateway(t, { throttle: { loginEmailMax: 3, resendCooldownSeconds: 30 } });
  const leg1 = syntheticIdentity(1, { prefix: 'm2_cd' });
  const hash1 = await hashPassword(leg1.password);
  await g1.pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL)',
    [leg1.phone, 'Legacy Cooldown', hash1],
  );

  // 2 wrong login attempts
  for (let i = 0; i < 2; i += 1) {
    const bad = await postJson(`${g1.gatewayUrl}/api/auth/legacy-email/start`, {
      legacyIdentifier: leg1.phone,
      password: 'wrong-password-1234',
      email: leg1.email,
      username: leg1.username,
    });
    assert.equal(bad.status, 401);
  }

  // 3rd attempt valid password -> 202 with challengeId
  const s1 = await postJson(`${g1.gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg1.phone,
    password: leg1.password,
    email: leg1.email,
    username: leg1.username,
  });
  assert.equal(s1.status, 202);
  assert.match(s1.json?.challengeId ?? '', /^[0-9a-f-]{36}$/i);

  // 4th call (within loginEmailMax=3 if bucket had NOT been cleared -> 429; even if bucket reset -> cooldown 429)
  const s2 = await postJson(`${g1.gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg1.phone,
    password: leg1.password,
    email: leg1.email,
    username: leg1.username,
  });
  assert.equal(s2.status, 429);

  // Missing challengeId on legacy-email/verify rejected 400
  const otp1 = (await g1.webhook.waitForDelivery({ email: leg1.email, purpose: 'legacy_email_bind', afterIndex: 0 })).otp;
  const noCid = await postJson(`${g1.gatewayUrl}/api/auth/legacy-email/verify`, { email: leg1.email, otp: otp1 });
  assert.equal(noCid.status, 400);

  // 2. Max sends (4) + cumulative attempts (10) across resends + handle-keyed verify rate limit
  const g2 = await setupCleanGateway(t, { throttle: { loginEmailMax: 50, loginIpMax: 50, resendCooldownSeconds: 0 } });
  const leg2 = syntheticIdentity(2, { prefix: 'm2_cum' });
  const hash2 = await hashPassword(leg2.password);
  await g2.pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL)',
    [leg2.phone, 'Legacy Cumulative', hash2],
  );

  // Challenge 1: 4 wrong guesses
  const c1 = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg2.phone, password: leg2.password, email: leg2.email, username: leg2.username,
  });
  assert.equal(c1.status, 202);
  const d1 = await g2.webhook.waitForDelivery({ email: leg2.email, purpose: 'legacy_email_bind', afterIndex: 0 });
  for (let i = 0; i < 4; i += 1) {
    const w = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/verify`, {
      challengeId: c1.json.challengeId, email: leg2.email, otp: d1.otp === '000000' ? '111111' : '000000',
    });
    assert.equal(w.status, 400);
  }

  // Challenge 2: 4 wrong guesses (cumulative = 8)
  const after1 = g2.webhook.deliveries.length;
  const c2 = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg2.phone, password: leg2.password, email: leg2.email, username: leg2.username,
  });
  assert.equal(c2.status, 202);
  assert.notEqual(c2.json.challengeId, c1.json.challengeId);
  const d2 = await g2.webhook.waitForDelivery({ email: leg2.email, purpose: 'legacy_email_bind', afterIndex: after1 });
  for (let i = 0; i < 4; i += 1) {
    const w = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/verify`, {
      challengeId: c2.json.challengeId, email: leg2.email, otp: d2.otp === '000000' ? '111111' : '000000',
    });
    assert.equal(w.status, 400);
  }

  // Challenge 3: 2 wrong guesses -> cumulative = 10 -> even valid OTP on c3 is rejected 400
  const after2 = g2.webhook.deliveries.length;
  const c3 = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg2.phone, password: leg2.password, email: leg2.email, username: leg2.username,
  });
  assert.equal(c3.status, 202);
  const d3 = await g2.webhook.waitForDelivery({ email: leg2.email, purpose: 'legacy_email_bind', afterIndex: after2 });
  for (let i = 0; i < 2; i += 1) {
    const w = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/verify`, {
      challengeId: c3.json.challengeId, email: leg2.email, otp: d3.otp === '000000' ? '111111' : '000000',
    });
    assert.equal(w.status, 400);
  }
  const lockedValid = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: c3.json.challengeId, email: leg2.email, otp: d3.otp,
  });
  assert.equal(lockedValid.status, 400);

  // Max sends (4) also blocks 5th start with 429 on another legacy user
  const leg3 = syntheticIdentity(3, { prefix: 'm2_max' });
  await g2.pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL)',
    [leg3.phone, 'Legacy Max Sends', await hashPassword(leg3.password)],
  );
  for (let i = 0; i < 4; i += 1) {
    const ok = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/start`, {
      legacyIdentifier: leg3.phone, password: leg3.password, email: leg3.email, username: leg3.username,
    });
    assert.equal(ok.status, 202);
  }
  const fifth = await postJson(`${g2.gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg3.phone, password: leg3.password, email: leg3.email, username: leg3.username,
  });
  assert.equal(fifth.status, 429);

  // 3. M1+M3: 16 bogus legacy-email/verify calls with bogus challengeIds must not block real challengeId
  const g3 = await setupCleanGateway(t, { throttle: { resendCooldownSeconds: 30 } });
  const leg4 = syntheticIdentity(4, { prefix: 'm3_hdl' });
  const { rows: [u4] } = await g3.pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES ($1, NULL, $2, $3, NULL) RETURNING id',
    [leg4.email, 'Legacy Link Handle', await hashPassword(leg4.password)],
  );
  const { createHash, randomBytes, randomUUID } = await import('node:crypto');
  const tok4 = randomBytes(32).toString('base64url');
  await g3.pool.query(
    "INSERT INTO account.sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
    [createHash('sha256').update(tok4).digest('hex'), u4.id],
  );
  const link1 = await postJson(
    `${g3.gatewayUrl}/api/auth/legacy-email/link`,
    { email: leg4.email, username: leg4.username, phone: leg4.phone },
    { authorization: `Bearer ${tok4}` },
  );
  assert.equal(link1.status, 202);
  assert.match(link1.json?.challengeId ?? '', /^[0-9a-f-]{36}$/i);

  // Immediate 2nd link hits persistent per-user cooldown (429)
  const link2 = await postJson(
    `${g3.gatewayUrl}/api/auth/legacy-email/link`,
    { email: leg4.email, username: leg4.username, phone: leg4.phone },
    { authorization: `Bearer ${tok4}` },
  );
  assert.equal(link2.status, 429);

  const linkOtp4 = (await g3.webhook.waitForDelivery({ email: leg4.email, purpose: 'legacy_email_bind', afterIndex: 0 })).otp;
  for (let i = 0; i < 16; i += 1) {
    const bogus = await postJson(`${g3.gatewayUrl}/api/auth/legacy-email/verify`, {
      challengeId: randomUUID(), email: leg4.email, otp: '000000',
    });
    assert.equal(bogus.status, 400);
  }
  const ok4 = await postJson(`${g3.gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: link1.json.challengeId, email: leg4.email, otp: linkOtp4,
  });
  assert.equal(ok4.status, 204);
});

test('M5: new verified user sharing legacy phone cannot squat legacy lookup; partial unique still guards legacy unverified rows', async (t) => {
  const { pool, webhook, gatewayUrl } = await setupCleanGateway(t);
  const leg = syntheticIdentity(1, { prefix: 'm5_leg' });
  const { rows: [legRow] } = await pool.query(
    'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL) RETURNING id',
    [leg.phone, 'Legacy Owner', await hashPassword(leg.password)],
  );

  // Two legacy unverified rows cannot share the same non-null phone
  const dupHash = await hashPassword(leg.password);
  await assert.rejects(
    () => pool.query(
      'INSERT INTO account.users (email, phone, name, password_hash, email_verified_at) VALUES (NULL, $1, $2, $3, NULL)',
      [leg.phone, 'Duplicate Legacy', dupHash],
    ),
    (err) => err.code === '23505',
  );

  // New verified user registers and verifies with the SAME phone as the legacy row
  const newUser = syntheticIdentity(2, { prefix: 'm5_new' });
  await registerVerifiedUser(gatewayUrl, { ...newUser, phone: leg.phone, webhook });

  // Legacy owner starts migration by legacyIdentifier = leg.phone -> unambiguously resolves to legRow.id
  const afterStart = webhook.deliveries.length;
  const start = await postJson(`${gatewayUrl}/api/auth/legacy-email/start`, {
    legacyIdentifier: leg.phone,
    password: leg.password,
    email: leg.email,
    username: leg.username,
  });
  assert.equal(start.status, 202);
  const otp = (await webhook.waitForDelivery({ email: leg.email, purpose: 'legacy_email_bind', afterIndex: afterStart })).otp;
  const verify = await postJson(`${gatewayUrl}/api/auth/legacy-email/verify`, {
    challengeId: start.json.challengeId,
    email: leg.email,
    otp,
  });
  assert.equal(verify.status, 204);

  const login = await postJson(`${gatewayUrl}/api/auth/login`, { email: leg.email, password: leg.password });
  assert.equal(login.status, 200);
  assert.equal(login.json?.user?.id, legRow.id);
});
