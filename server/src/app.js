import express from 'express';
import { rejectNullBytes } from './reject-null-bytes.js';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createCatalogRouter } from './catalog.js';
import { createFieldDetailsRouter } from './field-details.js';
import { createAccountAuth } from './service-auth.js';
import { createBookingRouter } from './booking.js';
import { createAccountGateway } from './account-gateway.js';
import { parsePublicAppOrigin } from './auth-otp.js';
import { crossOriginWrite, sessionCookie } from './auth/session-cookie.js';
import { createRecruitmentRouter } from './recruitment.js';
import { createWorkforceRouter } from './workforce.js';
import { createDispatchRouter } from './dispatch.js';
import { createSchedulingRouter } from './scheduling.js';
import { createShiftRouter } from './shifts.js';
import { createAcceptanceRouter } from './acceptance.js';
import { createSettlementsRouter } from './settlements.js';
import { createDisputeRouter } from './disputes.js';
import { createRemedyRouter } from './remedies.js';
import { createActivityRouter } from './activity.js';
import { createRequestContext } from './observability.js';
import { isDbUnavailableError } from './db.js';
import { createPostponementRouter } from './postponement.js';
import { createEvidenceRouter } from './evidence.js';
import { createRealtimeRouter } from './realtime-events.js';
import { createCoopTerritoriesRouter } from './coop-territories.js';
import { createLocalServiceExtensionsRouter } from './local-service-extensions.js';
import { createPlatformControlsRouter } from './platform-controls.js';
import { securityHeaders } from './security-headers.js';
const { AbortSignal } = globalThis;

const EMAIL_AUTH_PATHS = new Set([
  '/api/auth/register',
  '/api/auth/verify-email',
  '/api/auth/verify-email/resend',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/reset-password/validate',
  '/api/auth/legacy-email/start',
  '/api/auth/legacy-email/link',
  '/api/auth/legacy-email/verify',
]);
const PUBLIC_CSRF_PATHS = new Set(['/api/auth/login', ...EMAIL_AUTH_PATHS]);
PUBLIC_CSRF_PATHS.delete('/api/auth/legacy-email/link');

function resolveOrigin({ allowedOrigin, publicAppOrigin }) {
  if (allowedOrigin === null || (allowedOrigin === undefined && publicAppOrigin === null)) return null;
  if (allowedOrigin !== undefined) {
    const parsed = parsePublicAppOrigin({ PUBLIC_APP_ORIGIN: allowedOrigin, NODE_ENV: process.env.NODE_ENV });
    if (!parsed) throw new Error('Invalid allowedOrigin configuration');
    return parsed;
  }
  if (publicAppOrigin !== undefined) {
    const parsed = parsePublicAppOrigin({ PUBLIC_APP_ORIGIN: publicAppOrigin, NODE_ENV: process.env.NODE_ENV });
    if (!parsed) throw new Error('Invalid publicAppOrigin configuration');
    return parsed;
  }
  return parsePublicAppOrigin(process.env);
}

function readReadyPool(readinessSnapshot) {
  try {
    const state = readinessSnapshot?.();
    if (!state) return null;
    const { established, target, admitted, warming } = state;
    if (!Number.isSafeInteger(established) || established < 0 || !Number.isSafeInteger(target) || target < 0
      || typeof admitted !== 'boolean' || typeof warming !== 'boolean') return null;
    return { established, target, admitted, warming };
  } catch { return null; }
}

