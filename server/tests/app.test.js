import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';

import { createAccountApp } from '../src/account-app.js';

async function serve(t, pool, app = createApp({ pool })) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

test('both services send security headers on success and errors; HSTS is HTTPS-only outside production', async (t) => {
  const pool = { query() { assert.fail('must not query'); }, connect() { assert.fail('must not connect'); } };
  const booking = await serve(t, pool);
  const account = await serve(t, pool, createAccountApp({ pool, internalServiceToken: 'local-test-account-secret-00000000' }));
  for (const [origin, paths] of [[booking, ['/', '/landing/', '/v2/', '/health', '/api/missing']], [account, ['/health', '/api/missing']]]) {
    for (const path of paths) {
      const res = await fetch(`${origin}${path}`, { redirect: 'manual', headers: { 'X-Forwarded-Proto': 'https' } });
      assert.equal(res.headers.get('x-frame-options'), 'DENY', path);
      assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path);
      assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', path);
      assert.equal(res.headers.get('content-security-policy'), "default-src 'self'; img-src 'self' data: blob: https://*.tile.openstreetmap.org https://server.arcgisonline.com; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'", path);
    }
    const plain = await fetch(`${origin}/health`);
    assert.equal(plain.headers.get('strict-transport-security'), process.env.NODE_ENV === 'production' ? 'max-age=31536000; includeSubDomains' : null);
  }
});

test('liveness does not query DB', async (t) => {
  const url = await serve(t, { query() { throw new Error('must not query'); } });
  const response = await fetch(`${url}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
test('readiness queries DB and returns success', async (t) => {
  let sql;
  const url = await serve(t, { async query(value) { sql = value; } });
  const response = await fetch(`${url}/ready`);
  assert.equal(response.status, 200);
  assert.equal(sql, 'SELECT 1');
  assert.deepEqual(await response.json(), { status: 'ready' });
});
test('DB outage returns 503 without leaking internal details', async (t) => {
  const url = await serve(t, { async query() { throw new Error('private-db-host'); } });
  const response = await fetch(`${url}/ready`);
  assert.equal(response.status, 503);
  assert.equal((await response.text()).includes('private-db-host'), false);
});
test('frontend loads while unconfigured business routes and private files stay unavailable', async (t) => {
  const url = await serve(t, {});
  const home = await fetch(url + '/', { redirect: 'manual' });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/landing/');
  const legacy = await fetch(url + '/legacy');
  assert.equal(new URL(legacy.url).pathname, '/legacy/');
  assert.equal(legacy.status, 200);
  assert.match(legacy.headers.get('content-type'), /text\/html/);
  assert.match(await legacy.text(), /<script type="module" src="app\.js">/);
  for (const path of ['/legacy/app.js', '/legacy/api.js', '/legacy/styles.css', '/landing/', '/v2/']) {
    assert.equal((await fetch(`${url}${path}`)).status, 200, path);
  }
  for (const path of ['/api/bookings', '/.env', '/../package.json']) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: { code: 'NOT_FOUND' } });
  }
});
test('malformed and oversized JSON fail without exposing internals', async (t) => {
  const url = await serve(t, {});
  const invalid = await fetch(`${url}/api/unknown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: { code: 'INVALID_JSON' } });
  const large = await fetch(`${url}/api/unknown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'x'.repeat(70000) }) });
  assert.equal(large.status, 413);
  assert.deepEqual(await large.json(), { error: { code: 'PAYLOAD_TOO_LARGE' } });
});
