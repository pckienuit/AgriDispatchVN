// Browser check for the public entry (DEV-14): C-05 catalog and C-06 detail without sign-in, empty and API-down states,
// and the order button sending a guest through C-01 and back to the same detail. Disposable PostgreSQL
// (TEST_DATABASE_URL, loopback *_test) + two real services + headless Chromium at 390 and 1440 px.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, registerVerifiedUser, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

await import('./helpers/audit-regressions.mjs');

const log = (...args) => console.log('[public-catalog]', ...args);
const SHOTS = process.env.PUBLIC_CATALOG_SHOTS || (await mkdtemp(join(tmpdir(), 'agri-public-catalog-shots-')));
const CUSTOMER = syntheticIdentity(1, { prefix: 'c05_cust' });
const PROVIDER = syntheticIdentity(2, { prefix: 'c05_prov' });
const PASSWORD = CUSTOMER.password;
const REAL_NAME = 'Gặt lúa thử nghiệm có giá thật';
const DESCRIPTION = 'Mô tả kiểm thử: diện tích tính sau nghiệm thu.';
// What C-05 must show per service: icon from machineType (or the seed code), chip only from the API dataLabel.
const EXPECTED = [
  ['Cày, xới đất bằng máy kéo (giả lập)', 'ph-tractor', 'Giá mô phỏng'],
  ['Gặt lúa bằng máy gặt đập liên hợp (giả lập)', 'ph-plant', 'Giá mô phỏng'],
  ['Phun thuốc bằng drone (giả lập)', 'ph-drone', 'Giá mô phỏng'],
  [REAL_NAME, 'ph-plant', 'Giá thật'],
];
const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
const pageErrors = [];
const bookingRequest = new AsyncLocalStorage();
let catalogFault;
let browser;
let origin;
let webhook;

// Test only: the real Express admission gate returns DB_UNAVAILABLE. Scope it to one exact GET;
// leave static assets, Account and other API requests alone. Count all catalog requests, even wrong ones.
function observeCatalog(app) {
  return (req, res) => {
    const fault = catalogFault;
    if (!fault || !/^\/api\/services(?:[/?]|$)/.test(req.url)) return app(req, res);
    const blocked = fault.enabled && req.method === 'GET' && req.url === fault.target;
    const entry = { method: req.method, target: req.url, blocked };
    fault.requests.push(entry);
    res.once('finish', () => Object.assign(entry, { status: res.statusCode, id: res.getHeader('X-Request-ID') }));
    return bookingRequest.run(blocked, () => app(req, res));
  };
}

