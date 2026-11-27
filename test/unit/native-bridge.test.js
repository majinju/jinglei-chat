'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');

function loadBrowserScripts() {
  const store = new Map();
  const context = {
    console,
    Promise, Map, Set, Date, Math, JSON, Uint8Array,
    setTimeout, clearTimeout,
    navigator: { onLine: true, userAgent: 'node-test' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
  context.window = context;
  context.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  vm.createContext(context);
  for (const file of ['native-bridge.js', 'local-store.js']) {
    const code = fs.readFileSync(path.join(root, 'public', file), 'utf8');
    vm.runInContext(code, context, { filename: file });
  }
  return context;
}

test('浏览器模式下原生桥接安全降级', async () => {
  const ctx = loadBrowserScripts();
  const bridge = ctx.window.JingleiNativeBridge;
  assert.equal(bridge.isNative, false);
  assert.equal(bridge.platform, 'web');
  await bridge.storeSet('k', 'v');
  assert.equal(await bridge.storeGet('k'), 'v');
  assert.equal(await bridge.notify({ title: 't', body: 'b' }), false);
  assert.equal(typeof bridge.downloadFile, 'function', 'APP 附件下载应通过原生桥接');
  await assert.rejects(() => bridge.downloadFile('https://example.com/a', 'a.txt'));
  const net = await bridge.networkStatus();
  assert.equal(net.connected, true);
});

test('本地聊天记录可写入、去重并按 seq 排序', async () => {
  const ctx = loadBrowserScripts();
  const local = ctx.window.JingleiLocal;
  assert.equal(await local.init(42), true);
  await local.merge('dm', 7, [
    { seq: 2, content: 'second', senderId: 7 },
    { seq: 1, content: 'first', senderId: 42 },
  ]);
  await local.merge('dm', 7, [{ seq: 2, content: 'second-dup', senderId: 7 }]);
  const msgs = await local.load('dm', 7);
  assert.equal(msgs.length, 2);
  assert.equal(Array.from(msgs, (m) => m.seq).join(','), '1,2');
  assert.equal(msgs[1].content, 'second');
  const stats = await local.stats();
  assert.equal(stats.messages, 2);
  assert.equal(stats.native, false);
  await local.clear();
  assert.equal((await local.stats()).messages, 0);
});
