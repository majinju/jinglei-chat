'use strict';

/** P20 真机验收：设置页返回按钮 + 通话按钮统一右上角（取消工具栏）。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const OUT = path.resolve(__dirname, '../../test-artifacts/p20');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function cookieCtx(browser, viewport) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: TOKEN, domain: 'trimdata.cn', path: '/', secure: true }]);
  return ctx;
}

(async () => {
  const browser = await chromium.launch({
    executablePath: EDGE, headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    // ========== PC ==========
    const ctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message)));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });

    // ---- 1) 工具栏无通话按钮，右上角有通话按钮 ----
    const toolbarCalls = await page.evaluate(() => {
      const bar = document.querySelector('#chatForm .chat-toolbar');
      return {
        toolbarVoice: !!bar?.querySelector('#dmCallVoice'),
        toolbarVideo: !!bar?.querySelector('#dmCallVideo'),
        headVoiceInBar: !!document.querySelector('.chat-win-head #dmCallVoice'),
        headVideoInBar: !!document.querySelector('.chat-win-head #dmCallVideo'),
      };
    });
    check('工具栏已无通话按钮', !toolbarCalls.toolbarVoice && !toolbarCalls.toolbarVideo, JSON.stringify(toolbarCalls));
    check('私聊通话按钮在右上角', toolbarCalls.headVoiceInBar && toolbarCalls.headVideoInBar);

    // ---- 2) 打开私聊：右上角私聊按钮可见，群按钮隐藏 ----
    // 会话列表可能为空，从通讯录选好友发起私聊
    await page.locator('#navContacts').click();
    await page.waitForTimeout(500);
    const dmBtn = page.locator('#contactList [data-dm]').first();
    if (await dmBtn.count()) {
      await dmBtn.click();
      await page.waitForTimeout(600);
      check('私聊会话显示右上角私聊通话按钮', await page.locator('#dmCallVoice').isVisible() && await page.locator('#dmCallVideo').isVisible());
      check('私聊会话隐藏群通话按钮', !(await page.locator('#groupCallVoice').isVisible()));
      // 点击语音通话按钮，验证真的发起呼叫（而非无反应）
      const dmId = await page.evaluate(() => window.__voiceClient.chat.getState().currentDm);
      await page.locator('#dmCallVoice').click();
      await page.waitForTimeout(600);
      const callState = await page.evaluate(() => ({
        state: window.__voiceClient.state,
        peerUserId: window.__voiceClient.peerUserId,
      }));
      // 被叫可能不在线导致 state 停在 idle，但 peerUserId 被设置证明按钮回调已执行
      check('右上角语音按钮能发起呼叫', Number(callState.peerUserId) === Number(dmId), `peer=${callState.peerUserId} dm=${dmId} state=${callState.state}`);
      if (callState.state !== 'idle') {
        await page.evaluate(() => window.__voiceClient.endCall(false));
        await page.waitForTimeout(500);
      }
    } else {
      check('私聊会话显示右上角私聊通话按钮', false, '无好友会话');
      check('私聊会话隐藏群通话按钮', false, '无好友会话');
      check('右上角语音按钮能发起呼叫', false, '无好友会话');
    }
    await page.locator('#navChat').click();
    await page.waitForTimeout(300);

    // ---- 3) 设置页返回按钮 ----
    await page.evaluate(() => window.SettingsPanel?.open?.());
    await page.waitForTimeout(500);
    check('设置页有返回按钮', await page.locator('#settingsPage .settings-back:visible').count() >= 1);
    await page.locator('#settingsPage .settings-back:visible').first().click();
    await page.waitForTimeout(500);
    check('设置页返回按钮可关闭设置', await page.locator('#settingsPage').evaluate((e) => e.classList.contains('hidden')));
    check('PC 无JS异常', errs.length === 0, errs.slice(0, 2).join(' | '));
    await page.screenshot({ path: path.join(OUT, 'pc-settings-back.png') });
    await ctx.close();

    // ========== 移动端 ==========
    const mctx = await cookieCtx(browser, { width: 390, height: 844 });
    const mp = await mctx.newPage();
    const merrs = [];
    mp.on('pageerror', (e) => merrs.push(String(e.message)));
    await mp.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await mp.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });

    // ---- 4) 移动端设置页返回按钮 ----
    await mp.evaluate(() => window.SettingsPanel?.open?.());
    await mp.waitForTimeout(600);
    check('移动端设置二级菜单有返回按钮', await mp.locator('#settingsMenu .settings-back').isVisible());
    await mp.locator('#settingsMenu .settings-back').click();
    await mp.waitForTimeout(600);
    check('移动端设置返回按钮可关闭设置', await mp.locator('#settingsPage').evaluate((e) => e.classList.contains('hidden')));
    await mp.screenshot({ path: path.join(OUT, 'mobile-settings-back.png') });

    // ---- 5) 移动端通话按钮位置 ----
    await mp.locator('#navChat').click();
    await mp.waitForTimeout(400);
    const mToolbarCalls = await mp.evaluate(() => {
      const bar = document.querySelector('#chatForm .chat-toolbar');
      return !bar?.querySelector('#dmCallVoice') && !bar?.querySelector('#dmCallVideo');
    });
    check('移动端工具栏无通话按钮', mToolbarCalls);
    check('移动端无JS异常', merrs.length === 0, merrs.slice(0, 2).join(' | '));
    await mctx.close();
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n总计 ${results.length} 项，失败 ${failed} 项；证据目录 ${OUT}`);
    process.exitCode = failed ? 1 : 0;
  }
})();
