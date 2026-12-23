// Màn công khai C-05 (danh mục dịch vụ) và C-06 (chi tiết dịch vụ). Đọc API công khai, không cần đăng nhập.
// Khách bấm đặt thì sang C-01 kèm đích quay lại là chính chi tiết này.
import { ApiError } from '../../api.js';
import { ui } from '../kit/ui.js';
import { url } from '../app/routes.js';
import { SERVICE_MACHINE_TYPE } from './provider.js';
import { coopCompare, machineType, SERVICE_TYPES } from './coop-compare.js';

const h = ui.h;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Chip text comes only from the API dataLabel; a missing or unknown label never reads as a real price.
const PRICE_CHIP = { synthetic: ['Giá mô phỏng', 'outline', 'flask'], 'real-labelled': ['Giá thật', 'ok', 'seal-check'] };
const UNLABELLED = ['Chưa có nhãn giá', 'idle', 'question'];
export const priceChip = (dataLabel) => Object.hasOwn(PRICE_CHIP, dataLabel) ? PRICE_CHIP[dataLabel] : UNLABELLED;

// Seed services may have no machineType; their fixed code still names the machine. Anything else gets a generic icon.
const MACHINE_ICON = { drone: 'drone', harvester: 'plant', tractor: 'tractor' };
export const serviceIcon = (service) => MACHINE_ICON[service?.machineType || SERVICE_MACHINE_TYPE[service?.code]] || 'wrench';
// Figma 363:12 và 364:71 đặt nhãn máy cạnh đơn giá. Dịch vụ không rõ loại máy thì bỏ hẳn nhãn, không đoán.
const MACHINE_LABEL = { drone: 'Drone', harvester: 'Máy gặt', tractor: 'Máy kéo' };
export const machineLabel = (service) => MACHINE_LABEL[service?.machineType || SERVICE_MACHINE_TYPE[service?.code]] || null;
const chip = (service) => ui.badge(...priceChip(service.dataLabel));

// Nhãn "dịch vụ mẫu" và hộp ghi chú chỉ hiện khi chính API gắn dataLabel synthetic cho dữ liệu.
// Dịch vụ mang giá thật không bị gắn nhãn mẫu, và màn không tự bịa nhãn nguồn nào khác.
export const SAMPLE_BADGE = 'Dịch vụ mẫu';
export const DETAIL_ACTION = 'Xem chi tiết dịch vụ';
export const SAMPLE_NOTICE = {
  catalog: 'Danh mục này chỉ có dịch vụ và giá mô phỏng.',
  mixed: 'Chỉ các thẻ có nhãn Giá mô phỏng mới dùng dữ liệu mẫu.',
  detail: 'Đây là dịch vụ mẫu. Đơn giá chỉ dùng để minh họa.',
};
const isSample = (service) => service?.dataLabel === 'synthetic';
export function catalogNotice(items) {
  if (!items.some(isSample)) return null;
  return items.every(isSample) ? SAMPLE_NOTICE.catalog : SAMPLE_NOTICE.mixed;
}
const sampleNote = (text) => h('p', { class: 'catalog-sample small' }, text);

function price(service) {
  const n = safePriceBigInt(service.pricePerHaVnd);
  return n !== null ? `${ui.fmt.vnd(n)}/ha` : 'Chưa có giá';
}

// Cả thẻ là một liên kết: chạm vào đâu trong thẻ cũng mở chi tiết, không phải bấm đúng chữ.
function serviceCard(service) {
  const machine = machineLabel(service);
  return h('a', { class: 'item item--service', href: url('chung', 'C-06', { id: service.id }) },
    ui.icon(serviceIcon(service)),
    h('div', { class: 'grow stack-sm' },
      h('div', { class: 'service-card__head' }, h('div', { class: 'item__title' }, service.name), chip(service)),
      h('div', { class: 'service-meta small muted' },
        h('span', { class: 'service-meta__price' }, price(service)),
        machine ? h('span', { class: 'service-meta__machine' }, '· ', machine) : null),
      h('span', { class: 'service-card__more' }, DETAIL_ACTION, ui.icon('caret-right'))));
}

function authButtons(next) {
  return h('div', { class: 'catalog-cta' },
    h('p', { class: 'catalog-cta__prompt' }, 'Đăng nhập để đặt dịch vụ'),
    h('div', { class: 'stack-sm catalog-cta__actions' },
      ui.button({ label: 'Đăng nhập', kind: 'primary', size: 'lg', block: true, href: url('chung', 'C-01', { tiep: next }) }),
      ui.button({ label: 'Tạo tài khoản', block: true, href: url('chung', 'C-01', { buoc: 'dang-ky', tiep: next }) })));
}

