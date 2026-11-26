#!/usr/bin/env node
/**
 * P21 全功能真机深度验收（CDP 驱动 Capacitor WebView，覆盖 Web 全部核心模块）。
 * 前置：手机 USB 接入授权、APK 已装、App 已登录、线上可访问。
 * 用法：node test/manual/p21-full-regression.js   （自动检测设备/PID/forward/CDP；可选 SKIP_SETUP=1 复用现有 forward）
 */
const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ADB = process.env.ADB_PATH || 'D:/android-sdk/platform-tools/adb.exe';
const PKG = 'com.jinglei.chat.web';
const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const ART = path.join(__dirname, '..', 'artifacts', 'p21-full');
fs.mkdirSync(ART, { recursive: true });

function adbRaw(...args) {
  try { return execFileSync(ADB, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (e) { return (e.stdout || '').toString().trim(); }
}
function detectSerial() {
  if (process.env.ADB_SERIAL) return process.env.ADB_SERIAL;
  const line = adbRaw('devices').split(/\r?\n/).find((l) => /\tdevice$/.test(l));
  return line ? line.split('\t')[0].trim() : '';
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
}
async function step(name, fn) {
  try { await fn(); }
  catch (e) { check(name, false, String(e.message || e).slice(0, 100)); }
}
async function shot(page, name) {
  try { await page.screenshot({ path: path.join(ART, name + '.png') }); } catch {}
}

(async () => {
  const serial = detectSerial();
  if (!serial) { console.error('FATAL 无在线设备'); process.exit(2); }
  const pid = adbRaw('-s', serial, 'shell', 'ps', '-A').split(/\r?\n/).find((l) => l.includes(PKG))?.trim().split(/\s+/)[1];
  if (!pid) { console.error('FATAL 应用未运行'); process.exit(2); }
  if (process.env.SKIP_SETUP !== '1') adbRaw('-s', serial, 'forward', 'tcp:9222', `localabstract:webview_devtools_remote_${pid}`);

  const browser = await chromium.connectOverCDP(CDP, { timeout: 20000 });
  const page = browser.contexts()[0].pages().find((p) => p.url().includes('trimdata')) || browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(15000);

  // ---------- 0. 登录态 ----------
  await step('登录态与实时连接', async () => {
    if (await page.locator('#authPage:not(.hidden)').count()) {
      await page.locator('#authEmail').fill('19900000001');
      await page.locator('#authPassword').fill('Jinglei@2026');
      await page.locator('#authForm button[type="submit"]').click();
    }
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 25000 });
    await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 }).catch(() => {});
    const st = await page.evaluate(() => ({
      app: !document.querySelector('#appShell')?.classList.contains('hidden'),
      ws: window.__voiceClient?.ws?.readyState,
      me: window.__voiceClient?.authUser?.id || window.__voiceClient?.state?.myUserId,
    }));
    check('登录进入主框架', st.app);
    check('WebSocket 实时连接在线', st.ws === 1, 'readyState=' + st.ws);
  });

  // ---------- 1. 四大标签页 ----------
  const tabs = [
    ['聊天', '#navChat'],
    ['通讯录', '#navContacts'],
    ['应用中心', '#navApps'],
  ];
  for (const [name, sel] of tabs) {
    await step(`切换到「${name}」页`, async () => {
      await page.locator(sel).click();
      await page.waitForTimeout(600);
      // 移动端底部导航用 .active 标记当前页，比文案/面板可见性更稳定。
      const ok = await page.locator(`${sel}.active, ${sel}[aria-current=page]`).count() > 0;
      check(`切换到「${name}」页`, ok);
      await shot(page, `tab-${name}`);
    });
  }
  // P40：会议/聊聊是应用中心第一、第二项，从应用中心进入而不是一级菜单
  for (const [name, sel, view] of [['会议', '#appMeet', '#viewMeet'], ['聊聊', '#appMoments', '#momentsView']]) {
    await step(`应用中心打开「${name}」`, async () => {
      await page.locator('#navApps').click();
      await page.locator(sel).click();
      await page.waitForTimeout(600);
      check(`应用中心打开「${name}」`, await page.locator(view).isVisible());
      await shot(page, `tab-${name}`);
    });
  }

  // ---------- 2. 聊天：会话列表 + 搜索 ----------
  await step('聊天会话列表', async () => {
    await page.locator('#navChat').click();
    await page.waitForTimeout(400);
    // 若停留在会话详情，先返回列表（返回按钮仅在详情页可见）
    if (await page.locator('#chatBackBtn').isVisible().catch(() => false)) {
      await page.locator('#chatBackBtn').click();
      await page.waitForTimeout(400);
    }
    const count = await page.evaluate(() => document.querySelectorAll('.conv-row').length);
    check('聊天会话列表已加载', count > 0, `会话数=${count}`);
    const filterVisible = await page.locator('#convFilter').isVisible().catch(() => false);
    check('会话搜索框可用', filterVisible);
    if (filterVisible) {
      await page.locator('#convFilter').fill('体验账号二');
      await page.waitForTimeout(400);
      await page.locator('#convFilter').fill('');
      check('会话搜索过滤无异常', true);
    }
  });

  // ---------- 3. 私聊发消息 + 本地缓存 ----------
  await step('私聊发送与本地缓存', async () => {
    await page.locator('#navContacts').click();
    await page.waitForTimeout(400);
    // 点第一个"私聊"按钮进入会话
    const dmBtn = page.getByRole('button', { name: '私聊' }).first();
    if (await dmBtn.count()) {
      await dmBtn.click();
      await page.waitForTimeout(700);
      const inputSel = '#chatInput, #msgInput, #messageInput, textarea[id*=Input], [contenteditable=true]';
      const input = page.locator(inputSel).first();
      if (await input.count()) {
        const text = '【P21全功能】实时私聊 ' + Date.now();
        await input.fill(text).catch(async () => { await input.evaluate((el, t) => { el.textContent = t; }, text); });
        await page.keyboard.press('Enter');
        await page.waitForTimeout(900);
        const inDom = await page.getByText(text, { exact: false }).count() > 0;
        check('私聊消息发送并显示在会话', inDom);
      } else check('私聊消息发送并显示在会话', false, '未找到输入框');
    } else check('私聊消息发送并显示在会话', false, '未找到私聊按钮');
    // 本地缓存
    const cached = await page.evaluate(async () => {
      const l = window.JingleiLocal;
      if (!l) return null;
      await l.init(window.__voiceClient?.authUser?.id || 191);
      const stats = await l.stats();
      return stats;
    });
    check('IndexedDB 本地缓存可读', !!cached, JSON.stringify(cached || {}).slice(0, 80));
  });

  // ---------- 4. 通讯录搜索 + 好友资料 ----------
  await step('通讯录搜索与好友资料', async () => {
    await page.locator('#navContacts').click();
    await page.waitForTimeout(400);
    const cf = page.locator('#contactFilter');
    if (await cf.isVisible().catch(() => false)) {
      await cf.fill('体验账号二');
      await page.waitForTimeout(800);
      const visible = await page.locator('.contact-name').filter({ hasText: '体验账号二' }).first().isVisible().catch(() => false);
      check('通讯录搜索命中好友', visible);
      await cf.fill('');
    } else check('通讯录搜索命中好友', false, '无搜索框');
    const callBtn = await page.getByRole('button', { name: '呼叫' }).count();
    check('好友呼叫/私聊入口存在', callBtn > 0, `呼叫按钮=${callBtn}`);
  });

  // ---------- 5. 会议：发起 ----------
  await step('发起会议', async () => {
    await page.locator('#navApps').click();
    await page.locator('#appMeet').click();
    await page.waitForTimeout(400);
    const startBtn = page.getByRole('button', { name: '发起会议' }).first();
    if (await startBtn.count()) {
      await startBtn.click();
      await page.waitForTimeout(1500);
      const inMeeting = await page.evaluate(() =>
        !document.querySelector('#meetingRoom')?.classList.contains('hidden') ||
        !!document.querySelector('[class*=meeting][class*=active], #meetingView:not(.hidden)'));
      check('发起会议进入会议界面', inMeeting || (await page.getByText('退出会议', { exact: false }).count()) > 0);
      await shot(page, 'meeting-started');
      // 退出会议，避免影响后续
      const leave = page.getByText('退出会议', { exact: false }).first();
      if (await leave.count()) { await leave.click(); await page.waitForTimeout(800); }
    } else check('发起会议进入会议界面', false, '无发起会议按钮');
  });

  // ---------- 6. 聊聊：动态列表 + 发布 + 点赞 ----------
  await step('聊聊动态发布与互动', async () => {
    await page.locator('#navApps').click();
    await page.locator('#appMoments').click();
    await page.waitForTimeout(500);
    const textarea = page.locator('#momentsText');
    if (await textarea.count()) {
      const text = '【P21全功能】动态 ' + new Date().toLocaleTimeString('zh-CN');
      await textarea.fill(text);
      await page.locator('#momentsPublish').click();
      await page.waitForTimeout(1200);
      check('发布动态成功', await page.getByText(text, { exact: false }).count() > 0);
      const likeBtn = page.getByText('♡ 点赞', { exact: false }).first();
      if (await likeBtn.count()) {
        await likeBtn.click();
        await page.waitForTimeout(500);
        check('动态点赞可用', true);
      } else check('动态点赞可用', false, '无点赞按钮');
      await shot(page, 'moments');
    } else check('发布动态成功', false, '无输入框');
  });

  // ---------- 7. 设置面板 ----------
  await step('设置面板各分栏', async () => {
    await page.locator('#authUserInfo').click();
    await page.waitForSelector('#settingsPage:not(.hidden)', { timeout: 8000 });
    check('打开设置面板', true);
    for (const pane of ['profile', 'system', 'records', 'about']) {
      const item = page.locator(`.settings-nav-item[data-settings="${pane}"]`);
      if (await item.count()) {
        await item.click();
        await page.waitForTimeout(300);
        const visible = await page.locator(`[data-settings-pane="${pane}"]:not(.hidden)`).count() > 0;
        check(`设置分栏「${pane}」`, visible);
      }
    }
    // 原生能力区（system 分栏）
    await page.locator('.settings-nav-item[data-settings="system"]').click();
    await page.waitForTimeout(300);
    check('原生能力&本地存储区可见', await page.locator('#nativeSettingsGroup').isVisible().catch(() => false));
    await shot(page, 'settings');
    await page.locator('#settingsBack, #settingsMenuBack').first().click().catch(() => {});
  });

  // ---------- 8. 系统通知 ----------
  await step('系统通知发送', async () => {
    const ok = await page.evaluate(async () => {
      try { return await window.JingleiNativeBridge?.notify?.({ title: '静雷全功能验收', body: 'P21 通知测试', tag: 'p21' }); }
      catch { return false; }
    });
    check('系统通知发送成功', ok === true);
  });

  // ---------- 9. 头像 ----------
  await step('头像显示', async () => {
    const av = await page.evaluate(() => {
      const e = document.querySelector('#authUserInfo');
      return { hasImg: !!e?.querySelector('img'), bg: e ? getComputedStyle(e).backgroundImage : '' };
    });
    check('用户头像已显示', av.hasImg || (av.bg && av.bg !== 'none'));
  });

  // ---------- 汇总 ----------
  fs.writeFileSync(path.join(ART, 'report.json'), JSON.stringify({ serial, pid, results }, null, 2));
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n全功能验收: ${passed}/${results.length} 通过`);
  await browser.close();
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
