import { apiButton, apiForm } from '../app/actions.js';
import { url } from '../app/routes.js';
import { ui } from '../kit/ui.js';

const h = ui.h;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = (value) => typeof value === 'string' && value.trim().length > 0 && [...value.trim()].length <= 120;
const CODE = /^[A-Z0-9-]{2,32}$/;

function checkTerritory(row) {
  return row && UUID.test(row.id) && UUID.test(row.coopId) && NAME(row.provinceName) && NAME(row.communeName)
    && CODE.test(row.provinceCode) && CODE.test(row.communeCode);
}
export function territoryInput(values) {
  const input = {
    provinceName: String(values.provinceName || '').trim(),
    provinceCode: String(values.provinceCode || '').trim().toUpperCase(),
    communeName: String(values.communeName || '').trim(),
    communeCode: String(values.communeCode || '').trim().toUpperCase(),
  };
  const invalid = !NAME(input.provinceName) || !NAME(input.communeName) || !CODE.test(input.provinceCode) || !CODE.test(input.communeCode);
  return invalid ? { error: 'Nhập tên và mã tỉnh, xã hợp lệ.', payload: null } : { error: null, payload: input };
}

async function adminTerritories(ctx) {
  const accounts = await ctx.api.request('GET', '/api/admin/coops', { auth: true });
  const coops = accounts.data?.items || [];
  const selectedId = ctx.params.coop;
  const selected = coops.find((coop) => coop.userId === selectedId) || coops[0];
  if (!selected) return h('div', { class: 'stack' }, ui.screenHead({ title: 'Địa bàn HTX', sub: 'Chọn HTX đã được duyệt để quản lý địa bàn.' }), ui.empty({ icon: 'map-pin', title: 'Chưa có HTX được duyệt', text: 'Các HTX đã duyệt vai trò sẽ hiện tại đây.' }));
  const { data } = await ctx.api.request('GET', `/api/admin/coops/${selected.userId}/territories`, { auth: true });
  const territories = Array.isArray(data?.items) ? data.items.filter(checkTerritory) : null;
  if (!territories) throw new Error('Máy chủ trả về danh sách địa bàn không hợp lệ.');
  const select = ui.select({ name: 'coop', value: selected.userId, options: coops.map((coop) => [coop.userId, coop.userName]) });
  select.addEventListener('change', () => ctx.go(url('quan-tri', 'A-02', { coop: select.value })));
  const provinceName = ui.input({ name: 'provinceName', maxlength: 120 });
  const provinceCode = ui.input({ name: 'provinceCode', maxlength: 32 });
  const communeName = ui.input({ name: 'communeName', maxlength: 120 });
  const communeCode = ui.input({ name: 'communeCode', maxlength: 32 });
  const form = apiForm({
    submitLabel: 'Gán xã cho HTX',
    fields: [
      ui.field({ label: 'HTX', input: select }),
      ui.field({ label: 'Tên tỉnh', required: true, input: provinceName }),
      ui.field({ label: 'Mã tỉnh', hint: 'Mã do quản trị viên nhập, 2-32 ký tự A-Z, 0-9 hoặc dấu gạch nối.', required: true, input: provinceCode }),
      ui.field({ label: 'Tên xã', required: true, input: communeName }),
      ui.field({ label: 'Mã xã', hint: 'Mã do quản trị viên nhập, 2-32 ký tự A-Z, 0-9 hoặc dấu gạch nối.', required: true, input: communeCode }),
      ui.note({ tone: 'info', text: 'Tên và mã địa bàn do quản trị viên nhập. Danh sách này không đồng bộ với danh bạ hành chính quốc gia. Không giới hạn số HTX được gán cùng một xã.' }),
    ],
    async run(formData) {
      const validated = territoryInput(Object.fromEntries(formData));
      if (validated.error) throw new Error(validated.error);
      await ctx.api.request('POST', `/api/admin/coops/${selected.userId}/territories`, { auth: true, body: validated.payload });
    },
    onDone() { if (!ctx.stale()) { ctx.toast('Đã gán địa bàn cho HTX.', 'ok'); ctx.rerender(); } },
  });
  return h('div', { class: 'stack admin-territories' },
    ui.screenHead({ title: 'Địa bàn HTX', sub: 'Quản trị viên gán hoặc gỡ xã cho từng HTX. Không đặt giới hạn số HTX trong một xã.' }),
    ui.card({ title: 'Địa bàn đang phụ trách', subtitle: selected.userName, body: territories.length
      ? h('div', { class: 'stack-sm' }, territories.map((row) => ui.card({ flat: true, title: `${row.communeName}, ${row.provinceName}`, subtitle: `Mã xã ${row.communeCode} · Mã tỉnh ${row.provinceCode}`, body: apiButton({ label: 'Gỡ địa bàn', kind: 'danger', confirm: { title: 'Gỡ địa bàn?', text: 'HTX sẽ không còn được phân quyền địa bàn này.' }, async run() { await ctx.api.request('DELETE', `/api/admin/coops/${selected.userId}/territories/${row.id}`, { auth: true }); }, onDone() { ctx.rerender(); } }) })))
      : ui.empty({ icon: 'map-pin', title: 'HTX chưa được gán xã', text: 'Nhập tên và mã hành chính đã được xác nhận tại đây.' }) }),
    ui.card({ title: 'Thêm xã phụ trách', body: form }));
}

