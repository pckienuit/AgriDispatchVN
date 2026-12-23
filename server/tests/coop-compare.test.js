import assert from 'node:assert/strict';
import test from 'node:test';
import { COOPS, comparisonTypes, congPriceVnd, areaM2FromHa, referenceTotal } from '../../web/v2/screens/coop-compare.js';
import { filterServices } from '../../web/v2/screens/catalog.js';
import { passwordMeterText } from '../../web/v2/screens/common.js';
test('reference comparison gates every type by synthetic service, never guesses real prices', () => {
  assert.deepEqual(comparisonTypes([{ machineType: 'tractor', dataLabel: 'real-labelled' }]), []);
  assert.deepEqual(comparisonTypes([{ code: 'harvest-combine', dataLabel: 'synthetic' }, { machineType: 'tractor', dataLabel: 'real-labelled' }]), ['harvester']);
});
test('cong conversion rounds exact integer arithmetic to nearest thousand VND', () => {
  assert.equal(congPriceVnd('3200000'), 415000n);
  assert.equal(congPriceVnd('180000'), 23000n);
  assert.equal(congPriceVnd('9007199254740993'), 1167333023414000n);
});
test('area validates decimal precision and estimates include disclosed fixed/mud fees', () => {
  assert.equal(areaM2FromHa('1,296'), 12960n);
  for (const bad of ['', '0', '-1', 'Infinity', '1e2', '0.00001', '10001']) assert.equal(areaM2FromHa(bad), null, bad);
  assert.equal(referenceTotal(COOPS[0], 'harvester', 10000n, false), 3350000n);
  assert.equal(referenceTotal(COOPS[1], 'harvester', 10000n, true), 3600000n);
});
test('catalog unaccented word search, machine filter and exact integer price sort', () => {
  const items = [{ name: 'Gặt lúa bằng máy gặt đập liên hợp', machineType: 'harvester', pricePerHaVnd: '9007199254740993' }, { name: 'Máy kéo', machineType: 'tractor', pricePerHaVnd: '9007199254740992' }];
  assert.deepEqual(filterServices(items, { query: 'may gat' }), [items[0]]);
  assert.deepEqual(filterServices(items, { type: 'drone' }), []);
  assert.deepEqual(filterServices(items, { sort: 'asc' }), [items[1], items[0]]);
  assert.deepEqual(filterServices(items, { sort: 'desc' }), [items[0], items[1]]);
});
test('catalog searches machine labels and sorts malformed prices last in both directions', () => {
  const items = [{ name: 'Dịch vụ A', machineType: 'harvester', pricePerHaVnd: '12' }, { name: 'B', pricePerHaVnd: 'bad' }, { name: 'C', pricePerHaVnd: null }, { name: 'D', pricePerHaVnd: '9' }, { name: 'E', pricePerHaVnd: '' }, { name: 'F', pricePerHaVnd: '-1' }];
  assert.deepEqual(filterServices(items, { query: 'may gat' }), [items[0]]);
  assert.deepEqual(filterServices(items, { sort: 'asc' }), [items[3], items[0], items[1], items[2], items[4], items[5]]);
  assert.deepEqual(filterServices(items, { sort: 'desc' }), [items[0], items[3], items[1], items[2], items[4], items[5]]);
});
test('password live guidance uses UTF-8 bytes, not input character limits', () => {
  assert.equal(passwordMeterText('abc'), 'Còn thiếu 9 byte');
  assert.equal(passwordMeterText('ếếếế'), 'Đạt độ dài (12/128 byte)');
  assert.equal(passwordMeterText('ế'.repeat(43)), 'Vượt giới hạn 128 byte, hãy rút ngắn bớt');
});
