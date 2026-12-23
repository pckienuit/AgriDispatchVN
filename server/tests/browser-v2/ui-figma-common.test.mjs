// Figma parity smoke for approved common screens using same-origin real API + disposable PostgreSQL.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const shots = process.env.COMMON_FEEDBACK_SHOTS || await mkdtemp(join(tmpdir(), 'agri-feedback-shots-'));
const CUSTOMER = syntheticIdentity(41, { prefix: 'ui_c05_sample' });
const PROVIDER = syntheticIdentity(42, { prefix: 'ui_c05_real' });
const PASSWORD = CUSTOMER.password;
const REAL_NAME = 'Dịch vụ có giá thật kiểm thử giao diện';
const DESCRIPTION = 'Mô tả kiểm thử: diện tích tính sau nghiệm thu.';
const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(db.url);
const servers = [];
let browser;
let webhook;
let origin;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function check(name, detail = {}) { console.log('PASS', name, JSON.stringify(detail)); }

try {
  await migrate(pool);
  webhook = await startOtpWebhook();
  const secret = randomBytes(32).toString('base64url');
  const account = await listen(createAccountApp({ pool, internalServiceToken: secret, throttle: { loginIpMax: 1000 }, otpEnv: webhook.otpEnv }));
  const booking = await listen(createApp({ pool, accountServiceUrl: account.url, internalServiceToken: secret }));
  origin = booking.url;
  await seedCatalog(pool);
  const { token } = await createVerifiedSession(origin, { pool, roles: ['provider'], webhook, ...PROVIDER, password: PASSWORD, name: 'Chủ máy kiểm thử C-05' });
  const created = await fetch(`${origin}/api/services`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: REAL_NAME, unit: 'ha', pricePerHaVnd: '1500000', machineType: 'harvester', description: DESCRIPTION }),
  });
  assert.equal(created.status, 201, 'create API-labelled real service');
  const createdBody = await created.json();
  assert.equal(createdBody.service.dataLabel, 'real-labelled');

  for (const width of [390, 1440]) {
    browser = await open({ width, height: width === 390 ? 844 : 900, mobile: width === 390 });
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: width === 390 });
    await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    if (width === 1440) await browser.send('Emulation.setScrollbarsHidden', { hidden: true });

    await browser.go(`${origin}/v2/#/chung/C-05`);
    await browser.waitFor("document.querySelector('.service-catalog .list--grid')");
    const catalog = await browser.ev(`(()=>{
      const list=document.querySelector('.service-catalog .list--grid');
      return {cards:[...list.querySelectorAll(':scope > li > a.item--service')].map(a=>({title:a.querySelector('.item__title')?.textContent.trim(),href:a.getAttribute('href'),label:a.querySelector('.service-card__more')?.textContent.trim(),chip:a.querySelector('.badge')?.textContent.trim()})),note:document.querySelector('.catalog-sample')?.textContent.trim(),overflow:document.documentElement.scrollWidth>innerWidth};
    })()`);
    assert.ok(catalog.cards.length >= 4);
    assert.ok(catalog.cards.every((card) => card.label.includes('Xem chi tiết dịch vụ') && card.href.startsWith('#/chung/C-06?id=')));
    assert.ok(catalog.cards.some((card) => card.chip === 'Giá mô phỏng'));
    assert.ok(catalog.cards.some((card) => card.title === REAL_NAME && card.chip === 'Giá thật'));
    assert.equal(catalog.note, 'Chỉ các thẻ có nhãn Giá mô phỏng mới dùng dữ liệu mẫu.');
    assert.ok(!catalog.overflow);
    assert.match(await browser.ev("document.querySelector('.catalog-count').textContent"), /Tổng cộng 4 dịch vụ · Đang hiển thị 4 \/ 4/);
    assert.equal(await browser.ev("document.querySelectorAll('.coop-table tbody tr').length"), 4);
    for (const theme of ['light', 'dark']) {
      await browser.ev(`document.documentElement.setAttribute('data-theme','${theme}')`);
      const priceContrast = await browser.ev(`(()=>{const e=document.querySelector('.coop-table .price-highlight'),s=getComputedStyle(e),p=x=>x.match(/[\\d.]+/g).slice(0,3).map(Number),l=x=>x.map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);const a=l(p(s.color)),b=l(p(s.backgroundColor));return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)})()`);
      assert.ok(priceContrast >= 7, `price contrast ${theme}: ${priceContrast}`);
    }
    await browser.ev("document.documentElement.setAttribute('data-theme','light')");
    assert.ok(await browser.ev("document.querySelector('.coop-compare').textContent.includes('Dữ liệu minh họa · Giá tham chiếu mô phỏng')"));
    await browser.fill('input[name=catalog-search]', 'may gat');
    assert.equal(await browser.ev("document.querySelectorAll('.list--grid .item--service').length"), 2, 'name and machine label both match harvester services');
    assert.equal(await browser.ev("document.activeElement.name"), 'catalog-search');
    await browser.fill('input[name=catalog-search]', 'khong co ket qua');
    assert.equal(await browser.ev("document.querySelector('.catalog-empty').hidden"), false);
    await browser.click('.catalog-filters > button');
    assert.equal(await browser.ev("document.activeElement.name"), 'catalog-search');
    await browser.fill('input[name=compare-area]', '2');
    const normalTotal=await browser.ev("document.querySelector('.coop-table tbody tr td:last-child strong').textContent");
    await browser.fill('select[name=compare-condition]', 'mud');
    assert.notEqual(await browser.ev("document.querySelector('.coop-table tbody tr td:last-child strong').textContent"), normalTotal);
    assert.equal(await browser.ev("document.querySelectorAll('.coop-best').length>0"), true);
    await browser.fill('input[name=compare-area]', '-1');
    assert.equal(await browser.ev("document.querySelector('input[name=compare-area]').getAttribute('aria-invalid')"), 'true');
    await browser.fill('input[name=compare-area]', '1');
    if (width === 390) {
      await browser.viewport(559, 844, true);
      await browser.ev("document.querySelector('.topbar .brand').focus()");
      for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      assert.equal(await browser.ev("(window.catalogLogin = document.querySelector('.catalog-header-login')) === document.activeElement && catalogLogin.matches(':focus-visible')"), true);
      for (const w of [560, 559]) {
        await browser.viewport(w, 844, true);
        assert.equal(await browser.ev("catalogLogin.isConnected && catalogLogin === document.activeElement && catalogLogin.matches(':focus-visible') && catalogLogin.checkVisibility()"), true, `same catalog login keeps focus at ${w}px`);
      }
      await browser.viewport(390, 844, true);
    }
    const catalogFrame = await browser.ev(`(()=>{
      const q=s=>document.querySelector(s), rect=e=>e.getBoundingClientRect();
      const login = q('.catalog-header-login'), box = rect(q('.catalog-sample'));
      const cards = [...document.querySelectorAll('.item--service')].map(rect);
      const ctas = [...document.querySelectorAll('#main a.btn')].map(rect);
      return { login: login?.checkVisibility() ? [login.hash, login.offsetHeight] : null,
        aligned: cards.every(r => r.x === box.x && r.width === box.width), gap: cards[1].top - cards[0].bottom,
        actionRow: q('.service-card__more').offsetHeight, rail:[box.x,box.width],
        columns:cards.slice(0,3).map(r=>[r.x,r.y-cards[0].y,r.width]),
        ctas:ctas.map(r=>[r.y-ctas[0].y,r.width,r.height]), footer:q('footer')?.innerText };
    })()`);
    assert.deepEqual(catalogFrame.login, ['#/chung/C-01', 44]);
    if (width === 390) {
      assert.ok(catalogFrame.aligned && catalogFrame.gap === 10 && catalogFrame.actionRow >= 44, JSON.stringify(catalogFrame));
    } else {
      assert.deepEqual(catalogFrame.rail, [120, 1200]);
      assert.deepEqual(catalogFrame.columns, [[120, 0, 384], [528, 0, 384], [936, 0, 384]]);
      assert.deepEqual(catalogFrame.ctas, [[0, 166, 52], [0, 172, 52]]);
      assert.equal(catalogFrame.footer, 'AgriDispatch VN', 'mixed catalog footer does not label real service as sample');
    }
    check(`C-05 layout and header focus ${width}`, catalogFrame);
    const edgeClick = await browser.ev(`(()=>new Promise(resolve=>{
      const card=[...document.querySelectorAll('.service-catalog .list--grid > li > a.item--service')].find(a=>a.querySelector('.item__title')?.textContent.trim()===${JSON.stringify(REAL_NAME)});
      card.scrollIntoView({block:'center'});
      const r=card.getBoundingClientRect(), p={x:r.right-14,y:r.bottom-14}, target=document.elementFromPoint(p.x,p.y);
      if(!target||!card.contains(target)){resolve({ok:false,target:target?.className});return;}
      target.click();const start=Date.now();const poll=()=>location.hash.startsWith('#/chung/C-06?id=')?resolve({ok:true,hash:location.hash}):Date.now()-start>3000?resolve({ok:false,hash:location.hash}):requestAnimationFrame(poll);requestAnimationFrame(poll);
    }))()`);
    assert.ok(edgeClick.ok, `whole-card edge click failed: ${JSON.stringify(edgeClick)}`);
    await browser.waitFor("document.querySelector('.catalog-price')");
    const detail = await browser.ev(`(()=>({title:document.querySelector('.service-title')?.textContent.trim(),badge:document.querySelector('.service-title .badge')?.textContent.trim()||null,notice:document.querySelector('.catalog-sample')?.textContent.trim()||null,priceSource:document.querySelector('.catalog-price')?.innerText.trim(),actions:[...document.querySelectorAll('#main a.btn')].map(a=>({text:a.textContent.trim(),href:a.getAttribute('href')})),overflow:document.documentElement.scrollWidth>innerWidth}))()`);
    assert.equal(detail.title, REAL_NAME);
    assert.equal(detail.badge, null, 'real service has no synthetic service badge');
    assert.equal(await browser.ev("!!document.querySelector('a[href*=so-sanh-htx]#main') || !!document.querySelector('#main a[href*=so-sanh-htx]')"), false);
    assert.equal(detail.notice, null, 'real service has no synthetic-data notice');
    assert.ok(detail.priceSource.includes('Giá thật'));
    assert.ok(detail.actions.some((a) => a.href.includes('buoc=dang-ky')));
    assert.ok(!detail.overflow);
    const detailOrder = await browser.ev(`(()=>{
      const description=document.querySelector('.catalog-description'), price=document.querySelector('.catalog-price');
      return {description:description?.textContent, beforePrice:!!(description?.compareDocumentPosition(price)&Node.DOCUMENT_POSITION_FOLLOWING),
        abovePrice:description?.getBoundingClientRect().bottom<=price.getBoundingClientRect().top};
    })()`);
    assert.deepEqual(detailOrder, { description: DESCRIPTION, beforePrice: true, abovePrice: true });
    check(`C-05/C-06 real data ${width}`, { catalog, edgeClick, detail });

    await browser.go(`${origin}/v2/#/chung/C-06?id=00000000-0000-4000-8000-000000000103`);
    await browser.waitFor("document.querySelector('.catalog-price')");
    const synthetic = await browser.ev(`(()=>({title:document.querySelector('.service-title')?.textContent.trim(),badge:document.querySelector('.service-title .badge')?.textContent.trim()||null,notice:document.querySelector('.catalog-sample')?.textContent.trim()||null,chip:document.querySelector('.catalog-price .badge')?.textContent.trim(),actions:[...document.querySelectorAll('#main a.btn')].map(a=>({text:a.textContent.trim(),href:a.getAttribute('href')})),overflow:document.documentElement.scrollWidth>innerWidth}))()`);
    assert.equal(synthetic.badge, 'Dịch vụ mẫu');
    assert.equal(synthetic.notice, 'Đây là dịch vụ mẫu. Đơn giá chỉ dùng để minh họa.');
    assert.equal(synthetic.chip, 'Giá mô phỏng');
    assert.ok(synthetic.actions.some((a) => a.href.includes('buoc=dang-ky')));
    assert.ok(!synthetic.overflow);
    assert.equal(await browser.ev("document.querySelector('.catalog-description') === null"), true, 'no description placeholder when omitted by API');
    const detailFrame = await browser.ev(`(()=>{
      const back = document.querySelector('.mbar a'), title = document.querySelector('.mbar h1');
      const login = document.querySelector('.catalog-header-login');
      return { before: back.getBoundingClientRect().bottom <= title.getBoundingClientRect().top,
        back: [back.innerText.trim(), back.hash, back.offsetHeight],
        login: login?.checkVisibility() ? new URLSearchParams(login.hash.split('?')[1]).get('tiep') : null };
    })()`);
    assert.equal(detailFrame.before, true);
    assert.deepEqual(detailFrame.back, ['Quay lại danh mục dịch vụ', '#/chung/C-05', 44]);
    assert.equal(detailFrame.login, '/chung/C-06?id=00000000-0000-4000-8000-000000000103');
    if (width === 1440) {
      assert.deepEqual(await browser.ev(`(()=>{
        const q=s=>document.querySelector(s).getBoundingClientRect();
        const panel=q('.service-catalog > .card'), price=q('.catalog-price > div'), source=q('.catalog-price > div + div');
        return [panel.x,panel.width,price.top===source.top,source.x-price.x];
      })()`), [120, 1200, true, 296]);
    }
    const compareLink=await browser.ev("document.querySelector('#main a[href*=so-sanh-htx]').getAttribute('href')");
    assert.match(compareLink, /loai=drone/);
    await browser.hash(compareLink);
    await browser.waitFor("document.querySelector('.coop-compare')");
    await browser.sleep(500);
    assert.equal(await browser.ev("document.querySelectorAll('.list--grid .item--service').length"), 1);
    assert.equal(await browser.ev("document.querySelector('select[name=compare-type]').value"), 'drone');
    const compareScroll=await browser.ev("(()=>{const e=document.querySelector('#so-sanh-htx'),r=e.getBoundingClientRect();return {y:r.y,scrollY,overflow:document.documentElement.scrollWidth>innerWidth}})()");
    assert.ok(compareScroll.scrollY>0 && !compareScroll.overflow);
    await browser.shot(join(shots, `coop-compare-${width}.png`));
    await browser.ev("document.querySelector('.coop-table tbody tr:last-child td:last-child').scrollIntoView({block:'center',behavior:'instant'})");
    const finalPrice=await browser.ev("(()=>{const e=document.querySelector('.coop-table tbody tr:last-child td:last-child'),r=e.getBoundingClientRect(),bar=document.querySelector('.tabbar');return {top:r.top,bottom:r.bottom,limit:bar&&getComputedStyle(bar).position==='fixed'&&bar.getClientRects().length?bar.getBoundingClientRect().top:innerHeight};})()");
    assert.ok(finalPrice.top>=0 && finalPrice.bottom<=finalPrice.limit, `final comparison content covered: ${JSON.stringify(finalPrice)}`);
    check(`C-06 synthetic data ${width}`, synthetic);

    await browser.go(`${origin}/v2/#/chung/C-01`);
    await browser.waitFor("!!document.querySelector('.auth-panel input[name=email]')");
    const login = await browser.ev(`(()=>{
      const q=s=>document.querySelector(s), box=q('.auth-actions'), card=q('.auth-panel .card');
      const label=a=>[...a.querySelectorAll('.auth-desk-only,.auth-mob-only')].filter(e=>getComputedStyle(e).display!=='none').map(e=>e.textContent.trim()).join('')||a.textContent.trim();
      const links=[...box.querySelectorAll('a')];
      return {placeholder:q('input[name=email]').placeholder,order:[...box.children].map(e=>e.dataset.authPart),labels:links.map(label),targets:links.map(a=>a.getAttribute('href')),cardW:Math.round(card.getBoundingClientRect().width),cardH:Math.round(card.getBoundingClientRect().height),overflow:document.documentElement.scrollWidth>innerWidth,emailLabel:q('input[name=email]').closest('.field')?.innerText.trim(),passwordLabel:q('input[name=password]').closest('.field')?.innerText.trim()};
    })()`);
    assert.equal(login.placeholder, 'Ví dụ: nongdan@example.com');
    assert.deepEqual(login.order, ['divider','signup','legacy']);
    assert.deepEqual(login.labels, ['Đăng ký tài khoản mới','Chuyển đổi tài khoản cũ sang email']);
    assert.deepEqual(login.targets.map((href) => /buoc=dang-ky/.test(href)?'signup':/buoc=chuyen-doi/.test(href)?'legacy':/buoc=quen-mat-khau/.test(href)?'forgot':'bad'), ['signup','legacy']);
    assert.match(login.emailLabel,/Email/);
    assert.match(login.passwordLabel,/Mật khẩu/);
    assert.ok(!login.overflow && login.cardW >= 300 && login.cardH > 600);

    await browser.go(`${origin}/v2/#/chung/C-04?loai=khong-co-quyen`);
    await browser.waitText('Tài khoản chưa có quyền xem nội dung này');
    const denied = await browser.ev(`(()=>{const card=document.querySelector('#main .empty'), actions=[...document.querySelectorAll('.common-error-page__actions .btn')];return {title:document.querySelector('.mbar h1')?.textContent.trim(),icon:card?.querySelector(':scope > .ph')?.className,message:card?.querySelector('p')?.textContent.trim(),actions:actions.map(a=>({text:a.textContent.trim(),href:a.getAttribute('href'),target:a.dataset.commonErrorAction,block:a.classList.contains('btn--block'),height:Math.round(a.getBoundingClientRect().height)})),cardW:Math.round(card?.getBoundingClientRect().width||0),overflow:document.documentElement.scrollWidth>innerWidth};})()`);
    assert.equal(denied.title, 'Không mở được trang');
    assert.equal(denied.icon, 'ph ph-lock');
    assert.ok(denied.message.includes('Màn này thuộc vai trò khác'));
    assert.deepEqual(denied.actions.map((a) => [a.text,a.target,a.href,a.block]), [['Đăng nhập','login','#/chung/C-01',true]]);
    assert.ok(denied.actions[0].height >= 40 && !denied.overflow);
    check(`C-01/C-04 ${width}`, { login, denied });
    await browser.close();
    browser = null;
  }
} finally {
  if (browser) await browser.close();
  for (const server of servers) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  await webhook?.close();
  await pool.end();
  await db.drop();
}
