'use strict';

/**
 * 小程序式本地存储（浏览器 / Capacitor 双模式）
 * ------------------------------------------------------------------
 * - 聊天记录：IndexedDB 持久化，按会话合并服务端历史 + 实时消息，断网也能看。
 * - 图片/文件：同一 URL 只拉取一次，Blob 存 IndexedDB；Capacitor 下再写一份到
 *   原生私有目录 Documents/JingleiChat，供系统分享/离线打开。
 * - 所有 API 均为「增强」：IndexedDB 不可用时自动降级为内存缓存，绝不影响 Web 功能。
 */
(function () {
  const DB_NAME = 'jinglei-local';
  const DB_VERSION = 1;
  const MAX_PER_CONV = 1200;
  const MAX_ASSET_BYTES = 12 * 1024 * 1024;
  const CACHE_MIGRATION_KEY = 'jinglei-native-cache-v2';
  const assetUrls = new Map();
  const memory = { messages: new Map(), assets: new Map() };
  let dbPromise = null;
  let userId = null;
  let hygieneDone = false;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('messages')) {
            const s = db.createObjectStore('messages', { keyPath: 'key' });
            s.createIndex('conv', 'conv', { unique: false });
          }
          if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'url' });
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
    return dbPromise;
  }

  function tx(db, store, mode, fn) {
    return new Promise((resolve) => {
      if (!db) { resolve(null); return; }
      try {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        const req = fn(s);
        // 保留 req.result 原值：store.get() 无记录时返回 undefined，不能当成 true。
        t.oncomplete = () => resolve(req ? req.result : true);
        t.onerror = () => resolve(null);
        t.onabort = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  function convKey(scope, peer) { return `${userId || 'anon'}|${scope || 'dm'}|${peer || 'room'}`; }
  function msgKey(m) { return `${convKey(m.scope, m.peer)}|${m.seq || m.clientMid || `${m.senderId}-${m.createdAt}-${Math.random()}`}`; }
  function hashUrl(url) {
    let h = 5381;
    for (let i = 0; i < url.length; i += 1) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function extOf(url, type) {
    const clean = String(url).split('?')[0];
    const m = clean.match(/\.(png|jpe?g|gif|webp|pdf|txt|docx?|xlsx?|zip|mp[34]|webm|wav|mp3)(\b|$)/i);
    if (m) return m[1].toLowerCase().replace('jpeg', 'jpg');
    const map = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf' };
    return map[type] || 'bin';
  }

  /**
   * #13：原生缓存目录与系统相册隔离。
   * 1) 写 .nomedia：Android/iOS 相册扫描器据此跳过整个 JingleiChat 目录树；
   * 2) 升级迁移：历史上 encoding:'base64' 写出的都是 base64 文本伪图片，
   *    相册显示为灰色占位图。缓存可由 IndexedDB 重建，一次性全部删除。
   * 幂等，任何一步失败都不影响主流程。
   */
  async function nativeCacheHygiene() {
    const bridge = window.JingleiNativeBridge;
    if (!bridge || !bridge.isNative || typeof bridge.call !== 'function') return;
    if (hygieneDone) return;
    hygieneDone = true;
    try {
      await bridge.call('Filesystem', 'writeFile', {
        path: 'JingleiChat/.nomedia', data: '', directory: 'DOCUMENTS',
        encoding: 'utf8', recursive: true,
      });
    } catch { /* 目录只读等场景忽略 */ }
    let migrated = false;
    try { migrated = window.localStorage?.getItem(CACHE_MIGRATION_KEY) === '1'; } catch { /* 隐私模式忽略 */ }
    if (migrated) return;
    try {
      const res = await bridge.call('Filesystem', 'readdir', {
        path: 'JingleiChat/files', directory: 'DOCUMENTS',
      });
      const files = (res && res.files) || [];
      for (const f of files) {
        if (f && f.type === 'file') {
          await bridge.deleteFile(`files/${f.name}`, 'DOCUMENTS').catch(() => {});
        }
      }
      try { window.localStorage?.setItem(CACHE_MIGRATION_KEY, '1'); } catch { /* 忽略 */ }
    } catch { /* 目录不存在：首次安装，跳过 */ }
  }

  async function init(id) {
    if (id) userId = id;
    await openDb();
    await nativeCacheHygiene();
    return Boolean(userId);
  }

  /** 合并历史/实时消息；replace=true 表示该会话重拉首页历史。 */
  async function merge(scope, peer, messages, options) {
    const list = Array.isArray(messages) ? messages : [];
    if (!list.length) return 0;
    const db = await openDb();
    const conv = convKey(scope, peer);
    const normalized = list.map((m) => {
      const item = { ...m, scope: m.scope || scope, peer: m.peer ?? peer, conv, _savedAt: Date.now() };
      item.key = msgKey(item);
      return item;
    });
    if (db) {
      if (options && options.replace) await tx(db, 'messages', 'readwrite', (s) => s.delete(conv));
      for (const item of normalized) {
        const exists = await tx(db, 'messages', 'readonly', (s) => s.get(item.key));
        if (!exists) await tx(db, 'messages', 'readwrite', (s) => s.put(item));
      }
      // 轻量裁剪：只保留最近 MAX_PER_CONV 条，避免本地无限增长。
      const all = await tx(db, 'messages', 'readonly', (s) => s.index('conv').getAll(conv));
      if (Array.isArray(all) && all.length > MAX_PER_CONV) {
        const old = all.sort((a, b) => (b.seq || 0) - (a.seq || 0)).slice(MAX_PER_CONV);
        for (const item of old) await tx(db, 'messages', 'readwrite', (s) => s.delete(item.key));
      }
    } else {
      const arr = memory.messages.get(conv) || [];
      const byKey = new Map(arr.map((m) => [m.key, m]));
      normalized.forEach((m) => { if (!byKey.has(m.key)) byKey.set(m.key, m); });
      memory.messages.set(conv, [...byKey.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0)).slice(-MAX_PER_CONV));
    }
    return normalized.length;
  }

  async function load(scope, peer, limit) {
    const conv = convKey(scope, peer);
    const db = await openDb();
    let arr = [];
    if (db) arr = (await tx(db, 'messages', 'readonly', (s) => s.index('conv').getAll(conv))) || [];
    else arr = memory.messages.get(conv) || [];
    arr.sort((a, b) => (a.seq || 0) - (b.seq || 0) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return limit ? arr.slice(-limit) : arr;
  }

  async function conversations() {
    const db = await openDb();
    if (!db) return [...memory.messages.entries()].map(([conv, msgs]) => ({ conv, last: msgs[msgs.length - 1] }));
    const all = (await tx(db, 'messages', 'readonly', (s) => s.getAll())) || [];
    const map = new Map();
    all.forEach((m) => {
      const cur = map.get(m.conv);
      if (!cur || (m.seq || 0) >= (cur.seq || 0)) map.set(m.conv, m);
    });
    return [...map.entries()].map(([conv, last]) => ({ conv, last }));
  }

  /** 缓存一个图片/文件 URL；返回可直接放进 img.src / a.href 的地址。 */
  async function cacheAsset(url) {
    if (!url || /^(blob:|data:)/.test(url)) return url;
    if (assetUrls.has(url)) return assetUrls.get(url);
    const db = await openDb();
    let record = db ? await tx(db, 'assets', 'readonly', (s) => s.get(url)) : memory.assets.get(url);
    if (record && record.blob && record.size > 0) {
      const objectUrl = URL.createObjectURL(record.blob);
      assetUrls.set(url, objectUrl);
      return objectUrl;
    }
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) return url;
      const blob = await res.blob();
      // #13：0 字节响应（网络中断/404 伪 200/被截断的分片）绝不能落盘，
      // 否则原生私有目录里出现带图片扩展名的空文件，被系统相册收录成灰色占位图。
      if (!blob || blob.size === 0 || blob.size > MAX_ASSET_BYTES) return url;
      record = { url, blob, type: blob.type, size: blob.size, savedAt: Date.now() };
      if (db) await tx(db, 'assets', 'readwrite', (s) => s.put(record));
      else memory.assets.set(url, record);
      const objectUrl = URL.createObjectURL(blob);
      assetUrls.set(url, objectUrl);
      const bridge = window.JingleiNativeBridge;
      if (bridge && bridge.isNative && blob.size <= 8 * 1024 * 1024) {
        const path = `files/${hashUrl(url)}.${extOf(url, blob.type)}`;
        await bridge.writeFile(path, blob, 'DOCUMENTS').then((uri) => {
          if (uri) tx(db, 'assets', 'readwrite', (s) => s.put({ ...record, nativePath: path, nativeUri: uri })).catch(() => {});
        }).catch(() => {});
      }
      return objectUrl;
    } catch { return url; }
  }

  /** 渲染后调用：把聊天里的远程图片/附件替换为本地缓存地址。 */
  function ensureAssets(root) {
    if (!root || !window.JingleiNativeBridge?.isNative) return;
    root.querySelectorAll('img.chat-img').forEach((img) => {
      const src = img.dataset.localSrc || img.getAttribute('src');
      if (!src || img.dataset.localDone) return;
      cacheAsset(src).then((local) => {
        if (local && local !== src) {
          img.dataset.localSrc = src;
          img.dataset.localDone = '1';
          img.src = local;
        }
      }).catch(() => {});
    });
    root.querySelectorAll('.chat-file a[href]').forEach((a) => {
      const href = a.dataset.localSrc || a.getAttribute('href');
      if (!href || a.dataset.localDone) return;
      cacheAsset(href).then((local) => {
        if (local && local !== href) {
          a.dataset.localSrc = href;
          a.dataset.localDone = '1';
          a.href = local;
        }
      }).catch(() => {});
    });
  }

  async function stats() {
    const db = await openDb();
    let messages = 0;
    if (db) messages = (await tx(db, 'messages', 'readonly', (s) => s.count())) || 0;
    else memory.messages.forEach((arr) => { messages += arr.length; });
    let assets = 0; let bytes = 0;
    if (db) {
      const all = (await tx(db, 'assets', 'readonly', (s) => s.getAll())) || [];
      assets = all.length;
      bytes = all.reduce((n, a) => n + (a.size || 0), 0);
    } else {
      assets = memory.assets.size;
      memory.assets.forEach((a) => { bytes += a.size || 0; });
    }
    return { messages, assets, bytes, native: Boolean(window.JingleiNativeBridge?.isNative) };
  }

  async function clear() {
    const db = await openDb();
    if (db) {
      await Promise.all(['messages', 'assets', 'meta'].map((s) => tx(db, s, 'readwrite', (store) => store.clear())));
    }
    memory.messages.clear(); memory.assets.clear();
    assetUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* ignore */ } });
    assetUrls.clear();
    const bridge = window.JingleiNativeBridge;
    if (bridge?.isNative) await bridge.call('JingleiNative', 'clearCache', {}).catch(() => null);
  }

  window.JingleiLocal = { init, merge, load, conversations, cacheAsset, ensureAssets, stats, clear };
})();
