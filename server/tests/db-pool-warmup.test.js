import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { createPool, createPoolReadiness, warmPool } from '../src/db.js';

const SERVER_ENTRY = fileURLToPath(new URL('../src/server.js', import.meta.url));
const TEST_TOKEN = 'test-warmup-internal-service-token-32-chars';

// Controlled PG v3 wire server: optionally pauses handshake per connection so tests can observe
// mid-warm state, connection timeouts, and socket cleanup without sleeping blindly.
function listenControllablePgWire({ onStartup, onSimpleQuery } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = Buffer.alloc(0);
    let ready = false;
    socket.on('data', async (chunk) => {
      if (ready) {
        // SimpleQuery ('Q') or Extended Query ending in Sync ('S') -> return empty CommandComplete + ReadyForQuery
        if (chunk[0] === 0x51) {
          onSimpleQuery?.(chunk.subarray(5, chunk.length - 1).toString('utf8'), socket);
          const tag = Buffer.from('SELECT 1\0', 'utf8');
          const cmd = Buffer.alloc(5 + tag.length);
          cmd[0] = 0x43;
          cmd.writeInt32BE(4 + tag.length, 1);
          tag.copy(cmd, 5);
          socket.write(Buffer.concat([cmd, Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x49])]));
        } else if (chunk[0] === 0x50 || chunk.includes(0x53)) {
          if (chunk.includes('unreadCount')) {
            const name = Buffer.from('unreadCount\0', 'utf8');
            const rowDesc = Buffer.alloc(5 + 2 + name.length + 18);
            rowDesc[0] = 0x54;
            rowDesc.writeInt32BE(rowDesc.length - 1, 1);
            rowDesc.writeInt16BE(1, 5);
            name.copy(rowDesc, 7);
            const metaOffset = 7 + name.length;
            rowDesc.writeInt32BE(0, metaOffset);
            rowDesc.writeInt16BE(0, metaOffset + 4);
            rowDesc.writeInt32BE(23, metaOffset + 6);
            rowDesc.writeInt16BE(4, metaOffset + 10);
            rowDesc.writeInt32BE(-1, metaOffset + 12);
            rowDesc.writeInt16BE(0, metaOffset + 16);
            const dataRow = Buffer.from([0x44, 0x00, 0x00, 0x00, 0x0b, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x30]);
            const tag = Buffer.from('SELECT 1\0', 'utf8');
            const cmd = Buffer.alloc(5 + tag.length);
            cmd[0] = 0x43;
            cmd.writeInt32BE(4 + tag.length, 1);
            tag.copy(cmd, 5);
            socket.write(Buffer.concat([
              Buffer.from([0x31, 0x00, 0x00, 0x00, 0x04]),
              Buffer.from([0x32, 0x00, 0x00, 0x00, 0x04]),
              rowDesc,
              dataRow,
              cmd,
              Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x49]),
            ]));
            return;
          }
          const tag = Buffer.from('SELECT 0\0', 'utf8');
          const cmd = Buffer.alloc(5 + tag.length);
          cmd[0] = 0x43;
          cmd.writeInt32BE(4 + tag.length, 1);
          tag.copy(cmd, 5);
          socket.write(Buffer.concat([
            Buffer.from([0x31, 0x00, 0x00, 0x00, 0x04]), // ParseComplete
            Buffer.from([0x32, 0x00, 0x00, 0x00, 0x04]), // BindComplete
            Buffer.from([0x6e, 0x00, 0x00, 0x00, 0x04]), // NoData
            cmd,
            Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x49]), // ReadyForQuery
          ]));
        }
        return;
      }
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
        if (onStartup) {
          const allow = await onStartup(socket);
          if (allow === false) {
            socket.destroy();
            return;
          }
        }
        if (!socket.destroyed) {
          socket.write(Buffer.from([
            0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00,
            0x5a, 0x00, 0x00, 0x00, 0x05, 0x49,
          ]));
        }
        break;
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `postgresql://fixture:***@127.0.0.1:${port}/fixture_test`,
        openSocketCount: () => sockets.size,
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

