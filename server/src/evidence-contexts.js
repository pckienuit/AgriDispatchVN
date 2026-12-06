import { isActiveMediatorIndependent } from './disputes.js';

export const CONTEXT_SPECS = Object.freeze({
  DISPUTE: Object.freeze({
    contextType: 'DISPUTE',
    routePath: '/api/disputes/:id/evidence',
    targetColumn: 'dispute_id',
  }),
  INSPECTION: Object.freeze({
    contextType: 'INSPECTION',
    routePath: '/api/bookings/:id/inspection-evidence',
    targetColumn: 'booking_id',
  }),
  SHIFT: Object.freeze({
    contextType: 'SHIFT',
    routePath: '/api/shifts/:id/evidence',
    targetColumn: 'shift_id',
  }),
  ACCEPTANCE: Object.freeze({
    contextType: 'ACCEPTANCE',
    routePath: '/api/bookings/:id/acceptance-evidence',
    targetColumn: 'booking_id',
  }),
});

export function contextFail(status, code) {
  return Object.assign(new Error(code), { status, code });
}

export function evaluateDisputeScope(row, actor, { isMediator = false } = {}) {
  if (!row) return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  const isParty = [row.claimant_id, row.respondent_id].includes(actor.id);
  if (!isParty && !isMediator) return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  const conflictCode = row.status === 'OPEN' ? null : 'DISPUTE_NOT_OPEN';
  return {
    visible: true,
    isWriter: isParty,
    canUpload: isParty && conflictCode === null,
    conflictCode,
  };
}

export function evaluateInspectionScope(row, actor) {
  if (!row) return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  const roles = new Set(actor.roles || []);
  const isFarmer = roles.has('farmer') && row.owner_id === actor.id;
  const isCoop = roles.has('coop') && row.coordinator_id === actor.id && (row.package_id === null || row.package_id === undefined || row.coop_id === actor.id);
  if (!isFarmer && !isCoop) return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  let conflictCode = null;
  if (!row.package_id || !['GROUPED', 'ASSIGNED'].includes(row.booking_state) || !['OPEN', 'CLAIMED'].includes(row.package_status)) {
    conflictCode = 'BOOKING_UNAVAILABLE';
  } else if (row.has_shift) {
    conflictCode = 'SHIFT_STARTED';
  }
  return {
    visible: true,
    isWriter: isCoop,
    canUpload: isCoop && conflictCode === null,
    conflictCode,
  };
}

export function evaluateShiftScope(row, actor) {
  if (!row) return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  const roles = new Set(actor.roles || []);
  const isOperator = roles.has('operator') && row.operator_id === actor.id;
  const isCoop = roles.has('coop') && row.coop_id === actor.id;
  const isProvider = roles.has('provider') && row.provider_id === actor.id;
  if (!isOperator && !isCoop && !isProvider) {
    return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  }
  const active = row.shift_status === 'RUNNING' || row.shift_status === 'PAUSED';
  const conflictCode = active ? null : 'SHIFT_ALREADY_COMPLETED';
  return {
    visible: true,
    isWriter: isOperator,
    canUpload: isOperator && conflictCode === null,
    conflictCode,
  };
}

export function evaluateAcceptanceScope(row, actor) {
  if (!row) return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  const roles = new Set(actor.roles || []);
  const isOwner = (roles.has('farmer') || roles.has('coop')) && row.owner_id === actor.id;
  const isProvider = roles.has('provider') && row.provider_id === actor.id;
  const isCoop = roles.has('coop') && row.coop_id === actor.id;
  if (!isOwner && !isProvider && !isCoop) {
    return { visible: false, canUpload: false, isWriter: false, conflictCode: 'NOT_FOUND' };
  }
  const isWriter = isOwner || isProvider;
  let conflictCode = null;
  if (row.package_id && row.owner_id === row.provider_id) conflictCode = 'PARTY_CONFLICT';
  else if (!row.package_id || row.booking_state !== 'ASSIGNED' || row.package_status !== 'CLAIMED' || !row.provider_id) {
    conflictCode = 'BOOKING_UNAVAILABLE';
  } else if (!row.shift_completed) conflictCode = 'SHIFT_NOT_COMPLETED';
  else if (row.dispute_blocking) conflictCode = 'DISPUTE_OPEN';
  else if (row.acceptance_agreed) conflictCode = 'ACCEPTANCE_AGREED';
  return {
    visible: true,
    isWriter,
    canUpload: isWriter && conflictCode === null,
    conflictCode,
  };
}

async function lockBookingPackage(db, bookingId) {
  // Lock packages before bookings to match shifts/scheduling lock order.
  await db.query(
    `SELECT p.id FROM dispatch.package_bookings pb
     JOIN dispatch.packages p ON p.id = pb.package_id
     WHERE pb.booking_id = $1 FOR UPDATE OF p`,
    [bookingId],
  );
}

