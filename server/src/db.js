import pg from 'pg';

const POOL_TIMEOUT_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);
const DB_UNAVAILABLE_CODE = /^(08|57P01|53300|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)/;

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

export function createPool(databaseUrl, { statementTimeout = 5000 } = {}) {
  const pool = new pg.Pool({
    ...databaseOptions(databaseUrl),
    max: 10,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30000,
    statement_timeout: statementTimeout,
    query_timeout: statementTimeout + 1000,
  });
  pool.on('error', (error) => console.error('Idle database connection failed', { name: error.name, code: error.code }));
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
