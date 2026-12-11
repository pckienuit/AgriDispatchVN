import assert from 'node:assert/strict';
import test from 'node:test';
import { validateWorkforceProfile, validateWageReport } from '../src/workforce.js';
import { validateJobInput } from '../src/recruitment.js';

test('workforce profile validates self-reported skills and dated certification without claiming verification', () => {
  assert.deepEqual(validateWorkforceProfile({ skills: ['gặt lúa'], certifications: [{ name: 'Vận hành máy', expiresAt: '2027-01-01' }] }), {
    skills: ['gặt lúa'], certifications: [{ name: 'Vận hành máy', expiresAt: '2027-01-01' }],
  });
  assert.throws(() => validateWorkforceProfile({ skills: ['x'], verified: true }), { code: 'UNKNOWN_FIELD' });
  assert.throws(() => validateWorkforceProfile({ skills: [], certifications: [{ name: 'A', expiresAt: 'bad' }] }), { code: 'VALIDATION_FAILED' });
});

test('recruitment publish requires explicit wage unit, machine and complete terms', () => {
  const base = {
    title: 'Việc', locality: 'Xã A', capacity: 1, startAt: '2027-01-01T00:00:00Z', endAt: '2027-01-01T01:00:00Z',
    wageType: 'PER_HA', wageAmountVnd: 250000, machineType: 'harvester', requiredSkills: ['gặt lúa'],
    taskSummary: 'Gặt thửa 1 ha', payDueAt: '2027-01-02T00:00:00Z',
    lodgingResponsibility: 'Bên tuyển', travelResponsibility: 'Thợ tự túc', experienceRequirement: 'Một vụ',
  };
  assert.deepEqual(validateJobInput(base).requiredSkills, ['gặt lúa']);
  assert.throws(() => validateJobInput({ ...base, taskSummary: '' }), { code: 'VALIDATION_FAILED', field: 'taskSummary' });
  assert.throws(() => validateJobInput({ ...base, wageType: 'NEGOTIABLE', wageAmountVnd: 250000 }), { code: 'VALIDATION_FAILED' });
  assert.throws(() => validateJobInput({ ...base, machineType: undefined }), { code: 'VALIDATION_FAILED', field: 'machineType' });
});

test('wage report requires positive VND and bounded text', () => {
  assert.deepEqual(validateWageReport({ amountVnd: '1250000', note: 'tiền mặt' }), { amountVnd: '1250000', note: 'tiền mặt' });
  assert.throws(() => validateWageReport({ amountVnd: '0' }), { code: 'VALIDATION_FAILED' });
  assert.throws(() => validateWageReport({ amountVnd: '100', note: 'ok', status: 'PAID' }), { code: 'UNKNOWN_FIELD' });
});
