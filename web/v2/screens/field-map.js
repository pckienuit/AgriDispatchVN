// Leaflet map for drawing a field boundary (F-03). Leaflet is vendored in web/v2/vendor/leaflet because the CSP
// only allows scripts from this origin; it loads on first use so screens without a map never fetch tiles.
import { AREA_UNITS, measurePolygon } from '../../gis-geometry.js';
import { ui } from '../kit/ui.js';
import { formatPoint, parseVertices } from './field-boundary.js';

const { h } = ui;
const MAX_VERTICES = 100;
// Cần Thơ: only a starting view before the farmer draws or a saved ring is loaded.
const DEFAULT_VIEW = { center: [10.03, 105.77], zoom: 15 };
export const BASE_LAYERS = {
  sat: {
    label: 'Ảnh vệ tinh',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Ảnh vệ tinh © Esri, Maxar, Earthstar Geographics và cộng đồng người dùng GIS',
  },
  osm: {
    label: 'Bản đồ OSM',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">Những người đóng góp OpenStreetMap</a>',
  },
};

const round7 = (n) => Number(n.toFixed(7));
export const ringOf = (points) => ({ type: 'Polygon', coordinates: [[...points, points[0]]] });

// Same formula and units as the API (web/gis-geometry.js is the server module), so the preview equals the saved area.
export function measureDraft(points) {
  if (points.length < 3) return { ok: false, text: `Cần ít nhất 3 đỉnh để thành thửa, hiện có ${points.length}.` };
  if (points.length > MAX_VERTICES) return { ok: false, text: `Tối đa ${MAX_VERTICES} đỉnh.` };
  try {
    const { calculatedAreaM2 } = measurePolygon(ringOf(points));
    return { ok: true, areaM2: calculatedAreaM2 };
  } catch {
    return { ok: false, text: 'Ranh chưa hợp lệ: các cạnh cắt nhau, có đỉnh trùng hoặc gấp ngược, hoặc diện tích vượt 10.000.000 m².' };
  }
}

export function areaText(areaM2) {
  const { num } = ui.fmt;
  return `${num(areaM2, 0)} m² · ${num(areaM2 / AREA_UNITS.haConversionM2, 2)} ha · ${num(areaM2 / AREA_UNITS.congConversionM2, 1)} công`;
}

let leafletReady = null;
export function loadLeaflet() {
  if (globalThis.L) return Promise.resolve(globalThis.L);
  leafletReady ??= new Promise((resolve, reject) => {
    const doc = globalThis.document;
    if (!doc.querySelector('link[data-leaflet]')) {
      const css = doc.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'vendor/leaflet/leaflet.css';
      css.dataset.leaflet = '';
      doc.head.append(css);
    }
    const script = doc.createElement('script');
    script.src = 'vendor/leaflet/leaflet.js';
    script.onload = () => resolve(globalThis.L);
    script.onerror = () => {
      script.remove();
      leafletReady = null;
      reject(new Error('Không tải được thư viện bản đồ.'));
    };
    doc.head.append(script);
  });
  return leafletReady;
}