async function listenHttp(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => {
    server.closeAllConnections?.();
    server.close(() => done());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('readiness fails with 503 while warming is in progress and turns 200 once warm minimum is reached', { timeout: 15000 }, async (t) => {
  let releaseGate;
  const gatePromise = new Promise((resolve) => { releaseGate = resolve; });
  let seen = 0;
  const wire = await listenControllablePgWire({
    onStartup: async () => {
      seen += 1;
      if (seen === 1) await gatePromise;
      return true;
    },
  });
  t.after(() => wire.close());

  const pool = createPool(wire.url, { min: 4 });
  t.after(async () => { if (!pool.ended) await pool.end(); });
  assert.equal(pool.options.min, 4);
  assert.equal(pool.options.max, 10);

  const readiness = createPoolReadiness(pool);
  const url = await listenHttp(t, createApp({ pool, isReady: () => readiness.isReady() }));

  const warmPromise = readiness.startWarm();
  // Wait until the first handshake hits the gate
  while (seen < 1) await delay(5);

  assert.equal(readiness.warming, true);
  assert.equal(readiness.ready, false);
  assert.equal((await fetch(`${url}/health`)).status, 200);
  const duringWarm = await fetch(`${url}/ready`);
  assert.equal(duringWarm.status, 503);
  assert.deepEqual(await duringWarm.json(), { status: 'unavailable' });

  releaseGate();
  await warmPromise;

  assert.equal(readiness.warming, false);
  assert.equal(readiness.ready, true);
  assert.equal(pool.totalCount, 4);
  assert.equal(pool.idleCount, 4);

  const afterWarm = await fetch(`${url}/ready`);
  assert.equal(afterWarm.status, 200);
  assert.deepEqual(await afterWarm.json(), { status: 'ready' });
});

test('warmed pool retains configured minimum idle connections past idleTimeoutMillis', { timeout: 15000 }, async (t) => {
  const wire = await listenControllablePgWire();
  t.after(() => wire.close());

  const pool = createPool(wire.url, { min: 4, idleTimeoutMillis: 60 });
  t.after(async () => { if (!pool.ended) await pool.end(); });

  const readiness = createPoolReadiness(pool);
  await readiness.startWarm();

  assert.equal(readiness.ready, true);
  assert.equal(pool.totalCount, 4);
  assert.equal(pool.idleCount, 4);

  // Burst above min (8 > 4), then release all and wait past idleTimeoutMillis.
  const burst = await Promise.all(Array.from({ length: 8 }, () => pool.connect()));
  assert.equal(pool.totalCount, 8);
  assert.equal(pool.idleCount, 0);
  for (const client of burst) client.release();

  await delay(180);
  assert.equal(pool.totalCount, 4);
  assert.equal(pool.idleCount, 4);
});

test('connection failure during warm fails closed with bounded cleanup and zero leaked clients or sockets', { timeout: 15000 }, async (t) => {
  let seen = 0;
  let allowAll = false;
  const wire = await listenControllablePgWire({
    onStartup: async () => {
      seen += 1;
      if (!allowAll && seen >= 4) return false; // Fail 4th connection (batch 2, client 2)
      return true;
    },
  });
  t.after(() => wire.close());

  const pool = createPool(wire.url, { min: 6 });
  t.after(async () => { if (!pool.ended) await pool.end(); });

  await assert.rejects(() => warmPool(pool, 6, { concurrency: 2 }));
  await delay(30);
  assert.equal(pool.totalCount, 0);
  assert.equal(pool.idleCount, 0);
  assert.equal(pool.waitingCount, 0);
  assert.equal(wire.openSocketCount(), 0);

  // Readiness gate fails closed when DB is down, throttles retries, and recovers once DB accepts.
  seen = 0;
  const cooldownReadiness = createPoolReadiness(pool, { target: 4, concurrency: 2, retryCooldownMs: 5000 });
  const cooldownUrl = await listenHttp(t, createApp({ pool, isReady: () => cooldownReadiness.isReady() }));
  await cooldownReadiness.startWarm();

  assert.equal(cooldownReadiness.ready, false);
  assert.equal(pool.totalCount, 0);
  assert.equal((await fetch(`${cooldownUrl}/ready`)).status, 503);
  const attemptsDuringCooldown = seen;
  assert.equal((await fetch(`${cooldownUrl}/ready`)).status, 503);
  assert.equal(seen, attemptsDuringCooldown);
  await cooldownReadiness.stop();

  const recoveryReadiness = createPoolReadiness(pool, { target: 4, concurrency: 2, retryCooldownMs: 20 });
  const recoveryUrl = await listenHttp(t, createApp({ pool, isReady: () => recoveryReadiness.isReady() }));
  await recoveryReadiness.startWarm();
  assert.equal(recoveryReadiness.ready, false);

  allowAll = true;
  await delay(30);
  assert.equal((await fetch(`${recoveryUrl}/ready`)).status, 503); // triggers background re-warm
  let recoveredStatus = 0;
  for (let i = 0; i < 40; i += 1) {
    const res = await fetch(`${recoveryUrl}/ready`);
    recoveredStatus = res.status;
    if (recoveredStatus === 200) break;
    await delay(20);
  }
  assert.equal(recoveredStatus, 200);
  assert.equal(pool.totalCount, 4);
  assert.equal(pool.idleCount, 4);
  await recoveryReadiness.stop();
});

test('readiness stop aborts mid-warm cleanly with single-flight startWarm and zero leaks on pool.end()', { timeout: 15000 }, async (t) => {
  let seen = 0;
  let releaseBatch2;
  const batch2Gate = new Promise((resolve) => { releaseBatch2 = resolve; });
  const wire = await listenControllablePgWire({
    onStartup: async () => {
      seen += 1;
      if (seen >= 3) await batch2Gate;
      return true;
    },
  });
  t.after(() => wire.close());

  const pool = createPool(wire.url, { min: 6 });
  const readiness = createPoolReadiness(pool, { concurrency: 2 });

  const p1 = readiness.startWarm();
  const p2 = readiness.startWarm();
  assert.equal(p1, p2); // single-flight

  while (seen < 3) await delay(5);
  const stopPromise = readiness.stop();
  assert.equal(readiness.ready, false);
  assert.equal(readiness.isReady(), false);

  releaseBatch2();
  await stopPromise;
  await pool.end();
  await delay(20);

  assert.equal(pool.totalCount, 0);
  assert.equal(pool.idleCount, 0);
  assert.equal(pool.waitingCount, 0);
  assert.equal(wire.openSocketCount(), 0);
});

test('server.js gates /ready as 503 while warming, reaches 200 with 10 warm connections, and exits 0 on SIGTERM mid-warm', { timeout: 20000 }, async (t) => {
  let seen = 0;
  let releaseGate;
  let gate = new Promise((resolve) => { releaseGate = resolve; });
  const wire = await listenControllablePgWire({
    onStartup: async () => {
      seen += 1;
      if (seen === 1) await gate;
      return true;
    },
  });
  t.after(() => wire.close());

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const accountStub = await listenHttp(t, createApp({ pool: { query: async () => ({ rows: [] }), connect: async () => {} } }));
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      DATABASE_URL: wire.url,
      ACCOUNT_SERVICE_URL: accountStub,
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

  while (seen < 1) await delay(5);
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 503);

  releaseGate();
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`http://127.0.0.1:${port}/ready`);
    if (res.status === 200) break;
    await delay(25);
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 200);
  assert.equal(wire.openSocketCount(), 10);

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);

  // Also verify SIGTERM mid-warm exits 0 cleanly without waiting for full timeout
  seen = 0;
  gate = new Promise((resolve) => { releaseGate = resolve; });
  const port2 = await new Promise((resolve, reject) => {
    const p = net.createServer().listen(0, '127.0.0.1', () => {
      const addr = p.address().port;
      p.close(() => resolve(addr));
    });
    p.on('error', reject);
  });
  const child2 = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port2),
      DATABASE_URL: wire.url,
      ACCOUNT_SERVICE_URL: accountStub,
      INTERNAL_SERVICE_TOKEN: TEST_TOKEN,
      DEPOSIT_EXPIRY_SWEEP_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child2.exitCode === null) child2.kill('SIGKILL'); });
  await new Promise((resolve, reject) => {
    child2.stdout.on('data', (d) => { if (d.toString().includes('Listening')) resolve(); });
    child2.once('exit', () => reject(new Error('server2 exited before listening')));
  });
  while (seen < 1) await delay(5);
  const exited2 = once(child2, 'exit');
  child2.kill('SIGTERM');
  // Unblock handshake after SIGTERM just in case, or verify timeout bounds exit
  await delay(50);
  releaseGate();
  assert.deepEqual(await exited2, [0, null]);
});

