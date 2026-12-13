import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/app.js';
import { createPool, createPoolReadiness, isDbUnavailableError } from '../../src/db.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';

const ROOT = parseDisposableRoot(process.env.TEST_DATABASE_URL);
const SERVER_ENTRY = fileURLToPath(new URL('../../src/server.js', import.meta.url));
const TEST_TOKEN = 'test-pg17-warmup-internal-service-token-32';

// Transparent TCP proxy in front of real PG17 that injects labeled handshake contention delay
// only once per new TCP connection, leaving already-warm connections unthrottled.
function startContentionProxy(targetHost, targetPort, getDelayMs, { holdFirstConnect = null } = {}) {
  const sockets = new Set();
  let activeHandshakes = 0;
  let maxConcurrentHandshakes = 0;
  let totalConnections = 0;

  const server = net.createServer((clientSocket) => {
    totalConnections += 1;
    const connIndex = totalConnections;
    sockets.add(clientSocket);
    const upstream = net.connect(targetPort, targetHost);
    sockets.add(upstream);

    let handshakeDone = false;
    let delayed = false;
    let buffered = [];
    let upstreamConnected = false;

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    clientSocket.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSocket.on('close', () => upstream.destroy());
    upstream.on('close', () => clientSocket.destroy());
    upstream.on('data', (chunk) => {
      if (!clientSocket.destroyed) clientSocket.write(chunk);
    });
    clientSocket.on('data', async (chunk) => {
      if (handshakeDone) {
        if (!upstream.destroyed) upstream.write(chunk);
        return;
      }
      buffered.push(chunk);
      if (delayed) return;
      delayed = true;
      activeHandshakes += 1;
      maxConcurrentHandshakes = Math.max(maxConcurrentHandshakes, activeHandshakes);
      const waitMs = getDelayMs(activeHandshakes);
      try {
        if (holdFirstConnect && connIndex === 1) await holdFirstConnect;
        if (waitMs > 0) await delay(waitMs);
        while (!upstreamConnected && !upstream.destroyed && !clientSocket.destroyed) await delay(5);
        handshakeDone = true;
        if (!upstream.destroyed && !clientSocket.destroyed) {
          for (const c of buffered) upstream.write(c);
          buffered = [];
        }
      } finally {
        activeHandshakes -= 1;
      }
    });
    upstream.on('connect', () => { upstreamConnected = true; });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        totalConnections: () => totalConnections,
        maxConcurrentHandshakes: () => maxConcurrentHandshakes,
        resetStats: () => { maxConcurrentHandshakes = 0; },
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

function holdReplacements(pool, count) {
  const gate = Promise.withResolvers();
  const removed = Promise.withResolvers();
  pool.options.onConnect = () => gate.promise;
  const onRemove = () => { if (--count === 0) removed.resolve(); };
  pool.on('remove', onRemove);
  return {
    removed: removed.promise,
    release: () => { gate.resolve(); pool.off('remove', onRemove); },
  };
}

test('real PG17 holds configured warm minimum across idleTimeoutMillis and eliminates injected cold-burst 503s', { timeout: 30000 }, async (t) => {
  const db = await createDisposableDatabase(ROOT.href);
  const observer = createPool(db.url);
  t.after(async () => {
    await observer.end();
    await db.drop();
  });

  // 1. Native pg-pool min retention against real PG17
  const retentionPool = createPool(db.url, { min: 6, idleTimeoutMillis: 80 });
  const readiness = createPoolReadiness(retentionPool);
  t.after(async () => {
    await readiness.stop();
    if (!retentionPool.ended) await retentionPool.end();
  });
  await readiness.startWarm();
  assert.equal(readiness.ready, true);
  assert.equal(retentionPool.totalCount, 6);
  assert.equal(retentionPool.idleCount, 6);

  const burst = await Promise.all(Array.from({ length: 9 }, () => retentionPool.connect()));
  assert.equal(retentionPool.totalCount, 9);
  for (const c of burst) c.release();
  await delay(220);
  assert.equal(retentionPool.totalCount, 6);
  assert.equal(retentionPool.idleCount, 6);

  const { rows: [{ backends }] } = await observer.query(
    'SELECT count(*)::int AS backends FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [db.name],
  );
  assert.equal(backends, 6);
  await readiness.stop();
  await retentionPool.end();

  // 2. Controlled causal comparison: cold (min=0) vs warmed (min=10 + readiness gate) under injected handshake contention
  const target = new URL(db.url);
  const proxy = await startContentionProxy(
    target.hostname,
    Number(target.port || 5432),
    (active) => (active <= 2 ? 150 : 250 + active * 450),
  );
  t.after(() => proxy.close());

  const proxiedUrl = new URL(db.url);
  proxiedUrl.hostname = '127.0.0.1';
  proxiedUrl.port = String(proxy.port);

  async function runBurst(pool, warmFirst) {
    let newConnects = 0;
    pool.on('connect', () => { newConnects += 1; });
    if (warmFirst) {
      const gate = createPoolReadiness(pool, { concurrency: 2 });
      assert.equal(gate.isReady(), false);
      await gate.startWarm();
      assert.equal(gate.isReady(), true);
    } else {
      await pool.query('SELECT 1');
    }
    const listenClient = await pool.connect();
    await listenClient.query('LISTEN dispatch_user_notifications');
    proxy.resetStats();
    const beforeBurstConnects = newConnects;
    try {
      const results = await Promise.all(Array.from({ length: 14 }, async () => {
        try {
          await pool.query('SELECT pg_sleep(0.08)');
          return 200;
        } catch (err) {
          return isDbUnavailableError(err) ? 503 : 500;
        }
      }));
      return {
        ok200: results.filter((s) => s === 200).length,
        err503: results.filter((s) => s === 503).length,
        newConnectsDuringBurst: newConnects - beforeBurstConnects,
        maxConcurrentHandshakes: proxy.maxConcurrentHandshakes(),
      };
    } finally {
      listenClient.release(true);
    }
  }

  const coldPool = createPool(proxiedUrl.href, { min: 0 });
  const coldOutcome = await runBurst(coldPool, false);
  await coldPool.end();
  assert.ok(coldOutcome.err503 > 0, `expected injected cold-burst 503s, got ${JSON.stringify(coldOutcome)}`);

  const warmPoolInstance = createPool(proxiedUrl.href, { min: 10 });
  const warmOutcome = await runBurst(warmPoolInstance, true);
  await warmPoolInstance.end();
  assert.equal(warmOutcome.ok200, 14);
  assert.equal(warmOutcome.err503, 0);
  assert.equal(warmOutcome.newConnectsDuringBurst, 0);
  assert.equal(warmOutcome.maxConcurrentHandshakes, 0);
});

test('server.js reaches /ready 200 on real PG17 with 10 warm connections and drains cleanly on SIGTERM', { timeout: 20000 }, async (t) => {
  const db = await createDisposableDatabase(ROOT.href);
  const observer = createPool(db.url);
  t.after(async () => {
    await observer.end();
    await db.drop();
  });

  const accountStub = createApp({ pool: { query: async () => ({ rows: [] }), connect: async () => {} } }).listen(0, '127.0.0.1');
  await once(accountStub, 'listening');
  t.after(() => new Promise((done) => { accountStub.closeAllConnections?.(); accountStub.close(done); }));

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      DATABASE_URL: db.url,
      ACCOUNT_SERVICE_URL: `http://127.0.0.1:${accountStub.address().port}`,
      INTERNAL_SERVICE_TOKEN: TEST_TOKEN,
      DEPOSIT_EXPIRY_SWEEP_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (d.toString().includes('Listening')) resolve(); });
    child.once('exit', () => reject(new Error('server exited before listening')));
  });

  let readyStatus = 0;
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`http://127.0.0.1:${port}/ready`);
    readyStatus = res.status;
    if (readyStatus === 200) break;
    await delay(25);
  }
  assert.equal(readyStatus, 200);

  const { rows: [{ backends }] } = await observer.query(
    'SELECT count(*)::int AS backends FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [db.name],
  );
  assert.equal(backends, 10);

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);

  const { rows: [{ afterStop }] } = await observer.query(
    'SELECT count(*)::int AS "afterStop" FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [db.name],
  );
  assert.equal(afterStop, 0);
});