async function coopOverview(ctx) {
  const { data } = await ctx.api.request('GET', '/api/htx/territories/overview', { auth: true });
  if (!Array.isArray(data?.communes) || !data.delegated) throw new Error('Máy chủ trả về phạm vi địa bàn không hợp lệ.');
  const { bookingCount, requestedCount, groupedCount, assignedCount, cancelledCount } = data.delegated;
  const metrics = [['Đơn giao trực tiếp', bookingCount], ['Đang chờ gom', requestedCount], ['Đã gom', groupedCount], ['Đã có máy', assignedCount]];
  const commune = data.communes.length === 1 ? data.communes[0] : null;
  const task = (title, text, code, icon) => h('a', { class: 'htx-task htx-task--info', href: ctx.url('htx', code) },
    ui.icon(icon), h('span', { class: 'htx-task__main' }, h('span', { class: 'htx-task__title' }, title),
      h('span', { class: 'small muted' }, text)), ui.icon('caret-right'));
  const stages = [
    ['Chờ gom cụm', requestedCount],
    ['Đã gom vào gói', groupedCount],
    ['Đã có máy', assignedCount],
  ];
  if (cancelledCount !== undefined) stages.push(['Đã hủy', cancelledCount]);
  const knownCount = stages.reduce((sum, [, count]) => sum + count, 0);
  if ([bookingCount, ...stages.map(([, count]) => count)].some((count) => !Number.isSafeInteger(count) || count < 0)
    || knownCount > bookingCount) {
    throw new Error('Máy chủ trả về số đơn theo trạng thái không hợp lệ.');
  }
  if (bookingCount > knownCount) stages.push(['Trạng thái khác', bookingCount - knownCount]);
  const progress = ui.card({
    title: 'Tiến độ điều phối',
    subtitle: 'Tỷ trọng theo trạng thái hiện tại trên tổng số đơn giao trực tiếp cho HTX.',
    body: bookingCount > 0 ? ui.table({
      caption: 'Trạng thái đơn giao trực tiếp cho HTX', rows: stages.map(([label, count]) => ({ label, count, share: 100 * count / bookingCount })),
      cols: [
        { key: 'label', label: 'Trạng thái' },
        { label: 'Số đơn', align: 'r', render: ({ count }) => ui.fmt.num(count) },
        { label: 'Tỷ trọng', render: ({ share }) => h('div', { class: 'htx-stage-share' },
          h('span', { class: 'htx-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${share}%` } })),
          h('span', { class: 'num' }, ui.fmt.pct(share, 0))) },
      ],
    }) : ui.empty({ icon: 'list-checks', title: 'Chưa có đơn giao trực tiếp', text: 'Khi có đơn, số lượng theo trạng thái sẽ hiện tại đây.' }),
  });
  progress.classList.add('htx-overview__progress');
  const dispatch = ui.card({ title: 'Việc điều phối', body: [
    h('div', { class: 'htx-tasks' },
      task('Gom cụm đơn chờ', 'Chọn đơn phù hợp để tạo gói việc.', 'H-03', 'map-trifold'),
      task('Thẩm định thực địa', 'Kiểm tra các đơn trong gói trước khi bắt đầu ca.', 'H-04', 'clipboard-text'),
      task('Theo dõi đội máy', 'Xem trạng thái và nhật ký các ca máy.', 'H-06', 'tractor')),
    h('div', { class: 'htx-overview__extra' }, task('Xem đề xuất dời lịch', 'Theo dõi đề xuất và đồng ý của từng bên.', 'H-07', 'calendar-plus')),
  ] });
  dispatch.classList.add('htx-overview__dispatch');
  return h('div', { class: 'stack htx htx-overview' },
    ui.screenHead({ title: commune ? `Tổng quan địa bàn ${commune.communeName}, ${commune.provinceName}` : 'Tổng quan địa bàn',
      sub: 'Chỉ số tính các đơn giao trực tiếp cho HTX, không phải mọi đơn trong xã.',
      actions: [ui.button({ label: requestedCount > 0 ? `Mở danh sách đơn chờ (${ui.fmt.num(requestedCount)})` : 'Mở danh sách đơn chờ',
        icon: 'list-checks', kind: 'primary', href: ctx.url('htx', 'H-02') })] }),
    h('dl', { class: 'htx-metrics', 'aria-label': 'Số đơn giao trực tiếp cho HTX' }, metrics.map(([label, value]) =>
      h('div', null, h('dt', null, label), h('dd', null, ui.fmt.num(value))))),
    h('div', { class: 'htx-rails htx-overview__body' },
      progress,
      h('div', { class: 'stack htx-overview__scope' },
        ui.card({ title: 'Xã được gán', body: data.communes.length
          ? ui.table({ caption: 'Phạm vi xã được gán cho HTX', rows: data.communes, cols: [
            { key: 'communeName', label: 'Xã' }, { key: 'provinceName', label: 'Tỉnh' }, { key: 'communeCode', label: 'Mã xã' },
          ] })
          : ui.empty({ icon: 'map-pin', title: 'Chưa có xã được giao', text: 'Liên hệ quản trị viên để được phân công địa bàn.' }) }),
        ui.note({ tone: 'info', text: 'Quản trị viên nhập mã và tên địa bàn. Hệ thống chưa đối chiếu với danh bạ hành chính quốc gia hoặc tự khớp tên xã trong hồ sơ ruộng với mã địa bàn.' })),
      dispatch));
}

export const screens = [
  { code: 'A-02', title: 'Địa bàn HTX', render: adminTerritories },
  { code: 'H-01', title: 'Tổng quan địa bàn', render: coopOverview },
];