test('warm-owned client disconnect while batch peer is gated (prior batch and fast/slow same-batch) does not crash and recovers cleanly', { timeout: 15000 }, async (t) => {
  // Case A: prior-batch held client disconnects while batch 2 handshakes are gated
  let seen = 0;
  const socketsByIndex = [];
  let releaseBatch2;
  let batch2Gate = new Promise((resolve) => { releaseBatch2 = resolve; });
  let gateBatch2 = true;
  const wire = await listenControllablePgWire({
    onStartup: async (socket) => {
      seen += 1;
      const idx = seen;
      socketsByIndex[idx] = socket;
      if (gateBatch2 && idx >= 3) await batch2Gate;
      return true;
    },
  });
  t.after(() => wire.close());

  const pool = createPool(wire.url, { min: 4 });
  t.after(async () => { if (!pool.ended) await pool.end(); });
  const readiness = createPoolReadiness(pool, { target: 4, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());
  const url = await listenHttp(t, createApp({ pool, isReady: () => readiness.isReady() }));

  const firstAttempt = readiness.startWarm();
  while (seen < 4) await delay(5);
  await delay(20); // batch 1 (sockets 1,2) established; batch 2 (sockets 3,4) gated

  // Cut established warm socket #1 while batch 2 is still gated
  socketsByIndex[1].destroy();
  await delay(30);
  assert.equal((await fetch(`${url}/ready`)).status, 503);

  releaseBatch2();
  await firstAttempt;
  await delay(20);
  assert.equal(readiness.ready, false);
  assert.equal(pool.totalCount, 0);
  assert.equal(pool.idleCount, 0);
  assert.equal(wire.openSocketCount(), 0);

  // Case B: fast/slow same-batch case — socket 1 of batch 1 finishes fast while peer socket 2 is gated, then socket 1 closes
  gateBatch2 = false;
  seen = 0;
  let releasePeer;
  const peerGate = new Promise((resolve) => { releasePeer = resolve; });
  const wire2 = await listenControllablePgWire({
    onStartup: async (socket) => {
      seen += 1;
      const idx = seen;
      socketsByIndex[idx] = socket;
      if (idx === 2) await peerGate;
      return true;
    },
  });
  t.after(() => wire2.close());

  const pool2 = createPool(wire2.url, { min: 2 });
  t.after(async () => { if (!pool2.ended) await pool2.end(); });
  const readiness2 = createPoolReadiness(pool2, { target: 2, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness2.stop());
  const url2 = await listenHttp(t, createApp({ pool: pool2, isReady: () => readiness2.isReady() }));

  const sameBatchAttempt = readiness2.startWarm();
  while (seen < 2) await delay(5);
  await delay(20); // socket 1 settled fast inside Promise.allSettled; socket 2 still gated

  socketsByIndex[1].destroy();
  await delay(30);
  assert.equal((await fetch(`${url2}/ready`)).status, 503);

  releasePeer();
  await sameBatchAttempt;
  await delay(20);
  assert.equal(readiness2.ready, false);
  assert.equal(pool2.totalCount, 0);
  assert.equal(pool2.idleCount, 0);
  assert.equal(wire2.openSocketCount(), 0);

  // Recovery succeeds on subsequent readiness probe after cooldown
  await delay(30);
  assert.equal((await fetch(`${url2}/ready`)).status, 503); // triggers bounded recovery
  let readyStatus = 0;
  for (let i = 0; i < 40; i += 1) {
    const res = await fetch(`${url2}/ready`);
    readyStatus = res.status;
    if (readyStatus === 200) break;
    await delay(20);
  }
  assert.equal(readyStatus, 200);
  assert.equal(pool2.totalCount, 2);
  assert.equal(pool2.idleCount, 2);

  // Verify warm error listeners were detached: checked-out client has 0 error listeners and pool.query rejects on drop
  const client = await pool2.connect();
  assert.equal(client.listenerCount('error'), 0);
  client.release();
  await assert.rejects(async () => {
    const q = pool2.query('SELECT 1');
    // Delay response in wire or close socket underneath active query
    for (const s of socketsByIndex.filter(Boolean)) {
      if (!s.destroyed) s.destroy();
    }
    await q;
  });
});

test('mounted booking DB routes fail closed without extra DB dials while warming while /health, /ready, and account gateway stay on contract', { timeout: 15000 }, async (t) => {
  let seen = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const wire = await listenControllablePgWire({
    onStartup: async () => {
      seen += 1;
      if (seen <= 2) await gate;
      return true;
    },
  });
  t.after(() => wire.close());

  const http = await import('node:http');
  const stubServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ready') return res.end(JSON.stringify({ status: 'ready' }));
    if (req.url === '/api/me') return res.end(JSON.stringify({ user: { id: '00000000-0000-4000-8000-000000000001' } }));
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
  }).listen(0, '127.0.0.1');
  await once(stubServer, 'listening');
  t.after(() => new Promise((done) => { stubServer.closeAllConnections?.(); stubServer.close(done); }));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;

  const pool = createPool(wire.url, { min: 4 });
  t.after(async () => { if (!pool.ended) await pool.end(); });
  const readiness = createPoolReadiness(pool, { target: 4, concurrency: 2 });
  t.after(() => readiness.stop());

  const url = await listenHttp(t, createApp({
    pool,
    accountServiceUrl: stubUrl,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
  }));

  const warmPromise = readiness.startWarm();
  while (seen < 2) await delay(5);
  await delay(20);
  const dialsBeforeRequests = seen;
  assert.equal(dialsBeforeRequests, 2);

  // /health stays 200, /ready stays 503, /api/me goes to account gateway, /api/services fails closed with 0 extra dials
  assert.equal((await fetch(`${url}/health`)).status, 200);
  assert.equal((await fetch(`${url}/ready`)).status, 503);
  const meRes = await fetch(`${url}/api/me`, { headers: { Authorization: 'Bearer dummy-token-value-123456' } });
  assert.equal(meRes.status, 200);

  const servicesDuringBoot = await fetch(`${url}/api/services`);
  assert.equal(servicesDuringBoot.status, 503);
  assert.deepEqual(await servicesDuringBoot.json(), { error: { code: 'DB_UNAVAILABLE' } });
  assert.equal(seen, dialsBeforeRequests);

  releaseGate();
  await warmPromise;
  assert.equal((await fetch(`${url}/ready`)).status, 200);
  const servicesAfterReady = await fetch(`${url}/api/services`);
  assert.equal(servicesAfterReady.status, 200);
  assert.deepEqual(await servicesAfterReady.json(), { items: [], limit: 20, offset: 0 });
});

