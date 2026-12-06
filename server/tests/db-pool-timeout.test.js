import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import net from 'node:net';
import { test } from 'node:test';
import { createAccountApp } from '../src/account-app.js';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { createDisposableDatabase } from './helpers/test-db.js';

const SECRET_FOR_APP = 'test-internal-service-token-at-least-32-chars';

// Minimal PostgreSQL v3 wire server: responds to SSLRequest with 'N' and StartupMessage
// with AuthenticationOk + ReadyForQuery, holding connections open so the pool fills up.
function listenMockPgWire({ acceptHandshake = true } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (!acceptHandshake) return;
    let buf = Buffer.alloc(0);
    let ready = false;
    socket.on('data', (chunk) => {
      if (ready) return;
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const len = buf.readInt32BE(0);
        const code = buf.readInt32BE(4);
        if (len === 8 && code === 80877103) {
          buf = buf.subarray(8);
          socket.write('N');
          continue;
        }
        if (buf.length < len) break;
        buf = buf.subarray(len);
        ready = true;
        // AuthenticationOk (R, len=8, auth=0) + ReadyForQuery (Z, len=5, 'I')
        socket.write(Buffer.from([
          0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00,
          0x5a, 0x00, 0x00, 0x00, 0x05, 0x49,
        ]));
        break;
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `postgresql://fixture:secret-password-do-not-leak@127.0.0.1:${port}/fixture_test`,
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

async function listenHttp(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((done) => {
    server.closeAllConnections?.();
    server.close(() => done());
  }));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('createPool normalizes pg-pool checkout exhaustion timeout to ETIMEDOUT with cause and neutral message', { timeout: 15000 }, async (t) => {
  const wire = await listenMockPgWire({ acceptHandshake: true });
  t.after(() => wire.close());

  const pool = createPool(wire.url);
  assert.equal(pool.options.max, 10);
  assert.equal(pool.options.connectionTimeoutMillis, 3000);

  const held = [];
  t.after(async () => {
    for (const client of held) {
      try { client.release(true); } catch { /* ignore */ }
    }
    await pool.end();
  });

  for (let i = 0; i < 10; i += 1) {
    held.push(await pool.connect());
  }

  let caught;
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof Error);
  assert.equal(caught.code, 'ETIMEDOUT');
  assert.ok(caught.cause instanceof Error);
  assert.equal(caught.cause.message, 'timeout exceeded when trying to connect');
  assert.equal(caught.cause.code, undefined);
  assert.equal(caught.message.includes('secret-password-do-not-leak'), false);
  assert.equal(caught.message.includes('127.0.0.1'), false);
});

test('createPool normalizes pg-pool new-client handshake timeout to ETIMEDOUT with cause', { timeout: 15000 }, async (t) => {
  const wire = await listenMockPgWire({ acceptHandshake: false });
  t.after(() => wire.close());

  const pool = createPool(wire.url);
  t.after(() => pool.end());

  let caught;
  try {
    await pool.connect();
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof Error);
  assert.equal(caught.code, 'ETIMEDOUT');
  assert.ok(caught.cause instanceof Error);
  assert.equal(caught.cause.message, 'Connection terminated due to connection timeout');
  assert.equal(caught.message.includes('secret-password-do-not-leak'), false);
});

test('transient pool timeout maps booking routes, shared error middleware, and /ready to 503 without masking programming errors as 503', { timeout: 15000 }, async (t) => {
  const wire = await listenMockPgWire({ acceptHandshake: true });
  t.after(() => wire.close());

  const pool = createPool(wire.url);
  const held = [];
  t.after(async () => {
    for (const client of held) {
      try { client.release(true); } catch { /* ignore */ }
    }
    await pool.end();
  });
  for (let i = 0; i < 10; i += 1) {
    held.push(await pool.connect());
  }

  const accountApp = createAccountApp({ pool, internalServiceToken: SECRET_FOR_APP });
  const accountUrl = await listenHttp(t, accountApp);
  const bookingApp = createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: SECRET_FOR_APP });
  const bookingUrl = await listenHttp(t, bookingApp);

  const logged = [];
  const origConsoleError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = origConsoleError; });

  const [readyRes, servicesRes, paramsRes, gatewayLoginRes, directLoginRes] = await Promise.all([
    fetch(`${bookingUrl}/ready`),
    fetch(`${bookingUrl}/api/services`),
    fetch(`${bookingUrl}/api/platform-parameters`),
    fetch(`${bookingUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'farmer@example.com', password: 'correct horse battery' }),
    }),
    fetch(`${accountUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'farmer@example.com', password: 'correct horse battery' }),
    }),
  ]);

  assert.equal(readyRes.status, 503);
  assert.deepEqual(await readyRes.json(), { status: 'unavailable' });

  assert.equal(servicesRes.status, 503);
  assert.deepEqual(await servicesRes.json(), { error: { code: 'DB_UNAVAILABLE' } });

  assert.equal(paramsRes.status, 503);
  assert.deepEqual(await paramsRes.json(), { error: { code: 'DB_UNAVAILABLE' } });

  assert.equal(gatewayLoginRes.status, 503);
  const gatewayLoginBody = await gatewayLoginRes.json();
  assert.ok(['SERVICE_UNAVAILABLE', 'IDENTITY_UNAVAILABLE'].includes(gatewayLoginBody.error?.code));

  assert.equal(directLoginRes.status, 503);
  assert.deepEqual(await directLoginRes.json(), { error: { code: 'SERVICE_UNAVAILABLE' } });

  const serializedLogs = JSON.stringify(logged);
  assert.equal(serializedLogs.includes('ETIMEDOUT'), true);
  assert.equal(serializedLogs.includes('secret-password-do-not-leak'), false);
  assert.equal(serializedLogs.includes('postgresql://'), false);
});

test('programming errors and generic Errors remain 500 INTERNAL_ERROR through app error middleware', async (t) => {
  const brokenPool = {
    async query() { throw new TypeError('Cannot read properties of undefined'); },
    async connect() { throw new Error('unexpected internal bug'); },
  };
  const app = createApp({ pool: brokenPool, accountServiceUrl: 'http://127.0.0.1:1', internalServiceToken: SECRET_FOR_APP });
  const url = await listenHttp(t, app);

  const origConsoleError = console.error;
  console.error = () => {};
  t.after(() => { console.error = origConsoleError; });

  const res = await fetch(`${url}/api/platform-parameters`);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: { code: 'INTERNAL_ERROR' } });
});

test('disposable PG17 pool saturation reproduces normalized ETIMEDOUT when TEST_DATABASE_URL is configured', {
  skip: !process.env.TEST_DATABASE_URL,
  timeout: 20000,
}, async (t) => {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const pool = createPool(db.url);
  const held = [];
  t.after(async () => {
    for (const client of held) {
      try { client.release(true); } catch { /* ignore */ }
    }
    await pool.end();
    await db.drop();
  });
  for (let i = 0; i < 10; i += 1) {
    held.push(await pool.connect());
  }
  await assert.rejects(
    pool.query('SELECT 1'),
    (error) => error instanceof Error && error.code === 'ETIMEDOUT' && error.cause?.message === 'timeout exceeded when trying to connect',
  );
});