// o: { points: [[lng, lat]], onChange(points, measure) }. Points stay in GeoJSON order [lng, lat], 7 decimals.
export function fieldMap(o = {}) {
  const state = { points: (o.points || []).map(([lng, lat]) => [lng, lat]), selected: null, layer: 'sat' };
  let L = null;
  let map = null;
  let ring = null;
  let markers = [];
  const tiles = {};

  const canvas = h('div', { class: 'map field-map__canvas', role: 'application',
    'aria-label': 'Bản đồ vẽ ranh thửa. Bấm lên bản đồ để thêm đỉnh, kéo đỉnh để dời, bấm vào đỉnh để chọn.' });
  const status = h('p', { class: 'field-map__status', 'aria-live': 'polite' });
  const loadBox = h('div', { class: 'stack-sm' });
  const layerBox = h('div');
  const text = ui.textarea({ name: 'boundaryText', rows: 4, maxlength: 4800 });
  const textError = h('p', { class: 'msg msg--error', role: 'alert', hidden: true });
  const removeSelected = ui.button({ label: 'Xóa đỉnh đang chọn', kind: 'secondary', icon: 'x', onClick: () => removeAt(state.selected) });
  const removeLast = ui.button({ label: 'Xóa đỉnh vừa thêm', kind: 'secondary', icon: 'arrow-u-up-left', onClick: () => removeAt(state.points.length - 1) });
  const clearAll = ui.button({ label: 'Vẽ lại từ đầu', kind: 'secondary', icon: 'trash', onClick: () => { state.points = []; state.selected = null; changed(); } });

  function layerButtons() {
    ui.clear(layerBox);
    layerBox.append(ui.segmented({
      label: 'Lớp bản đồ',
      value: state.layer,
      items: Object.entries(BASE_LAYERS).map(([value, layer]) => ({ value, label: layer.label })),
      onChange(value) {
        if (value === state.layer) return;
        if (map) {
          map.removeLayer(tiles[state.layer]);
          tiles[value].addTo(map);
        }
        state.layer = value;
        layerButtons();
      },
    }));
  }

  function drawMap() {
    if (!map) return;
    ring.setLatLngs(state.points.map(([lng, lat]) => [lat, lng]));
    markers.forEach((m) => m.remove());
    markers = state.points.map(([lng, lat], i) => L.marker([lat, lng], {
      draggable: true,
      keyboard: true,
      title: `Đỉnh ${i + 1}`,
      alt: `Đỉnh ${i + 1}`,
      icon: L.divIcon({ className: `field-map__vertex${i === state.selected ? ' is-selected' : ''}`, iconSize: [18, 18] }),
    })
      .on('click', () => { state.selected = i; changed(); })
      .on('drag', (e) => {
        const p = e.target.getLatLng();
        state.points[i] = [round7(p.lng), round7(p.lat)];
        ring.setLatLngs(state.points.map(([x, y]) => [y, x]));
      })
      .on('dragend', () => { state.selected = i; changed(); })
      .addTo(map));
  }

  function changed({ fromText = false } = {}) {
    const result = measureDraft(state.points);
    const n = state.points.length;
    status.textContent = n === 0
      ? 'Chưa có đỉnh nào. Bấm lên bản đồ tại các góc thửa, theo thứ tự vòng quanh bờ.'
      : `${n} đỉnh. ${result.ok ? `Diện tích tạm tính: ${areaText(result.areaM2)}.` : result.text}`;
    status.className = `field-map__status${n && !result.ok ? ' field-map__status--error' : ''}`;
    removeSelected.disabled = state.selected === null || state.selected >= n;
    removeLast.disabled = n === 0;
    clearAll.disabled = n === 0;
    if (!fromText) {
      text.value = state.points.map(formatPoint).join('\n');
      textError.hidden = true;
    }
    drawMap();
    o.onChange?.(state.points, result);
  }

  function add(point) {
    if (state.points.length >= MAX_VERTICES) {
      status.textContent = `Đã đủ ${MAX_VERTICES} đỉnh, không thêm được nữa.`;
      return;
    }
    state.points.push(point);
    state.selected = null;
    changed();
  }

  function removeAt(i) {
    if (i === null || i < 0 || i >= state.points.length) return;
    state.points.splice(i, 1);
    state.selected = null;
    changed();
  }

  text.addEventListener('input', () => {
    if (!text.value.trim()) {
      state.points = [];
      changed({ fromText: true });
      return;
    }
    try {
      state.points = parseVertices(text.value);
      textError.hidden = true;
      state.selected = null;
      changed({ fromText: true });
      fitToPoints();
    } catch (error) {
      textError.textContent = error.message;
      textError.hidden = false;
    }
  });

  function fitToPoints() {
    if (map && state.points.length) map.fitBounds(state.points.map(([lng, lat]) => [lat, lng]), { padding: [24, 24], maxZoom: 18 });
  }

  async function mount() {
    ui.clear(loadBox);
    loadBox.append(ui.loading('Đang tải bản đồ'));
    try {
      L = await loadLeaflet();
    } catch {
      ui.clear(loadBox);
      loadBox.append(ui.note({ tone: 'error', text: 'Chưa tải được bản đồ. Kiểm tra mạng rồi thử lại; vẫn có thể nhập tọa độ bằng chữ bên dưới.' }),
        ui.button({ label: 'Tải lại bản đồ', kind: 'secondary', icon: 'map-trifold', onClick: mount }));
      return;
    }
    ui.clear(loadBox);
    if (map || !canvas.isConnected) return;
    map = L.map(canvas, { zoomControl: true });
    map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    for (const [key, layer] of Object.entries(BASE_LAYERS)) {
      tiles[key] = L.tileLayer(layer.url, { attribution: layer.attribution, maxZoom: 19, subdomains: 'abc' });
    }
    tiles[state.layer].addTo(map);
    // Leaflet paints SVG strokes from options, so read the theme token instead of hard-coding a color.
    const ink = globalThis.getComputedStyle(globalThis.document.documentElement).getPropertyValue('--ink').trim() || 'currentColor';
    ring = L.polygon([], { color: ink, weight: 3, fillColor: ink, fillOpacity: 0.15 }).addTo(map);
    map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom);
    fitToPoints();
    map.on('click', (e) => add([round7(e.latlng.lng), round7(e.latlng.lat)]));
    ui._cleanups.push(() => { map?.remove(); map = null; });
    drawMap();
  }

  layerButtons();
  changed();

  const el = h('div', { class: 'field-map farmer-map stack-sm' },
    layerBox,
    loadBox,
    canvas,
    status,
    h('div', { class: 'btn-row' }, removeSelected, removeLast, clearAll),
    h('details', { class: 'field-map__text' },
      h('summary', null, 'Xem hoặc nhập tọa độ bằng chữ'),
      ui.field({ label: 'Tọa độ các đỉnh', input: text,
        hint: 'Mỗi dòng một cặp kinh độ, vĩ độ. Dùng dấu chấm cho phần thập phân; không cần lặp lại đỉnh đầu.' }),
      textError));

  whenAttached(canvas, mount);

  return {
    el,
    points: () => state.points.map(([lng, lat]) => [lng, lat]),
    measure: () => measureDraft(state.points),
  };
}

