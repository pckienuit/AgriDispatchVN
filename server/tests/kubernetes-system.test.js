import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validateLocalTarget } from '../scripts/test-kubernetes.js';

test('Kubernetes system probe accepts only the dedicated local Kind context and loopback server', () => {
  assert.doesNotThrow(() => validateLocalTarget({ context: 'kind-agridispatch-ready', server: 'https://127.0.0.1:6443', image: 'agridispatch-vn:kind-ab4c47b', buildSha: 'a'.repeat(40) }));
  for (const override of [{ context: 'aks-production' }, { server: 'https://example.org:6443' }, { server: 'http://127.0.0.1:6443' }, { server: 'https://user@127.0.0.1:6443' }, { image: 'external.azurecr.io/app:latest' }, { buildSha: 'main' }]) {
    assert.throws(() => validateLocalTarget({ context: 'kind-agridispatch-ready', server: 'https://127.0.0.1:6443', image: 'agridispatch-vn:kind-ab4c47b', buildSha: 'a'.repeat(40), ...override }), /Invalid local Kubernetes test target/);
  }
});

test('Kubernetes system probe wires webhook OTP delivery and shared email-auth verification without SQL backdoors', async () => {
  const source = await readFile(new URL('../scripts/test-kubernetes.js', import.meta.url), 'utf8');
  assert.match(source, /email-auth-fixture\.js/);
  assert.match(source, /registerVerifiedUser/);
  assert.match(source, /OTP_DELIVERY_MODE/);
  assert.match(source, /OTP_WEBHOOK_URL/);
  assert.match(source, /otp-sink/);
  assert.doesNotMatch(source, /email_verified_at/);
});
