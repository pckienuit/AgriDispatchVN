// Unit checks for DEV-43 auth error text: the API client keeps Retry-After, and the v2 message turns it into minutes.
/* global Response */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createApiClient } from '../../web/api.js';
import { errorText } from '../../web/v2/app/actions.js';

test('a 429 keeps Retry-After seconds on the error', async () => {
  const api = createApiClient({
    useSessionCookie: true,
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), { status: 429, headers: { 'Retry-After': '900' } }),
  });
  await assert.rejects(api.request('POST', '/api/auth/forgot-password', { body: { identifier: '0900000000' } }),
    (error) => error.code === 'RATE_LIMITED' && error.retryAfter === 900);
});

test('missing or junk Retry-After is ignored', async () => {
  for (const value of [null, '', 'soon', '0', '-5']) {
    const headers = value === null ? {} : { 'Retry-After': value };
    const api = createApiClient({ useSessionCookie: true, fetchImpl: async () => new Response('{"error":{"code":"RATE_LIMITED"}}', { status: 429, headers }) });
    await assert.rejects(api.request('POST', '/x'), (error) => error.retryAfter === undefined);
  }
});

test('rate-limit text says how many minutes to wait, rounding up', () => {
  assert.equal(errorText(new ApiError(429, 'RATE_LIMITED', { retryAfter: 900 })), 'Bạn thử quá nhiều lần. Thử lại sau khoảng 15 phút.');
  assert.equal(errorText(new ApiError(429, 'RATE_LIMITED', { retryAfter: 61 })), 'Bạn thử quá nhiều lần. Thử lại sau khoảng 2 phút.');
  assert.equal(errorText(new ApiError(429, 'RATE_LIMITED')), 'Bạn thử quá nhiều lần. Vui lòng đợi rồi thử lại.');
  assert.match(errorText(new ApiError(400, 'INVALID_OTP')), /Gửi lại mã/);
});
