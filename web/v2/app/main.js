// Product UI shell: hash router, role frames, session and API wiring. Screens come from ../screens/*.js.
// Restore the same-origin HttpOnly session in parallel with public routes.
import { createApiClient } from '../../api.js';
import { ui } from '../kit/ui.js';
import { ROLES, codeAllowedInRole, consumeResetTokenFromLocation, homeSlugFor, navFor, parseHash, url } from './routes.js';
import { errorText } from './actions.js';
import { createNotificationController, installTopbarHook } from './notification-stream.js';
import { registry } from './registry.js';

const doc = globalThis.document;
const loc = globalThis.location;
const h = ui.h;
const mount = doc.getElementById('app');
const backToTop = doc.getElementById('v2-back-to-top') || h('button', {
  id: 'v2-back-to-top', class: 'back-to-top', type: 'button', 'aria-label': 'Cuộn lên đầu trang', hidden: true,
  on: { click: () => globalThis.scrollTo({ top: 0, behavior: globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }) },
}, ui.icon('arrow-line-down', 'back-to-top__icon'));
doc.body.append(backToTop);
const syncBackToTop = () => { backToTop.hidden = globalThis.scrollY <= 320; };
globalThis.addEventListener('scroll', syncBackToTop, { passive: true });
syncBackToTop();

const built = new Set(registry.keys());
const PUBLIC = new Set(['C-01', 'C-04', 'C-05', 'C-06']);
const isPublic = (route) => route.role?.slug === 'chung' && PUBLIC.has(route.code);

const session = { user: null, timer: null };
let sessionRevision = 0;
let restoring = null;
let pendingResetToken = null;

function consumeResetToken() {
  const token = consumeResetTokenFromLocation(loc, globalThis.history);
  if (token) pendingResetToken = token;
}