async function listen(app) {
  const server = createServer(app).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function openBrowser(width) {
  if (browser) {
    pageErrors.push(...browser.errors);
    await browser.close();
  }
  browser = await open({ width, height: width < 760 ? 844 : 900, mobile: width < 760 });
  return browser;
}

async function layoutOk(name) {
  const layout = await browser.layout();
  assert.ok(layout.sw <= layout.w, `${name}: horizontal overflow ${JSON.stringify(layout)}`);
  assert.deepEqual(layout.wide, [], `${name}: elements past viewport ${JSON.stringify(layout)}`);
}

const hash = () => browser.ev('location.hash');

async function runFlow(width, { empty }) {
  const tag = `${width}px`;
  const b = await openBrowser(width);

  if (empty) {
    await b.go(`${origin}/v2/#/chung/C-05`);
    await b.waitText('Chưa có dịch vụ nào đang mở');
    assert.match(await hash(), /^#\/chung\/C-05/, `${tag} empty catalog redirected`);
    await layoutOk(`c05-empty-${tag}`);
    await b.shot(join(SHOTS, `c05-empty-${width}.png`));
    return;
  }

  // The sign-in screen links to the public catalog, so guests can find it.
  await b.go(`${origin}/v2/#/chung/C-01`);
  await b.waitFor("!!document.querySelector('a[href=\"#/chung/C-05\"]')");

  // Guest sees the catalog from the API, no redirect to sign-in.
  await b.go(`${origin}/v2/#/chung/C-05`);
  await b.waitFor("!!document.querySelector('a.item')");
  assert.match(await hash(), /^#\/chung\/C-05/, `${tag} catalog redirected a guest`);
  const shown = await b.ev(`[...document.querySelectorAll('a.item')].map((a) => [a.querySelector('.item__title').textContent,
    [...a.querySelector('.ph').classList].find((c) => c.startsWith('ph-')), a.querySelector('.badge')?.textContent])`);
  assert.deepEqual([...shown].sort(), [...EXPECTED].sort(), `${tag} catalog icons or price chips`);
  await layoutOk(`c05-guest-${tag}`);
  await b.shot(join(SHOTS, `c05-guest-${width}.png`));

  // Detail opens for a guest and offers sign-in and sign-up, not the order screen.
  await b.click('a.item');
  await b.waitFor("location.hash.startsWith('#/chung/C-06?id=')");
  const detailHash = await hash();
  await b.waitText('Đơn giá');
  await layoutOk(`c06-guest-${tag}`);
  await b.shot(join(SHOTS, `c06-guest-${width}.png`));

  for (const [selector, step, view] of [
    ['.topbar .catalog-header-login', null, '.auth-form--login'],
    ['#main a[href*="buoc=dang-ky"]', 'dang-ky', '.auth-page--wide'],
    ['#main a.btn--primary', null, '.auth-form--login'],
  ]) {
    await b.click(selector);
    await b.waitFor(`location.hash.startsWith('#/chung/C-01') && !!document.querySelector(${JSON.stringify(view)})`);
    const [tiep, buoc] = await b.ev("['tiep', 'buoc'].map(k => new URLSearchParams(location.hash.split('?')[1]).get(k))");
    assert.equal(tiep, detailHash.slice(1), `${tag} ${selector} lost detail UUID`);
    assert.equal(buoc, step, `${tag} ${selector} wrong auth step`);
    if (selector !== '#main a.btn--primary') {
      await b.hash(detailHash);
      await b.waitText('Đơn giá');
    }
  }
  await b.waitFor('!!document.querySelector("input[name=email]")');
  await b.fill('input[name=email]', CUSTOMER.email);
  await b.fill('input[name=password]', PASSWORD);
  await b.click('form button[type=submit]');
  await b.waitFor(`location.hash === ${JSON.stringify(detailHash)}`);
  await b.waitText('Đặt dịch vụ này');
  assert.deepEqual(await b.ev("[...document.querySelectorAll('.mbar a, #main a[href=\"#/chung/C-05\"]')].map(a => [a.getAttribute('href'), a.getAttribute('aria-label')])"),
    [['#/chung/C-05', 'Quay lại danh mục dịch vụ']], `${tag} detail should have one back link, to the catalog`);
  await layoutOk(`c06-signed-in-${tag}`);
  await b.shot(join(SHOTS, `c06-signed-in-${width}.png`));

  // Signed in, the same button opens the booking screen with this service preselected.
  await b.clickText('Đặt dịch vụ này', 'a');
  await b.waitFor("location.hash.startsWith('#/nong-dan/F-05')");
  assert.match(await hash(), /service=/, `${tag} order link lost the service`);

  // The real-labelled service keeps its chip and icon on the detail card.
  await b.hash('#/chung/C-05');
  await b.waitFor("!!document.querySelector('a.item')");
  assert.match(await b.ev("document.querySelector('.catalog-intro').innerText"), /^Chọn một dịch vụ để xem chi tiết\.$/);
  assert.equal(await b.ev("document.querySelector('.catalog-header-login, .catalog-cta') === null"), true);
  await b.ev(`[...document.querySelectorAll('a.item')].find((a) => a.querySelector('.item__title').textContent === ${JSON.stringify(REAL_NAME)}).click()`);
  await b.waitText('Nguồn giá');
  const description = await b.ev(`(()=>{
    const desc=document.querySelector('.catalog-description'), price=document.querySelector('.catalog-price');
    return {text:desc?.innerText, before:!!(desc?.compareDocumentPosition(price)&Node.DOCUMENT_POSITION_FOLLOWING),
      above:desc?.getBoundingClientRect().bottom<=price.getBoundingClientRect().top};
  })()`);
  assert.deepEqual(description, { text: DESCRIPTION, before: true, above: true }, `${tag} actual description must appear before price`);
  assert.deepEqual(await b.ev("[document.querySelector('.catalog-price .badge').textContent, !!document.querySelector('.service-title .ph-plant')]"),
    ['Giá thật', true], `${tag} detail chip or icon`);
  await layoutOk(`c06-real-${tag}`);
  await b.shot(join(SHOTS, `c06-real-${width}.png`));

  // Unknown and malformed ids show the not-found state, not a crash.
  await b.hash('#/chung/C-06?id=00000000-0000-4000-8000-000000000000');
  await b.waitText('Không tìm thấy dịch vụ');
  await b.hash('#/chung/C-06?id=khong-phai-uuid');
  await b.waitText('Không tìm thấy dịch vụ');
  await b.shot(join(SHOTS, `c06-not-found-${width}.png`));
  log(`PASS ${tag}`, { detailHash });
}

const readAlert = '#main .banner--error[role="alert"]';
const retryButton = `${readAlert} button`;
const key = async (b, name) => {
  const [key, windowsVirtualKeyCode, text] = {
    Tab: ['Tab', 9], Enter: ['Enter', 13, '\r'], Space: [' ', 32, ' '],
  }[name];
  for (const type of ['keyDown', 'keyUp']) {
    await b.send('Input.dispatchKeyEvent', { type, key, code: name, windowsVirtualKeyCode, text: type === 'keyDown' ? text : undefined });
  }
};

async function runReadOutages(width, id, copyFailures, focusFailures) {
  const b = await openBrowser(width);
  await b.send('Network.enable');
  await b.send('Network.setCacheDisabled', { cacheDisabled: true });
  await b.send('Network.setBypassServiceWorker', { bypass: true });
  await b.send('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' },
  ] });
  const responses = new Map();
  const finished = new Set();
  b.on('Network.responseReceived', ({ requestId, response }) => {
    if (response.url.startsWith(`${origin}/api/services`)) responses.set(requestId, response);
  });
  b.on('Network.loadingFinished', ({ requestId }) => finished.add(requestId));
  await b.go(`${origin}/v2/#/chung/C-04`);
  await b.waitFor('!!document.querySelector("#main")');

  const routes = [
    ['C-05', 'Danh mục dịch vụ', '', '/api/services?limit=100&offset=0'],
    ['C-06', 'Chi tiết dịch vụ', `?id=${id}`, `/api/services/${id}`],
  ];
  for (const [activation, screen, title, query, target] of ['Enter', 'Space'].flatMap((activation) => routes.map((route) => [activation, ...route]))) {
    const tag = `${screen}-${width}-${activation}`;
    const route = `#/chung/${screen}${query}`;
    const isRoute = `location.hash === ${JSON.stringify(route)}`;
    const alert = `document.querySelector(${JSON.stringify(readAlert)})`;
    const retry = `document.querySelector(${JSON.stringify(retryButton)})`;
    const fault = { target, enabled: true, requests: [] };
    assert.equal(catalogFault, undefined);
    catalogFault = fault;
    async function wire(status, index) {
      const entry = fault.requests[index];
      assert.deepEqual(entry && [entry.method, entry.target, entry.blocked, entry.status],
        ['GET', target, status === 503, status], `${tag}: catalog request ${index + 1}`);
      assert.equal(fault.requests.length, index + 1, `${tag}: duplicate or wrong catalog GET`);
      assert.ok(entry.id, `${tag}: missing server request ID`);
      const matches = [...responses].filter(([, response]) => Object.entries(response.headers)
        .some(([name, value]) => name.toLowerCase() === 'x-request-id' && value === entry.id));
      assert.equal(matches.length, 1, `${tag}: Chromium did not receive exactly one server response`);
      const [[requestId, response]] = matches;
      assert.equal(response.url, `${origin}${target}`);
      assert.equal(response.status, status);
      assert.ok(finished.has(requestId), `${tag}: response not fully received`);
      const { result } = await b.send('Network.getResponseBody', { requestId });
      return JSON.parse(result.body);
    }
    try {
      await b.hash(route);
      await b.waitFor(`${isRoute} && ${alert}?.getClientRects().length && !document.querySelector('#main [data-loading]')`);
      assert.deepEqual(await wire(503, 0), { error: { code: 'DB_UNAVAILABLE' } });
      const state = await b.ev(`(() => {
        const banner = ${alert}, button = ${retry}, heading = document.activeElement;
        return { heading: heading.textContent.trim(), focusedHeading: heading.matches('h1[tabindex="-1"]') && heading.offsetWidth > 0,
          title: banner.querySelector('.banner__title').textContent,
          copy: banner.querySelector('.banner__title + div').textContent,
          retry: button.textContent.trim(), width: innerWidth, buttons: banner.querySelectorAll('button').length,
          staleData: !!document.querySelector('#main .service-catalog, #main .empty') };
      })()`);
      assert.deepEqual({ ...state, copy: undefined }, { heading: title, focusedHeading: true,
        title: 'Chưa tải được màn này', retry: 'Thử lại', width, buttons: 1, staleData: false, copy: undefined }, tag);
      // Collect copy failures after exercising all four independent retries on RED, too.
      for (const check of [
        () => assert.equal(state.copy, 'Tạm thời không tải được dữ liệu dịch vụ. Vui lòng thử lại.'),
        () => assert.doesNotMatch(state.copy, /kiểm tra.*đơn|đơn của tôi|ghi nhận|gửi lại|kết nối|kiểm tra mạng/i),
      ]) {
        try { check(); } catch (error) { copyFailures.push(`${tag}: ${error.message}`); }
      }
      for (let tab = 0; tab < 12 && !await b.ev(`document.activeElement === ${retry}`); tab++) await key(b, 'Tab');
      const contrast = await b.ev(`(() => {
        const banner = ${alert}, button = ${retry};
        const style = getComputedStyle(button);
        const lum = (rgb) => rgb.match(/\\d+/g).slice(0, 3).map(Number).map(x => x / 255)
          .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)
          .reduce((sum, x, i) => sum + x * [.2126, .7152, .0722][i], 0);
        const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
        const surface = getComputedStyle(banner).backgroundColor;
        const rect = button.getBoundingClientRect();
        return { focus: document.activeElement === button && button.matches(':focus-visible'),
          hit: button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
          ring: style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2,
          title: ratio(getComputedStyle(banner.querySelector('.banner__title')).color, surface),
          copy: ratio(getComputedStyle(banner.querySelector('.banner__title + div')).color, surface),
          button: ratio(style.color, style.backgroundColor), ringRatio: ratio(style.outlineColor, surface) };
      })()`);
      assert.ok(contrast.focus && contrast.hit && contrast.ring, `${tag}: Retry is not visibly keyboard-focused`);
      assert.ok(Math.min(contrast.title, contrast.copy, contrast.button) >= 4.5 && contrast.ringRatio >= 3,
        `${tag}: contrast ${JSON.stringify(contrast)}`);
      await layoutOk(`${tag}-503`);
      await b.shot(join(SHOTS, `${tag}-503.png`));

      const focusedHeading = `document.activeElement.matches('h1[tabindex="-1"]') && document.activeElement.textContent.trim() === ${JSON.stringify(title)}`;
      let attempt = 1;
      if (tag === 'C-05-390-Enter') {
        await b.ev(`globalThis.beforeRetry = ${retry}`);
        await key(b, activation);
        await b.waitFor(`${isRoute} && ${retry} && ${retry} !== globalThis.beforeRetry`);
        assert.deepEqual(await wire(503, attempt++), { error: { code: 'DB_UNAVAILABLE' } });
        if (await b.ev(focusedHeading)) await key(b, 'Tab');
        assert.ok(await b.ev(`document.activeElement === ${retry}`), `${tag}: cannot retry again after another 503`);
        log('read-retry-still-503', tag);
      }
      fault.enabled = false;
      await key(b, activation);
      const loaded = screen === 'C-05'
        ? `document.querySelector(${JSON.stringify(`a.item[href="#/chung/C-06?id=${id}"] .item__title`)})`
        : "document.querySelector('.service-title > span:not(.badge)')";
      await b.waitFor(`${isRoute} && !${alert} && ${loaded}?.textContent === ${JSON.stringify(REAL_NAME)}`);
      const data = await wire(200, attempt);
      assert.equal(new Set(fault.requests.map(({ id }) => id)).size, attempt + 1, `${tag}: repeated request ID`);
      const recovered = screen === 'C-05' ? data.items.find((item) => item.id === id) : data.service;
      assert.deepEqual([recovered?.id, recovered?.name], [id, REAL_NAME], `${tag}: wrong retried service`);
      const headingFocused = await b.ev(focusedHeading);
      const active = await b.ev('document.activeElement.tagName');
      await key(b, 'Tab');
      const next = await b.ev(`(() => {
        const el = document.activeElement;
        return { inContent: el.matches('#main ${screen === 'C-05' ? '.catalog-filters button' : '.catalog-cta a.btn--primary'}'),
          tag: el.tagName, href: el.getAttribute('href') };
      })()`);
      if (!headingFocused || !next.inContent) focusFailures.push(`${tag}: ${JSON.stringify({ headingFocused, active, next })}`);
      await b.shot(join(SHOTS, `${tag}-retry.png`));
      log('read-outage', JSON.stringify({ tag, route, state, contrast, requests: fault.requests, recoveredId: recovered.id,
        headingFocused, active, next }));
    } finally {
      catalogFault = undefined;
      responses.clear();
      finished.clear();
    }
  }
}

