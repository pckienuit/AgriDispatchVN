// Browser E2E test for DEV-33 evidence contexts on owned screens:
// - O-01 active shift evidence upload with client EXIF removal, compression, progress, and reconcile-before-retry
// - P-06 read-only shift evidence viewing + full modal
// - P-07 acceptance evidence upload + non-financial-proof notice
// - P-10 dispute evidence upload via unified component
// Checked at 1440x900 and 390x844 in both light and dark themes with zero overflow/console errors.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { createLocalEvidenceStore } from '../../src/local-evidence-store.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { detectExifMetadata } from '../../../web/v2/kit/evidence-upload.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

parseDisposableRoot(process.env.TEST_DATABASE_URL);

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const log = (...args) => console.log('[evidence-context-ui]', ...args);
const PASSWORD = 'TestPass!12345';
const secret = randomBytes(32).toString('base64url');
const day0 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const at = (d, hourVn) => new Date(day0 + d * 86400000 + (hourVn - 7) * 3600000).toISOString();

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const evidenceDir = await mkdtemp(join(tmpdir(), 'agri-ev-ui-store-'));
const fixtureDir = await mkdtemp(join(tmpdir(), 'agri-ev-ui-files-'));
const shotsDir = process.env.EVIDENCE_SHOTS || '/home/pckien/.hermes/profiles/agri-dispatch/cache/scratch/ev-shots';
await mkdir(shotsDir, { recursive: true });
const servers = [];
let browser;
let origin;
let webhook;
let actorIdx = 0;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  assert.ok(res.ok, `${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

async function actor(role, name) {
  const ident = syntheticIdentity(++actorIdx, { prefix: `evc_${role}` });
  const s = await createVerifiedSession(origin, {
    pool,
    roles: role === 'farmer' ? [] : [role],
    webhook,
    ...ident,
    password: PASSWORD,
    name,
  });
  return { id: s.id, email: s.email, phone: s.phone, token: s.token };
}

async function signIn(who, slug) {
  await browser.send('Network.clearBrowserCookies');
  await browser.go(`${origin}/v2/?signin=${Date.now()}#/chung/C-01`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', who.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith('#/${slug}/')`);
}

async function uploadViaFileInput(filePath) {
  const doc = await browser.send('DOM.getDocument', { depth: -1 });
  const input = await browser.send('DOM.querySelector', {
    nodeId: doc.result.root.nodeId,
    selector: 'input.ev-file-input',
  });
  assert.ok(input.result?.nodeId, 'missing input.ev-file-input');
  await browser.send('DOM.setFileInputFiles', {
    nodeId: input.result.nodeId,
    files: [filePath],
  });
}