function clearLocalSession() {
  sessionRevision++;
  session.user = null;
  globalThis.clearTimeout(session.timer);
  notif.resetAll();
}
const api = createApiClient({
  useSessionCookie: true,
  onUnauthorized: () => {
    if (session.user) signOut('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
  },
});
const notif = createNotificationController({
  api,
  url,
  onUnauthorized: () => {
    if (session.user) signOut('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
  },
});
let activeRoleSlug = 'chung';
let activeScreenCode = null;
installTopbarHook(ui, notif, {
  getRoleSlug: () => activeRoleSlug,
  getUser: () => session.user,
  getCurrentCode: () => activeScreenCode,
});

function signIn(data) {
  sessionRevision++;
  session.user = data.user;
  globalThis.clearTimeout(session.timer);
  const left = Date.parse(data.expiresAt) - Date.now();
  if (left > 0 && left < 2 ** 31) session.timer = globalThis.setTimeout(() => signOut('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.'), left);
  void notif.syncAccount(data.user);
}

function signOut(message) {
  sessionRevision++;
  session.user = null;
  globalThis.clearTimeout(session.timer);
  notif.resetAll();
  ui.clearToasts();
  if (message) ui.toast(message, 'error');
  const target = url('chung', 'C-01');
  if (loc.hash === target) void render(true);
  else loc.hash = target;
}

let loggingOut = false;
async function logout() {
  if (loggingOut) return;
  loggingOut = true;
  const btn = doc.getElementById('shell-logout-btn');
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  try {
    await api.request('POST', '/api/auth/logout', { auth: true });
  } catch (error) {
    if (error.status !== 401) {
      ui.toast(errorText(error), 'error');
      return;
    }
  } finally {
    loggingOut = false;
    if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
  }
  signOut();
}

// Reload the signed-in user (roles change after an admin approves a role request).
async function refreshUser() {
  const rev = sessionRevision;
  const { data } = await api.request('GET', '/api/me', { auth: true });
  if (rev === sessionRevision && data?.user) {
    session.user = data.user;
    void notif.syncAccount(data.user);
  }
  return data.user;
}

function homeHash() {
  const slug = homeSlugFor(session.user);
  if (!slug) return url('chung', 'C-02');
  const first = navFor(slug, null, built)[0];
  return first ? first.href : url('chung', 'C-02');
}

function frame(route, screen, body, action, titleOverride, shell = {}) {
  const role = route.role;
  const code = screen?.code;
  const nav = navFor(role.slug, code, built);
  const current = nav.find((n) => n.current);
  const isRoot = Boolean(current && current.code === code);
  const back = screen?.back ?? (nav.length
    ? (isRoot ? null : { href: (current || nav[0]).href })
    : (session.user && code !== 'C-02' ? { href: homeHash(), label: 'Về trang chính' } : null));
  const isAuthScreen = role.slug === 'chung' && code === 'C-01';
  const hasOwnAuthHeading = Boolean(body?.classList?.contains('auth-wrap'));
  const title = role.frame === 'mobile' && !hasOwnAuthHeading ? titleOverride || screen?.title || 'Không tìm thấy' : null;
  const authHeaderCta = isAuthScreen
    ? (route.params?.buoc === 'dang-ky'
      ? { href: url('chung', 'C-01', route.params?.tiep ? { tiep: route.params.tiep } : {}), label: 'Đã có tài khoản? Đăng nhập' }
      : { href: url('chung', 'C-01', { buoc: 'dang-ky', tiep: route.params?.tiep }), label: 'Đăng ký tài khoản' })
    : null;
  const catalogLogin = role.slug === 'chung' && !session.user && ['C-04', 'C-05', 'C-06'].includes(code)
    ? h('a', { class: 'btn btn--secondary catalog-header-login', href: url('chung', 'C-01', {
      tiep: code === 'C-06' && route.params?.id ? url('chung', 'C-06', { id: route.params.id }).slice(1) : null,
    }) }, 'Đăng nhập')
    : null;
  const deskRole = role.frame === 'desk';
  const primaryNav = role.slug !== 'chung';
  // Desktop role screens supply the only H1 in their content.
  if (deskRole) {
    const heading = body?.matches('h1') ? body : body?.querySelector('h1');
    if (heading && !heading.hasAttribute('tabindex')) heading.tabIndex = -1;
  }
  const who = session.user ? h('a', {
    id: 'shell-account-link', class: 'btn btn--ghost shell-account', href: url(role.slug, 'C-02'),
    'aria-label': 'Tài khoản', title: `${session.user.name} · ${role.name}`,
  }, ui.icon(role.slug === 'quan-tri' ? 'shield-check' : 'user')) : (authHeaderCta
    ? h('a', { class: 'btn btn--secondary auth-header-cta', href: authHeaderCta.href }, authHeaderCta.label)
    : catalogLogin);
  const publicBaseNav = [
    { href: '/landing/', label: 'Trang chủ', icon: 'house' },
    { href: url('chung', 'C-05'), label: 'Danh mục dịch vụ', icon: 'tractor', current: (code === 'C-05' || code === 'C-06') && route.params?.xem !== 'so-sanh-htx' },
    { href: url('chung', 'C-05', { xem: 'so-sanh-htx' }), label: 'So sánh HTX', icon: 'scales', current: code === 'C-05' && route.params?.xem === 'so-sanh-htx' },
  ];
  const publicAuthLinks = !session.user ? [
    { href: url('chung', 'C-01', { tiep: code === 'C-06' && route.params?.id ? url('chung', 'C-06', { id: route.params.id }).slice(1) : null }), label: 'Đăng nhập', icon: 'lock-key', current: isAuthScreen && !route.params?.buoc },
  ] : [];
  const desktopNav = role.slug === 'chung'
    ? (authHeaderCta || catalogLogin ? publicBaseNav : [...publicBaseNav, ...publicAuthLinks])
    : role.slug === 'nong-dan' ? nav : nav.filter((n) => n.code !== 'C-02');
  const publicTabs = [...publicBaseNav.map((item) => item.label === 'Danh mục dịch vụ' ? { ...item, label: 'Dịch vụ' } : item), ...publicAuthLinks];
  activeRoleSlug = role.slug === 'chung' ? (homeSlugFor(session.user) || 'chung') : role.slug;
  activeScreenCode = code || null;
  const catalogFooter = body?.classList?.contains('service-catalog') ? h('footer', { class: 'catalog-footer' },
    h('p', null, 'AgriDispatch VN', body.hasAttribute('data-catalog-sample') ? ' · Dữ liệu mẫu minh họa.' : null)) : null;
  // Keep compact mobile topbar uniform across Farmer F-01..F-15 and Operator O-01..O-07; O-08 renders its own body H1.
  const compactHeader = /^(F-(0[1-9]|1[0-5])|O-0[1-7])$/.test(code || '');
  // The four operator task tabs leave account access in the header. Account routes keep their own current tab.
  const operatorTaskTabs = role.slug === 'tho-lai' && code !== 'C-02';
  const tabs = nav.filter((n) => !(operatorTaskTabs && n.code === 'C-02')).map((n) => {
    if (role.slug === 'nong-dan' && n.code === 'F-02') return { ...n, icon: 'plant' };
    if (role.slug === 'nong-dan' && n.code === 'F-07' && shell.orders > 0) {
      return { ...n, label: `${n.label} · ${shell.orders}`, ariaLabel: `Đơn, ${shell.orders} đơn đang theo dõi` };
    }
    if (role.slug === 'tho-lai' && n.code === 'O-06') return { ...n, icon: 'clipboard-text' };
    return n;
  });
  const subtitle = code === 'F-01' && shell.coordinated ? 'Đơn đã ủy quyền HTX'
    : code === 'F-02' && Number.isInteger(shell.fields) ? `${shell.fields} thửa đã khai báo`
    : code === 'O-01' ? session.user?.name : null;
  return ui.deskFrame({ size: role.frame, title, back, nav: desktopNav, tabs: role.slug === 'chung' ? publicTabs : tabs, who,
    logout: session.user ? h('button', { id: 'shell-logout-btn', class: 'btn btn--ghost shell-logout', type: 'button', 'aria-label': 'Đăng xuất', title: 'Đăng xuất', on: { click: logout } }, ui.signOutIcon(), h('span', { class: 'shell-logout__label' }, 'Đăng xuất')) : null, body, action, isRoot, compactHeader,
    subtitle, primaryNav, textTabs: false, roleLabel: null,
    footer: catalogFooter, focused: ['C-01', 'C-04', 'C-06'].includes(code) });
}

let seq = 0;
let lastHash = null;

function makeCtx(route, screen, mySeq) {
  let actionNode = null;
  let titleOverride = null;
  let hash = loc.hash;
  const shell = {};
  const farmerOverview = screen.code === 'F-01' || screen.code === 'F-02';
  const ctx = {
    code: screen.code,
    role: route.role,
    params: route.params || {},
    // Reuse this render's reads only; never show a cached, partial, or cross-account count.
    api: farmerOverview ? { ...api, async request(method, path, options) {
      const result = await api.request(method, path, options);
      if (method !== 'GET' || ctx.stale()) return result;
      const { data } = result;
      const page = /^\/api\/(bookings|fields)\?limit=(\d+)&offset=0$/.exec(path);
      if (page && Array.isArray(data?.items) && data.items.length < Number(page[2])
        && (data.total === undefined || data.total === data.items.length)) {
        if (page[1] === 'fields') shell.fields = data.items.length;
        else if (data.items.every((row) => ['REQUESTED', 'GROUPED', 'ASSIGNED', 'CANCELLED'].includes(row?.state))) {
          shell.orders = data.items.filter((row) => row.state !== 'CANCELLED').length;
        }
      }
      if (screen.code === 'F-01' && /^\/api\/bookings\/[^/]+\/coordinator$/.test(path) && data?.coordinatorId) {
        shell.coordinated = true;
      }
      return result;
    } } : api,
    shell,
    ui,
    h,
    user: session.user,
    built,
    notif,
    session: { signIn, signOut, clearLocalSession, logout, refreshUser, homeHash, isSignedIn: () => Boolean(session.user) },
    authReset: {
      hasToken: () => Boolean(pendingResetToken),
      getToken: () => pendingResetToken,
      clearToken: () => { pendingResetToken = null; },
    },
    url,
    go: (targetHash) => { if (mySeq === seq) loc.hash = targetHash; },
    rerender: () => { if (mySeq === seq) render(true); },
    retryFrom: (trigger) => { if (!ctx.stale()) render(true, trigger); },
    stale: () => mySeq !== seq || loc.hash !== hash,
    consumeHandoff() {
      if (ctx.stale() || !Object.keys(ctx.params).some((key) => key.startsWith('chon-'))) return;
      globalThis.history.replaceState(globalThis.history.state, '', url('htx', 'H-03'));
      hash = loc.hash;
      lastHash = hash;
    },
    toast: ui.toast,
    mounted: false,
    setTitle(title) {
      const nextTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
      if (nextTitle === titleOverride) return;
      titleOverride = nextTitle;
      if (ctx.stale() || !ctx.mounted) return;
      const heading = mount.querySelector('.mbar h1');
      if (heading && route.role.frame === 'mobile') {
        heading.textContent = titleOverride || screen.title || 'Không tìm thấy';
      }
    },
    getTitle: () => titleOverride,
    setAction(node) {
      const old = actionNode;
      actionNode = node || null;
      if (ctx.stale() || !ctx.mounted || old === actionNode) return;
      if (old && old.parentNode && actionNode) {
        if (old.classList.contains('actionbar--above-tab')) actionNode.classList.add('actionbar--above-tab');
        old.parentNode.replaceChild(actionNode, old);
      } else ctx.rerender();
    },
    getAction: () => actionNode,
  };
  return ctx;
}

let currentRouteKey = null;

function captureFocusKey() {
  const active = doc.activeElement;
  // Redrawing the frame closes its popover; restore focus to its invoker, not a now-hidden link.
  const popup = active?.closest('#compact-header-links, #shell-wide-links, #desk-more-nav');
  const el = popup ? mount.querySelector(`[popovertarget="${popup.id}"], [aria-controls="${popup.id}"]`) : active;
  if (!el || el === doc.body || !mount.contains(el)) return null;
  const tag = el.tagName.toLowerCase();
  const id = el.id || '';
  const name = el.getAttribute('name') || '';
  const type = el.getAttribute('type') || '';
  const role = el.getAttribute('role') || '';
  const value = (tag === 'input' && (type === 'radio' || type === 'checkbox')) ? el.value : '';
  const text = (tag === 'button' || tag === 'a') ? (el.textContent || '').trim() : '';

  let index;
  const esc = (s) => (doc.defaultView?.CSS?.escape ? doc.defaultView.CSS.escape(s) : s);
  if (name) {
    const list = Array.from(mount.querySelectorAll(tag + '[name="' + esc(name) + '"]'));
    index = list.indexOf(el);
  } else {
    const list = Array.from(mount.querySelectorAll(tag));
    index = list.indexOf(el);
  }

  return { tag, id, name, type, role, value, text, index };
}

function restoreFocus(key) {
  if (!key) return false;
  let target = null;
  const esc = (s) => (doc.defaultView?.CSS?.escape ? doc.defaultView.CSS.escape(s) : s);
  if (key.id) {
    try {
      target = mount.querySelector('#' + esc(key.id));
    } catch { /* bo qua loi selector */ }
  }
  if (!target && key.name) {
    try {
      const candidates = Array.from(mount.querySelectorAll(key.tag + '[name="' + esc(key.name) + '"]'));
      if (key.value) {
        target = candidates.find((c) => c.value === key.value);
      }
      if (!target && key.index >= 0 && candidates[key.index]) {
        target = candidates[key.index];
      }
      if (!target && candidates.length === 1) {
        target = candidates[0];
      }
    } catch { /* bo qua loi selector */ }
  }
  if (!target && key.role === 'alert') {
    target = mount.querySelector('[role="alert"]:not([hidden])') || mount.querySelector('[role="alert"]');
  }
  if (!target && key.text && (key.tag === 'button' || key.tag === 'a')) {
    const candidates = Array.from(mount.querySelectorAll(key.tag));
    target = candidates.find((c) => (c.textContent || '').trim() === key.text);
  }
  if (!target) {
    const candidates = Array.from(mount.querySelectorAll(key.tag));
    if (key.index >= 0 && candidates[key.index]) {
      target = candidates[key.index];
    }
  }
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
      return doc.activeElement === target;
    } catch {
      return false;
    }
  }
  return false;
}

