// Hợp đồng ngữ nghĩa cho bốn màn công khai C-01, C-04, C-05, C-06 theo frame Figma đã duyệt:
// C-05 363:12, C-06 364:71 (design-first-r2), C-01 1:2562, C-04 1:2832.
// Chỉ kiểm dữ liệu và thứ tự hành động, không cần DOM, DB hay API.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DETAIL_ACTION,
  SAMPLE_BADGE,
  SAMPLE_NOTICE,
  catalogNotice,
  machineLabel,
  priceChip,
  serviceIcon,
} from '../../web/v2/screens/catalog.js';
import { LOGIN_ACTION_LABEL, errorActions, loginActionOrder } from '../../web/v2/screens/common.js';

test('nhãn máy lấy từ machineType, rồi mã seed, còn lại là null', () => {
  assert.equal(machineLabel({ machineType: 'harvester' }), 'Máy gặt');
  assert.equal(machineLabel({ machineType: 'drone' }), 'Drone');
  assert.equal(machineLabel({ machineType: 'tractor' }), 'Máy kéo');
  assert.equal(machineLabel({ machineType: 'drone', code: 'harvest-combine' }), 'Drone');
  assert.equal(machineLabel({ code: 'harvest-combine' }), 'Máy gặt');
  assert.equal(machineLabel({ code: 'tillage-tractor' }), 'Máy kéo');
  for (const value of [{ code: 'legacy-paused' }, { name: 'Phun thuốc' }, null, undefined]) {
    assert.equal(machineLabel(value), null, JSON.stringify(value));
  }
});

test('nhãn mẫu chỉ theo dataLabel synthetic của API, dịch vụ thật không bị gắn nhãn', () => {
  const sample = { dataLabel: 'synthetic' }, real = { dataLabel: 'real-labelled' };
  assert.equal(catalogNotice([real, real]), null);
  assert.equal(catalogNotice([sample, sample]), SAMPLE_NOTICE.catalog);
  assert.equal(catalogNotice([real, sample]), SAMPLE_NOTICE.mixed);
  assert.equal(catalogNotice([sample, {}]), SAMPLE_NOTICE.mixed);
  assert.equal(catalogNotice([]), null);
  // Nhãn không đọc thành giá thật khi API thiếu hoặc trả nhãn lạ.
  for (const label of [undefined, null, '', 'real', 'REAL-LABELLED']) {
    assert.equal(priceChip(label)[0], 'Chưa có nhãn giá', String(label));
  }
  assert.equal(priceChip('real-labelled')[0], 'Giá thật');
});

test('copy mẫu và nhãn hành động khớp frame, không dùng gạch ngang dài', () => {
  assert.equal(SAMPLE_BADGE, 'Dịch vụ mẫu');
  assert.equal(DETAIL_ACTION, 'Xem chi tiết dịch vụ');
  assert.equal(SAMPLE_NOTICE.catalog, 'Danh mục này chỉ có dịch vụ và giá mô phỏng.');
  assert.equal(SAMPLE_NOTICE.mixed, 'Chỉ các thẻ có nhãn Giá mô phỏng mới dùng dữ liệu mẫu.');
  assert.equal(SAMPLE_NOTICE.detail, 'Đây là dịch vụ mẫu. Đơn giá chỉ dùng để minh họa.');
  for (const text of [SAMPLE_BADGE, DETAIL_ACTION, ...Object.values(SAMPLE_NOTICE)]) {
    assert.equal(/[\u2013\u2014]/.test(text), false, `em/en dash trong copy: ${text}`);
  }
});

test('biểu tượng thẻ dịch vụ vẫn theo machineType rồi mã seed', () => {
  assert.equal(serviceIcon({ machineType: 'harvester' }), 'plant');
  assert.equal(serviceIcon({ code: 'drone-spray' }), 'drone');
  assert.equal(serviceIcon(null), 'wrench');
});

test('C-01 xếp lại cụm CTA phụ: 390 theo 1:2562, desktop giữ thứ tự đang dùng', () => {
  assert.deepEqual(loginActionOrder(true), ['signup', 'legacy', 'forgot']);
  assert.deepEqual(loginActionOrder(false), ['forgot', 'signup', 'legacy']);
  assert.equal(LOGIN_ACTION_LABEL.signup, 'Đăng ký tài khoản mới');
  assert.equal(LOGIN_ACTION_LABEL.legacy, 'Chuyển đổi tài khoản cũ sang email');
  assert.equal(LOGIN_ACTION_LABEL.forgot, 'Quên mật khẩu?');
});

test('C-04 dùng hai CTA full-width, giữ nguyên đích và điều kiện signed-in', () => {
  assert.deepEqual(errorActions({ signedIn: false, denied: true }), [
    { label: 'Đăng nhập', kind: 'primary', block: true, target: 'login' },
  ]);
  assert.deepEqual(errorActions({ signedIn: true, denied: true }), [
    { label: 'Về trang chính', kind: 'primary', block: true, target: 'home' },
    { label: 'Tài khoản và vai trò', kind: 'secondary', block: true, target: 'account' },
  ]);
  assert.deepEqual(errorActions({ signedIn: false, denied: false }), [
    { label: 'Đăng nhập', kind: 'primary', block: true, target: 'login' },
  ]);
  assert.deepEqual(errorActions({ signedIn: true, denied: false }), [
    { label: 'Về trang chính', kind: 'primary', block: true, target: 'home' },
  ]);
});

test('sắp xếp CTA mobile theo thứ tự đọc của Figma, desktop giữ thứ tự hiện có', async () => {
  const { arrangeLoginActions } = await import('../../web/v2/screens/common.js');
  const nodes = ['signup', 'legacy', 'forgot'].map((key) => ({ key, dataset: { authPart: key }, isConnected: true }));
  const box = {
    children: [...nodes],
    contains: () => false,
    appendChild(node) {
      this.children = this.children.filter((child) => child !== node);
      this.children.push(node);
      node.parentNode = this;
      return node;
    },
  };
  globalThis.document = { querySelector: () => box, activeElement: null };
  globalThis.matchMedia = (query) => ({ matches: query === '(max-width: 959px)' });
  arrangeLoginActions();
  assert.deepEqual(box.children.map((node) => node.key), ['signup', 'legacy', 'forgot']);
  globalThis.matchMedia = (query) => ({ matches: query !== '(max-width: 959px)' });
  arrangeLoginActions();
  assert.deepEqual(box.children.map((node) => node.key), ['forgot', 'signup', 'legacy']);
  delete globalThis.document;
  delete globalThis.matchMedia;
});
