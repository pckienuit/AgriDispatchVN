import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers';
import express from 'express';
import { rejectNullBytes } from './reject-null-bytes.js';
import {
  deriveClientIdentityKey,
  normalizeIp,
  verifyClientIdentity,
} from './client-identity.js';
import { createRequestContext } from './observability.js';
import { securityHeaders } from './security-headers.js';
import { hashPassword, verifyPassword } from './auth/password.js';
import {
  buildResetUrl,
  createOtpDelivery,
  EMAIL_OTP_FORMAT,
  EMAIL_OTP_TTL_SECONDS,
  generateEmailOtp,
  generateResetToken,
  OTP_MAX_ATTEMPTS,
  parsePublicAppOrigin,
  RESET_TOKEN_FORMAT,
  RESET_TTL_SECONDS,
} from './auth-otp.js';
import { cookieOptions, crossOriginWrite, requestToken, SESSION_COOKIE, SESSION_ID, SESSION_TOKEN } from './auth/session-cookie.js';
import { createRoleRequestRouter } from './role-requests.js';
import {
  clearRateLimit,
  createSession,
  createUser,
  digest,
  findSession,
  findUserByIdentifier,
  hitRateLimit,
  listSessions,
  prepareVerifiedPasswordReset,
  pruneSessions,
  replacePassword,
  revokeOwnedSession,
  revokeSession,
  tryResetByToken,
  validateResetToken,
  withTransaction,
} from './auth/store.js';

export const DEFAULT_SESSION_TTL_SECONDS = 28800;
const DEFAULT_THROTTLE = {
  windowSeconds: 900,
  loginEmailMax: 5,
  loginIpMax: 30,
  registerIpMax: 10,
  registerMailboxMax: 20,
  resendCooldownSeconds: 30,
  emailGlobalMax: 200,
};
const THROTTLE_BOUNDS = {
  windowSeconds: [1, 86400],
  loginEmailMax: [1, 1000],
  loginIpMax: [1, 1000],
  registerIpMax: [1, 1000],
  registerMailboxMax: [1, 1000],
  resendCooldownSeconds: [0, 3600],
  emailGlobalMax: [1, 10000],
};
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/;
// Vietnamese mobile numbers in national format. Prefixes 03, 05, 07, 08, 09 per current numbering plan.
const PHONE = /^0[35789][0-9]{8}$/;
const USERNAME = /^[a-z0-9_]{3,30}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const PUBLIC_CSRF_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/verify-email',
  '/api/auth/verify-email/resend',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/reset-password/validate',
  '/api/auth/legacy-email/start',
  '/api/auth/legacy-email/verify',
]);

// Validates the service options once; shared with account-server so both entry points enforce the same rules.
export function checkAccountOptions({
  internalServiceToken,
  sessionTtlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  throttle = {},
  requireSignedClientIdentity = false,
} = {}) {
  if (typeof internalServiceToken !== 'string' || internalServiceToken.length < 32 || /\s/.test(internalServiceToken)) {
    throw new Error('INTERNAL_SERVICE_TOKEN must be at least 32 characters without whitespace');
  }
  if (!Number.isInteger(sessionTtlSeconds) || sessionTtlSeconds < 60 || sessionTtlSeconds > 86400) {
    throw new Error('SESSION_TTL_SECONDS must be an integer between 60 and 86400');
  }
  if (typeof requireSignedClientIdentity !== 'boolean') {
    throw new Error('requireSignedClientIdentity must be a boolean');
  }
  const merged = { ...DEFAULT_THROTTLE, ...throttle };
  for (const [key, [min, max]] of Object.entries(THROTTLE_BOUNDS)) {
    if (!Number.isInteger(merged[key]) || merged[key] < min || merged[key] > max) {
      throw new Error(`${key} must be an integer between ${min} and ${max}`);
    }
  }
  return { internalServiceToken, sessionTtlSeconds, throttle: merged, requireSignedClientIdentity };
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const bad = () => new HttpError(400, 'INVALID_REQUEST');
const unauthorized = () => new HttpError(401, 'UNAUTHORIZED');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireExactFields(body, required, optional = []) {
  if (!isPlainObject(body)) throw bad();
  const keys = Object.keys(body);
  const allowed = new Set([...required, ...optional]);
  if (required.some((field) => !Object.hasOwn(body, field))) throw bad();
  if (keys.some((key) => !allowed.has(key))) throw bad();
}

function normalizeEmail(value) {
  if (typeof value !== 'string') throw bad();
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) throw bad();
  return email;
}

function normalizeUsername(value) {
  if (typeof value !== 'string') throw bad();
  const username = value.trim().toLowerCase();
  if (!USERNAME.test(username)) throw bad();
  return username;
}

// Accepts "0901 234 567", "090.123.4567", "+84 901234567" and stores "0901234567".
export function normalizePhone(value) {
  if (typeof value !== 'string' || value.length > 32) throw bad();
  let phone = value.trim().replace(/[\s.-]/g, '');
  if (phone.startsWith('+84')) phone = '0' + phone.slice(3);
  else if (phone.startsWith('84') && phone.length === 11) phone = '0' + phone.slice(2);
  if (!PHONE.test(phone)) throw bad();
  return phone;
}

