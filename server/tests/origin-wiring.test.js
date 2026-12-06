import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { readBookingConfig, readPublicAppOrigin } from '../src/config.js';
import { readAccountConfig } from '../src/account-server.js';

const SERVER_ENTRY = fileURLToPath(new URL('../src/server.js', import.meta.url));
const ACCOUNT_ENTRY = fileURLToPath(new URL('../src/account-server.js', import.meta.url));
const TOKEN = 'origin-wiring-internal-service-token-0123456789';
const DB_URL = 'postgresql://test:***@127.0.0.1:1/app';

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function spawnService(t, entry, env, readyPattern = /listening/i) {
  const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  let stderr = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (readyPattern.test(stdout)) resolve();
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('exit', (code) => reject(new Error(`process exited early (${code}): ${stderr}`)));
    child.on('error', reject);
  });
  return { child, stdout, stderr };
}

test('readPublicAppOrigin, readBookingConfig, and readAccountConfig validate PUBLIC_APP_ORIGIN', () => {
  assert.equal(readPublicAppOrigin({}), null);
  assert.equal(readPublicAppOrigin({ PUBLIC_APP_ORIGIN: 'http://127.0.0.1:3000' }), 'http://127.0.0.1:3000');
  assert.equal(readPublicAppOrigin({ PUBLIC_APP_ORIGIN: 'https://app.example.test', NODE_ENV: 'production' }), 'https://app.example.test');
  for (const bad of ['', 'http://127.0.0.1:3000', 'http://app.example.test', 'https://app.example.test/v2']) {
    assert.throws(() => readPublicAppOrigin({ PUBLIC_APP_ORIGIN: bad, NODE_ENV: 'production' }), /PUBLIC_APP_ORIGIN/);
  }

  const bookingCfg = readBookingConfig({
    DATABASE_URL: DB_URL,
    ACCOUNT_SERVICE_URL: 'http://127.0.0.1:3001',
    INTERNAL_SERVICE_TOKEN: TOKEN,
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
    NODE_ENV: 'production',
  });
  assert.equal(bookingCfg.allowedOrigin, 'https://app.example.test');

  const accountCfg = readAccountConfig({
    DATABASE_URL: DB_URL,
    INTERNAL_SERVICE_TOKEN: TOKEN,
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
    NODE_ENV: 'production',
  });
  assert.equal(accountCfg.allowedOrigin, 'https://app.example.test');
});

test('createApp wires allowedOrigin into account gateway and refuses spoofed Host/Forwarded headers', async (t) => {
  const peerCalls = [];
  const peer = express();
  peer.use(express.json());
  peer.use((req, res) => {
    peerCalls.push(`${req.method} ${req.path}`);
    res.status(200).json({ ok: true });
  });
  const accountServiceUrl = await listen(t, peer);
  const noDb = { query: async () => ({ rows: [] }), connect: async () => { throw new Error('unused'); } };
  const appUrl = await listen(t, createApp({
    pool: noDb,
    accountServiceUrl,
    internalServiceToken: TOKEN,
    allowedOrigin: 'https://app.example.test',
  }));

  const evil = await fetch(`${appUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      'x-forwarded-host': 'evil.example',
      forwarded: 'host=evil.example;proto=https',
      'x-forwarded-proto': 'https',
      origin: 'https://evil.example',
    },
    body: JSON.stringify({ email: 'a@example.test', password: 'correct horse battery' }),
  });
  assert.equal(evil.status, 403);
  assert.deepEqual(await evil.json(), { error: { code: 'CROSS_ORIGIN_REQUEST' } });
  assert.equal(peerCalls.length, 0);

  const trusted = await fetch(`${appUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'internal-gateway.local:3000',
      origin: 'https://app.example.test',
    },
    body: JSON.stringify({ email: 'a@example.test', password: 'correct horse battery' }),
  });
  assert.equal(trusted.status, 200);
  assert.deepEqual(peerCalls, ['POST /api/auth/login']);
});

