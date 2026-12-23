// Audit regressions use labelled fixtures only, never production data.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { URL } from 'node:url';
import { setTimeout } from 'node:timers';
import console from 'node:console';
import { createApp } from '../../../src/app.js';
import { open } from '../cdp.mjs';

const app = createApp({ log: () => {} });
let count = 201, synthetic = true, signedIn = false, logoutStatus = 204;
const requests = [];
const id = '10000000-0000-4000-8000-000000000001';
const field = { id: '20000000-0000-4000-8000-000000000001', name: 'Thửa mẫu 1 ha', locality: 'Xã kiểm thử', areaM2: 10000 };
const user = { id, name: 'Nông dân kiểm thử', roles: ['farmer'] };
const serviceIdAt = (i) => (i === 0 ? id : `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
const item = (i) => ({ id: serviceIdAt(i), name: `Dịch vụ ${i}`, machineType: i === 200 ? 'harvester' : 'tractor', pricePerHaVnd: String(100000 + i), dataLabel: synthetic && i === 200 ? 'synthetic' : 'real-labelled' });
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1');
  const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (path.pathname === '/api/me') return json(signedIn ? 200 : 401, signedIn ? { user } : { error: { code: 'UNAUTHORIZED' } });
  if (path.pathname === '/api/auth/login') { signedIn = true; return json(200, { user, expiresAt: new Date(Date.now() + 3600000).toISOString() }); }
  if (path.pathname === '/api/auth/logout') return setTimeout(() => {
    if (logoutStatus !== 503) signedIn = false;
    if (logoutStatus === 204) res.writeHead(204).end();
    else json(logoutStatus, { error: { code: logoutStatus === 503 ? 'DB_UNAVAILABLE' : 'UNAUTHORIZED' } });
  }, 700);
  if (path.pathname === '/api/fields') return json(200, { items: [field], limit: 100, offset: 0 });
  if (path.pathname === '/api/services') {
    requests.push(Number(path.searchParams.get('offset')));
    const offset = Number(path.searchParams.get('offset'));
    return json(200, { items: Array.from({ length: Math.max(0, Math.min(100, count - offset)) }, (_, i) => item(offset + i)), limit: 100, offset });
  }
  const serviceMatch = /^\/api\/services\/([0-9a-f-]+)$/i.exec(path.pathname);
  if (serviceMatch) {
    const reqId = serviceMatch[1].toLowerCase();
    const idx = Number(reqId.slice(-12)) - 1;
    if (reqId.startsWith('10000000-0000-4000-8000-') && Number.isInteger(idx) && idx >= 0 && idx < count) {
      return json(200, { service: item(idx) });
    }
    return json(404, { error: { code: 'NOT_FOUND' } });
  }
  if (path.pathname.startsWith('/api/')) return json(200, { items: [], unreadCount: 0 });
  app(req, res);
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const b = await open({ width: 390, height: 844, mobile: true });
try {
  await b.go(`${origin}/v2/#/chung/C-05?xem=so-sanh-htx`);
  await b.waitFor("document.querySelector('.catalog-count')");
  assert.deepEqual(requests, [0, 100, 200], 'catalog must exhaust API pages');
  await b.waitText('Tổng cộng 201 dịch vụ');
  await b.fill('[name=catalog-search]', 'may gat');
  assert.equal(await b.ev("document.querySelectorAll('a.item').length"), 1, 'machine label on last page not searchable');
  assert.equal(await b.ev("!!document.querySelector('.coop-compare')"), true, 'synthetic on last page missed');
  for (const width of [320, 390]) {
    await b.viewport(width, 844, true);
    const ax = await b.send('Accessibility.getFullAXTree');
    assert.equal(ax.result.nodes.filter(n => !n.ignored && n.role?.value === 'columnheader').length, 4, `${width}px column headers lost`);
  }
  count = 501; requests.length = 0;
  await b.go(`${origin}/v2/#/chung/C-05`);
  await b.waitText('Đã tải 500 dịch vụ (còn thêm) · Đang hiển thị 500');
  assert.deepEqual(requests, [0, 100, 200, 300, 400], 'five-page safety cap');
  for (const size of [2, 0]) {
    count = size; synthetic = false;
    await b.go(`${origin}/v2/#/chung/C-05?xem=so-sanh-htx`);
    await b.waitText('Chưa có bảng so sánh HTX minh họa cho danh mục hiện tại.');
    assert.equal(await b.ev("!!document.querySelector('.coop-compare')"), false);
  }
  count = 2;
  await b.go(`${origin}/v2/#/chung/C-01?tiep=${encodeURIComponent(`/chung/C-06?id=${id}`)}`);
  await b.waitFor("document.querySelector('[name=email]')");
  await b.fill('[name=email]', 'farmer@example.test');
  await b.fill('[name=password]', 'FixturePass123');
  await b.click('button[type=submit]');
  await b.waitText('Đặt dịch vụ này');
  assert.match(await b.ev("document.querySelector('#toasts').innerText"), /Đăng nhập thành công/);
  // Force toast fresh after first destination, so the age rule alone cannot hide this regression.
  await b.ev("document.querySelector('.toast').dataset.createdAt=String(Date.now());document.querySelector('#main a.btn--primary').click()");
  await b.waitFor("location.hash.includes('/F-05')");
  assert.equal(await b.ev("document.querySelector('#toasts').innerText"), '');
  await b.hash('#/chung/C-05');
  await b.waitFor("document.querySelector('.catalog-count')");
  // Fresh action confirmation survives one route, old toast does not.
  await b.ev(`(async()=>{const {ui}=await import('/v2/kit/ui.js');ui.toast('Vừa lưu thửa');location.hash='#/chung/C-06?id=${id}';})()`);
  await b.waitText('Đơn giá');
  assert.match(await b.ev("document.querySelector('#toasts').innerText"), /Vừa lưu thửa/);
  await b.sleep(320);
  await b.hash('#/chung/C-05');
  await b.waitFor("document.querySelector('.catalog-count')");
  assert.equal(await b.ev("document.querySelector('#toasts').innerText"), '');

  count = 101;
  requests.length = 0;
  const id101 = serviceIdAt(100);
  await b.hash('#/chung/C-05?refresh=101');
  await b.waitText('Tổng cộng 101 dịch vụ');
  await b.click(`a[href="#/chung/C-06?id=${id101}"]`);
  await b.waitText('Đặt dịch vụ này');
  assert.ok((await b.ev("document.querySelector('#main').innerText")).includes('Dịch vụ 100'));
  assert.ok((await b.ev("document.querySelector('#main').innerText")).includes('100.100 đ/ha'));
  await b.click('#main a.btn--primary');
  await b.waitFor("!!document.querySelector('#farmer-booking-form')");
  assert.equal(await b.ev("document.querySelector('input[name=serviceId]:checked')?.value || ''"), id101, 'F-05 fell back away from page-2 service #101');
  assert.match(await b.ev("document.querySelector('.booking-unit-price')?.textContent || ''"), /100\.100 đ\/ha/);
  assert.equal(await b.ev("document.querySelector('.farmer-area.num')?.textContent.trim() || ''"), '100.100 đ');
  await b.click('button[form="farmer-booking-form"]');
  await b.waitFor("location.hash.startsWith('#/nong-dan/F-06')");
  await b.waitText('Tổng tạm tính');
  assert.ok((await b.ev('location.hash')).includes(`service=${id101}`), 'F-06 dropped service #101');
  assert.ok((await b.ev("document.querySelector('#main').innerText")).includes('Dịch vụ 100'));
  assert.ok((await b.ev("document.querySelector('#main').innerText")).includes('100.100 đ'));

  for (const badService of ['10000000-0000-4000-8000-999999999999', 'khong-hop-le', '', '%20%20', 'a'.repeat(201)]) {
    await b.hash(`#/nong-dan/F-05?service=${badService}`);
    await b.waitText('Dịch vụ bạn vừa chọn không còn khả dụng. Hãy chọn một dịch vụ khác bên dưới.');
    assert.equal(await b.ev("document.querySelector('input[name=serviceId]:checked')"), null, 'unavailable service must not silently select service #1');
    await b.click('button[form="farmer-booking-form"]');
    await b.waitText('Chọn dịch vụ.');
    assert.ok((await b.ev('location.hash')).startsWith('#/nong-dan/F-05'), 'invalid service allowed navigation to F-06');
  }

  count = 505;
  const id505 = serviceIdAt(504);
  await b.hash(`#/nong-dan/F-05?service=${id505}`);
  await b.waitFor(`document.querySelector('input[name=serviceId]:checked')?.value === ${JSON.stringify(id505)}`);
  assert.match(await b.ev("document.querySelector('.booking-unit-price')?.textContent || ''"), /100\.504 đ\/ha/);

  count = 2;
  await b.hash('#/chung/C-05');
  await b.waitFor("document.querySelector('.catalog-count')");
  for (const status of [503, 204]) {
    logoutStatus = status;
    await b.ev("(async()=>{const {ui}=await import('/v2/kit/ui.js');ui.toast('Đăng nhập thành công');})()");
    await b.click('#shell-logout-btn');
    assert.equal(await b.ev("document.querySelector('#shell-logout-btn').disabled && document.querySelector('#shell-logout-btn').getAttribute('aria-busy')==='true'"), true, 'logout not visibly busy');
    if (status === 503) {
      await b.waitFor("document.querySelector('#shell-logout-btn')?.disabled===false");
      assert.equal(await b.ev("document.querySelector('#shell-logout-btn').hasAttribute('aria-busy')"), false);
    } else {
      await b.waitFor("document.querySelector('.auth-form--login')");
      assert.equal(await b.ev("document.querySelector('#toasts').innerText"), '', 'logout retained stale success');
    }
  }
  assert.deepEqual(b.errors, []);
  console.log('PASS audit regressions: pagination, cap, search, empty comparison, mobile AX, toast lifecycle, busy logout');
} finally {
  await b.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
