import express from 'express';
import { parsePagination } from './catalog.js';

// Demo capacity guard, not a labour or licensing rule. Applications never consume capacity.
export const MAX_JOB_CAPACITY = 100;
const TITLE_MAX = 120;
const LOCALITY_MAX = 200;
const NOTE_MAX = 500;
const JOB_SKILLS_MAX = 30;
const TASK_SUMMARY_MAX = 1000;
const RESPONSIBILITY_MAX = 200;
const EXPERIENCE_MAX = 200;
const REASON_MAX = 500;
const AMENDABLE_TERM_KEYS = ['title', 'locality', 'startAt', 'endAt', 'wageType', 'wageAmountVnd', 'machineType', 'requiredSkills', 'taskSummary', 'payDueAt', 'lodgingResponsibility', 'travelResponsibility', 'experienceRequirement', 'shiftHours'];
const JOB_MACHINE_TYPES = ['harvester', 'tractor', 'drone'];
const JOB_WAGE_TYPES = ['PER_HA', 'PER_SHIFT', 'NEGOTIABLE'];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DB_UNAVAILABLE_NODE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH']);
const POOL_CONNECT_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

class ApiError extends Error {
  constructor(status, code, field) {
    super(code);
    this.status = status;
    this.code = code;
    this.field = field;
  }

  body() {
    return this.field ? { code: this.code, field: this.field } : { code: this.code };
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPlainObject(body) {
  if (!isPlainObject(body)) throw new ApiError(400, 'INVALID_BODY');
  return body;
}

// Missing body is an empty action body. Anything else must be a plain object.
function optionalBody(body) {
  return body === undefined ? {} : assertPlainObject(body);
}

function assertKnownKeys(body, allowed) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new ApiError(400, 'UNKNOWN_FIELD');
  }
}

function boundedText(value, field, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || [...text].length > max) throw new ApiError(400, 'VALIDATION_FAILED', field);
  return text;
}

function parseInstant(value, field) {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) throw new ApiError(400, 'VALIDATION_FAILED', field);
  const time = Date.parse(value);
  // Rejects calendar overflow such as 2026-02-30, which Date.parse normalises silently.
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new ApiError(400, 'VALIDATION_FAILED', field);
  }
  return new Date(time);
}


export function validateJobInput(body) {
  assertPlainObject(body);
  assertKnownKeys(body, ['title', 'locality', 'capacity', 'startAt', 'endAt', 'wageType', 'wageAmountVnd', 'machineType', 'requiredSkills', 'taskSummary', 'payDueAt', 'lodgingResponsibility', 'travelResponsibility', 'experienceRequirement', 'shiftHours']);
  const title = boundedText(body.title, 'title', TITLE_MAX);
  const locality = boundedText(body.locality, 'locality', LOCALITY_MAX);
  // SRS 1169-1170: publish only with task, wage unit, pay deadline, lodging/travel responsibility and experience.
  const taskSummary = boundedText(body.taskSummary, 'taskSummary', TASK_SUMMARY_MAX);
  const lodgingResponsibility = boundedText(body.lodgingResponsibility, 'lodgingResponsibility', RESPONSIBILITY_MAX);
  const travelResponsibility = boundedText(body.travelResponsibility, 'travelResponsibility', RESPONSIBILITY_MAX);
  const experienceRequirement = boundedText(body.experienceRequirement, 'experienceRequirement', EXPERIENCE_MAX);
  const payDueAt = parseInstant(body.payDueAt, 'payDueAt').toISOString();
  if (!Number.isSafeInteger(body.capacity) || body.capacity < 1 || body.capacity > MAX_JOB_CAPACITY) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'capacity');
  }
  const startAt = parseInstant(body.startAt, 'startAt');
  const endAt = parseInstant(body.endAt, 'endAt');
  if (endAt <= startAt) throw new ApiError(400, 'VALIDATION_FAILED', 'endAt');
  // Wage unit is explicit. NEGOTIABLE means no assumed amount; area work uses PER_HA, shift work states hours.
  const wageType = body.wageType;
  if (!JOB_WAGE_TYPES.includes(wageType)) throw new ApiError(400, 'VALIDATION_FAILED', 'wageType');
  let wageAmountVnd = null;
  if (wageType === 'NEGOTIABLE') {
    if (body.wageAmountVnd !== undefined && body.wageAmountVnd !== null) throw new ApiError(400, 'VALIDATION_FAILED', 'wageAmountVnd');
  } else {
    if (!Number.isSafeInteger(body.wageAmountVnd) || body.wageAmountVnd < 1 || body.wageAmountVnd > 9007199254740991) throw new ApiError(400, 'VALIDATION_FAILED', 'wageAmountVnd');
    wageAmountVnd = body.wageAmountVnd;
  }
  let shiftHours = null;
  if (wageType === 'PER_SHIFT') {
    if (!Number.isSafeInteger(body.shiftHours) || body.shiftHours < 1 || body.shiftHours > 24) throw new ApiError(400, 'VALIDATION_FAILED', 'shiftHours');
    shiftHours = body.shiftHours;
  } else if (body.shiftHours !== undefined && body.shiftHours !== null) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'shiftHours');
  }
  const machineType = body.machineType;
  if (!JOB_MACHINE_TYPES.includes(machineType)) throw new ApiError(400, 'VALIDATION_FAILED', 'machineType');
  const requiredSkills = body.requiredSkills ?? [];
  if (!Array.isArray(requiredSkills) || requiredSkills.length > JOB_SKILLS_MAX || requiredSkills.some((s) => typeof s !== 'string' || !s.trim() || [...s.trim()].length > 80)) throw new ApiError(400, 'VALIDATION_FAILED', 'requiredSkills');
  return { title, locality, capacity: body.capacity, startAt: startAt.toISOString(), endAt: endAt.toISOString(), wageType, wageAmountVnd, machineType, requiredSkills: [...new Set(requiredSkills.map((s) => s.trim()))], taskSummary, payDueAt, lodgingResponsibility, travelResponsibility, experienceRequirement, shiftHours };
}

