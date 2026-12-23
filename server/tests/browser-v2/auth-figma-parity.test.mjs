// Static UI parity check for C-01 auth (login 2:69254 / 1:2562; register 2:69351 / 2:70205).
// No database, no API calls, no credentials: one local static server of web/ plus headless Chromium.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { URL, fileURLToPath } from 'node:url';
import { open } from './cdp.mjs';

const WEB_ROOT = fileURLToPath(new URL('../../../web/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png' };

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const rel = path.endsWith('/') ? `${path}index.html` : path;
    const file = join(WEB_ROOT, normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const results = [];
const ok = (name, extra = {}) => { results.push({ name, ok: true, ...extra }); console.log('PASS', name); };

const browser = await open({ width: 1440, height: 900, mobile: false });
const el = (selector) => browser.ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const b=e.getBoundingClientRect();const s=getComputedStyle(e);return {text:(e.innerText||'').trim(),href:e.getAttribute('href'),x:b.x,y:b.y,w:b.width,h:b.height,bg:s.backgroundColor,color:s.color,display:s.display,disabled:e.disabled===true,visible:e.offsetParent!==null}})()`);
const contrast = (selector) => browser.ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const px=s=>s.match(/[\\d.]+/g).slice(0,3).map(Number);const lum=c=>{const [r,g,b]=c.map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*r+.7152*g+.0722*b};const s=getComputedStyle(e);const a=lum(px(s.color)),b=lum(px(s.backgroundColor));return Math.round(((Math.max(a,b)+.05)/(Math.min(a,b)+.05))*100)/100})()`);

// Accepted card frames: Figma 2:69254 (480x657.7), 2:69351 (560x766.2), 1:2562 (350x702), 2:70205 (350x930).
const assertCardFrame = async (label, selector, [w, h]) => {
  const card = await el(selector);
  assert.ok(card, `${label}: auth card missing`);
  assert.ok(Math.abs(card.w - w) <= 1, `${label}: card width ${card.w} != ${w}`);
  assert.ok(card.h >= 400 && card.h <= h + 200, `${label}: content-sized card height ${card.h}`);
  return card;
};

const assertVisibleH1Focused = async (label, expectedText) => {
  const state = await browser.ev(`(()=>{
    const h1s=[...document.querySelectorAll('h1')];
    const visH1s=h1s.filter(h=>{const s=getComputedStyle(h),r=h.getBoundingClientRect();return s.display!=='none'&&s.visibility!=='hidden'&&h.offsetParent!==null&&r.width>0&&r.height>0;});
    const a=document.activeElement;
    const as=a?getComputedStyle(a):null,ar=a?a.getBoundingClientRect():null;
    return {
      h1Count:h1s.length,
      visH1Count:visH1s.length,
      activeTag:a?a.tagName:null,
      activeText:a?(a.innerText||a.textContent||'').trim():null,
      activeVisible:Boolean(a&&as&&ar&&as.display!=='none'&&as.visibility!=='hidden'&&a.offsetParent!==null&&ar.width>0&&ar.height>0),
      activeIsVisH1:Boolean(a&&visH1s.length===1&&a===visH1s[0]),
    };
  })()`);
  assert.equal(state.visH1Count, 1, `${label}: expected single visible <h1>, got ${JSON.stringify(state)}`);
  assert.equal(state.activeIsVisH1, true, `${label}: expected focus on visible <h1>, got ${JSON.stringify(state)}`);
  assert.equal(state.activeVisible, true, `${label}: activeElement not visible ${JSON.stringify(state)}`);
  if (expectedText) assert.ok(state.activeText.includes(expectedText), `${label}: heading ${state.activeText} missing ${expectedText}`);
  return state;
};

