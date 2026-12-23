// Standalone reference examples. Never mix these rows into API services or booking payloads.
import { ui } from '../kit/ui.js';
import { SERVICE_MACHINE_TYPE } from './provider.js';
const h = ui.h;
export const COMPARE_NOTICE = 'Dữ liệu minh họa · Giá tham chiếu mô phỏng';
export const SERVICE_TYPES = { harvester: 'Máy gặt', drone: 'Drone', tractor: 'Máy kéo' };
export const machineType = (service) => service?.machineType || SERVICE_MACHINE_TYPE[service?.code] || null;
export const comparisonTypes = (services) => [...new Set(services.filter((s) => s.dataLabel === 'synthetic').map(machineType).filter((type) => Object.hasOwn(SERVICE_TYPES, type)))];
export const COOPS = [
  { name: 'HTX Đồng Xanh', locality: 'An Giang (minh họa)', rates: { harvester: 3200000, drone: 180000, tractor: 1200000 }, cluster: 'Gom từ 15 ha; đường rộng từ 3 m', fee: 150000, mud: 500000, tag: 'Gom cụm diện tích lớn' },
  { name: 'HTX Phù Sa', locality: 'Đồng Tháp (minh họa)', rates: { harvester: 3400000, drone: 200000, tractor: 1300000 }, cluster: 'Gom từ 10 ha; kiểm tra nền đường trước', fee: 100000, mud: 100000, tag: 'Phù hợp ruộng lầy/lúa đổ' },
  { name: 'HTX Bình Minh', locality: 'Cần Thơ (minh họa)', rates: { harvester: 3500000, drone: 220000, tractor: 1400000 }, cluster: 'Gom từ 5 ha; nhận thửa nhỏ khi cùng tuyến', fee: 0, mud: 400000, tag: 'Linh hoạt thửa nhỏ' },
  { name: 'HTX Mùa Vàng', locality: 'Vĩnh Long (minh họa)', rates: { harvester: 3200000, drone: 180000, tractor: 1200000 }, cluster: 'Gom từ 20 ha; có bãi lên xuống máy', fee: 200000, mud: 450000, tag: 'Gom cụm cùng tuyến' },
];
// 1 công tầm cắt = 1.296 m²; round half up to nearest 1.000 đồng, without float arithmetic.
export const congPriceVnd = (pricePerHa) => ((BigInt(pricePerHa) * 1296n + 5000000n) / 10000000n) * 1000n;
export function areaM2FromHa(value) {
  if (!/^\d{1,5}(?:[.,]\d{1,4})?$/.test(String(value))) return null;
  const [whole, fraction = ''] = String(value).replace(',', '.').split('.');
  const m2 = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
  return m2 > 0n && m2 <= 100000000n ? m2 : null;
}
export function referenceTotal(coop, type, areaM2, muddy) {
  return (BigInt(coop.rates[type] + (muddy ? coop.mud : 0)) * areaM2 + 5000n) / 10000n + BigInt(coop.fee);
}
export function coopCompare({ services, type, area = '1' }) {
  const types = comparisonTypes(services);
  if (!types.length) return null;
  let selected = types.includes(type) ? type : types[0];
  const service = ui.select({ name: 'compare-type', value: selected, options: types.map((key) => [key, SERVICE_TYPES[key]]) });
  const size = ui.input({ name: 'compare-area', type: 'text', inputmode: 'decimal', value: String(area) });
  const condition = ui.select({ name: 'compare-condition', options: [['normal', 'Bình thường'], ['mud', 'Lúa đổ hoặc đất lầy']] });
  const status = h('p', { id: 'compare-area-status', class: 'small', 'aria-live': 'polite' });
  const body = h('tbody');
  const table = h('table', { class: 'coop-table' },
    h('caption', { class: 'sr-only' }, 'Đơn giá và tổng chi phí tham chiếu của 4 HTX minh họa'),
    h('thead', null, h('tr', null, ['HTX minh họa', 'Đơn giá', 'Điều kiện & phụ phí', 'Tổng chi phí ước tính tham chiếu'].map((text) => h('th', { scope: 'col' }, text)))), body);
  function update() {
    selected = service.value;
    const areaM2 = areaM2FromHa(size.value);
    const muddy = condition.value === 'mud';
    size.setAttribute('aria-invalid', areaM2 === null ? 'true' : 'false');
    if (areaM2 === null) size.setAttribute('aria-describedby', status.id);
    else size.removeAttribute('aria-describedby');
    status.textContent = areaM2 === null ? 'Nhập diện tích lớn hơn 0 đến 10.000 ha, tối đa 4 số thập phân.' : 'Ước tính đã gồm phụ phí minh họa bên dưới, chưa xác nhận đủ điều kiện gom cụm/đường vào và không phải báo giá hay xác nhận nhận việc. Giá/công làm tròn đến nghìn đồng.';
    const totals = areaM2 === null ? [] : COOPS.map((coop) => referenceTotal(coop, selected, areaM2, muddy));
    const best = totals.length ? totals.reduce((a, b) => a < b ? a : b) : null;
    const low = Math.min(...COOPS.map((coop) => coop.rates[selected]));
    body.replaceChildren(...COOPS.map((coop, i) => h('tr', { class: totals[i] === best && best !== null ? 'coop-best' : null },
      h('th', { scope: 'row', 'data-label': 'HTX minh họa' }, coop.name, h('p', { class: 'small muted' }, coop.locality),
        h('p', { class: 'small' }, coop.tag), coop.rates[selected] === low ? ui.badge('Đơn giá thấp nhất', 'ok') : null),
      h('td', { 'data-label': 'Đơn giá' }, h('div', { class: 'price-highlight' }, `${ui.fmt.vnd(coop.rates[selected])}/ha`), h('p', { class: 'small' }, `${ui.fmt.vnd(congPriceVnd(coop.rates[selected]))}/công tầm cắt 1.296 m²`)),
      h('td', { 'data-label': 'Điều kiện & phụ phí' }, h('p', null, coop.cluster), h('p', { class: 'small' }, `Phí di chuyển: ${ui.fmt.vnd(coop.fee)}/lần. Ruộng lầy/lúa đổ: +${ui.fmt.vnd(coop.mud)}/ha.`)),
      h('td', { 'data-label': 'Tổng ước tính' }, h('strong', { class: 'price-highlight' }, areaM2 === null ? 'Chưa đủ diện tích' : ui.fmt.vnd(totals[i])), totals[i] === best && best !== null ? h('p', { class: 'small' }, 'Tổng tham chiếu thấp nhất theo lựa chọn, cần HTX xác nhận điều kiện' ) : null))));
  }
  service.addEventListener('change', update);
  size.addEventListener('input', update);
  size.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.preventDefault(); });
  condition.addEventListener('change', update);
  update();
  return h('section', { id: 'so-sanh-htx', class: 'coop-compare stack', 'aria-label': 'So sánh HTX' },
    h('h2', null, 'So sánh HTX'), ui.badge(COMPARE_NOTICE, 'outline'),
    h('p', { class: 'small' }, 'Tên HTX, địa bàn và giá dưới đây đều là ví dụ, chỉ áp dụng cho dịch vụ mô phỏng. Giá thực tế do HTX và nông dân xác nhận trực tiếp; cần kiểm tra đường vào và điều kiện gom cụm.'),
    h('div', { class: 'compare-controls' }, ui.field({ label: 'Loại dịch vụ', input: service }), ui.field({ label: 'Diện tích dự kiến (ha)', input: size }), ui.field({ label: 'Tình trạng ruộng', input: condition })),
    status, table);
}
