// Unit checks for the F-03 map preview (web/v2/screens/field-map.js). No database, no browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { measurePolygon } from '../src/gis-geometry.js';
import {
  areaText,
  BASE_LAYERS,
  DEFAULT_LAYER,
  measureDraft,
  ringOf,
  SATELLITE_GATE_NOTE,
  vertexAriaLabel,
} from '../../web/v2/screens/field-map.js';
import { validateTerritoryPair } from '../../web/v2/screens/farmer.js';

// Synthetic square from docs/api-contracts/dev-54-gis-catalog.md, not a real field.
const square = [[105.8, 10], [105.801, 10], [105.801, 10.001], [105.8, 10.001]];

test('ringOf closes the ring in GeoJSON order without changing the drawn points', () => {
  assert.deepEqual(ringOf(square), { type: 'Polygon', coordinates: [[...square, square[0]]] });
  assert.equal(square.length, 4);
});

test('preview area equals the server area for the contract example (12.204 m²)', () => {
  assert.deepEqual(measureDraft(square), { ok: true, areaM2: 12204 });
  assert.equal(measureDraft(square).areaM2, measurePolygon(ringOf(square)).calculatedAreaM2);
  // Drawing direction does not change the area.
  assert.equal(measureDraft([...square].reverse()).areaM2, 12204);
});

test('fewer than 3 points is not a field yet (boundary 2 vs 3)', () => {
  assert.equal(measureDraft([]).ok, false);
  assert.match(measureDraft(square.slice(0, 2)).text, /ít nhất 3 đỉnh để thành thửa, hiện có 2/);
  assert.equal(measureDraft(square.slice(0, 3)).ok, true);
});

test('more than 100 points is refused (boundary 100 vs 101)', () => {
  const circle = (n) => Array.from({ length: n }, (_, i) => {
    const a = (2 * Math.PI * i) / n;
    return [Number((105.8 + 0.001 * Math.cos(a)).toFixed(7)), Number((10 + 0.001 * Math.sin(a)).toFixed(7))];
  });
  assert.equal(measureDraft(circle(100)).ok, true);
  assert.match(measureDraft(circle(101)).text, /Tối đa 100 đỉnh/);
});

test('self-crossing, duplicate and oversized rings are invalid with a Vietnamese reason', () => {
  const bowtie = [square[0], square[2], square[1], square[3]];
  const duplicate = [square[0], square[1], square[1], square[2]];
  const huge = [[105, 10], [106, 10], [106, 11], [105, 11]];
  for (const ring of [bowtie, duplicate, huge]) {
    const result = measureDraft(ring);
    assert.equal(result.ok, false);
    assert.match(result.text, /^Ranh chưa hợp lệ/);
  }
});

test('areaText uses the API conversion 1 ha = 10.000 m² and 1 công = 1.296 m²', () => {
  assert.equal(areaText(12960), '12.960 m² · 1,30 ha · 10,0 công');
  assert.equal(areaText(12204), '12.204 m² · 1,22 ha · 9,4 công');
});

test('invalid textarea error overrides old valid points in measureDraft', () => {
  const result = measureDraft(square, 'Dòng 1: nhập kinh độ, vĩ độ; dùng dấu chấm cho phần thập phân.');
  assert.equal(result.ok, false);
  assert.match(result.text, /Dòng 1/);
});

test('OSM is the default layer and Esri satellite attribution + gate note follow policy', () => {
  assert.equal(DEFAULT_LAYER, 'osm');
  assert.match(BASE_LAYERS.sat.attribution, /Powered by <a href="https:\/\/www\.esri\.com">Esri<\/a>/);
  assert.match(SATELLITE_GATE_NOTE, /OpenStreetMap/);
  assert.match(SATELLITE_GATE_NOTE, /Esri/);
  assert.equal(
    vertexAriaLabel(0, 4, [105.8, 10]),
    'Đỉnh 1 trong 4: kinh độ 105.8000000, vĩ độ 10.0000000',
  );
});

test('validateTerritoryPair requires paired codes, normalizes case, and clears with null pair', () => {
  assert.deepEqual(validateTerritoryPair('', '', false), {});
  assert.deepEqual(validateTerritoryPair('', '', true), { provinceCode: null, communeCode: null });
  assert.deepEqual(validateTerritoryPair(' ct ', ' test-xa ', false), { provinceCode: 'CT', communeCode: 'TEST-XA' });
  assert.throws(() => validateTerritoryPair('CT', '', false), /Nhập đủ cả Mã tỉnh và Mã xã/);
  assert.throws(() => validateTerritoryPair('', 'TEST-XA', false), /Nhập đủ cả Mã tỉnh và Mã xã/);
  assert.throws(() => validateTerritoryPair('A', 'TEST-XA', false), /2 đến 32 ký tự/);
  assert.throws(() => validateTerritoryPair('CT', 'xã mới', false), /2 đến 32 ký tự/);
});
