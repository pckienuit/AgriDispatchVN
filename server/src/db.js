import pg from 'pg';

const POOL_TIMEOUT_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);
const DB_UNAVAILABLE_CODE = /^(08|57P01|53300|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)/;
const DEFAULT_POOL_MAX = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 30000;
const poolTrackers = new WeakMap();

function getPoolTracker(pool) {
  let tracker = poolTrackers.get(pool);
  if (tracker) return tracker;
  const established = new Set();
  const endTracked = new WeakSet();
  const listeners = new Set();
  const notify = () => {
    for (const fn of listeners) fn();
  };
  const drop = (client) => {
    if (!client) return;
    if (established.delete(client)) notify();
  };
  if (typeof pool?.on === 'function') {
    pool.on('connect', (client) => {
      established.add(client);
      if (client && typeof client.once === 'function' && !endTracked.has(client)) {
        endTracked.add(client);
        client.once('end', () => drop(client));
      }
      notify();
    });
    pool.on('remove', (client) => drop(client));
    pool.on('error', (_err, client) => drop(client));
    pool.on('release', (err, client) => {
      if (err || !client?._queryable || client?._ending || client?._ended || pool.ending) {
        drop(client);
      } else {
        notify();
      }
    });
  }
  tracker = {
    count: () => established.size,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  poolTrackers.set(pool, tracker);
  return tracker;
}

export function normalizePoolError(error) {
  if (
    error instanceof Error
    && error.name === 'Error'
    && error.code === undefined
    && POOL_TIMEOUT_MESSAGES.has(error.message)
  ) {
    return Object.assign(new Error('Database connection timeout', { cause: error }), { code: 'ETIMEDOUT' });
  }
  return error;
}

export function isDbUnavailableError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return DB_UNAVAILABLE_CODE.test(code);
}

export function databaseOptions(databaseUrl) {
  const invalid = () => new TypeError('Invalid database connection configuration');
  let url;
  try { url = new URL(databaseUrl); } catch { throw invalid(); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2 || url.hash) throw invalid();
  const local = ['localhost', '127.0.0.1', '[::1]', 'db', 'test-db'].includes(url.hostname);
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => key !== 'sslmode') || keys.length > 1) throw invalid();
  const mode = url.searchParams.get('sslmode');
  if ((!local && mode !== 'verify-full') || (local && mode !== null && mode !== 'verify-full')) throw invalid();
  if (mode === null) return { connectionString: databaseUrl };
  // Strip libpq options before pg parses them; TLS policy cannot be replaced by URL settings.
  url.search = '';
  return { connectionString: url.href, ssl: { rejectUnauthorized: true } };
}

export function createPool(databaseUrl, { statementTimeout = 5000, min = 0, idleTimeoutMillis = DEFAULT_IDLE_TIMEOUT_MS } = {}) {
  if (!Number.isInteger(min) || min < 0 || min > DEFAULT_POOL_MAX) {
    throw new RangeError(`Pool min must be an integer between 0 and ${DEFAULT_POOL_MAX}`);
  }
  if (!Number.isInteger(idleTimeoutMillis) || idleTimeoutMillis < 0) {
    throw new RangeError('idleTimeoutMillis must be a non-negative integer');
  }
  const pool = new pg.Pool({
    ...databaseOptions(databaseUrl),
    max: DEFAULT_POOL_MAX,
    min,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis,
    statement_timeout: statementTimeout,
    query_timeout: statementTimeout + 1000,
  });
  pool.on('error', (error) => console.error('Idle database connection failed', { name: error.name, code: error.code }));
  getPoolTracker(pool);
  const rawConnect = pool.connect.bind(pool);
  pool.connect = (cb) => {
    if (typeof cb === 'function') {
      return rawConnect((err, client, done) => cb(err ? normalizePoolError(err) : err, client, done));
    }
    return rawConnect().catch((err) => { throw normalizePoolError(err); });
  };
  const rawQuery = pool.query.bind(pool);
  pool.query = (text, values, cb) => {
    if (typeof values === 'function') {
      return rawQuery(text, (err, res) => values(err ? normalizePoolError(err) : err, res));
    }
    if (typeof cb === 'function') {
      return rawQuery(text, values, (err, res) => cb(err ? normalizePoolError(err) : err, res));
    }
    return rawQuery(text, values).catch((err) => { throw normalizePoolError(err); });
  };
  return pool;
}

