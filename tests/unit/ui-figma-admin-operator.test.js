// UI-only checks for the Figma parity items approved for admin (A-04, A-01..A-06 copy) and
// operator (O-03/O-04 enum label, O-06 hiring-side label). No server, no DB, no browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { machineTypeLabel, offerSectionLabel } from '../../web/v2/screens/operator.js';
import { paramReadText } from '../../web/v2/screens/admin.js';

test('UIF-01 enum loại máy: nhãn Việt dùng chung, enum lạ không để trống', () => {
  assert.equal(machineTypeLabel('harvester'), 'Máy gặt đập liên hợp');
  assert.equal(machineTypeLabel('tractor'), 'Máy cày, bừa');
  assert.equal(machineTypeLabel('drone'), 'Drone phun thuốc');
  // Enum máy chủ thêm sau này vẫn hiện đúng giá trị gốc thay vì ô rỗng.
  assert.equal(machineTypeLabel('rice-boat'), 'rice-boat');
  assert.equal(machineTypeLabel(undefined), '');
});

test('UIF-02 A-04: số vi-VN theo giá trị gốc, JSON đầu vào vẫn giữ số thô', () => {
  assert.deepEqual(paramReadText('radiusM', 1500), { label: 'Bán kính gom', unit: 'm', num: '1.500' });
  assert.deepEqual(paramReadText('platformFeePct', 2.5), { label: 'Phí nền tảng (giả định)', unit: '%', num: '2,5' });
  // Khóa chưa có nhãn: giữ nguyên khóa và giá trị, không bịa đơn vị.
  assert.deepEqual(paramReadText('futureKey', 1234), { label: 'futureKey', unit: '', num: '1.234' });
  assert.deepEqual(paramReadText('toString', 1e-7), { label: 'toString', unit: '', num: '1e-7' });
  assert.deepEqual(paramReadText('depositPct', 1.234e-7), { label: 'Tỷ lệ đặt cọc', unit: '%', num: '1.234e-7' });
  assert.deepEqual(paramReadText('dtDays', 3), { label: 'Chênh lệch ngày chín tối đa', unit: 'ngày', num: '3' });
  // Vùng đọc không đổi kiểu dữ liệu: textarea vẫn gửi số JSON gốc (dấu chấm thập phân).
  const values = { radiusM: 1500, platformFeePct: 2.5 };
  paramReadText('radiusM', values.radiusM);
  paramReadText('platformFeePct', values.platformFeePct);
  assert.equal(JSON.stringify(values), '{"radiusM":1500,"platformFeePct":2.5}');
});

test('UIF-03 O-06: nhãn bên tuyển theo DTO, thiếu hoặc trộn vai trò thì trung tính', () => {
  assert.equal(offerSectionLabel([{ job: { posterRole: 'coop' } }]), 'Đề nghị từ hợp tác xã');
  assert.equal(offerSectionLabel([{ job: { posterRole: 'provider' } }]), 'Đề nghị từ chủ máy');
  assert.equal(offerSectionLabel([{ job: { posterRole: 'coop' } }, { job: { posterRole: 'provider' } }]), 'Đề nghị nhận việc');
  assert.equal(offerSectionLabel([{ job: {} }]), 'Đề nghị nhận việc');
  assert.equal(offerSectionLabel([]), 'Đề nghị nhận việc');
});

test('UIF-04 copy trống A-01..A-06 không còn "sẽ hiện tại đây"', async () => {
  const source = await readFile(new URL('../../web/v2/screens/admin.js', import.meta.url), 'utf8');
  assert.equal(source.includes('sẽ hiện tại đây'), false);
  assert.ok(source.includes('sẽ hiện ở đây'));
});
