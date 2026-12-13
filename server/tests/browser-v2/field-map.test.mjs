// Browser check for DEV-23 step 1: F-03 field boundary map (Leaflet). Switch base layer, draw with real mouse clicks,
// see an invalid ring refused, drag and delete vertices, save, then reopen (also after a page reload) and edit or drop the ring.
// Disposable PostgreSQL (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium at 390 and 1440 px.
// Map tiles are answered inside the browser with a blank PNG, so the test never calls OSM or Esri servers.
// Coordinates come from clicks around a default view; they are synthetic, not a surveyed field.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { measurePolygon } from '../../src/gis-geometry.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const log = (...args) => console.log('[field-map]', ...args);
const SHOTS = process.env.FIELD_MAP_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-field-map-shots-')));
await mkdir(SHOTS, { recursive: true });

const PASSWORD = 'TestPass!12345';
// 1x1 transparent PNG used for every tile.
const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const fmtNum = (n, d = 0) => new Intl.NumberFormat('vi-VN', { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
const areaText = (m2) => `${fmtNum(m2)} m² · ${fmtNum(m2 / 10000, 2)} ha · ${fmtNum(m2 / 1296, 1)} công`;

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const pageErrors = [];
const consoleErrors = [];
const checks = [];
let browser;
let origin;
let tileUrls = [];
let webhook;
let actorIdx = 0;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    log('PASS', name);
  } catch (error) {
    const detail = String(error.message).split('\n')[0];
    checks.push({ name, ok: false, error: detail.slice(0, 300) });
    log('FAIL', name, '::', detail.slice(0, 300));
  }
}

async function register() {
  const ident = syntheticIdentity(++actorIdx, { prefix: 'fmap' });
  const s = await createVerifiedSession(origin, { webhook, ...ident, password: PASSWORD, name: 'Nông dân bản đồ' });
  return { id: s.id, email: ident.email, phone: ident.phone };
}