test('production createApp with missing origin keeps /health ok and fails closed on email/auth routes without Host fallback', async (t) => {
  const before = process.env.NODE_ENV;
  const beforeOrigin = process.env.PUBLIC_APP_ORIGIN;
  t.after(() => {
    if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
    if (beforeOrigin === undefined) delete process.env.PUBLIC_APP_ORIGIN; else process.env.PUBLIC_APP_ORIGIN = beforeOrigin;
  });
  process.env.NODE_ENV = 'production';
  delete process.env.PUBLIC_APP_ORIGIN;

  const peerCalls = [];
  const peer = express();
  peer.use(express.json());
  peer.use((req, res) => { peerCalls.push(req.path); res.json({ ok: true }); });
  const accountServiceUrl = await listen(t, peer);
  const noDb = { query: async () => ({ rows: [] }), connect: async () => { throw new Error('unused'); } };
  const appUrl = await listen(t, createApp({
    pool: noDb,
    accountServiceUrl,
    internalServiceToken: TOKEN,
  }));

  assert.equal((await fetch(`${appUrl}/health`)).status, 200);

  const spoofedLogin = await fetch(`${appUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      'x-forwarded-proto': 'https',
      forwarded: 'host=evil.example;proto=https',
      origin: 'https://evil.example',
    },
    body: JSON.stringify({ email: 'a@example.test', password: 'correct horse battery' }),
  });
  assert.equal(spoofedLogin.status, 403);
  assert.equal(peerCalls.length, 0);

  const emailNoOrigin = await fetch(`${appUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(emailNoOrigin.status, 503);
  assert.equal(peerCalls.length, 0);

  // Direct createApp() picks up PUBLIC_APP_ORIGIN from process.env when allowedOrigin is omitted
  process.env.PUBLIC_APP_ORIGIN = 'https://app.example.test';
  const envOriginUrl = await listen(t, createApp({
    pool: noDb,
    accountServiceUrl,
    internalServiceToken: TOKEN,
  }));
  const envEvil = await fetch(`${envOriginUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      origin: 'https://evil.example',
    },
    body: '{}',
  });
  assert.equal(envEvil.status, 403);
  const envOk = await fetch(`${envOriginUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'internal.local',
      origin: 'https://app.example.test',
    },
    body: '{}',
  });
  assert.equal(envOk.status, 200);
  assert.deepEqual(peerCalls, ['/api/auth/register']);
});

test('server.js and account-server.js wire PUBLIC_APP_ORIGIN from actual env and fail closed in production', { timeout: 20000 }, async (t) => {
  const peerCalls = [];
  const peer = express();
  peer.use(express.json());
  peer.use((req, res) => {
    peerCalls.push(`${req.method} ${req.path}`);
    res.status(200).json({ ok: true });
  });
  const peerUrl = await listen(t, peer);

  // 1. Invalid PUBLIC_APP_ORIGIN in production prevents server.js startup
  const badPort = await freePort();
  const badChild = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      PORT: String(badPort),
      DATABASE_URL: DB_URL,
      ACCOUNT_SERVICE_URL: peerUrl,
      INTERNAL_SERVICE_TOKEN: TOKEN,
      PUBLIC_APP_ORIGIN: 'http://127.0.0.1:3000',
    },
  });
  const [badCode] = await once(badChild, 'exit');
  assert.equal(badCode, 1);

  // 2. server.js with configured production PUBLIC_APP_ORIGIN refuses spoofed Host/Forwarded and allows configured origin
  const bookingPort = await freePort();
  await spawnService(t, SERVER_ENTRY, {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    PORT: String(bookingPort),
    DATABASE_URL: DB_URL,
    ACCOUNT_SERVICE_URL: peerUrl,
    INTERNAL_SERVICE_TOKEN: TOKEN,
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
  });
  const bookingUrl = `http://127.0.0.1:${bookingPort}`;
  assert.equal((await fetch(`${bookingUrl}/health`)).status, 200);

  const spoofedBooking = await fetch(`${bookingUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      'x-forwarded-host': 'evil.example',
      forwarded: 'host=evil.example;proto=https',
      'x-forwarded-proto': 'https',
      origin: 'https://evil.example',
    },
    body: '{}',
  });
  assert.equal(spoofedBooking.status, 403);
  assert.equal(peerCalls.length, 0);

  const allowedBooking = await fetch(`${bookingUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'internal.local',
      origin: 'https://app.example.test',
    },
    body: JSON.stringify({ email: 'a@example.test', password: 'correct horse battery' }),
  });
  assert.equal(allowedBooking.status, 200);
  assert.deepEqual(peerCalls, ['POST /api/auth/login']);

  // 3. server.js in production with missing PUBLIC_APP_ORIGIN keeps /health 200 and fails closed on email/auth routes
  const noOriginPort = await freePort();
  await spawnService(t, SERVER_ENTRY, {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    PORT: String(noOriginPort),
    DATABASE_URL: DB_URL,
    ACCOUNT_SERVICE_URL: peerUrl,
    INTERNAL_SERVICE_TOKEN: TOKEN,
  });
  const noOriginUrl = `http://127.0.0.1:${noOriginPort}`;
  assert.equal((await fetch(`${noOriginUrl}/health`)).status, 200);
  const missingOriginSpoof = await fetch(`${noOriginUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      'x-forwarded-proto': 'https',
      origin: 'https://evil.example',
    },
    body: '{}',
  });
  assert.equal(missingOriginSpoof.status, 403);
  assert.equal(peerCalls.length, 1);

  // 4. account-server.js with configured production PUBLIC_APP_ORIGIN refuses spoofed Host/Origin and keeps /health 200
  const accountPort = await freePort();
  await spawnService(t, ACCOUNT_ENTRY, {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    PORT: String(accountPort),
    DATABASE_URL: DB_URL,
    INTERNAL_SERVICE_TOKEN: TOKEN,
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
  });
  const accountUrl = `http://127.0.0.1:${accountPort}`;
  assert.equal((await fetch(`${accountUrl}/health`)).status, 200);
  const spoofedAccount = await fetch(`${accountUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      'x-forwarded-proto': 'https',
      forwarded: 'host=evil.example;proto=https',
      origin: 'https://evil.example',
    },
    body: JSON.stringify({ email: 'a@example.test', password: 'correct horse battery' }),
  });
  assert.equal(spoofedAccount.status, 403);

  // 5. account-server.js in production with missing PUBLIC_APP_ORIGIN keeps /health 200 and fails closed without Host fallback
  const accountNoOriginPort = await freePort();
  await spawnService(t, ACCOUNT_ENTRY, {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    PORT: String(accountNoOriginPort),
    DATABASE_URL: DB_URL,
    INTERNAL_SERVICE_TOKEN: TOKEN,
  });
  const accountNoOriginUrl = `http://127.0.0.1:${accountNoOriginPort}`;
  assert.equal((await fetch(`${accountNoOriginUrl}/health`)).status, 200);
  const accountNoOriginSpoof = await fetch(`${accountNoOriginUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.example',
      'x-forwarded-proto': 'https',
      origin: 'https://evil.example',
    },
    body: '{}',
  });
  assert.equal(accountNoOriginSpoof.status, 403);
  const accountNoOriginEmail = await fetch(`${accountNoOriginUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(accountNoOriginEmail.status, 503);
});