// Partial term amendment. Every provided field is validated with the same rules as job creation, then merged.
// Required publish fields can be corrected but never nulled; legacy offers may fill a missing value.
export function validateTermsPatch(current, body) {
  assertPlainObject(body);
  assertKnownKeys(body, AMENDABLE_TERM_KEYS);
  if (Object.keys(body).length === 0) throw new ApiError(400, 'VALIDATION_FAILED');
  const next = { ...current };
  if (body.title !== undefined) next.title = boundedText(body.title, 'title', TITLE_MAX);
  if (body.locality !== undefined) next.locality = boundedText(body.locality, 'locality', LOCALITY_MAX);
  if (body.startAt !== undefined) next.startAt = parseInstant(body.startAt, 'startAt').toISOString();
  if (body.endAt !== undefined) next.endAt = parseInstant(body.endAt, 'endAt').toISOString();
  if (Date.parse(next.endAt) <= Date.parse(next.startAt)) throw new ApiError(400, 'VALIDATION_FAILED', 'endAt');
  if (body.wageType !== undefined) {
    if (!JOB_WAGE_TYPES.includes(body.wageType)) throw new ApiError(400, 'VALIDATION_FAILED', 'wageType');
    next.wageType = body.wageType;
  }
  if (body.wageAmountVnd !== undefined) {
    const amount = body.wageAmountVnd;
    if (amount !== null && (!Number.isSafeInteger(amount) || amount < 1 || amount > 9007199254740991)) throw new ApiError(400, 'VALIDATION_FAILED', 'wageAmountVnd');
    next.wageAmountVnd = amount === null ? null : String(amount);
  }
  if (body.shiftHours !== undefined) {
    const hours = body.shiftHours;
    if (hours !== null && (!Number.isSafeInteger(hours) || hours < 1 || hours > 24)) throw new ApiError(400, 'VALIDATION_FAILED', 'shiftHours');
    next.shiftHours = hours;
  }
  if (next.wageType !== null && next.wageType !== undefined) {
    if (next.wageType === 'NEGOTIABLE') {
      if (next.wageAmountVnd !== null && next.wageAmountVnd !== undefined) throw new ApiError(400, 'VALIDATION_FAILED', 'wageAmountVnd');
    } else if (next.wageAmountVnd === null || next.wageAmountVnd === undefined) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'wageAmountVnd');
    }
    if (next.wageType === 'PER_SHIFT') {
      if (!Number.isSafeInteger(next.shiftHours) || next.shiftHours < 1 || next.shiftHours > 24) throw new ApiError(400, 'VALIDATION_FAILED', 'shiftHours');
    } else if (next.shiftHours !== null && next.shiftHours !== undefined) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'shiftHours');
    }
  }
  if (body.machineType !== undefined) {
    if (!JOB_MACHINE_TYPES.includes(body.machineType)) throw new ApiError(400, 'VALIDATION_FAILED', 'machineType');
    next.machineType = body.machineType;
  }
  if (body.requiredSkills !== undefined) {
    const skills = body.requiredSkills;
    if (!Array.isArray(skills) || skills.length > JOB_SKILLS_MAX || skills.some((s) => typeof s !== 'string' || !s.trim() || [...s.trim()].length > 80)) throw new ApiError(400, 'VALIDATION_FAILED', 'requiredSkills');
    next.requiredSkills = [...new Set(skills.map((s) => s.trim()))];
  }
  if (body.taskSummary !== undefined) next.taskSummary = boundedText(body.taskSummary, 'taskSummary', TASK_SUMMARY_MAX);
  if (body.payDueAt !== undefined) next.payDueAt = parseInstant(body.payDueAt, 'payDueAt').toISOString();
  if (body.lodgingResponsibility !== undefined) next.lodgingResponsibility = boundedText(body.lodgingResponsibility, 'lodgingResponsibility', RESPONSIBILITY_MAX);
  if (body.travelResponsibility !== undefined) next.travelResponsibility = boundedText(body.travelResponsibility, 'travelResponsibility', RESPONSIBILITY_MAX);
  if (body.experienceRequirement !== undefined) next.experienceRequirement = boundedText(body.experienceRequirement, 'experienceRequirement', EXPERIENCE_MAX);
  return next;
}

function optionalReason(body) {
  assertKnownKeys(body, ['reason']);
  if (body.reason === undefined || body.reason === null) return null;
  if (typeof body.reason !== 'string') throw new ApiError(400, 'VALIDATION_FAILED', 'reason');
  const text = body.reason.trim();
  if (text === '' || [...text].length > REASON_MAX) throw new ApiError(400, 'VALIDATION_FAILED', 'reason');
  return text;
}


function optionalNote(body) {
  assertKnownKeys(body, ['note']);
  if (body.note === undefined || body.note === null) return null;
  if (typeof body.note !== 'string' || [...body.note.trim()].length > NOTE_MAX) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'note');
  }
  const text = body.note.trim();
  return text === '' ? null : text;
}

function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function requireUuid(value) {
  if (!isUuid(value)) throw new ApiError(400, 'INVALID_ID');
  return value;
}

function pageOf(query) {
  try {
    return parsePagination(query);
  } catch {
    throw new ApiError(400, 'INVALID_PAGINATION');
  }
}

function isDbUnavailable(error) {
  const code = typeof error.code === 'string' ? error.code : '';
  return DB_UNAVAILABLE_NODE_CODES.has(code)
    || /^08/.test(code)
    || code === '57P01'
    || code === '53300'
    || error.message === POOL_CONNECT_TIMEOUT_MESSAGE;
}

// Runs work in one transaction. Any throw rolls back, so a refused action leaves no event or row behind.
async function withTx(pool, work) {
  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    result = await work(client);
    await client.query('COMMIT');
  } catch (error) {
    // Destroy the connection if rollback itself fails, so a broken session never returns to the pool.
    await client.query('ROLLBACK').then(() => client.release(), () => client.release(true));
    throw error;
  }
  client.release();
  return result;
}

