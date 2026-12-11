// P-07 before/after measurement on the mounted UI.
// One disposable PostgreSQL 17 database and one 60-booking fixture are shared by two app servers:
// BASELINE_ROOT served at commit 5164e7ae..., AFTER_ROOT served from the local fix worktree.
// Both mounts run at 390x844 and 1440x900, three fresh Chromium runs each, cache disabled.
// This is a local loopback measurement, not a live Azure timing claim.
// Relocated from server/tests/browser-v2/p07-settlement-fanout-measure.mjs so the browser-v2 suite
// discovery does not treat this before/after benchmark as a CI browser test entrypoint.
// Source provenance: P07 audit source-manifest sha256 39d2201ff4aef8bcf417dfc0dc29ac978ec903975f04304fe13e60520759451c
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAccountApp } from '../src/account-app.js';
import { createPool } from '../src/db.js';
import { migrate } from './migrate.js';
import { seedCatalog } from './seed-catalog.js';
import { createDisposableDatabase } from '../tests/helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook } from '../tests/helpers/email-auth-fixture.js';
import { open } from '../tests/browser-v2/cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AFTER_ROOT = process.env.AFTER_ROOT || join(HERE, '../..');
const BASELINE_ROOT = process.env.BASELINE_ROOT;
const OUT_DIR = process.env.OUT_DIR;
if (!BASELINE_ROOT) throw new Error('BASELINE_ROOT is required');
if (!OUT_DIR) throw new Error('OUT_DIR is required');
await mkdir(OUT_DIR, { recursive: true });

const secret = randomBytes(32).toString('base64url');
const servers = [];
const logger = (...args) => console.log('[p07-measure]', ...args);
let containerName = null;
let rootUrl = process.env.TEST_DATABASE_URL || null;
let db = null;
let pool = null;
let webhook = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function stopAll() {
  for (const server of servers) {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }
  if (pool) await pool.end();
  if (db) await db.drop();
  if (webhook) await webhook.close();
  if (containerName) {
    try { execSync(`docker rm -f ${containerName}`, { stdio: 'ignore' }); } catch { /* already gone */ }
  }
}