function paint(node, focusMain, restoreKey, { loading = false, focusHeading = focusMain } = {}) {
  if (focusMain && !loading) node.querySelector('main')?.classList.add('route-enter');
  if (focusMain) globalThis.scrollTo(0, 0);
  mount.replaceChildren(node);
  if (restoreKey && restoreFocus(restoreKey)) return;
  if (focusHeading) {
    const main = doc.getElementById('main');
    const heading = [...node.querySelectorAll('h1[tabindex="-1"]')].find((el) => {
      if (el.hidden || el.closest('[hidden]')) return false;
      const style = doc.defaultView?.getComputedStyle?.(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
      }
      return true;
    });
    (heading || main)?.focus?.({ preventScroll: true });
  }
}

function deny(route, kind, reason) {
  const screen = registry.get('C-04');
  const r = { ...route, role: ROLES[0], params: { loai: kind, ly_do: reason || '' } };
  const ctx = makeCtx(r, screen, seq);
  return frame(r, screen, screen.render(ctx), null);
}

async function render(keepFocus, retryFrom) {
  const hash = loc.hash || '';
  const route = parseHash(hash);
  if (restoring && !session.user && !isPublic(route)) {
    // A public screen can link to a protected one while the cookie check is pending.
    await restoring.catch(() => {});
    if (loc.hash !== hash) return;
  }
  const mySeq = ++seq;
  const focusMain = !keepFocus && hash !== lastHash;
  lastHash = hash;

  if (route.kind === 'home') {
    loc.replace(session.user ? homeHash() : url('chung', 'C-01'));
    return;
  }
  if (route.kind === 'role') {
    const first = navFor(route.role.slug, null, built)[0];
    loc.replace(first ? first.href : url('chung', 'C-04', { loai: 'khong-tim-thay' }));
    return;
  }
  if (route.kind === 'notfound') {
    ui.closeOverlays();
    ui.dispose();
    currentRouteKey = null;
    return paint(deny(route, 'khong-tim-thay', route.reason), focusMain);
  }
  const screen = registry.get(route.code);
  if (!screen || !codeAllowedInRole(route.code, route.role.slug)) {
    ui.closeOverlays();
    ui.dispose();
    currentRouteKey = null;
    return paint(deny(route, 'khong-tim-thay', `Màn ${route.code} chưa có trong vai trò ${route.role.name}`), focusMain);
  }
  if (!PUBLIC.has(route.code) && !session.user) {
    loc.replace(url('chung', 'C-01', { tiep: hash.slice(1) }));
    return;
  }
  if (route.code !== 'C-01' || route.params?.buoc !== 'dat-lai-mat-khau') {
    pendingResetToken = null;
  }
  if (route.role.apiRole && !session.user?.roles?.includes(route.role.apiRole)) {
    ui.closeOverlays();
    ui.dispose();
    currentRouteKey = null;
    return paint(deny(route, 'khong-co-quyen'), focusMain);
  }

  const routeKey = route.role ? `${route.role.slug}:${route.code}` : null;
  if (!keepFocus && routeKey !== currentRouteKey) ui.pruneRouteToasts(route.code === 'F-05');
  const isSameRoute = Boolean(routeKey && routeKey === currentRouteKey);
  const restoreKey = (keepFocus && isSameRoute) ? captureFocusKey() : null;

  ui.closeOverlays();
  ui.dispose();

  const ctx = makeCtx(route, screen, mySeq);
  let body;
  let disposeLoading = null;
  try {
    const out = screen.render(ctx);
    if (out && typeof out.then === 'function') {
      if (ctx.stale()) return;
      if (!keepFocus) {
        // Take only the loading frame's timers and listeners aside, so timers the screen starts while loading survive.
        const t = ui._timers.length, c = ui._cleanups.length;
        paint(frame(route, screen, ui.loading('Đang tải dữ liệu từ máy chủ'), null, ctx.getTitle()), focusMain, null, { loading: true });
        const timers = ui._timers.splice(t), cleanups = ui._cleanups.splice(c);
        disposeLoading = () => {
          timers.forEach((id) => { globalThis.clearInterval(id); globalThis.clearTimeout(id); });
          cleanups.forEach((fn) => { try { fn(); } catch { /* bỏ qua: khung tải đã gỡ */ } });
        };
      }
      body = await out;
      if (ctx.stale()) return;
    } else body = out;
  } catch (error) {
    if (ctx.stale()) return;
    ui.clearToasts();
    body = ui.errorState({ title: 'Chưa tải được màn này', text: errorText(error), retry: () => render(true) });
  } finally {
    disposeLoading?.();
  }
  if (ctx.stale()) return;
  // Retry keeps the old frame while loading. Hand off focus only if the user is still on its button.
  const retryFocused = isSameRoute && retryFrom && doc.activeElement === retryFrom;
  const focusKey = retryFrom
    ? (retryFocused && !body.matches('[role="alert"]') ? null : captureFocusKey())
    : restoreKey;
  paint(frame(route, screen, body, ctx.getAction(), ctx.getTitle(), ctx.shell), focusMain, focusKey,
    { focusHeading: focusMain || retryFocused });
  currentRouteKey = routeKey;
  ctx.mounted = true;
  // Keep the queue selection through a failed load. Only a mounted board consumes it.
  if (route.code === 'H-03' && body.classList?.contains('htx-group')) ctx.consumeHandoff();
}