test('totalCount === 10 with six still-connecting clients stays 503 until all 10 connections are established and identity is ready', { timeout: 15000 }, async (t) => {
  let seen = 0;
  let releaseBatch2;
  const batch2Gate = new Promise((resolve) => { releaseBatch2 = resolve; });
  let releaseIndependent;
  const independentGate = new Promise((resolve) => { releaseIndependent = resolve; });
  t.after(() => { releaseBatch2?.(); releaseIndependent?.(); });

  const wire = await listenControllablePgWire({
    onStartup: async () => {
      seen += 1;
      const idx = seen;
      if (idx === 3 || idx === 4) await batch2Gate;
      else if (idx >= 5 && idx <= 10) await independentGate;
      return true;
    },
  });
  t.after(() => wire.close());

  const http = await import('node:http');
  let identityStatus = 503;
  const identityServer = http.createServer((_req, res) => {
    res.statusCode = identityStatus;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: identityStatus === 200 ? 'ready' : 'unavailable' }));
  }).listen(0, '127.0.0.1');
  await once(identityServer, 'listening');
  t.after(() => new Promise((done) => { identityServer.closeAllConnections?.(); identityServer.close(done); }));
  const identityUrl = `http://127.0.0.1:${identityServer.address().port}`;

  const pool = createPool(wire.url, { min: 10 });
  t.after(async () => { if (!pool.ended) await pool.end(); });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2 });
  t.after(() => readiness.stop());

  const url = await listenHttp(t, createApp({
    pool,
    accountServiceUrl: identityUrl,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
  }));

  const warmPromise = readiness.startWarm();
  while (seen < 4) await delay(5); // 2 established, 2 in batch2 gated

  // Force 6 independent checkouts while batch2 is gated -> totalCount === 10
  const independent = Array.from({ length: 6 }, () => pool.connect());
  while (seen < 10) await delay(5);
  assert.equal(pool.totalCount, 10);

  // Open only batch2 (4 established + 6 still connecting = totalCount 10)
  releaseBatch2();
  await delay(50);
  assert.equal(pool.totalCount, 10);
  assert.equal(readiness.ready, false);
  assert.equal((await fetch(`${url}/ready`)).status, 503);

  // Open the 6 independent handshakes, keeping identity 503 first
  releaseIndependent();
  const extraClients = await Promise.all(independent);
  await warmPromise;
  for (const c of extraClients) c.release();

  assert.equal(readiness.ready, true);
  assert.equal((await fetch(`${url}/ready`)).status, 503); // identity dependency still 503

  identityStatus = 200;
  assert.equal((await fetch(`${url}/ready`)).status, 200);
});