export function createApp({ pool, accountServiceUrl, internalServiceToken, trustedProxyHops = 0, trustedProxyCidrs = null, allowedOrigin, publicAppOrigin, buildSha = 'development', log = entry => console.info(JSON.stringify(entry)), evidenceStore = null, servicesCacheMs = 0, depositExpiryHours, isReady = () => true, isAdmitted = isReady, readinessSnapshot }) {
  const resolvedAllowedOrigin = resolveOrigin({ allowedOrigin, publicAppOrigin });
  const app = express();
  app.disable('x-powered-by');
  app.use(createRequestContext({serviceName:'booking-service',buildSha,log}));
  app.use(securityHeaders);
  app.use(express.json({ limit: '64kb' }));
  app.use(rejectNullBytes);
  app.get('/health', (req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok' }));
  app.get('/ready', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let stage = 'gate_before';
    let started = performance.now();
    const stageMs = {};
    const enter = nextStage => {
      const now = performance.now();
      stageMs[stage] = now - started;
      started = now;
      stage = nextStage;
    };
    try {
      if (!isReady()) throw new Error('Pool not ready');
      enter('select');
      await pool.query('SELECT 1');
      if (accountServiceUrl) {
        enter('account');
        const identity = await fetch(new URL('/ready', accountServiceUrl), { redirect: 'error', signal: AbortSignal.timeout(2000) });
        await identity.body?.cancel();
        if (identity.status !== 200) throw new Error('Identity dependency unavailable');
      }
      enter('gate_after');
      if (!isReady()) throw new Error('Pool not ready');
      stage = null;
      res.json({ status: 'ready' });
    } catch {
      if (stage !== null) {
        try {
          stageMs[stage] = performance.now() - started;
          log({ event: 'booking_ready_failure', buildSha, stage, stageMs, pool: readReadyPool(readinessSnapshot) });
        } catch { /* The diagnostic sink must not prevent the original 503. */ }
      }
      res.status(503).json({ status: 'unavailable' });
    }
  });
  app.get('/api/me', (req, res, next) => {
    if (req.method === 'GET' && req.get('Prefer') === 'anonymous' && req.get('Authorization') === undefined && !sessionCookie(req.get('Cookie'))) {
      return res.set('Cache-Control', 'no-store').status(204).end();
    }
    return next();
  });
  if (accountServiceUrl !== undefined || internalServiceToken !== undefined) {
    const authenticate = createAccountAuth({ accountServiceUrl, internalServiceToken });
    const production = process.env.NODE_ENV === 'production';
    app.use((req, res, next) => {
      if (!req.path.startsWith('/api/')) return next();
      const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      const hasAuthHeader = req.get('Authorization') !== undefined;
      const needsCsrf = isWrite && (
        PUBLIC_CSRF_PATHS.has(req.path) ||
        (!hasAuthHeader && (req.path.startsWith('/api/auth/') || req.path === '/api/role-requests' || req.path.startsWith('/api/admin/role-requests/') || Boolean(sessionCookie(req.get('Cookie')))))
      );
      if (production && !resolvedAllowedOrigin) {
        if (needsCsrf && (req.get('Origin') !== undefined || ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site')))) {
          return res.set('Cache-Control', 'no-store').status(403).json({ error: { code: 'CROSS_ORIGIN_REQUEST' } });
        }
        if (req.method === 'POST' && EMAIL_AUTH_PATHS.has(req.path)) {
          return res.set('Cache-Control', 'no-store').status(503).json({ error: { code: 'SERVICE_UNAVAILABLE' } });
        }
      } else if (resolvedAllowedOrigin && !hasAuthHeader && isWrite && sessionCookie(req.get('Cookie')) && crossOriginWrite(req, { allowedOrigin: resolvedAllowedOrigin })) {
        return res.set('Cache-Control', 'no-store').status(403).json({ error: { code: 'CROSS_ORIGIN_REQUEST' } });
      }
      return next();
    });
    app.use(createAccountGateway({ accountServiceUrl, internalServiceToken, trustedProxyHops, trustedProxyCidrs, allowedOrigin: resolvedAllowedOrigin }));
    app.use('/api', (req, res, next) => {
      if (isAdmitted()) return next();
      return res.set('Cache-Control', 'no-store').status(503).json({ error: { code: 'DB_UNAVAILABLE' } });
    });
    app.use(createCatalogRouter({ pool, authenticate, servicesCacheMs }));
    app.use(createFieldDetailsRouter({ pool, authenticate }));
    app.use(createBookingRouter({ pool, authenticate }));
    app.use(createRecruitmentRouter({ pool, authenticate }));
    app.use(createWorkforceRouter({ pool, authenticate }));
    app.use(createDispatchRouter({ pool, authenticate }));
    app.use(createSchedulingRouter({ pool, authenticate }));
    app.use(createShiftRouter({ pool, authenticate }));
    app.use(createAcceptanceRouter({ pool, authenticate }));
    app.use(createSettlementsRouter({ pool, authenticate }));
    app.use(createDisputeRouter({ pool, authenticate }));
    app.use(createRemedyRouter({ pool, authenticate }));
    app.use(createActivityRouter({ pool, authenticate }));
    app.use(createPostponementRouter({ pool, authenticate }));
    app.use(createEvidenceRouter({ pool, authenticate, store:evidenceStore }));
    app.use(createRealtimeRouter({ pool, authenticate }));
    app.use(createCoopTerritoriesRouter({ pool, authenticate }));
    app.use(createLocalServiceExtensionsRouter({ pool, authenticate, depositExpiryHours }));
    app.use(createPlatformControlsRouter({ pool, authenticate }));
  }
  const webRoot = fileURLToPath(new URL('../../web/', import.meta.url));
  const staticWeb = express.static(webRoot, { dotfiles: 'deny' });
  app.get('/', (req, res) => res.redirect(302, '/landing/'));
  app.use('/legacy', staticWeb);
  app.use(staticWeb);
  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND' } }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_JSON' } });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE' } });
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: { code: 'INVALID_REQUEST' } });
    console.error('Request failed', { name: error.name, code: error.code });
    if (isDbUnavailableError(error)) return res.status(503).json({ error: { code: 'DB_UNAVAILABLE' } });
    res.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
  });
  return app;
}
