import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_PRICE_PER_HA_VND,
  canManageServices,
  canModifyService,
  formatServicePriceVnd,
  serviceDataLabelInfo,
  serviceRefusalText,
  validatePricePerHaVnd,
  validateServiceCreateInput,
  validateServicePatchInput,
} from '../../web/v2/screens/service-management.js';

const SVC_REAL = {
  id: '10000000-0000-4000-8000-000000000011',
  code: 'svc-1000',
  name: 'Gặt lúa liên hợp thật',
  unit: 'ha',
  pricePerHaVnd: '9007199254740993',
  machineType: 'harvester',
  active: true,
  description: 'Bao gồm thợ lái',
  dataLabel: 'real-labelled',
};

const SVC_SYNTHETIC = {
  id: '10000000-0000-4000-8000-000000000012',
  code: 'harvest-combine',
  name: 'Gặt lúa (giả lập)',
  unit: 'ha',
  pricePerHaVnd: '2400000',
  machineType: null,
  active: true,
  description: null,
  dataLabel: 'synthetic',
};

test('validatePricePerHaVnd and formatServicePriceVnd preserve BigInt precision up to 9223372036854775', () => {
  assert.equal(MAX_PRICE_PER_HA_VND, 9223372036854775n);
  assert.deepEqual(validatePricePerHaVnd('2500000'), { error: null, value: '2500000' });
  assert.deepEqual(validatePricePerHaVnd('9007199254740993'), { error: null, value: '9007199254740993' });
  assert.deepEqual(validatePricePerHaVnd('9223372036854775'), { error: null, value: '9223372036854775' });

  for (const bad of ['', '0', '01500', '-100', '1500.5', '1500,5', '9223372036854776', 'abc', null, undefined]) {
    const res = validatePricePerHaVnd(bad);
    assert.ok(res.error, `should reject ${JSON.stringify(bad)}`);
    assert.equal(res.value, null);
  }

  assert.equal(formatServicePriceVnd('9007199254740993'), '9.007.199.254.740.993 đ/ha');
  assert.equal(formatServicePriceVnd('2400000'), '2.400.000 đ/ha');
});

test('validateServiceCreateInput enforces DEV-54 fields and omits server-owned fields', () => {
  const ok = validateServiceCreateInput({
    name: '  Gặt lúa theo ha  ',
    unit: 'ha',
    pricePerHaVnd: '9007199254740993',
    machineType: 'harvester',
    active: true,
    description: '  Ghi chú  ',
  });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.payload, {
    name: 'Gặt lúa theo ha',
    unit: 'ha',
    pricePerHaVnd: '9007199254740993',
    machineType: 'harvester',
    active: true,
    description: 'Ghi chú',
  });
  assert.equal('dataLabel' in ok.payload, false);
  assert.equal('code' in ok.payload, false);

  assert.ok(validateServiceCreateInput({ name: ' ', unit: 'ha', pricePerHaVnd: '100', machineType: 'harvester' }).error);
  assert.ok(validateServiceCreateInput({ name: 'A'.repeat(161), unit: 'ha', pricePerHaVnd: '100', machineType: 'harvester' }).error);
  assert.ok(validateServiceCreateInput({ name: 'A', unit: 'cong', pricePerHaVnd: '100', machineType: 'harvester' }).error);
  assert.ok(validateServiceCreateInput({ name: 'A', unit: 'ha', pricePerHaVnd: '100', machineType: 'boat' }).error);
  assert.ok(validateServiceCreateInput({ name: 'A', unit: 'ha', pricePerHaVnd: '100', machineType: 'drone', description: 'x'.repeat(1001) }).error);
  assert.ok(validateServiceCreateInput({ name: 'A\0B', unit: 'ha', pricePerHaVnd: '100', machineType: 'drone' }).error);
});

test('validateServicePatchInput never sends machineType or dataLabel and allows clearing description with null', () => {
  const res = validateServicePatchInput({
    name: 'Gặt lúa mới',
    unit: 'ha',
    pricePerHaVnd: '3000000',
    machineType: 'tractor',
    active: false,
    description: '   ',
  }, SVC_REAL);
  assert.equal(res.error, null);
  assert.deepEqual(res.payload, {
    name: 'Gặt lúa mới',
    pricePerHaVnd: '3000000',
    active: false,
    description: null,
  });
  assert.equal('machineType' in res.payload, false, 'PATCH must never include machineType');
  assert.equal('dataLabel' in res.payload, false, 'PATCH must never include dataLabel');

  const unchanged = validateServicePatchInput({
    name: SVC_REAL.name,
    unit: SVC_REAL.unit,
    pricePerHaVnd: SVC_REAL.pricePerHaVnd,
    active: SVC_REAL.active,
    description: SVC_REAL.description,
  }, SVC_REAL);
  assert.ok(unchanged.error, 'PATCH with no changed field must refuse client-side');
});

test('serviceDataLabelInfo preserves synthetic labels and never turns synthetic into real', () => {
  assert.deepEqual(serviceDataLabelInfo('synthetic'), {
    label: 'Giá mô phỏng',
    tone: 'outline',
    icon: 'flask',
    raw: 'synthetic',
  });
  assert.deepEqual(serviceDataLabelInfo('real-labelled'), {
    label: 'Giá thật',
    tone: 'ok',
    icon: 'seal-check',
    raw: 'real-labelled',
  });
  assert.equal(serviceDataLabelInfo(undefined).label, 'Chưa có nhãn giá');
});

test('permissions distinguish admin, owning provider, synthetic services, and unauthorized roles', () => {
  const admin = { id: 'a1', roles: ['admin'] };
  const provider = { id: 'p1', roles: ['provider'] };
  const farmer = { id: 'f1', roles: ['farmer'] };
  const owned = new Set([SVC_REAL.id]);

  assert.equal(canManageServices(admin), true);
  assert.equal(canManageServices(provider), true);
  assert.equal(canManageServices(farmer), false);

  assert.equal(canModifyService(admin, SVC_SYNTHETIC).allowed, true);
  assert.equal(canModifyService(admin, SVC_REAL).allowed, true);

  assert.equal(canModifyService(provider, SVC_SYNTHETIC, owned).allowed, false);
  assert.match(canModifyService(provider, SVC_SYNTHETIC, owned).reason, /mô phỏng/i);
  assert.equal(canModifyService(provider, SVC_REAL, owned).allowed, true);
  assert.equal(canModifyService(provider, SVC_REAL, new Set()).uncertainOwner, true);
  assert.equal(canModifyService(farmer, SVC_REAL, owned).allowed, false);
});

test('serviceRefusalText maps DEV-54 API errors clearly in Vietnamese', async () => {
  const { ApiError } = await import('../../web/api.js');
  assert.match(serviceRefusalText(new ApiError(403, 'FORBIDDEN')), /quyền/);
  assert.match(serviceRefusalText(new ApiError(404, 'NOT_FOUND')), /không thuộc quyền|ngừng mở|Không tìm thấy/);
  assert.match(serviceRefusalText(new ApiError(400, 'VALIDATION_FAILED', { field: 'pricePerHaVnd' })), /Đơn giá/);
  assert.match(serviceRefusalText(new ApiError(400, 'UNKNOWN_FIELD')), /không được phép/);
});