test('evicting 9 of 10 connections invalidates /ready to 503 until replaced while normal occupancy and LISTEN checkout do not', { timeout: 15000 }, async (t) => {
  const sockets = [];
  const wire = await listenControllablePgWire({
    onStartup: async (socket) => {
      sockets.push(socket);
      return true;
    },
  });
  t.after(() => wire.close());

  const http = await import('node:http');
  const stubServer = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ready' }));
  }).listen(0, '127.0.0.1');
  await once(stubServer, 'listening');
  t.after(() => new Promise((done) => { stubServer.closeAllConnections?.(); stubServer.close(done); }));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;

  const pool = createPool(wire.url, { min: 10, max: 10 });
  const cleanupClients = [];
  let eviction;
  t.after(async () => {
    eviction?.release();
    for (const c of cleanupClients) {
      try { c.release(); } catch { /* already released */ }
    }
    if (!pool.ended) await pool.end();
  });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());

  const url = await listenHttp(t, createApp({
    pool,
    accountServiceUrl: stubUrl,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
  }));

  await readiness.startWarm();
  assert.equal((await fetch(`${url}/ready`)).status, 200);

  // Full occupancy (all 10 checked out, idleCount === 0) must NOT invalidate readiness
  const heldAll = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
  cleanupClients.push(...heldAll);
  assert.equal(pool.idleCount, 0);
  assert.equal(readiness.ready, true);
  assert.equal(readiness.isReady(), true);

  // Keep 1 client checked out (e.g. LISTEN) and return 9 to idle -> /ready stays 200
  const listenClient = heldAll[0];
  for (let i = 1; i < heldAll.length; i += 1) heldAll[i].release();
  assert.equal(readiness.ready, true);
  assert.equal((await fetch(`${url}/ready`)).status, 200);

  eviction = holdReplacements(pool, 9);
  // Evict the 9 idle connections on the wire while keeping listenClient's socket intact
  const listenSocket = listenClient.connection.stream;
  let evicted = 0;
  for (const s of sockets) {
    if (s.remotePort !== listenSocket.localPort && !s.destroyed) {
      s.destroy();
      evicted += 1;
    }
  }
  assert.equal(evicted, 9);
  await eviction.removed;

  assert.equal(readiness.ready, false);
  assert.equal((await fetch(`${url}/ready`)).status, 503);

  eviction.release();
  // Probe until automatic refill completes.
  let readyStatus = 0;
  for (let i = 0; i < 60; i += 1) {
    readyStatus = (await fetch(`${url}/ready`)).status;
    if (readyStatus === 200) break;
    await delay(15);
  }
  assert.equal(readyStatus, 200);
  assert.equal(pool.totalCount, 10);
  await listenClient.query('SELECT 1');
  listenClient.release();
});

