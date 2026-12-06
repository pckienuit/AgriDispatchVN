// Component chon/chup anh chung cu: nen tren thiet bi, canh bao/go EXIF, tien trinh tai len,
// doi chieu danh sach khi mat phan hoi va xem anh rieng tu theo 4 ngu canh DEV-33.

import { ui } from './ui.js';
import { ApiError } from '../../api.js';

const h = ui.h;

export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
export const MAX_RAW_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_EVIDENCE_ITEMS = 10;
export const MAX_IMAGE_EDGE_PX = 2048;

export const EVIDENCE_CONTEXTS = Object.freeze({
  dispute: Object.freeze({
    key: 'dispute',
    listPath: (id) => `/api/disputes/${id}/evidence`,
    uploadPath: (id) => `/api/disputes/${id}/evidence`,
    title: 'Ảnh chứng cứ khiếu nại',
    emptyText: 'Chưa có ảnh chứng cứ nào được tải lên.',
    lockedText: 'Chỉ hai bên khiếu nại mới tải ảnh lên khi hồ sơ đang mở.',
  }),
  inspection: Object.freeze({
    key: 'inspection',
    listPath: (id) => `/api/bookings/${id}/inspection-evidence`,
    uploadPath: (id) => `/api/bookings/${id}/inspection-evidence`,
    title: 'Ảnh thẩm định thực địa',
    emptyText: 'Chưa có ảnh thẩm định thực địa nào.',
    lockedText: 'Chỉ HTX phụ trách mới tải ảnh lên được trước khi ca máy bắt đầu.',
  }),
  shift: Object.freeze({
    key: 'shift',
    listPath: (id) => `/api/shifts/${id}/evidence`,
    uploadPath: (id) => `/api/shifts/${id}/evidence`,
    title: 'Ảnh hiện trường ca máy',
    emptyText: 'Chưa có ảnh hiện trường ca máy nào.',
    lockedText: 'Chỉ thợ lái đang chạy hoặc tạm dừng ca mới tải ảnh lên được.',
  }),
  acceptance: Object.freeze({
    key: 'acceptance',
    listPath: (id) => `/api/bookings/${id}/acceptance-evidence`,
    uploadPath: (id) => `/api/bookings/${id}/acceptance-evidence`,
    title: 'Ảnh hồ sơ nghiệm thu',
    emptyText: 'Chưa có ảnh nghiệm thu nào.',
    lockedText: 'Chỉ chủ ruộng và chủ máy tải ảnh lên được sau khi xong ca và trước khi chốt nghiệm thu.',
    disclaimer: 'Ảnh chỉ bổ trợ hồ sơ hiện trường. Ảnh không phải bằng chứng thanh toán, chuyển tiền hay tự động đồng ý nghiệm thu.',
  }),
});

const ERROR_MESSAGES = {
  INVALID_IMAGE: 'Tệp không phải ảnh JPEG hoặc PNG hợp lệ (tối đa 5 MB, 4096 pixel).',
  UNSUPPORTED_MEDIA_TYPE: 'Chỉ hỗ trợ ảnh JPEG hoặc PNG.',
  PAYLOAD_TOO_LARGE: 'Ảnh sau khi xử lý vẫn vượt quá giới hạn 5 MB của máy chủ.',
  EVIDENCE_LIMIT: 'Đã đạt giới hạn 10 ảnh cho hồ sơ này.',
  UPLOAD_PENDING: 'Ảnh giống hệt đang được xử lý trên máy chủ. Hãy tải lại danh sách để kiểm tra.',
  DISPUTE_NOT_OPEN: 'Hồ sơ khiếu nại không còn mở, không thể tải thêm ảnh.',
  SHIFT_STARTED: 'Ca máy đã bắt đầu nên ảnh thẩm định đã khóa.',
  SHIFT_ALREADY_COMPLETED: 'Ca máy đã kết thúc, không thể tải thêm ảnh.',
  SHIFT_NOT_COMPLETED: 'Cần kết thúc ca máy trước khi tải ảnh nghiệm thu.',
  DISPUTE_OPEN: 'Đơn đang có khiếu nại chưa giải quyết, tạm khóa tải ảnh nghiệm thu.',
  ACCEPTANCE_AGREED: 'Hai bên đã đồng ý nghiệm thu, không thể tải thêm ảnh.',
  BOOKING_UNAVAILABLE: 'Trạng thái đơn hoặc gói hiện không cho phép tải ảnh.',
  PARTY_CONFLICT: 'Không thể thao tác khi cùng một tài khoản đứng cả hai bên.',
  FORBIDDEN: 'Tài khoản này chỉ có quyền xem, không có quyền tải ảnh lên.',
  NOT_FOUND: 'Không tìm thấy hồ sơ hoặc bạn không có quyền truy cập.',
  STORAGE_UNAVAILABLE: 'Lưu trữ ảnh đang gián đoạn hoặc chưa cấu hình.',
  DB_UNAVAILABLE: 'Máy chủ dữ liệu đang bận, thử lại sau.',
};