// Leaflet needs the container in the document to measure it; wait for the screen to be painted.
function whenAttached(node, fn, tries = 120) {
  if (node.isConnected) fn();
  else if (tries > 0) globalThis.requestAnimationFrame(() => whenAttached(node, fn, tries - 1));
}

// View-only map of field centroids for HTX (H-02, H-03). show(pins) with pins [{ id, lat, lng, label, tone, text }],
// tone '' | 'ok' | 'sel' maps to the house .map-pin classes. focus(ids) zooms to those pins.
export function pinMap({ label }) {
  const canvas = h('div', { class: 'map', role: 'region', 'aria-label': label });
  const loadBox = h('div', { class: 'stack-sm' });
  let L = null;
  let map = null;
  let layer = null;
  let pins = [];

  const bounds = (list) => list.map((p) => [p.lat, p.lng]);
  function fit(list) {
    if (!map || !list.length) return;
    if (list.length === 1) map.setView([list[0].lat, list[0].lng], 17);
    else map.fitBounds(bounds(list), { padding: [32, 32], maxZoom: 17 });
  }
  function draw() {
    if (!map) return;
    layer.clearLayers();
    for (const p of pins) {
      L.marker([p.lat, p.lng], {
        title: p.label,
        alt: p.label,
        keyboard: false,
        icon: L.divIcon({ className: `map-pin${p.tone ? ` map-pin--${p.tone}` : ''}`, iconSize: [34, 34], html: h('span', null, p.text || '') }),
      }).bindTooltip(h('span', null, p.label)).addTo(layer);
    }
  }

  async function mount() {
    ui.clear(loadBox);
    loadBox.append(ui.loading('Đang tải bản đồ'));
    try {
      L = await loadLeaflet();
    } catch {
      ui.clear(loadBox);
      loadBox.append(ui.note({ tone: 'error', text: 'Chưa tải được bản đồ. Danh sách bên dưới vẫn dùng được; kiểm tra mạng rồi thử lại.' }),
        ui.button({ label: 'Tải lại bản đồ', kind: 'secondary', icon: 'map-trifold', onClick: mount }));
      return;
    }
    ui.clear(loadBox);
    if (map || !canvas.isConnected) return;
    map = L.map(canvas);
    map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    const tiles = Object.fromEntries(Object.values(BASE_LAYERS).map((b) => [b.label,
      L.tileLayer(b.url, { attribution: b.attribution, maxZoom: 19, subdomains: 'abc' })]));
    tiles[BASE_LAYERS.sat.label].addTo(map);
    L.control.layers(tiles, null, { collapsed: false }).addTo(map);
    layer = L.layerGroup().addTo(map);
    map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom);
    ui._cleanups.push(() => { map?.remove(); map = null; });
    draw();
    fit(pins);
  }

  whenAttached(canvas, mount);

  return {
    el: h('div', { class: 'stack-sm' }, loadBox, canvas),
    show(list, { refit = false } = {}) {
      const first = !pins.length;
      pins = list;
      draw();
      if (first || refit) fit(pins);
    },
    focus(ids) { fit(pins.filter((p) => ids.includes(p.id))); },
  };
}
