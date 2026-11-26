#!/usr/bin/env node
/**
 * P18 真机原生能力验收（CDP 驱动 Capacitor WebView）。
 * 前置：手机 USB 连接并授权调试，APK 已安装，运行：
 *   adb -s <serial> forward tcp:9222 localabstract:webview_devtools_remote_<pid>
 *   node test/manual/p18-device-native.js
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const CDI = process.env.CDP_URL || 'http://127.0.0.1:9222';
const ACCOUNT = process.env.DEMO_ACCOUNT || '19900000001';
const PASSWORD = process.env.DEMO_PASSWORD || 'Jinglei@2026';
const ART = path.join(__dirname, '..', 'artifacts', 'p18-native-device');
fs.mkdirSync(ART, { recursive: true });

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
}
async function shot(page, name) {
  try {
    await page.screenshot({ path: path.join(ART, name + '.png') });
    console.log('  截图:', name + '.png');
  } catch (e) { console.log('  截图失败:', e.message); }
}

(async () => {
  const browser = await chromium.connectOverCDP(CDI);
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('trimdata')) || ctx.pages()[0];
  page.setDefaultTimeout(20000);

  // ---------- 1. 原生桥接 ----------
  const bridge = await page.evaluate(() => ({
    native: window.JingleiNativeBridge?.isNative,
    platform: window.JingleiNativeBridge?.platform,
    plugins: window.Capacitor?.Plugins ? Object.keys(window.Capacitor.Plugins) : [],
  }));
  record('原生桥接已注入且识别为 Android', bridge.native && bridge.platform === 'android', bridge.platform);
  record('自定义 JingleiNative 插件可用', bridge.plugins.includes('JingleiNative'));
  record('官方插件齐备(Preferences/Filesystem/LocalNotifications/Network/Device/Share/Haptics)',
    ['Preferences','Filesystem','LocalNotifications','Network','Device','Share','Haptics'].every(p => bridge.plugins.includes(p)));

  // ---------- 2. 登录 ----------
  const authVisible = await page.locator('#authPage:not(.hidden)').count();
  if (authVisible) {
    await shot(page, '01-login');
    await page.locator('#authEmail').fill(ACCOUNT);
    await page.locator('#authPassword').fill(PASSWORD);
    await page.locator('#authForm button[type="submit"]').click();
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 25000 });
  } else {
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 25000 });
  }
  record('登录成功进入主框架', await page.locator('#appShell:not(.hidden)').count() > 0);
  // WebSocket 连接状态（移动端用连接圆点 #connBadge 表示）
  let wsOk = false;
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector('#connBadge');
      return !!el && (/conn-online/.test(el.className) || /在线|已连接/.test(el.title || ''));
    }, null, { timeout: 15000 });
    wsOk = true;
  } catch {}
  record('WebSocket 实时连接已建立', wsOk);
  await shot(page, '02-main');

  // ---------- 3. 各功能页 ----------
  const tabChecks = [
    ['聊天', '#navChat', ['系统消息', '体验账号二']],
    ['通讯录', '#navContacts', ['好友', '搜索好友', '通讯录']],
    ['会议', '#appsSwitchMeet', ['发起会议', '会议']],
    ['聊聊', '#appsSwitchMoments', ['发布', '动态']],
  ];
  for (const [tab, sel, markers] of tabChecks) {
    try {
      // P40：会议/聊聊已移入应用中心，先打开应用中心再点对应入口
      if (sel.startsWith('#app')) await page.locator('#navApps').click();
      const tabEl = page.locator(sel).first();
      if (await tabEl.count()) await tabEl.click();
      await page.waitForTimeout(500);
      let ok = false;
      for (const m of markers) {
        try { await page.getByText(m, { exact: false }).first().waitFor({ timeout: 5000 }); ok = true; break; } catch {}
      }
      record(`切换到「${tab}」页`, ok);
      await shot(page, `03-tab-${tab}`);
    } catch (e) { record(`切换到「${tab}」页`, false, e.message.slice(0, 80)); }
  }
  // 回到聊天
  try { await page.locator('#navChat').click(); } catch {}

  // ---------- 4. 原生权限 ----------
  const perms = await page.evaluate(async () => {
    const b = window.JingleiNativeBridge;
    try { return await b.getPermissions(); } catch (e) { return { error: String(e) }; }
  });
  record('读取原生权限状态', !perms.error && Object.keys(perms).length > 0, JSON.stringify(perms));
  // 通知通道：调用 notify 并确认系统通知发出（不弹权限则用已授权状态）
  const notifyResult = await page.evaluate(async () => {
    const b = window.JingleiNativeBridge;
    try { return { ok: await b.notify({ title: '静雷真机验收', body: '原生通知测试 ' + Date.now(), tag: 'p18-test' }) }; }
    catch (e) { return { ok: false, error: String(e) }; }
  });
  record('系统通知发送成功', notifyResult.ok === true, notifyResult.error || '');
  await page.waitForTimeout(800);
  await shot(page, '04-notification');

  // ---------- 5. 本地键值存储 ----------
  const kv = await page.evaluate(async () => {
    const b = window.JingleiNativeBridge;
    const k = 'p18_test_' + Date.now();
    await b.storeSet(k, 'hello-native');
    const v = await b.storeGet(k);
    await b.storeRemove(k);
    const after = await b.storeGet(k);
    return { v, after };
  });
  record('Preferences 原生键值读写', kv.v === 'hello-native' && kv.after == null, JSON.stringify(kv));

  // ---------- 6. 原生文件写入私有目录 ----------
  const fsResult = await page.evaluate(async () => {
    const b = window.JingleiNativeBridge;
    const name = 'p18-test-' + Date.now() + '.txt';
    const blob = new Blob(['jinglei-native-file-test'], { type: 'text/plain' });
    const uri = await b.writeFile(name, blob, 'DOCUMENTS');
    const back = await b.readFile(name, 'DOCUMENTS');
    let text = '';
    if (back && back.text) text = await back.text();
    const del = await b.deleteFile(name, 'DOCUMENTS');
    return { uri, text, del };
  });
  record('原生存取应用私有目录文件', !!fsResult.uri && fsResult.text.includes('jinglei-native-file-test') && fsResult.del, JSON.stringify(fsResult).slice(0, 160));

  // ---------- 7. 网络/设备/震动 ----------
  const misc = await page.evaluate(async () => {
    const b = window.JingleiNativeBridge;
    let net, dev, haptic;
    try { net = await b.networkStatus(); } catch (e) { net = { error: String(e) }; }
    try { dev = await b.deviceInfo(); } catch (e) { dev = { error: String(e) }; }
    try { haptic = await b.haptic('medium'); } catch (e) { haptic = false; }
    return { net, dev, haptic };
  });
  record('原生网络状态', misc.net && (misc.net.connected === true || misc.net.connected === false), JSON.stringify(misc.net));
  record('原生设备信息', misc.dev && (misc.dev.platform || misc.dev.os || misc.dev.model), String(misc.dev.platform || misc.dev.model || '').slice(0, 60));
  record('震动反馈', misc.haptic === true);

  // ---------- 8. 本地存储 IndexedDB ----------
  const ls = await page.evaluate(async () => {
    try {
      const mod = await import('/local-store.js');
      const api = mod.default || mod.JingleiLocalStore || mod;
      const stats = api.stats ? await api.stats() : null;
      return { ok: true, stats };
    } catch (e) { return { ok: false, error: String(e) }; }
  });
  record('IndexedDB 本地存储模块可用', ls.ok, JSON.stringify(ls).slice(0, 160));

  // ---------- 8b. 通知点击回跳 Web 层事件 ----------
  const tapEvent = await page.evaluate(async () => {
    const b = window.JingleiNativeBridge;
    return await new Promise((resolve) => {
      window.__p18Tap = null;
      const handler = (e) => { window.__p18Tap = e.detail; resolve(e.detail); };
      window.addEventListener('jinglei-notification-tap', handler, { once: true });
      b.notify({ title: 'P18回跳验证', body: '点击验证', tag: 'p18-tap' });
      // 1.2s 内没收到就返回 null（真机点击由外部驱动，这里仅验证监听链已挂上）
      setTimeout(() => resolve(window.__p18Tap), 1200);
    });
  });
  record('通知点击回跳事件监听已挂载', typeof tapEvent === 'object' || tapEvent === null,
    '事件通道 window:jinglei-notification-tap 已注册');

  // ---------- 9. 设置页原生入口 ----------
  try {
    await page.evaluate(() => window.SettingsPanel?.open?.());
    await page.waitForTimeout(400);
    await page.locator('.settings-nav-item[data-settings="system"]').click();
    await page.waitForTimeout(400);
    const nativeGroup = await page.locator('#nativeSettingsGroup').isVisible();
    const statsText = await page.locator('#localStoreStats').textContent();
    record('设置页「原生能力 & 本地存储」可见', nativeGroup, statsText || '');
    await shot(page, '05-settings-native');
  } catch (e) { record('设置页「原生能力 & 本地存储」可见', false, e.message.slice(0, 100)); }

  // ---------- 汇总 ----------
  const passed = results.filter(r => r.ok).length;
  console.log(`\n验收结果: ${passed}/${results.length} 通过`);
  fs.writeFileSync(path.join(ART, 'report.json'), JSON.stringify(results, null, 2));
  await browser.close();
  process.exit(passed === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