export function mapEvidenceError(err) {
  if (!err) return 'Không tải được ảnh lên.';
  if (err instanceof ApiError || typeof err.code === 'string') {
    const mapped = Object.hasOwn(ERROR_MESSAGES, err.code) ? ERROR_MESSAGES[err.code] : null;
    if (mapped) return mapped;
  }
  return err.message || 'Không tải được ảnh lên.';
}

function ensureCss(doc) {
  if (!doc?.head || typeof doc.querySelector !== 'function' || doc.querySelector('link[data-evidence-css]')) return;
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = 'css/evidence-upload.css';
  if (link.dataset) link.dataset.evidenceCss = '';
  doc.head.append(link);
}

function formatKb(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// Inspects JPEG APP1 (Exif/XMP) and PNG metadata chunks (eXIf/tEXt/iTXt/zTXt).
export function detectExifMetadata(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  if (bytes.length < 12) return false;
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 3 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
      if (segLen < 2 || i + 2 + segLen > bytes.length) break;
      if (marker === 0xe1) {
        const header = String.fromCharCode(...bytes.subarray(i + 4, Math.min(bytes.length, i + 10)));
        if (header.startsWith('Exif') || header.startsWith('http:/')) return true;
      }
      i += 2 + segLen;
    }
    return false;
  }
  // PNG
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    let i = 8;
    while (i + 12 <= bytes.length) {
      const len = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
      const tag = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
      if (tag === 'eXIf' || tag === 'iTXt' || tag === 'tEXt' || tag === 'zTXt') return true;
      if (tag === 'IEND') break;
      i += 12 + len;
    }
  }
  return false;
}

async function defaultReencode(file, rawBytes) {
  const doc = globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') return null;
  let source;
  let width;
  let height;
  let closeSource = () => {};

  if (typeof globalThis.createImageBitmap === 'function') {
    const bmp = await globalThis.createImageBitmap(file);
    source = bmp;
    width = bmp.width;
    height = bmp.height;
    closeSource = () => { try { bmp.close?.(); } catch { /* noop */ } };
  } else if (typeof globalThis.Image === 'function' && typeof URL?.createObjectURL === 'function' && typeof globalThis.Blob === 'function') {
    const url = URL.createObjectURL(new globalThis.Blob([rawBytes], { type: file.type }));
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new globalThis.Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('IMAGE_DECODE_FAILED'));
        el.src = url;
      });
      source = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
    } finally {
      URL.revokeObjectURL(url);
    }
  } else {
    return null;
  }

  try {
    if (!width || !height) return null;
    const canvas = doc.createElement('canvas');
    const ctx2d = canvas.getContext?.('2d');
    if (!ctx2d) return null;

    const toBlob = (mime, quality) => new Promise((resolve) => {
      if (typeof canvas.toBlob !== 'function') return resolve(null);
      canvas.toBlob((out) => resolve(out), mime, quality);
    });

    const scale0 = Math.min(1, MAX_IMAGE_EDGE_PX / Math.max(width, height));
    const attempts = [
      { scale: scale0, quality: 0.84 },
      { scale: scale0, quality: 0.72 },
      { scale: scale0, quality: 0.58 },
      { scale: scale0 * 0.72, quality: 0.65 },
      { scale: scale0 * 0.55, quality: 0.55 },
    ];
    for (const step of attempts) {
      const targetW = Math.max(1, Math.round(width * step.scale));
      const targetH = Math.max(1, Math.round(height * step.scale));
      canvas.width = targetW;
      canvas.height = targetH;
      ctx2d.clearRect(0, 0, targetW, targetH);
      ctx2d.drawImage(source, 0, 0, targetW, targetH);
      const outBlob = await toBlob('image/jpeg', step.quality);
      if (outBlob && outBlob.size > 0 && outBlob.size <= MAX_EVIDENCE_BYTES) {
        return { blob: outBlob, contentType: 'image/jpeg', width: targetW, height: targetH };
      }
    }
    return null;
  } finally {
    closeSource();
  }
}

