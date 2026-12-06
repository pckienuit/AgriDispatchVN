import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateAcceptanceScope,
  evaluateDisputeScope,
  evaluateInspectionScope,
  evaluateShiftScope,
  targetIdForEvidenceRow,
} from '../src/evidence-contexts.js';

const A_FARMER = { id: '00000000-0000-4000-8000-000000000001', roles: ['farmer'] };
const A_COOP = { id: '00000000-0000-4000-8000-000000000002', roles: ['coop'] };
const A_PROVIDER = { id: '00000000-0000-4000-8000-000000000003', roles: ['provider'] };
const A_OPERATOR = { id: '00000000-0000-4000-8000-000000000004', roles: ['operator'] };
const A_ADMIN = { id: '00000000-0000-4000-8000-000000000005', roles: ['admin'] };
const A_OUTSIDER = { id: '00000000-0000-4000-8000-000000000099', roles: ['farmer', 'coop', 'provider', 'operator'] };

test('dispute scope preserves open-party upload, mediator read-only, outsider hidden', () => {
  const dispute = { claimant_id: A_FARMER.id, respondent_id: A_PROVIDER.id, status: 'OPEN' };
  assert.deepEqual(evaluateDisputeScope(dispute, A_FARMER), { visible: true, isWriter: true, canUpload: true, conflictCode: null });
  assert.deepEqual(evaluateDisputeScope(dispute, A_ADMIN, { isMediator: true }), { visible: true, isWriter: false, canUpload: false, conflictCode: null });
  assert.deepEqual(evaluateDisputeScope(dispute, A_ADMIN, { isMediator: false }), { visible: false, isWriter: false, canUpload: false, conflictCode: 'NOT_FOUND' });
  assert.deepEqual(evaluateDisputeScope({ ...dispute, status: 'RESOLVED' }, A_FARMER), { visible: true, isWriter: true, canUpload: false, conflictCode: 'DISPUTE_NOT_OPEN' });
});

test('inspection scope allows coop write before shift, farmer read-only, denies outsiders and post-shift', () => {
  const row = {
    booking_id: 'b1',
    owner_id: A_FARMER.id,
    coordinator_id: A_COOP.id,
    booking_state: 'GROUPED',
    package_id: 'p1',
    coop_id: A_COOP.id,
    package_status: 'OPEN',
    has_shift: false,
  };
  assert.deepEqual(evaluateInspectionScope(row, A_COOP), { visible: true, isWriter: true, canUpload: true, conflictCode: null });
  assert.deepEqual(evaluateInspectionScope(row, A_FARMER), { visible: true, isWriter: false, canUpload: false, conflictCode: null });
  assert.equal(evaluateInspectionScope(row, A_PROVIDER).visible, false);
  assert.equal(evaluateInspectionScope(row, A_OPERATOR).visible, false);
  assert.equal(evaluateInspectionScope(row, A_ADMIN).visible, false);
  assert.equal(evaluateInspectionScope(row, A_OUTSIDER).visible, false);
  assert.equal(evaluateInspectionScope(row, { id: A_COOP.id, roles: ['farmer'] }).visible, false);

  assert.deepEqual(evaluateInspectionScope({ ...row, has_shift: true }, A_COOP), {
    visible: true, isWriter: true, canUpload: false, conflictCode: 'SHIFT_STARTED',
  });
  assert.deepEqual(evaluateInspectionScope({ ...row, package_id: null }, A_COOP), {
    visible: true, isWriter: true, canUpload: false, conflictCode: 'BOOKING_UNAVAILABLE',
  });
});