try {
  if (!rootUrl) {
    const dbPass = randomBytes(12).toString('hex');
    containerName = `agri-p07-measure-${randomBytes(4).toString('hex')}`;
    logger('PostgreSQL 17 container:', containerName);
    execSync(`docker run -d --name ${containerName} -e POSTGRES_PASSWORD=${dbPass} -e POSTGRES_DB=bootstrap_test -p 127.0.0.1::5432 postgres:17-alpine`, { stdio: 'ignore' });
    const port = execSync(`docker port ${containerName} 5432`, { encoding: 'utf8' }).trim().split('\n')[0].split(':').pop();
    rootUrl = `postgresql://postgres:${dbPass}@127.0.0.1:${port}/bootstrap_test`;
    for (let i = 0; i < 100; i += 1) {
      try {
        const probe = await import('pg');
        const client = new probe.default.Client({ connectionString: rootUrl });
        await client.connect();
        await client.query('SELECT 1');
        await client.end();
        break;
      } catch {
        await sleep(200);
      }
    }
  }

  db = await createDisposableDatabase(rootUrl);
  pool = createPool(db.url, { statementTimeout: 60000 });
  logger('Database ready:', db.name);
  await migrate(pool);
  await seedCatalog(pool);

  webhook = await startOtpWebhook();
  const accountUrl = await listen(createAccountApp({
    pool,
    internalServiceToken: secret,
    throttle: { loginIpMax: 1000 },
    otpEnv: webhook.otpEnv,
    log: () => {},
  }));

  const baselineModule = await import(pathToFileURL(join(BASELINE_ROOT, 'server/src/app.js')).href);
  const afterModule = await import(pathToFileURL(join(AFTER_ROOT, 'server/src/app.js')).href);
  const baselineOrigin = await listen(baselineModule.createApp({
    pool, accountServiceUrl: accountUrl, internalServiceToken: secret, evidenceStore: null, log: () => {},
  }));
  const afterOrigin = await listen(afterModule.createApp({
    pool, accountServiceUrl: accountUrl, internalServiceToken: secret, evidenceStore: null, log: () => {},
  }));
  assert.notEqual(baselineOrigin, afterOrigin);
  logger('Baseline and after app services on loopback');

  const password = `P07-${randomBytes(8).toString('hex')}`;
  const farmer = await createVerifiedSession(afterOrigin, {
    pool, roles: [], webhook, password, ...synthetic('p07_farmer'),
  });
  const coop = await createVerifiedSession(afterOrigin, {
    pool, roles: ['coop'], webhook, password, ...synthetic('p07_coop'),
  });
  const provider = await createVerifiedSession(afterOrigin, {
    pool, roles: ['provider'], webhook, password, ...synthetic('p07_provider'),
  });
  const operator = await createVerifiedSession(afterOrigin, {
    pool, roles: ['operator'], webhook, password, ...synthetic('p07_operator'),
  });

  const serviceId = (await pool.query("SELECT id FROM dispatch.services WHERE code = 'tillage-tractor'")).rows[0].id;
  const machineId = (await pool.query(
    "INSERT INTO dispatch.machines (owner_id, name, machine_type) VALUES ($1, 'Máy P07 đo', 'tractor') RETURNING id",
    [provider.id],
  )).rows[0].id;

  const bookingIds = [];
  for (let i = 0; i < 60; i += 1) {
    const fieldId = (await pool.query(
      "INSERT INTO dispatch.fields (owner_id, name, locality, area_m2) VALUES ($1, $2, 'Thoại Sơn, An Giang', 10000) RETURNING id",
      [farmer.id, `Ruộng P07 ${i + 1}`],
    )).rows[0].id;
    const bookingId = (await pool.query(
      `INSERT INTO dispatch.bookings (owner_id, field_id, service_id, start_at, end_at, field_name, field_area_m2,
         service_code, service_name, service_data_label, price_per_ha_vnd, total_vnd, coordinator_id, state)
       SELECT $1, $2, id, '2027-02-01T08:00:00Z', '2027-02-01T12:00:00Z', $3, 10000, code, name, data_label,
         price_per_ha_vnd, floor((price_per_ha_vnd::numeric * 10000 + 5000) / 10000)::bigint, $4, 'ASSIGNED'
         FROM dispatch.services WHERE id = $5 RETURNING id`,
      [farmer.id, fieldId, `Ruộng P07 ${i + 1}`, coop.id, serviceId],
    )).rows[0].id;
    bookingIds.push(bookingId);
  }

  const packageId = (await pool.query(
    `INSERT INTO dispatch.packages (coop_id, service_id, locality, window_start_at, window_end_at, status,
       provider_id, machine_id, operator_id)
     VALUES ($1, $2, 'Thoại Sơn, An Giang', '2027-02-01T06:00:00Z', '2027-02-01T18:00:00Z', 'CLAIMED', $3, $4, $5)
     RETURNING id`,
    [coop.id, serviceId, provider.id, machineId, operator.id],
  )).rows[0].id;
  for (const bookingId of bookingIds) {
    await pool.query('INSERT INTO dispatch.package_bookings (package_id, booking_id) VALUES ($1, $2)', [packageId, bookingId]);
  }

  // Same payment semantics as the detail APIs: one agreed booking, one owner-only proposal.
  const agreedId = bookingIds[0];
  await pool.query(
    'INSERT INTO dispatch.acceptances (booking_id, version, proposer_id, area_m2, total_vnd) VALUES ($1, 1, $2, 10000, 900000)',
    [agreedId, provider.id],
  );
  for (const party of ['owner', 'provider']) {
    await pool.query(
      'INSERT INTO dispatch.acceptance_consents (booking_id, version, party, actor_id) VALUES ($1, 1, $2, $3)',
      [agreedId, party, party === 'owner' ? farmer.id : provider.id],
    );
  }
  for (const [amount, reference, confirmed] of [['200000', 'P07MEAS-CONF-1', true], ['100000', 'P07MEAS-REP-1', false]]) {
    const paymentId = (await pool.query(
      'INSERT INTO dispatch.payments (booking_id, acceptance_version, payer_id, amount_vnd, reference) VALUES ($1, 1, $2, $3, $4) RETURNING id',
      [agreedId, farmer.id, amount, reference],
    )).rows[0].id;
    await pool.query(
      "INSERT INTO dispatch.payment_events (payment_id, event_type, actor_id) VALUES ($1, 'PAYMENT_REPORTED', $2)",
      [paymentId, farmer.id],
    );
    if (confirmed) {
      await pool.query(
        "INSERT INTO dispatch.payment_events (payment_id, event_type, actor_id) VALUES ($1, 'PAYMENT_CONFIRMED', $2)",
        [paymentId, provider.id],
      );
    }
  }
  await pool.query(
    'INSERT INTO dispatch.acceptances (booking_id, version, proposer_id, area_m2, total_vnd) VALUES ($1, 1, $2, 10000, 500000)',
    [bookingIds[1], provider.id],
  );
  await pool.query(
    "INSERT INTO dispatch.acceptance_consents (booking_id, version, party, actor_id) VALUES ($1, 1, 'owner', $2)",
    [bookingIds[1], farmer.id],
  );

  logger('Fixture ready:', { bookings: bookingIds.length, packageId, agreedId });

  async function login(browser, origin) {
    await browser.go(`${origin}/v2/`);
    await browser.waitFor('location.hash.startsWith("#/chung/C-01")');
    await browser.fill('input[name=email]', provider.email);
    await browser.fill('input[name=password]', password);
    await browser.click('form button[type=submit]');
    await browser.waitFor('location.hash.startsWith("#/chu-may/")');
  }

  async function counters(browser) {
    return browser.ev(`(()=>{
      const entries=[...document.querySelectorAll('.summary-line__item')].map((el)=>{
        const muted=[...el.querySelectorAll('.muted')];
        return [
          (muted.length ? muted[muted.length-1].textContent : '').replace(/\\u00a0/g,' ').trim(),
          (el.querySelector('strong')?.textContent||'').replace(/\\s+/g,' ').trim(),
        ];
      });
      return Object.fromEntries(entries);
    })()`);
  }

  async function measureRun(variantName, origin, viewport, run) {
    const browser = await open({ width: viewport.width, height: viewport.height, mobile: viewport.mobile });
    try {
      await browser.send('Network.enable');
      await browser.send('Network.setCacheDisabled', { cacheDisabled: true });
      await login(browser, origin);
      const requests = [];
      browser.on('Network.requestWillBeSent', (p) => requests.push({ url: p.request.url, type: p.type }));
      await browser.ev('performance.mark("p07-start")');
      const t0 = await browser.ev('performance.now()');
      await browser.ev('location.hash="#/chu-may/P-07"');
      await browser.waitFor('document.body.innerText.includes("đơn trong các gói đã nhận")', 30000);
      const t1 = await browser.ev('performance.now()');
      const c = await counters(browser);
      const layout = await browser.layout();
      assert.ok(layout && layout.sw <= layout.w + 1 && layout.wide.length === 0,
        `${variantName} ${viewport.name} horizontal overflow: ${JSON.stringify(layout)}`);
      const api = requests.filter((r) => r.url.includes('/api/'));
      const settlementReads = requests.filter((r) => /\/api\/bookings\/[0-9a-f-]{36}\/(acceptance|payments)$/i.test(r.url));
      const aggregateReads = requests.filter((r) => r.url.includes('/api/provider/settlements'));
      const packageDetailReads = requests.filter((r) => /\/api\/packages\/[0-9a-f-]{36}$/i.test(r.url));
      await browser.ev('document.querySelector(".summary-line")?.scrollIntoView({block:"center"})');
      await browser.shot(join(OUT_DIR, `p07-${variantName}-${viewport.name}-run${run}.png`));
      return {
        viewport: viewport.name,
        run,
        elapsedMs: Math.round(t1 - t0),
        totalRequests: requests.length,
        apiRequests: api.length,
        settlementReads: settlementReads.length,
        aggregateReads: aggregateReads.length,
        packageDetailReads: packageDetailReads.length,
        layout: { scrollWidth: layout.sw, innerWidth: layout.w, wide: layout.wide.length },
        counters: c,
        errors: browser.errors.length + browser.consoleErrors.length,
      };
    } finally {
      await browser.close();
    }
  }

  async function detailCheck(variantName, origin, viewport) {
    const browser = await open({ width: viewport.width, height: viewport.height, mobile: viewport.mobile });
    try {
      await browser.send('Network.enable');
      await browser.send('Network.setCacheDisabled', { cacheDisabled: true });
      await login(browser, origin);
      await browser.ev(`location.hash=${JSON.stringify(`#/chu-may/P-07?id=${agreedId}`)}`);
      await browser.waitFor('document.body.innerText.includes("Thanh toán thêm đã xác nhận")', 30000);
      const body = await browser.ev('document.body.innerText');
      const text = body.replace(/\s+/g, ' ');
      const expected = [
        '200.000 đ',
        '100.000 đ',
        'Còn lại chưa xác nhận 700.000 đ',
      ];
      for (const needle of expected) assert.ok(text.includes(needle), `detail missing ${needle}`);
      await browser.ev(`[...document.querySelectorAll('h2,h3')].find(el=>el.textContent.includes('Ghi nhận chuyển tiền'))?.scrollIntoView({block:'start'})`);
      await browser.shot(join(OUT_DIR, `p07-detail-${variantName}-${viewport.name}.png`));
      return { ok: true, needles: expected.length };
    } finally {
      await browser.close();
    }
  }

  const viewports = [
    { name: '390x844', width: 390, height: 844, mobile: true },
    { name: '1440x900', width: 1440, height: 900, mobile: false },
  ];
  const variants = [
    { name: 'before', origin: baselineOrigin, commit: '5164e7ae6917f8e34812818fb471fc6b944fcbcf' },
    { name: 'after', origin: afterOrigin, commit: 'local-working-tree' },
  ];

  const runs = [];
  for (const variant of variants) {
    for (const viewport of viewports) {
      for (let run = 1; run <= 3; run += 1) {
        logger(variant.name, viewport.name, 'run', run);
        const result = await measureRun(variant.name, variant.origin, viewport, run);
        runs.push({ variant: variant.name, ...result });
        logger('counters', JSON.stringify(result.counters));
        if (variant.name === 'before') {
          assert.equal(result.settlementReads, 120, `baseline must fan out 2 reads x 60 bookings: ${JSON.stringify(result)}`);
        } else {
          assert.equal(result.settlementReads, 2, `after must read details only for the opened booking: ${JSON.stringify(result)}`);
          assert.ok(result.aggregateReads >= 1, 'aggregate page requested');
        }
        assert.equal(result.counters['Tổng đơn'], '60');
        assert.equal(result.counters['Chờ nghiệm thu'], '1');
        assert.equal(result.counters['Thanh toán thêm chờ xác nhận'], '1');
        assert.equal(result.counters['Thanh toán thêm đã xác nhận'], '200.000 đ');
      }
    }
  }

  const detail = {};
  for (const variant of variants) {
    detail[variant.name] = await detailCheck(variant.name, variant.origin, viewports[0]);
  }

  const summary = {};
  for (const viewport of viewports) {
    summary[viewport.name] = {};
    for (const variant of variants) {
      const list = runs.filter((r) => r.variant === variant.name && r.viewport === viewport.name);
      const mean = (key) => Math.round(list.reduce((sum, r) => sum + r[key], 0) / list.length * 10) / 10;
      summary[viewport.name][variant.name] = {
        runs: list.length,
        elapsedMsMean: mean('elapsedMs'),
        totalRequestsMean: mean('totalRequests'),
        apiRequestsMean: mean('apiRequests'),
        settlementReadsMean: mean('settlementReads'),
        aggregateReadsMean: mean('aggregateReads'),
        packageDetailReadsMean: mean('packageDetailReads'),
      };
    }
    assert.ok(summary[viewport.name].after.elapsedMsMean < summary[viewport.name].before.elapsedMsMean,
      `after must be faster at ${viewport.name}`);
    assert.ok(summary[viewport.name].after.apiRequestsMean < summary[viewport.name].before.apiRequestsMean,
      `after must issue fewer API requests at ${viewport.name}`);
  }

  const out = {
    generatedAt: new Date().toISOString(),
    scope: 'P-07 local loopback mounted UI, same disposable database and 60-booking fixture for before/after',
    notA: 'Not an Azure/live latency measurement; absolute seconds are local only',
    baseline: { commit: '5164e7ae6917f8e34812818fb471fc6b944fcbcf', root: BASELINE_ROOT },
    after: { commit: 'local-working-tree', root: AFTER_ROOT },
    fixture: { database: db.name, bookings: bookingIds.length, packageId, agreedBookingId: agreedId },
    conditions: { network: 'loopback', cacheDisabled: true, runsPerCell: 3, viewports: viewports.map((v) => v.name) },
    runs,
    summary,
    detail,
  };
  const outPath = join(OUT_DIR, 'p07-before-after-local.json');
  await writeFile(outPath, `${JSON.stringify(out, null, 2)}\n`);
  logger('Wrote', outPath);
  console.log(JSON.stringify({ outPath, summary, detail }, null, 2));
} finally {
  await stopAll();
}

function synthetic(prefix) {
  const identity = {
    username: `${prefix}_${randomBytes(3).toString('hex')}`.slice(0, 30),
    email: `${prefix}_${randomBytes(3).toString('hex')}@example.test`,
    phone: `09${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`,
    name: `P07 ${prefix}`,
  };
  return identity;
}