export async function compressEvidenceImage(file, { reencode = defaultReencode } = {}) {
  if (!file || typeof file.type !== 'string' || !['image/jpeg', 'image/png'].includes(file.type)) {
    throw new Error('Chỉ hỗ trợ ảnh định dạng JPEG hoặc PNG.');
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    throw new Error('Tệp ảnh trống, không thể tải lên.');
  }
  if (file.size > MAX_RAW_FILE_BYTES) {
    throw new Error('Ảnh gốc lớn hơn 25 MB, hãy chọn ảnh nhẹ hơn.');
  }
  const rawBuf = typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : new ArrayBuffer(0);
  const rawBytes = new Uint8Array(rawBuf);
  const hasExif = detectExifMetadata(rawBytes);

  let reencoded;
  try {
    reencoded = await reencode(file, rawBytes);
  } catch {
    reencoded = null;
  }

  if (reencoded?.blob && reencoded.blob.size > 0 && reencoded.blob.size <= MAX_EVIDENCE_BYTES) {
    const outBuf = typeof reencoded.blob.arrayBuffer === 'function' ? await reencoded.blob.arrayBuffer() : null;
    const outHasExif = outBuf ? detectExifMetadata(new Uint8Array(outBuf)) : false;
    if (!outHasExif) {
      return {
        blob: reencoded.blob,
        contentType: reencoded.contentType || reencoded.blob.type || 'image/jpeg',
        byteSize: reencoded.blob.size,
        rawByteSize: file.size,
        width: reencoded.width ?? null,
        height: reencoded.height ?? null,
        compressed: true,
        hasExif,
        exifStripped: true,
        exifWarning: null,
      };
    }
  }

  if (file.size > MAX_EVIDENCE_BYTES) {
    throw new Error('Ảnh vượt quá 5 MB và không nén được trên trình duyệt này.');
  }

  return {
    blob: file,
    contentType: file.type,
    byteSize: file.size,
    rawByteSize: file.size,
    width: null,
    height: null,
    compressed: false,
    hasExif,
    exifStripped: false,
    exifWarning: hasExif
      ? 'Không thể tự động gỡ siêu dữ liệu EXIF/vị trí trên trình duyệt này. Ảnh gốc có thể còn thông tin thiết bị hoặc GPS.'
      : null,
  };
}

export function reconcileEvidenceMatch(items, knownIds, prepared) {
  if (!Array.isArray(items) || !prepared) return null;
  for (const item of items) {
    if (!item || knownIds?.has(item.id)) continue;
    if (item.status !== 'UPLOADED') continue;
    if (item.contentType !== prepared.contentType) continue;
    if (item.byteSize !== prepared.byteSize) continue;
    if (prepared.width && item.width !== prepared.width) continue;
    if (prepared.height && item.height !== prepared.height) continue;
    return item;
  }
  return null;
}