test('in-flight /ready rechecks pool readiness after identity await and returns 503 when evicted mid-probe', { timeout: 15000 }, async (t) => {
  const sockets = [];
  const wire = await listenControllablePgWire({
    onStartup: async (socket) => {
      sockets.push(socket);
      return true;
    },
  });
  t.after(() => wire.close());

  let holdIdentity = false;
  let signalIdentityReached;
  const identityReached = new Promise((resolve) => { signalIdentityReached = resolve; });
  let releaseIdentity;
  const identityBarrier = new Promise((resolve) => { releaseIdentity = resolve; });
  t.after(() => releaseIdentity?.());

  const http = await import('node:http');
  const stubServer = http.createServer(async (req, res) => {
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
  await once(stubServer, 'listening');
  t.after(() => new Promise((done) => { stubServer.closeAllConnections?.(); stubServer.close(done); }));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;

  const pool = createPool(wire.url, { min: 10, max: 10 });
  let held = null;
  let eviction;
  t.after(async () => {
    eviction?.release();
    try { held?.release(); } catch { /* already released */ }
    if (!pool.ended) await pool.end();
  });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());

  const url = await listenHttp(t, createApp({
    pool,
    accountServiceUrl: stubUrl,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
    isAdmitted: () => readiness.isAdmitted(),
  }));

  await readiness.startWarm();
  assert.equal((await fetch(`${url}/ready`)).status, 200);

  held = await pool.connect();
  await held.query('LISTEN r2_audit');
  const heldSocket = held.connection.stream;

  holdIdentity = true;
  const inFlightReady = fetch(`${url}/ready`);
  await identityReached;
  eviction = holdReplacements(pool, 9);

  for (const s of sockets) {
    if (s.remotePort !== heldSocket.localPort && !s.destroyed) s.destroy();
  }
  await eviction.removed;

  releaseIdentity();
  const res = await inFlightReady;
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { status: 'unavailable' });

  eviction.release();
  holdIdentity = false;
  let recovered = 0;
  for (let i = 0; i < 60; i += 1) {
    recovered = (await fetch(`${url}/ready`)).status;
    if (recovered === 200) break;
    await delay(15);
  }
  assert.equal(recovered, 200);
  assert.equal(pool.totalCount, 10);
  held.release();
});

test('admitted pool replaces a client released with error without a readiness probe', { timeout: 5000 }, async (t) => {
  let seen = 0;
  const wire = await listenControllablePgWire({ onStartup: () => { seen += 1; } });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool);
  t.after(async () => { await readiness.stop(); await pool.end(); });

  assert.equal(readiness.isAdmitted(), false);
  assert.equal(pool.totalCount, 0);
  await readiness.startWarm();
  assert.equal(seen, 10);
  (await pool.connect()).release(true);
  assert.equal(readiness.ready, false);
  assert.equal(readiness.isAdmitted(), true);
  for (let i = 0; i < 100 && !readiness.ready; i += 1) await delay(5);
  assert.equal(seen, 11, 'missing background dial at 9/10 without /ready');
  assert.equal(readiness.ready, true);
  assert.equal(pool.idleCount, 10);
});

