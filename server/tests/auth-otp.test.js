import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { test } from 'node:test';
import {
  buildResetUrl,
  createOtpDelivery,
  EMAIL_OTP_FORMAT,
  EMAIL_OTP_TTL_SECONDS,
  generateEmailOtp,
  generateResetToken,
  parsePublicAppOrigin,
  RESET_TOKEN_FORMAT,
  RESET_TTL_SECONDS,
} from '../src/auth-otp.js';
import { cookieOptions, crossOriginWrite, requestToken, sessionCookie } from '../src/auth/session-cookie.js';

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  t.after(() => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('email OTP is 6 digits and reset token decodes to 32 random bytes without padding', () => {
  const otps = Array.from({ length: 128 }, generateEmailOtp);
  assert.ok(new Set(otps).size > 100);
  for (const otp of otps) assert.match(otp, EMAIL_OTP_FORMAT);
  assert.equal(EMAIL_OTP_TTL_SECONDS, 600);

  const tokens = Array.from({ length: 64 }, generateResetToken);
  assert.equal(new Set(tokens).size, tokens.length);
  for (const token of tokens) {
    assert.match(token, RESET_TOKEN_FORMAT);
    assert.equal(Buffer.from(token, 'base64url').length, 32);
  }
  assert.equal(RESET_TTL_SECONDS, 900);
});

test('parsePublicAppOrigin enforces HTTPS in production and rejects userinfo, path, query, or fragment', () => {
  assert.equal(parsePublicAppOrigin({}), null);
  assert.equal(parsePublicAppOrigin({ PUBLIC_APP_ORIGIN: 'http://127.0.0.1:3000' }), 'http://127.0.0.1:3000');
  assert.equal(parsePublicAppOrigin({ PUBLIC_APP_ORIGIN: 'http://127.0.0.1:3000', NODE_ENV: 'production' }), null);
  assert.equal(parsePublicAppOrigin({ PUBLIC_APP_ORIGIN: 'https://app.example.test', NODE_ENV: 'production' }), 'https://app.example.test');
  for (const bad of [
    'https://user@app.example.test',
    'https://app.example.test/v2',
    'https://app.example.test?a=1',
    'https://app.example.test#frag',
    'http://app.example.test',
    'not-a-url',
  ]) {
    assert.equal(parsePublicAppOrigin({ PUBLIC_APP_ORIGIN: bad }), null, bad);
  }
  const token = generateResetToken();
  assert.equal(
    buildResetUrl('https://app.example.test', token),
    `https://app.example.test/v2/#/chung/C-01?buoc=dat-lai-mat-khau&token=${token}`,
  );
});

test('production refuses missing configuration, plaintext or partial SMTP auth, and unsafe webhook targets', () => {
  const smtp = { OTP_DELIVERY_MODE: 'smtp', SMTP_HOST: 'smtp.example.test', SMTP_PORT: '587', SMTP_FROM: 'noreply@example.test' };
  const webhook = { OTP_DELIVERY_MODE: 'webhook' };
  for (const config of [
    {},
    { ...smtp, SMTP_PORT: '1e3' },
    { ...smtp, SMTP_USER: 'incomplete' },
    { ...smtp, SMTP_TLS_MODE: 'plain', SMTP_HOST: '127.0.0.1' },
    { ...smtp, SMTP_FROM: 'sender@example.test\r\n' },
    { ...webhook, OTP_WEBHOOK_URL: 'http://127.0.0.1' },
    { ...webhook, OTP_WEBHOOK_URL: 'https://user@example.test' },
    webhook,
  ]) {
    assert.equal(createOtpDelivery({ ...config, NODE_ENV: 'production' }), null);
  }
  assert.equal(typeof createOtpDelivery({ ...smtp, NODE_ENV: 'production' }), 'function');
});

test('webhook signs typed purpose payloads and refuses redirects, non-2xx, and invalid purposes', async (t) => {
  const seen = [];
  const secret = randomBytes(32).toString('hex');
  const port = await listen(t, createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
    if (req.url === '/redirect') return res.writeHead(307, { Location: '/ack' }).end();
    return res.writeHead(req.url === '/ack' ? 204 : 500).end();
  }));
  const make = (path) => createOtpDelivery({ OTP_DELIVERY_MODE: 'webhook', OTP_WEBHOOK_URL: `http://127.0.0.1:${port}${path}`, OTP_WEBHOOK_SECRET: secret });
  const otp = generateEmailOtp();
  await make('/ack')({ purpose: 'email_verify', email: 'example@example.test', otp, expiresInSeconds: 600 });
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers['content-type'], 'application/json');
  assert.equal(seen[0].headers['x-otp-signature'], `sha256=${createHmac('sha256', secret).update(seen[0].body).digest('hex')}`);
  assert.deepEqual(JSON.parse(seen[0].body), {
    purpose: 'email_verify',
    channel: 'email',
    email: 'example@example.test',
    otp,
    expiresInSeconds: 600,
  });

  const resetToken = generateResetToken();
  const resetUrl = buildResetUrl('https://app.example.test', resetToken);
  await make('/ack')({ purpose: 'password_reset', email: 'example@example.test', resetToken, resetUrl, expiresInSeconds: 900 });
  assert.deepEqual(JSON.parse(seen[1].body), {
    purpose: 'password_reset',
    channel: 'email',
    email: 'example@example.test',
    resetToken,
    resetUrl,
    expiresInSeconds: 900,
  });

  await assert.rejects(make('/reject')({ purpose: 'legacy_email_bind', email: 'example@example.test', otp, expiresInSeconds: 600 }), /OTP delivery failed/);
  await assert.rejects(make('/redirect')({ purpose: 'email_verify', email: 'example@example.test', otp, expiresInSeconds: 600 }));
  await assert.rejects(make('/ack')({ purpose: 'unknown', email: 'example@example.test', otp }), /OTP delivery failed/);
  assert.deepEqual(seen.map(({ path }) => path), ['/ack', '/ack', '/reject', '/redirect']);
});

