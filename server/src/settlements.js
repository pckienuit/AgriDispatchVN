import express from 'express';
import { parsePagination } from './catalog.js';

// P-07 read path: one authorized aggregate page for the provider's claimed packages.
// It replaces two per-booking GETs before the first render. Money still never moves here;
// the rows are the same acceptance version + payer-reported payment sums the detail APIs return.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DB_UNAVAILABLE_CODE = /^(08|57P01|53300|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)/;

class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function listWindow(query) {
  try {
    return parsePagination(query);
  } catch (error) {
    throw new ApiError(error.status ?? 400, error.code ?? 'VALIDATION_FAILED');
  }
}

// Mirrors acceptance.js financialSummary() from the same ledger rows. null means both
// parties have not consented to the current version yet.
function paymentSummary(row) {
  if (row.version === null || !row.owner_consent || !row.provider_consent) return null;
  const agreed = BigInt(row.total_vnd);
  const confirmed = BigInt(row.confirmed_vnd);
  const reported = BigInt(row.reported_vnd);
  const confirmedDeposit = BigInt(row.confirmed_deposit_vnd);
  const reportedDeposit = BigInt(row.reported_deposit_vnd);
  const balance = agreed - confirmed - confirmedDeposit;
  const available = balance - reported - reportedDeposit;
  return {
    agreedVnd: agreed.toString(),
    confirmedVnd: confirmed.toString(),
    reportedVnd: reported.toString(),
    confirmedDepositVnd: confirmedDeposit.toString(),
    reportedDepositVnd: reportedDeposit.toString(),
    outstandingVnd: (balance > 0n ? balance : 0n).toString(),
    availableToReportVnd: (available > 0n ? available : 0n).toString(),
    excessConfirmedVnd: (balance < 0n ? -balance : 0n).toString(),
  };
}

function acceptanceOf(row) {
  if (row.version === null) return null;
  const consents = { owner: row.owner_consent, provider: row.provider_consent };
  return {
    bookingId: row.booking_id,
    version: row.version,
    areaM2: row.area_m2,
    totalVnd: row.total_vnd,
    note: row.note,
    proposedAt: row.created_at.toISOString(),
    consents,
    agreed: consents.owner && consents.provider,
  };
}

function settlementDto(row) {
  return {
    bookingId: row.booking_id,
    packageId: row.package_id,
    packageLocality: row.locality,
    packageStatus: row.package_status,
    acceptance: acceptanceOf(row),
    permissions: { party: 'provider', blockedByDispute: row.blocked_by_dispute },
    paymentSummary: paymentSummary(row),
    reportedCount: row.reported_count,
  };
}

const SETTLEMENT_SQL = `
  SELECT b.id AS booking_id, p.id AS package_id, p.locality, p.status AS package_status,
         a.version, a.area_m2, a.total_vnd, a.note, a.created_at,
         EXISTS (SELECT 1 FROM dispatch.acceptance_consents c
                  WHERE c.booking_id = b.id AND c.version = a.version AND c.party = 'owner') AS owner_consent,
         EXISTS (SELECT 1 FROM dispatch.acceptance_consents c
                  WHERE c.booking_id = b.id AND c.version = a.version AND c.party = 'provider') AS provider_consent,
         EXISTS (SELECT 1 FROM dispatch.disputes d
                  WHERE d.booking_id = b.id AND d.status IN ('OPEN', 'CLOSED_UNRESOLVED')) AS blocked_by_dispute,
         COALESCE(sums.confirmed_vnd, '0') AS confirmed_vnd,
         COALESCE(sums.reported_vnd, '0') AS reported_vnd,
         COALESCE(sums.confirmed_deposit_vnd, '0') AS confirmed_deposit_vnd,
         COALESCE(sums.reported_deposit_vnd, '0') AS reported_deposit_vnd,
         COALESCE(sums.reported_count, 0)::int AS reported_count
    FROM dispatch.packages p
    JOIN dispatch.package_bookings pb ON pb.package_id = p.id
    JOIN dispatch.bookings b ON b.id = pb.booking_id
    LEFT JOIN LATERAL (
      SELECT * FROM dispatch.acceptances a
       WHERE a.booking_id = b.id ORDER BY a.version DESC LIMIT 1
    ) a ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(amount_vnd) FILTER (WHERE confirmed AND NOT deposit), 0)::text AS confirmed_vnd,
             COALESCE(SUM(amount_vnd) FILTER (WHERE NOT confirmed AND NOT deposit), 0)::text AS reported_vnd,
             COALESCE(SUM(amount_vnd) FILTER (WHERE confirmed AND deposit), 0)::text AS confirmed_deposit_vnd,
             COALESCE(SUM(amount_vnd) FILTER (WHERE NOT confirmed AND deposit), 0)::text AS reported_deposit_vnd,
             COUNT(*) FILTER (WHERE NOT confirmed AND NOT deposit)::int AS reported_count
        FROM (
          SELECT pay.amount_vnd, ev.id IS NOT NULL AS confirmed, false AS deposit
            FROM dispatch.payments pay
            LEFT JOIN dispatch.payment_events ev
              ON ev.payment_id = pay.id AND ev.event_type = 'PAYMENT_CONFIRMED'
           WHERE pay.booking_id = b.id
          UNION ALL
          SELECT dep.amount_vnd, ev.id IS NOT NULL, true
            FROM dispatch.deposits dep
            LEFT JOIN dispatch.deposit_events ev
              ON ev.deposit_id = dep.id AND ev.event_type = 'DEPOSIT_CONFIRMED'
            LEFT JOIN dispatch.deposit_holds h ON h.booking_id = dep.booking_id
           WHERE dep.booking_id = b.id AND h.deposit_expired_at IS NULL
        ) amounts
    ) sums ON true
   WHERE p.provider_id = $1 AND p.status <> 'OPEN'
   ORDER BY p.created_at DESC, p.id DESC, b.id
   LIMIT $2 OFFSET $3`;

export function createSettlementsRouter({ pool, authenticate }) {
  if (typeof pool?.query !== 'function') throw new TypeError('createSettlementsRouter requires a pool with query()');
  if (typeof authenticate !== 'function') throw new TypeError('createSettlementsRouter requires an authenticate middleware');

  const router = express.Router();

  function handle(roles, work) {
    return async (req, res, next) => {
      try {
        const actor = req.actor;
        if (!actor || !UUID_PATTERN.test(actor.id) || !Array.isArray(actor.roles)) throw new ApiError(401, 'UNAUTHENTICATED');
        if (!actor.roles.some((role) => roles.includes(role))) throw new ApiError(403, 'FORBIDDEN');
        const { status = 200, body } = await work(req);
        res.set('Cache-Control', 'no-store');
        return res.status(status).json(body);
      } catch (error) {
        if (error instanceof ApiError) return res.status(error.status).json({ error: { code: error.code } });
        if (DB_UNAVAILABLE_CODE.test(typeof error.code === 'string' ? error.code : '')) {
          return res.status(503).json({ error: { code: 'DB_UNAVAILABLE' } });
        }
        return next(error);
      }
    };
  }

  router.get('/api/provider/settlements', authenticate, handle(['provider'], async (req) => {
    const { limit, offset } = listWindow(req.query);
    const { rows } = await pool.query(SETTLEMENT_SQL, [req.actor.id, limit, offset]);
    return {
      status: 200,
      body: {
        items: rows.map(settlementDto),
        limit,
        offset,
      },
    };
  }));

  return router;
}
