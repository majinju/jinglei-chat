'use strict';

/**
 * 原生能力桥接（Capacitor / 浏览器双模式）
 * ------------------------------------------------------------------
 * Web 端功能保持 100% 一致：本文件只做「能力增强」，不改变任何业务逻辑。
 * - Capacitor 安卓壳里：调用自定义 JingleiNative 插件 + 官方 Preferences /
 *   Filesystem / LocalNotifications / Network / Device / Share / Haptics 插件。
 * - 普通浏览器里：全部回退到 Web API（Notification / localStorage / navigator），
 *   因此该文件可无条件随 Web 端一起部署。
 */
(function () {
  function currentCap() { return window.Capacitor || null; }
  function detectNative() {
    const c = currentCap();
    return Boolean(c && (typeof c.isNativePlatform === 'function'
      ? c.isNativePlatform()
      : c.androidBridge || (c.webkit && c.webkit.messageHandlers && c.webkit.messageHandlers.bridge)));
  }
  const isNative = detectNative();

  function call(plugin, method, options) {
    const cap = currentCap();
    if (!detectNative() || !cap || typeof cap.nativePromise !== 'function') {
      return Promise.reject(new Error('当前不是原生环境'));
    }
    return cap.nativePromise(plugin, method, options || {});
  }

  function listen(plugin, eventName, callback) {
    const cap = currentCap();
    if (!detectNative() || !cap || typeof cap.addListener !== 'function') return null;
    try { return cap.addListener(plugin, eventName, callback); } catch { return null; }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
      reader.onerror = () => reject(new Error('文件读取失败'));
      reader.readAsDataURL(blob);
    });
  }

  function base64ToBlob(base64, mime) {
    const bin = atob(base64 || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'application/octet-stream' });
  }

  async function requestPermissions() {
    if (isNative) {
      try {
        const res = await call('JingleiNative', 'requestPermissions', {});
        return { native: true, ...(res || {}) };
      } catch (err) {
        return { native: true, error: String(err && err.message || err) };
      }
    }
    const out = { native: false };
    if (typeof Notification !== 'undefined') {
      try { out.notifications = await Notification.requestPermission(); } catch { out.notifications = 'unsupported'; }
    }
    // 只在用户主动点「授权」时才申请摄像头/麦克风，避免页面加载即弹窗。
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      stream.getTracks().forEach((t) => t.stop());
      out.camera = 'granted'; out.microphone = 'granted';
    } catch { out.camera = 'denied'; out.microphone = 'denied'; }
    return out;
  }

  async function getPermissions() {
    if (isNative) {
      try { return await call('JingleiNative', 'getPermissions', {}); } catch { return {}; }
    }
    return {
      notifications: typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
    };
  }

  /** 系统通知：原生优先；原生失败时自动回退浏览器通知。 */
  async function notify(options) {
    const payload = {
      id: Number(options.id) || (Date.now() % 2147483647),
      title: String(options.title || '静雷聊天'),
      body: String(options.body || ''),
      tag: String(options.tag || 'jinglei-chat'),
    };
    if (isNative) {
      try { await call('JingleiNative', 'notify', payload); return true; } catch { /* 继续回退 */ }
      try {
        await call('LocalNotifications', 'schedule', {
          notifications: [{
            ...payload,
            schedule: { at: new Date(Date.now() + 200) },
            sound: null,
            smallIcon: 'ic_launcher',
          }],
        });
        return true;
      } catch { /* 继续回退 */ }
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const n = new Notification(payload.title, { body: payload.body, tag: payload.tag, icon: '/logo.svg' });
        setTimeout(() => { try { n.close(); } catch { /* ignore */ } }, 6000);
        return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  function storeGet(key) {
    if (isNative) return call('Preferences', 'get', { key }).then((r) => r && r.value).catch(() => null);
    try { return Promise.resolve(localStorage.getItem(key)); } catch { return Promise.resolve(null); }
  }
  function storeSet(key, value) {
    if (isNative) return call('Preferences', 'set', { key, value: String(value) }).catch(() => null);
    try { localStorage.setItem(key, String(value)); } catch { /* ignore */ }
    return Promise.resolve(null);
  }
  function storeRemove(key) {
    if (isNative) return call('Preferences', 'remove', { key }).catch(() => null);
    try { localStorage.removeItem(key); } catch { /* ignore */ }
    return Promise.resolve(null);
  }

  /** 文件写入原生私有目录（Documents/JingleiChat），浏览器环境返回 null 由 IndexedDB 接管。 */
  async function writeFile(path, blob, directory) {
    if (!isNative || !blob) return null;
    try {
      const data = await blobToBase64(blob);
      await call('Filesystem', 'writeFile', {
        path: `JingleiChat/${path}`,
        data,
        directory: directory || 'DOCUMENTS',
        // #13：Capacitor Filesystem 的 Encoding 枚举只有 utf8/ascii/utf16，
        // 没有 'base64'。省略 encoding 才会把 base64 解码为二进制写盘；
        // 传 encoding:'base64' 会把 base64 文本原样写入，相册显示灰色占位图。
        recursive: true,
      });
      const uri = await call('Filesystem', 'getUri', { path: `JingleiChat/${path}`, directory: directory || 'DOCUMENTS' });
      return (uri && uri.uri) || null;
    } catch { return null; }
  }

  async function readFile(path, directory) {
    if (!isNative) return null;
    try {
      // 同上：省略 encoding 时插件返回 base64 字符串，正是 base64ToBlob 的入参。
      const res = await call('Filesystem', 'readFile', { path: `JingleiChat/${path}`, directory: directory || 'DOCUMENTS' });
      return res && res.data ? base64ToBlob(res.data, 'application/octet-stream') : null;
    } catch { return null; }
  }

  async function deleteFile(path, directory) {
    if (!isNative) return false;
    try {
      await call('Filesystem', 'deleteFile', { path: `JingleiChat/${path}`, directory: directory || 'DOCUMENTS' });
      return true;
    } catch { return false; }
  }

  function fileSrc(uri) {
    if (!uri) return '';
    try {
      const cap = currentCap();
      return cap && typeof cap.convertFileSrc === 'function' ? cap.convertFileSrc(uri) : uri;
    } catch { return uri; }
  }

  async function networkStatus() {
    if (isNative) {
      try { return await call('Network', 'getStatus', {}); } catch { /* fallback */ }
    }
    return { connected: navigator.onLine !== false, connectionType: 'unknown' };
  }

  async function deviceInfo() {
    if (isNative) {
      try { return await call('Device', 'getInfo', {}); } catch { /* fallback */ }
    }
    return { platform: 'web', os: 'web', model: navigator.userAgent.slice(0, 80) };
  }

  async function haptic(style) {
    if (isNative) {
      try { await call('Haptics', 'impact', { style: style || 'medium' }); return true; } catch { /* fallback */ }
    }
    if (typeof navigator.vibrate === 'function') { try { navigator.vibrate(30); return true; } catch { /* ignore */ } }
    return false;
  }

  async function share(payload) {
    if (isNative) {
      try { await call('Share', 'share', payload); return true; } catch { return false; }
    }
    if (navigator.share) {
      try { await navigator.share(payload); return true; } catch { return false; }
    }
    return false;
  }

  async function bringToFront() {
    if (!isNative) return false;
    try { await call('JingleiNative', 'bringToFront', {}); return true; } catch { return false; }
  }

  function onAppStateChange(cb) {
    const listener = listen('App', 'stateChange', (state) => cb && cb(state));
    if (!listener) {
      const handler = () => cb && cb({ isActive: document.visibilityState === 'visible' });
      document.addEventListener('visibilitychange', handler);
      return { remove: () => document.removeEventListener('visibilitychange', handler) };
    }
    return listener;
  }

  function onNotificationTap(cb) {
    return listen('LocalNotifications', 'localNotificationActionPerformed', (res) => cb && cb(res));
  }

  /** P19：启动后台信使；P26：传终端 key，后台可代收来电并在回前台时转交 WebView。 */
  async function startMessenger(selfId, contacts, clientKey) {
    if (!isNative) return false;
    try {
      let token = null;
      try { token = localStorage.getItem('jinglei-session-token'); } catch { /* ignore */ }
      if (!token) return false;
      await call('JingleiNative', 'startMessenger', {
        cookie: 'session=' + token,
        selfId: Number(selfId) || 0,
        contacts: JSON.stringify(contacts || {}),
        clientKey: String(clientKey || ''),
      });
      return true;
    } catch { return false; }
  }
  function stopMessenger() {
    if (!isNative) return Promise.resolve(false);
    return call('JingleiNative', 'stopMessenger', {}).then(() => true).catch(() => false);
  }
  function setAppForeground(foreground) {
    if (!isNative) return;
    call('JingleiNative', 'setAppForeground', { foreground: Boolean(foreground) }).catch(() => {});
  }

  /**
   * P38：后台保活自检——原生读取信使进程状态快照 + 系统设置，
   * 返回 { level, issues, guide, batteryIgnored, ... }；浏览器模式返回 null。
   */
  function getKeepAliveStatus() {
    if (!isNative) return Promise.resolve(null);
    return call('JingleiNative', 'getKeepAliveStatus', {}).catch(() => null);
  }
  /** P38：跳转电池/通知/应用详情设置页。target: battery | notification | app */
  function openKeepAliveSettings(target) {
    if (!isNative) return Promise.resolve(false);
    return call('JingleiNative', 'openKeepAliveSettings', { target: target || 'app' })
      .then(() => true).catch(() => false);
  }
  /** P38：强制重建后台长连接。 */
  function restartKeepAlive() {
    if (!isNative) return Promise.resolve(false);
    return call('JingleiNative', 'restartKeepAlive', {}).then(() => true).catch(() => false);
  }

  /** P27：从原生读取真实状态栏/导航栏高度，写入 CSS 变量，避免 edge-to-edge 下页面顶到状态栏。 */
  function getSafeInsets() {
    if (!isNative) return Promise.resolve({ top: 0, bottom: 0 });
    return call('JingleiNative', 'getSafeInsets', {}).catch(() => ({ top: 0, bottom: 0 }));
  }
  if (isNative) {
    getSafeInsets().then((insets) => {
      const root = document.documentElement;
      if (Number(insets?.top) > 0) root.style.setProperty('--safe-top', `${Number(insets.top)}px`);
      if (Number(insets?.bottom) > 0) root.style.setProperty('--safe-bottom', `${Number(insets.bottom)}px`);
    });
  }

  window.JingleiNativeBridge = {
    get isNative() { return detectNative(); },
    get platform() { return detectNative() ? (currentCap()?.getPlatform?.() || 'android') : 'web'; },
    get cap() { return currentCap(); },
    call,
    listen,
    requestPermissions,
    getPermissions,
    notify,
    storeGet,
    storeSet,
    storeRemove,
    writeFile,
    readFile,
    deleteFile,
    fileSrc,
    networkStatus,
    deviceInfo,
    haptic,
    share,
    bringToFront,
    onAppStateChange,
    onNotificationTap,
    startMessenger,
    stopMessenger,
    setAppForeground,
    getKeepAliveStatus,
    openKeepAliveSettings,
    restartKeepAlive,
    /** 原生下载附件：url 需为同源完整地址，name 为原始文件名 */
    downloadFile: (url, name) => call('JingleiNative', 'downloadFile', { url: String(url), name: String(name || 'attachment') }),
    getSafeInsets,
  };
})();