// Shared case-first lock order: package then booking for booking-based contexts, shift or dispute otherwise.
export async function lockContext(db, contextType, targetId) {
  if (contextType === 'DISPUTE') {
    await db.query('SELECT id FROM dispatch.disputes WHERE id = $1 FOR UPDATE', [targetId]);
  } else if (contextType === 'SHIFT') {
    await db.query('SELECT id FROM dispatch.shifts WHERE id = $1 FOR UPDATE', [targetId]);
  } else if (contextType === 'INSPECTION' || contextType === 'ACCEPTANCE') {
    await lockBookingPackage(db, targetId);
    await db.query('SELECT id FROM dispatch.bookings WHERE id = $1 FOR UPDATE', [targetId]);
  } else {
    throw contextFail(400, 'INVALID_CONTEXT');
  }
}

// Eligibility must be decided from roles read after the case locks and serialized with concurrent role
// mutations through COMMIT via account.lock_user_roles(user_id).
// Deadlock order: case locks (lockContext) -> user role lock -> evidence row lock.
export async function liveActor(db, userId) {
  await db.query('SELECT account.lock_user_roles($1)', [userId]);
  const { rows } = await db.query('SELECT role FROM account.user_roles WHERE user_id = $1', [userId]);
  return { id: userId, roles: rows.map((row) => row.role) };
}

export async function inspectContextAccess(db, contextType, targetId, actor, { lock = false } = {}) {
  let scope;
  let row;
  if (lock) await lockContext(db, contextType, targetId);
  if (contextType === 'DISPUTE') {
    const { rows } = await db.query('SELECT d.* FROM dispatch.disputes d WHERE d.id = $1', [targetId]);
    row = rows[0] || null;
    const isParty = row && [row.claimant_id, row.respondent_id].includes(actor.id);
    const isMediator = row && !isParty ? await isActiveMediatorIndependent(db, row, actor.id) : false;
    scope = evaluateDisputeScope(row, actor, { isMediator });
  } else if (contextType === 'INSPECTION') {
    const { rows } = await db.query(
      `SELECT b.id AS booking_id, b.owner_id, b.coordinator_id, b.state AS booking_state,
              p.id AS package_id, p.coop_id, p.status AS package_status,
              EXISTS (SELECT 1 FROM dispatch.shifts s WHERE s.package_id = p.id) AS has_shift
       FROM dispatch.bookings b
       LEFT JOIN dispatch.package_bookings pb ON pb.booking_id = b.id
       LEFT JOIN dispatch.packages p ON p.id = pb.package_id
       WHERE b.id = $1`,
      [targetId],
    );
    row = rows[0] || null;
    scope = evaluateInspectionScope(row, actor);
  } else if (contextType === 'SHIFT') {
    const { rows } = await db.query(
      `SELECT s.id AS shift_id, s.status AS shift_status, p.id AS package_id,
              p.coop_id, p.provider_id, p.operator_id
       FROM dispatch.shifts s
       JOIN dispatch.packages p ON p.id = s.package_id
       WHERE s.id = $1`,
      [targetId],
    );
    row = rows[0] || null;
    scope = evaluateShiftScope(row, actor);
  } else if (contextType === 'ACCEPTANCE') {
    const { rows } = await db.query(
      `SELECT b.id AS booking_id, b.owner_id, b.state AS booking_state,
              p.id AS package_id, p.coop_id, p.provider_id, p.status AS package_status,
              EXISTS (SELECT 1 FROM dispatch.shifts s WHERE s.package_id = p.id AND s.status = 'COMPLETED') AS shift_completed,
              EXISTS (SELECT 1 FROM dispatch.disputes d WHERE d.booking_id = b.id AND d.status IN ('OPEN', 'CLOSED_UNRESOLVED')) AS dispute_blocking,
              EXISTS (
                SELECT 1 FROM dispatch.acceptances a
                WHERE a.booking_id = b.id
                  AND a.version = (SELECT MAX(a2.version) FROM dispatch.acceptances a2 WHERE a2.booking_id = b.id)
                  AND (SELECT COUNT(*) FROM dispatch.acceptance_consents c WHERE c.booking_id = a.booking_id AND c.version = a.version) = 2
              ) AS acceptance_agreed
       FROM dispatch.bookings b
       LEFT JOIN dispatch.package_bookings pb ON pb.booking_id = b.id
       LEFT JOIN dispatch.packages p ON p.id = pb.package_id
       WHERE b.id = $1`,
      [targetId],
    );
    row = rows[0] || null;
    scope = evaluateAcceptanceScope(row, actor);
  } else {
    throw contextFail(400, 'INVALID_CONTEXT');
  }
  return { row, scope };
}

export async function resolveContextAccess(db, contextType, targetId, actor, { write = false, lock = false } = {}) {
  const { row, scope } = await inspectContextAccess(db, contextType, targetId, actor, { lock });
  if (!scope.visible) throw contextFail(404, 'NOT_FOUND');
  if (write) {
    if (!scope.isWriter) throw contextFail(403, 'FORBIDDEN');
    if (scope.conflictCode) throw contextFail(409, scope.conflictCode);
  }
  return { row, scope };
}

export function targetIdForEvidenceRow(row) {
  if (!row) return null;
  if (row.context_type === 'INSPECTION' || row.context_type === 'ACCEPTANCE') return row.booking_id;
  if (row.context_type === 'SHIFT') return row.shift_id;
  return row.dispute_id;
}