// Default browser upload uses XMLHttpRequest for byte-level upload progress and same-origin session cookies.
export async function uploadEvidenceBlob(uploadPath, prepared, { onProgress, xhrFactory, api } = {}) {
  const XhrCtor = xhrFactory ? null : globalThis.XMLHttpRequest;
  if (xhrFactory || typeof XhrCtor === 'function') {
    const xhr = xhrFactory ? xhrFactory() : new XhrCtor();
    return new Promise((resolve) => {
      let settled = false;
      const done = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      xhr.open('POST', uploadPath, true);
      xhr.timeout = 45000;
      try {
        xhr.setRequestHeader('Content-Type', prepared.contentType);
        xhr.setRequestHeader('Cache-Control', 'no-store');
      } catch { /* mock xhr may omit setRequestHeader */ }
      if (xhr.upload && typeof xhr.upload.addEventListener === 'function') {
        xhr.upload.addEventListener('progress', (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
          }
        });
      }
      const markUncertain = (message) => done({ ok: false, uncertain: true, error: new Error(message) });
      xhr.addEventListener('error', () => markUncertain('Mất kết nối khi đang tải ảnh lên.'));
      xhr.addEventListener('timeout', () => markUncertain('Hết thời gian chờ phản hồi từ máy chủ.'));
      xhr.addEventListener('abort', () => markUncertain('Kết nối tải ảnh bị ngắt giữa chừng.'));
      xhr.addEventListener('load', () => {
        onProgress?.(100);
        let parsed;
        try {
          parsed = typeof xhr.responseText === 'string' && xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          parsed = null;
        }
        if ((xhr.status === 200 || xhr.status === 201) && parsed?.evidence?.id && parsed.evidence.status === 'UPLOADED') {
          return done({ ok: true, evidence: parsed.evidence, replay: Boolean(parsed.replay) });
        }
        if (xhr.status >= 400 && xhr.status < 500) {
          const code = parsed?.error?.code || 'BAD_RESPONSE';
          return done({ ok: false, uncertain: false, error: new ApiError(xhr.status, code) });
        }
        return markUncertain('Máy chủ trả về phản hồi không rõ trạng thái lưu ảnh.');
      });
      xhr.send(prepared.blob);
    });
  }

  if (api && typeof api.upload === 'function') {
    onProgress?.(50);
    try {
      const res = await api.upload(uploadPath, prepared.blob);
      onProgress?.(100);
      const payload = res?.data ?? res;
      if (payload?.evidence?.id && payload.evidence.status === 'UPLOADED') {
        return { ok: true, evidence: payload.evidence, replay: Boolean(payload.replay) };
      }
      return { ok: false, uncertain: true, error: new Error('Phản hồi máy chủ thiếu xác nhận UPLOADED.') };
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        return { ok: false, uncertain: false, error };
      }
      return { ok: false, uncertain: true, error };
    }
  }
  return { ok: false, uncertain: true, error: new Error('Không có kênh tải ảnh khả dụng.') };
}