export async function warmPool(pool, target = pool.options?.min ?? 0, { concurrency = 2, signal } = {}) {
  const max = pool.options?.max ?? DEFAULT_POOL_MAX;
  if (!Number.isInteger(target) || target < 0 || target > max) {
    throw new RangeError(`Warm target must be an integer between 0 and ${max}`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Warm concurrency must be a positive integer');
  }
  if (target === 0) return 0;
  if (signal?.aborted || pool.ending || pool.ended) {
    throw new Error('Pool warmup aborted');
  }

  const tracker = getPoolTracker(pool);
  const owned = new Map();
  let asyncError = null;
  let aborted = false;
  let wakeWaiter = null;
  const releaseOwned = (client, destroy) => {
    const entry = owned.get(client);
    if (!entry || entry.released) return;
    entry.released = true;
    owned.delete(client);
    client?.removeListener?.('error', entry.onError);
    try { client.release(destroy); } catch { /* ignore */ }
  };
  const releaseHeld = (destroy) => {
    for (const client of [...owned.keys()]) {
      releaseOwned(client, destroy);
    }
  };
  const adoptClient = (client) => {
    const onError = (error) => {
      if (!asyncError) asyncError = error;
      releaseHeld(true);
      wakeWaiter?.();
    };
    owned.set(client, { onError, released: false });
    client?.on?.('error', onError);
    if (aborted || asyncError || pool.ending || pool.ended) {
      releaseOwned(client, true);
      return null;
    }
    return client;
  };
  const onAbort = () => {
    aborted = true;
    releaseHeld(true);
    wakeWaiter?.();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const waitForProgress = async () => {
    const timeoutMs = pool.options?.connectionTimeoutMillis || 3000;
    const deadline = Date.now() + timeoutMs;
    while (
      !aborted && !asyncError && !pool.ending && !pool.ended
      && tracker.count() < target
      && pool.totalCount >= max && pool.idleCount === 0
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw normalizePoolError(new Error('timeout exceeded when trying to connect'));
      }
      await new Promise((resolve) => {
        let done = false;
        let timer;
        let poll;
        let unsub = () => {};
        const finish = () => {
          if (done) return;
          done = true;
          if (wakeWaiter === finish) wakeWaiter = null;
          clearTimeout(timer);
          globalThis.clearInterval(poll);
          unsub();
          resolve();
        };
        wakeWaiter = finish;
        unsub = tracker.subscribe(() => {
          if (tracker.count() >= target || pool.totalCount < max || pool.idleCount > 0) finish();
        });
        poll = globalThis.setInterval(() => {
          if (aborted || asyncError || pool.ending || pool.ended || tracker.count() >= target || pool.totalCount < max || pool.idleCount > 0) {
            finish();
          }
        }, 25);
        poll.unref?.();
        timer = setTimeout(finish, remaining);
        timer.unref?.();
      });
    }
  };

  try {
    while (tracker.count() < target) {
      if (aborted || asyncError || pool.ending || pool.ended) throw asyncError ?? new Error('Pool warmup aborted');
      const available = Math.max(0, max - pool.totalCount + pool.idleCount);
      const batchSize = Math.min(concurrency, target - tracker.count(), available);
      if (batchSize === 0) {
        await waitForProgress();
        continue;
      }
      const settled = await Promise.allSettled(
        Array.from({ length: batchSize }, () => pool.connect().then(adoptClient)),
      );
      let firstError = asyncError;
      for (const item of settled) {
        if (item.status === 'rejected' && !firstError) firstError = item.reason;
      }
      if (firstError || aborted || pool.ending || pool.ended) {
        releaseHeld(true);
        throw firstError ?? new Error('Pool warmup aborted');
      }
    }
    return tracker.count();
  } catch (error) {
    releaseHeld(true);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    releaseHeld(aborted || Boolean(asyncError) || pool.ending || pool.ended);
  }
}

export function createPoolReadiness(pool, { target = pool.options?.min ?? 0, concurrency = 2, retryCooldownMs = 1000 } = {}) {
  const max = pool.options?.max ?? DEFAULT_POOL_MAX;
  if (!Number.isInteger(target) || target < 0 || target > max) {
    throw new RangeError(`Warm target must be an integer between 0 and ${max}`);
  }
  if (!Number.isInteger(retryCooldownMs) || retryCooldownMs < 0) {
    throw new RangeError('retryCooldownMs must be a non-negative integer');
  }
  const tracker = getPoolTracker(pool);
  let ready = target === 0;
  let admitted = target === 0;
  let stopped = false;
  let inFlight = null;
  let controller = null;
  let stopPromise = null;
  let lastAttemptFailedAt = -Infinity;
  let nextRefillAt = -Infinity;
  let refillTimer = null;
  const refillIntervalMs = 100;
  const cooldownRemaining = () => retryCooldownMs - (Date.now() - lastAttemptFailedAt);
  const refillWaitRemaining = () => Math.max(
    cooldownRemaining(), tracker.count() < target ? nextRefillAt - Date.now() : 0,
  );
  const waitingForSlot = () => tracker.count() < target && pool.totalCount >= max;
  const unsubTracker = tracker.subscribe(() => {
    if (tracker.count() < target) {
      ready = false;
      scheduleRefill();
    } else if (admitted && !inFlight && !stopped && !pool.ending && !pool.ended && cooldownRemaining() <= 0) {
      ready = true;
      clearTimeout(refillTimer);
      refillTimer = null;
    }
  });

  function scheduleRefill(delayMs = 1) {
    if (!admitted || ready || stopped || inFlight || refillTimer || pool.ending || pool.ended) return;
    // pg-pool emits release before removing a discarded client. Refill outside its event stack.
    refillTimer = setTimeout(() => {
      refillTimer = null;
      void startWarm();
    }, Math.max(delayMs, refillWaitRemaining()));
    refillTimer.unref?.();
  }

  async function refill(signal) {
    // ponytail: pg-pool 3.14 has no public fresh checkout; connect() would hoard idle clients.
    // Use its pinned newClient path only for free slots; switch to a public API if pg exposes one.
    let budget = target - tracker.count();
    while (budget > 0 && !signal.aborted && !pool.ending && !pool.ended) {
      const batch = Math.min(concurrency, budget, target - tracker.count(), max - pool.totalCount);
      if (batch <= 0) return;
      budget -= batch;
      const results = await Promise.allSettled(Array.from({ length: batch }, () => new Promise((resolve, reject) => {
        pool.newClient({ callback: (error, client) => {
          if (error) return reject(normalizePoolError(error));
          client.release(signal.aborted || pool.ending || pool.ended);
          resolve();
        } });
      })));
      const failure = results.find((item) => item.status === 'rejected');
      if (failure) throw failure.reason;
    }
  }

  function startWarm() {
    if (ready || stopped || inFlight || pool.ending || pool.ended) return inFlight ?? Promise.resolve(target);
    if (admitted) {
      const blocked = waitingForSlot();
      if (blocked || refillWaitRemaining() > 0) {
        // A failed foreground handshake can free a slot without emitting a pool event.
        scheduleRefill(blocked ? refillIntervalMs : 1);
        return Promise.resolve(target);
      }
    }
    clearTimeout(refillTimer);
    refillTimer = null;
    const ac = new globalThis.AbortController();
    controller = ac;
    const run = (admitted ? refill(ac.signal) : warmPool(pool, target, { concurrency, signal: ac.signal }))
      .then(() => {
        if (stopped || ac.signal.aborted || pool.ending || pool.ended) return;
        if (tracker.count() < target) {
          if (!admitted) throw new Error('Pool warm target lost');
          // A successful batch can lose clients during refill. Pace retries, not readiness.
          nextRefillAt = Date.now() + refillIntervalMs;
          return;
        }
        ready = true;
        admitted = true;
      })
      .catch(() => {
        lastAttemptFailedAt = Date.now();
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
        if (controller === ac) controller = null;
        scheduleRefill();
      });
    inFlight = run;
    return run;
  }

  function isReady() {
    if (stopped) return false;
    if (ready) return true;
    if (!inFlight && Date.now() - lastAttemptFailedAt >= retryCooldownMs) {
      void startWarm();
    }
    return false;
  }

  function isAdmitted() {
    return admitted && !stopped;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    ready = false;
    admitted = false;
    unsubTracker();
    clearTimeout(refillTimer);
    refillTimer = null;
    controller?.abort();
    stopPromise = Promise.resolve(inFlight).catch(() => {});
    return stopPromise;
  }

  return {
    startWarm,
    isReady,
    isAdmitted,
    stop,
    get ready() { return ready && !stopped; },
    get admitted() { return admitted && !stopped; },
    get warming() { return inFlight !== null; },
  };
}