test('mounted server.js admits no extra DB dials on /api/services or expiry sweep during gated PG17 warmup and serves /api/services once ready', { timeout: 25000 }, async (t) => {
  const db = await createDisposableDatabase(ROOT.href);
  const observer = createPool(db.url);
  t.after(async () => {
    await observer.end();
    await db.drop();
  });

  // Minimal dispatch.services schema so GET /api/services succeeds after ready
  await observer.query(`
    CREATE SCHEMA IF NOT EXISTS dispatch;
    CREATE TABLE IF NOT EXISTS dispatch.services (
      id uuid PRIMARY KEY,
      code text NOT NULL,
      name text NOT NULL,
      unit text NOT NULL,
      machine_type text NOT NULL,
      active boolean NOT NULL DEFAULT true,
      description text,
      price_per_ha_vnd bigint NOT NULL,
      data_label text NOT NULL
    );
  `);

  let releaseBoot;
  const bootGate = new Promise((resolve) => { releaseBoot = resolve; });
  t.after(() => releaseBoot?.());
  const target = new URL(db.url);
  const proxy = await startContentionProxy(
    target.hostname,
    Number(target.port || 5432),
    () => 0,
    { holdFirstConnect: bootGate },
  );
  t.after(() => proxy.close());

  const proxiedUrl = new URL(db.url);
  proxiedUrl.hostname = '127.0.0.1';
  proxiedUrl.port = String(proxy.port);

  const accountStub = createApp({ pool: { query: async () => ({ rows: [] }), connect: async () => {} } }).listen(0, '127.0.0.1');
  await once(accountStub, 'listening');
  t.after(() => new Promise((done) => { accountStub.closeAllConnections?.(); accountStub.close(done); }));

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      DATABASE_URL: proxiedUrl.href,
      ACCOUNT_SERVICE_URL: `http://127.0.0.1:${accountStub.address().port}`,
      INTERNAL_SERVICE_TOKEN: TEST_TOKEN,
      DEPOSIT_EXPIRY_SWEEP_INTERVAL_MS: '40',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (d.toString().includes('Listening')) resolve(); });
    child.once('exit', () => reject(new Error('server exited before listening')));
  });

  // Wait for first warmup batch (2 dials) to hit proxy, plus enough time for expiry sweep ticks to fire
  while (proxy.totalConnections() < 2) await delay(5);
  await delay(120);
  assert.equal(proxy.totalConnections(), 2);

  // Mounted GET /api/services during gated boot must return 503 DB_UNAVAILABLE with zero extra DB dials
  const duringBoot = await fetch(`http://127.0.0.1:${port}/api/services`);
  assert.equal(duringBoot.status, 503);
  assert.deepEqual(await duringBoot.json(), { error: { code: 'DB_UNAVAILABLE' } });
  assert.equal(proxy.totalConnections(), 2);
  assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 503);

  // Open boot barrier -> readiness turns 200 -> /api/services returns 200
  releaseBoot();
  let readyStatus = 0;
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`http://127.0.0.1:${port}/ready`);
    readyStatus = res.status;
    if (readyStatus === 200) break;
    await delay(25);
  }
  assert.equal(readyStatus, 200);
  const afterReady = await fetch(`http://127.0.0.1:${port}/api/services`);
  assert.equal(afterReady.status, 200);
  assert.deepEqual(await afterReady.json(), { items: [], limit: 20, offset: 0 });

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
});