async function checkLayout(label, shotName) {
  const l = await browser.layout();
  assert.ok(l.sw <= l.w && l.wide.length === 0, `${label} overflow: ${JSON.stringify(l)}`);
  if (shotName) {
    await browser.ev(`document.querySelector('.ev-panel')?.scrollIntoView({ block: 'center' })`);
    await browser.shot(join(shotsDir, `${shotName}-light.png`));
  }
  await browser.ev(`document.documentElement.setAttribute('data-theme', 'dark')`);
  await browser.sleep(100);
  const dark = await browser.layout();
  assert.ok(dark.sw <= dark.w && dark.wide.length === 0, `${label} dark overflow: ${JSON.stringify(dark)}`);
  if (shotName) {
    await browser.shot(join(shotsDir, `${shotName}-dark.png`));
  }
  await browser.ev(`document.documentElement.removeAttribute('data-theme')`);
}

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const store = createLocalEvidenceStore({ rootDir: evidenceDir });
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret, evidenceStore: store }));

  const farmer = await actor('farmer', 'Nông dân UI');
  const coop = await actor('coop', 'HTX UI');
  const provider = await actor('provider', 'Chủ máy UI');
  const operator = await actor('operator', 'Thợ lái UI');

  const { items: services } = await api('GET', '/api/services?limit=100');
  const serviceId = services.find((s) => s.code === 'harvest-combine').id;
  await api('PUT', '/api/provider/bank-account', {
    token: provider.token,
    body: { bankBin: '970436', bankName: 'Ngân hàng kiểm thử', accountNumber: '0000000000', accountHolder: 'Fixture Evidence' },
  });
  await api('POST', '/api/machines', { token: provider.token, body: { name: 'Máy gặt UI', type: 'harvester' } });
  const machineId = (await api('GET', '/api/machines', { token: provider.token })).items[0].id;
  const { job } = await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: 'Tuyển thợ UI', locality: 'Xã kiểm thử', capacity: 1, startAt: at(1, 6), endAt: at(30, 18), wageType: 'PER_SHIFT', wageAmountVnd: 1200000, shiftHours: 8, machineType: 'harvester', taskSummary: 'Gặt lúa theo lịch hai bên đã hẹn.', payDueAt: at(30, 18), lodgingResponsibility: 'Chủ máy lo ăn ở trong ngày.', travelResponsibility: 'Thợ tự túc di chuyển tới ruộng.', experienceRequirement: 'Đã lái máy gặt một vụ trở lên.' },
  });
  const { application } = await api('POST', `/api/jobs/${job.id}/applications`, { token: operator.token, body: {} });
  const { offer } = await api('POST', `/api/applications/${application.id}/offers`, { token: provider.token, body: {} });
  await api('POST', `/api/offers/${offer.id}/accept`, { token: operator.token, body: {} });

  const { field } = await api('POST', '/api/fields', { token: farmer.token, body: { name: 'Thửa UI', locality: 'Xã kiểm thử', areaM2: 10000 } });
  const { booking } = await api('POST', '/api/bookings', {
    token: farmer.token,
    headers: { 'Idempotency-Key': `ev-ui-${randomBytes(6).toString('hex')}` },
    body: { fieldId: field.id, serviceId, startAt: at(14, 8), endAt: at(14, 12) },
  });
  await api('POST', `/api/bookings/${booking.id}/coordinator`, { token: farmer.token, body: { coordinatorId: coop.id } });
  const pkgId = (await api('POST', '/api/packages', { token: coop.token, body: { bookingIds: [booking.id] } })).package.id;
  await api('POST', `/api/packages/${pkgId}/claim`, { token: provider.token, body: { machineId, operatorId: operator.id } });
  await api('POST', `/api/bookings/${booking.id}/readiness`, { token: farmer.token, body: { drained: true, mature: true, intakeReady: true } });
  await api('POST', `/api/bookings/${booking.id}/inspections`, { token: coop.token, body: { result: 'PASSED' } });
  const { shift } = await api('POST', `/api/packages/${pkgId}/shifts/start`, { token: operator.token, body: {} });

  // Build synthetic JPEG with real EXIF metadata + synthetic PNG
  const jpgExifBytes = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 24, g: 130, b: 60 } } })
    .jpeg({ quality: 92 })
    .withMetadata({ exif: { IFD0: { Make: 'SyntheticFieldCam' } } })
    .toBuffer();
  assert.equal(detectExifMetadata(jpgExifBytes), true, 'fixture JPEG must carry EXIF');
  const jpgExifPath = join(fixtureDir, 'field-exif.jpg');
  await writeFile(jpgExifPath, jpgExifBytes);

  const pngBytes = await sharp({ create: { width: 300, height: 220, channels: 3, background: { r: 190, g: 130, b: 20 } } })
    .png()
    .toBuffer();
  const pngPath = join(fixtureDir, 'field-clean.png');
  await writeFile(pngPath, pngBytes);

  // 1. Operator O-01 at 390x844: upload EXIF JPEG, verify client stripped EXIF, thumbnail + full viewer
  browser = await open({ width: 390, height: 844, mobile: true });
  await signIn(operator, 'tho-lai');
  await browser.hash(`#/tho-lai/O-01?id=${shift.id}`);
  await browser.waitText('Ảnh hiện trường ca máy');
  await uploadViaFileInput(jpgExifPath);
  await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
  await browser.waitFor('!!document.querySelector("img.ev-thumb-img") && document.querySelector("img.ev-thumb-img").naturalWidth > 0');

  const shiftRows = (await pool.query("SELECT id, object_key FROM dispatch.evidence WHERE shift_id = $1 AND status = 'UPLOADED'", [shift.id])).rows;
  assert.equal(shiftRows.length, 1);
  const storedShiftBlob = await store.get(shiftRows[0].object_key);
  assert.equal(detectExifMetadata(storedShiftBlob.bytes), false, 'client compression must strip EXIF before upload');

  await browser.clickText('Xem ảnh', 'button');
  await browser.waitFor('!!document.querySelector("img.ev-modal-img") && document.querySelector("img.ev-modal-img").naturalWidth > 0');
  await browser.clickText('Đóng', 'button');
  await checkLayout('O-01 390', 'o01-390');
  log('PASS O-01 shift evidence upload, EXIF strip, thumbnail & modal viewer');

  // 2. Simulate unknown POST outcome after server already committed: fulfill response as 503, then reconcile-before-retry!
  let droppedOnce = false;
  browser.on('Fetch.requestPaused', async (params) => {
    if (!droppedOnce && params.request.method === 'POST' && params.request.url.includes(`/api/shifts/${shift.id}/evidence`)) {
      droppedOnce = true;
      await browser.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 503,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ error: { code: 'STORAGE_UNAVAILABLE' } })).toString('base64'),
      });
      return;
    }
    await browser.send('Fetch.continueRequest', { requestId: params.requestId });
  });
  await browser.send('Fetch.enable', {
    patterns: [{ urlPattern: `*/api/shifts/${shift.id}/evidence`, requestStage: 'Response' }],
  });
  await uploadViaFileInput(pngPath);
  await browser.waitText('Chưa rõ kết quả');
  await browser.waitText('Đối chiếu và thử lại');
  await browser.send('Fetch.disable');

  // Server actually committed the 2nd image during Response-stage intercept; clicking reconcile matches it without duplicating!
  await browser.clickText('Đối chiếu và thử lại', 'button');
  await browser.waitText('Đã lưu trên máy chủ: 2/10 ảnh.');
  const afterReconcileCount = (await pool.query("SELECT count(*)::int n FROM dispatch.evidence WHERE shift_id = $1 AND status = 'UPLOADED'", [shift.id])).rows[0].n;
  assert.equal(afterReconcileCount, 2, 'reconcile must match server item without duplicate rows');
  log('PASS O-01 uncertain upload reconciled cleanly via GET list before retry');

  // 3. Provider P-06 (read-only shift evidence) and P-07 (acceptance evidence) at 1440 & 390
  await api('POST', `/api/shifts/${shift.id}/complete`, { token: operator.token, body: { areaM2: 10000 } });
  await browser.viewport(1440, 900, false);
  await signIn(provider, 'chu-may');

  await browser.hash(`#/chu-may/P-06?id=${shift.id}`);
  await browser.waitText('Ảnh hiện trường ca máy');
  await browser.waitText('Đã lưu trên máy chủ: 2/10 ảnh.');
  assert.equal(await browser.ev('!!document.querySelector("input.ev-file-input")'), false, 'P-06 must be read-only for provider');
  await checkLayout('P-06 1440');
  log('PASS P-06 read-only shift evidence at 1440px');

  await browser.hash(`#/chu-may/P-07?id=${booking.id}`);
  await browser.waitText('Ảnh hồ sơ nghiệm thu');
  await browser.waitText('không phải bằng chứng thanh toán');
  await uploadViaFileInput(pngPath);
  await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
  const accRows = (await pool.query("SELECT id FROM dispatch.evidence WHERE booking_id = $1 AND context_type = 'ACCEPTANCE' AND status = 'UPLOADED'", [booking.id])).rows;
  assert.equal(accRows.length, 1);
  await checkLayout('P-07 1440', 'p07-1440');
  await browser.viewport(390, 844, true);
  await checkLayout('P-07 390', 'p07-390');
  await browser.ev(`document.querySelector('input.ev-file-input').focus()`);
  assert.equal(await browser.ev(`document.activeElement?.classList.contains('ev-file-input')`), true, 'file input must be focusable');
  log('PASS P-07 acceptance evidence upload + non-financial disclaimer at 1440px & 390px');

  // 4. Provider P-10 dispute evidence via unified component
  const { dispute } = await api('POST', `/api/bookings/${booking.id}/disputes`, {
    token: farmer.token,
    body: { reason: 'QUALITY', details: 'Kiểm tra ảnh chứng cứ khiếu nại trên P-10.' },
  });
  await browser.hash(`#/chu-may/P-10?id=${dispute.id}`);
  await browser.waitText('Chứng cứ hình ảnh');
  await uploadViaFileInput(pngPath);
  await browser.waitText('Đã lưu trên máy chủ: 1/10 ảnh.');
  const dispRows = (await pool.query("SELECT id FROM dispatch.evidence WHERE dispute_id = $1 AND context_type = 'DISPUTE' AND status = 'UPLOADED'", [dispute.id])).rows;
  assert.equal(dispRows.length, 1);
  await checkLayout('P-10 390', 'p10-390');
  log('PASS P-10 dispute evidence upload at 390px');

  assert.deepEqual(browser.errors, []);
  const expected503 = browser.consoleErrors.filter((e) => e.includes('503 (Service Unavailable)'));
  const unexpectedConsole = browser.consoleErrors.filter((e) => !e.includes('503 (Service Unavailable)'));
  assert.equal(expected503.length, 1, 'exactly one expected 503 from simulated uncertain POST');
  assert.deepEqual(unexpectedConsole, []);
  log('PASS evidence-context-ui', { shotsDir });
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })));
      if (webhook) await webhook.close();
      await pool.end();
    } finally {
      await db.drop();
      await rm(evidenceDir, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  }
}
