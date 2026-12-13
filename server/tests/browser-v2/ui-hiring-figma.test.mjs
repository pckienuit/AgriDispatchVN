// Mounted UI against disposable PostgreSQL 17. Synthetic fixtures (including an already expired listing) use real APIs.
// HIRING_R4_TEST_CSS=1 loads the proposed stylesheet in Chromium before parent integrates the HTML link.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { createDisposableDatabase, parseDisposableRoot } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';
import { open } from './cdp.mjs';

const root = parseDisposableRoot(process.env.TEST_DATABASE_URL);
assert.equal(root.hostname, '127.0.0.1');
const shots = process.env.HIRING_R4_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const db = await createDisposableDatabase(root.href);
const pool = createPool(db.url);
const servers = [];
let webhook;
let browser;
const password = `Test!${randomUUID()}`;
const token = randomUUID();
const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
};
const instant = (day, hour) => {
  const date = new Date(Date.now() + day * 864e5);
  date.setUTCHours(hour, 0, 0, 0);
  return date.toISOString();
};
const futureDay = new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10);
const activeTitle = 'Tuyển 2 thợ lái máy gặt vụ Đông Xuân (mô phỏng)';
const fixtures = {
  title: activeTitle, locality: 'Thoại Sơn, An Giang', capacity: 2, startAt: instant(3, 0), endAt: instant(5, 10),
  wageType: 'PER_HA', wageAmountVnd: 1450000, machineType: 'harvester', requiredSkills: ['vận hành DC-70', 'sửa cầu'],
  taskSummary: 'Gặt 1,2 ha lúa OM5451, ruộng khô, có bờ bao', experienceRequirement: 'Tối thiểu 2 vụ gặt lúa',
  payDueAt: instant(11, 10), lodgingResponsibility: 'Bên tuyển hỗ trợ chỗ ở tại xã', travelResponsibility: 'Thợ tự túc đi lại trong bán kính 10 km',
};
const ev = (expr) => browser.ev(expr);
const wait = (expr) => browser.waitFor(expr, 12000);
const full = async (name, selector) => {
  if (!shots) return;
  await ev('document.fonts.ready.then(() => scrollTo(0, 0))');
  const clip = await ev(selector
    ? `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1}; })()`
    : '({ x:0, y:0, width:innerWidth, height:document.documentElement.scrollHeight, scale:1 })');
  const result = await browser.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
  await writeFile(join(shots, `${name}.png`), Buffer.from(result.result.data, 'base64'));
};
const evidence = (name, value) => console.log(name, JSON.stringify(value));
const key = async (keyValue, code) => {
  const params = { key: keyValue, code: keyValue, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
  await browser.send('Input.dispatchKeyEvent', { ...params, type: keyValue === 'Tab' ? 'rawKeyDown' : 'keyDown', ...(keyValue === 'Enter' ? { text: '\r' } : {}) });
  await browser.send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
};
async function assertMobileSubmitReachable(selector, atEnd = false) {
  const result = await ev(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (${atEnd}) scrollTo(0, document.documentElement.scrollHeight);
    else button.scrollIntoView({ block:'center' });
    const b = button.getBoundingClientRect(), bar = document.querySelector('.tabbar--narrow').getBoundingClientRect();
    return { clear: b.top >= 0 && b.bottom <= bar.top, hit: button.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)) };
  })()`);
  assert.deepEqual(result, { clear:true, hit:true });
}

try {
  assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^17\./);
  await migrate(pool);
  webhook = await startOtpWebhook();
  const account = await listen(createAccountApp({ pool, internalServiceToken: token, otpEnv: webhook.otpEnv }));
  const origin = await listen(createApp({ pool, accountServiceUrl: account, internalServiceToken: token }));
  const actor = (role, n) => createVerifiedSession(account, {
    pool, roles: [role], webhook, ...syntheticIdentity(n, { prefix: 'hiring-r4' }),
    name: `Mô phỏng ${role} ${n}`, password,
  });
  const coop = await actor('coop', 1);
  const lead = await actor('operator', 2);
  const offered = await actor('operator', 3);
  const applied = await actor('operator', 4);
  const withdrawn = await actor('operator', 5);
  const api = async (who, path, body, status) => {
    const res = await fetch(`${origin}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await res.json();
    assert.ok(status ? res.status === status : res.ok, `${path}: ${res.status} ${JSON.stringify(result.error || {})}`);
    return result;
  };
  const { job: expired } = await api(coop, 'jobs', { ...fixtures,
    title: 'Tuyển 1 thợ lái máy kéo vụ Đông Xuân (mô phỏng)', locality: 'Tri Tôn, An Giang',
    capacity: 1, startAt: instant(-8, 0), endAt: instant(-6, 10), payDueAt: instant(-3, 10),
    machineType: 'tractor', wageType: 'PER_SHIFT', wageAmountVnd: 450000, shiftHours: 8,
    taskSummary: 'Làm đất 0,8 ha sau thu hoạch', experienceRequirement: 'Tối thiểu 1 vụ làm đất',
    lodgingResponsibility: 'Thợ tự túc chỗ ở', travelResponsibility: 'Bên tuyển hỗ trợ xe đưa đón', requiredSkills: ['vận hành máy kéo', 'lái cơ bản'],
  });
  assert.equal(expired.expired, true);
  const { job } = await api(coop, 'jobs', fixtures);
  const apply = async (who, note = '') => (await api(who, `jobs/${job.id}/applications`, note ? { note } : {})).application;
  const makeOffer = async (application) => (await api(coop, `applications/${application.id}/offers`, {})).offer;
  const withdrawnApp = await apply(withdrawn);
  await api(withdrawn, `applications/${withdrawnApp.id}/withdraw`, {});
  const appliedApp = await apply(applied);
  await makeOffer(await apply(offered, 'Đã gặt ruộng khô có bờ bao'));
  const offer = await makeOffer(await apply(lead, 'Ở Thoại Sơn, đã chạy DC-70 3 vụ'));
  await api(lead, `offers/${offer.id}/accept`, {});
  await api(coop, `offers/${offer.id}/work/start`, {});
  const started = (await api(lead, `offers/${offer.id}/work/start`, {})).offer;
  assert.ok(started.work.startedAt);
  assert.equal(started.terms.effective, true);
  assert.equal((await api(coop, 'dispatch/operators', undefined, 403)).error.code, 'FORBIDDEN');

  browser = await open({ width: 1440, height: 900, mobile: false, deadline: performance.now() + 20000 });
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await browser.send('Emulation.setLocaleOverride', { locale: 'vi-VN' });
  // Compare a 1440 px canvas like the Figma export; re-enable classic scrollbar before responsive traversal.
  await browser.send('Emulation.setScrollbarsHidden', { hidden: true });
  if (process.env.HIRING_R4_TEST_CSS === '1') {
    await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `document.addEventListener('DOMContentLoaded', () => {
      if (document.querySelector('link[href="css/hiring-figma.css"]')) return;
      const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = '/v2/css/hiring-figma.css'; document.head.append(link);
    }, { once:true });` });
  }
  await browser.go(`${origin}/v2/`);
  await wait('[...document.styleSheets].some(s => s.href?.endsWith("/css/hiring-figma.css"))');
  await wait('!!document.querySelector("input[name=email]")');
  await browser.fill('input[name=email]', coop.email);
  await browser.fill('input[name=password]', password);
  await browser.click('form button[type=submit]');
  await wait('location.hash.startsWith("#/htx/")');
  await wait('![...document.querySelectorAll(".toasts")].some(el=>el.innerText.includes("Đăng nhập thành công"))');
  await browser.hash('#/htx/H-10');
  await wait('!!document.querySelector("form textarea[name=taskSummary]")');
  const h10Geometry = await ev(`(() => {
    const rail = document.querySelector('main .provider-split,.hiring-rails'), rows = rail.querySelectorAll('.list > li');
    const [first, next] = rows, r = e => e.getBoundingClientRect(), s = e => getComputedStyle(e);
    const footer = document.querySelector('main footer');
    return { width: innerWidth, rail: s(rail).gridTemplateColumns, gap: s(rail).columnGap, x:r(rail).x, footer: footer && r(footer).top >= r(rail).bottom,
      separator:[r(next).top-r(first).bottom,s(next).borderTopWidth,r(next.querySelector('.hiring-record-head')).top-r(next).top-1],
      fields: document.querySelector('.hiring-create').querySelectorAll('input,select,textarea').length,
      focused:document.activeElement===document.querySelector('main h1'), layout: document.documentElement.scrollWidth };
  })()`);
  evidence('H10 geometry', h10Geometry);
  await full('h10-1440');
  await browser.hash(`#/htx/H-11?id=${job.id}`);
  await wait('!!document.querySelector("details summary")');
  await full('h11-closed-1440');
  await browser.click('details summary');
  await wait('!!document.querySelector("details[open] textarea[name=taskSummary]")');
  const amendWidth = await ev("document.querySelector('details[open] form').getBoundingClientRect().width");
  evidence('H11 amendment width', amendWidth);
  await full('h11-open-1440');
  await full('h11-form-1440', 'details[open] form');
  assert.deepEqual(h10Geometry, { width:1440, rail:'892px 380px', gap:'36px', x:66, footer:true, separator:[12,'1px',12], fields:15, focused:true, layout:1440 });
  assert.equal(amendWidth, 602, 'H11 r4 form width');

  const h11Metrics = await ev(`(() => {
    const q = s => document.querySelector(s), r = e => e.getBoundingClientRect(), s = e => getComputedStyle(e);
    const list = q('.hiring-applications');
    const rows = [...list.querySelectorAll(':scope > li')];
    const form = q('details[open] form'), task = q('details[open] textarea[name=taskSummary]'), submit = form.querySelector('button[type=submit]');
    return { count:rows.length, borderAfterFirst:rows.slice(1).map(row=>s(row).borderTopWidth),
      gaps:rows.slice(1).map((row,i)=>r(row).y-r(rows[i]).bottom), insets:rows.slice(1).map(row=>s(row).paddingTop),
      heading:list.previousElementSibling.textContent, headingMargin:s(list.closest('section')).marginTop,
      fields:[...form.querySelectorAll('input,textarea,select')].map(e=>e.name), task:r(task).height,
      labelGap:r(task).top-r(task.labels[0]).bottom, submit:r(submit).height, primary:submit.classList.contains('btn--primary'),
      method:form.querySelector('.hiring-pay-mode').innerText.replace(/\\s+/g,' '), deadline:form.elements.payDueAtLocal.value,
      required:[...form.querySelectorAll(':required')].length, methodEditable:!!form.querySelector('.hiring-pay-mode :is(input,select,button)'),
      hints:[...form.querySelectorAll('[aria-describedby]')].every(e=>document.getElementById(e.getAttribute('aria-describedby')))
    }; })()`);
  evidence('H11 metrics', h11Metrics);
  assert.deepEqual(h11Metrics, { count:4,borderAfterFirst:['1px','1px','1px'], gaps:[14,14,14], insets:['12px','12px','12px'],
    heading:'Ứng viên (4)', headingMargin:'22px', fields:['taskSummary','experienceRequirement','wageAmountVnd','payDueAtLocal','lodgingResponsibility','travelResponsibility'],
    task:84, labelGap:6, submit:44, primary:true, method:'Hình thức trả công: Theo ha Không đổi trong lần sửa này.', deadline:'', required:6, methodEditable:false, hints:true });
  assert.match(await ev('document.querySelector(".hiring-applications").innerText'), /Đã nhận việc[\s\S]+Đã gửi đề nghị[\s\S]+Chờ chọn[\s\S]+Thợ rút đơn/);
  assert.ok((await ev('document.querySelector(".hiring-applications").innerText')).includes(lead.id));
  await browser.send('Emulation.setScrollbarsHidden', { hidden: false });
  for (const [width,height,mobile] of [[390,844,true],[900,900,false]]) {
    await browser.viewport(width,height,mobile);
    const overflow = await ev('document.documentElement.scrollWidth > document.documentElement.clientWidth');
    assert.equal(overflow, false, `${width} H11 no overflow`);
    assert.ok(await ev('document.querySelector("details[open] form").getBoundingClientRect().width <= document.querySelector("details[open]").clientWidth'));
    if (mobile) {
      await full('h11-open-390');
      await assertMobileSubmitReachable('.hiring-amend-form button[type=submit]');
      await ev('document.querySelector("details summary").focus()');
      assert.equal(await ev('document.activeElement.tagName'), 'SUMMARY');
      await key('Enter',13);
      await wait('!document.querySelector("details").open');
      await full('h11-closed-390');
      await key('Enter',13);
      await wait('document.querySelector("details").open');
      await key('Tab',9);
      await wait('document.activeElement.name === "taskSummary"');
    }
    await browser.hash('#/htx/H-10');
    await wait('!!document.querySelector(".hiring-rails")');
    assert.equal(await ev('document.documentElement.scrollWidth > document.documentElement.clientWidth'), false);
    assert.equal((await ev('getComputedStyle(document.querySelector(".hiring-rails")).gridTemplateColumns')).split(' ').length, 1);
    if (mobile) {
      await full('h10-390');
      await assertMobileSubmitReachable('.hiring-create button[type=submit]', true);
      if (shots) await browser.shot(join(shots, 'h10-end-scroll-390.png'));
    }
    await browser.hash(`#/htx/H-11?id=${job.id}`);
    await wait('!!document.querySelector("details summary")');
    await browser.click('details summary');
  }
  await browser.viewport(1440,900,false);
  await browser.click('details[open] button[type=submit]');
  await wait('!!document.querySelector("details[open] .msg--error:not([hidden])")');
  assert.match(await ev('document.activeElement.textContent'), /hạn trả công/i);
  assert.equal((await api(coop, `offers/${offer.id}`)).offer.termsVersion, 1);
  await browser.fill('details[open] textarea[name=taskSummary]', 'Điều khoản mô phỏng: gặt xong 1,5 ha');
  await browser.fill('details[open] input[name=payDueAtLocal]', `${futureDay}T17:00`);
  await browser.click('details[open] button[type=submit]');
  await wait('!document.querySelector("details summary") && document.body.innerText.includes("chờ thợ xác nhận")');
  let state = (await api(coop, `offers/${offer.id}`)).offer;
  assert.equal(state.termsEffectiveVersion, 1);
  assert.equal(state.termsVersion, 2);
  assert.deepEqual(state.terms.consentedBy, ['provider']);
  assert.equal(await ev('document.body.innerText.includes("Chưa bắt đầu công việc được")'), false, 'pending after start is not a start block notice');
  assert.equal(await ev('!!document.querySelector("form textarea[name=note]")'), true);
  await api(lead, `offers/${offer.id}/terms/consent`, {});
  state = (await api(coop, `offers/${offer.id}`)).offer;
  assert.equal(state.termsEffectiveVersion, 2);
  assert.deepEqual(state.terms.consentedBy, ['operator','provider']);
  assert.equal(state.work.completedAt, null);
  assert.equal(state.work.payment, null);
  await browser.ev('location.reload()');
  await wait('document.body?.innerText.includes("Bản 2 · hai bên đã đồng ý")');
  await browser.clickText('Gửi đề nghị nhận việc', 'button');
  await browser.click('[role=dialog] .btn--primary');
  await wait('document.body.innerText.includes("Đã gửi đề nghị nhận việc")');
  const sent = (await api(coop, `jobs/${job.id}/applications`)).items.find(row => row.id === appliedApp.id);
  assert.equal(sent.activeOffer.status, 'OFFERED');
  await browser.fill('.hiring-completion textarea[name=note]', 'Hoàn thành trong ca kiểm mô phỏng');
  await browser.click('.hiring-completion button[type=submit]');
  await wait('document.body.innerText.includes("Bạn đã xác nhận, chờ thợ")');
  state = (await api(coop, `offers/${offer.id}`)).offer;
  assert.ok(state.work.providerCompletedAt);
  assert.equal(state.work.completedAt, null);
  assert.equal(await ev('!!document.querySelector("input[name=amountVnd], select[name=rating]")'), false);
  await api(lead, `offers/${offer.id}/work/complete`, {});
  await browser.ev('location.reload()');
  await wait('!!document.querySelector("select[name=rating]")');
  assert.equal((await api(coop, `offers/${offer.id}`)).offer.work.payment, null);
  await browser.click('form:has(select[name=rating]) button[type=submit]');
  await wait('document.body.innerText.includes("Bạn đã đánh giá 5/5")');
  const reviews = (await api(coop, `offers/${offer.id}/reviews`)).items;
  assert.equal(reviews[0].authorParty, 'provider');
  assert.equal(reviews[0].rating, 5);
  await browser.fill('input[name=amountVnd]', '1450000');
  await browser.click('form:has(input[name=amountVnd]) button[type=submit]');
  await wait('document.body.innerText.includes("Đã báo chuyển 1.450.000 đ, chờ thợ xác nhận")');
  assert.equal((await api(coop, `offers/${offer.id}`)).offer.work.payment.confirmedAt, null);
  await api(lead, `offers/${offer.id}/pay/confirm`, {});
  await browser.ev('location.reload()');
  await wait('document.body?.innerText.includes("Thợ đã xác nhận nhận 1.450.000 đ")');
  evidence('H11 lifecycle', ['amend consent', 'send offer', 'one completion', 'both complete', 'review before receipt', 'report', 'acknowledge']);

  for (const [wageType, label, amount, shiftHours] of [['PER_SHIFT', 'Theo ca', 450000, 8], ['NEGOTIABLE', 'Thỏa thuận', null, null]]) {
    const day = wageType === 'PER_SHIFT' ? 8 : 13;
    const { job: extra } = await api(coop, 'jobs', { ...fixtures,
      title: `Kiểm điều khoản ${label} (mô phỏng)`, startAt: instant(day,0), endAt: instant(day,9), payDueAt: instant(day+2,10),
      wageType, wageAmountVnd: amount, shiftHours,
    });
    const { application } = await api(lead, `jobs/${extra.id}/applications`, {});
    const extraOffer = await makeOffer(application);
    await api(lead, `offers/${extraOffer.id}/accept`, {});
    await browser.hash(`#/htx/H-11?id=${extra.id}`);
    await wait('!!document.querySelector("details summary")');
    await browser.click('details summary');
    const values = await ev(`(() => { const f=document.querySelector('details[open] form');return [f.querySelector('.hiring-pay-mode strong').nextSibling.textContent,
      f.elements.wageAmountVnd.value,f.elements.wageAmountVnd.required,f.elements.shiftHours?.value ?? null,f.elements.payDueAtLocal.value];})()`);
    assert.deepEqual(values, [label, String(amount ?? ''), amount !== null, shiftHours === null ? null : String(shiftHours), '']);
    if (wageType === 'PER_SHIFT') {
      await browser.fill('details[open] input[name=payDueAtLocal]', `${futureDay}T17:00`);
      await browser.click('details[open] button[type=submit]');
      await wait('document.body.innerText.includes("Chưa thể xác nhận bắt đầu")');
      assert.equal(await ev('document.body.innerText.includes("Xác nhận bắt đầu công việc")'), false);
    }
  }
  evidence('H11 amendment alternatives', ['PER_SHIFT requires intake hours and preserves start block', 'NEGOTIABLE does not invent amount']);
  assert.deepEqual(browser.errors, []);
  console.log('PASS H10/H11 responsive layout, form, role, consent, work, wage and review');
} finally {
  await browser?.close();
  for (const server of servers.reverse()) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await webhook?.close();
  await pool.end();
  await db.drop();
}
