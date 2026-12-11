// Local provisional composition test for the G2 hiring UI (P-08/P-09 + H-10/H-11) and the P-07 reported-count merge.
// Sources copied byte-for-byte into this worktree: recruitment backend delta and P-07 settlements read path.
// Fresh disposable PostgreSQL 17 container, real account + app HTTP on loopback, headless Chromium at 390 and 1440.
// No mocks for the flows under test: every hiring action runs through the mounted API and is re-read after a reload.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';
import {
  completionState, hiringNav, jobExpired, jobMissingTerms, mergeSettlementPayments, reviewsUnlocked, validateJobTermsInput,
} from '../../../web/v2/screens/provider.js';
import { jobMatches } from '../../../web/v2/screens/operator.js';

const log = (...args) => console.log('[hiring-ui-local]', ...args);
const SHOTS = process.env.HIRING_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-hiring-shots-')));
await mkdir(SHOTS, { recursive: true });

const PASSWORD = 'TestPass!12345';
const secret = randomBytes(32).toString('base64url');
const servers = [];
const pages = [];
const pageErrors = [];
let containerName = null;
let rootUrl = process.env.TEST_DATABASE_URL || null;
let db = null;
let pool = null;
let origin = null;
let accountUrl = null;
let browser = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (offsetDays, hour) => {
  const d = new Date(Date.now() + offsetDays * 86400000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};
const localInput = (isoText) => {
  const d = new Date(isoText);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function api(method, path, { token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function must(method, path, opts) {
  const res = await api(method, path, opts);
  assert.ok(res.status >= 200 && res.status < 300, `${method} ${path} failed (${res.status}): ${JSON.stringify(res.data)}`);
  return res.data;
}

let webhook = null;

async function makeActor(role, n) {
  const session = await createVerifiedSession(accountUrl, {
    pool,
    roles: role === 'farmer' ? [] : [role],
    webhook,
    ...syntheticIdentity(n, { prefix: role }),
    password: PASSWORD,
    name: `Thử ${role} ${n}`,
  });
  return { role, email: session.email, id: session.id, token: session.token };
}

async function openApp(person, { width, height, mobile, home }) {
  if (browser) {
    pageErrors.push(...browser.errors);
    await browser.close();
  }
  browser = await open({ width, height, mobile });
  pages.push(browser);
  await browser.go(`${origin}/v2/`);
  await browser.waitFor('location.hash.startsWith("#/chung/C-01")');
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', person.email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith(${JSON.stringify(`#/${home}/`)})`);
  await assertRouteFocus(`login return to ${home} at ${width}px`);
  return browser;
}

async function reload() {
  await browser.ev('location.reload()');
  await sleep(1200);
}

async function noOverflow(label) {
  const layout = await browser.layout();
  assert.ok(layout && layout.sw <= layout.w && layout.wide.length === 0, `${label} horizontal overflow: ${JSON.stringify(layout)}`);
}

const bodyText = () => browser.ev('document.body.innerText');

// Existing shell focus contract (web/v2/app/main.js paint + kit/ui.js dialogs), asserted, not redesigned:
// a route change focuses the rendered H1 inside #main, and a closed dialog returns focus to a live control.
async function activeFocus() {
  return browser.ev(`(()=>{const a=document.activeElement;return a?{tag:a.tagName,id:a.id||null,inMain:!!a.closest('#main'),connected:a.isConnected,isBody:a===document.body}:null;})()`);
}
// The shell focuses the route H1 with tabindex=-1: inside #main on the desktop frame, in the top bar on the
// mobile frame (web/v2/app/main.js paint). Either way focus must land on the route heading, never on body.
async function assertRouteFocus(label) {
  const f = await activeFocus();
  assert.ok(f && f.connected && !f.isBody && (f.tag === 'H1' || f.inMain || f.id === 'main'),
    `${label}: focus must land on the route heading, got ${JSON.stringify(f)}`);
}
async function assertFocusReturned(label) {
  const f = await activeFocus();
  assert.ok(f && f.connected && !f.isBody, `${label}: focus must return to a live control, got ${JSON.stringify(f)}`);
}

// Confirmation sheets repeat the trigger label, so scope the confirm click to the open dialog.
async function dialogConfirm(label) {
  const clicked = await browser.ev(`(()=>{const d=document.querySelector('[role=dialog]');if(!d)return false;const b=[...d.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(label)});if(!b)return false;b.click();return true;})()`);
  assert.equal(clicked, true, `dialog button "${label}" not found`);
  await sleep(400);
}

// Several forms can share a screen (completion note, pay report, review); submit the one owning the named field.
async function submitFormWith(fieldName) {
  await browser.ev(`(()=>{const f=document.querySelector('form:has([name="'+${JSON.stringify(fieldName)}+'"])');if(!f)throw new Error('no form with '+${JSON.stringify(fieldName)});const b=f.querySelector('button[type=submit]');if(!b)throw new Error('no submit');b.click();})()`);
  await sleep(400);
}

// ---------------------------------------------------------------- pure checks
function runUnitChecks() {
  const missing = validateJobTermsInput({});
  assert.ok(missing.payload === null);
  for (const field of ['taskSummary', 'experienceRequirement', 'lodgingResponsibility', 'travelResponsibility', 'payDueAt', 'wageType', 'machineType']) {
    assert.ok(missing.errors[field], `missing field ${field} must be reported before publish`);
  }
  assert.equal(missing.errors.wageAmountVnd, undefined, 'no wage amount is demanded before a wage type is chosen');
  const ok = validateJobTermsInput({
    taskSummary: ' Gặt 1,2 ha ',
    experienceRequirement: ' Tối thiểu 2 vụ ',
    lodgingResponsibility: 'Bên tuyển hỗ trợ',
    travelResponsibility: 'Thợ tự túc',
    payDueAtLocal: '2026-12-25T08:00',
    wageType: 'PER_HA',
    wageAmountVnd: '450000',
    machineType: 'harvester',
    requiredSkills: ' DC-70 , 2 vụ ',
  });
  assert.ok(ok.payload, JSON.stringify(ok.errors));
  assert.equal(ok.payload.taskSummary, 'Gặt 1,2 ha');
  assert.equal(ok.payload.experienceRequirement, 'Tối thiểu 2 vụ');
  assert.equal(ok.payload.wageAmountVnd, 450000);
  assert.equal(ok.payload.shiftHours, null, 'per-hectare postings carry no shift hours');
  assert.deepEqual(ok.payload.requiredSkills, ['DC-70', '2 vụ']);
  const negotiated = validateJobTermsInput({
    taskSummary: 'Gặt thuê',
    experienceRequirement: 'Một vụ',
    lodgingResponsibility: 'Thợ tự túc',
    travelResponsibility: 'Thợ tự túc',
    payDueAtLocal: '2026-12-25T08:00',
    wageType: 'NEGOTIABLE',
    wageAmountVnd: '',
    machineType: 'harvester',
    requiredSkills: '',
  });
  assert.ok(negotiated.payload, JSON.stringify(negotiated.errors));
  assert.equal(negotiated.payload.wageAmountVnd, null, 'negotiated wage must not invent an amount');
  assert.equal(negotiated.payload.shiftHours, null);
  const missingHours = validateJobTermsInput({
    taskSummary: 'x', experienceRequirement: 'y', lodgingResponsibility: 'z', travelResponsibility: 'w', payDueAtLocal: '2026-12-25T08:00', wageType: 'PER_SHIFT', wageAmountVnd: '', machineType: 'harvester', requiredSkills: '',
  });
  assert.ok(missingHours.errors.wageAmountVnd, 'a per-shift wage needs an amount');
  assert.ok(missingHours.errors.shiftHours, 'a per-shift wage needs the hours in a shift');
  const shiftOk = validateJobTermsInput({
    taskSummary: 'x', experienceRequirement: 'y', lodgingResponsibility: 'z', travelResponsibility: 'w', payDueAtLocal: '2026-12-25T08:00', wageType: 'PER_SHIFT', wageAmountVnd: '1200000', shiftHours: '8', machineType: 'harvester', requiredSkills: '',
  });
  assert.ok(shiftOk.payload, JSON.stringify(shiftOk.errors));
  assert.equal(shiftOk.payload.shiftHours, 8);
  assert.ok(validateJobTermsInput({
    taskSummary: 'x', experienceRequirement: 'y', lodgingResponsibility: 'z', travelResponsibility: 'w', payDueAtLocal: '2026-12-25T08:00', wageType: 'PER_SHIFT', wageAmountVnd: '1200000', shiftHours: '25', machineType: 'harvester', requiredSkills: '',
  }).errors.shiftHours, 'shift hours above 24 are refused');

  assert.deepEqual(jobMissingTerms({
    taskSummary: 'x', experienceRequirement: 'y', payDueAt: 'a', lodgingResponsibility: 'b', travelResponsibility: 'c', wageType: 'NEGOTIABLE', wageAmountVnd: null, machineType: 'tractor', requiredSkills: [],
  }), []);
  assert.deepEqual(jobMissingTerms({ title: 'Tin cũ', wageType: 'PER_HA' }), ['Nhiệm vụ', 'Kinh nghiệm yêu cầu', 'Hạn trả công', 'Ăn ở', 'Đi lại', 'Loại máy', 'Mức tiền công']);
  assert.deepEqual(jobMissingTerms({ taskSummary: 'x', experienceRequirement: 'y', payDueAt: 'a', lodgingResponsibility: 'b', travelResponsibility: 'c', wageType: 'PER_SHIFT', wageAmountVnd: '1', machineType: 'tractor' }), ['Số giờ mỗi ca']);
  assert.equal(jobExpired({ expired: true }), true);
  assert.equal(jobExpired({ expired: false, status: 'OPEN' }), false);
  assert.equal(hiringNav({ user: { roles: ['provider'] } }).role, 'chu-may');
  assert.deepEqual(hiringNav({ user: { roles: ['coop'] } }), { role: 'htx', list: 'H-10', detail: 'H-11', posterLabel: 'Hợp tác xã' });

  // Owner decision: reviews need BOTH independent completion confirmations, never a receipt.
  assert.equal(reviewsUnlocked(null), false);
  assert.equal(reviewsUnlocked({ startedAt: 'a', providerCompletedAt: 'b' }), false);
  assert.equal(reviewsUnlocked({ startedAt: 'a', providerCompletedAt: 'b', operatorCompletedAt: null }), false);
  assert.equal(reviewsUnlocked({ startedAt: 'a', providerCompletedAt: 'b', operatorCompletedAt: 'c' }), true);
  assert.deepEqual(completionState({ startedAt: 'a', providerCompletedAt: 'b' }), { providerDone: true, operatorDone: false, started: true });

  // "Đến ngày" is inclusive: a job starting on the chosen day is inside the range.
  const dayJob = { status: 'OPEN', startAt: '2026-12-11T09:00:00Z', endAt: '2026-12-11T15:00:00Z' };
  assert.equal(jobMatches(dayJob, { from: '2026-12-11', to: '2026-12-11' }), true);
  assert.equal(jobMatches(dayJob, { from: '2026-12-10', to: '2026-12-10' }), false);
  assert.equal(jobMatches(dayJob, { from: '2026-12-12', to: '2026-12-12' }), false);
  log('unit checks passed');
}

runUnitChecks();

// ---------------------------------------------------------------- real stack
try {
  if (!rootUrl) {
    const dbPass = randomBytes(12).toString('hex');
    containerName = `agri-pg-hiring-${randomBytes(4).toString('hex')}`;
    log('Spawning PostgreSQL 17 container:', containerName);
    execSync(`docker run -d --name ${containerName} -e POSTGRES_PASSWORD=${dbPass} -e POSTGRES_DB=bootstrap_test -p 127.0.0.1::5432 postgres:17-alpine`, { stdio: 'ignore' });
    const port = execSync(`docker port ${containerName} 5432`, { encoding: 'utf8' }).trim().split('\n')[0].split(':').pop();
    rootUrl = `postgresql://postgres:${dbPass}@127.0.0.1:${port}/bootstrap_test`;
    for (let i = 0; i < 120; i++) {
      try {
        const probe = new pg.Client({ connectionString: rootUrl });
        await probe.connect();
        await probe.query('SELECT 1');
        await probe.end();
        break;
      } catch {
        await sleep(250);
      }
    }
  }

  db = await createDisposableDatabase(rootUrl);
  pool = createPool(db.url);
  await migrate(pool);
  await seedCatalog(pool);
  const version = (await pool.query('SELECT version()')).rows[0].version;
  assert.match(version, /PostgreSQL 17\./, `expected PostgreSQL 17, got ${version}`);
  assert.ok((await pool.query("SELECT 1 FROM information_schema.tables WHERE table_schema='dispatch' AND table_name='offer_term_versions'")).rowCount, 'migration 034 applied');
  log('database ready:', db.name, version.split(' ').slice(0, 2).join(' '));

  webhook = await startOtpWebhook();
  accountUrl = await listen(createAccountApp({
    pool,
    internalServiceToken: secret,
    throttle: { loginIpMax: 1000, registerIpMax: 1000, registerMailboxMax: 1000, emailGlobalMax: 1000 },
    otpEnv: webhook.otpEnv,
  }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  log('account and app services on loopback HTTP');

  const provider = await makeActor('provider', 1);
  const coop = await makeActor('coop', 2);
  const op = await makeActor('operator', 3);
  const otherOp = await makeActor('operator', 4);

  // ------------------------------------------------------------ provider P-08 at 1440
  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash('#/chu-may/P-08');
  await browser.waitFor('!!document.querySelector("form textarea[name=taskSummary]")');
  await noOverflow('P-08 empty form 1440');
  await browser.shot(join(SHOTS, 'p08-form-1440.png'));

  const startAt = iso(3, 6);
  const endAt = iso(3, 16);
  const payDueAt = iso(5, 10);
  await browser.fill('input[name=title]', 'Tuyển 2 thợ gặt tuyển UI');
  await browser.fill('input[name=locality]', 'Thoại Sơn, An Giang');
  await browser.fill('input[name=capacity]', '2');
  await browser.fill('input[name=startLocal]', localInput(startAt));
  await browser.fill('input[name=endLocal]', localInput(endAt));

  // Hard gate: schedule-only posting is refused on the new required terms and never reaches the API.
  await browser.click('form button[type=submit]');
  await browser.waitFor('!!document.querySelector("form .msg--error:not([hidden])")');
  const gateText = await browser.ev('document.querySelector("form .msg--error").textContent');
  assert.match(gateText, /nhiệm vụ/i, `gate message should name the missing field: ${gateText}`);
  assert.equal((await must('GET', '/api/jobs/mine', { token: provider.token })).items.length, 0, 'invalid publish must not reach the API');

  await browser.fill('select[name=machineType]', 'harvester');
  await browser.fill('textarea[name=taskSummary]', 'Gặt 1,2 ha lúa OM5451, ruộng khô, có bờ bao');
  await browser.fill('select[name=wageType]', 'PER_SHIFT');
  await browser.fill('input[name=wageAmountVnd]', '1200000');
  await browser.fill('input[name=shiftHours]', '8');
  await browser.fill('input[name=payDueAtLocal]', localInput(payDueAt));
  await browser.fill('input[name=experienceRequirement]', 'Tối thiểu 2 vụ gặt lúa');
  await browser.fill('input[name=lodgingResponsibility]', 'Bên tuyển hỗ trợ chỗ ở tại xã');
  await browser.fill('input[name=travelResponsibility]', 'Thợ tự túc đi lại trong 10 km');
  await browser.fill('input[name=requiredSkills]', 'DC-70, 2 vụ gặt');
  await browser.click('form button[type=submit]');
  await browser.waitText('Đã đăng tin tuyển thợ');
  await browser.waitFor('document.body.innerText.includes("Tuyển 2 thợ gặt tuyển UI")');
  await noOverflow('P-08 after create 1440');
  await browser.shot(join(SHOTS, 'p08-created-1440.png'));

  const myJobs = (await must('GET', '/api/jobs/mine', { token: provider.token })).items;
  assert.equal(myJobs.length, 1);
  const providerJob = myJobs[0];
  assert.equal(providerJob.posterRole, 'provider');
  assert.equal(providerJob.taskSummary, 'Gặt 1,2 ha lúa OM5451, ruộng khô, có bờ bao');
  assert.equal(providerJob.payDueAt, new Date(payDueAt).toISOString());
  assert.equal(providerJob.lodgingResponsibility, 'Bên tuyển hỗ trợ chỗ ở tại xã');
  assert.equal(providerJob.travelResponsibility, 'Thợ tự túc đi lại trong 10 km');
  assert.equal(providerJob.wageType, 'PER_SHIFT');
  assert.equal(providerJob.wageAmountVnd, '1200000');
  assert.equal(providerJob.shiftHours, 8);
  assert.equal(providerJob.experienceRequirement, 'Tối thiểu 2 vụ gặt lúa');
  assert.equal(providerJob.expired, false);
  assert.match(await bodyText(), /1\.200\.000 đ\/ca · 8 giờ\/ca/, 'wage must show its unit and shift length');

  // Reload keeps the posting (no client-only state).
  await reload();
  await browser.waitFor('document.body.innerText.includes("Tuyển 2 thợ gặt tuyển UI")');
  log('P-08 provider publish + reload OK');

  // ------------------------------------------------------------ coop H-10 at 390
  await openApp(coop, { width: 390, height: 844, mobile: true, home: 'htx' });
  assert.ok((await browser.ev('[...document.querySelectorAll("nav a")].some(a=>a.textContent.trim()==="Tuyển thợ")')), 'coop nav must expose Tuyển thợ');
  await browser.hash('#/htx/H-10');
  await browser.waitFor('!!document.querySelector("form textarea[name=taskSummary]")');
  await noOverflow('H-10 form 390');
  await browser.fill('input[name=title]', 'HTX tuyển thợ gặt thỏa thuận');
  await browser.fill('input[name=locality]', 'Châu Thành, An Giang');
  await browser.fill('input[name=capacity]', '3');
  await browser.fill('input[name=startLocal]', localInput(iso(6, 6)));
  await browser.fill('input[name=endLocal]', localInput(iso(6, 18)));
  await browser.fill('select[name=machineType]', 'tractor');
  await browser.fill('textarea[name=taskSummary]', 'Cày 4 ha đất ruộng, ca 8 giờ, có bờ bao');
  await browser.fill('select[name=wageType]', 'NEGOTIABLE');
  await browser.fill('input[name=payDueAtLocal]', localInput(iso(9, 10)));
  await browser.fill('input[name=experienceRequirement]', 'Có kinh nghiệm cày ruộng');
  await browser.fill('input[name=lodgingResponsibility]', 'HTX bố trí chỗ ở');
  await browser.fill('input[name=travelResponsibility]', 'HTX trả chi phí đi lại');
  await browser.fill('input[name=requiredSkills]', 'Máy kéo 50 mã lực');
  await browser.click('form button[type=submit]');
  await browser.waitText('Đã đăng tin tuyển thợ');
  await browser.waitFor('document.body.innerText.includes("HTX tuyển thợ gặt thỏa thuận")');
  await noOverflow('H-10 after create 390');
  await browser.shot(join(SHOTS, 'h10-created-390.png'));

  const coopJobs = (await must('GET', '/api/jobs/mine', { token: coop.token })).items;
  assert.equal(coopJobs.length, 1);
  const coopJob = coopJobs[0];
  assert.equal(coopJob.posterRole, 'coop', 'a coop posting records poster_role=coop');
  assert.equal(coopJob.wageType, 'NEGOTIABLE');
  assert.equal(coopJob.wageAmountVnd, null, 'negotiated posting stores no invented amount');
  assert.equal(coopJob.shiftHours, null);
  assert.equal(coopJob.experienceRequirement, 'Có kinh nghiệm cày ruộng');
  assert.match(await bodyText(), /Thỏa thuận/, 'negotiated wage is shown explicitly');
  log('H-10 coop publish OK, posterRole=coop');

  // ------------------------------------------------------------ expired posting is written, never rewritten
  const expiredJob = (await must('POST', '/api/jobs', {
    token: provider.token,
    body: {
      title: 'Tin cũ đã quá hạn', locality: 'Thoại Sơn, An Giang', capacity: 1,
      startAt: iso(-4, 6), endAt: iso(-2, 18), wageType: 'PER_HA', wageAmountVnd: 400000,
      machineType: 'harvester', requiredSkills: ['DC-70'], taskSummary: 'Gặt 1 ha',
      experienceRequirement: 'Một vụ', payDueAt: iso(-1, 10),
      lodgingResponsibility: 'Thợ tự túc', travelResponsibility: 'Thợ tự túc',
    },
  })).job;
  assert.equal(expiredJob.expired, true, 'expiry is derived from ends_at, not a stored status');
  assert.equal(expiredJob.status, 'OPEN', 'no EXPIRED status is invented');
  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash('#/chu-may/P-08');
  await browser.waitFor('document.body.innerText.includes("Tin cũ đã quá hạn")');
  assert.match(await bodyText(), /Hết hạn/);
  assert.match(await bodyText(), /không nhận ứng tuyển mới/);
  await browser.shot(join(SHOTS, 'p08-expired-1440.png'));
  log('expired posting shows state + reason, still OPEN in storage');

  // Server parity: the same missing term is refused on the API, not only in the form.
  const incomplete = await api('POST', '/api/jobs', {
    token: provider.token,
    body: { title: 'Thiếu điều khoản', locality: 'Thoại Sơn', capacity: 1, startAt: iso(3, 6), endAt: iso(3, 9), machineType: 'harvester', wageType: 'PER_HA', wageAmountVnd: 1, taskSummary: 'x', payDueAt: iso(4, 6), lodgingResponsibility: 'Thợ tự túc', travelResponsibility: 'Thợ tự túc' },
  });
  assert.equal(incomplete.status, 400);
  assert.equal(incomplete.data.error.code, 'VALIDATION_FAILED');
  assert.equal(incomplete.data.error.field, 'experienceRequirement');
  const openBoard = (await must('GET', '/api/jobs?openOnly=1')).items;
  assert.equal(openBoard.some((j) => j.id === expiredJob.id), false, 'openOnly excludes expired postings');
  const expiredApply = await api('POST', `/api/jobs/${expiredJob.id}/applications`, { token: op.token, body: {} });
  assert.equal(expiredApply.status, 409);
  assert.equal(expiredApply.data.error.code, 'JOB_EXPIRED');

  // The worker screen refuses a fresh application on an expired posting and says why.
  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash(`#/tho-lai/O-05?id=${expiredJob.id}`);
  await browser.waitFor('document.body.innerText.includes("Tin tuyển đã hết hạn")');
  assert.equal(await browser.ev('!!document.querySelector("form textarea[name=note]")'), false, 'expired posting offers no apply form');
  assert.equal(await browser.ev('document.body.innerText.includes("quá ngày kết thúc")'), true);
  await noOverflow('O-05 expired 390');
  log('expired posting is not applicable from the worker UI');

  // ------------------------------------------------------------ operator applies through the UI
  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash(`#/tho-lai/O-05?id=${providerJob.id}`);
  await browser.waitFor('!!document.querySelector("form textarea[name=note]")');
  await noOverflow('O-05 apply 390');
  await browser.fill('textarea[name=note]', 'Đã chạy DC-70 3 vụ');
  await browser.click('form button[type=submit]');
  await browser.waitFor('location.hash.startsWith("#/tho-lai/O-06")');
  const apps = (await must('GET', `/api/jobs/${providerJob.id}/applications`, { token: provider.token })).items;
  assert.equal(apps.length, 1);
  assert.equal(apps[0].operatorId, op.id);

  // A second operator applies to the coop posting through the same preserved operator UI.
  await openApp(otherOp, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash(`#/tho-lai/O-05?id=${coopJob.id}`);
  await browser.waitFor('!!document.querySelector("form textarea[name=note]")');
  await browser.click('form button[type=submit]');
  await browser.waitFor('location.hash.startsWith("#/tho-lai/O-06")');
  const coopApps = (await must('GET', `/api/jobs/${coopJob.id}/applications`, { token: coop.token })).items;
  assert.equal(coopApps[0].operatorId, otherOp.id, 'coop can read applicants of its own posting');
  log('operator applications reachable for provider and coop posters');

  // ------------------------------------------------------------ provider P-09 offers, coop/H-11 discoverable
  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  await browser.waitFor('document.body.innerText.includes("Gửi đề nghị nhận việc")');
  const shownTerms = await browser.ev('[...document.querySelectorAll("dl.kv dt")].map(e=>e.textContent)');
  for (const label of ['Nhiệm vụ', 'Tiền công', 'Hạn trả công', 'Ăn ở', 'Đi lại']) {
    assert.ok(shownTerms.includes(label), `P-09 missing ${label}: ${shownTerms.join('|')}`);
  }
  await noOverflow('P-09 detail 1440');
  await browser.clickText('Gửi đề nghị nhận việc');
  await browser.waitText('Gửi đề nghị cho ứng viên này?');
  await browser.clickText('Gửi đề nghị', 'button');
  await browser.waitText('Đã gửi đề nghị nhận việc', 15000);
  const offerId = (await must('GET', `/api/jobs/${providerJob.id}/applications`, { token: provider.token })).items[0].activeOffer.id;
  assert.ok(offerId);

  // Back link from the detail screen returns to the list hash and re-focuses the rendered heading (1440).
  await browser.click('.topbar__back a');
  await browser.waitFor('location.hash === "#/chu-may/P-08"');
  await assertRouteFocus('P-09 back to P-08 at 1440px');

  await openApp(coop, { width: 390, height: 844, mobile: true, home: 'htx' });
  await browser.hash(`#/htx/H-11?id=${coopJob.id}`);
  await browser.waitFor('document.body.innerText.includes("HTX tuyển thợ gặt thỏa thuận")');
  await noOverflow('H-11 applicants 390');
  await browser.shot(join(SHOTS, 'h11-applicants-390.png'));
  // A coop poster lists applicants through a role gate, not a privacy rule: the row is labelled
  // "Ứng viên <id>" because /api/dispatch/operators is provider-only. Recorded, not claimed as privacy.
  assert.match(await bodyText(), /Ứng viên [0-9a-f]{8}/, 'coop applicant row shows the anonymised fallback label, not a worker name');
  // Back control (top bar or mobile bar, same aria-label) returns to H-10 and focuses its heading (390).
  await browser.click('[aria-label="Quay lại"]');
  await browser.waitFor('location.hash === "#/htx/H-10"');
  await assertRouteFocus('H-11 back to H-10 at 390px');
  log('P-09 offer sent; coop H-11 shows its own applicant list');

  // ------------------------------------------------------------ operator accepts, provider amends, both consent
  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash('#/tho-lai/O-06');
  await browser.waitFor('document.body.innerText.includes("Nhận đề nghị")');
  await browser.clickText('Nhận đề nghị', 'button');
  await browser.waitText('Xác nhận nhận đề nghị?', 8000);
  await dialogConfirm('Nhận đề nghị');
  await assertFocusReturned('offer accept dialog closed at 390px');
  await browser.waitFor('document.body.innerText.includes("Đã nhận đề nghị")', 15000);
  let offer = (await must('GET', `/api/offers/${offerId}`, { token: op.token })).offer;
  assert.equal(offer.status, 'ACCEPTED');
  assert.equal(offer.terms.version, 1);
  assert.equal(offer.terms.effective, true, 'v1 is effective after both sides consent on accept');

  // Provider amends terms in the UI: a new version stays pending and blocks start.
  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  await browser.waitFor('document.body.innerText.includes("Sửa điều khoản đã thỏa thuận")');
  await browser.click('details summary');
  await browser.waitFor('!!document.querySelector("details[open] textarea[name=taskSummary]")');
  await browser.fill('details[open] textarea[name=taskSummary]', 'Gặt 1,5 ha lúa OM5451, ruộng khô, có bờ bao');
  await browser.fill('details[open] input[name=wageAmountVnd]', '1350000');
  await browser.fill('details[open] input[name=payDueAtLocal]', localInput(iso(6, 10)));
  await browser.fill('details[open] input[name=lodgingResponsibility]', 'Bên tuyển hỗ trợ chỗ ở và 2 bữa');
  await browser.fill('details[open] input[name=travelResponsibility]', 'Bên tuyển trả 200.000 đ đi lại');
  await browser.click('details[open] button[type=submit]');
  await browser.waitText('Đã gửi bản điều khoản mới', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: provider.token })).offer;
  assert.equal(offer.terms.version, 2);
  assert.equal(offer.termsEffectiveVersion, 1, 'pending amendment does not take effect');
  assert.equal(offer.terms.values.taskSummary, 'Gặt 1,5 ha lúa OM5451, ruộng khô, có bờ bao');
  assert.deepEqual(offer.terms.consentedBy, ['provider']);
  const blockedStart = await api('POST', `/api/offers/${offerId}/work/start`, { token: provider.token, body: {} });
  assert.equal(blockedStart.status, 409);
  assert.equal(blockedStart.data.error.code, 'TERMS_PENDING');
  await browser.waitText('chưa có hiệu lực cho tới khi thợ xác nhận');

  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash('#/tho-lai/O-06');
  await browser.waitFor('document.body.innerText.includes("Đồng ý điều khoản mới")');
  await browser.clickText('Đồng ý điều khoản mới', 'button');
  await browser.waitText('Đồng ý bản điều khoản 2?', 8000);
  await dialogConfirm('Đồng ý');
  await browser.waitFor('document.body.innerText.includes("Đã đồng ý điều khoản")', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: op.token })).offer;
  assert.equal(offer.termsEffectiveVersion, 2, 'v2 becomes effective only after the operator consents');
  assert.equal(offer.terms.effective, true);
  log('terms v2 proposed by employer, consented by worker, start blocked while pending');

  // ------------------------------------------------------------ mutual start, completion, manual pay
  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  await browser.waitFor('document.body.innerText.includes("Xác nhận bắt đầu công việc")');
  await browser.clickText('Xác nhận bắt đầu công việc', 'button');
  await browser.waitFor('document.body.innerText.includes("Đã xác nhận bắt đầu")', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: provider.token })).offer;
  assert.ok(offer.work.providerStartedAt);
  assert.equal(offer.work.startedAt, null, 'one side alone does not start the job');

  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash('#/tho-lai/O-06');
  await browser.waitFor('document.body.innerText.includes("Xác nhận bắt đầu công việc")');
  await browser.clickText('Xác nhận bắt đầu công việc', 'button');
  await browser.waitFor('document.body.innerText.includes("Đã xác nhận bắt đầu")', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: op.token })).offer;
  assert.ok(offer.work.startedAt, 'both confirmations start the job');

  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  await browser.waitFor('!!document.querySelector("form textarea[name=note]")');
  await browser.fill('form textarea[name=note]', 'Gặt xong 1,5 ha, ruộng khô');
  await submitFormWith('note');
  await browser.waitText('Đã ghi hoàn thành', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: provider.token })).offer;
  assert.ok(offer.work.providerCompletedAt, 'the employer records its own completion');
  assert.equal(offer.work.operatorCompletedAt, null);
  assert.equal(offer.work.completedAt, null, 'completedAt appears only after both sides confirm');
  assert.equal(offer.work.payment, null, 'completion is not payment');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM dispatch.offer_payments')).rows[0].n, 0);

  // The fix lane adds a worker-side completion confirmation; do it through the UI when the screen offers it.
  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash('#/tho-lai/O-06');
  await browser.waitFor('!!document.querySelector("#app, main, body")');
  await browser.waitFor('document.body.innerText.includes("Ghi hoàn thành công việc")');
  await browser.fill('form textarea[name=note]', 'Đã hoàn thành theo xác nhận');
  await submitFormWith('note');
  await browser.waitText('Đã ghi hoàn thành', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: op.token })).offer;
  assert.ok(offer.work.operatorCompletedAt);
  assert.ok(offer.work.completedAt, 'both confirmations set completedAt');
  log('worker-side completion confirmation reached both markers');
  await browser.waitFor('document.body.innerText.includes("Đánh giá hai chiều")', 15000);

  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  // Owner decision: the review card opens on completed work, before any money moves (receipt shown separately).
  await browser.waitFor('document.body.innerText.includes("Đánh giá hai chiều")');
  assert.equal(await browser.ev('document.body.innerText.includes("Chưa báo chuyển tiền")'), true, 'receipt status stays separate from the review gate');
  const preReceipt = await api('POST', `/api/offers/${offerId}/reviews`, { token: provider.token, body: { rating: 5, comment: 'Làm đúng lịch, ruộng sạch' } });
  log(`review before receipt -> HTTP ${preReceipt.status}`);
  assert.equal(preReceipt.status, 201, 'reviews are open after both completions, before any receipt');

  await browser.waitFor('!!document.querySelector("form input[name=amountVnd]")');
  await browser.fill('form input[name=amountVnd]', '1350000');
  await submitFormWith('amountVnd');
  await browser.waitText('Đã báo chuyển tiền, chờ thợ xác nhận', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: provider.token })).offer;
  assert.equal(offer.work.payment.amountVnd, '1350000');
  assert.equal(offer.work.payment.confirmedAt, null, 'payer report is not a confirmation');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM dispatch.payments')).rows[0].n, 0, 'no in-platform payment row is created');

  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash('#/tho-lai/O-06');
  await browser.waitFor('document.body.innerText.includes("Xác nhận đã nhận")');
  await browser.clickText('Xác nhận đã nhận 1.350.000 đ', 'button');
  await browser.waitText('Xác nhận đã nhận tiền?', 8000);
  await dialogConfirm('Đã nhận tiền');
  await browser.waitText('Đã xác nhận nhận tiền', 15000);
  offer = (await must('GET', `/api/offers/${offerId}`, { token: op.token })).offer;
  assert.ok(offer.work.payment.confirmedAt);
  log('start, completion, payer report and payee confirmation are separate steps');

  // ------------------------------------------------------------ two-way review, reload persistence
  await openApp(provider, { width: 1440, height: 900, mobile: false, home: 'chu-may' });
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  await browser.waitFor('document.body.innerText.includes("Đánh giá hai chiều")');
  if (preReceipt.status !== 201) {
    await browser.fill('select[name=rating]', '5');
    await browser.fill('textarea[name=comment]', 'Làm đúng lịch, ruộng sạch');
    await submitFormWith('rating');
    await browser.waitText('Đã gửi đánh giá', 15000);
  }
  await reload();
  await browser.hash(`#/chu-may/P-09?id=${providerJob.id}`);
  await browser.waitFor('document.body.innerText.includes("Bạn đã đánh giá 5/5")');
  await noOverflow('P-09 completed 1440');
  await browser.shot(join(SHOTS, 'p09-completed-1440.png'));

  await openApp(op, { width: 390, height: 844, mobile: true, home: 'tho-lai' });
  await browser.hash('#/tho-lai/O-06');
  await browser.waitFor('document.body.innerText.includes("Đánh giá hai chiều")');
  await browser.fill('select[name=rating]', '4');
  await submitFormWith('rating');
  await browser.waitText('Đã gửi đánh giá', 15000);
  await browser.waitFor('document.body.innerText.includes("Bên tuyển đánh giá 5/5")');
  const reviews = (await must('GET', `/api/offers/${offerId}/reviews`, { token: op.token })).items;
  assert.deepEqual(reviews.map((r) => r.authorParty).sort(), ['operator', 'provider']);
  await noOverflow('O-06 completed 390');
  await browser.shot(join(SHOTS, 'o06-completed-390.png'));

  // ------------------------------------------------------------ money and access guards
  const ledger = (await pool.query(`SELECT
      (SELECT count(*)::int FROM dispatch.offer_payments) AS offer_payments,
      (SELECT count(*)::int FROM dispatch.offer_payments WHERE confirmed_at IS NOT NULL) AS confirmed_payments,
      (SELECT count(*)::int FROM dispatch.payments) AS booking_payments,
      (SELECT count(*)::int FROM dispatch.acceptances) AS acceptances,
      (SELECT count(*)::int FROM dispatch.offer_term_versions) AS term_versions,
      (SELECT count(*)::int FROM dispatch.recruitment_events WHERE reason IS NOT NULL) AS reasons`)).rows[0];
  assert.deepEqual(ledger, {
    offer_payments: 1, confirmed_payments: 1, booking_payments: 0, acceptances: 0, term_versions: 2, reasons: 0,
  }, 'manual hiring payment stays a report + acknowledgment; no booking settlement side effect');

  const outsiderRead = await api('GET', `/api/offers/${offerId}`, { token: otherOp.token });
  log('outsider read:', outsiderRead.status, JSON.stringify(outsiderRead.data));
  assert.equal(outsiderRead.status, 404, 'non-participant cannot read the offer');
  // The terms route is employer-only by role, so any worker token is refused before ownership is checked.
  const outsiderTerms = await api('POST', `/api/offers/${offerId}/terms`, { token: otherOp.token, body: { taskSummary: 'x' } });
  assert.equal(outsiderTerms.status, 403);
  assert.equal(outsiderTerms.data.error.code, 'FORBIDDEN');
  const operatorAmend = await api('POST', `/api/offers/${offerId}/terms`, { token: op.token, body: { taskSummary: 'x' } });
  assert.equal(operatorAmend.status, 403, 'the worker cannot amend employer terms');
  assert.equal(operatorAmend.data.error.code, 'FORBIDDEN');
  const publicList = (await must('GET', '/api/jobs?openOnly=1')).items;
  assert.ok(publicList.every((j) => j.providerId === undefined), 'public board never exposes the poster identity');

  // ------------------------------------------------------------ P-07 reported-count merge (UI helper, real aggregate)
  const merged = mergeSettlementPayments(
    { payments: [], summary: null, reportedCount: 240 },
    { payments: Array.from({ length: 200 }, () => ({ status: 'REPORTED' })), summary: { confirmedVnd: '1' } },
  );
  assert.equal(merged.reportedCount, 240, 'aggregate REPORTED count survives the detail merge');
  assert.equal(merged.payments.length, 200);
  assert.equal(merged.summary.confirmedVnd, '1');
  assert.equal(mergeSettlementPayments(null, { payments: [], reportedCount: 7 }).reportedCount, 7, 'detail count is kept when no index row exists');
  assert.equal(
    mergeSettlementPayments({ payments: [], reportedCount: 0 }, { payments: [], reportedCount: 12 }).reportedCount,
    0,
    'a real zero aggregate is preserved instead of falling back to the detail count',
  );

  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
  for (const page of pages) {
    assert.deepEqual(page.consoleErrors.filter((e) => !/favicon|ERR_/.test(e)), [], `console errors: ${page.consoleErrors.join(' | ')}`);
  }
  log('all hiring UI checks passed; screenshots in', SHOTS);
} catch (error) {
  if (browser) {
    try { await browser.shot(join(SHOTS, 'failure.png')); log('failure screenshot:', join(SHOTS, 'failure.png')); } catch { /* ignore */ }
    log('page errors:', pageErrors, browser.consoleErrors);
  }
  throw error;
} finally {
  for (const page of pages) { try { await page.close(); } catch { /* already closed */ } }
  for (const server of servers) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  if (webhook) await webhook.close();
  if (pool) await pool.end();
  if (db) await db.drop();
  if (containerName) execSync(`docker rm -f ${containerName}`, { stdio: 'ignore' });
}
