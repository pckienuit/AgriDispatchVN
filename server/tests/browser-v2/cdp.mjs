// Minimal CDP driver for local checks of web/v2. Usage: import { open } from './cdp.mjs'.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// When the caller supplies an absolute performance.now() deadline, acquisition is bounded at every
// step after spawn: DevToolsActivePort, /json/list headers+body, WebSocket open and the first CDP
// replies. A failed open kills and removes this call's own child/profile with a bounded wait, so a
// timed-out open never leaves a browser or profile behind.
class AcquireDeadline extends Error {
  constructor(step, ms) {
    super(`CDP acquisition deadline ${Math.max(0, Math.round(ms))}ms exceeded at ${step}`);
    this.code = 'CDP_ACQUIRE_DEADLINE';
  }
}

export async function open({ width = 390, height = 844, mobile = true, deadline } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'v2-'));
  const chrome = spawn(process.env.CHROMIUM_BIN || 'chromium', ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
  let childGone = false;
  const exited = new Promise((resolve) => {
    chrome.once('error', () => { childGone = true; resolve(); });
    chrome.once('exit', () => { childGone = true; resolve(); });
  });
  const remaining = () => (deadline === undefined ? Infinity : deadline - performance.now());
  const bounded = (step, promise) => {
    const ms = remaining();
    if (ms <= 0) return Promise.reject(new AcquireDeadline(step, ms));
    if (!Number.isFinite(ms)) return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new AcquireDeadline(step, ms)), Math.min(ms, 2147483647));
      Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
  };
  let ws;
  let closing = null;
  const close = () => (closing ||= (async () => {
    try { ws?.close(); } catch { /* already gone */ }
    try { chrome.kill(); } catch { /* already gone */ }
    await exited;
    // Chromium subprocesses may finish writing their profile just after the parent exits.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  })());
  // Failed open: hard kill, bounded reap, remove profile. Never awaits an unresponsive child.
  async function discard() {
    try { ws?.close(); } catch { /* already gone */ }
    if (chrome.exitCode === null && chrome.signalCode === null) { try { chrome.kill('SIGKILL'); } catch { /* already gone */ } }
    await Promise.race([exited, sleep(2000)]);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) {
      if (childGone) throw new Error('Chromium exited before DevTools started');
      const ms = remaining();
      if (ms <= 0) throw new AcquireDeadline('DevToolsActivePort', ms);
      try { port = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { await sleep(Math.min(100, Math.max(1, Math.floor(ms)))); }
    }
    if (!port) throw new Error('Chromium DevTools did not start');
    const list = await (async () => {
      const ms = remaining();
      if (ms <= 0) throw new AcquireDeadline('/json/list', ms);
      const signal = Number.isFinite(ms) ? AbortSignal.timeout(Math.max(1, Math.min(Math.floor(ms), 2147483647))) : undefined;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, signal ? { signal } : undefined);
        return await res.json();
      } catch (error) {
        if (signal?.aborted) throw new AcquireDeadline('/json/list', ms);
        throw error;
      }
    })();
    const t = list.find((x) => x.type === 'page');
    if (!t?.webSocketDebuggerUrl) throw new Error('Chromium has no page target');
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await bounded('WebSocket open', new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('Chromium WebSocket failed')), { once: true });
    }));
    let n = 0;
    const pend = new Map();
    const errors = [];
    const consoleErrors = [];
    const listeners = new Map();
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method && listeners.has(m.method)) listeners.get(m.method)(m.params);
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description?.slice(0, 300) || m.params.exceptionDetails.text);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(`${m.params.entry.text} ${m.params.entry.url || ''}`.slice(0, 300));
      if (m.id) { pend.get(m.id)(m); pend.delete(m.id); }
    });
    const send = (method, params = {}) => new Promise((r) => { const id = ++n; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const setup = (method, params) => bounded(`CDP ${method}`, send(method, params));
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error(`eval failed: ${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
      return r.result?.result?.value;
    };
    await setup('Runtime.enable');
    await setup('Page.enable');
    await setup('Log.enable');
    await setup('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    const api = {
      errors, consoleErrors, ev, send, sleep,
      // One handler per CDP event, e.g. on('Fetch.requestPaused', fn) to answer map tile requests offline.
      on(method, fn) { listeners.set(method, fn); },
      async go(url) { await send('Page.navigate', { url }); await sleep(800); },
      async hash(h) { await ev(`location.hash=${JSON.stringify(h)}`); await sleep(600); },
      async waitFor(expr, ms = 8000) {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (await ev(`!!(${expr})`)) return true; await sleep(100); }
        throw new Error(`timeout waiting for ${expr}`);
      },
      async waitText(text, ms = 8000) { return api.waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`, ms); },
      async fill(selector, value) {
        await ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw new Error('no '+${JSON.stringify(selector)});el.focus();el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      },
      async click(selector) { await ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw new Error('no '+${JSON.stringify(selector)});el.click();})()`); await sleep(300); },
      async clickText(text, tag = 'button,a') {
        await ev(`(()=>{const el=[...document.querySelectorAll(${JSON.stringify(tag)})].find(e=>e.textContent.trim()===${JSON.stringify(text)}&&e.offsetParent!==null);if(!el)throw new Error('no element with text '+${JSON.stringify(text)});el.click();})()`);
        await sleep(300);
      },
      async layout() {
        return ev(`(()=>{const w=innerWidth;const wide=[...document.querySelectorAll('body *')].filter(e=>{const b=e.getBoundingClientRect();return b.width>0&&b.right>w+1&&getComputedStyle(e).position!=='fixed'}).slice(0,3).map(e=>e.tagName+'.'+String(e.className).slice(0,40)+':'+Math.round(e.getBoundingClientRect().right));return {w,sw:document.documentElement.scrollWidth,wide,h1:(document.querySelector('h1')||{}).textContent}})()`);
      },
      async shot(path) {
        const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await writeFile(path, Buffer.from(r.result.data, 'base64'));
        return path;
      },
      async viewport(w, h, m) { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: m }); await sleep(300); },
      close,
    };
    return api;
  } catch (err) {
    await discard().catch(() => {});
    throw err;
  }
}