test('SMTP fails before sending credentials when server does not offer STARTTLS and rejects malformed addresses', async (t) => {
  const received = [];
  const port = await listen(t, createTcpServer((socket) => {
    socket.write('220 synthetic SMTP\r\n');
    socket.on('data', (chunk) => {
      received.push(chunk.toString());
      socket.write('250-synthetic SMTP\r\n');
      socket.write('250 AUTH PLAIN\r\n');
    });
  }));
  const deliver = createOtpDelivery({
    OTP_DELIVERY_MODE: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(port),
    SMTP_FROM: 'noreply@example.test',
    SMTP_USER: 'fixture',
    SMTP_PASS: randomBytes(16).toString('hex'),
    NODE_ENV: 'production',
  });
  await assert.rejects(deliver({ purpose: 'email_verify', email: 'owner@example.test', otp: generateEmailOtp() }), /OTP delivery failed/);
  assert.deepEqual(received, ['EHLO agridispatch\r\n']);
  await assert.rejects(deliver({ purpose: 'email_verify', email: null, otp: generateEmailOtp() }), /OTP delivery failed/);
  assert.equal(received.length, 1);
});

test('SMTP DATA includes valid RFC 5322 Date and Message-ID headers', async (t) => {
  const chunks = [];
  let inData = false;
  const dataLines = [];
  const port = await listen(t, createTcpServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.write('220 synthetic ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk;
      for (let idx; (idx = buf.indexOf('\r\n')) !== -1;) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          } else {
            dataLines.push(line);
          }
          continue;
        }
        chunks.push(line);
        if (line.startsWith('EHLO ')) socket.write('250 OK\r\n');
        else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) socket.write('250 OK\r\n');
        else if (line === 'DATA') { inData = true; socket.write('354 go\r\n'); }
        else if (line === 'QUIT') socket.end('221 bye\r\n');
      }
    });
  }));
  const deliver = createOtpDelivery({
    OTP_DELIVERY_MODE: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(port),
    SMTP_TLS_MODE: 'plain',
    SMTP_FROM: 'noreply@example.test',
  });
  await deliver({ purpose: 'email_verify', email: 'owner@example.test', otp: '123456' });
  const headersEnd = dataLines.indexOf('');
  const headers = dataLines.slice(0, headersEnd);
  const dateHeader = headers.find((h) => h.startsWith('Date: '));
  const msgIdHeader = headers.find((h) => h.startsWith('Message-ID: '));
  assert.ok(dateHeader && !Number.isNaN(Date.parse(dateHeader.slice(6))), `expected valid Date header, got ${dateHeader}`);
  assert.match(msgIdHeader ?? '', /^Message-ID: <[0-9a-f]{32}@example\.test>$/);
});

const request = (headers, method = 'GET') => ({ method, get: (name) => headers[name.toLowerCase()] });
test('session cookie is strict, Bearer header wins, and crossOriginWrite enforces allowedOrigin over spoofed Host', (t) => {
  const token = randomBytes(32).toString('base64url');
  const cookie = `agri_session=${token}`;
  const bearer = /^Bearer ([\w-]{43})$/;
  assert.equal(sessionCookie(`other=1; ${cookie}; another=2`), token);
  assert.equal(sessionCookie(`${cookie}; ${cookie}`), null);
  assert.equal(sessionCookie('agri_session=%20'), null);
  assert.equal(requestToken(request({ cookie }), bearer), token);
  assert.equal(requestToken(request({ authorization: '', cookie }), bearer), undefined);
  const req = request({ host: 'app.example.test', origin: 'https://app.example.test', 'x-forwarded-proto': 'https' }, 'POST');
  assert.equal(cookieOptions(req).secure, true);
  assert.equal(crossOriginWrite(req), false);
  assert.equal(crossOriginWrite(request({ host: 'app.example.test', origin: 'https://other.example.test' }, 'POST')), true);
  assert.equal(crossOriginWrite(request({ host: 'evil.example', origin: 'https://evil.example', 'x-forwarded-proto': 'https' }, 'POST'), { allowedOrigin: 'https://app.example.test' }), true);
  assert.equal(crossOriginWrite(request({ host: 'evil.example', origin: 'https://app.example.test' }, 'POST'), { allowedOrigin: 'https://app.example.test' }), false);
  assert.equal(crossOriginWrite(request({ 'sec-fetch-site': 'cross-site' })), false);
  assert.equal(crossOriginWrite(request({ 'sec-fetch-site': 'cross-site' }), { unsafeRead: true }), true);
  assert.equal(crossOriginWrite(request({ 'sec-fetch-site': 'cross-site' }, 'POST')), true);
  const before = process.env.NODE_ENV;
  t.after(() => { if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before; });
  process.env.NODE_ENV = 'production';
  assert.deepEqual(cookieOptions(request({})), { httpOnly: true, path: '/', sameSite: 'lax', secure: true });
});