export async function mountEvidencePanel(ctx, options = {}) {
  ensureCss(globalThis.document);
  const spec = EVIDENCE_CONTEXTS[options.context];
  if (!spec) throw new Error(`Ngữ cảnh ảnh không hợp lệ: ${options.context}`);
  const id = String(options.id || '').toLowerCase();
  const limit = Number.isInteger(options.limit) ? options.limit : 20;
  const listPath = spec.listPath(id);
  const uploadPath = spec.uploadPath(id);
  const title = options.title || spec.title;
  const hooks = options.hooks || {};

  const panel = h('div', { class: 'ev-panel' });
  const noticeSlot = h('div', { class: 'stack-sm' });
  const controlsSlot = h('div', { class: 'ev-controls' });
  const queueSlot = h('div', { class: 'ev-queue', 'aria-live': 'polite' });
  const gallerySlot = h('div', { class: 'stack-sm' });
  const statusUrls = new Set();

  const trackUrl = (url) => {
    statusUrls.add(url);
    ui._cleanups.push(() => {
      if (statusUrls.delete(url)) {
        try { URL.revokeObjectURL(url); } catch { /* noop */ }
      }
    });
    return url;
  };

  let serverItems = [];
  let canUpload = false;
  let storageAvailable = true;
  let loadError = null;
  const queue = [];

  async function fetchList() {
    const res = await ctx.api.request('GET', `${listPath}?limit=${limit}&offset=0`, { auth: true });
    const data = res?.data ?? res;
    return {
      items: Array.isArray(data?.items) ? data.items : [],
      canUpload: Boolean(data?.canUpload),
      storageAvailable: data?.storageAvailable !== false,
    };
  }

  function openFullViewer(item) {
    let modalRef;
    const body = h('div', { class: 'stack-sm' }, ui.loading('Đang tải ảnh gốc riêng tư...'));
    modalRef = ui.modal({
      title: `Ảnh ${item.id.slice(0, 8)} (${item.width}x${item.height})`,
      body,
      actions: [ui.button({ label: 'Đóng', kind: 'secondary', onClick: () => modalRef.close() })],
    });
    ctx.api.binary(`/api/evidence/${item.id}/content`).then((blob) => {
      if (ctx.stale()) return;
      const objUrl = trackUrl(URL.createObjectURL(blob));
      body.replaceChildren(
        h('img', { class: 'ev-modal-img', src: objUrl, alt: `Ảnh gốc ${item.id.slice(0, 8)}` }),
        h('p', { class: 'small muted' }, `${item.contentType} · ${formatKb(item.byteSize)} · ${ui.fmt.dateTime(Date.parse(item.createdAt))}`),
      );
    }).catch((err) => {
      if (ctx.stale()) return;
      body.replaceChildren(ui.note({ tone: 'error', text: mapEvidenceError(err) }));
    });
  }

  function renderGallery() {
    if (loadError) {
      gallerySlot.replaceChildren(ui.note({
        tone: 'error',
        text: mapEvidenceError(loadError),
        action: ui.button({ label: 'Tải lại ảnh', kind: 'secondary', size: 'sm', icon: 'arrows-clockwise', onClick: () => reload() }),
      }));
      return;
    }
    if (!serverItems.length) {
      gallerySlot.replaceChildren(h('p', { class: 'muted small' }, options.emptyText || spec.emptyText));
      return;
    }
    const grid = h('div', { class: 'ev-grid' });
    for (const item of serverItems) {
      const thumbBox = h('div', { class: 'ev-thumb-box' }, h('span', { class: 'small muted' }, 'Đang tải...'));
      const card = h('div', { class: 'ev-card' },
        thumbBox,
        h('div', { class: 'ev-meta' }, `${item.width}x${item.height} · ${formatKb(item.byteSize)}`),
        ui.button({ label: 'Xem ảnh', icon: 'eye', kind: 'secondary', size: 'sm', onClick: () => openFullViewer(item) }));
      grid.append(card);

      ctx.api.binary(`/api/evidence/${item.id}/thumbnail`)
        .catch(() => ctx.api.binary(`/api/evidence/${item.id}/content`))
        .then((blob) => {
          if (ctx.stale()) return;
          const url = trackUrl(URL.createObjectURL(blob));
          thumbBox.replaceChildren(h('img', { class: 'ev-thumb-img', src: url, alt: `Ảnh thu nhỏ ${item.id.slice(0, 8)}` }));
        })
        .catch(() => {
          if (ctx.stale()) return;
          thumbBox.replaceChildren(h('span', { class: 'small muted' }, 'Chưa tải được ảnh thu nhỏ'));
        });
    }
    gallerySlot.replaceChildren(
      h('p', { class: 'small muted' }, `Đã lưu trên máy chủ: ${serverItems.length}/${MAX_EVIDENCE_ITEMS} ảnh.`),
      grid,
    );
  }

  function renderQueue() {
    if (!queue.length) {
      queueSlot.replaceChildren();
      return;
    }
    const nodes = queue.map((entry) => {
      const isErr = entry.state === 'error' || entry.state === 'uncertain';
      const toneBadge = entry.state === 'uploading' || entry.state === 'reconciling' || entry.state === 'compressing'
        ? ['Đang xử lý', 'info']
        : entry.state === 'confirm_exif'
          ? ['Cần xác nhận EXIF', 'warn']
          : entry.state === 'uncertain'
            ? ['Chưa rõ kết quả', 'warn']
            : ['Chưa tải lên', 'stop'];

      const actionRow = [];
      if (entry.state === 'confirm_exif') {
        actionRow.push(ui.button({
          label: 'Vẫn tải ảnh này lên',
          icon: 'warning',
          kind: 'secondary',
          size: 'sm',
          onClick: () => sendEntry(entry),
        }));
      }
      if (entry.state === 'error' || entry.state === 'uncertain') {
        actionRow.push(ui.button({
          label: entry.state === 'uncertain' ? 'Đối chiếu và thử lại' : 'Thử lại',
          icon: 'arrows-clockwise',
          kind: 'primary',
          size: 'sm',
          onClick: () => retryEntry(entry),
        }));
      }
      if (entry.state !== 'uploading' && entry.state !== 'reconciling') {
        actionRow.push(ui.button({
          label: 'Bỏ khỏi hàng đợi',
          icon: 'x-circle',
          kind: 'ghost',
          size: 'sm',
          onClick: () => {
            const idx = queue.indexOf(entry);
            if (idx >= 0) queue.splice(idx, 1);
            renderQueue();
          },
        }));
      }

      let progressFill = null;
      let progressLabel = null;
      let progressTrack = null;
      if (entry.state === 'uploading' || entry.state === 'reconciling') {
        progressFill = h('div', { class: 'ev-progress__fill', style: `width:${entry.progress}%` });
        progressTrack = h('div', { class: 'ev-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': entry.progress }, progressFill);
        progressLabel = h('span', { class: 'small muted' }, entry.state === 'reconciling'
          ? 'Đang đối chiếu danh sách máy chủ trước khi gửi lại...'
          : `Đang tải lên máy chủ (${entry.progress}%)`);
      }
      entry._progressFill = progressFill;
      entry._progressTrack = progressTrack;
      entry._progressLabel = progressLabel;

      return h('div', { class: `ev-queue-item${isErr ? ' ev-queue-item--err' : ''}` },
        h('div', { class: 'ev-queue-head' },
          h('span', { class: 'ev-queue-name' }, entry.name),
          ui.badge(...toneBadge)),
        entry.summary ? h('p', { class: 'small muted' }, entry.summary) : null,
        entry.exifWarning ? ui.note({ tone: 'warn', text: entry.exifWarning }) : null,
        progressTrack ? h('div', { class: 'stack-sm' }, progressTrack, progressLabel) : null,
        entry.errorText ? ui.note({ tone: 'error', text: entry.errorText }) : null,
        actionRow.length ? h('div', { class: 'btn-row' }, ...actionRow) : null);
    });
    queueSlot.replaceChildren(...nodes);
  }

  async function sendEntry(entry) {
    if (!entry.prepared) return;
    entry.state = 'uploading';
    entry.progress = 5;
    entry.errorText = null;
    renderQueue();

    const result = await uploadEvidenceBlob(uploadPath, entry.prepared, {
      xhrFactory: hooks.xhrFactory,
      api: ctx.api,
      onProgress: (pct) => {
        if (ctx.stale()) return;
        entry.progress = pct;
        if (entry._progressFill && entry._progressTrack && entry._progressLabel) {
          entry._progressFill.style.width = `${pct}%`;
          entry._progressTrack.setAttribute('aria-valuenow', String(pct));
          entry._progressLabel.textContent = `Đang tải lên máy chủ (${pct}%)`;
        } else {
          renderQueue();
        }
      },
    });
    if (ctx.stale()) return;

    if (result.ok) {
      const idx = queue.indexOf(entry);
      if (idx >= 0) queue.splice(idx, 1);
      renderQueue();
      ctx.toast('Máy chủ đã xác nhận lưu ảnh', 'ok');
      await reload();
      options.onUploaded?.(result.evidence);
      return;
    }

    entry.state = result.uncertain ? 'uncertain' : 'error';
    entry.errorText = result.uncertain
      ? 'Chưa rõ máy chủ đã lưu ảnh hay chưa. Bấm "Đối chiếu và thử lại" để kiểm tra danh sách trước khi gửi lại.'
      : mapEvidenceError(result.error);
    renderQueue();
  }

  async function retryEntry(entry) {
    if (entry.state === 'uncertain' && entry.prepared) {
      entry.state = 'reconciling';
      entry.errorText = null;
      renderQueue();
      try {
        const latest = await fetchList();
        if (ctx.stale()) return;
        serverItems = latest.items;
        canUpload = latest.canUpload;
        storageAvailable = latest.storageAvailable;
        renderControls();
        renderGallery();
        const found = reconcileEvidenceMatch(latest.items, entry.knownIds, entry.prepared);
        if (found) {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          renderQueue();
          ctx.toast('Ảnh đã có trên máy chủ từ lần gửi trước', 'ok');
          options.onUploaded?.(found);
          return;
        }
      } catch {
        if (ctx.stale()) return;
        entry.state = 'uncertain';
        entry.errorText = 'Chưa đối chiếu được danh sách từ máy chủ. Kiểm tra kết nối rồi thử lại.';
        renderQueue();
        return;
      }
    }
    await sendEntry(entry);
  }

  async function handlePickedFiles(files) {
    const picked = Array.from(files || []);
    if (!picked.length) return;
    for (const file of picked) {
      if (serverItems.length + queue.filter((q) => q.prepared).length >= MAX_EVIDENCE_ITEMS) {
        ctx.toast(`Tối đa ${MAX_EVIDENCE_ITEMS} ảnh cho hồ sơ này.`, 'warn');
        break;
      }
      const entry = {
        name: file.name || 'anh-chup.jpg',
        state: 'compressing',
        progress: 0,
        summary: 'Đang kiểm tra và nén ảnh trên thiết bị...',
        exifWarning: null,
        errorText: null,
        prepared: null,
        knownIds: new Set(serverItems.map((i) => i.id)),
      };
      queue.push(entry);
      renderQueue();

      try {
        const prepared = await compressEvidenceImage(file, { reencode: hooks.reencode });
        if (ctx.stale()) return;
        entry.prepared = prepared;
        entry.exifWarning = prepared.exifWarning;
        entry.summary = prepared.compressed
          ? `Đã nén trên thiết bị từ ${formatKb(prepared.rawByteSize)} còn ${formatKb(prepared.byteSize)} và gỡ siêu dữ liệu EXIF/vị trí.`
          : `${formatKb(prepared.byteSize)} (${prepared.contentType}).`;

        if (prepared.exifWarning) {
          entry.state = 'confirm_exif';
          renderQueue();
          continue;
        }
        await sendEntry(entry);
      } catch (err) {
        if (ctx.stale()) return;
        entry.state = 'error';
        entry.summary = null;
        entry.errorText = mapEvidenceError(err);
        renderQueue();
      }
    }
  }

  function renderControls() {
    const notes = [];
    if (options.note) notes.push(ui.note({ tone: 'info', text: options.note }));
    if (spec.disclaimer) notes.push(ui.note({ tone: 'warn', text: spec.disclaimer }));
    if (!storageAvailable) {
      notes.push(ui.note({ tone: 'warn', text: 'Lưu trữ ảnh chưa cấu hình trên môi trường này. Chưa thể tải ảnh mới.' }));
    } else if (!loadError && !canUpload) {
      notes.push(ui.note({ tone: 'info', text: options.lockedText || spec.lockedText }));
    } else if (!loadError && canUpload) {
      notes.push(ui.note({ tone: 'info', text: 'Ảnh được nén trên thiết bị và gỡ siêu dữ liệu EXIF/vị trí trước khi tải lên kênh riêng tư.' }));
    }
    noticeSlot.replaceChildren(...notes);

    if (!canUpload || !storageAvailable || loadError) {
      controlsSlot.replaceChildren();
      return;
    }
    const input = h('input', {
      class: 'ev-file-input',
      type: 'file',
      name: 'file',
      accept: 'image/jpeg,image/png',
      multiple: true,
      'aria-label': 'Chọn hoặc chụp ảnh (JPEG/PNG)',
      on: {
        change: async () => {
          const chosen = Array.from(input.files || []);
          input.value = '';
          await handlePickedFiles(chosen);
        },
      },
    });
    const picker = h('label', { class: 'ev-file-label' },
      ui.icon('camera'),
      h('span', null, 'Chọn hoặc chụp ảnh (JPEG/PNG)'),
      input);
    const refreshBtn = ui.button({
      label: 'Tải lại danh sách',
      icon: 'arrows-clockwise',
      kind: 'secondary',
      size: 'sm',
      onClick: () => reload(),
    });
    controlsSlot.replaceChildren(picker, refreshBtn);
  }

  async function reload() {
    loadError = null;
    try {
      const latest = await fetchList();
      if (ctx.stale()) return;
      serverItems = latest.items;
      canUpload = latest.canUpload;
      storageAvailable = latest.storageAvailable;
    } catch (error) {
      if (ctx.stale()) return;
      loadError = error;
      canUpload = false;
    }
    renderControls();
    renderGallery();
  }

  panel.append(noticeSlot, controlsSlot, queueSlot, gallerySlot);
  await reload();
  if (ctx.stale()) return h('div');

  if (options.bare) return panel;
  return ui.card({
    title,
    subtitle: options.subtitle || null,
    body: panel,
  });
}

export function inspectionEvidenceCard(ctx, bookingId, opts = {}) {
  return mountEvidencePanel(ctx, { ...opts, context: 'inspection', id: bookingId });
}

export function shiftEvidenceCard(ctx, shiftId, opts = {}) {
  return mountEvidencePanel(ctx, { ...opts, context: 'shift', id: shiftId });
}

export function acceptanceEvidenceCard(ctx, bookingId, opts = {}) {
  return mountEvidencePanel(ctx, { ...opts, context: 'acceptance', id: bookingId });
}

export function disputeEvidenceCard(ctx, disputeId, opts = {}) {
  return mountEvidencePanel(ctx, { ...opts, context: 'dispute', id: disputeId });
}