test('real PG17 invalidates /ready after 9 of 10 backends are terminated and re-warms to 10 without disrupting held LISTEN client', { timeout: 25000 }, async (t) => {
  const db = await createDisposableDatabase(ROOT.href);
  const observer = createPool(db.url);
  t.after(async () => {
    await observer.end();
    await db.drop();
  });

  const accountStub = createApp({ pool: { query: async () => ({ rows: [] }), connect: async () => {} } }).listen(0, '127.0.0.1');
  await once(accountStub, 'listening');
  t.after(() => new Promise((done) => { accountStub.closeAllConnections?.(); accountStub.close(done); }));

  const pool = createPool(db.url, { min: 10, max: 10 });
  let held = null;
  let eviction;
  t.after(async () => {
    eviction?.release();
    try { held?.release(); } catch { /* already released */ }
    if (!pool.ended) await pool.end();
  });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());

  const appServer = createApp({
    pool,
    accountServiceUrl: `http://127.0.0.1:${accountStub.address().port}`,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
  }).listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  t.after(() => new Promise((done) => { appServer.closeAllConnections?.(); appServer.close(done); }));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;

  await readiness.startWarm();
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);

  // Borrow 1 client (occupancy / LISTEN simulation) -> /ready must remain 200
  held = await pool.connect();
  const heldPid = held.processID;
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);

  eviction = holdReplacements(pool, 9);
  // Terminate the 9 idle backends on PG17
  const { rows: [{ terminated }] } = await observer.query(
    'SELECT count(*)::int AS terminated FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND pid <> $2) t',
    [db.name, heldPid],
  );
  assert.equal(terminated, 9);
  await eviction.removed;

  assert.equal(readiness.ready, false);
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 503);

  eviction.release();
  // Probe until automatic refill completes.
  let status = 0;
  for (let i = 0; i < 80; i += 1) {
    status = (await fetch(`${baseUrl}/ready`)).status;
    if (status === 200) break;
    await delay(25);
  }
  assert.equal(status, 200);
  const { rows: [{ activeCount }] } = await observer.query(
    'SELECT count(*)::int AS "activeCount" FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [db.name],
  );
  assert.equal(activeCount, 10);
  await held.query('SELECT 1');
  held.release();
});