async function recordEvent(client, { entityType, entityId, action, actorId, fromStatus = null, toStatus, reason = null }) {
  await client.query(
    `INSERT INTO dispatch.recruitment_events (entity_type, entity_id, action, actor_id, from_status, to_status, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [entityType, entityId, action, actorId, fromStatus, toStatus, reason],
  );
}

// Lock order for every write is: job row, operator schedule key, then application, offer, terms and work rows.
async function lockJob(client, jobId) {
  const { rows } = await client.query('SELECT id, status, capacity, start_at, end_at, provider_id FROM dispatch.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  return rows[0];
}

// Serialises every acceptance decision for one operator across all jobs, not only inside a package.
async function lockOperatorSchedule(client, operatorId) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('operator:' || $1::text, 0))", [operatorId]);
}

const JOB_COLUMNS = `j.id, j.title, j.locality, j.capacity, j.start_at, j.end_at, j.status, j.closed_at, j.created_at,
  j.wage_type, j.wage_amount_vnd, j.machine_type, j.required_skills, j.poster_role,
  j.task_summary, j.pay_due_at, j.lodging_responsibility, j.travel_responsibility,
  j.experience_requirement, j.shift_hours,
  (j.status = 'OPEN' AND j.end_at <= now()) AS expired,
  (SELECT count(*) FROM dispatch.applications a WHERE a.job_id = j.id)::int AS application_count,
  (SELECT count(*) FROM dispatch.offers o WHERE o.job_id = j.id AND o.status = 'ACCEPTED')::int AS accepted_count`;

async function loadJob(pool, jobId) {
  const { rows } = await pool.query(`SELECT ${JOB_COLUMNS} FROM dispatch.jobs j WHERE j.id = $1`, [jobId]);
  return rows[0] ? jobDto(rows[0]) : null;
}

const OFFER_COLUMNS = `o.id, o.application_id, o.job_id, o.status, o.created_at, o.responded_at,
  o.operator_id, o.terms_version, o.terms_effective_version, j.provider_id,
  j.title, j.locality, j.start_at, j.end_at, j.status AS job_status, j.poster_role,
  (SELECT json_build_object('version', v.version, 'terms', v.terms,
      'consents', (SELECT coalesce(json_agg(c.party ORDER BY c.party), '[]'::json)
                     FROM dispatch.offer_term_consents c WHERE c.offer_id = v.offer_id AND c.version = v.version))
     FROM dispatch.offer_term_versions v WHERE v.offer_id = o.id AND v.version = o.terms_version) AS current_terms,
  (SELECT json_build_object('providerStartedAt', w.provider_started_at, 'operatorStartedAt', w.operator_started_at,
      'startedAt', w.started_at, 'providerCompletedAt', w.provider_completed_at, 'operatorCompletedAt', w.operator_completed_at,
      'completedAt', w.completed_at, 'completionNote', w.completion_note,
      'payment', (SELECT json_build_object('amountVnd', p.amount_vnd::text, 'reportedAt', p.reported_at, 'confirmedAt', p.confirmed_at)
                    FROM dispatch.offer_payments p WHERE p.offer_id = o.id))
     FROM dispatch.offer_work w WHERE w.offer_id = o.id) AS work`;

async function loadOffer(pool, offerId) {
  const { rows } = await pool.query(`SELECT ${OFFER_COLUMNS} FROM dispatch.offers o JOIN dispatch.jobs j ON j.id = o.job_id WHERE o.id = $1`, [offerId]);
  return rows[0] ? offerDto(rows[0]) : null;
}

function jobTerms(job) {
  return {
    title: job.title,
    locality: job.locality,
    startAt: job.start_at.toISOString(),
    endAt: job.end_at.toISOString(),
    wageType: job.wage_type ?? null,
    wageAmountVnd: job.wage_amount_vnd === null || job.wage_amount_vnd === undefined ? null : String(job.wage_amount_vnd),
    machineType: job.machine_type ?? null,
    requiredSkills: job.required_skills ?? [],
    taskSummary: job.task_summary ?? null,
    payDueAt: job.pay_due_at ? job.pay_due_at.toISOString() : null,
    lodgingResponsibility: job.lodging_responsibility ?? null,
    travelResponsibility: job.travel_responsibility ?? null,
    experienceRequirement: job.experience_requirement ?? null,
    shiftHours: job.shift_hours ?? null,
  };
}

// Resolves an offer and the caller's side. Non-participants get 404 so the offer's existence does not leak.
async function lockOfferContext(client, offerId, actorId) {
  const { rows } = await client.query(
    `SELECT o.id, o.status, o.application_id, o.job_id, o.operator_id, o.terms_version, o.terms_effective_version,
            j.provider_id, j.status AS job_status
       FROM dispatch.offers o JOIN dispatch.jobs j ON j.id = o.job_id
      WHERE o.id = $1 FOR UPDATE OF o`,
    [offerId],
  );
  const offer = rows[0];
  if (!offer) throw new ApiError(404, 'NOT_FOUND');
  const isPoster = offer.provider_id === actorId;
  const isOperator = offer.operator_id === actorId;
  if (!isPoster && !isOperator) throw new ApiError(404, 'NOT_FOUND');
  return { offer, isPoster, isOperator };
}

async function loadReviews(pool, offerId) {
  const { rows } = await pool.query(
    'SELECT id, author_party, rating, comment, created_at FROM dispatch.recruitment_reviews WHERE offer_id = $1 ORDER BY created_at, author_party',
    [offerId],
  );
  return rows.map((row) => ({ id: row.id, authorParty: row.author_party, rating: row.rating, comment: row.comment, createdAt: row.created_at.toISOString() }));
}

export function createRecruitmentRouter({ pool, authenticate }) {
  if (typeof pool?.query !== 'function') throw new TypeError('createRecruitmentRouter requires a pool with query()');
  if (typeof authenticate !== 'function') throw new TypeError('createRecruitmentRouter requires an authenticate middleware');

  const router = express.Router();

  // Runs after the injected authenticate middleware. Fails closed when no verified actor is attached.
  function requireRoles(...roles) {
    return (req, res, next) => {
      const actor = req.actor;
      if (!actor || !isUuid(actor.id) || !Array.isArray(actor.roles)) {
        return res.status(401).json({ error: { code: 'UNAUTHENTICATED' } });
      }
      if (!actor.roles.some((role) => roles.includes(role))) {
        return res.status(403).json({ error: { code: 'FORBIDDEN' } });
      }
      return next();
    };
  }

  function handle(work) {
    return async (req, res, next) => {
      try {
        await work(req, res);
      } catch (error) {
        if (error instanceof ApiError) return res.status(error.status).json({ error: error.body() });
        // A direct self-review cannot pass the DB party check; surface it as a conflict, not a 500.
        if (error.code === '23514' && error.constraint === 'recruitment_reviews_parties_differ') {
          return res.status(409).json({ error: { code: 'REVIEW_PARTIES_CONFLICT' } });
        }
        if (isDbUnavailable(error)) return res.status(503).json({ error: { code: 'DB_UNAVAILABLE' } });
        return next(error);
      }
      return undefined;
    };
  }

  // Public job board: no applicants, no provider identity. Optional machine, area, window and open-only filters.
  router.get('/api/jobs', handle(async (req, res) => {
    const { limit, offset } = pageOf(req.query);
    const q = req.query.q === undefined ? null : boundedText(req.query.q, 'q', LOCALITY_MAX);
    const machineType = req.query.machineType === undefined || req.query.machineType === '' ? null : req.query.machineType;
    if (machineType !== null && !JOB_MACHINE_TYPES.includes(machineType)) throw new ApiError(400, 'VALIDATION_FAILED', 'machineType');
    const from = req.query.from === undefined ? null : parseInstant(req.query.from, 'from').toISOString();
    const to = req.query.to === undefined ? null : parseInstant(req.query.to, 'to').toISOString();
    if (from && to && Date.parse(to) <= Date.parse(from)) throw new ApiError(400, 'VALIDATION_FAILED', 'to');
    const openOnly = req.query.openOnly === '1';
    const { rows } = await pool.query(
      `SELECT ${JOB_COLUMNS} FROM dispatch.jobs j
        WHERE ($3::text IS NULL OR j.machine_type = $3)
          AND ($4::text IS NULL OR j.locality ILIKE '%' || $4 || '%')
          AND ($5::timestamptz IS NULL OR j.end_at > $5)
          AND ($6::timestamptz IS NULL OR j.start_at < $6)
          AND (NOT $7::boolean OR (j.status = 'OPEN' AND j.end_at > now()))
        ORDER BY j.created_at DESC, j.id DESC LIMIT $1 OFFSET $2`,
      [limit, offset, machineType, q, from, to, openOnly],
    );
    res.json({ items: rows.map(jobDto), limit, offset });
  }));

  router.get('/api/jobs/mine', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const { limit, offset } = pageOf(req.query);
    const { rows } = await pool.query(`SELECT ${JOB_COLUMNS} FROM dispatch.jobs j WHERE j.provider_id=$1 ORDER BY j.created_at DESC,j.id DESC LIMIT $2 OFFSET $3`, [req.actor.id, limit, offset]);
    res.json({ items: rows.map(jobDto), limit, offset });
  }));

  router.get('/api/applications/mine', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const { limit, offset } = pageOf(req.query);
    const { rows } = await pool.query(`SELECT a.id,a.job_id,a.operator_id,a.note,a.status,a.created_at,j.title,j.locality,j.start_at,j.end_at,j.status AS job_status
      FROM dispatch.applications a JOIN dispatch.jobs j ON j.id=a.job_id WHERE a.operator_id=$1 ORDER BY a.created_at DESC,a.id DESC LIMIT $2 OFFSET $3`, [req.actor.id, limit, offset]);
    res.json({ items: rows.map((row) => ({ ...applicationDto(row), job: { title: row.title, locality: row.locality, startAt: row.start_at.toISOString(), endAt: row.end_at.toISOString(), status: row.job_status } })), limit, offset });
  }));

  router.get('/api/jobs/:id', handle(async (req, res) => {
    const job = await loadJob(pool, requireUuid(req.params.id));
    if (!job) throw new ApiError(404, 'NOT_FOUND');
    res.json({ job });
  }));

  router.post('/api/jobs', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const input = validateJobInput(req.body);
    const posterRole = req.actor.roles.includes('provider') ? 'provider' : 'coop';
    const jobId = await withTx(pool, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO dispatch.jobs (provider_id, poster_role, title, locality, capacity, start_at, end_at, wage_type, wage_amount_vnd, machine_type, required_skills, task_summary, pay_due_at, lodging_responsibility, travel_responsibility, experience_requirement, shift_hours)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
        [req.actor.id, posterRole, input.title, input.locality, input.capacity, input.startAt, input.endAt, input.wageType, input.wageAmountVnd, input.machineType, input.requiredSkills, input.taskSummary, input.payDueAt, input.lodgingResponsibility, input.travelResponsibility, input.experienceRequirement, input.shiftHours],
      );
      await recordEvent(client, { entityType: 'job', entityId: rows[0].id, action: 'job.created', actorId: req.actor.id, toStatus: 'OPEN' });
      return rows[0].id;
    });
    res.status(201).json({ job: await loadJob(pool, jobId) });
  }));

  router.post('/api/jobs/:id/close', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const jobId = requireUuid(req.params.id);
    const reason = optionalReason(optionalBody(req.body));
    await withTx(pool, async (client) => {
      const { rows } = await client.query('SELECT id, status FROM dispatch.jobs WHERE id = $1 AND provider_id = $2 FOR UPDATE', [jobId, req.actor.id]);
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND');
      if (rows[0].status === 'CLOSED') return;
      await client.query("UPDATE dispatch.jobs SET status = 'CLOSED', closed_at = now(), updated_at = now() WHERE id = $1", [jobId]);
      await recordEvent(client, { entityType: 'job', entityId: jobId, action: 'job.closed', actorId: req.actor.id, fromStatus: 'OPEN', toStatus: 'CLOSED', reason });
    });
    res.json({ job: await loadJob(pool, jobId) });
  }));

  // Apply is idempotent per operator/job: a repeated send returns the existing application instead of duplicating it.
  router.post('/api/jobs/:id/applications', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const jobId = requireUuid(req.params.id);
    const note = optionalNote(optionalBody(req.body));
    const result = await withTx(pool, async (client) => {
      // FOR SHARE conflicts with close's FOR UPDATE, so an application cannot slip in after the job closes.
      // Capacity is read under the same job lock so an accepted last seat blocks a new or revived application.
      const { rows: jobRows } = await client.query(
        'SELECT id, status, capacity, provider_id, (end_at <= now()) AS expired FROM dispatch.jobs WHERE id = $1 FOR SHARE',
        [jobId],
      );
      if (!jobRows[0]) throw new ApiError(404, 'NOT_FOUND');
      const job = jobRows[0];
      if (job.provider_id === req.actor.id) throw new ApiError(409, 'SELF_DEALING');
      const { rows: existingRows } = await client.query(
        'SELECT id, status, note FROM dispatch.applications WHERE job_id = $1 AND operator_id = $2 FOR UPDATE',
        [jobId, req.actor.id],
      );
      const existing = existingRows[0];
      // An unchanged active retry returns the same row even when the job is now closed, expired or full.
      if (existing && existing.status !== 'WITHDRAWN') return { applicationId: existing.id, created: false };
      // Only a genuinely new or revived current application needs a live window and a free seat.
      if (job.status !== 'OPEN') throw new ApiError(409, 'JOB_CLOSED');
      if (job.expired) throw new ApiError(409, 'JOB_EXPIRED');
      const { rows: [{ n }] } = await client.query("SELECT count(*)::int AS n FROM dispatch.offers WHERE job_id = $1 AND status = 'ACCEPTED'", [jobId]);
      if (n >= job.capacity) throw new ApiError(409, 'CAPACITY_FULL');
      if (existing) {
        // A withdrawn application is revived in place, so the pair still holds exactly one current row.
        await client.query("UPDATE dispatch.applications SET status = 'APPLIED', note = COALESCE($2, note), updated_at = now() WHERE id = $1", [existing.id, note]);
        await recordEvent(client, { entityType: 'application', entityId: existing.id, action: 'application.reapplied', actorId: req.actor.id, fromStatus: 'WITHDRAWN', toStatus: 'APPLIED' });
        return { applicationId: existing.id, created: false };
      }
      // ON CONFLICT DO NOTHING keeps a concurrent identical send from aborting the transaction; the loser reads the winner's row.
      const inserted = await client.query(
        'INSERT INTO dispatch.applications (job_id, operator_id, note) VALUES ($1, $2, $3) ON CONFLICT (job_id, operator_id) DO NOTHING RETURNING id',
        [jobId, req.actor.id, note],
      );
      if (inserted.rows[0]) {
        await recordEvent(client, { entityType: 'application', entityId: inserted.rows[0].id, action: 'application.created', actorId: req.actor.id, toStatus: 'APPLIED' });
        return { applicationId: inserted.rows[0].id, created: true };
      }
      // A concurrent identical insert lost the race; the row it found is current, or revived after the same gates.
      const { rows: winner } = await client.query('SELECT id, status FROM dispatch.applications WHERE job_id = $1 AND operator_id = $2 FOR UPDATE', [jobId, req.actor.id]);
      if (winner[0].status === 'WITHDRAWN') {
        await client.query("UPDATE dispatch.applications SET status = 'APPLIED', note = COALESCE($2, note), updated_at = now() WHERE id = $1", [winner[0].id, note]);
        await recordEvent(client, { entityType: 'application', entityId: winner[0].id, action: 'application.reapplied', actorId: req.actor.id, fromStatus: 'WITHDRAWN', toStatus: 'APPLIED' });
      }
      return { applicationId: winner[0].id, created: false };
    });
    const { rows } = await pool.query(
      'SELECT id, job_id, operator_id, note, status, created_at FROM dispatch.applications WHERE id = $1',
      [result.applicationId],
    );
    res.status(result.created ? 201 : 200).json({ application: applicationDto(rows[0]) });
  }));

  router.get('/api/jobs/:id/applications', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const jobId = requireUuid(req.params.id);
    const { limit, offset } = pageOf(req.query);
    const owned = await pool.query('SELECT 1 FROM dispatch.jobs WHERE id = $1 AND provider_id = $2', [jobId, req.actor.id]);
    if (!owned.rows[0]) throw new ApiError(404, 'NOT_FOUND');
    const { rows } = await pool.query(
      `SELECT a.id, a.job_id, a.operator_id, a.note, a.status, a.created_at,
              (SELECT json_build_object('id', o.id, 'status', o.status) FROM dispatch.offers o
                WHERE o.application_id = a.id AND o.status IN ('OFFERED', 'ACCEPTED') LIMIT 1) AS active_offer
         FROM dispatch.applications a WHERE a.job_id = $1
        ORDER BY a.created_at DESC, a.id DESC LIMIT $2 OFFSET $3`,
      [jobId, limit, offset],
    );
    res.json({ items: rows.map((row) => ({ ...applicationDto(row), activeOffer: row.active_offer })), limit, offset });
  }));

  router.post('/api/applications/:id/offers', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const applicationId = requireUuid(req.params.id);
    assertKnownKeys(optionalBody(req.body), []);
    const result = await withTx(pool, async (client) => {
      const { rows: owned } = await client.query(
        `SELECT a.job_id FROM dispatch.applications a JOIN dispatch.jobs j ON j.id = a.job_id
          WHERE a.id = $1 AND j.provider_id = $2`,
        [applicationId, req.actor.id],
      );
      if (!owned[0]) throw new ApiError(404, 'NOT_FOUND');
      const job = await lockJob(client, owned[0].job_id);
      const { rows: appRows } = await client.query('SELECT id, job_id, operator_id, status FROM dispatch.applications WHERE id = $1 FOR UPDATE', [applicationId]);
      const application = appRows[0];
      if (application.operator_id === req.actor.id) throw new ApiError(409, 'SELF_DEALING');
      if (job.status !== 'OPEN') throw new ApiError(409, 'JOB_CLOSED');
      if (application.status === 'WITHDRAWN') throw new ApiError(409, 'APPLICATION_WITHDRAWN');
      const { rows: live } = await client.query(
        "SELECT id FROM dispatch.offers WHERE application_id = $1 AND status IN ('OFFERED', 'ACCEPTED')",
        [applicationId],
      );
      if (live[0]) return { offerId: live[0].id, created: false };
      const { rows: jobRows } = await client.query('SELECT * FROM dispatch.jobs WHERE id = $1', [job.id]);
      const { rows: inserted } = await client.query(
        'INSERT INTO dispatch.offers (application_id, job_id, operator_id) VALUES ($1, $2, $3) RETURNING id',
        [applicationId, application.job_id, application.operator_id],
      );
      // Version 1 terms freeze here. Provider consent is recorded by proposing; operator consent happens on accept.
      await client.query(
        'INSERT INTO dispatch.offer_term_versions (offer_id, version, terms, proposed_by) VALUES ($1, 1, $2, $3)',
        [inserted[0].id, jobTerms(jobRows[0]), req.actor.id],
      );
      await client.query(
        "INSERT INTO dispatch.offer_term_consents (offer_id, version, party, actor_id) VALUES ($1, 1, 'provider', $2)",
        [inserted[0].id, req.actor.id],
      );
      await client.query('UPDATE dispatch.offers SET terms_version = 1, updated_at = now() WHERE id = $1', [inserted[0].id]);
      await client.query("UPDATE dispatch.applications SET status = 'OFFERED', updated_at = now() WHERE id = $1", [applicationId]);
      await recordEvent(client, { entityType: 'offer', entityId: inserted[0].id, action: 'offer.created', actorId: req.actor.id, toStatus: 'OFFERED' });
      await recordEvent(client, { entityType: 'application', entityId: applicationId, action: 'application.offered', actorId: req.actor.id, fromStatus: application.status, toStatus: 'OFFERED' });
      return { offerId: inserted[0].id, created: true };
    });
    const offer = await loadOffer(pool, result.offerId);
    res.status(result.created ? 201 : 200).json({ offer });
  }));

  router.post('/api/applications/:id/withdraw', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const applicationId = requireUuid(req.params.id);
    const reason = optionalReason(optionalBody(req.body));
    await withTx(pool, async (client) => {
      const { rows: owned } = await client.query('SELECT job_id FROM dispatch.applications WHERE id = $1 AND operator_id = $2', [applicationId, req.actor.id]);
      if (!owned[0]) throw new ApiError(404, 'NOT_FOUND');
      await lockJob(client, owned[0].job_id);
      const { rows } = await client.query('SELECT id, status FROM dispatch.applications WHERE id = $1 AND operator_id = $2 FOR UPDATE', [applicationId, req.actor.id]);
      const application = rows[0];
      if (!application) throw new ApiError(404, 'NOT_FOUND');
      if (application.status === 'WITHDRAWN') return;
      const { rows: accepted } = await client.query("SELECT id FROM dispatch.offers WHERE application_id = $1 AND status = 'ACCEPTED'", [applicationId]);
      // Accepted slot is a commitment; undoing it needs an explicit dispute or provider action, not a silent withdraw.
      if (accepted[0]) throw new ApiError(409, 'OFFER_ACCEPTED');
      await client.query("UPDATE dispatch.applications SET status = 'WITHDRAWN', updated_at = now() WHERE id = $1", [applicationId]);
      await recordEvent(client, { entityType: 'application', entityId: applicationId, action: 'application.withdrawn', actorId: req.actor.id, fromStatus: application.status, toStatus: 'WITHDRAWN', reason });
      const { rows: withdrawn } = await client.query(
        "UPDATE dispatch.offers SET status = 'WITHDRAWN', responded_at = now(), updated_at = now() WHERE application_id = $1 AND status = 'OFFERED' RETURNING id",
        [applicationId],
      );
      for (const row of withdrawn) {
        await recordEvent(client, { entityType: 'offer', entityId: row.id, action: 'offer.withdrawn', actorId: req.actor.id, fromStatus: 'OFFERED', toStatus: 'WITHDRAWN' });
      }
    });
    const { rows } = await pool.query('SELECT id, job_id, operator_id, note, status, created_at FROM dispatch.applications WHERE id = $1', [applicationId]);
    res.json({ application: applicationDto(rows[0]) });
  }));

  router.get('/api/offers', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const { limit, offset } = pageOf(req.query);
    const { rows } = await pool.query(
      `SELECT ${OFFER_COLUMNS} FROM dispatch.offers o JOIN dispatch.jobs j ON j.id = o.job_id
        WHERE o.operator_id = $1 ORDER BY o.created_at DESC, o.id DESC LIMIT $2 OFFSET $3`,
      [req.actor.id, limit, offset],
    );
    res.json({ items: rows.map(offerDto), limit, offset });
  }));

  router.post('/api/offers/:id/accept', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    assertKnownKeys(optionalBody(req.body), []);
    await withTx(pool, async (client) => {
      const { rows: owned } = await client.query('SELECT job_id FROM dispatch.offers WHERE id = $1 AND operator_id = $2', [offerId, req.actor.id]);
      if (!owned[0]) throw new ApiError(404, 'NOT_FOUND');
      // Job lock first: concurrent accepts and close on this job queue here, so the capacity count below is exact.
      const job = await lockJob(client, owned[0].job_id);
      if (job.provider_id === req.actor.id) throw new ApiError(409, 'SELF_DEALING');
      // Serialise this operator's commitments before reading any of them, so two different jobs cannot each see a free calendar.
      await lockOperatorSchedule(client, req.actor.id);
      const { rows } = await client.query(
        `SELECT o.id, o.status, o.terms_version, o.terms_effective_version,
                (SELECT v.terms FROM dispatch.offer_term_versions v WHERE v.offer_id = o.id AND v.version = o.terms_version) AS current_terms
           FROM dispatch.offers o WHERE o.id = $1 AND o.operator_id = $2 FOR UPDATE`,
        [offerId, req.actor.id],
      );
      const offer = rows[0];
      if (!offer) throw new ApiError(404, 'NOT_FOUND');
      // Repeat accept returns success without taking a second slot, even when the job is now full or closed.
      if (offer.status === 'ACCEPTED') return;
      if (offer.status === 'DECLINED') throw new ApiError(409, 'OFFER_DECLINED');
      if (offer.status === 'WITHDRAWN') throw new ApiError(409, 'OFFER_WITHDRAWN');
      if (job.status !== 'OPEN') throw new ApiError(409, 'JOB_CLOSED');
      // AC-OP-06: the accepted window is the offer's own terms, and every other accepted offer is read at its effective version.
      const ownStart = offer.current_terms?.startAt ? new Date(offer.current_terms.startAt) : job.start_at;
      const ownEnd = offer.current_terms?.endAt ? new Date(offer.current_terms.endAt) : job.end_at;
      const { rows: clashes } = await client.query(
        `SELECT 1 FROM dispatch.offers o2
           JOIN dispatch.jobs j2 ON j2.id = o2.job_id
           LEFT JOIN dispatch.offer_term_versions v2 ON v2.offer_id = o2.id AND v2.version = o2.terms_effective_version
          WHERE o2.operator_id = $1 AND o2.status = 'ACCEPTED' AND o2.id <> $2
            AND COALESCE((v2.terms->>'startAt')::timestamptz, j2.start_at) < $4
            AND COALESCE((v2.terms->>'endAt')::timestamptz, j2.end_at) > $3 LIMIT 1`,
        [req.actor.id, offerId, ownStart, ownEnd],
      );
      if (clashes[0]) throw new ApiError(409, 'OPERATOR_SCHEDULE_CONFLICT');
      const { rows: [{ n }] } = await client.query("SELECT count(*)::int AS n FROM dispatch.offers WHERE job_id = $1 AND status = 'ACCEPTED'", [job.id]);
      if (n >= job.capacity) throw new ApiError(409, 'CAPACITY_FULL');
      await client.query("UPDATE dispatch.offers SET status = 'ACCEPTED', responded_at = now(), updated_at = now() WHERE id = $1", [offerId]);
      if (offer.terms_version >= 1) {
        await client.query(
          "INSERT INTO dispatch.offer_term_consents (offer_id, version, party, actor_id) VALUES ($1, $2, 'operator', $3) ON CONFLICT DO NOTHING",
          [offerId, offer.terms_version, req.actor.id],
        );
        const { rows: [{ n: consents }] } = await client.query('SELECT count(*)::int AS n FROM dispatch.offer_term_consents WHERE offer_id = $1 AND version = $2', [offerId, offer.terms_version]);
        if (consents === 2) {
          await client.query('UPDATE dispatch.offers SET terms_effective_version = $2, updated_at = now() WHERE id = $1', [offerId, offer.terms_version]);
        }
      }
      await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.accepted', actorId: req.actor.id, fromStatus: 'OFFERED', toStatus: 'ACCEPTED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  router.post('/api/offers/:id/decline', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    assertKnownKeys(optionalBody(req.body), []);
    await withTx(pool, async (client) => {
      const { rows: owned } = await client.query('SELECT job_id FROM dispatch.offers WHERE id = $1 AND operator_id = $2', [offerId, req.actor.id]);
      if (!owned[0]) throw new ApiError(404, 'NOT_FOUND');
      await lockJob(client, owned[0].job_id);
      const { rows } = await client.query('SELECT id, application_id, status FROM dispatch.offers WHERE id = $1 AND operator_id = $2 FOR UPDATE', [offerId, req.actor.id]);
      const offer = rows[0];
      if (!offer) throw new ApiError(404, 'NOT_FOUND');
      if (offer.status === 'DECLINED') return;
      if (offer.status === 'ACCEPTED') throw new ApiError(409, 'OFFER_ACCEPTED');
      if (offer.status === 'WITHDRAWN') throw new ApiError(409, 'OFFER_WITHDRAWN');
      await client.query("UPDATE dispatch.offers SET status = 'DECLINED', responded_at = now(), updated_at = now() WHERE id = $1", [offerId]);
      await client.query("UPDATE dispatch.applications SET status = 'APPLIED', updated_at = now() WHERE id = $1 AND status = 'OFFERED'", [offer.application_id]);
      await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.declined', actorId: req.actor.id, fromStatus: 'OFFERED', toStatus: 'DECLINED' });
      await recordEvent(client, { entityType: 'application', entityId: offer.application_id, action: 'application.offer_declined', actorId: req.actor.id, fromStatus: 'OFFERED', toStatus: 'APPLIED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  router.get('/api/offers/:id', authenticate, requireRoles('provider', 'coop', 'operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    await withTx(pool, async (client) => { await lockOfferContext(client, offerId, req.actor.id); });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  // A term change creates a new immutable version. The previous effective version governs until both sides consent.
  router.post('/api/offers/:id/terms', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    await withTx(pool, async (client) => {
      const { offer, isPoster } = await lockOfferContext(client, offerId, req.actor.id);
      if (!isPoster) throw new ApiError(404, 'NOT_FOUND');
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      if (offer.terms_version > 0 && offer.terms_effective_version !== offer.terms_version) throw new ApiError(409, 'TERMS_AMENDMENT_PENDING');
      const { rows: currentRows } = await client.query('SELECT terms FROM dispatch.offer_term_versions WHERE offer_id = $1 AND version = $2', [offerId, offer.terms_version]);
      const { rows: jobRows } = await client.query('SELECT * FROM dispatch.jobs WHERE id = $1', [offer.job_id]);
      const terms = validateTermsPatch(currentRows[0]?.terms ?? jobTerms(jobRows[0]), req.body);
      const version = offer.terms_version + 1;
      await client.query('INSERT INTO dispatch.offer_term_versions (offer_id, version, terms, proposed_by) VALUES ($1, $2, $3, $4)', [offerId, version, terms, req.actor.id]);
      await client.query("INSERT INTO dispatch.offer_term_consents (offer_id, version, party, actor_id) VALUES ($1, $2, 'provider', $3)", [offerId, version, req.actor.id]);
      await client.query('UPDATE dispatch.offers SET terms_version = $2, updated_at = now() WHERE id = $1', [offerId, version]);
      await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.terms_proposed', actorId: req.actor.id, fromStatus: 'ACCEPTED', toStatus: 'ACCEPTED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  router.post('/api/offers/:id/terms/consent', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    assertKnownKeys(optionalBody(req.body), []);
    await withTx(pool, async (client) => {
      const { offer, isOperator } = await lockOfferContext(client, offerId, req.actor.id);
      if (!isOperator) throw new ApiError(404, 'NOT_FOUND');
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      if (offer.terms_version < 1 || offer.terms_effective_version === offer.terms_version) return;
      await client.query(
        "INSERT INTO dispatch.offer_term_consents (offer_id, version, party, actor_id) VALUES ($1, $2, 'operator', $3) ON CONFLICT DO NOTHING",
        [offerId, offer.terms_version, req.actor.id],
      );
      const { rows: [{ n }] } = await client.query('SELECT count(*)::int AS n FROM dispatch.offer_term_consents WHERE offer_id = $1 AND version = $2', [offerId, offer.terms_version]);
      if (n === 2) {
        await client.query('UPDATE dispatch.offers SET terms_effective_version = $2, updated_at = now() WHERE id = $1', [offerId, offer.terms_version]);
        await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.terms_agreed', actorId: req.actor.id, fromStatus: 'ACCEPTED', toStatus: 'ACCEPTED' });
      }
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  // Start needs both sides. A pending term amendment blocks the start so nobody works under unagreed terms.
  router.post('/api/offers/:id/work/start', authenticate, requireRoles('provider', 'coop', 'operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    assertKnownKeys(optionalBody(req.body), []);
    await withTx(pool, async (client) => {
      const { offer, isPoster, isOperator } = await lockOfferContext(client, offerId, req.actor.id);
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      if (offer.terms_version >= 1 && offer.terms_effective_version !== offer.terms_version) throw new ApiError(409, 'TERMS_PENDING');
      await client.query('INSERT INTO dispatch.offer_work (offer_id) VALUES ($1) ON CONFLICT (offer_id) DO NOTHING', [offerId]);
      if (isPoster) await client.query('UPDATE dispatch.offer_work SET provider_started_at = COALESCE(provider_started_at, now()), updated_at = now() WHERE offer_id = $1', [offerId]);
      if (isOperator) await client.query('UPDATE dispatch.offer_work SET operator_started_at = COALESCE(operator_started_at, now()), updated_at = now() WHERE offer_id = $1', [offerId]);
      const { rows } = await client.query(
        `UPDATE dispatch.offer_work SET started_at = COALESCE(started_at, now()), updated_at = now()
          WHERE offer_id = $1 AND provider_started_at IS NOT NULL AND operator_started_at IS NOT NULL AND started_at IS NULL RETURNING started_at`,
        [offerId],
      );
      if (rows[0]) await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.work_started', actorId: req.actor.id, fromStatus: 'ACCEPTED', toStatus: 'ACCEPTED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  // SRS 1179: completion is its own milestone and needs both sides. It never writes payment state.
  router.post('/api/offers/:id/work/complete', authenticate, requireRoles('provider', 'coop', 'operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    const note = optionalNote(optionalBody(req.body));
    await withTx(pool, async (client) => {
      const { offer, isPoster, isOperator } = await lockOfferContext(client, offerId, req.actor.id);
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      await client.query('INSERT INTO dispatch.offer_work (offer_id) VALUES ($1) ON CONFLICT (offer_id) DO NOTHING', [offerId]);
      const { rows: workRows } = await client.query(
        'SELECT started_at, completed_at, provider_completed_at, operator_completed_at FROM dispatch.offer_work WHERE offer_id = $1',
        [offerId],
      );
      if (!workRows[0]?.started_at) throw new ApiError(409, 'WORK_NOT_STARTED');
      if (workRows[0].completed_at) return;
      if (isPoster) {
        await client.query(
          'UPDATE dispatch.offer_work SET provider_completed_at = COALESCE(provider_completed_at, now()), completion_note = COALESCE(completion_note, $2), updated_at = now() WHERE offer_id = $1',
          [offerId, note],
        );
      }
      if (isOperator) {
        await client.query(
          'UPDATE dispatch.offer_work SET operator_completed_at = COALESCE(operator_completed_at, now()), completion_note = COALESCE(completion_note, $2), updated_at = now() WHERE offer_id = $1',
          [offerId, note],
        );
      }
      const { rows } = await client.query(
        `UPDATE dispatch.offer_work SET completed_at = now(), completed_by = $2, updated_at = now()
          WHERE offer_id = $1 AND provider_completed_at IS NOT NULL AND operator_completed_at IS NOT NULL AND completed_at IS NULL
          RETURNING completed_at`,
        [offerId, req.actor.id],
      );
      if (rows[0]) await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.work_completed', actorId: req.actor.id, fromStatus: 'ACCEPTED', toStatus: 'COMPLETED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  // Payer reports the manual transfer. This is not a settlement and not a bank confirmation.
  router.post('/api/offers/:id/pay/report', authenticate, requireRoles('provider', 'coop'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    const body = optionalBody(req.body);
    assertKnownKeys(body, ['amountVnd']);
    if (typeof body.amountVnd !== 'string' || !/^[1-9][0-9]{0,14}$/.test(body.amountVnd)) throw new ApiError(400, 'VALIDATION_FAILED', 'amountVnd');
    await withTx(pool, async (client) => {
      const { offer, isPoster } = await lockOfferContext(client, offerId, req.actor.id);
      if (!isPoster) throw new ApiError(404, 'NOT_FOUND');
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      const { rows: workRows } = await client.query('SELECT completed_at FROM dispatch.offer_work WHERE offer_id = $1', [offerId]);
      if (!workRows[0]?.completed_at) throw new ApiError(409, 'WORK_NOT_COMPLETED');
      const { rows: prior } = await client.query('SELECT offer_id FROM dispatch.offer_payments WHERE offer_id = $1', [offerId]);
      if (prior[0]) return;
      await client.query('INSERT INTO dispatch.offer_payments (offer_id, amount_vnd, reported_by) VALUES ($1, $2, $3)', [offerId, body.amountVnd, req.actor.id]);
      await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.payment_reported', actorId: req.actor.id, fromStatus: 'COMPLETED', toStatus: 'PAYMENT_REPORTED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  // Only the payee confirms receipt. The platform records the acknowledgment; it does not verify the transfer.
  router.post('/api/offers/:id/pay/confirm', authenticate, requireRoles('operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    assertKnownKeys(optionalBody(req.body), []);
    await withTx(pool, async (client) => {
      const { offer, isOperator } = await lockOfferContext(client, offerId, req.actor.id);
      if (!isOperator) throw new ApiError(404, 'NOT_FOUND');
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      const { rows } = await client.query('SELECT confirmed_at FROM dispatch.offer_payments WHERE offer_id = $1', [offerId]);
      if (!rows[0]) throw new ApiError(409, 'PAYMENT_NOT_REPORTED');
      if (rows[0].confirmed_at) return;
      await client.query('UPDATE dispatch.offer_payments SET confirmed_by = $2, confirmed_at = now() WHERE offer_id = $1 AND confirmed_at IS NULL', [offerId, req.actor.id]);
      await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.payment_confirmed', actorId: req.actor.id, fromStatus: 'PAYMENT_REPORTED', toStatus: 'PAYMENT_CONFIRMED' });
    });
    res.json({ offer: await loadOffer(pool, offerId) });
  }));

  // Two-way review after both sides confirm completion. Payment receipt stays a separate visible state.
  router.post('/api/offers/:id/reviews', authenticate, requireRoles('provider', 'coop', 'operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    const body = optionalBody(req.body);
    assertKnownKeys(body, ['rating', 'comment']);
    if (!Number.isSafeInteger(body.rating) || body.rating < 1 || body.rating > 5) throw new ApiError(400, 'VALIDATION_FAILED', 'rating');
    const comment = body.comment === undefined || body.comment === null ? null : boundedText(body.comment, 'comment', 1000);
    const created = await withTx(pool, async (client) => {
      const { offer, isPoster, isOperator } = await lockOfferContext(client, offerId, req.actor.id);
      if (isPoster && isOperator) throw new ApiError(409, 'SELF_DEALING');
      if (offer.status !== 'ACCEPTED') throw new ApiError(409, 'OFFER_NOT_ACCEPTED');
      const { rows: work } = await client.query('SELECT completed_at FROM dispatch.offer_work WHERE offer_id = $1', [offerId]);
      if (!work[0]?.completed_at) throw new ApiError(409, 'WORK_NOT_COMPLETED');
      const party = isPoster ? 'provider' : 'operator';
      const subject = party === 'provider' ? offer.operator_id : offer.provider_id;
      const { rows } = await client.query(
        `INSERT INTO dispatch.recruitment_reviews (offer_id, author_id, subject_id, author_party, rating, comment)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (offer_id, author_party) DO NOTHING RETURNING id`,
        [offerId, req.actor.id, subject, party, body.rating, comment],
      );
      if (!rows[0]) return false;
      await recordEvent(client, { entityType: 'offer', entityId: offerId, action: 'offer.review_created', actorId: req.actor.id, fromStatus: 'ACCEPTED', toStatus: 'ACCEPTED' });
      return true;
    });
    res.status(created ? 201 : 200).json({ reviews: await loadReviews(pool, offerId) });
  }));

  router.get('/api/offers/:id/reviews', authenticate, requireRoles('provider', 'coop', 'operator'), handle(async (req, res) => {
    const offerId = requireUuid(req.params.id);
    await withTx(pool, async (client) => { await lockOfferContext(client, offerId, req.actor.id); });
    res.json({ items: await loadReviews(pool, offerId) });
  }));

  return router;
}

function jobDto(row) {
  return {
    id: row.id,
    title: row.title,
    locality: row.locality,
    capacity: row.capacity,
    startAt: row.start_at.toISOString(),
    endAt: row.end_at.toISOString(),
    status: row.status,
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    applicationCount: row.application_count,
    acceptedCount: row.accepted_count,
    wageType: row.wage_type ?? null,
    wageAmountVnd: row.wage_amount_vnd === null || row.wage_amount_vnd === undefined ? null : String(row.wage_amount_vnd),
    machineType: row.machine_type ?? null,
    requiredSkills: row.required_skills ?? [],
    posterRole: row.poster_role ?? 'provider',
    taskSummary: row.task_summary ?? null,
    payDueAt: row.pay_due_at ? row.pay_due_at.toISOString() : null,
    lodgingResponsibility: row.lodging_responsibility ?? null,
    travelResponsibility: row.travel_responsibility ?? null,
    experienceRequirement: row.experience_requirement ?? null,
    shiftHours: row.shift_hours ?? null,
    expired: Boolean(row.expired),
  };
}

function applicationDto(row) {
  return {
    id: row.id,
    jobId: row.job_id,
    operatorId: row.operator_id,
    note: row.note,
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}

function offerDto(row) {
  const terms = row.current_terms;
  return {
    id: row.id,
    applicationId: row.application_id,
    jobId: row.job_id,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    respondedAt: row.responded_at ? row.responded_at.toISOString() : null,
    termsVersion: row.terms_version ?? 0,
    termsEffectiveVersion: row.terms_effective_version ?? null,
    terms: terms
      ? {
        version: terms.version,
        values: terms.terms,
        consentedBy: terms.consents ?? [],
        effective: row.terms_effective_version === terms.version,
      }
      : null,
    work: row.work
      ? {
        providerStartedAt: row.work.providerStartedAt,
        operatorStartedAt: row.work.operatorStartedAt,
        startedAt: row.work.startedAt,
        providerCompletedAt: row.work.providerCompletedAt,
        operatorCompletedAt: row.work.operatorCompletedAt,
        completedAt: row.work.completedAt,
        completionNote: row.work.completionNote,
        payment: row.work.payment
          ? { amountVnd: row.work.payment.amountVnd, reportedAt: row.work.payment.reportedAt, confirmedAt: row.work.payment.confirmedAt }
          : null,
      }
      : null,
    job: {
      title: row.title,
      locality: row.locality,
      startAt: row.start_at.toISOString(),
      endAt: row.end_at.toISOString(),
      status: row.job_status,
      posterRole: row.poster_role ?? 'provider',
    },
  };
}