test('shift scope allows assigned operator write while RUNNING/PAUSED, coop/provider read-only, denies COMPLETED and outsiders', () => {
  const row = {
    shift_id: 's1',
    shift_status: 'RUNNING',
    package_id: 'p1',
    coop_id: A_COOP.id,
    provider_id: A_PROVIDER.id,
    operator_id: A_OPERATOR.id,
  };
  assert.deepEqual(evaluateShiftScope(row, A_OPERATOR), { visible: true, isWriter: true, canUpload: true, conflictCode: null });
  assert.deepEqual(evaluateShiftScope({ ...row, shift_status: 'PAUSED' }, A_OPERATOR), { visible: true, isWriter: true, canUpload: true, conflictCode: null });
  assert.deepEqual(evaluateShiftScope({ ...row, shift_status: 'COMPLETED' }, A_OPERATOR), {
    visible: true, isWriter: true, canUpload: false, conflictCode: 'SHIFT_ALREADY_COMPLETED',
  });
  assert.deepEqual(evaluateShiftScope(row, A_COOP), { visible: true, isWriter: false, canUpload: false, conflictCode: null });
  assert.deepEqual(evaluateShiftScope(row, A_PROVIDER), { visible: true, isWriter: false, canUpload: false, conflictCode: null });
  assert.equal(evaluateShiftScope(row, A_FARMER).visible, false);
  assert.equal(evaluateShiftScope(row, A_ADMIN).visible, false);
  assert.equal(evaluateShiftScope(row, A_OUTSIDER).visible, false);
});

test('acceptance scope requires completed shift, no dispute, not agreed; coop read-only; denies outsiders', () => {
  const row = {
    booking_id: 'b1',
    owner_id: A_FARMER.id,
    booking_state: 'ASSIGNED',
    package_id: 'p1',
    coop_id: A_COOP.id,
    provider_id: A_PROVIDER.id,
    package_status: 'CLAIMED',
    shift_completed: true,
    dispute_blocking: false,
    acceptance_agreed: false,
  };
  assert.deepEqual(evaluateAcceptanceScope(row, A_FARMER), { visible: true, isWriter: true, canUpload: true, conflictCode: null });
  assert.deepEqual(evaluateAcceptanceScope(row, A_PROVIDER), { visible: true, isWriter: true, canUpload: true, conflictCode: null });
  assert.deepEqual(evaluateAcceptanceScope(row, A_COOP), { visible: true, isWriter: false, canUpload: false, conflictCode: null });
  assert.equal(evaluateAcceptanceScope(row, A_OPERATOR).visible, false);
  assert.equal(evaluateAcceptanceScope(row, A_ADMIN).visible, false);
  assert.equal(evaluateAcceptanceScope(row, A_OUTSIDER).visible, false);

  assert.equal(evaluateAcceptanceScope({ ...row, shift_completed: false }, A_FARMER).conflictCode, 'SHIFT_NOT_COMPLETED');
  assert.equal(evaluateAcceptanceScope({ ...row, dispute_blocking: true }, A_PROVIDER).conflictCode, 'DISPUTE_OPEN');
  assert.equal(evaluateAcceptanceScope({ ...row, acceptance_agreed: true }, A_FARMER).conflictCode, 'ACCEPTANCE_AGREED');
  assert.equal(evaluateAcceptanceScope({ ...row, provider_id: A_FARMER.id }, A_FARMER).conflictCode, 'PARTY_CONFLICT');
});

test('targetIdForEvidenceRow resolves the owning foreign key by context_type', () => {
  assert.equal(targetIdForEvidenceRow({ context_type: 'DISPUTE', dispute_id: 'd1', booking_id: null, shift_id: null }), 'd1');
  assert.equal(targetIdForEvidenceRow({ context_type: 'INSPECTION', dispute_id: null, booking_id: 'b1', shift_id: null }), 'b1');
  assert.equal(targetIdForEvidenceRow({ context_type: 'ACCEPTANCE', dispute_id: null, booking_id: 'b2', shift_id: null }), 'b2');
  assert.equal(targetIdForEvidenceRow({ context_type: 'SHIFT', dispute_id: null, booking_id: null, shift_id: 's1' }), 's1');
});
