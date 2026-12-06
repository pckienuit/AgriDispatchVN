import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { ApiError } from '../../web/api.js';

function createMiniDom() {
  const mkNode = (tag) => {
    const node = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      dataset: {},
      style: { setProperty() {} },
      className: '',
      classList: {
        add() {},
        remove() {},
        contains() { return false; },
      },
      textContent: '',
      files: [],
      value: '',
      disabled: false,
      appendChild(item) {
        if (item !== null && item !== undefined && item !== false) {
          node.children.push(typeof item === 'string' ? { nodeType: 3, textContent: item } : item);
        }
        return item;
      },
      append(...items) {
        for (const it of items.flat(Infinity)) node.appendChild(it);
      },
      replaceChildren(...items) {
        node.children = [];
        node.append(...items);
      },
      setAttribute(k, v) { node.attributes.set(k, String(v)); },
      getAttribute(k) { return node.attributes.get(k); },
      addEventListener(ev, fn) {
        const list = node.listeners.get(ev) || [];
        list.push(fn);
        node.listeners.set(ev, list);
      },
      async trigger(ev, event = {}) {
        for (const fn of node.listeners.get(ev) || []) await fn(event);
      },
      querySelectorAll(predicate) {
        const out = [];
        const walk = (n) => {
          if (!n || n.nodeType === 3) return;
          if (predicate(n)) out.push(n);
          for (const c of n.children || []) walk(c);
        };
        walk(node);
        return out;
      },
      findText(needle) {
        if (node.textContent && node.textContent.includes(needle)) return true;
        return node.children.some((c) => (c.nodeType === 3 ? String(c.textContent).includes(needle) : c.findText?.(needle)));
      },
    };
    return node;
  };
  return {
    head: mkNode('head'),
    querySelector: () => null,
    createElement: (tag) => mkNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
  };
}

globalThis.document = createMiniDom();
const {
  compressEvidenceImage,
  detectExifMetadata,
  mountEvidencePanel,
  reconcileEvidenceMatch,
  uploadEvidenceBlob,
} = await import('../../web/v2/kit/evidence-upload.js');
const { ui } = await import('../../web/v2/kit/ui.js');

