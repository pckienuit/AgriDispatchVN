// Extended CDP helper for DEV-44 production-matrix checks.
// Wraps ./cdp.mjs without modifying it: adds dark-mode media emulation, full-page screenshots,
// DOM geometry/touch/focus assertions, file input injection, and network request tracking.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { open } from './cdp.mjs';

export async function openMatrixBrowser({ width = 1440, height = 900, mobile = false, colorScheme = 'light' } = {}) {
  const b = await open({ width, height, mobile });
  await b.send('DOM.enable');
  await b.send('Network.enable');
  const requests = [];
  const responses = [];
  const failedRequests = [];
  const sseFrames = [];

  b.on('Network.requestWillBeSent', (params) => {
    requests.push({
      requestId: params.requestId,
      url: params.request.url,
      method: params.request.method,
      headers: params.request.headers || {},
      type: params.type,
      ts: Date.now(),
    });
  });
  b.on('Network.responseReceived', (params) => {
    responses.push({
      requestId: params.requestId,
      url: params.response.url,
      status: params.response.status,
      mimeType: params.response.mimeType,
      headers: params.response.headers || {},
      ts: Date.now(),
    });
  });
  b.on('Network.loadingFailed', (params) => {
    failedRequests.push({
      requestId: params.requestId,
      errorText: params.errorText,
      canceled: Boolean(params.canceled),
      ts: Date.now(),
    });
  });
  // Frames the browser's own EventSource actually received (not frames from a parallel fetch probe).
  b.on('Network.eventSourceMessageReceived', (params) => {
    sseFrames.push({
      requestId: params.requestId,
      eventName: params.eventName,
      eventId: params.eventId ?? null,
      data: params.data,
      ts: Date.now(),
    });
  });

  async function setColorScheme(scheme) {
    await b.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
    await b.sleep(150);
  }

  await setColorScheme(colorScheme);

  async function fullPageShot(filePath) {
    await mkdir(dirname(filePath), { recursive: true });
    await b.ev("document.getElementById('toasts')?.replaceChildren()");
    const r = await b.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const bytes = Buffer.from(r.result.data, 'base64');
    await writeFile(filePath, bytes);
    return bytes;
  }

  async function setFiles(selector, files) {
    const doc = await b.send('DOM.getDocument', { depth: -1 });
    const rootNodeId = doc?.result?.root?.nodeId;
    if (!rootNodeId) throw new Error('setFiles: failed to read DOM root');
    const node = await b.send('DOM.querySelector', { nodeId: rootNodeId, selector });
    const nodeId = node?.result?.nodeId;
    if (!nodeId) throw new Error(`setFiles: selector not found: ${selector}`);
    await b.send('DOM.setFileInputFiles', { nodeId, files });
    await b.sleep(200);
  }

  async function measureGeometry() {
    return b.ev(`(() => {
      const w = innerWidth;
      const vh = innerHeight;
      const cw = document.documentElement.clientWidth;
      const ch = document.documentElement.clientHeight;
      const sw = document.documentElement.scrollWidth;
      const scrollers = '.table-wrap, .tbl, .leaflet-container, .nav';
      const wide = [...document.querySelectorAll('body *')].filter((e) => {
        if (e.closest('.leaflet-container') && !e.classList.contains('leaflet-container')) return false;
        if (e.parentElement?.closest(scrollers)) return false;
        const r = e.getBoundingClientRect();
        const cs = getComputedStyle(e);
        if (cs.visibility === 'hidden' || cs.display === 'none') return false;
        return r.width > 0 && (r.right > cw + 1 || r.left < -1);
      }).slice(0, 5).map((e) => e.tagName + '.' + String(e.className).slice(0, 40) + ':' + Math.round(e.getBoundingClientRect().right));

      const candidates = w <= 760
        ? [...document.querySelectorAll('.tabbar a, .tabbar button, .mbar .btn, .mbar a, .password-toggle, #main .btn, #main a.btn, #main summary')]
        : [...document.querySelectorAll('.nav a, .shell-notif, .shell-account, #main .btn, #main a.btn, #main summary, #main [role="tab"]')];
      const touchTargets = candidates
        .filter((e) => e.offsetParent !== null || getComputedStyle(e).position === 'fixed')
        .filter((e) => (e.checkVisibility ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true))
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .map((e) => {
          const r = e.getBoundingClientRect();
          const inViewport = r.top >= 0 && r.bottom <= vh && r.left >= 0 && r.right <= w;
          let hitSelf = null;
          let chromeOverlap = false;
          let hitTag = null;
          if (inViewport) {
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            hitSelf = Boolean(hit && (hit === e || e.contains(hit)));
            hitTag = hit ? hit.tagName + '.' + String(hit.className).slice(0, 30) : null;
            // Scroll chrome (sticky topbar / bars) legitimately covers content while the page is scrolled.
            chromeOverlap = Boolean(!hitSelf && hit && hit.closest('.topbar, .mbar, .tabbar, .actionbar'));
          }
          return {
            text: (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 24),
            w: Math.round(r.width),
            h: Math.round(r.height),
            inViewport,
            hitSelf,
            hitTag,
            chromeOverlap,
          };
        });

      const rootStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body);
      const headingEl = document.querySelector('#main h1') || document.querySelector('.mbar h1');
      const h1Rect = headingEl ? headingEl.getBoundingClientRect() : null;
      const denyTitle = document.querySelector('#main .empty h3')?.textContent?.trim() || '';
      const accessDenied = /^(Không tìm thấy trang này|Tài khoản chưa có quyền xem nội dung này)$/.test(denyTitle);
      const errorBanner = document.querySelector('#main .banner--error, #main .msg--error:not([hidden])')?.textContent?.trim() || '';
      return {
        w,
        vh,
        cw,
        ch,
        sw,
        hash: location.hash,
        wide,
        h1: headingEl ? headingEl.textContent.trim() : null,
        h1Visible: Boolean(h1Rect && h1Rect.width > 0 && h1Rect.height > 0),
        emptyTitle: denyTitle,
        accessDenied,
        errorBanner,
        errorFallback: Boolean(accessDenied || errorBanner),
        topbarHeight: Math.round(document.querySelector('.topbar')?.getBoundingClientRect().height || 0),
        dataTheme: document.documentElement.getAttribute('data-theme'),
        prefersDark: Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches),
        tokens: {
          bg: rootStyle.getPropertyValue('--bg').trim(),
          surface: rootStyle.getPropertyValue('--surface').trim(),
          ink: rootStyle.getPropertyValue('--ink').trim(),
          bodyBg: bodyStyle.backgroundColor,
          bodyColor: bodyStyle.color,
        },
        touchTargets,
        badTouchTargets: touchTargets.filter((t) => t.w < 44 || t.h < 44),
        coveredTargets: touchTargets.filter((t) => t.inViewport && t.hitSelf === false && !t.chromeOverlap),
        activeTag: document.activeElement?.tagName || null,
      };
    })()`);
  }

  // Real Tab key traversal: returns where focus landed and whether a focus ring is painted.
  async function keyboardSmoke(tabs = 8) {
    await b.ev('document.body.focus?.(); document.activeElement?.blur?.();');
    const visits = [];
    for (let i = 0; i < tabs; i++) {
      await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      await b.sleep(60);
      visits.push(await b.ev(`(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return { tag: 'BODY', inMain: false, ring: false };
        const cs = getComputedStyle(el);
        const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== 'none';
        return { tag: el.tagName, inMain: Boolean(el.closest('#main')), ring, text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 20) };
      })()`));
    }
    return {
      visited: visits.length,
      inMain: visits.filter((v) => v.inMain).length,
      ringed: visits.filter((v) => v.ring).length,
      stuckOnBody: visits.filter((v) => v.tag === 'BODY').length,
    };
  }

  // Scroll to the end of #main and prove the last primary CTA is reachable above fixed/sticky bars.
  async function bottomActionReachable() {
    await b.ev(`(() => {
      const main = document.getElementById('main');
      if (!main) return false;
      main.scrollIntoView({ block: 'end' });
      window.scrollTo(0, document.documentElement.scrollHeight);
      return true;
    })()`);
    await b.sleep(150);
    return b.ev(`(() => {
      const main = document.getElementById('main');
      if (!main) return { ok: false, reason: 'no #main' };
      const all = [...main.querySelectorAll('.btn, button, a.btn, [role="tab"]')]
        .filter((e) => e.offsetParent !== null)
        // Controls inside a closed <details> accordion are not rendered; they must not be probed.
        .filter((e) => (e.checkVisibility ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true))
        .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      const inMain = all.filter((e) => !e.closest('.tabbar, .actionbar, .mbar'));
      if (!all.length) {
        // A screen with no interactive control is only acceptable when it says so with a legitimate empty state.
        const emptyTitle = main.querySelector('.empty h3')?.textContent?.trim() || null;
        return emptyTitle
          ? { ok: true, reason: 'no interactive controls; legitimate empty state', checked: 0, emptyTitle }
          : { ok: false, reason: 'no interactive controls and no empty state', checked: 0 };
      }
      if (!inMain.length) return { ok: true, reason: 'interactive controls live in fixed bars only', checked: all.length };
      const last = inMain.reduce((a, e) => (e.getBoundingClientRect().bottom > a.getBoundingClientRect().bottom ? e : a));
      const r = last.getBoundingClientRect();
      const vh = innerHeight;
      if (r.bottom <= 0) return { ok: true, reason: 'last control sits above the page-end viewport' };
      const bars = [...document.querySelectorAll('.tabbar:not([hidden]), .actionbar:not([hidden]), .mbar:not([hidden])')]
        .filter((e) => ['fixed', 'sticky'].includes(getComputedStyle(e).position))
        .map((e) => e.getBoundingClientRect())
        .filter((x) => x.height > 0);
      const lowestBarTop = bars.length ? Math.min(...bars.map((x) => x.top)) : vh;
      if (r.bottom > lowestBarTop + 1) return { ok: false, reason: 'CTA hidden under fixed bar', bottom: Math.round(r.bottom), lowestBarTop: Math.round(lowestBarTop) };
      if (r.top < 0 || r.bottom > vh + 1) return { ok: false, reason: 'CTA outside viewport', top: Math.round(r.top), bottom: Math.round(r.bottom), vh };
      const cx = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2));
      const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      const ok = Boolean(hit && (hit === last || last.contains(hit)));
      return { ok, reason: ok ? null : 'CTA covered by overlay', text: (last.textContent || '').trim().slice(0, 30) };
    })()`);
  }

  async function settled() {
    await b.waitFor("!document.querySelector('[data-loading]') && !!document.querySelector('main h1, main .banner, main .empty, .mbar h1')", 12000);
    await b.sleep(150);
  }

  return {
    ...b,
    requests,
    responses,
    failedRequests,
    sseFrames,
    setColorScheme,
    fullPageShot,
    setFiles,
    measureGeometry,
    bottomActionReachable,
    keyboardSmoke,
    settled,
  };
}