test('real PG17 /ready rechecks readiness after identity await and returns 503 when 9 backends are evicted mid-probe', { timeout: 25000 }, async (t) => {
  const db = await createDisposableDatabase(ROOT.href);
  const observer = createPool(db.url);
  t.after(async () => {
    await observer.end();
    await db.drop();
  });

  let holdIdentity = false;
  let signalIdentityReached;
  const identityReached = new Promise((resolve) => { signalIdentityReached = resolve; });
  let releaseIdentity;
  const identityBarrier = new Promise((resolve) => { releaseIdentity = resolve; });
  t.after(() => releaseIdentity?.());

  const http = await import('node:http');
  const accountStub = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ready') {
      if (holdIdentity) {
        signalIdentityReached();
        await identityBarrier;
      }
      return res.end(JSON.stringify({ status: 'ready' }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
  }).listen(0, '127.0.0.1');
  await once(accountStub, 'listening');
  t.after(() => new Promise((done) => { accountStub.closeAllConnections?.(); accountStub.close(done); }));

  const pool = createPool(db.url, { min: 10, max: 10 });
  let held = null;
  let eviction;
  t.after(async () => {
    eviction?.release();
    try { held?.release(); } catch { /* already released */ }
    if (!pool.ended) await pool.end();
  });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());

  const appServer = createApp({
    pool,
    accountServiceUrl: `http://127.0.0.1:${accountStub.address().port}`,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
    isAdmitted: () => readiness.isAdmitted(),
  }).listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  t.after(() => new Promise((done) => { appServer.closeAllConnections?.(); appServer.close(done); }));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;

  await readiness.startWarm();
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);

  held = await pool.connect();
  await held.query('LISTEN r2_audit');
  const heldPid = held.processID;

  holdIdentity = true;
  const inFlightReady = fetch(`${baseUrl}/ready`);
  await identityReached;
  eviction = holdReplacements(pool, 9);

  const { rows: [{ terminated }] } = await observer.query(
    'SELECT count(*)::int AS terminated FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND pid <> $2) t',
    [db.name, heldPid],
  );
  assert.equal(terminated, 9);
  await eviction.removed;

  releaseIdentity();
  const res = await inFlightReady;
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { status: 'unavailable' });

  eviction.release();
  holdIdentity = false;
  let status = 0;
  for (let i = 0; i < 80; i += 1) {
    status = (await fetch(`${baseUrl}/ready`)).status;
    if (status === 200) break;
    await delay(25);
  }
  assert.equal(status, 200);
  const { rows: [{ activeCount }] } = await observer.query(
    'SELECT count(*)::int AS "activeCount" FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [db.name],
  );
  assert.equal(activeCount, 10);
  await held.query('SELECT 1');
  held.release();
});