test('/ready recovers immediately when a foreground handshake fills the last slot', { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let dials = 0;
  const wire = await listenControllablePgWire({ onStartup: () => {
    if (++dials <= 10) return;
    started.resolve();
    return gate.promise;
  } });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool, { retryCooldownMs: 30000 });
  const held = [];
  let foreground;
  t.after(async () => {
    gate.resolve();
    for (const client of held) client.release();
    await foreground?.catch(() => {});
    await readiness.stop();
    await pool.end();
  });
  const url = await listenHttp(t, createApp({ pool, isReady: readiness.isReady, isAdmitted: readiness.isAdmitted }));
  await readiness.startWarm();
  assert.equal((await fetch(`${url}/ready`)).status, 200);

  for (let i = 0; i < 10; i += 1) held.push(await pool.connect());
  held.pop().release(true);
  foreground = pool.query('SELECT 1');
  foreground.catch(() => {});
  await started.promise;
  assert.equal(pool.totalCount, 10, 'foreground must reserve the last slot before refill');
  assert.equal((await fetch(`${url}/ready`)).status, 503);
  assert.equal(readiness.isAdmitted(), true);
  for (const client of held.splice(0)) client.release();
  assert.equal(pool.idleCount, 9);

  gate.resolve();
  await foreground;
  assert.equal(pool.idleCount, 10);
  assert.equal(dials, 11, 'only the foreground replacement should dial');
  assert.equal((await fetch(`${url}/ready`)).status, 200, 'no cooldown when no refill dial failed');
});

test('a successful admitted refill schedules another batch after a second eviction', { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const firstRefill = Promise.withResolvers();
  const secondRefill = Promise.withResolvers();
  let dials = 0;
  const wire = await listenControllablePgWire({ onStartup: () => {
    if (++dials === 11) {
      started.resolve();
      return firstRefill.promise;
    }
    if (dials === 12) return secondRefill.promise;
  } });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool, { retryCooldownMs: 30000 });
  t.after(async () => {
    firstRefill.resolve();
    secondRefill.resolve();
    await readiness.stop();
    await pool.end();
  });

  await readiness.startWarm();
  (await pool.connect()).release(true);
  await started.promise;
  assert.equal(dials, 11);
  assert.equal(pool.idleCount, 9);
  (await pool.connect()).release(true);
  assert.equal(pool.idleCount, 8);
  firstRefill.resolve();

  // No /ready probe or foreground checkout should be needed to make progress.
  for (let i = 0; i < 100 && dials < 12; i += 1) await delay(5);
  assert.equal(dials, 12, 'successful refill must not apply dial-error cooldown');
  assert.equal(pool.idleCount, 9);
  assert.equal(readiness.ready, false);
  assert.equal(readiness.admitted, true);
  secondRefill.resolve();
  for (let i = 0; i < 100 && !readiness.ready; i += 1) await delay(5);
  assert.equal(readiness.ready, true);
  assert.equal(pool.idleCount, 10);
  assert.equal(dials, 12);
});

test('successful dials that close before release retry at a bounded pace', { timeout: 5000 }, async (t) => {
  let dials = 0;
  const wire = await listenControllablePgWire({ onStartup: () => { dials += 1; } });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool, { retryCooldownMs: 30000 });
  t.after(async () => { await readiness.stop(); await pool.end(); });
  await readiness.startWarm();

  const closeOnConnect = (client) => { void client.end(); };
  pool.on('connect', closeOnConnect);
  (await pool.connect()).release(true);
  await delay(350);
  assert.ok(dials >= 12 && dials <= 15, `expected paced retry, saw ${dials - 10} dials`);
  assert.equal(readiness.ready, false);
  assert.equal(readiness.admitted, true);

  pool.off('connect', closeOnConnect);
  for (let i = 0; i < 100 && !readiness.ready; i += 1) await delay(5);
  assert.equal(readiness.ready, true);
  assert.equal(pool.idleCount, 10);
});

test('stop cancels a pending admitted refill', { timeout: 5000 }, async (t) => {
  let seen = 0;
  const wire = await listenControllablePgWire({ onStartup: () => { seen += 1; } });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool);
  await readiness.startWarm();
  (await pool.connect()).release(true);
  await readiness.stop();
  await delay(20);
  assert.equal(seen, 10);
  assert.equal(readiness.warming, false);
  assert.equal(readiness.ready, false);
  await pool.end();
  assert.equal(pool.waitingCount, 0);
});

test('stop drains a stalled admitted refill within the driver timeout', { timeout: 6500 }, async (t) => {
  const stalled = Promise.withResolvers();
  let seen = 0;
  const wire = await listenControllablePgWire({ onStartup: () => {
    if (++seen <= 10) return;
    stalled.resolve();
    return new Promise(() => {});
  } });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool);
  await readiness.startWarm();
  (await pool.connect()).release(true);
  await stalled.promise;
  assert.equal(readiness.warming, true);
  assert.equal(readiness.isReady(), false);
  const start = Date.now();
  await readiness.stop();
  assert.ok(Date.now() - start < pool.options.connectionTimeoutMillis + 500);
  await pool.end();
  await delay(20);
  assert.equal(seen, 11);
  assert.equal(pool.totalCount, 0);
  assert.equal(pool.waitingCount, 0);
  assert.equal(wire.openSocketCount(), 0);
});

