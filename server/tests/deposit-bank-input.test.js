// Unit checks for the P-07 bank account form (web/v2/screens/deposits.js). Mirrors the API rules; no browser, no DB.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bankAccountInput } from '../../web/v2/screens/deposits.js';

const form = (o) => new Map(Object.entries({ bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0000000000', accountHolder: 'Fixture kiểm thử', ...o }));

test('valid input is trimmed and keeps leading zeros as text', () => {
  assert.deepEqual(bankAccountInput(form({ bankName: '  Ngân hàng kiểm thử ', accountNumber: '0012AB' })).input,
    { bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0012AB', accountHolder: 'Fixture kiểm thử' });
});

test('BIN is exactly 6 ASCII digits', () => {
  for (const bankBin of ['97043', '9704361', '97O436', '']) assert.match(bankAccountInput(form({ bankBin })).error, /BIN/);
});

test('account number is 4 to 34 ASCII letters or digits (boundaries 3/4 and 34/35)', () => {
  assert.match(bankAccountInput(form({ accountNumber: '123' })).error, /Số tài khoản/);
  assert.equal(bankAccountInput(form({ accountNumber: '1234' })).error, undefined);
  assert.equal(bankAccountInput(form({ accountNumber: '1'.repeat(34) })).error, undefined);
  assert.match(bankAccountInput(form({ accountNumber: '1'.repeat(35) })).error, /Số tài khoản/);
  assert.match(bankAccountInput(form({ accountNumber: '0012 345' })).error, /Số tài khoản/);
});

test('names need 1 to 120 characters without control characters', () => {
  assert.match(bankAccountInput(form({ bankName: '   ' })).error, /Tên ngân hàng/);
  assert.equal(bankAccountInput(form({ accountHolder: 'Đ'.repeat(120) })).error, undefined);
  assert.match(bankAccountInput(form({ accountHolder: 'Đ'.repeat(121) })).error, /chủ tài khoản/);
  assert.match(bankAccountInput(form({ accountHolder: 'A\u0007B' })).error, /chủ tài khoản/);
});