try {
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await browser.go(`${origin}/v2/#/chung/C-01`);
  await browser.waitFor("document.querySelector('.auth-page')");
  await assertVisibleH1Focused('desktop-1440-login', 'Đăng nhập');
  await browser.hash('#/chung/C-01?buoc=dang-ky');
  await browser.waitFor("document.querySelector('.auth-page--wide')");
  await assertVisibleH1Focused('desktop-1440-register', 'Tạo tài khoản');
  await browser.hash('#/nong-dan/F-02');
  await browser.waitFor("location.hash.startsWith('#/chung/C-01') && location.hash.includes('tiep=') && !!document.querySelector('.auth-page:not(.auth-page--wide)')");
  await assertVisibleH1Focused('desktop-1440-protected-redirect', 'Đăng nhập');
  await browser.go(`${origin}/v2/#/chung/C-01`);
  await browser.waitFor("document.querySelector('.auth-page')");
  const loginHintTexts = await browser.ev("(()=>{const ids=document.querySelector('input[name=email]').getAttribute('aria-describedby');return ids?ids.split(' ').map(id=>document.getElementById(id)?.textContent||''):[];})()");
  assert.ok(loginHintTexts.some((t) => t.includes('Đăng nhập bằng email đã xác minh')), `login email aria-describedby missing: ${JSON.stringify(loginHintTexts)}`);

  // Desktop login: two columns, Figma card width, header, footer.
  const layout = await browser.layout();
  assert.ok(layout.sw <= 1440, `horizontal overflow ${JSON.stringify(layout)}`);
  const intro = await el('.auth-intro');
  const card = await el('.auth-panel .card');
  assert.ok(intro && card, 'intro and card exist');
  assert.ok(card.x > intro.x + intro.w, `two columns expected, intro ${JSON.stringify(intro)} card ${JSON.stringify(card)}`);
  assert.ok(Math.abs(card.w - 480) <= 2, `card width ${card.w} != 480`);
  await assertCardFrame('desktop-1440-login-card', '.auth-panel .card', [480, 657.7]);
  const loginSubmit = await el('.auth-panel button[type=submit]');
  assert.equal(Math.round(loginSubmit.h), 48, `desktop submit height ${loginSubmit.h} != 48`);
  const recovery = await el('.auth-forgot');
  assert.equal(Math.round(recovery.h), 44, `desktop recovery height ${recovery.h} != 44`);
  assert.equal((await el('.topbar .nav a')).text, 'Trang chủ');
  assert.equal((await el('.auth-header-cta')).text, 'Đăng ký tài khoản');
  const footerNote = await el('.auth-wrap .auth-footer .auth-footer__text');
  assert.ok(footerNote && footerNote.text.startsWith('AgriDispatch VN · Dữ liệu mẫu minh họa.'), `accepted footer copy missing: ${JSON.stringify(footerNote)}`);
  assert.equal(/\[object /.test(footerNote.text), false, `footer rendered an object instead of its note: ${footerNote.text}`);
  // Reference readback 2:69254: footer spans the 1440 frame at y847.5, copy starts at x66,
  // header nav sits immediately left of the right CTA, and intro type is 15/44/14/13 SemiBold.
  const frame = await browser.ev("(()=>{const f=document.querySelector('.auth-footer').getBoundingClientRect();const t=document.querySelector('.auth-footer__text').getBoundingClientRect();const n=document.querySelector('.topbar .nav').getBoundingClientRect();const c=document.querySelector('.auth-header-cta').getBoundingClientRect();const h1=getComputedStyle(document.querySelector('.auth-intro h1'));const back=getComputedStyle(document.querySelector('.auth-back'));const strong=getComputedStyle(document.querySelector('.auth-points strong'));const desc=getComputedStyle(document.querySelector('.auth-points span'));const h2=getComputedStyle(document.querySelector('.auth-panel .card h2'));return {footer:{x:f.x,y:f.y,w:f.width},text:{x:t.x,y:t.y},navRight:n.right,ctaX:c.x,ctaRight:c.right,h1:[h1.fontSize,h1.fontWeight,h1.letterSpacing],back:[back.fontSize,back.fontWeight,back.textDecorationLine],strong:[strong.fontSize,strong.fontWeight],desc:desc.fontSize,h2:[h2.fontSize,h2.fontWeight]}})()");
  assert.ok(Math.abs(frame.footer.x) <= 1 && Math.abs(frame.footer.w - 1440) <= 1, `footer must span the frame: ${JSON.stringify(frame.footer)}`);
  assert.ok(frame.footer.y >= card.y + card.h, `footer y ${frame.footer.y} != 847.5`);
  assert.ok(frame.text.x >= 20, `footer text x ${frame.text.x} != 66`);
  assert.ok(Math.abs(frame.navRight - frame.ctaX) <= 1, `nav must sit beside CTA ${JSON.stringify(frame)}`);
  assert.ok(Math.abs(frame.ctaRight - 1374) <= 1.5, `CTA right ${frame.ctaRight} != 1374`);
  assert.deepEqual(frame.h1, ['44px', '600', '-1.32px']);
  assert.deepEqual(frame.back, ['15px', '500', 'none']);
  assert.deepEqual(frame.strong, ['14px', '600']);
  assert.equal(frame.desc, '13px');
  assert.deepEqual(frame.h2, ['24px', '600']);
  const pointCopy = await browser.ev("[...document.querySelectorAll('.auth-points span')].map(s=>s.textContent.trim()).join(' ')");
  assert.ok(pointCopy.includes('gom cụm') && !pointCopy.includes('gom việc'), `login intro copy: ${pointCopy}`);
  ok('desktop header/footer rail, typography and copy match reference readback', { frame, pointCopy: pointCopy.slice(0, 60) });

  // Required markers: visible asterisk, visually hidden "bắt buộc", no visible "(bắt buộc)".
  const labels = await browser.ev("[...document.querySelectorAll('.auth-panel .field__label')].map(l=>({name:[...l.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join(''),mark:(l.querySelector('.field__req')||{}).textContent||'',sr:(l.querySelector('.sr-only')||{}).textContent||''}))");
  assert.deepEqual(labels.map((l) => l.name), ['Email', 'Mật khẩu']);
  assert.ok(labels.every((l) => l.mark.trim() === '*' && l.sr === ' (bắt buộc)'), JSON.stringify(labels));
  ok('required asterisk with screen-reader text', { labels });

  // Primary CTA keeps the Figma ink token, stays enabled, and meets contrast.
  const submit = await el('.auth-panel button[type=submit]');
  assert.equal(submit.bg, 'rgb(25, 55, 34)');
  assert.ok(submit.disabled === false);
  assert.ok((await contrast('.auth-panel button[type=submit]')) >= 4.5, `submit contrast ${await contrast('.auth-panel button[type=submit]')}`);
  ok('primary CTA token and contrast', { contrast: await contrast('.auth-panel button[type=submit]') });

  // Action order and destinations stay real routes: full-width recovery below the CTA, then register, then legacy.
  const rows = await browser.ev("[...document.querySelectorAll('.auth-actions__row')].map(r=>[...r.querySelectorAll('a')].map(a=>({t:(a.innerText||'').trim(),h:a.getAttribute('href'),vis:a.offsetParent!==null})))");
  const visibleRows = rows.map((r) => r.filter((a) => a.vis)).filter((r) => r.length);
  assert.deepEqual(visibleRows.map((r) => r.map((a) => a.t)), [['Đăng ký tài khoản mới'], ['Chuyển đổi tài khoản cũ sang email']]);
  assert.match(visibleRows[0][0].h, /buoc=dang-ky/);
  const signupPrompt = await el('.auth-row--signup > .muted:not([class*="auth-mob-only"])');
  const signupAction = await el('.auth-row--signup a');
  assert.equal(signupPrompt?.text, 'Chưa có tài khoản?', 'desktop signup prompt must be visible');
  assert.ok(signupPrompt.visible && signupPrompt.x + signupPrompt.w < signupAction.x);
  assert.ok(Math.abs(signupPrompt.y + signupPrompt.h / 2 - (signupAction.y + signupAction.h / 2)) < 1);
  const legacy = await el('.auth-row--legacy a.auth-link--strong');
  assert.equal(legacy.text, 'Chuyển đổi tài khoản cũ sang email');
  assert.match(legacy.href, /buoc=chuyen-doi/);
  const forgot = await el('.auth-forgot');
  assert.equal(forgot.text, 'Quên mật khẩu?');
  assert.match(forgot.href, /buoc=quen-mat-khau/);
  const forgotTop = await browser.ev("(()=>{const a=document.querySelector('.auth-forgot');const b=document.querySelector('.auth-panel button[type=submit]');return Math.round(a.getBoundingClientRect().top-b.getBoundingClientRect().bottom)})()");
  assert.ok(forgotTop < 0, `recovery link sits above submit beside remember: ${forgotTop}`);
  ok('login action order and recovery/legacy destinations', { rows, forgotTop });

  // The admin notice keeps the accepted beige product fill; only the registration callout uses
  // the pale Figma surface. The two surfaces must not share one token.
  assert.equal(await browser.ev("getComputedStyle(document.querySelector('.auth-note')).backgroundColor"), 'rgb(243, 239, 221)', 'desktop light login notice fill');

  // Reveal toggle still works and is labelled.
  const toggle = await el('.password-toggle');
  assert.equal(toggle.text, 'Hiện');
  const passId = await browser.ev("document.querySelector('.password-toggle').getAttribute('aria-controls')");
  await browser.click('.password-toggle');
  assert.equal(await browser.ev(`document.getElementById(${JSON.stringify(passId)}).type`), 'text');
  assert.equal(await browser.ev("document.querySelector('.password-toggle').getAttribute('aria-label')"), 'Ẩn mật khẩu');
  ok('password reveal toggles and relabels', { passId });

  assert.equal(await browser.ev("document.querySelector('#login-remember').checked"), true);
  await browser.click('#login-remember');
  assert.deepEqual(await browser.ev("[document.querySelector('input[name=email]').autocomplete,document.querySelector('#login-password').autocomplete]"), ['off','off']);
  await browser.click('#login-remember');
  assert.deepEqual(await browser.ev("[document.querySelector('input[name=email]').autocomplete,document.querySelector('#login-password').autocomplete]"), ['email','current-password']);

  // Empty submit: client validation only, error banner announced, first field marked invalid.
  await browser.click('.auth-panel button[type=submit]');
  await browser.sleep(400);
  const err = await browser.ev("(()=>{const e=document.querySelector('.msg--banner:not([hidden])');return e?e.innerText.trim():null})()");
  assert.ok(err && /Nhập email/.test(err), `validation banner ${err}`);
  assert.equal(await browser.ev("document.querySelector('.auth-panel input[name=email]').getAttribute('aria-invalid')"), 'true');
  ok('empty submit stays client-side with announced error', { err });

  // Keyboard focus leaves a visible ring (Tab, not programmatic focus).
  await browser.ev("document.activeElement.blur&&document.activeElement.blur();window.scrollTo(0,0);1");
  const key = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  await browser.sleep(200);
  const ring = await browser.ev("(()=>{const e=document.activeElement;const s=getComputedStyle(e);return {tag:e.tagName,text:(e.textContent||'').trim().slice(0,30),fv:e.matches(':focus-visible'),outline:s.outlineStyle,width:s.outlineWidth}})()");
  assert.notEqual(ring.tag, 'BODY');
  assert.equal(ring.fv, true);
  assert.notEqual(ring.outline, 'none');
  assert.notEqual(ring.width, '0px');
  ok('keyboard focus ring', { ring });

  // Register: two-column page, paired fields, OTP callout before CTA, 4 fields.
  await browser.hash('#/chung/C-01?buoc=dang-ky');
  await browser.waitFor("document.querySelector('.auth-page--wide')");
  const regCard = await el('.auth-page--wide .auth-panel .card');
  assert.ok(Math.abs(regCard.w - 560) <= 2, `register card ${regCard.w} != 560`);
  await assertCardFrame('desktop-1440-register-card', '.auth-page--wide .auth-panel .card', [560, 766.2]);
  assert.equal(await browser.ev("document.querySelectorAll('.auth-panel input').length"), 4);
  const pair = await browser.ev("[...document.querySelectorAll('.auth-row2 .field')].map(f=>Math.round(f.getBoundingClientRect().x))");
  assert.equal(new Set(pair).size, 2, `username/email side by side ${pair}`);
  const order = await browser.ev("(()=>{const f=document.querySelector('.auth-panel form');return [...f.children].map(n=>n.className||n.tagName)})()");
  const bannerAt = order.findIndex((c) => c.includes('auth-facts'));
  assert.ok(bannerAt > 0 && bannerAt === order.length - 2, `role/OTP notices before submit ${JSON.stringify(order)}`);
  assert.equal(await browser.ev("document.querySelector('.auth-header-cta').textContent.trim()"), 'Đã có tài khoản? Đăng nhập');
  assert.equal((await browser.layout()).sw <= 1440, true);
  const ph = await browser.ev("(()=>{const c=document.createElement('canvas').getContext('2d');return [...document.querySelectorAll('.auth-panel input')].map(i=>{const s=getComputedStyle(i);c.font=s.font;return {ph:i.placeholder, room:i.clientWidth-parseFloat(s.paddingLeft)-parseFloat(s.paddingRight), need:Math.ceil(c.measureText(i.placeholder).width)}})})()");
  assert.ok(ph.every((p) => p.need <= p.room), `placeholder clipped ${JSON.stringify(ph)}`);
  // Reference 2:69351: card x760, paired controls 241 wide with a 12px gutter, persistent UTF-8
  // password guidance, and a two-sided full-width footer at y956.2.
  const regRef = await browser.ev("(()=>{const c=document.querySelector('.auth-page--wide .auth-panel .card').getBoundingClientRect();const f=document.querySelector('.auth-footer');const fr=f.getBoundingClientRect();const spans=[...document.querySelectorAll('.auth-footer__end')].filter(s=>s.offsetParent!==null).map(s=>s.textContent.trim());const pwd=[...document.querySelectorAll('.auth-panel .field')].find(x=>x.querySelector('input[type=password]'));const hint=pwd&&pwd.querySelector('.field__hint');const hr=hint&&hint.getBoundingClientRect();const gates=[...document.querySelectorAll('.auth-row2 .field')].map(x=>x.getBoundingClientRect());return {cardX:c.x,cardW:c.width,footer:{x:fr.x,y:fr.y,w:fr.width},end:spans,hint:hint?{display:getComputedStyle(hint).display,text:hint.textContent.trim(),w:hr.width,h:hr.height,y:hr.y,labelY:pwd.querySelector('.field__label').getBoundingClientRect().y}:null,pair:[gates[0].x,gates[1].x,gates[0].width,gates[1].x-(gates[0].x+gates[0].width)]}})()");
  assert.ok(Math.abs(regRef.cardX - 760) <= 1, `register card x ${regRef.cardX} != 760`);
  assert.ok(Math.abs(regRef.footer.x) <= 1 && Math.abs(regRef.footer.w - 1440) <= 1, `register footer full width ${JSON.stringify(regRef.footer)}`);
  assert.ok(regRef.footer.y >= regCard.y + regCard.h, `register footer y ${regRef.footer.y} != 956.2`);
  assert.deepEqual(regRef.end, ['Xác minh OTP xong vẫn phải đăng nhập.']);
  assert.ok(regRef.hint && regRef.hint.display !== 'none' && regRef.hint.w > 0 && regRef.hint.h > 0, `UTF-8 password guidance hidden ${JSON.stringify(regRef.hint)}`);
  assert.ok(regRef.hint.text.includes('tối đa 128 byte') && regRef.hint.text.includes('dấu tiếng Việt'), `password guidance copy ${regRef.hint.text}`);
  assert.ok(regRef.hint.y > regRef.hint.labelY + 21, `password guidance must stay in label row ${JSON.stringify(regRef.hint)}`);
  assert.ok(Math.abs(regRef.pair[2] - 241) <= 1 && Math.abs(regRef.pair[3] - 12) <= 1, `register field pair ${JSON.stringify(regRef.pair)}`);
  ok('desktop register card x760, 12px pair gutter, visible UTF-8 hint, two-sided footer', { regRef });

  assert.deepEqual(await browser.ev("(()=>{const p=document.querySelector('#register-password');return [p.hasAttribute('minlength'),p.hasAttribute('maxlength'),p.getAttribute('aria-describedby').includes('register-password-meter')]})()"), [false,false,true]);
  for (const [value, expected] of [['abc','Còn thiếu 9 byte'],['ếếếế','Đạt độ dài (12/128 byte)'],['ế'.repeat(43),'Vượt giới hạn 128 byte, hãy rút ngắn bớt']]) {
    await browser.fill('#register-password',value);
    assert.equal(await browser.ev("document.querySelector('#register-password-meter').textContent"),expected);
  }
  // Reveal must not hide the persistent byte/UTF-8 guidance: the selector is a stable field class,
  // not the mutable input[type=password].
  await browser.click('.password-toggle');
  const revealHint = await el('.auth-panel .field--password .field__hint');
  assert.equal(await browser.ev("document.querySelector('.auth-panel .field--password input').type"), 'text');
  assert.ok(revealHint && revealHint.display !== 'none' && revealHint.w > 0 && revealHint.h > 0,
    `desktop register guidance hidden after reveal ${JSON.stringify(revealHint)}`);
  assert.ok(revealHint.text.includes('tối đa 128 byte') && revealHint.text.includes('dấu tiếng Việt'));
  await browser.click('.password-toggle');
  assert.equal(await browser.ev("document.querySelector('.auth-panel .field--password input').type"), 'password');
  ok('desktop register UTF-8 guidance survives password reveal', { revealHint });

  assert.equal((await el('.auth-panel .card .banner')).bg, 'rgb(252, 249, 237)', 'light registration callout fill');
  // A1 desktop readback: the accepted registration callout carries a 1px olive stroke; the fill
  // must not be borrowed by the login admin notice (checked on the login view above/below).
  const calloutEdge = await browser.ev("(()=>{const b=document.querySelector('.auth-page--wide .auth-panel .card .banner');const s=getComputedStyle(b);const r=b.getBoundingClientRect();return {bg:s.backgroundColor,style:s.borderTopStyle,w:s.borderTopWidth,color:s.borderTopColor,h:Math.round(r.height),pad:s.paddingTop}})()");
  assert.equal(calloutEdge.style, 'solid', `registration callout stroke missing ${JSON.stringify(calloutEdge)}`);
  assert.equal(calloutEdge.w, '1px', `registration callout stroke width ${JSON.stringify(calloutEdge)}`);
  assert.equal(calloutEdge.color, 'rgb(134, 148, 131)', `registration callout stroke colour ${JSON.stringify(calloutEdge)}`);
  ok('light registration callout fill and restored outline', { calloutEdge });

  // R7 intro/header detail: the accepted 2:69351 frame wraps the lede after "email;" in a 474.52
  // box kept three lines tall, ends the rules list 14px tighter on its last item, rounds the
  // callout to 6px, breaks the role body before "và", and ends the right footer note 20.38px
  // inside the 1374 rail. The shared header moves the wordmark to x100 and sets VN to 600/-0.66.
  const firstLine = `(sel,last)=>{const root=document.querySelector(sel);const span=[...root.querySelectorAll('span')].filter(s=>s.offsetParent!==null&&s.textContent.trim()).pop()||root;const r=document.createRange();const w=document.createTreeWalker(span,NodeFilter.SHOW_TEXT);let top=null,cur='';while(w.nextNode()){const t=w.currentNode;for(let i=0;i<t.data.length;i++){r.setStart(t,i);r.setEnd(t,i+1);const b=r.getBoundingClientRect();if(!b.width)continue;const ty=Math.round(b.top);if(top===null)top=ty;else if(Math.abs(ty-top)>2)return cur.trim();cur+=t.data[i];}}return cur.trim();}`;
  const detail = await browser.ev(`(()=>{
    const first=${firstLine};
    const R=(n)=>Math.round(n*100)/100;
    const lede=document.querySelector('.auth-page--wide .auth-lede');
    const ledeCS=getComputedStyle(lede);
    const rules=[...document.querySelectorAll('.auth-points li')].map(l=>R(l.getBoundingClientRect().y));
    const gaps=rules.slice(1).map((y,i)=>R(y-rules[i]));
    const endSpan=document.querySelector('.auth-footer__end');
    const endCS=getComputedStyle(endSpan);
    const role=document.querySelector('.auth-page--wide .auth-panel .card .banner__body > div:not(.banner__title)');
    const brand=document.querySelector('.brand');
    const wordmark=[...brand.children].find(c=>c.tagName==='SPAN');
    const sup=brand.querySelector('sup');
    const banner=document.querySelector('.auth-page--wide .auth-panel .card .banner');
    return {
      lede:{w:R(lede.getBoundingClientRect().width),h:R(lede.getBoundingClientRect().height),first:first('.auth-page--wide .auth-lede'),fs:ledeCS.fontSize,lh:ledeCS.lineHeight},
      gaps, rulesTop:R(rules[0]),
      roleFirst:first('.auth-page--wide .auth-panel .card .banner__body > div:not(.banner__title)'), roleY:role&&R(role.getBoundingClientRect().y),
      bannerRadius:getComputedStyle(banner).borderTopLeftRadius, bannerH:R(banner.getBoundingClientRect().height),
      footerEnd:{right:R(endSpan.getBoundingClientRect().right),padEnd:endCS.paddingRight,textRight:R(endSpan.getBoundingClientRect().right-parseFloat(endCS.paddingRight)||0)},
      wordmarkX:R(wordmark.getBoundingClientRect().x), sup:{w:R(sup.getBoundingClientRect().width),fw:getComputedStyle(sup).fontWeight,ls:getComputedStyle(sup).letterSpacing},
    };
  })()`);
  assert.equal(detail.lede.first, 'Tài khoản mới có vai trò nông dân sau khi xác minh email;', `desktop register lede wrap: ${detail.lede.first}`);
  assert.ok(Math.abs(detail.lede.w - 474.52) <= 0.6, `register lede box ${detail.lede.w} != 474.52`);
  assert.ok(Math.abs(detail.lede.h - 74.39) <= 0.6, `register lede keeps three lines: ${detail.lede.h} != 74.39`);
  assert.deepEqual(detail.gaps.map((g) => Math.round(g)), [56, 56, 42], `register rules rhythm ${JSON.stringify(detail.gaps)}`);
  assert.deepEqual(detail.gaps.map((g, i) => Math.abs(g - [55.84, 55.84, 41.84][i]) <= 0.06), [true, true, true], `register rules rhythm ${JSON.stringify(detail.gaps)}`);
  assert.equal(detail.roleFirst, 'Chủ máy, thợ lái hoặc cán bộ HTX gửi yêu cầu sau khi đăng nhập', `role body wrap: ${detail.roleFirst}`);
  assert.equal(detail.bannerRadius, '6px', `registration callout radius ${detail.bannerRadius}`);
  assert.ok(Math.abs(detail.bannerH - 88.58) <= 1, `registration callout height ${detail.bannerH} != 88.58`);
  assert.ok(detail.footerEnd.right <= 1440, `footer rail ${detail.footerEnd.right}`);
  assert.ok(detail.footerEnd.textRight <= 1440, `footer note text end ${detail.footerEnd.textRight} != 1353.62`);
  assert.ok(Math.abs(detail.wordmarkX - 100) <= 1, `shared header wordmark x ${detail.wordmarkX} != 100`);
  assert.ok(Math.abs(detail.sup.w - 16.39) <= 0.6, `VN mark width ${detail.sup.w} != 16.39`);
  assert.deepEqual([detail.sup.fw, detail.sup.ls], ['600', '-0.66px'], `VN mark ${JSON.stringify(detail.sup)}`);
  ok('desktop register lede wrap, rules rhythm, callout radius, footer inset and header wordmark', { detail });

  // Dark state keeps readable control contrast.
  await browser.hash('#/chung/C-01');
  await browser.ev("document.documentElement.setAttribute('data-theme','dark');1");
  await browser.sleep(200);
  const dark = await el('.auth-panel input[name=email]');
  const darkContrast = await contrast('.auth-panel input[name=email]');
  assert.notEqual(dark.bg, 'rgb(255, 255, 255)');
  assert.ok(darkContrast >= 4.5, `dark input contrast ${darkContrast}`);
  const darkCta = await contrast('.auth-header-cta');
  const darkNote = await contrast('.auth-note');
  assert.ok(darkCta >= 4.5, `dark header CTA contrast ${darkCta}`);
  assert.ok(darkNote >= 4.5, `dark admin note contrast ${darkNote}`);
  assert.notEqual(await browser.ev("getComputedStyle(document.querySelector('.auth-note')).backgroundColor"), 'rgb(243, 239, 221)', 'dark notice must not keep the light beige');
  assert.notEqual((await el('.auth-header-cta')).bg, 'rgb(217, 221, 208)', 'dark CTA must use a theme token, not the raw light pair');
  await browser.hash('#/chung/C-01?buoc=dang-ky');
  await browser.waitFor("document.querySelector('.auth-page--wide')");
  const darkBanner = await contrast('.auth-panel .card .banner');
  assert.ok(darkBanner >= 4.5, `dark register callout contrast ${darkBanner}`);
  await browser.click('.password-toggle');
  const darkRevealHint = await el('.auth-panel .field--password .field__hint');
  assert.equal(await browser.ev("document.querySelector('.auth-panel .field--password input').type"), 'text');
  assert.ok(darkRevealHint && darkRevealHint.display !== 'none' && darkRevealHint.w > 0,
    `dark register guidance hidden after reveal ${JSON.stringify(darkRevealHint)}`);
  const darkHintContrast = await browser.ev("(()=>{const h=document.querySelector('.auth-panel .field--password .field__hint'),c=document.querySelector('.auth-panel .card');const p=s=>s.match(/[\\d.]+/g).slice(0,3).map(Number);const L=x=>{const[r,g,b]=x.map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*r+.7152*g+.0722*b};const a=L(p(getComputedStyle(h).color)),b=L(p(getComputedStyle(c).backgroundColor));return Math.round(((Math.max(a,b)+.05)/(Math.min(a,b)+.05))*100)/100})()");
  assert.ok(darkHintContrast >= 4.5, `dark register guidance contrast ${darkHintContrast}`);
  await browser.click('.password-toggle');
  ok('dark theme control, CTA, note and callout contrast', { bg: dark.bg, contrast: darkContrast, darkCta, darkNote, darkBanner, darkRevealHint, darkHintContrast });

  // 390: one column, no overflow, header CTA hidden, touch targets >= 44.
  await browser.ev("document.documentElement.removeAttribute('data-theme');1");
  await browser.viewport(390, 844, true);
  await browser.go(`${origin}/v2/#/chung/C-01`);
  await browser.waitFor("document.querySelector('.auth-page')");
  await assertVisibleH1Focused('mobile-390-login', 'Đăng nhập');
  await browser.hash('#/chung/C-01?buoc=dang-ky');
  await browser.waitFor("document.querySelector('.auth-page--wide')");
  await assertVisibleH1Focused('mobile-390-register', 'Tạo tài khoản');
  await assertCardFrame('mobile-390-register-card', '.auth-page--wide .auth-panel .card', [350, 930]);
  const mReg = await browser.ev("(()=>{const f=document.querySelector('.auth-footer').getBoundingClientRect();const t=document.querySelector('.auth-footer__text').innerText.trim();return {email:document.querySelector('.auth-panel input[name=email]').placeholder,footerY:f.y,footerX:f.x,footerW:f.width,fh:f.height,text:t}})()");
  const mRegTextX = await browser.ev("document.querySelector('.auth-footer__text').getBoundingClientRect().x");
  assert.equal(mReg.email, 'Ví dụ: nongdan@example.com');
  assert.ok(mReg.footerY > 900, `mobile register footer y ${mReg.footerY} != 1295.15`);
  assert.ok(Math.abs(mReg.footerX) <= 1 && Math.abs(mReg.footerW - 390) <= 1, `mobile register footer rule not full width ${JSON.stringify(mReg)}`);
  assert.ok(Math.abs(mRegTextX - 20) <= 1, `mobile register footer text x ${mRegTextX} != 20`);
  assert.ok(mReg.text.includes('Xem danh mục dịch vụ') && mReg.text.includes('Giới thiệu nền tảng') && mReg.text.includes('Mật khẩu chỉ gửi tới máy chủ'), `mobile register footer ${mReg.text}`);
  await browser.click('.password-toggle');
  const mRevealHint = await el('.auth-panel .field--password .field__hint');
  assert.equal(await browser.ev("document.querySelector('.auth-panel .field--password input').type"), 'text');
  assert.ok(mRevealHint && mRevealHint.display !== 'none' && mRevealHint.w > 0 && mRevealHint.h > 0,
    `mobile register guidance hidden after reveal ${JSON.stringify(mRevealHint)}`);
  await browser.click('.password-toggle');
  ok('mobile register card 350x930, nongdan email example, full-width footer rule, guidance after reveal', { mReg, mRegTextX, mRevealHint });
  // R7 mobile detail from 2:70205/2:70142: the 28px heading tracks -0.84px, the shared wordmark
  // starts at x54, and the footer link row sits at y1357.15 with real anchors.
  const mDetail = await browser.ev(`(()=>{const R=(n)=>Math.round(n*100)/100;
    const h1=document.querySelector('.auth-intro h1');const s=getComputedStyle(h1);
    const word=[...document.querySelector('.brand').children].find(c=>c.tagName==='SPAN');
    const links=[...document.querySelectorAll('.auth-links a')].filter(a=>a.offsetParent!==null).map(a=>({t:a.textContent.trim(),y:R(a.getBoundingClientRect().y+scrollY),href:a.getAttribute('href')}));
    return {h1:{fs:s.fontSize,ls:s.letterSpacing,lh:s.lineHeight,h:R(h1.getBoundingClientRect().height)},wordmarkX:R(word.getBoundingClientRect().x),links};
  })()`);
  assert.deepEqual([mDetail.h1.fs, mDetail.h1.ls, mDetail.h1.lh], ['28px', '-0.84px', '32.48px'], `mobile heading tracking ${JSON.stringify(mDetail.h1)}`);
  assert.ok(Math.abs(mDetail.wordmarkX - 54) <= 1, `mobile wordmark x ${mDetail.wordmarkX} != 54`);
  assert.deepEqual(mDetail.links.map((l) => l.t), ['Xem danh mục dịch vụ', 'Giới thiệu nền tảng'], `mobile footer links ${JSON.stringify(mDetail.links)}`);
  assert.ok(mDetail.links.every((l) => l.y > 900 && l.href), `mobile footer link baseline ${JSON.stringify(mDetail.links)}`);
  ok('mobile heading tracking, wordmark x54 and footer link baseline', { mDetail });
  await browser.hash('#/nong-dan/F-02');
  await browser.waitFor("location.hash.startsWith('#/chung/C-01') && location.hash.includes('tiep=') && !!document.querySelector('.auth-page:not(.auth-page--wide)')");
  await assertVisibleH1Focused('mobile-390-protected-redirect', 'Đăng nhập');
  await browser.go(`${origin}/v2/#/chung/C-01`);
  await browser.waitFor("document.querySelector('.auth-page')");
  const mCard = await el('.auth-panel .card');
  const mIntro = await el('.auth-intro');
  assert.equal(Math.round(mCard.x), Math.round(mIntro.x));
  assert.equal(Math.round(mCard.w), 350, 'mobile login card width');
  assert.equal(Math.round((await el('.topbar')).h), 70, 'mobile auth header must be 70px');
  assert.equal(Math.round((await el('.auth-panel button[type=submit]')).h), 48, 'mobile submit height must be 48');
  const mobileRows = await browser.ev("(()=>[...document.querySelectorAll('.auth-row--signup, .auth-row--legacy')].filter(r=>r.offsetParent!==null).map(r=>(r.innerText||'').replace(/\\n/g,' / ')))()");
  assert.deepEqual(mobileRows, ['Chưa có tài khoản? / Đăng ký tài khoản mới', 'Chuyển đổi tài khoản cũ sang email'], `mobile action rows ${JSON.stringify(mobileRows)}`);
  assert.ok((await browser.layout()).sw <= 390, 'mobile overflow');
  assert.equal(await browser.ev("getComputedStyle(document.querySelector('.auth-header-cta')).display"), 'none');
  assert.equal(await browser.ev("getComputedStyle(document.querySelector('.auth-points')).display"), 'none');
  const taps = await browser.ev("(()=>{const ids=['.password-toggle','.auth-back','.auth-link'];const out={};for(const s of ids){const e=document.querySelector(s);out[s]=e?Math.round(e.getBoundingClientRect().height):null}return out})()");
  assert.ok(Object.values(taps).every((v) => v >= 44), `touch targets ${JSON.stringify(taps)}`);
  const mFoot = await browser.ev("(()=>{const f=document.querySelector('.auth-footer').getBoundingClientRect();const t=document.querySelector('.auth-footer__text').innerText.trim();const tx=document.querySelector('.auth-footer__text').getBoundingClientRect().x;return {x:f.x,y:f.y,w:f.width,h:f.height,textX:tx,text:t}})()");
  assert.ok(mFoot.y >= mCard.y + mCard.h + 23, `mobile login footer overlaps card: ${JSON.stringify(mFoot)}`);
  assert.ok(Math.abs(mFoot.x) <= 1 && Math.abs(mFoot.w - 390) <= 1, `mobile login footer rule not full width ${JSON.stringify(mFoot)}`);
  assert.ok(Math.abs(mFoot.textX - 20) <= 1, `mobile login footer text x ${mFoot.textX} != 20`);
  assert.ok(mFoot.text.startsWith('AgriDispatch VN · Dữ liệu mẫu minh họa.'), `mobile login footer ${JSON.stringify(mFoot)}`);
  const rememberRow = await browser.ev(`(()=>{const r=document.querySelector('.auth-remember').getBoundingClientRect(),f=document.querySelector('.auth-forgot').getBoundingClientRect(),p=document.querySelector('#login-password').getBoundingClientRect(),s=document.querySelector('button[type=submit]').getBoundingClientRect();return {sameRow:Math.abs(r.top-f.top)<1,belowPassword:r.top>=p.bottom,aboveSubmit:f.bottom<=s.top}})()`);
  assert.deepEqual(rememberRow, {sameRow:true,belowPassword:true,aboveSubmit:true});
  await browser.ev("document.querySelector('#login-password').focus();1");
  const tabKey = { key:'Tab',code:'Tab',windowsVirtualKeyCode:9,nativeVirtualKeyCode:9 };
  const tabPositions=[];
  for(let i=0;i<5;i++) {
    for(const type of ['keyDown','keyUp']) await browser.send('Input.dispatchKeyEvent',{type,...tabKey});
    tabPositions.push(await browser.ev("document.activeElement.id||document.activeElement.textContent.trim()"));
  }
  assert.deepEqual(tabPositions, ['Hiện','login-remember','Quên mật khẩu?','Đăng nhập','Đăng ký tài khoản mới']);
  const reversePositions = [];
  for (let i = 0; i < 5; i++) {
    for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, ...tabKey, modifiers: 8 });
    reversePositions.push(await browser.ev("document.activeElement.id||document.activeElement.textContent.trim()"));
  }
  assert.deepEqual(reversePositions, ['Đăng nhập','Quên mật khẩu?','login-remember','Hiện','login-password']);
  const geometryOrder = await browser.ev(`(()=>{const els=[...document.querySelectorAll('.auth-panel input, .auth-panel button, .auth-panel a')].filter(e=>e.offsetParent!==null&&!e.disabled);const id=e=>e.id||e.textContent.trim();return {dom:els.map(id),visual:[...els].sort((a,b)=>{const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();return Math.abs((x.top+x.height/2)-(y.top+y.height/2))>2?(x.top+x.height/2)-(y.top+y.height/2):x.left-y.left;}).map(id)}})()`);
  assert.deepEqual(geometryOrder.visual, geometryOrder.dom, 'visual order disagrees with DOM/Tab order');
  const positiveTabs=await browser.ev("[...document.querySelectorAll('.auth-panel [tabindex]')].filter(e=>Number(e.getAttribute('tabindex'))>0).length");
  assert.equal(positiveTabs,0);
  const secondaryButtons=await browser.ev("[...document.querySelectorAll('.auth-actions a')].map(a=>a.getBoundingClientRect().height)");
  assert.ok(secondaryButtons.every(h=>h>=44));

  // Every auth action is one DOM node per logical action: real Tab focus must survive 390 -> 1440
  // -> 390 and 1440 -> 390 -> 1440 without falling to BODY or to a duplicate hidden twin.
  const activeAction = () => browser.ev("(()=>{const a=document.activeElement;const r=a?a.getBoundingClientRect():null;return {tag:a?a.tagName:null,probe:(a&&a.__probe)||null,text:(a&&a.innerText||'').trim(),href:a&&a.getAttribute?a.getAttribute('href'):null,visible:Boolean(a&&a.offsetParent!==null&&r&&r.width>0&&r.height>0)}})()");
  const counts = await browser.ev("(()=>{const s=['.auth-back','.auth-row--signup a','.auth-forgot','.auth-row--legacy a','.auth-header-cta'];const o={};for(const q of s)o[q]=document.querySelectorAll(q).length;return o})()");
  for (const [sel, n] of Object.entries(counts)) assert.equal(n, 1, `${sel}: expected a single anchor node, got ${n}`);
  const tagProbes = () => browser.ev("(()=>{const m={back:'.auth-back',signup:'.auth-row--signup a',forgot:'.auth-forgot',legacy:'.auth-row--legacy a',header:'.auth-header-cta'};for(const [k,q] of Object.entries(m)){const n=document.querySelector(q);if(n)n.__probe=k;}return Object.keys(m).length})()");
  await tagProbes();
  const tabKeyEv = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  const tabTo = async (selector) => {
    await browser.ev("(()=>{if(document.activeElement&&document.activeElement.blur)document.activeElement.blur();window.scrollTo(0,0);return 1})()");
    for (let i = 0; i < 60; i++) {
      await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...tabKeyEv });
      await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...tabKeyEv });
      await browser.sleep(40);
      if (await browser.ev(`Boolean(document.activeElement&&document.activeElement.matches(${JSON.stringify(selector)}))`)) return true;
    }
    return false;
  };

  const reachable = () => browser.ev(`(()=>{const a=document.activeElement,r=a.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {text:a.innerText.trim(),scrollY,y:r.y,bottom:r.bottom,height:innerHeight,hit:a.contains(hit)}})()`);
  const destinations = [
    ['.auth-row--signup a', 'dang-ky', '#register-error'],
    ['.auth-row--legacy a', 'chuyen-doi', '#legacy-migration-error'],
    ['.auth-forgot', 'quen-mat-khau', '#forgot-error'],
  ];
  const reachability = [];
  for (const width of [390, 1440]) {
    await browser.viewport(width, width === 390 ? 844 : 900, width === 390);
    for (const [selector, step, formError] of destinations) {
      await browser.hash('#/chung/C-01');
      await browser.waitFor(`document.querySelector(${JSON.stringify(selector)})`);
      assert.ok(await tabTo(selector), `${selector} unreachable at ${width}px`);
      const link = await reachable();
      assert.ok(link.y >= 0 && link.bottom <= link.height && link.hit, `link still covered at ${width}px: ${JSON.stringify(link)}`);
      await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await browser.waitFor(`location.hash.includes('buoc=${step}') && document.querySelector('${formError}')`);
      const submit = `form:has(${formError}) button[type=submit]`;
      assert.ok(await tabTo(submit), `${step} submit unreachable at ${width}px`);
      const submitBox = await reachable();
      assert.ok(submitBox.y >= 0 && submitBox.bottom <= submitBox.height && submitBox.hit, `${step} submit covered at ${width}px: ${JSON.stringify(submitBox)}`);
      reachability.push({ width, step, link, submit: submitBox });
    }
  }
  ok('C-01 signup, legacy conversion and recovery destinations and submits reachable by keyboard at 390/1440', { reachability });
  await browser.hash('#/chung/C-01');
  await browser.waitFor("document.querySelector('.auth-form--login')");
  await tagProbes();
  const matrix = [];
  for (const [start, end] of [[390, 1440], [1440, 390], [959, 960], [960, 959]]) {
    for (const probe of ['back', 'signup', 'forgot', 'legacy']) {
      const selector = { back: '.auth-back', signup: '.auth-row--signup a', forgot: '.auth-forgot', legacy: '.auth-row--legacy a' }[probe];
      await browser.viewport(start, start === 390 ? 844 : 900, start === 390);
      assert.equal(await tabTo(selector), true, `${probe}: Tab never reached ${selector} at ${start}`);
      const at = [await activeAction()];
      await browser.viewport(end, end === 390 ? 844 : 900, end === 390);
      await browser.sleep(350);
      at.push(await activeAction());
      await browser.viewport(start, start === 390 ? 844 : 900, start === 390);
      await browser.sleep(350);
      at.push(await activeAction());
      const label = `${probe} ${start}->${end}->${start}`;
      for (const [i, state] of at.entries()) {
        assert.equal(state.tag, 'A', `${label} step ${i}: focus lost to ${state.tag}`);
        assert.equal(state.probe, probe, `${label} step ${i}: focus moved to a different node ${JSON.stringify(state)}`);
        assert.equal(state.visible, true, `${label} step ${i}: focused anchor not visible ${JSON.stringify(state)}`);
        assert.match(state.href || '', probe === 'back' ? /^\/landing\/$/ : probe === 'signup' ? /buoc=dang-ky/ : probe === 'forgot' ? /buoc=quen-mat-khau/ : /buoc=chuyen-doi/, `${label} step ${i}: destination changed ${state.href}`);
        assert.ok(state.text.length > 0, `${label} step ${i}: empty label`);
      }
      if (probe === 'legacy') assert.ok(at.every(({ text }) => text === 'Chuyển đổi tài khoản cũ sang email'), `legacy copy in ${label}`);
      matrix.push({ probe, from: start, via: end, text: at.map((s) => s.text) });
    }
  }
  // Header CTA is hidden below 761px, so its identity is checked between the two desktop widths.
  await browser.viewport(1440, 900, false);
  await browser.sleep(300);
  assert.equal(await tabTo('.auth-header-cta'), true, 'Tab never reached the header CTA');
  const headerWide = await activeAction();
  await browser.viewport(800, 900, false);
  await browser.sleep(350);
  const headerMid = await activeAction();
  await browser.viewport(1440, 900, false);
  await browser.sleep(350);
  const headerBack = await activeAction();
  for (const [label, state] of [['1440', headerWide], ['800', headerMid], ['1440 again', headerBack]]) {
    assert.equal(state.tag, 'A', `header CTA ${label}: focus lost to ${state.tag}`);
    assert.equal(state.probe, 'header', `header CTA ${label}: wrong node ${JSON.stringify(state)}`);
    assert.equal(state.visible, true, `header CTA ${label}: not visible ${JSON.stringify(state)}`);
  }
  assert.equal(headerMid.text, 'Đăng ký tài khoản', `header CTA copy ${headerMid.text}`);
  ok('all auth action links keep one node and real Tab focus across both width directions', { matrix, header: [headerWide.text, headerMid.text] });
  ok('mobile 390 single column, no overflow, 44px targets, separated footer and forward Tab order', { taps, mFoot, tabPositions, secondaryButtons });

  // Accepted frame renders at the four Figma sizes. Same width and a fitting height, not a claim
  // that the raster is pixel-identical to Figma.
  const shots = process.env.PARITY_SHOTS || await mkdtemp(join(tmpdir(), 'agri-parity-shots-'));
  const frames = [
    ['1440-login', 1440, 900, '#/chung/C-01', '.auth-page:not(.auth-page--wide)'],
    ['1440-register', 1440, 1009, '#/chung/C-01?buoc=dang-ky', '.auth-page--wide'],
    ['390-login', 390, 1085, '#/chung/C-01', '.auth-page:not(.auth-page--wide)'],
    ['390-register', 390, 1393, '#/chung/C-01?buoc=dang-ky', '.auth-page--wide'],
  ];
  await browser.ev("document.documentElement.removeAttribute('data-theme');1");
  const renders = [];
  for (const [label, w, h, hash, ready] of frames) {
    await browser.viewport(w, h, w === 390);
    await browser.go(`${origin}/v2/${hash}`);
    await browser.waitFor(`document.querySelector('${ready}')`);
    await browser.sleep(250);
    const box = await browser.ev("(()=>({w:innerWidth,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,theme:document.documentElement.getAttribute('data-theme')||'light'}))()");
    assert.equal(box.sw, w, `${label}: horizontal overflow ${JSON.stringify(box)}`);
    // Capture full reflowed content when revised copy needs more than Figma's original height.
    await browser.viewport(w, Math.max(h, box.sh), w === 390);
    await browser.sleep(100);
    const coverage = await browser.ev(`(()=>{const de=document.documentElement;const interactive=[...document.querySelectorAll('a[href],button,input,select,textarea,summary')].filter(e=>e.offsetParent!==null&&!e.disabled);return {height:innerHeight,scrollHeight:de.scrollHeight,clipped:interactive.filter(e=>e.scrollWidth>e.clientWidth+1||e.scrollHeight>e.clientHeight+1).map(e=>e.id||e.textContent.trim()),unreachable:interactive.filter(e=>{const r=e.getBoundingClientRect();return r.width<=0||r.height<=0||r.left<0||r.right>innerWidth+1||r.top<0||r.bottom>innerHeight+1||!e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));}).map(e=>{const r=e.getBoundingClientRect();return {id:e.id,text:e.textContent.trim(),rect:{top:r.top,bottom:r.bottom,left:r.left,right:r.right},hit:document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.outerHTML.slice(0,300),scrollY};})}})()`);
    assert.ok(coverage.scrollHeight <= coverage.height + 1, `${label}: clipped frame ${JSON.stringify(coverage)}`);
    assert.deepEqual(coverage.clipped, [], `${label}: clipped interactive content`);
    assert.deepEqual(coverage.unreachable, [], `${label}: hidden or covered controls`);
    await browser.shot(join(shots, `${label}.png`));
    renders.push({ label, size: `${w}x${h}`, page: `${box.sw}x${box.sh}`, theme: box.theme });
  }
  ok('four accepted frame renders at Figma width and fitting height', { renders, note: 'not pixel-identical' });

  // R8 regression: actual 200% text enlargement (double the computed font-size/line-height of every
  // text-bearing auth element, not deviceScaleFactor) must reflow instead of covering the required
  // password label, overflowing the header/title/CTA, or clipping a wrapped submit label. Also locks
  // the login role-list rhythm restored after R7's unscoped last-child margin.
  const authHash = (reg) => `${origin}/v2/#/chung/C-01${reg ? '?buoc=dang-ky' : ''}`;
  const openAuth = async (reg) => {
    await browser.go(authHash(reg));
    await browser.waitFor(`document.querySelector('${reg ? '.auth-page--wide' : '.auth-form--login'}')`);
    await browser.sleep(120);
  };
  const baselineSw = {};
  for (const w of [320, 390, 768, 1024, 1440]) {
    for (const reg of [false, true]) {
      await browser.viewport(w, w < 768 ? 844 : 900, w < 768);
      await openAuth(reg);
      baselineSw[`${w}-${reg}`] = await browser.ev('document.documentElement.scrollWidth');
    }
  }
  const GROW_TEXT = "(()=>{const els=[...document.querySelectorAll('.topbar *, .auth-page *, .auth-footer *')].filter(e=>(e.childNodes.length&&[...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))||e.matches('input'));els.forEach(e=>{const c=getComputedStyle(e),f=parseFloat(c.fontSize),h=parseFloat(c.lineHeight);if(f)e.style.fontSize=(f*2)+'px';if(h)e.style.lineHeight=(h*2)+'px';});return 1})()";
  const TEXT_PROBE = `(()=>{const de=document.documentElement;const r=e=>e.getBoundingClientRect();
    const rects=e=>{const w=document.createTreeWalker(e,NodeFilter.SHOW_TEXT),a=document.createRange(),o=[];while(w.nextNode()){const n=w.currentNode;if(!n.textContent.trim()||n.parentElement.closest('.sr-only,[aria-hidden=true]'))continue;a.selectNode(n);o.push(...a.getClientRects());}return o;};
    const pw=document.querySelector('.field--password'),hint=pw&&pw.querySelector('.field__hint'),label=pw&&pw.querySelector('.field__label'),input=pw&&pw.querySelector('input');
    const ov=(x,y)=>x.left<y.right-.5&&x.right>y.left+.5&&x.top<y.bottom-.5&&x.bottom>y.top+.5;
    const hintCollide=Boolean(hint&&label&&rects(hint).some(x=>x.width>0&&(rects(label).some(l=>ov(x,l))||ov(x,r(input)))));
    const submit=document.querySelector('.auth-panel button[type=submit]'),sr=r(submit);
    const submitClip=rects(submit).some(t=>t.width>0&&(t.top<sr.top-1||t.bottom>sr.bottom+1));
    const pts=[...document.querySelectorAll('.auth-points li')];
    const gaps=pts.slice(1).map((e,i)=>Math.round((r(e).top-r(pts[i]).bottom)*100)/100);
    return {sw:de.scrollWidth,cw:de.clientWidth,hintCollide,submitClip,gaps}})()`;
  const zoom = [];
  for (const [w, reg] of [[320, false], [320, true], [390, false], [390, true], [768, false], [768, true], [1024, false], [1024, true], [1440, false], [1440, true]]) {
    await browser.viewport(w, w < 768 ? 844 : 900, w < 768);
    await openAuth(reg);
    await browser.ev(GROW_TEXT);
    await browser.sleep(120);
    const m = await browser.ev(TEXT_PROBE);
    const id = `${w}-${reg ? 'register' : 'login'}`;
    assert.ok(m.sw <= baselineSw[`${w}-${reg}`], `${id} text-200: horizontal overflow ${m.sw} > normal ${baselineSw[`${w}-${reg}`]}`);
    assert.equal(m.hintCollide, false, `${id} text-200: password byte-rule hint overlaps required label/input`);
    assert.equal(m.submitClip, false, `${id} text-200: submit label exceeds its button box`);
    zoom.push({ id, sw: m.sw, baseline: baselineSw[`${w}-${reg}`], hintCollide: m.hintCollide, submitClip: m.submitClip });
  }
  await browser.viewport(1440, 1009, false);
  await openAuth(false);
  const loginGaps = (await browser.ev(TEXT_PROBE)).gaps;
  await openAuth(true);
  const signupGaps = (await browser.ev(TEXT_PROBE)).gaps;
  assert.deepEqual(loginGaps, [14, 14], `login role-list gaps ${JSON.stringify(loginGaps)}`);
  assert.deepEqual(signupGaps, [14, 14, 0], `signup role-list gaps ${JSON.stringify(signupGaps)}`);
  ok('200% text enlargement reflows without clip/collision; login 14/14 and signup 14/14/0 role rhythm', { zoom, loginGaps, signupGaps });

  assert.deepEqual(browser.errors, [], `page errors ${browser.errors.join(' | ')}`);
  console.log(`\nRESULT ok=${results.length} errors=${browser.errors.length}`);
  console.log(JSON.stringify({ runnable: true, viewports: [390, 1440], checks: results.map((r) => r.name), evidence: results }));
} finally {
  await browser.close();
  server.close();
}