// These requests only read. Keep the shared uncertain-write guidance out of catalog errors.
function readError(ctx, error) {
  if (!(error instanceof ApiError)) throw error;
  let text;
  if (error.code === 'NETWORK' || error.code === 'TIMEOUT') {
    text = 'Không kết nối được máy chủ. Kiểm tra mạng rồi bấm Thử lại.';
  } else if (error.code === 'DB_UNAVAILABLE' || error.status === 503) {
    text = 'Tạm thời không tải được dữ liệu dịch vụ. Vui lòng thử lại.';
  } else {
    throw error;
  }
  if (!ctx.stale()) ui.clearToasts();
  return ui.errorState({ title: 'Chưa tải được màn này', text, retry: (event) => ctx.retryFrom(event.currentTarget) });
}

export const searchText = (value) => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase();
export function safePriceBigInt(value) {
  if (!['string', 'number', 'bigint'].includes(typeof value) || !/^\d+$/.test(String(value)) || (typeof value === 'number' && !Number.isSafeInteger(value))) return null;
  try { return BigInt(value); } catch { return null; }
}
export function filterServices(items, { type = '', query = '', sort = '' } = {}) {
  const words = searchText(query).trim().split(/\s+/).filter(Boolean);
  const result = items.filter((item) => (!type || machineType(item) === type) && words.every((word) => searchText(`${item.name} ${machineLabel(item) || ''}`).includes(word)));
  if (sort === 'asc' || sort === 'desc') result.sort((a, b) => {
    const left = safePriceBigInt(a.pricePerHaVnd), right = safePriceBigInt(b.pricePerHaVnd);
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
    return (left < right ? -1 : left > right ? 1 : 0) * (sort === 'desc' ? -1 : 1);
  });
  return result;
}
async function catalog(ctx) {
  const items = [];
  let partial = false;
  try {
    for (let page = 0; page < 5; page++) {
      const { data } = await ctx.api.request('GET', `/api/services?limit=100&offset=${page * 100}`);
      if (ctx.stale()) return h('div');
      const batch = Array.isArray(data?.items) ? data.items : [];
      items.push(...batch);
      if (batch.length < 100) break;
      if (page === 4) partial = true;
    }
  } catch (error) {
    return readError(ctx, error);
  }
  const noCompare = () => ctx.params.xem === 'so-sanh-htx' ? h('p', { role: 'status' }, 'Chưa có bảng so sánh HTX minh họa cho danh mục hiện tại.') : null;
  if (!items.length) return h('div', { class: 'stack service-catalog' }, h('p', { class: 'catalog-count', 'aria-live': 'polite' }, 'Tổng cộng 0 dịch vụ · Đang hiển thị 0 / 0'), ui.empty({ icon: 'tractor', title: 'Chưa có dịch vụ nào đang mở', text: 'Danh mục sẽ hiện ở đây khi có dịch vụ được mở.' }), noCompare());
  const list = ui.list([]);
  list.classList.add('list--grid');
  const state = { type: Object.hasOwn(SERVICE_TYPES, ctx.params.loai) ? ctx.params.loai : '', query: '', sort: '' };
  const count = h('p', { class: 'catalog-count', 'aria-live': 'polite' });
  const empty = h('p', { class: 'catalog-empty', hidden: true, role: 'status' }, 'Không có dịch vụ khớp bộ lọc. Thử từ khóa khác hoặc xóa bộ lọc.');
  const query = ui.input({ type: 'search', name: 'catalog-search', placeholder: 'Ví dụ: may gat' });
  const sort = ui.select({ name: 'catalog-sort', options: [['', 'Mặc định'], ['asc', 'Giá thấp đến cao'], ['desc', 'Giá cao đến thấp']] });
  const reset = ui.button({ label: 'Xóa bộ lọc', kind: 'secondary', onClick: () => {
    state.type = ''; state.query = ''; state.sort = ''; query.value = ''; sort.value = ''; update(); query.focus();
  } });
  const chips = h('div', { class: 'catalog-filter-chips', role: 'group', 'aria-label': 'Nhóm máy' },
    [['', 'Tất cả'], ...Object.entries(SERVICE_TYPES)].map(([type, label]) => h('button', {
      class: 'btn btn--secondary', type: 'button', 'data-machine-filter': type, 'aria-pressed': String(type === state.type),
      on: { click: () => { state.type = type; update(); } },
    }, label)));
  function update() {
    const shown = filterServices(items, state);
    count.textContent = partial
      ? `Đã tải ${items.length} dịch vụ (còn thêm) · Đang hiển thị ${shown.length}`
      : `Tổng cộng ${items.length} dịch vụ · Đang hiển thị ${shown.length} / ${items.length}`;
    list.replaceChildren(...shown.map((service) => h('li', null, serviceCard(service))));
    empty.hidden = shown.length > 0;
    reset.hidden = !state.type && !state.query && !state.sort;
    for (const button of chips.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.machineFilter === state.type));
  }
  query.addEventListener('input', () => { state.query = query.value; update(); });
  sort.addEventListener('change', () => { state.sort = sort.value; update(); });
  update();
  const compare = coopCompare({ services: items, type: state.type });
  if (compare && ctx.params.xem === 'so-sanh-htx') {
    const timer = globalThis.setTimeout(() => {
      if (!ctx.stale() && compare.isConnected) compare.scrollIntoView({ block: 'start', behavior: globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }, 100);
    ui._cleanups.push(() => globalThis.clearTimeout(timer));
  }
  const notice = catalogNotice(items);
  const guest = !ctx.session.isSignedIn();
  const compareFirst = ctx.params.xem === 'so-sanh-htx';
  const compareBlock = compare || noCompare();
  return h('div', { class: 'stack service-catalog', 'data-catalog-sample': items.every(isSample) },
    h('p', { class: 'muted catalog-intro' },
      guest ? h('span', { class: 'catalog-intro__mobile' }, 'Chạm vào thẻ dịch vụ để xem chi tiết. Bạn cần đăng nhập khi đặt dịch vụ.') : null,
      h('span', { class: guest ? 'catalog-intro__desktop' : null }, 'Chọn một dịch vụ để xem chi tiết.')),
    compareFirst ? compareBlock : null,
    notice ? sampleNote(notice) : null,
    count,
    h('section', { class: 'catalog-filters stack-sm', 'aria-label': 'Bộ lọc dịch vụ' }, chips,
      h('div', { class: 'catalog-filter-inputs' }, ui.field({ label: 'Tìm theo tên dịch vụ hoặc loại máy', input: query }), ui.field({ label: 'Sắp xếp', input: sort })), reset),
    list, empty,
    compareFirst ? null : compareBlock,
    guest ? authButtons(null) : null);
}

async function detail(ctx) {
  const id = UUID.test(ctx.params.id || '') ? ctx.params.id.toLowerCase() : null;
  const missing = ui.empty({ icon: 'question', title: 'Không tìm thấy dịch vụ', text: 'Dịch vụ này không tồn tại hoặc đã ngừng mở.' });
  if (!id) {
    if (!ctx.stale()) ui.clearToasts();
    return missing;
  }
  let service;
  try {
    ({ data: { service } } = await ctx.api.request('GET', `/api/services/${id}`));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      if (!ctx.stale()) ui.clearToasts();
      return missing;
    }
    return readError(ctx, error);
  }
  const here = `/chung/C-06?id=${service.id}`;
  let order;
  if (!ctx.session.isSignedIn()) order = authButtons(here);
  else if (ctx.user?.roles?.includes('farmer')) order = ui.button({ label: 'Đặt dịch vụ này', kind: 'primary', size: 'lg', block: true, icon: 'tractor', href: url('nong-dan', 'F-05', { service: service.id }) });
  else order = ui.banner({ tone: 'info', title: 'Đặt dịch vụ cần vai trò nông dân', text: 'Xin thêm vai trò ở mục Tài khoản.', action: ui.button({ label: 'Tài khoản và vai trò', href: url('chung', 'C-02') }) });
  const sample = isSample(service);
  return h('div', { class: 'stack service-catalog', 'data-catalog-sample': sample },
    ui.card({ title: h('span', { class: 'service-title' }, ui.icon(serviceIcon(service)), h('span', null, service.name), sample ? ui.badge(SAMPLE_BADGE, 'outline') : null), body: h('div', { class: 'stack-sm' },
      service.description ? h('p', { class: 'catalog-description' }, service.description) : null,
      h('dl', { class: 'catalog-price' },
        h('div', null, h('dt', { class: 'small muted' }, 'Đơn giá'), h('dd', { class: 'catalog-price__amount' }, price(service))),
        h('div', null, h('dt', { class: 'small muted' }, 'Nguồn giá'), h('dd', null, chip(service)))),
      h('p', { class: 'small muted' }, 'Nền tảng không giữ hay chuyển tiền. Việc đặt dịch vụ chỉ tạo đơn, chưa thỏa thuận giá hay điều máy.')) }),
    sample ? sampleNote(SAMPLE_NOTICE.detail) : null,
    sample && machineType(service) ? ui.link('So sánh giá tham chiếu giữa các HTX (minh họa)', url('chung', 'C-05', { xem: 'so-sanh-htx', loai: machineType(service) }), 'scales') : null,
    order);
}

export const screens = [
  { code: 'C-05', title: 'Danh mục dịch vụ', render: catalog },
  { code: 'C-06', title: 'Chi tiết dịch vụ', render: detail, back: { href: url('chung', 'C-05'), label: 'Quay lại danh mục dịch vụ', mobileLabel: true } },
];
