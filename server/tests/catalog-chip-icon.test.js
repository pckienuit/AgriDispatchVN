// Unit checks for C-05/C-06 price chips and service icons (web/v2/screens/catalog.js). No browser, no DB.
import assert from 'node:assert/strict';
import test from 'node:test';
import { priceChip, serviceIcon } from '../../web/v2/screens/catalog.js';

test('price chip follows the API dataLabel only', () => {
  assert.equal(priceChip('synthetic')[0], 'Giá mô phỏng');
  assert.equal(priceChip('real-labelled')[0], 'Giá thật');
});

test('missing or unknown label is never shown as a real price', () => {
  for (const label of [undefined, null, '', 'real', 'REAL-LABELLED', 'verified']) {
    assert.equal(priceChip(label)[0], 'Chưa có nhãn giá', String(label));
  }
});

test('icon comes from machineType, then the seed code, then a generic fallback', () => {
  assert.equal(serviceIcon({ machineType: 'drone' }), 'drone');
  assert.equal(serviceIcon({ machineType: 'harvester' }), 'plant');
  assert.equal(serviceIcon({ machineType: 'tractor' }), 'tractor');
  assert.equal(serviceIcon({ machineType: 'drone', code: 'harvest-combine' }), 'drone');
  assert.equal(serviceIcon({ code: 'drone-spray' }), 'drone');
  assert.equal(serviceIcon({ code: 'harvest-combine' }), 'plant');
  assert.equal(serviceIcon({ code: 'tillage-tractor' }), 'tractor');
  assert.equal(serviceIcon({ code: 'legacy-paused' }), 'wrench');
  assert.equal(serviceIcon({ name: 'Phun thuốc bằng drone' }), 'wrench');
  assert.equal(serviceIcon(null), 'wrench');
});