function normalizeLegacyIdentifier(value) {
  if (typeof value !== 'string') throw bad();
  if (value.includes('@')) {
    const email = normalizeEmail(value);
    return { value: email, accountKey: email, lookup: { email } };
  }
  const phone = normalizePhone(value);
  return { value: phone, accountKey: `phone:${phone}`, lookup: { phone } };
}

function normalizeName(value) {
  if (typeof value !== 'string') throw bad();
  const name = value.trim();
  if ([...name].length < 1 || [...name].length > 120 || /\p{Cc}/u.test(name)) throw bad();
  return name;
}

function normalizeUuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw bad();
  return value.toLowerCase();
}

function passwordWithinBytes(value, minBytes) {
  if (typeof value !== 'string') throw bad();
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes < minBytes || bytes > 128) throw bad();
  return value;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username ?? null,
    email: user.email ?? null,
    emailVerified: Boolean(user.emailVerifiedAt),
    phone: user.phone ?? null,
    name: user.name,
    roles: user.roles,
  };
}

function deriveChallengeKey(otpEnv, internalServiceToken) {
  const custom = otpEnv?.AUTH_CHALLENGE_SECRET;
  if (custom !== undefined) {
    if (typeof custom !== 'string' || custom.length < 32 || /\s/.test(custom)) {
      throw new Error('AUTH_CHALLENGE_SECRET must be at least 32 characters without whitespace');
    }
    return createHmac('sha256', custom).update('agridispatch-email-challenge-v1').digest();
  }
  return createHmac('sha256', internalServiceToken).update('agridispatch-email-challenge-v1').digest();
}

function challengeHmac(key, { purpose, targetId, email, nonce, otp }) {
  return createHmac('sha256', key)
    .update(`${purpose}\u0000${targetId}\u0000${email}\u0000${nonce}\u0000${otp}`)
    .digest('hex');
}

function sendError(res, error) {
  if (error.status === 429) res.set('Retry-After', String(error.retryAfter));
  res.status(error.status).json({ error: { code: error.code } });
}

