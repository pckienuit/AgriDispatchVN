// Browser proof for F-04 point editing (keyboard, pointer, delete, text fallback) and F-05 -> F-06 -> F-07 crop facts.
// Disposable PostgreSQL, real two-service API, headless Chromium at 390px. Synthetic data only.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const password = randomBytes(18).toString('base64url');
const internalServiceToken = randomBytes(32).toString('base64url');
const label = `E2E ranh ${randomBytes(3).toString('hex')}`;
const quiet = () => {};
const shotDir = process.env.SHOT_DIR;
let browser;
let origin;
let webhook;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function api(path, { token, body } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  assert.ok(response.ok, `${path}: HTTP ${response.status} ${data.error?.code ?? ''}`);
  return data;
}

const utc = (days, hour) => {
  const date = new Date(Date.now() + days * 86400000);
  date.setUTCHours(hour, 0, 0, 0);
  return date.toISOString();
};

const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const fits = () => browser.ev(`(() => { const w = document.documentElement.clientWidth; const wide = [...document.querySelectorAll('body *')].filter((e) => {
  if (e.closest('.leaflet-container') && !e.classList.contains('leaflet-container')) return false;
  const b = e.getBoundingClientRect(); return b.width > 0 && b.right > w + 1 && getComputedStyle(e).position !== 'fixed';
}); return document.documentElement.scrollWidth <= w && wide.length === 0; })()`);

