import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_JOB_CAPACITY, validateJobInput } from '../src/recruitment.js';

const valid = {
  title: 'Gặt lúa bằng máy (giả lập)',
  locality: 'Châu Thành',
  capacity: 1,
  startAt: '2026-12-01T01:00:00Z',
  endAt: '2026-12-01T05:00:00Z',
  wageType: 'PER_HA',
  wageAmountVnd: 450000,
  machineType: 'harvester',
  taskSummary: 'Gặt thửa 1,2 ha',
  payDueAt: '2026-12-03T00:00:00Z',
  lodgingResponsibility: 'Bên tuyển hỗ trợ chỗ ở',
  travelResponsibility: 'Thợ tự túc di chuyển',
  experienceRequirement: 'Đã vận hành máy gặt tối thiểu 1 vụ',
};

test('job input accepts a complete publish payload and normalises instants to UTC ISO', () => {
  assert.deepEqual(validateJobInput({ ...valid, capacity: MAX_JOB_CAPACITY }), {
    ...valid,
    capacity: MAX_JOB_CAPACITY,
    startAt: '2026-12-01T01:00:00.000Z',
    endAt: '2026-12-01T05:00:00.000Z',
    payDueAt: '2026-12-03T00:00:00.000Z',
    wageAmountVnd: 450000,
    requiredSkills: [],
    shiftHours: null,
  });
});

test('job input accepts explicit negotiable wage and requires hours for a shift unit', () => {
  const negotiable = validateJobInput({ ...valid, wageType: 'NEGOTIABLE', wageAmountVnd: undefined });
  assert.equal(negotiable.wageType, 'NEGOTIABLE');
  assert.equal(negotiable.wageAmountVnd, null);
  const shift = validateJobInput({ ...valid, wageType: 'PER_SHIFT', shiftHours: 8 });
  assert.equal(shift.shiftHours, 8);
  assert.throws(() => validateJobInput({ ...valid, wageType: 'PER_SHIFT' }), (error) => error.code === 'VALIDATION_FAILED' && error.field === 'shiftHours');
  assert.throws(() => validateJobInput({ ...valid, wageType: 'NEGOTIABLE', wageAmountVnd: 1 }), (error) => error.code === 'VALIDATION_FAILED' && error.field === 'wageAmountVnd');
});

test('job input refuses missing publish fields, unknown keys, bad capacity, non-UTC or impossible dates and empty windows', () => {
  const cases = [
    [{ ...valid, providerId: 'x' }, 'UNKNOWN_FIELD', undefined],
    [{ ...valid, capacity: 0 }, 'VALIDATION_FAILED', 'capacity'],
    [{ ...valid, capacity: '1' }, 'VALIDATION_FAILED', 'capacity'],
    [{ ...valid, capacity: 1.5 }, 'VALIDATION_FAILED', 'capacity'],
    [{ ...valid, startAt: '2026-12-01T01:00:00+07:00' }, 'VALIDATION_FAILED', 'startAt'],
    [{ ...valid, startAt: '2026-02-30T01:00:00Z' }, 'VALIDATION_FAILED', 'startAt'],
    [{ ...valid, endAt: valid.startAt }, 'VALIDATION_FAILED', 'endAt'],
    [{ ...valid, title: '   ' }, 'VALIDATION_FAILED', 'title'],
    [{ ...valid, taskSummary: undefined }, 'VALIDATION_FAILED', 'taskSummary'],
    [{ ...valid, payDueAt: undefined }, 'VALIDATION_FAILED', 'payDueAt'],
    [{ ...valid, lodgingResponsibility: undefined }, 'VALIDATION_FAILED', 'lodgingResponsibility'],
    [{ ...valid, travelResponsibility: undefined }, 'VALIDATION_FAILED', 'travelResponsibility'],
    [{ ...valid, experienceRequirement: undefined }, 'VALIDATION_FAILED', 'experienceRequirement'],
    [{ ...valid, machineType: undefined }, 'VALIDATION_FAILED', 'machineType'],
    [{ ...valid, wageType: undefined }, 'VALIDATION_FAILED', 'wageType'],
    [[], 'INVALID_BODY', undefined],
  ];
  for (const [body, code, field] of cases) {
    assert.throws(() => validateJobInput(body), (error) => error.code === code && error.field === field, JSON.stringify(body));
  }
});