export function createAccountApp({ pool, buildSha = 'development', log, otpEnv = process.env, allowedOrigin = null, ...options }) {
  const { internalServiceToken, sessionTtlSeconds, throttle, requireSignedClientIdentity } = checkAccountOptions(options);
  const serviceDigest = createHash('sha256').update(internalServiceToken).digest();
  const clientIdentityKey = deriveClientIdentityKey(internalServiceToken);
  const challengeKey = deriveChallengeKey(otpEnv, internalServiceToken);
  const deliverOtp = createOtpDelivery(otpEnv);
  const publicAppOrigin = parsePublicAppOrigin(otpEnv);
  // ponytail: bounded in-process delivery; restart can drop a pending message. Use a durable queue if delivery must survive restart.
  const MAX_PENDING_DELIVERIES = 16;
  let pendingDeliveries = 0;
  function reserveDeliverySlot() {
    if (pendingDeliveries >= MAX_PENDING_DELIVERIES) return false;
    pendingDeliveries += 1;
    return true;
  }
  function enqueueOtpDelivery(task, onFailure, failureLabel, reserved = false) {
    if (!reserved && !reserveDeliverySlot()) {
      if (onFailure) setImmediate(() => { void onFailure().catch(() => {}); });
      return false;
    }
    setImmediate(() => {
      void task()
        .catch(async () => {
          if (onFailure) await onFailure().catch(() => {});
          console.warn(failureLabel);
        })
        .finally(() => { pendingDeliveries -= 1; });
    });
    return true;
  }
  let dummyHash;
  // Unknown emails still pay one scrypt verification, so response time does not reveal account existence.
  const missingUserHash = () => {
    dummyHash ??= hashPassword(randomBytes(32).toString('base64url'));
    return dummyHash;
  };
  const allowed = (scope, value, max, db = pool) => hitRateLimit(db, scope, value, max, throttle.windowSeconds);
  const rateLimited = () => Object.assign(new HttpError(429, 'RATE_LIMITED'), { retryAfter: throttle.windowSeconds });
  const clientKey = (req) => req.verifiedClientIp ?? normalizeIp(req.socket.remoteAddress, { allowZone: true }) ?? 'unknown';
  const sessionToken = (req) => {
    const token = requestToken(req, BEARER);
    if (!token) throw unauthorized();
    return token;
  };
  const requireSession = async (db, req) => {
    const found = await findSession(db, sessionToken(req));
    if (!found) throw unauthorized();
    return found;
  };
  const issue = (client, req, user) => createSession(client, user.id, sessionTtlSeconds, {
    userAgent: [...(req.get('User-Agent') ?? '').replace(/\p{Cc}/gu, '')].slice(0, 160).join('') || null,
    ip: clientKey(req) === 'unknown' ? null : clientKey(req),
  });
  const setCookie = (req, res, token) => res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: sessionTtlSeconds * 1000 });
  const clearCookie = (req, res) => res.clearCookie(SESSION_COOKIE, cookieOptions(req));

  // Routes run inside this wrapper: expected HttpErrors keep their status; anything else is a dependency failure.
  const route = (handler) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof HttpError) return sendError(res, error);
      console.error('Account request failed', { name: error.name, code: error.code });
      return sendError(res, new HttpError(503, 'SERVICE_UNAVAILABLE'));
    }
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(createRequestContext({ serviceName: 'account-service', buildSha, log }));
  app.use(securityHeaders);
  app.use(express.json({ limit: '64kb' }));
  app.use(rejectNullBytes);
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    const identity = verifyClientIdentity(req, { key: clientIdentityKey });
    if ((identity.present && !identity.ok) || (!identity.present && requireSignedClientIdentity)) {
      res.set('Cache-Control', 'no-store');
      return sendError(res, new HttpError(400, 'INVALID_CLIENT_IDENTITY'));
    }
    if ((req.get('Authorization') === undefined || PUBLIC_CSRF_PATHS.has(req.path)) && crossOriginWrite(req, { allowedOrigin })) {
      res.set('Cache-Control', 'no-store');
      return sendError(res, new HttpError(403, 'CROSS_ORIGIN_REQUEST'));
    }
    req.verifiedClientIp = identity.ok ? identity.address : null;
    return next();
  });
  app.get('/health', (req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok' }));
  app.get('/ready', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await pool.query('SELECT 1 FROM account.users LIMIT 1');
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.post('/api/auth/register', route(async (req, res) => {
    requireExactFields(req.body, ['username', 'email', 'phone', 'password'], ['name']);
    const username = normalizeUsername(req.body.username);
    const email = normalizeEmail(req.body.email);
    const phone = normalizePhone(req.body.phone);
    const password = passwordWithinBytes(req.body.password, 12);
    const name = Object.hasOwn(req.body, 'name') ? normalizeName(req.body.name) : username;

    if (!deliverOtp) throw new HttpError(503, 'SERVICE_UNAVAILABLE');
    // Admission cap per caller IP returns 429; per-email and global outbound budgets are delivery caps (neutral 202 without send).
    if (!(await allowed('register-ip', clientKey(req), throttle.registerIpMax))) {
      throw rateLimited();
    }
    // Always hash before checking account existence so latency does not enumerate emails/phones.
    const passwordHash = await hashPassword(password);
    const created = await withTransaction(pool, async (client) => {
      await client.query('DELETE FROM account.pending_registrations WHERE expires_at <= now()');
      await client.query('DELETE FROM account.email_verification_challenges WHERE expires_at <= now()');
      const { rows: takenUsername } = await client.query('SELECT 1 FROM account.users WHERE username = $1', [username]);
      if (takenUsername[0]) throw new HttpError(409, 'CONFLICT');
      const { rows: existingPii } = await client.query('SELECT 1 FROM account.users WHERE email = $1', [email]);
      if (existingPii[0] || pendingDeliveries >= MAX_PENDING_DELIVERIES) {
        return { neutralOnly: true, pendingId: randomUUID() };
      }
      const emailSendAllowed = await allowed('register-email', JSON.stringify([email, clientKey(req)]), 5, client);
      const mailboxAllowed = emailSendAllowed && await allowed('email-verify-mailbox', email, throttle.registerMailboxMax, client);
      const globalAllowed = mailboxAllowed && await allowed('email-outbound-global', 'global', throttle.emailGlobalMax, client);
      if (!globalAllowed) {
        return { neutralOnly: true, pendingId: randomUUID() };
      }

      const { rows: [pending] } = await client.query(
        `INSERT INTO account.pending_registrations (email, username, phone, name, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [email, username, phone, name, passwordHash],
      );
      const otp = generateEmailOtp();
      const nonce = randomBytes(16).toString('hex');
      const otpHmac = challengeHmac(challengeKey, { purpose: 'email_verify', targetId: pending.id, email, nonce, otp });
      await client.query(
        `INSERT INTO account.email_verification_challenges (purpose, email, pending_registration_id, nonce, otp_hmac)
         VALUES ('email_verify', $1, $2, $3, $4)`,
        [email, pending.id, nonce, otpHmac],
      );
      return { neutralOnly: false, pendingId: pending.id, otp };
    });

    res.status(202).json({ status: 'pending', pendingId: created.pendingId, expiresInSeconds: EMAIL_OTP_TTL_SECONDS });
    if (!created.neutralOnly) {
      enqueueOtpDelivery(
        () => deliverOtp({ purpose: 'email_verify', email, otp: created.otp, expiresInSeconds: EMAIL_OTP_TTL_SECONDS }),
        () => pool.query('DELETE FROM account.pending_registrations WHERE id = $1', [created.pendingId]),
        'Verification email delivery failed',
      );
    }
  }));

  app.post('/api/auth/verify-email', route(async (req, res) => {
    requireExactFields(req.body, ['pendingId', 'email', 'otp']);
    const pendingId = normalizeUuid(req.body.pendingId);
    const email = normalizeEmail(req.body.email);
    const { otp } = req.body;
    if (typeof otp !== 'string' || !EMAIL_OTP_FORMAT.test(otp)) throw bad();

    if (!(await allowed('verify-email-ip', clientKey(req), 30)) ||
        !(await allowed('verify-email-pending', pendingId, 15))) {
      throw rateLimited();
    }

    const result = await withTransaction(pool, async (client) => {
      // Shared email lock orders pending verify against legacy bind (same email) and avoids the 40P01
      // cycle between the pending row lock and the users(email) unique index.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('email-auth:' || $1, 0))", [email]);
      const { rows: [pending] } = await client.query(
        `SELECT id, email, username, phone, name, password_hash, total_attempts,
                (expires_at > clock_timestamp()) AS alive
           FROM account.pending_registrations
          WHERE id = $1 AND email = $2
          FOR UPDATE`,
        [pendingId, email],
      );
      if (!pending) return 'invalid';
      const { rows: [challenge] } = await client.query(
        `SELECT id, nonce, otp_hmac, attempts, (expires_at > clock_timestamp()) AS alive
           FROM account.email_verification_challenges
          WHERE purpose = 'email_verify' AND pending_registration_id = $1 AND email = $2 AND used_at IS NULL
          FOR UPDATE`,
        [pendingId, email],
      );
      if (!challenge || !pending.alive || !challenge.alive || pending.total_attempts >= 10 || challenge.attempts >= OTP_MAX_ATTEMPTS) {
        return 'invalid';
      }
      await client.query('UPDATE account.pending_registrations SET total_attempts = total_attempts + 1 WHERE id = $1', [pendingId]);
      await client.query('UPDATE account.email_verification_challenges SET attempts = attempts + 1 WHERE id = $1', [challenge.id]);

      const expected = challengeHmac(challengeKey, { purpose: 'email_verify', targetId: pendingId, email, nonce: challenge.nonce, otp });
      if (!timingSafeEqual(Buffer.from(challenge.otp_hmac, 'hex'), Buffer.from(expected, 'hex'))) {
        return 'invalid';
      }

      const { rows: [usernameTaken] } = await client.query('SELECT 1 FROM account.users WHERE username = $1', [pending.username]);
      if (usernameTaken) throw new HttpError(409, 'CONFLICT');

      try {
        await createUser(client, {
          username: pending.username,
          email: pending.email,
          phone: pending.phone,
          name: pending.name,
          passwordHash: pending.password_hash,
          emailVerifiedAt: new Date(),
        });
      } catch (error) {
        if (error.code === '23505') {
          if (error.constraint === 'users_username_key') throw new HttpError(409, 'CONFLICT');
          return 'invalid';
        }
        throw error;
      }
      await client.query('UPDATE account.email_verification_challenges SET used_at = clock_timestamp() WHERE id = $1', [challenge.id]);
      await client.query('DELETE FROM account.pending_registrations WHERE email = $1', [email]);
      return 'ok';
    });

    if (result !== 'ok') throw new HttpError(400, 'INVALID_OTP');
    res.status(204).end();
  }));

  app.post('/api/auth/verify-email/resend', route(async (req, res) => {
    requireExactFields(req.body, ['pendingId', 'email']);
    const pendingId = normalizeUuid(req.body.pendingId);
    const email = normalizeEmail(req.body.email);
    if (!deliverOtp) throw new HttpError(503, 'SERVICE_UNAVAILABLE');
    if (!(await allowed('verify-resend-ip', clientKey(req), 15))) throw rateLimited();
    if (!reserveDeliverySlot()) {
      res.status(202).json({ status: 'pending', expiresInSeconds: EMAIL_OTP_TTL_SECONDS });
      return;
    }

    let issued;
    try {
      issued = await withTransaction(pool, async (client) => {
        const { rows: [eligible] } = await client.query(
          `SELECT p.id
             FROM account.pending_registrations p
            WHERE p.id = $1
              AND p.email = $2
              AND p.expires_at > clock_timestamp()
              AND p.send_count < 4
              AND p.last_sent_at <= clock_timestamp() - ($3::integer * interval '1 second')
              AND NOT EXISTS (SELECT 1 FROM account.users u WHERE u.email = $2)
            FOR UPDATE OF p`,
          [pendingId, email, throttle.resendCooldownSeconds],
        );
        if (!eligible) return null;
        const mailboxAllowed = await allowed('email-verify-mailbox', email, throttle.registerMailboxMax, client);
        const emailAllowed = mailboxAllowed && await allowed('verify-resend-email', email, 5, client);
        const globalAllowed = emailAllowed && await allowed('email-outbound-global', 'global', throttle.emailGlobalMax, client);
        if (!globalAllowed) return null;

        await client.query(
          `UPDATE account.pending_registrations
              SET send_count = send_count + 1,
                  last_sent_at = clock_timestamp()
            WHERE id = $1`,
          [pendingId],
        );
        await client.query(
          `DELETE FROM account.email_verification_challenges
            WHERE purpose = 'email_verify' AND pending_registration_id = $1 AND used_at IS NULL`,
          [pendingId],
        );
        const otp = generateEmailOtp();
        const nonce = randomBytes(16).toString('hex');
        const otpHmac = challengeHmac(challengeKey, { purpose: 'email_verify', targetId: pendingId, email, nonce, otp });
        const { rows: [challenge] } = await client.query(
          `INSERT INTO account.email_verification_challenges (purpose, email, pending_registration_id, nonce, otp_hmac)
           VALUES ('email_verify', $1, $2, $3, $4)
           RETURNING id`,
          [email, pendingId, nonce, otpHmac],
        );
        return { challengeId: challenge.id, otp };
      });
    } catch (error) {
      pendingDeliveries -= 1;
      throw error;
    }

    res.status(202).json({ status: 'pending', expiresInSeconds: EMAIL_OTP_TTL_SECONDS });
    if (issued) {
      enqueueOtpDelivery(
        () => deliverOtp({ purpose: 'email_verify', email, otp: issued.otp, expiresInSeconds: EMAIL_OTP_TTL_SECONDS }),
        () => pool.query('DELETE FROM account.email_verification_challenges WHERE id = $1 AND used_at IS NULL', [issued.challengeId]),
        'Verification email resend failed',
        true,
      );
    } else {
      pendingDeliveries -= 1;
    }
  }));

  app.post('/api/auth/login', route(async (req, res) => {
    requireExactFields(req.body, ['email', 'password']);
    const email = normalizeEmail(req.body.email);
    const password = passwordWithinBytes(req.body.password, 1);
    const clientIp = clientKey(req);
    const emailClientKey = JSON.stringify([email, clientIp]);
    // Both counters run before any scrypt work, so throttled traffic cannot consume CPU.
    const emailAllowed = await allowed('login-email', emailClientKey, throttle.loginEmailMax);
    const ipAllowed = await allowed('login-ip', clientIp, throttle.loginIpMax);
    if (!emailAllowed || !ipAllowed) throw rateLimited();

    const user = await findUserByIdentifier(pool, { email });
    const candidateHash = user?.passwordHash ?? null;
    const valid = await verifyPassword(password, candidateHash ?? await missingUserHash());
    if (!user || !valid) throw new HttpError(401, 'INVALID_CREDENTIALS');
    if (user.emailVerifiedAt === null) throw new HttpError(403, 'EMAIL_NOT_VERIFIED');

    await clearRateLimit(pool, 'login-email', emailClientKey);
    // Successful authentication must not consume the per-IP failure budget used for NAT brute-force protection.
    await pool.query(
      `WITH dec AS (
         UPDATE account.rate_limits
            SET hits = hits - 1
          WHERE bucket = $1 AND hits > 1 AND window_ends_at > now()
         RETURNING 1
       )
       DELETE FROM account.rate_limits
        WHERE bucket = $1 AND hits <= 1 AND NOT EXISTS (SELECT 1 FROM dec)`,
      [digest(`login-ip\u0000${clientIp}`)],
    );
    await pruneSessions(pool);
    const session = await withTransaction(pool, async (client) => {
      // A login that verified an old hash cannot mint a session after reset/change.
      const { rows } = await client.query(
        'SELECT password_hash, email_verified_at FROM account.users WHERE id = $1 FOR UPDATE',
        [user.id],
      );
      if (rows[0]?.password_hash !== user.passwordHash || !rows[0]?.email_verified_at) {
        throw new HttpError(401, 'INVALID_CREDENTIALS');
      }
      return issue(client, req, user);
    });
    setCookie(req, res, session.token);
    res.json({
      ...(req.get('Prefer') === 'session-cookie' ? {} : { token: session.token }),
      expiresAt: session.expiresAt,
      user: publicUser(user),
    });
  }));

  app.post('/api/auth/logout', route(async (req, res) => {
    clearCookie(req, res);
    if (!(await revokeSession(pool, sessionToken(req)))) throw unauthorized();
    res.status(204).end();
  }));

  app.get('/api/me', route(async (req, res) => {
    const found = await requireSession(pool, req);
    if (req.method === 'HEAD') return res.status(200).end();
    res.json({ user: found.user });
  }));

  app.post('/api/auth/forgot-password', route(async (req, res) => {
    requireExactFields(req.body, ['email']);
    const email = normalizeEmail(req.body.email);
    if (!deliverOtp || !publicAppOrigin) throw new HttpError(503, 'SERVICE_UNAVAILABLE');
    const ipAllowed = await allowed('forgot-password-ip', clientKey(req), 15);
    const idAllowed = ipAllowed && await allowed('forgot-password-id', email, 3);
    const globalAllowed = idAllowed && await allowed('email-outbound-global', 'global', throttle.emailGlobalMax);
    res.status(202).json({ status: 'accepted' });
    if (!globalAllowed) return;
    // Do not put account lookup or delivery on the response path, including for unknown emails.
    enqueueOtpDelivery(
      async () => {
        const resetToken = generateResetToken();
        const tokenHash = digest(resetToken);
        const user = await prepareVerifiedPasswordReset(pool, email, tokenHash);
        if (!user) return;
        const resetUrl = buildResetUrl(publicAppOrigin, resetToken);
        try {
          await deliverOtp({
            purpose: 'password_reset',
            email: user.email,
            resetToken,
            resetUrl,
            expiresInSeconds: RESET_TTL_SECONDS,
          });
        } catch {
          await pool.query('DELETE FROM account.password_reset_tokens WHERE user_id = $1 AND token_hash = $2 AND used_at IS NULL', [user.id, tokenHash]);
          throw new Error('Password reset delivery failed');
        }
      },
      null,
      'Password reset delivery failed',
    );
  }));

  app.post('/api/auth/reset-password/validate', route(async (req, res) => {
    requireExactFields(req.body, ['token']);
    const { token } = req.body;
    if (typeof token !== 'string' || !RESET_TOKEN_FORMAT.test(token)) throw bad();
    if (!(await allowed('reset-validate-ip', clientKey(req), 30))) throw rateLimited();
    const valid = await validateResetToken(pool, digest(token), OTP_MAX_ATTEMPTS);
    if (!valid) throw new HttpError(400, 'INVALID_RESET_TOKEN');
    res.json({ valid: true });
  }));

  app.post('/api/auth/reset-password', route(async (req, res) => {
    requireExactFields(req.body, ['token', 'newPassword']);
    const { token } = req.body;
    if (typeof token !== 'string' || !RESET_TOKEN_FORMAT.test(token)) throw bad();
    const newPassword = passwordWithinBytes(req.body.newPassword, 12);
    if (!(await allowed('reset-password-ip', clientKey(req), 30))) throw rateLimited();
    if (!(await tryResetByToken(pool, digest(token), OTP_MAX_ATTEMPTS, () => hashPassword(newPassword)))) {
      throw new HttpError(400, 'INVALID_RESET_TOKEN');
    }
    // Public reset can be performed while signed in as another account. Do not clear an unrelated cookie.
    res.status(204).end();
  }));

  const issueLegacyChallenge = async (client, locked, { email, username, targetPhone }) => {
    const { rows: [takenUsername] } = await client.query(
      'SELECT 1 FROM account.users WHERE username = $1 AND id <> $2',
      [username, locked.id],
    );
    if (takenUsername) throw new HttpError(409, 'CONFLICT');

    if (!locked.window_expired) {
      if (!locked.cooldown_elapsed) throw rateLimited();
      if (locked.legacy_bind_send_count >= 4 || locked.legacy_bind_total_attempts >= 10) {
        throw rateLimited();
      }
    }

    const { rows: [takenPii] } = await client.query(
      'SELECT 1 FROM account.users WHERE id <> $1 AND email = $2',
      [locked.id, email],
    );

    await client.query(
      `UPDATE account.users
          SET legacy_bind_send_count = CASE WHEN $2 THEN 1 ELSE legacy_bind_send_count + 1 END,
              legacy_bind_total_attempts = CASE WHEN $2 THEN 0 ELSE legacy_bind_total_attempts END,
              legacy_bind_window_ends_at = CASE WHEN $2 THEN clock_timestamp() + ($3::integer * interval '1 second') ELSE legacy_bind_window_ends_at END,
              legacy_bind_last_sent_at = clock_timestamp()
        WHERE id = $1`,
      [locked.id, locked.window_expired, throttle.windowSeconds],
    );

    if (takenPii || pendingDeliveries >= MAX_PENDING_DELIVERIES) {
      return { neutralSkip: true, challengeId: randomUUID() };
    }
    const globalAllowed = await allowed('email-outbound-global', 'global', throttle.emailGlobalMax, client);
    if (!globalAllowed) {
      return { neutralSkip: true, challengeId: randomUUID() };
    }

    await client.query(
      "DELETE FROM account.email_verification_challenges WHERE purpose = 'legacy_email_bind' AND user_id = $1 AND used_at IS NULL",
      [locked.id],
    );
    const otp = generateEmailOtp();
    const nonce = randomBytes(16).toString('hex');
    const otpHmac = challengeHmac(challengeKey, { purpose: 'legacy_email_bind', targetId: locked.id, email, nonce, otp });
    const { rows: [challenge] } = await client.query(
      `INSERT INTO account.email_verification_challenges
         (purpose, email, user_id, target_username, target_phone, password_hash_snapshot, nonce, otp_hmac)
       VALUES ('legacy_email_bind', $1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [email, locked.id, username, targetPhone, locked.password_hash, nonce, otpHmac],
    );
    return { neutralSkip: false, challengeId: challenge.id, otp };
  };

  app.post('/api/auth/legacy-email/start', route(async (req, res) => {
    requireExactFields(req.body, ['legacyIdentifier', 'password', 'email', 'username'], ['phone']);
    const legacy = normalizeLegacyIdentifier(req.body.legacyIdentifier);
    const password = passwordWithinBytes(req.body.password, 1);
    const email = normalizeEmail(req.body.email);
    const username = normalizeUsername(req.body.username);
    const requestedPhone = Object.hasOwn(req.body, 'phone') ? normalizePhone(req.body.phone) : null;

    if (!deliverOtp) throw new HttpError(503, 'SERVICE_UNAVAILABLE');
    const clientIp = clientKey(req);
    const accountClientKey = JSON.stringify([legacy.accountKey, clientIp]);
    // Rate limits run before scrypt work; do not clear login-email so legacy start cannot reset login budgets.
    const accountAllowed = await allowed('login-email', accountClientKey, throttle.loginEmailMax);
    const ipAllowed = await allowed('login-ip', clientIp, throttle.loginIpMax);
    if (!accountAllowed || !ipAllowed) throw rateLimited();

    const user = await findUserByIdentifier(pool, legacy.lookup, { emailVerifiedNullOnly: true });
    const valid = await verifyPassword(password, user ? user.passwordHash : await missingUserHash());
    if (!user || !valid || user.emailVerifiedAt !== null) {
      throw new HttpError(401, 'INVALID_CREDENTIALS');
    }

    if (user.email !== null && email !== user.email) throw bad();
    if (user.phone === null && !requestedPhone) throw bad();
    if (user.phone !== null && requestedPhone !== null && requestedPhone !== user.phone) throw bad();
    const targetPhone = user.phone ?? requestedPhone;

    const prepared = await withTransaction(pool, async (client) => {
      const { rows: [locked] } = await client.query(
        `SELECT id, email, phone, password_hash, email_verified_at,
                legacy_bind_send_count, legacy_bind_total_attempts,
                (legacy_bind_window_ends_at IS NULL OR legacy_bind_window_ends_at <= clock_timestamp()) AS window_expired,
                (legacy_bind_last_sent_at IS NULL OR legacy_bind_last_sent_at <= clock_timestamp() - ($2::integer * interval '1 second')) AS cooldown_elapsed
           FROM account.users WHERE id = $1 FOR UPDATE`,
        [user.id, throttle.resendCooldownSeconds],
      );
      if (!locked || locked.email_verified_at !== null || locked.password_hash !== user.passwordHash) {
        throw new HttpError(401, 'INVALID_CREDENTIALS');
      }
      return issueLegacyChallenge(client, locked, { email, username, targetPhone });
    });

    res.status(202).json({ status: 'pending', challengeId: prepared.challengeId, expiresInSeconds: EMAIL_OTP_TTL_SECONDS });
    if (!prepared.neutralSkip) {
      enqueueOtpDelivery(
        () => deliverOtp({ purpose: 'legacy_email_bind', email, otp: prepared.otp, expiresInSeconds: EMAIL_OTP_TTL_SECONDS }),
        () => pool.query('DELETE FROM account.email_verification_challenges WHERE id = $1 AND used_at IS NULL', [prepared.challengeId]),
        'Legacy email bind delivery failed',
      );
    }
  }));

  app.post('/api/auth/legacy-email/link', route(async (req, res) => {
    requireExactFields(req.body, ['email', 'username'], ['phone']);
    const email = normalizeEmail(req.body.email);
    const username = normalizeUsername(req.body.username);
    const requestedPhone = Object.hasOwn(req.body, 'phone') ? normalizePhone(req.body.phone) : null;
    const current = await requireSession(pool, req);

    if (!deliverOtp) throw new HttpError(503, 'SERVICE_UNAVAILABLE');
    if (!(await allowed('legacy-link-user', current.user.id, 5))) {
      throw rateLimited();
    }

    const prepared = await withTransaction(pool, async (client) => {
      const { rows: [locked] } = await client.query(
        `SELECT id, email, phone, password_hash, email_verified_at,
                legacy_bind_send_count, legacy_bind_total_attempts,
                (legacy_bind_window_ends_at IS NULL OR legacy_bind_window_ends_at <= clock_timestamp()) AS window_expired,
                (legacy_bind_last_sent_at IS NULL OR legacy_bind_last_sent_at <= clock_timestamp() - ($2::integer * interval '1 second')) AS cooldown_elapsed
           FROM account.users WHERE id = $1 FOR UPDATE`,
        [current.user.id, throttle.resendCooldownSeconds],
      );
      if (!locked) throw unauthorized();
      if (locked.email_verified_at !== null) throw new HttpError(409, 'ALREADY_VERIFIED');
      if (locked.email !== null && email !== locked.email) throw bad();
      if (locked.phone === null && !requestedPhone) throw bad();
      if (locked.phone !== null && requestedPhone !== null && requestedPhone !== locked.phone) throw bad();
      const targetPhone = locked.phone ?? requestedPhone;

      return issueLegacyChallenge(client, locked, { email, username, targetPhone });
    });

    res.status(202).json({ status: 'pending', challengeId: prepared.challengeId, expiresInSeconds: EMAIL_OTP_TTL_SECONDS });
    if (!prepared.neutralSkip) {
      enqueueOtpDelivery(
        () => deliverOtp({ purpose: 'legacy_email_bind', email, otp: prepared.otp, expiresInSeconds: EMAIL_OTP_TTL_SECONDS }),
        () => pool.query('DELETE FROM account.email_verification_challenges WHERE id = $1 AND used_at IS NULL', [prepared.challengeId]),
        'Legacy email bind delivery failed',
      );
    }
  }));

  app.post('/api/auth/legacy-email/verify', route(async (req, res) => {
    requireExactFields(req.body, ['challengeId', 'email', 'otp']);
    const challengeId = normalizeUuid(req.body.challengeId);
    const email = normalizeEmail(req.body.email);
    const { otp } = req.body;
    if (typeof otp !== 'string' || !EMAIL_OTP_FORMAT.test(otp)) throw bad();

    if (!(await allowed('verify-email-ip', clientKey(req), 30)) ||
        !(await allowed('legacy-verify-challenge', challengeId, 15))) {
      throw rateLimited();
    }

    const result = await withTransaction(pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('email-auth:' || $1, 0))", [email]);
      const { rows: [challenge] } = await client.query(
        `SELECT id, user_id, target_username, target_phone, password_hash_snapshot, nonce, otp_hmac, attempts,
                (expires_at > clock_timestamp()) AS alive
           FROM account.email_verification_challenges
          WHERE id = $1 AND purpose = 'legacy_email_bind' AND email = $2 AND used_at IS NULL
          FOR UPDATE`,
        [challengeId, email],
      );
      if (!challenge || !challenge.alive || challenge.attempts >= OTP_MAX_ATTEMPTS) return 'invalid';

      const { rows: [locked] } = await client.query(
        `SELECT id, email, phone, password_hash, email_verified_at, legacy_bind_total_attempts,
                (legacy_bind_window_ends_at IS NULL OR legacy_bind_window_ends_at <= clock_timestamp()) AS window_expired
           FROM account.users WHERE id = $1 FOR UPDATE`,
        [challenge.user_id],
      );
      if (!locked || locked.email_verified_at !== null || locked.password_hash !== challenge.password_hash_snapshot) {
        return 'invalid';
      }
      if (!locked.window_expired && locked.legacy_bind_total_attempts >= 10) {
        return 'invalid';
      }
      if (locked.email !== null && locked.email !== email) return 'invalid';

      await client.query('UPDATE account.email_verification_challenges SET attempts = attempts + 1 WHERE id = $1', [challenge.id]);
      await client.query(
        'UPDATE account.users SET legacy_bind_total_attempts = LEAST(legacy_bind_total_attempts + 1, 10) WHERE id = $1',
        [locked.id],
      );

      const expected = challengeHmac(challengeKey, { purpose: 'legacy_email_bind', targetId: locked.id, email, nonce: challenge.nonce, otp });
      if (!timingSafeEqual(Buffer.from(challenge.otp_hmac, 'hex'), Buffer.from(expected, 'hex'))) {
        return 'invalid';
      }

      const { rows: [usernameTaken] } = await client.query(
        'SELECT 1 FROM account.users WHERE username = $1 AND id <> $2',
        [challenge.target_username, locked.id],
      );
      if (usernameTaken) throw new HttpError(409, 'CONFLICT');

      try {
        await client.query(
          `UPDATE account.users
              SET email = $2,
                  username = $3,
                  phone = COALESCE($4, phone),
                  email_verified_at = clock_timestamp()
            WHERE id = $1`,
          [locked.id, email, challenge.target_username, challenge.target_phone],
        );
      } catch (error) {
        if (error.code === '23505') {
          if (error.constraint === 'users_username_key') throw new HttpError(409, 'CONFLICT');
          return 'invalid';
        }
        throw error;
      }

      await client.query('UPDATE account.email_verification_challenges SET used_at = clock_timestamp() WHERE id = $1', [challenge.id]);
      await client.query('DELETE FROM account.pending_registrations WHERE email = $1', [email]);
      await client.query(
        'UPDATE account.sessions SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL',
        [locked.id],
      );
      return 'ok';
    });

    if (result !== 'ok') throw new HttpError(400, 'INVALID_OTP');
    res.status(204).end();
  }));

  app.post('/api/auth/change-password', route(async (req, res) => {
    const fields = ['currentPassword', 'newPassword'];
    if (isPlainObject(req.body) && Object.hasOwn(req.body, 'revokeOtherSessions')) fields.push('revokeOtherSessions');
    requireExactFields(req.body, fields);
    const { revokeOtherSessions = true } = req.body;
    if (typeof revokeOtherSessions !== 'boolean') throw bad();
    const currentPassword = passwordWithinBytes(req.body.currentPassword, 1);
    const newPassword = passwordWithinBytes(req.body.newPassword, 12);
    const current = await requireSession(pool, req);
    if (!(await allowed('change-password-user', current.user.id, 10))) throw rateLimited();
    const { rows: [user] } = await pool.query('SELECT password_hash FROM account.users WHERE id = $1', [current.user.id]);
    if (!user || !(await verifyPassword(currentPassword, user.password_hash))) throw new HttpError(401, 'INVALID_CREDENTIALS');
    const passwordHash = await hashPassword(newPassword);
    await withTransaction(pool, async (client) => {
      const { rows } = await client.query('SELECT password_hash FROM account.users WHERE id = $1 FOR UPDATE', [current.user.id]);
      const session = await requireSession(client, req);
      if (rows[0]?.password_hash !== user.password_hash) throw new HttpError(401, 'INVALID_CREDENTIALS');
      await replacePassword(client, current.user.id, passwordHash, revokeOtherSessions ? session.id : false);
    });
    res.status(204).end();
  }));

  app.get('/api/auth/sessions', route(async (req, res) => {
    const current = await requireSession(pool, req);
    res.json({ sessions: await listSessions(pool, current.user.id, current.id) });
  }));

  app.delete('/api/auth/sessions/:sessionId', route(async (req, res) => {
    const current = await requireSession(pool, req);
    const id = req.params.sessionId.toLowerCase();
    if (!SESSION_ID.test(id)) throw bad();
    if (!(await revokeOwnedSession(pool, current.user.id, id))) throw new HttpError(404, 'NOT_FOUND');
    if (id === current.id) clearCookie(req, res);
    res.status(204).end();
  }));

  app.post('/internal/introspect', route(async (req, res) => {
    const provided = createHash('sha256').update(req.get('x-service-token') ?? '').digest();
    if (!timingSafeEqual(provided, serviceDigest)) throw new HttpError(403, 'SERVICE_FORBIDDEN');
    requireExactFields(req.body, ['token']);
    if (typeof req.body.token !== 'string' || !SESSION_TOKEN.test(req.body.token)) throw unauthorized();
    const found = await findSession(pool, req.body.token);
    if (!found) throw unauthorized();
    res.json({ user: found.user, expiresAt: found.expiresAt });
  }));

  app.use(createRoleRequestRouter({
    pool,
    authenticate: async (req, res, next) => {
      try {
        const found = await requireSession(pool, req);
        req.actor = found.user;
        next();
      } catch (error) {
        res.status(error instanceof HttpError ? 401 : 503).json({
          error: { code: error instanceof HttpError ? 'UNAUTHENTICATED' : 'SERVICE_UNAVAILABLE' },
        });
      }
    },
  }));
  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND' } }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_JSON' } });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE' } });
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: { code: 'INVALID_REQUEST' } });
    console.error('Request failed', { name: error.name, code: error.code });
    res.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
  });
  return app;
}