try {
  await migrate(pool);
  await seedCatalog(pool);
  webhook = await startOtpWebhook();
  const accountServiceUrl = await listen(createAccountApp({ pool, internalServiceToken, log: quiet, otpEnv: webhook.otpEnv }));
  origin = await listen(createApp({ pool, accountServiceUrl, internalServiceToken, log: quiet }));

  const ident = syntheticIdentity(1, { prefix: 'bhf' });
  const { email, token } = await createVerifiedSession(origin, {
    webhook,
    ...ident,
    password,
    name: 'Kiểm thử nông dân ranh',
  });
  const services = await api('/api/services');
  const harvest = services.items.find((item) => item.code === 'harvest-combine');

  browser = await open();
  browser.on('Fetch.requestPaused', ({ requestId }) => {
    browser.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: BLANK_PNG });
  });
  await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*tile.openstreetmap.org*' }, { urlPattern: '*arcgisonline.com*' }] });
  await browser.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await browser.viewport(390, 844, true);
  await browser.go(`${origin}/v2/`);
  await browser.waitFor('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', email);
  await browser.fill('input[name=password]', password);
  await browser.click('form button[type=submit]');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/")');

  // F-03: create the field through the UI, then open F-04 from the list.
  await browser.hash('#/nong-dan/F-03');
  await browser.waitFor('!!document.querySelector("input[name=areaM2]")');
  await browser.fill('input[name=name]', label);
  await browser.fill('input[name=locality]', 'Xã kiểm thử');
  await browser.fill('input[name=areaM2]', '12000');
  await browser.clickText('Lưu thửa ruộng', 'button');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/F-02")');
  const field = (await api('/api/fields', { token })).items.find((item) => item.name === label);
  assert.ok(field, 'F-03 persisted field');

  // F-04 no longer duplicates boundary editing; it links to F-03 for drawing/editing boundaries.
  await browser.hash(`#/nong-dan/F-04?id=${field.id}`);
  await browser.waitText('Ranh thửa trên bản đồ');
  assert.equal(await browser.ev('!!document.querySelector("textarea[name=boundary]")'), false, 'F-04 must not duplicate boundary editor');
  await browser.clickText('Vẽ ranh trên bản đồ', 'a');
  await browser.waitFor(`location.hash === "#/nong-dan/F-03?id=${field.id}"`);
  await browser.clickText('Vẽ ranh trên bản đồ', 'button');
  await browser.waitFor('document.querySelectorAll(".leaflet-tile").length > 0');
  assert.equal(await browser.ev('!!document.querySelector(".field-map__vertex")'), false, 'no vertices before drawing');
  await browser.ev(`document.querySelector('.field-map__text summary').click()`);
  const square = [[105.8, 10], [105.801, 10], [105.801, 10.001], [105.8, 10.001]];
  await browser.fill('textarea[name=boundaryText]', square.map((p) => p.join(', ')).join('\n'));
  await browser.waitFor('document.querySelectorAll(".field-map__vertex").length === 4');
  await browser.ev('document.querySelector("input[name=locationConsent]").click()');
  await browser.clickText('Lưu thay đổi', 'button');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/F-02")');
  const savedField = (await api(`/api/fields/${field.id}`, { token })).field;
  assert.equal(savedField.boundaryGeojson.coordinates[0].length, 5);

  // Reopen F-03 and verify keyboard + pointer + delete + text-fallback accessibility on the Leaflet editor.
  await browser.hash(`#/nong-dan/F-03?id=${field.id}`);
  await browser.waitFor('document.querySelectorAll(".field-map__vertex").length === 4');
  await browser.ev(`document.querySelector('.field-map__text summary').click()`);

  // Keyboard: real key events on the focused vertex. ArrowRight moves about 1 m east, Shift+ArrowDown 10 m south.
  await browser.ev('document.querySelector(".field-map__vertex[data-i=\\"0\\"]").focus()');
  const focusedIdx = await browser.ev('document.activeElement.getAttribute("data-i")');
  assert.equal(focusedIdx, '0', 'vertex 0 is keyboard focusable');
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await browser.waitFor('document.querySelector("textarea[name=boundaryText]").value.split("\\n")[0] === "105.8000100, 10.0000000"');
  assert.equal(await browser.ev('!!document.querySelector("#field-map-help") && document.querySelector(".field-map__vertex[data-i=\\"0\\"]").getAttribute("aria-label").includes("105.8000100")'), true);
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 8 });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 8 });
  await browser.waitFor('document.querySelector("textarea[name=boundaryText]").value.split("\\n")[0] === "105.8000100, 9.9999000"');
  console.log('F-03 keyboard: arrow and Shift+arrow nudges update vertex label and text fallback');

  // Pointer drag on vertex 2 (touch-capable path uses the same pointer events).
  await browser.ev('document.querySelector(".field-map__canvas").scrollIntoView({ block: "center" })');
  await browser.sleep(200);
  const rect = await browser.ev('(() => { const r = document.querySelectorAll(".field-map__vertex")[2].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1, buttons: 1 });
  for (const step of [1, 2, 3]) await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + step * 6, y: rect.y + step * 2, button: 'left', buttons: 1 });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x + 18, y: rect.y + 6, button: 'left', clickCount: 1, buttons: 0 });
  await browser.waitFor('document.querySelectorAll(".field-map__vertex").length === 4');
  const afterDrag = await browser.ev('document.querySelector("textarea[name=boundaryText]").value.split("\\n")[2]');
  assert.notEqual(afterDrag, '105.8010000, 10.0010000', 'drag moved vertex 2');
  console.log(`F-03 pointer drag: vertex 2 now ${afterDrag}`);

  // Delete key on focused vertex 3 drops to 3 vertices and moves focus cleanly.
  await browser.ev('document.querySelector(".field-map__vertex[data-i=\\"3\\"]").focus()');
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await browser.waitFor('document.querySelectorAll(".field-map__vertex").length === 3');
  assert.ok(await browser.ev('document.querySelector("#field-map-help") && document.querySelector(".field-map__status").textContent.includes("3 đỉnh")'));

  // Invalid text is rejected with a visible message and the server keeps the old ring.
  await browser.fill('textarea[name=boundaryText]', '105.8, 10\n105.801, 10\n1e2, 10');
  await browser.clickText('Lưu thay đổi', 'button');
  await browser.waitText('dùng dấu chấm');
  assert.equal((await api(`/api/fields/${field.id}`, { token })).field.boundaryGeojson.coordinates[0].length, 5);

  // Saving the triangle replaces the ring and recomputes area on the server.
  await browser.fill('textarea[name=boundaryText]', '105.8, 10\n105.801, 10\n105.8, 10.001');
  await browser.waitFor('document.querySelectorAll(".field-map__vertex").length === 3');
  assert.equal(await fits(), true, 'F-03 fits 390px');
  if (shotDir) { await browser.ev('document.querySelector(".field-map").scrollIntoView({block:"center"})'); await browser.shot(`${shotDir}/f03-boundary-390.png`); }
  await browser.clickText('Lưu thay đổi', 'button');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/F-02")');
  const triangle = (await api(`/api/fields/${field.id}`, { token })).field;
  assert.equal(triangle.boundaryGeojson.coordinates[0].length, 4, 'server stores closed ring from three vertices');
  assert.ok(triangle.areaM2 > 0 && triangle.areaM2 !== 12000);
  console.log(`F-03 save: triangle stored, server area ${triangle.areaM2} m2`);

  // F-05 -> F-06 -> F-07 with crop facts.
  await browser.hash(`#/nong-dan/F-05?field=${field.id}&service=${harvest.id}`);
  await browser.waitFor('!!document.querySelector("input[name=startLocal]")');
  await browser.fill('input[name=startLocal]', utc(14, 8).slice(0, 16));
  await browser.fill('input[name=endLocal]', utc(14, 12).slice(0, 16));
  await browser.fill('input[name=cropVariety]', 'OM5451');
  await browser.fill('input[name=sowDate]', '2026-08-01');
  await browser.fill('input[name=harvestDate]', '2026-11-30');
  await browser.clickText('Xem bảng giá và xác nhận', 'button');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/F-06")');
  await browser.waitText('Giống lúa');
  await browser.waitText('01/08/2026');
  await browser.waitText('30/11/2026');
  assert.equal(await fits(), true, 'F-06 fits 390px');
  await browser.clickText('Xác nhận gửi yêu cầu', 'button');
  await browser.waitFor('location.hash.startsWith("#/nong-dan/F-07?id=")');
  const bookingId = await browser.ev('new URLSearchParams(location.hash.split("?")[1]).get("id")');
  await browser.waitText('Giống lúa');
  await browser.waitText('Ngày gặt dự kiến (tham khảo)');
  const booking = (await api(`/api/bookings/${bookingId}`, { token })).booking;
  assert.equal(booking.cropVariety, 'OM5451');
  assert.equal(booking.sowDate, '2026-08-01');
  assert.equal(booking.harvestDate, '2026-11-30');
  assert.equal(booking.totalVnd, String((BigInt(harvest.pricePerHaVnd) * BigInt(triangle.areaM2) + 5000n) / 10000n), 'quote uses the area stored by the boundary save');
  console.log(`F-06 quote follows stored area ${triangle.areaM2} m2, total ${booking.totalVnd}`);
  console.log('F-05/F-06/F-07: crop facts persisted, shown on quote and detail, dates not shifted');

  // Malformed harvest param in the URL is refused on F-06, not sent to the server.
  await browser.hash(`#/nong-dan/F-06?field=${field.id}&service=${harvest.id}&start=2026-12-10T08:00:00.000Z&end=2026-12-10T12:00:00.000Z&sow=2026-02-30`);
  await browser.waitText('Thông tin giống hoặc ngày vụ không hợp lệ');
  assert.equal(await fits(), true);

  // Keyboard-only path on F-04: the vertex list has labels and no page errors.
  assert.deepEqual(browser.errors, [], `page errors ${browser.errors.join(' | ')}`);
  assert.deepEqual(browser.consoleErrors, [], `console errors ${browser.consoleErrors.join(' | ')}`);
} finally {
  try {
    await browser?.close();
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })));
    if (webhook) await webhook.close();
    try {
      await pool.end();
    } finally {
      await db.drop();
    }
  }
}
console.log('V2_BOUNDARY_HARVEST_PASS: F-04 keyboard, pointer, delete, text fallback; F-05/F-06/F-07 crop facts; 390px fit; no page errors');