try {
  await migrate(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const account = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  const booking = await listen(observeCatalog(createApp({ pool, accountServiceUrl: account.url,
    internalServiceToken: secret, isAdmitted: () => bookingRequest.getStore() !== true })));
  origin = booking.url;
  await registerVerifiedUser(origin, { webhook, ...CUSTOMER, name: 'Thử khách C-05' });

  for (const width of [390, 1440]) await runFlow(width, { empty: true });
  await seedCatalog(pool);
  // One service created through the API gets the server's real-labelled tag; the client never decides it.
  const { token } = await createVerifiedSession(origin, { pool, roles: ['provider'], webhook, ...PROVIDER, password: PASSWORD, name: 'Thử chủ máy C-05' });
  const created = await fetch(`${origin}/api/services`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: REAL_NAME, unit: 'ha', pricePerHaVnd: '1500000', machineType: 'harvester', description: DESCRIPTION }),
  });
  assert.equal(created.status, 201, 'create real-labelled service');
  const { service: { id } } = await created.json();
  const copyFailures = [];
  const focusFailures = [];
  for (const width of [390, 1440]) await runReadOutages(width, id, copyFailures, focusFailures);
  assert.deepEqual(copyFailures, [], `catalog read error copy:\n${copyFailures.join('\n')}`);
  for (const width of [390, 1440]) await runFlow(width, { empty: false });

  // API down: the catalog says so in Vietnamese and offers a retry instead of a blank page.
  await openBrowser(390);
  await browser.go(`${origin}/v2/#/chung/C-05`);
  await browser.waitFor("!!document.querySelector('a.item')");
  await new Promise((resolve) => { booking.server.close(resolve); booking.server.closeAllConnections(); });
  await browser.hash('#/chung/C-04');
  await browser.ev("import('/v2/kit/ui.js').then(({ ui }) => ui.toast('Đã lưu thay đổi', 'ok'))");
  assert.equal(await browser.ev("!!document.getElementById('toasts')?.childElementCount"), true);
  await browser.hash('#/chung/C-05');
  await browser.waitText('Chưa tải được màn này');
  assert.equal(await browser.ev("document.body.innerText.includes('Thử lại')"), true, 'error state has no retry');
  assert.equal(await browser.ev("document.getElementById('toasts')?.childElementCount ?? 0"), 0, 'stale success toast survived offline error');
  await browser.shot(join(SHOTS, 'c05-api-error-390.png'));

  pageErrors.push(...browser.errors);
  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
  assert.deepEqual(focusFailures, [], `catalog retry focus:\n${focusFailures.join('\n')}`);
  log('PASS public catalog C-05/C-06', { shots: SHOTS });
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