test('real PG17 mounted SSE last-unsubscribe keeps booking API 200 with 9 healthy backends while /ready recovers to 10', { timeout: 25000 }, async (t) => {
  const db = await createDisposableDatabase(ROOT.href);
  const observer = createPool(db.url);
  t.after(async () => {
    await observer.end();
    await db.drop();
  });

  await observer.query(`
    CREATE SCHEMA IF NOT EXISTS dispatch;
    CREATE TABLE IF NOT EXISTS dispatch.services (
      id uuid PRIMARY KEY,
      code text NOT NULL,
      name text NOT NULL,
      unit text NOT NULL,
      machine_type text NOT NULL,
      active boolean NOT NULL DEFAULT true,
      description text,
      price_per_ha_vnd bigint NOT NULL,
      data_label text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dispatch.user_notifications (
      id bigint PRIMARY KEY,
      recipient_user_id uuid NOT NULL,
      event_type text NOT NULL,
      entity_type text NOT NULL,
      entity_id text NOT NULL,
      title text NOT NULL,
      body text NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      read_at timestamptz
    );
  `);

  const http = await import('node:http');
  const accountStub = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ready') return res.end(JSON.stringify({ status: 'ready' }));
    if (req.url === '/internal/introspect') {
      return res.end(JSON.stringify({
        user: { id: '00000000-0000-4000-8000-000000000001', name: 'Farmer', roles: ['farmer'] },
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
  }).listen(0, '127.0.0.1');
  await once(accountStub, 'listening');
  t.after(() => new Promise((done) => { accountStub.closeAllConnections?.(); accountStub.close(done); }));

  const pool = createPool(db.url, { min: 10, max: 10 });
  const replacement = Promise.withResolvers();
  t.after(async () => {
    replacement.resolve();
    if (!pool.ended) await pool.end();
  });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());

  const appServer = createApp({
    pool,
    accountServiceUrl: `http://127.0.0.1:${accountStub.address().port}`,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
    isAdmitted: () => readiness.isAdmitted(),
  }).listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  t.after(() => new Promise((done) => { appServer.closeAllConnections?.(); appServer.close(done); }));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;

  await readiness.startWarm();
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/services`)).status, 200);

  const ac = new globalThis.AbortController();
  t.after(() => ac.abort());
  const sseRes = await fetch(`${baseUrl}/api/events/stream`, {
    headers: { Authorization: 'Bearer dummy-token-value-123456' },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new globalThis.TextDecoder();
  let sseText = '';
  while (!sseText.includes('unread_sync')) {
    const { value, done } = await reader.read();
    if (done) break;
    sseText += decoder.decode(value, { stream: true });
  }
  for (let i = 0; i < 40; i += 1) {
    const { rows: [{ listeners }] } = await observer.query(
      "SELECT count(*)::int AS listeners FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND query = 'LISTEN dispatch_user_notifications'",
      [db.name],
    );
    if (listeners === 1) break;
    await delay(10);
  }

  // Last subscriber disconnects -> shared listener executes client.release(true).
  const started = Promise.withResolvers();
  pool.options.onConnect = () => { started.resolve(); return replacement.promise; };
  const discarded = new Promise((resolve) => {
    const onRelease = (err) => {
      if (err !== true) return;
      pool.off('release', onRelease);
      globalThis.queueMicrotask(() => resolve(pool.totalCount));
    };
    pool.on('release', onRelease);
  });
  await reader.cancel().catch(() => {});
  ac.abort();
  assert.equal(await discarded, 9);
  assert.equal(readiness.ready, false);

  // Booking API must stay 200 while automatic refill is blocked before /ready.
  assert.equal(await Promise.race([started.promise.then(() => true), delay(1000, false)]), true);
  const afterClose = await fetch(`${baseUrl}/api/services`);
  assert.equal(afterClose.status, 200);
  assert.deepEqual(await afterClose.json(), { items: [], limit: 20, offset: 0 });

  // /ready still reports 503 and recovers to 200 with 10 PG17 backends
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 503);
  replacement.resolve();
  let status = 0;
  for (let i = 0; i < 80; i += 1) {
    status = (await fetch(`${baseUrl}/ready`)).status;
    if (status === 200) break;
    await delay(25);
  }
  assert.equal(status, 200);
  const { rows: [{ activeCount }] } = await observer.query(
    'SELECT count(*)::int AS "activeCount" FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [db.name],
  );
  assert.equal(activeCount, 10);
});
