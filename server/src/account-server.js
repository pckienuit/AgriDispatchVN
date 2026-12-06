import express from 'express';
import { createPool } from './db.js';
import { readConfig, readPublicAppOrigin } from './config.js';
import { createAccountApp, checkAccountOptions, DEFAULT_SESSION_TTL_SECONDS } from './account-app.js';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const PRODUCTION_EMAIL_PATHS = new Set([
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

export function readAccountConfig(env = process.env) {
  const base = readConfig({ ...env, PORT: env.PORT ?? '3001' });
  const ttlText = env.SESSION_TTL_SECONDS ?? String(DEFAULT_SESSION_TTL_SECONDS);
  const signed = env.REQUIRE_SIGNED_CLIENT_IDENTITY ?? 'false';
  if (!['true', 'false'].includes(signed)) throw new Error('REQUIRE_SIGNED_CLIENT_IDENTITY must be true or false');
  if (!/^\d+$/.test(ttlText)) throw new Error('SESSION_TTL_SECONDS must be an integer between 60 and 86400');
  const { internalServiceToken, sessionTtlSeconds } = checkAccountOptions({
    internalServiceToken: env.INTERNAL_SERVICE_TOKEN,
    sessionTtlSeconds: Number(ttlText),
  });
  const allowedOrigin = readPublicAppOrigin(env);
  return {
    port: base.port,
    databaseUrl: base.databaseUrl,
    internalServiceToken,
    sessionTtlSeconds,
    requireSignedClientIdentity: signed === 'true',
    ...(allowedOrigin !== null ? { allowedOrigin } : {}),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = readAccountConfig();
    const pool = createPool(config.databaseUrl);
    const allowedOrigin = config.allowedOrigin ?? null;
    const accountApp = createAccountApp({ pool, ...config, allowedOrigin, buildSha: process.env.BUILD_SHA ?? 'development' });
    let rootHandler = accountApp;
    if (process.env.NODE_ENV === 'production' && !allowedOrigin) {
      const guarded = express();
      guarded.disable('x-powered-by');
      guarded.use((req, res, next) => {
        if (!req.path.startsWith('/api/')) return next();
        const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
        const hasAuthHeader = req.get('Authorization') !== undefined;
        const publicCsrf = req.path === '/api/auth/login' || (PRODUCTION_EMAIL_PATHS.has(req.path) && req.path !== '/api/auth/legacy-email/link');
        if (isWrite && (publicCsrf || !hasAuthHeader) && (req.get('Origin') !== undefined || ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site')))) {
          return res.set('Cache-Control', 'no-store').status(403).json({ error: { code: 'CROSS_ORIGIN_REQUEST' } });
        }
        if (req.method === 'POST' && PRODUCTION_EMAIL_PATHS.has(req.path)) {
          return res.set('Cache-Control', 'no-store').status(503).json({ error: { code: 'SERVICE_UNAVAILABLE' } });
        }
        return next();
      });
      guarded.use(accountApp);
      rootHandler = guarded;
    }
    const server = rootHandler.listen(config.port, '0.0.0.0');
    server.once('listening', () => {
      console.log(`Account service listening on port ${config.port}`);
    });
    let stopping = false;
    function shutdown(code = 0) {
      if (code) process.exitCode = code;
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => process.exit(1), 10000);
      deadline.unref();
      server.close(async (error) => {
        try {
          await pool.end();
          if (error) process.exitCode = 1;
        } catch {
          process.exitCode = 1;
        } finally {
          clearTimeout(deadline);
        }
      });
    }
    server.on('error', (error) => {
      console.error('HTTP server failed', { name: error.name, code: error.code });
      shutdown(1);
    });
    process.once('SIGTERM', () => shutdown());
    process.once('SIGINT', () => shutdown());
  } catch (error) {
    console.error('Account startup failed', { name: error.name });
    process.exitCode = 1;
  }
}