const JPEG_CLEAN = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xda, 0xff, 0xd9]);
const JPEG_WITH_EXIF = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0xff, 0xda, 0xff, 0xd9,
]);
const PNG_CLEAN = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const PNG_WITH_EXIF = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x02, 0x65, 0x58, 0x49, 0x66, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function fakeFile(bytes, type = 'image/jpeg', name = 'field.jpg') {
  return {
    name,
    type,
    size: bytes.length,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

test('detectExifMetadata flags JPEG APP1 Exif and PNG eXIf while passing clean files', () => {
  assert.equal(detectExifMetadata(JPEG_CLEAN), false);
  assert.equal(detectExifMetadata(JPEG_WITH_EXIF), true);
  assert.equal(detectExifMetadata(PNG_CLEAN), false);
  assert.equal(detectExifMetadata(PNG_WITH_EXIF), true);
});

test('compressEvidenceImage strips EXIF when reencoder succeeds and warns when fallback retains EXIF', async () => {
  const stripped = await compressEvidenceImage(fakeFile(JPEG_WITH_EXIF), {
    async reencode() {
      return { blob: fakeFile(JPEG_CLEAN), contentType: 'image/jpeg', width: 800, height: 600 };
    },
  });
  assert.equal(stripped.compressed, true);
  assert.equal(stripped.hasExif, true);
  assert.equal(stripped.exifStripped, true);
  assert.equal(stripped.exifWarning, null);

  const fallbackWithExif = await compressEvidenceImage(fakeFile(JPEG_WITH_EXIF), {
    async reencode() { return null; },
  });
  assert.equal(fallbackWithExif.compressed, false);
  assert.equal(fallbackWithExif.hasExif, true);
  assert.equal(fallbackWithExif.exifStripped, false);
  assert.match(fallbackWithExif.exifWarning, /EXIF/);

  await assert.rejects(
    compressEvidenceImage({ name: 'big.jpg', type: 'image/jpeg', size: 6 * 1024 * 1024, async arrayBuffer() { return new ArrayBuffer(0); } }, {
      async reencode() { return null; },
    }),
    /5 MB/,
  );
});

test('reconcileEvidenceMatch finds newly uploaded item by contentType/byteSize/dimensions', () => {
  const known = new Set(['old-1']);
  const prepared = { contentType: 'image/jpeg', byteSize: 4096, width: 1024, height: 768 };
  const oldOnly = [{ id: 'old-1', status: 'UPLOADED', contentType: 'image/jpeg', byteSize: 4096, width: 1024, height: 768 }];
  assert.equal(reconcileEvidenceMatch(oldOnly, known, prepared), null);

  const matched = [
    ...oldOnly,
    { id: 'new-2', status: 'UPLOADED', contentType: 'image/jpeg', byteSize: 4096, width: 1024, height: 768 },
  ];
  assert.equal(reconcileEvidenceMatch(matched, known, prepared)?.id, 'new-2');
});

test('uploadEvidenceBlob tracks XHR progress, marks 201 UPLOADED true success, and flags 5xx/network as uncertain', async () => {
  function makeMockXhr(behavior) {
    const handlers = {};
    const uploadHandlers = {};
    return {
      status: 0,
      responseText: '',
      upload: { addEventListener: (ev, fn) => { uploadHandlers[ev] = fn; } },
      addEventListener: (ev, fn) => { handlers[ev] = fn; },
      open() {},
      setRequestHeader() {},
      send() { behavior({ handlers, uploadHandlers, xhr: this }); },
    };
  }

  const pct = [];
  const ok = await uploadEvidenceBlob('/api/shifts/s1/evidence', { contentType: 'image/jpeg', blob: JPEG_CLEAN }, {
    onProgress: (p) => pct.push(p),
    xhrFactory: () => makeMockXhr(({ handlers, uploadHandlers, xhr }) => {
      uploadHandlers.progress?.({ lengthComputable: true, loaded: 50, total: 100 });
      xhr.status = 201;
      xhr.responseText = JSON.stringify({ evidence: { id: 'ev-1', status: 'UPLOADED' } });
      handlers.load?.();
    }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.evidence.id, 'ev-1');
  assert.deepEqual(pct, [50, 100]);

  const uncertain = await uploadEvidenceBlob('/api/shifts/s1/evidence', { contentType: 'image/jpeg', blob: JPEG_CLEAN }, {
    xhrFactory: () => makeMockXhr(({ handlers, xhr }) => {
      xhr.status = 503;
      xhr.responseText = JSON.stringify({ error: { code: 'STORAGE_UNAVAILABLE' } });
      handlers.load?.();
    }),
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.uncertain, true);

  const forbidden = await uploadEvidenceBlob('/api/shifts/s1/evidence', { contentType: 'image/jpeg', blob: JPEG_CLEAN }, {
    xhrFactory: () => makeMockXhr(({ handlers, xhr }) => {
      xhr.status = 403;
      xhr.responseText = JSON.stringify({ error: { code: 'FORBIDDEN' } });
      handlers.load?.();
    }),
  });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.uncertain, false);
  assert.equal(forbidden.error instanceof ApiError, true);
  assert.equal(forbidden.error.code, 'FORBIDDEN');
});

test('mountEvidencePanel reconciles GET list before retrying uncertain upload and avoids duplicate POST when already committed', async () => {
  const prevCreateUrl = URL.createObjectURL;
  const prevRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:mock-1';
  URL.revokeObjectURL = () => {};

  try {
    let getCalls = 0;
    let postCalls = 0;
    const toasts = [];
    const ctx = {
      stale: () => false,
      toast: (msg, tone) => toasts.push({ msg, tone }),
      api: {
        async request(method, path) {
          if (method === 'GET' && path.startsWith('/api/shifts/s-1/evidence')) {
            getCalls += 1;
            if (getCalls === 1) {
              return { data: { items: [], limit: 20, offset: 0, canUpload: true, storageAvailable: true } };
            }
            return {
              data: {
                items: [{
                  id: 'ev-committed',
                  status: 'UPLOADED',
                  contentType: 'image/jpeg',
                  byteSize: JPEG_CLEAN.length,
                  width: 320,
                  height: 240,
                  createdAt: new Date().toISOString(),
                }],
                limit: 20,
                offset: 0,
                canUpload: true,
                storageAvailable: true,
              },
            };
          }
          throw new Error(`Unexpected request ${method} ${path}`);
        },
        async binary() {
          return new globalThis.Blob([Buffer.from(PNG_CLEAN)], { type: 'image/png' });
        },
      },
    };

    const card = await mountEvidencePanel(ctx, {
      context: 'shift',
      id: 's-1',
      hooks: {
        reencode: async () => ({ blob: fakeFile(JPEG_CLEAN), contentType: 'image/jpeg', width: 320, height: 240 }),
        xhrFactory: () => {
          postCalls += 1;
          const handlers = {};
          return {
            status: 0,
            responseText: '',
            upload: { addEventListener() {} },
            addEventListener: (ev, fn) => { handlers[ev] = fn; },
            open() {},
            setRequestHeader() {},
            send() { handlers.timeout?.(); },
          };
        },
      },
    });

    const inputs = card.querySelectorAll((n) => n.tagName === 'INPUT');
    assert.equal(inputs.length, 1);
    inputs[0].files = [fakeFile(JPEG_WITH_EXIF)];
    await inputs[0].trigger('change');

    assert.equal(postCalls, 1);
    assert.equal(card.findText('Chưa rõ kết quả'), true);
    const retryButtons = card.querySelectorAll((n) => n.tagName === 'BUTTON' && n.findText('Đối chiếu và thử lại'));
    assert.equal(retryButtons.length, 1);

    await retryButtons[0].trigger('click');
    assert.equal(getCalls, 2, 'must reconcile GET before retrying');
    assert.equal(postCalls, 1, 'must NOT re-POST when server already holds the committed item');
    assert.ok(toasts.some((t) => t.msg.includes('đã có trên máy chủ')));
    ui.dispose();
  } finally {
    URL.createObjectURL = prevCreateUrl;
    URL.revokeObjectURL = prevRevokeUrl;
  }
});