export { render };
globalThis.addEventListener('offline', () => ui.toast('Mất kết nối mạng. Thao tác chưa được gửi; thử lại khi có mạng.', 'error'));
async function restoreSession() {
  const revision = sessionRevision;
  try {
    const { data } = await api.request('GET', '/api/me', { headers: { Prefer: 'anonymous' } });
    if (data?.user && revision === sessionRevision) {
      signIn(data);
      return true;
    }
  } catch (error) {
    if (error.status !== 401) throw error;
  }
  return false;
}

async function start() {
  consumeResetToken();
  const publicEntry = isPublic(parseHash(loc.hash));
  const onHashChange = () => {
    consumeResetToken();
    render(false);
  };
  restoring = restoreSession().finally(() => { restoring = null; });
  if (publicEntry) {
    globalThis.addEventListener('hashchange', onHashChange);
    // An account-service outage must not take down a public page.
    await Promise.all([render(false), restoring.catch(() => false).then((restored) => {
      if (restored && isPublic(parseHash(loc.hash))) return render(true);
    })]);
    return;
  }
  await restoring;
  globalThis.addEventListener('hashchange', onHashChange);
  await render(false);
}
start().catch((error) => {
  const notice = ui.errorState({ title: 'Không mở được ứng dụng', text: errorText(error) });
  if (mount.querySelector('.app-boot')) mount.querySelector('main').replaceChildren(notice);
  else mount.replaceChildren(notice);
});