test('admitted refill retries after cooldown without a probe', { timeout: 5000 }, async (t) => {
  const cooldownMs = 160;
  const dialTimes = [];
  const wire = await listenControllablePgWire({
    onStartup: () => {
      dialTimes.push(Date.now());
      return dialTimes.length !== 11;
    },
  });
  t.after(() => wire.close());
  const pool = createPool(wire.url, { min: 10 });
  const readiness = createPoolReadiness(pool, { retryCooldownMs: cooldownMs });
  t.after(async () => { await readiness.stop(); await pool.end(); });
  await readiness.startWarm();
  (await pool.connect()).release(true);
  for (let i = 0; i < 100 && dialTimes.length < 11; i += 1) await delay(5);
  assert.equal(dialTimes.length, 11);
  assert.equal(readiness.ready, false);
  for (let i = 0; i < 160 && !readiness.ready; i += 1) await delay(5);
  assert.ok(dialTimes.length >= 12, 'missing automatic retry after failed refill');
  assert.ok(dialTimes[11] - dialTimes[10] >= cooldownMs);
  assert.equal(readiness.ready, true);
  assert.equal(pool.idleCount, 10);
});

test('mounted SSE last-unsubscribe keeps booking API 200 once startup admission latches while /ready recovers to 10 and stop closes admission', { timeout: 15000 }, async (t) => {
  let listenSeen = 0;
  let dials = 0;
  let releaseReplacement;
  let signalReplacement;
  const replacementGate = new Promise((resolve) => { releaseReplacement = resolve; });
  const replacementStarted = new Promise((resolve) => { signalReplacement = resolve; });
  const wire = await listenControllablePgWire({
    onStartup: () => {
      if (++dials <= 10) return;
      signalReplacement();
      return replacementGate;
    },
    onSimpleQuery: (sql) => {
      if (sql.includes('LISTEN dispatch_user_notifications')) listenSeen += 1;
    },
  });
  t.after(() => wire.close());

  const http = await import('node:http');
  const stubServer = http.createServer((req, res) => {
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
  await once(stubServer, 'listening');
  t.after(() => new Promise((done) => { stubServer.closeAllConnections?.(); stubServer.close(done); }));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;

  const pool = createPool(wire.url, { min: 10, max: 10 });
  t.after(async () => { if (!pool.ended) await pool.end(); });
  const readiness = createPoolReadiness(pool, { target: 10, concurrency: 2, retryCooldownMs: 20 });
  t.after(() => readiness.stop());

  const url = await listenHttp(t, createApp({
    pool,
    accountServiceUrl: stubUrl,
    internalServiceToken: TEST_TOKEN,
    isReady: () => readiness.isReady(),
    isAdmitted: () => readiness.isAdmitted(),
  }));

  assert.equal(readiness.admitted, false);
  assert.equal(readiness.isAdmitted(), false);
  assert.equal((await fetch(`${url}/api/services`)).status, 503);

  await readiness.startWarm();
  assert.equal(readiness.admitted, true);
  assert.equal(readiness.isAdmitted(), true);
  assert.equal((await fetch(`${url}/ready`)).status, 200);
  assert.equal((await fetch(`${url}/api/services`)).status, 200);

  const ac = new globalThis.AbortController();
  t.after(() => ac.abort());
  const sseRes = await fetch(`${url}/api/events/stream`, {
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
  while (listenSeen < 1) await delay(5);

  // Close the last SSE stream -> shared listener calls client.release(true)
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
  assert.equal(readiness.admitted, true);
  assert.equal(readiness.isAdmitted(), true);

  // Replacement must start without /ready; while blocked, foreground API still uses healthy clients.
  assert.equal(await Promise.race([replacementStarted.then(() => true), delay(1000, false)]), true);
  const servicesAfterClose = await fetch(`${url}/api/services`, { signal: globalThis.AbortSignal.timeout(1000) });
  assert.equal(servicesAfterClose.status, 200);
  assert.deepEqual(await servicesAfterClose.json(), { items: [], limit: 20, offset: 0 });
  assert.equal((await fetch(`${url}/ready`)).status, 503);
  releaseReplacement();
  let recovered = 0;
  for (let i = 0; i < 60; i += 1) {
    recovered = (await fetch(`${url}/ready`)).status;
    if (recovered === 200) break;
    await delay(15);
  }
  assert.equal(recovered, 200);
  assert.equal(pool.totalCount, 10);

  await readiness.stop();
  assert.equal(readiness.admitted, false);
  assert.equal(readiness.isAdmitted(), false);
  assert.equal((await fetch(`${url}/api/services`)).status, 503);
  assert.equal((await fetch(`${url}/ready`)).status, 503);
});
