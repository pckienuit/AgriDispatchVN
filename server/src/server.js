import { createApp } from './app.js';
import { readBookingConfig } from './config.js';
import { createPool, createPoolReadiness } from './db.js';
import { expireOverdueDeposits } from './local-service-extensions.js';
import { configuredEvidenceStore } from './local-evidence-store.js';

const BOOKING_POOL_MIN = 10;

try {
  const config = readBookingConfig();
  const pool = createPool(config.databaseUrl, { min: BOOKING_POOL_MIN });
  const poolReadiness = createPoolReadiness(pool);
  const server = createApp({ pool, accountServiceUrl: config.accountServiceUrl, internalServiceToken: config.internalServiceToken, trustedProxyHops: config.trustedProxyHops, trustedProxyCidrs: config.trustedProxyCidrs, allowedOrigin: config.allowedOrigin, servicesCacheMs: config.servicesCacheMs, depositExpiryHours: config.depositExpiryHours, buildSha:process.env.BUILD_SHA ?? 'development', evidenceStore:configuredEvidenceStore(process.env), isReady: () => poolReadiness.isReady(), isAdmitted: () => poolReadiness.isAdmitted(), readinessSnapshot: () => poolReadiness.snapshot }).listen(config.port, '0.0.0.0');
  server.once('listening', () => {
    console.log(`Listening on port ${config.port}`);
    void poolReadiness.startWarm();
  });
  let sweepRunning = false;
  const sweepTimer = config.depositExpirySweepIntervalMs > 0
    ? globalThis.setInterval(async () => {
      if (sweepRunning || !poolReadiness.admitted) return;
      sweepRunning = true;
      try { await expireOverdueDeposits(pool); }
      catch (error) { console.error('Deposit expiry sweep failed', { name: error.name, code: error.code }); }
      finally { sweepRunning = false; }
    }, config.depositExpirySweepIntervalMs).unref()
    : null;
  let stopping = false;
  function shutdown(code = 0) {
    if (code) process.exitCode = code;
    if (stopping) return;
    stopping = true;
    globalThis.clearInterval(sweepTimer);
    const stopWarmup = poolReadiness.stop();
    process.exitCode = code;
    const deadline = setTimeout(() => process.exit(1), 10000);
    deadline.unref();
    server.close(async (error) => {
      try {
        await stopWarmup;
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
  console.error('Startup failed', { name: error.name });
  process.exitCode = 1;
}