async function signInUi(email) {
  await browser.go(`${origin}/v2/`);
  await browser.waitFor(`location.hash.startsWith('#/chung/C-01')`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', email);
  await browser.fill('input[name=password]', PASSWORD);
  await browser.click('form button[type=submit]');
  await browser.waitFor(`location.hash.startsWith('#/nong-dan/F-01')`);
}

const mainText = () => browser.ev(`document.querySelector('#main')?.innerText || ''`);
const status = () => browser.ev(`document.querySelector('.field-map__status')?.textContent || ''`);
const vertexCount = () => browser.ev(`document.querySelectorAll('.field-map__vertex').length`);
const textPoints = () => browser.ev(`document.querySelector('textarea[name=boundaryText]').value`)
  .then((v) => v.trim() ? v.trim().split('\n').map((line) => line.split(',').map(Number)) : []);
const formError = () => browser.ev(`(() => { const m = document.querySelector('#main form > .msg--error:not([hidden])'); return m ? m.textContent.trim() : null; })()`);
const fieldRows = async (ownerId) => (await pool.query('SELECT id, province_code, commune_code, area_m2, calculated_area_m2, boundary_geojson FROM dispatch.fields WHERE owner_id=$1', [ownerId])).rows;
// Like cdp.layout(), but tiles and panes clipped inside the Leaflet container are not page overflow.
const assertLayout = async (label) => {
  const layout = await browser.ev(`(() => { const w = innerWidth; const wide = [...document.querySelectorAll('body *')].filter((e) => {
    if (e.closest('.leaflet-container') && !e.classList.contains('leaflet-container')) return false;
    const b = e.getBoundingClientRect(); return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
  }).slice(0, 3).map((e) => e.tagName + '.' + String(e.className).slice(0, 40)); return { w, sw: document.documentElement.scrollWidth, wide }; })()`);
  assert.ok(layout.sw <= layout.w && layout.wide.length === 0, `${label}: ${JSON.stringify(layout)}`);
};

// Real mouse input at fractions of the map canvas, after scrolling it into view.
async function canvasPoint(fx, fy) {
  await browser.ev(`document.querySelector('.field-map__canvas').scrollIntoView({ block: 'center' })`);
  await browser.sleep(200);
  const r = await browser.ev(`(() => { const b = document.querySelector('.field-map__canvas').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`);
  return { x: r.x + r.w * fx, y: r.y + r.h * fy };
}
async function mouse(type, { x, y }, buttons = 1) {
  await browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
}
async function clickMap(fx, fy) {
  const p = await canvasPoint(fx, fy);
  await mouse('mousePressed', p);
  await mouse('mouseReleased', p, 0);
  await browser.sleep(150);
}
async function vertexCenter(i) {
  return browser.ev(`(() => { const b = document.querySelectorAll('.field-map__vertex')[${i}].getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
}
async function dragVertex(i, dx, dy) {
  const from = await vertexCenter(i);
  await mouse('mousePressed', from);
  for (let k = 1; k <= 6; k++) await mouse('mouseMoved', { x: from.x + (dx * k) / 6, y: from.y + (dy * k) / 6 });
  await mouse('mouseReleased', { x: from.x + dx, y: from.y + dy }, 0);
  await browser.sleep(200);
}
async function clickVertex(i) {
  const p = await vertexCenter(i);
  await mouse('mousePressed', p);
  await mouse('mouseReleased', p, 0);
  await browser.sleep(150);
}
const expectedArea = (points) => measurePolygon({ type: 'Polygon', coordinates: [[...points, points[0]]] }).calculatedAreaM2;

async function runAt(width) {
  const w = `[${width}px]`;
  const farmer = await register();
  tileUrls = [];
  browser = await open({ width, height: width < 760 ? 844 : 900, mobile: width < 760 });
  browser.on('Fetch.requestPaused', ({ requestId, request }) => {
    tileUrls.push(request.url);
    browser.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: BLANK_PNG });
  });
  await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*tile.openstreetmap.org*' }, { urlPattern: '*arcgisonline.com*' }] });
  await signInUi(farmer.email);

  await browser.hash('#/nong-dan/F-03');
  await browser.waitText('Vẽ ranh trên bản đồ');
  await check(`${w} F-03 opens without a map: no Leaflet and no tile request until the farmer asks`, async () => {
    assert.equal(await browser.ev(`!!document.querySelector('.leaflet-container')`), false);
    assert.equal(tileUrls.length, 0);
  });

  await check(`${w} F-03 final map control, validation and save remain reachable with a toast`, async () => {
    await browser.click('#main form button[type=submit]');
    await browser.waitFor(`document.querySelector('#main form > .msg--error:not([hidden])')`);
    await browser.ev(`(async()=>{
      const {ui}=await import('/v2/kit/ui.js');
      scrollTo(0,document.scrollingElement.scrollHeight);
      ui.toast('Đã lưu thửa ruộng. '.repeat(5));
    })()`);
    await browser.sleep(140);
    const bounds = await browser.ev(`(()=>{
      scrollTo(0,document.scrollingElement.scrollHeight);
      const t=document.querySelector('.toast').getBoundingClientRect(),form=document.querySelector('#main form');
      const error=form.querySelector(':scope > .msg--error').getBoundingClientRect();
      const submit=form.querySelector('button[type=submit]'),r=submit.getBoundingClientRect();
      const map=[...form.querySelectorAll('button')].find(b=>b.textContent.trim()==='Vẽ ranh trên bản đồ');
      const end=document.scrollingElement.scrollHeight-innerHeight;
      return {scrollY,end,toastTop:t.top,errorBottom:error.bottom,saveBottom:r.bottom,mapBottom:map.getBoundingClientRect().bottom,
        submitHit:submit.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
    })()`);
    assert.ok(bounds.scrollY >= bounds.end-1 && bounds.submitHit, JSON.stringify(bounds));
    if (width < 761) assert.ok(Math.max(bounds.saveBottom,bounds.errorBottom,bounds.mapBottom) <= bounds.toastTop-4, JSON.stringify(bounds));
    log('F-03 toast geometry', bounds);
    await browser.shot(join(SHOTS, `${width}-f03-validation-toast.png`));
    await browser.ev(`(async()=>{(await import('/v2/kit/ui.js')).ui.clearToasts()})()`);
  });

  await browser.clickText('Vẽ ranh trên bản đồ', 'button');
  await browser.waitFor(`!!document.querySelector('.leaflet-container')`);
  await browser.waitFor(`document.querySelectorAll('.leaflet-tile').length > 0`);
  await check(`${w} OSM layer is the default and shows OpenStreetMap credit`, async () => {
    assert.ok(tileUrls.some((u) => /^https:\/\/[abc]\.tile\.openstreetmap\.org\//.test(u)), 'no OSM tile requested');
    assert.ok(!tileUrls.some((u) => u.includes('arcgisonline.com')), 'Esri loaded without license verification');
    assert.match(await browser.ev(`document.querySelector('.leaflet-control-attribution').textContent`), /OpenStreetMap/);
    assert.equal(await browser.ev(`[...document.querySelectorAll('.seg button')].find((b) => b.textContent === 'Bản đồ OSM').getAttribute('aria-pressed')`), 'true');
    await assertLayout(`${w} F-03 map`);
  });
  await browser.shot(join(SHOTS, `${width}-1-f03-osm.png`));

  await check(`${w} satellite gate blocks unverified Esri tiles and explains the gate clearly`, async () => {
    await browser.clickText('Ảnh vệ tinh', 'button');
    assert.ok(!tileUrls.some((u) => u.includes('arcgisonline.com')), 'Esri tile requested while unverified');
    assert.match(await browser.ev(`document.querySelector('.field-map__gate').textContent`), /xác minh/i);
    assert.equal(await browser.ev(`[...document.querySelectorAll('.seg button')].find((b) => b.textContent === 'Bản đồ OSM').getAttribute('aria-pressed')`), 'true');
  });
  await browser.shot(join(SHOTS, `${width}-2-f03-sat-gate.png`));

  // Bowtie order: corners crossed, the ring intersects itself.
  for (const [fx, fy] of [[0.3, 0.3], [0.7, 0.7], [0.7, 0.3], [0.3, 0.7]]) await clickMap(fx, fy);
  await browser.fill('input[name=name]', 'Thửa vẽ thử');
  await browser.fill('input[name=locality]', 'Xã kiểm thử');
  await check(`${w} crossed ring: status says invalid, save is refused, nothing stored`, async () => {
    assert.equal(await vertexCount(), 4);
    assert.match(await status(), /4 đỉnh\. Ranh chưa hợp lệ/);
    await browser.ev(`document.querySelector('input[name=locationConsent]').click()`);
    await browser.ev(`document.querySelector('input[name=name]').form.requestSubmit()`);
    await browser.waitFor(`!!document.querySelector('#main form > .msg--error:not([hidden])')`);
    assert.match(await formError(), /^Ranh chưa hợp lệ/);
    assert.equal((await fieldRows(farmer.id)).length, 0);
  });
  await browser.shot(join(SHOTS, `${width}-3-f03-invalid.png`));

  await browser.clickText('Vẽ lại từ đầu', 'button');
  for (const [fx, fy] of [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]) await clickMap(fx, fy);
  let drawn;
  await check(`${w} valid ring: live area equals the server formula for the drawn points`, async () => {
    drawn = await textPoints();
    assert.equal(drawn.length, 4);
    assert.ok((await status()).includes(`Diện tích tạm tính: ${areaText(expectedArea(drawn))}`), await status());
  });

  await check(`${w} dragging a vertex moves it and updates the area`, async () => {
    const before = expectedArea(drawn);
    await dragVertex(2, 40, 30);
    const moved = await textPoints();
    assert.notDeepEqual(moved[2], drawn[2], 'vertex did not move');
    assert.deepEqual(moved.filter((_, i) => i !== 2), drawn.filter((_, i) => i !== 2), 'other vertices moved');
    assert.notEqual(expectedArea(moved), before);
    assert.ok((await status()).includes(areaText(expectedArea(moved))), await status());
    drawn = moved;
  });

  await check(`${w} a fifth vertex can be selected and deleted`, async () => {
    await clickMap(0.5, 0.15);
    assert.equal(await vertexCount(), 5);
    await clickVertex(4);
    await browser.clickText('Xóa đỉnh đang chọn', 'button');
    assert.equal(await vertexCount(), 4);
    assert.deepEqual(await textPoints(), drawn);
  });
  await browser.shot(join(SHOTS, `${width}-4-f03-drawn.png`));

  await check(`${w} save without consent is refused and keeps the drawing`, async () => {
    await browser.ev(`document.querySelector('input[name=locationConsent]').click()`);
    await browser.ev(`document.querySelector('input[name=name]').form.requestSubmit()`);
    await browser.waitFor(`(document.querySelector('#main form > .msg--error:not([hidden])')?.textContent || '').includes('Đồng ý lưu tọa độ')`);
    assert.equal((await fieldRows(farmer.id)).length, 0);
    assert.deepEqual(await textPoints(), drawn);
  });

  await check(`${w} invalid textarea after valid ring blocks submit instead of saving stale points`, async () => {
    await browser.ev(`document.querySelector('.field-map__text summary').click()`);
    await browser.fill('textarea[name=boundaryText]', '105.8, khong_hop_le');
    await browser.waitFor(`!document.querySelector('.field-map__text .msg--error').hidden`);
    await browser.ev(`document.querySelector('input[name=name]').form.requestSubmit()`);
    await browser.waitFor(`!!document.querySelector('#main form > .msg--error:not([hidden])')`);
    assert.equal((await fieldRows(farmer.id)).length, 0, 'must not save stale valid ring when textarea is invalid');
    await browser.fill('textarea[name=boundaryText]', drawn.map(([x, y]) => `${x}, ${y}`).join('\n'));
    await browser.waitFor(`document.querySelector('.field-map__text .msg--error').hidden`);
  });

  await check(`${w} single territory code is refused; paired provinceCode/communeCode saves and shows on F-02`, async () => {
    await browser.fill('input[name=provinceCode]', 'CT');
    await browser.ev(`document.querySelector('input[name=name]').form.requestSubmit()`);
    await browser.waitFor(`(document.querySelector('#main form > .msg--error:not([hidden])')?.textContent || '').includes('Mã tỉnh và Mã xã')`);
    await browser.fill('input[name=provinceCode]', 'ct');
    await browser.fill('input[name=communeCode]', 'test-xa');
  });

  const previewArea = expectedArea(drawn);
  await browser.ev(`document.querySelector('input[name=locationConsent]').click()`);
  await browser.ev(`document.querySelector('input[name=name]').form.requestSubmit()`);
  await browser.waitFor(`location.hash.startsWith('#/nong-dan/F-02')`);
  let field;
  await check(`${w} save: server stores the ring, territory codes and its own area; F-02 shows it`, async () => {
    const rows = await fieldRows(farmer.id);
    assert.equal(rows.length, 1);
    field = rows[0];
    assert.equal(field.province_code, 'CT');
    assert.equal(field.commune_code, 'TEST-XA');
    assert.equal(field.calculated_area_m2, previewArea);
    assert.equal(Number(field.area_m2), previewArea);
    assert.deepEqual(field.boundary_geojson.coordinates[0], [...drawn, drawn[0]]);
    await browser.waitText(`${fmtNum(previewArea)} m²`);
    await browser.waitText('CT/TEST-XA');
    await assertLayout(`${w} F-02 after save`);
  });
  await browser.shot(join(SHOTS, `${width}-5-f02-after-save.png`));

  const reopenChecks = async (label) => {
    await browser.waitFor(`document.querySelectorAll('.field-map__vertex').length === 4`);
    assert.deepEqual(await textPoints(), drawn, `${label}: ring changed`);
    assert.ok((await status()).includes(areaText(previewArea)), `${label}: ${await status()}`);
    assert.ok((await mainText()).includes(`Diện tích đã lưu: ${areaText(previewArea)}, máy chủ tính từ ranh`), `${label}: saved area note`);
    assert.equal(await browser.ev(`document.querySelector('input[name=locationConsent]').closest('label').hidden`), true, `${label}: consent asked again`);
  };
  await check(`${w} reopen from F-02 shows the saved ring and area`, async () => {
    await browser.ev(`document.querySelector('#main a[href="#/nong-dan/F-03?id=${field.id}"]').click()`);
    await browser.waitFor(`location.hash === '#/nong-dan/F-03?id=${field.id}'`);
    await reopenChecks('reopen');
    await assertLayout(`${w} F-03 reopen`);
  });
  await browser.shot(join(SHOTS, `${width}-6-f03-reopen.png`));

  await check(`${w} after a full page reload the ring and area are the same`, async () => {
    // Sessions persist in a cookie (DEV-53), so a reload of the same URL rebuilds the screen from the API.
    await browser.send('Page.reload');
    await browser.waitFor("performance.getEntriesByType('navigation')[0]?.type === 'reload'");
    assert.equal(await browser.ev('location.hash'), `#/nong-dan/F-03?id=${field.id}`);
    await reopenChecks('reload');
  });

  await check(`${w} editing the ring saves with PATCH and the new server area`, async () => {
    await dragVertex(0, -30, -20);
    const edited = await textPoints();
    await browser.clickText('Lưu thay đổi', 'button');
    await browser.waitFor(`location.hash.startsWith('#/nong-dan/F-02')`);
    const [row] = await fieldRows(farmer.id);
    assert.equal(row.id, field.id);
    assert.equal(row.calculated_area_m2, expectedArea(edited));
    assert.deepEqual(row.boundary_geojson.coordinates[0], [...edited, edited[0]]);
    await browser.waitText(`${fmtNum(expectedArea(edited))} m²`);
    drawn = edited;
  });

  await check(`${w} dropping the ring keeps the stored area and clears the coordinates`, async () => {
    await browser.hash(`#/nong-dan/F-03?id=${field.id}`);
    await browser.waitFor(`document.querySelectorAll('.field-map__vertex').length === 4`);
    await browser.clickText('Bỏ ranh, chỉ nhập diện tích', 'button');
    assert.equal(await browser.ev(`document.querySelector('input[name=areaM2]').value`), String(expectedArea(drawn)));
    await browser.clickText('Lưu thay đổi', 'button');
    await browser.waitFor(`location.hash.startsWith('#/nong-dan/F-02')`);
    const [row] = await fieldRows(farmer.id);
    assert.equal(row.boundary_geojson, null);
    assert.equal(row.calculated_area_m2, null);
    assert.equal(Number(row.area_m2), expectedArea(drawn));
  });

  await check(`${w} unknown field id shows not found, not a crash`, async () => {
    await browser.hash('#/nong-dan/F-03?id=00000000-0000-4000-8000-000000000000');
    await browser.waitText('Không tìm thấy thửa');
  });

  pageErrors.push(...browser.errors);
  // The unknown-id case asks for a field that does not exist on purpose; only that 404 is expected.
  consoleErrors.push(...browser.consoleErrors.filter((e) => !(e.includes('404') && e.includes('/api/fields/00000000-0000-4000-8000-000000000000'))));
  await browser.close();
  browser = null;
}

try {
  await migrate(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const accountUrl = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl: accountUrl, internalServiceToken: secret }));
  log('disposable DB + two-service API ready', { db: db.name });

  await runAt(390);
  await runAt(1024);
  await runAt(1440);

  await check('no uncaught page errors and no console errors at 390, 1024 or 1440', async () => {
    assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join(' | ')}`);
  });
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
    }
  }
}

const failed = checks.filter((c) => !c.ok);
log(`${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  for (const f of failed) log('FAILED', f.name, '::', f.error);
  process.exitCode = 1;
} else {
  log('PASS F-03 field boundary map', { shots: SHOTS });
}
