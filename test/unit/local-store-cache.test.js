'use strict';

/**
 * #13：移动端反复生成空图片，污染系统相册。
 *
 * 现场证据：相册里出现名为 10cpyu9 的 0 字节 PNG，路径
 * Documents/JingleiChat/files。10cpyu9 = parseInt(base36) = djb2 hash，
 * 正是 local-store.js 的 hashUrl(url) 输出 —— 由 cacheAsset() 写入原生目录。
 *
 * 本测试用伪 Capacitor 环境复现「空 blob 被落盘」与「缓存目录未隔离相册」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');

function loadNativeContext(options = {}) {
  const calls = [];
  const store = new Map();

  class FileReaderShim {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((ab) => {
        const base64 = Buffer.from(ab).toString('base64');
        this.result = `data:${blob.type || 'application/octet-stream'};base64,${base64}`;
        if (typeof this.onload === 'function') this.onload();
      }).catch((err) => {
        if (typeof this.onerror === 'function') this.onerror(err);
      });
    }
  }

  const context = {
    console, Promise, Map, Set, Date, Math, JSON, Uint8Array, ArrayBuffer,
    Blob, Buffer, FileReader: FileReaderShim,
    setTimeout, clearTimeout,
    navigator: { onLine: true, userAgent: 'node-native-test' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    URL: {
      createObjectURL: () => 'blob:mock',
      revokeObjectURL: () => {},
    },
    fetch: async () => ({
      ok: true,
      blob: async () => new Blob(options.blobSize === 0 ? [] : ['real-image-bytes'], { type: options.blobType || 'image/png' }),
    }),
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      convertFileSrc: (u) => u,
      nativePromise: async (plugin, method, opts) => {
        calls.push({ plugin, method, opts });
        if (plugin === 'Filesystem' && method === 'readdir') {
          return { files: options.dirEntries || [] };
        }
        if (plugin === 'Filesystem' && method === 'getUri') {
          return { uri: `file:///data/JingleiChat/${opts.path}` };
        }
        return {};
      },
    },
  };
  context.window = context;
  context.document = {
    visibilityState: 'visible',
    documentElement: { style: { setProperty() {} } },
    addEventListener() {},
    removeEventListener() {},
  };
  vm.createContext(context);
  for (const file of ['native-bridge.js', 'local-store.js']) {
    const code = fs.readFileSync(path.join(root, 'public', file), 'utf8');
    vm.runInContext(code, context, { filename: file });
  }
  return { ctx: context, calls };
}

const nativeWrites = (calls) => calls.filter((c) => c.plugin === 'Filesystem' && c.method === 'writeFile');

test('空图片 blob 不写入原生缓存（相册空文件根因）', async () => {
  const { ctx, calls } = loadNativeContext({ blobSize: 0, blobType: 'image/png' });
  const result = await ctx.window.JingleiLocal.cacheAsset('/api/chat/file/x.png');
  assert.equal(result, '/api/chat/file/x.png', '空图片应回退原始 URL');
  const writes = nativeWrites(calls);
  assert.equal(writes.length, 0, '0 字节 blob 不得写入 Documents/JingleiChat/files，否则相册出现空图片');
});

test('非空图片 blob 仍写入原生缓存（回归保护）', async () => {
  const { ctx, calls } = loadNativeContext({ blobSize: 8 });
  await ctx.window.JingleiLocal.cacheAsset('/api/chat/file/real.png');
  const writes = nativeWrites(calls);
  assert.equal(writes.length, 1, '正常图片仍应写入原生缓存供离线打开');
  assert.match(writes[0].opts.path, /^JingleiChat\/files\/[a-z0-9]+\.png$/);
});

test('初始化时投放 .nomedia 阻止相册收录缓存目录', async () => {
  const { ctx, calls } = loadNativeContext();
  await ctx.window.JingleiLocal.init(42);
  await new Promise((r) => setTimeout(r, 0));
  const writes = nativeWrites(calls);
  const nomedia = writes.find((w) => w.opts.path === 'JingleiChat/.nomedia');
  assert.ok(nomedia, '缓存树需 .nomedia，系统相册才不会扫描 Documents/JingleiChat/files');
  assert.equal(nomedia.opts.recursive, true, '首次安装目录不存在，必须 recursive:true 才能写入');
});

test('缓存清理幂等：重复 init 不重复扫描原生目录', async () => {
  const { ctx, calls } = loadNativeContext();
  await ctx.window.JingleiLocal.init(42);
  await ctx.window.JingleiLocal.init(42);
  await new Promise((r) => setTimeout(r, 0));
  const dirs = calls.filter((c) => c.plugin === 'Filesystem' && c.method === 'readdir');
  assert.equal(dirs.length, 1, '每次登录都会调 init，清理只应执行一次');
});

test('初始化时清理已存在的 0 字节缓存文件', async () => {
  const { ctx, calls } = loadNativeContext({
    dirEntries: [
      { name: '10cpyu9.png', type: 'file', size: 0 },
      { name: 'good.png', type: 'file', size: 2048 },
    ],
  });
  await ctx.window.JingleiLocal.init(42);
  await new Promise((r) => setTimeout(r, 0));
  const deletes = calls.filter((c) => c.plugin === 'Filesystem' && c.method === 'deleteFile');
  assert.deepEqual(deletes.map((d) => d.opts.path), ['JingleiChat/files/10cpyu9.png']);
});
