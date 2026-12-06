// Unit checks for DEV-43 auth error text: the API client keeps Retry-After, and the v2 message turns it into minutes.
/* global Response */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createApiClient } from '../../web/api.js';
import { errorText } from '../../web/v2/app/actions.js';
import { validateNewPassword } from '../../web/v2/screens/common.js';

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

test('new password validation matches 12..128 UTF-8 bytes contract', () => {
  assert.equal(validateNewPassword('', 'Mật khẩu'), 'Nhập mật khẩu.');
  assert.equal(validateNewPassword('short', 'Mật khẩu'), 'Mật khẩu cần ít nhất 12 byte UTF-8.');
  assert.equal(validateNewPassword('á'.repeat(5), 'Mật khẩu'), 'Mật khẩu cần ít nhất 12 byte UTF-8.');
  // 6 x 2-byte UTF-8 chars = 12 bytes -> valid per DEV-53 contract
  assert.equal(validateNewPassword('á'.repeat(6), 'Mật khẩu'), null);
  assert.equal(validateNewPassword('á'.repeat(6), 'Mật khẩu mới'), null);
  // 42 x 3-byte UTF-8 chars = 126 bytes -> valid; 43 x 3-byte = 129 bytes -> rejected
  assert.equal(validateNewPassword('ệ'.repeat(42), 'Mật khẩu mới'), null);
  assert.equal(validateNewPassword('ệ'.repeat(43), 'Mật khẩu mới'), 'Mật khẩu mới tối đa 128 byte UTF-8.');
});
