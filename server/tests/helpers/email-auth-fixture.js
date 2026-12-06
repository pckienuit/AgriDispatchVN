import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

let identitySeq = 0;
const RUN_TAG = randomBytes(2).toString('hex');

export function syntheticIdentity(seedOrIndex, { prefix = 'user', domain = 'example.test', password } = {}) {
  identitySeq += 1;
  const n = seedOrIndex ?? identitySeq;
  const cleanPrefix = String(prefix).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'u';
  const tag = `${RUN_TAG}_${identitySeq}`;
  const cleanN = String(n).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 8);
  const suffix = cleanN ? `${cleanN}_${tag}` : tag;
  const head = cleanPrefix.slice(0, Math.max(1, 29 - suffix.length));
  const username = `${head}_${suffix}`.slice(0, 30);
  const email = `${username}@${domain}`;
  const phoneDigits = String(10000000 + ((identitySeq * 7919 + Number.parseInt(RUN_TAG, 16)) % 89999999)).padStart(8, '0');
  const phone = `09${phoneDigits}`;
  return {
    username,
    email,
    phone,
    name: `Tài khoản test ${n}`,
    password: password ?? `test-pass-${RUN_TAG}-${identitySeq}-ok`,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function verifySignature(body, header, secret) {
  if (!secret) return null;
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startOtpWebhook({ secret = null, publicAppOrigin = null } = {}) {
  const deliveries = [];
  const waiters = new Set();
  let responseStatus = 202;
  let delayMs = 0;
  let inflight = 0;
  let maxInflight = 0;

  const notifyWaiters = () => {
    for (const check of waiters) check();
  };

  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    inflight += 1;
    if (inflight > maxInflight) maxInflight = inflight;
    try {
      const raw = await readBody(req);
      if (delayMs > 0) await new Promise((r) => globalThis.setTimeout(r, delayMs));
      const sigValid = verifySignature(raw, req.headers['x-otp-signature'], secret);
      if (sigValid === false) {
        res.writeHead(401).end();
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (responseStatus >= 400) {
        res.writeHead(responseStatus).end();
        return;
      }
      deliveries.push({ ...parsed, receivedAt: Date.now(), signatureValid: sigValid });
      notifyWaiters();
      res.writeHead(responseStatus, { 'content-type': 'application/json' }).end('{"accepted":true}');
    } finally {
      inflight -= 1;
    }
  });

  server.listen(0, '127.0.0.1');
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/otp`;

  const otpEnv = {
    OTP_DELIVERY_MODE: 'webhook',
    OTP_WEBHOOK_URL: url,
    ...(secret ? { OTP_WEBHOOK_SECRET: secret } : {}),
    ...(publicAppOrigin ? { PUBLIC_APP_ORIGIN: publicAppOrigin } : {}),
  };

  const waitForDelivery = ({ email, purpose = 'email_verify', afterIndex = 0, timeoutMs = 5000 } = {}) => {
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : null;
    const match = () => deliveries.slice(afterIndex).find(
      (item) => (!normalizedEmail || item.email === normalizedEmail) && (!purpose || item.purpose === purpose),
    );
    const existing = match();
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out waiting for OTP delivery (${purpose}, ${normalizedEmail ?? 'any'})`));
      }, timeoutMs);
      function check() {
        const hit = match();
        if (!hit) return;
        globalThis.clearTimeout(timer);
        waiters.delete(check);
        resolve(hit);
      }
      waiters.add(check);
    });
  };

  return {
    url,
    secret,
    otpEnv,
    deliveries,
    setStatus(status) {
      responseStatus = status;
    },
    setDelay(ms) {
      delayMs = ms;
    },
    getMaxInflight() {
      return maxInflight;
    },
    clear() {
      deliveries.length = 0;
    },
    waitForDelivery,
    async close() {
      for (const check of waiters) waiters.delete(check);
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      });
    },
  };
}

export async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  const setCookie = response.headers.getSetCookie?.() ?? (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
  const cookiePair = setCookie.find((line) => line.startsWith('agri_session='))?.split(';', 1)[0] ?? null;
  return { status: response.status, headers: response.headers, json, text, cookie: cookiePair, setCookie };
}

export async function registerVerifiedUser(baseUrl, {
  username,
  email,
  phone,
  password,
  name,
  webhook,
  headers = {},
} = {}) {
  assert.ok(webhook && typeof webhook.waitForDelivery === 'function', 'webhook helper is required');
  const fallback = syntheticIdentity();
  const resolved = {
    username: username ?? fallback.username,
    email: (email ?? fallback.email).trim().toLowerCase(),
    phone: phone ?? fallback.phone,
    password: password ?? fallback.password,
    ...(name !== undefined ? { name } : { name: fallback.name }),
  };

  const afterIndex = webhook.deliveries.length;
  const reg = await postJson(`${baseUrl}/api/auth/register`, resolved, headers);
  assert.equal(reg.status, 202, `register expected 202, got ${reg.status}: ${reg.text}`);
  assert.equal(reg.json?.status, 'pending');
  assert.equal(typeof reg.json?.pendingId, 'string');

  const delivery = await webhook.waitForDelivery({
    email: resolved.email,
    purpose: 'email_verify',
    afterIndex,
  });
  assert.match(String(delivery.otp ?? ''), /^\d{6}$/);

  const verify = await postJson(
    `${baseUrl}/api/auth/verify-email`,
    { pendingId: reg.json.pendingId, email: resolved.email, otp: delivery.otp },
    headers,
  );
  assert.equal(verify.status, 204, `verify-email expected 204, got ${verify.status}: ${verify.text}`);

  return {
    ...resolved,
    pendingId: reg.json.pendingId,
    otp: delivery.otp,
  };
}

export async function createVerifiedSession(baseUrl, {
  pool = null,
  roles = [],
  login = true,
  headers = {},
  ...userOpts
} = {}) {
  const registered = await registerVerifiedUser(baseUrl, { ...userOpts, headers });
  if (!login && roles.length === 0) {
    return { ...registered, id: null, user: null, token: null, cookie: null, expiresAt: null };
  }

  const loginRes = await postJson(
    `${baseUrl}/api/auth/login`,
    { email: registered.email, password: registered.password },
    headers,
  );
  assert.equal(loginRes.status, 200, `login expected 200, got ${loginRes.status}: ${loginRes.text}`);
  const token = loginRes.json?.token ?? null;
  let user = loginRes.json?.user ?? null;
  assert.ok(user?.id && token, 'login must return user.id and session token');

  if (roles.length > 0) {
    assert.ok(pool, 'pool is required to grant non-default test roles');
    for (const role of roles) {
      await pool.query(
        'INSERT INTO account.user_roles (user_id, role) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [user.id, role],
      );
    }
    const meRes = await fetch(`${baseUrl}/api/me`, {
      headers: { authorization: `Bearer ${token}`, ...headers },
    });
    assert.equal(meRes.status, 200);
    user = (await meRes.json()).user;
  }

  return {
    ...registered,
    id: user.id,
    user,
    token,
    cookie: loginRes.cookie,
    expiresAt: loginRes.json?.expiresAt ?? null,
  };
}
