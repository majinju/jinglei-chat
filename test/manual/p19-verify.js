'use strict';

/** P19 真机验收：通讯录布局/群资料/成员删除/邀请弹窗/应用返回/群通话/群表情/滑动选中态。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const OUT = path.resolve(__dirname, '../../test-artifacts/p19');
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
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    // ========== PC ==========
    const ctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message)));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });

    // ---- 1) 通讯录布局：星标在名称行内、不与操作按钮挤压 ----
    await page.locator('#navContacts').click();
    await page.waitForTimeout(500);
    const layout = await page.evaluate(() => {
      const row = document.querySelector('#contactList .contact-row[data-friend]');
      if (!row) return null;
      const star = row.querySelector('.contact-star');
      const main = row.querySelector('.contact-main');
      const actions = row.querySelector('.contact-actions');
      return {
        starInMain: !!main?.contains(star),
        starBeforeActions: !!(star && actions && star.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING),
        nameWidth: main?.querySelector('.contact-name-text')?.getBoundingClientRect().width || 0,
        actionsWidth: actions?.getBoundingClientRect().width || 0,
      };
    });
    check('星标位于联系人名称行内', !!layout?.starInMain, JSON.stringify(layout));
    check('联系人姓名有足够宽度', !!layout && layout.nameWidth > 60, `nameWidth=${layout?.nameWidth}`);

    // ---- 建群（带描述）----
    await page.locator('#navChat').click();
    await page.waitForTimeout(300);
    page.on('dialog', (d) => d.accept());
    await page.locator('#groupCreateBtn').click();
    await page.locator('#groupNameInput').fill('P19验收群');
    await page.locator('#groupDescInput').fill('P19 群描述测试');
    await page.evaluate(() => {
      const labels = [...document.querySelectorAll('#groupMemberPicker label')];
      // 选一个好友 + 机器人（验证邀请时机器人被排除）
      const friend = labels.find((l) => !l.textContent.includes('风扇'));
      const bot = labels.find((l) => l.textContent.includes('风扇'));
      friend?.querySelector('input')?.click();
      bot?.querySelector('input')?.click();
    });
    await page.locator('#groupCreateSubmit').click();
    await page.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, { timeout: 15000 });
    const gid = await page.evaluate(() => Number(window.__voiceClient.chat.getState().currentGroupId));
    check('P19 建群成功', gid > 0, String(gid));

    // ---- 2) 群聊表情 ----
    await page.locator('#chatEmojiBtn').click();
    await page.locator('#chatEmojiPicker .emoji-grid [data-emoji]').first().waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#chatEmojiPicker .emoji-grid [data-emoji]').first().click();
    await page.waitForTimeout(900);
    const emojiInGroup = await page.evaluate((g) => (window.__voiceClient.chat.getState().groupMessages || []).some((m) => m.kind === 'emoji'), gid);
    check('群聊表情发到群会话', emojiInGroup);

    // ---- 3) 群聊语音/视频按钮 + 邀请卡片 ----
    check('群聊头部有语音按钮', await page.locator('#groupCallVoice').isVisible());
    check('群聊头部有视频按钮', await page.locator('#groupCallVideo').isVisible());
    // 不实际入会（生产机无摄像头），仅验证点击后有邀请卡片产生或提示
    await page.locator('#groupCallVoice').click();
    await page.waitForTimeout(2500);
    const cardCount = await page.locator('.group-call-card').count();
    const meetingActive = await page.evaluate(() => !!window.__voiceClient.meetingActive);
    check('群语音发起产生邀请卡片或进入会议', cardCount > 0 || meetingActive, `cards=${cardCount} meeting=${meetingActive}`);
    if (meetingActive) {
      await page.evaluate(() => window.__voiceClient._leaveMeeting());
      await page.waitForTimeout(800);
      await page.locator('#navChat').click();
      await page.waitForTimeout(400);
    }

    // ---- 4) 群详情：描述/编辑/成员删除/邀请弹窗 ----
    await page.locator('#groupInfoBtn').click();
    await page.waitForFunction(() => window.__voiceClient.chat.getState().groupDetail?.members?.length > 0, { timeout: 8000 });
    check('群详情显示群描述', (await page.locator('#gdDesc').textContent()).includes('P19 群描述测试'));
    // 编辑资料
    await page.locator('#gdEditBtn').click();
    await page.locator('#gdEditDesc').fill('P19 描述已更新');
    await page.locator('#gdEditSave').click();
    await page.waitForTimeout(900);
    check('群描述可修改', (await page.locator('#gdDesc').textContent()).includes('已更新'));
    // 成员列表有移除按钮（群主可见）
    check('群成员有移除按钮', await page.locator('#gdMembers [data-kick]').count() >= 1);
    // 邀请弹窗独立
    await page.locator('#gdInviteBtn').click();
    check('邀请弹窗独立打开', await page.locator('#groupInviteModal').isVisible());
    check('邀请列表排除群内成员', !(await page.locator('#gdInviteList').textContent()).includes('风扇管家'));
    await page.screenshot({ path: path.join(OUT, 'group-invite-modal.png') });
    await page.locator('#gdInviteClose').click();
    await page.locator('#groupModalClose').click();

    // ---- 5) 应用中心子功能返回按钮 ----
    await page.locator('#navApps').click();
    await page.waitForTimeout(400);
    await page.locator('#appDuty').click();
    await page.waitForTimeout(1200);
    check('应用子功能页有返回按钮', await page.locator('#appsViewBack').isVisible());
    await page.locator('#appsViewBack').click();
    await page.waitForTimeout(600);
    check('点击返回回到应用中心二级菜单', await page.locator('#viewApps').isVisible());

    // ---- 6) 一级菜单 active 唯一 ----
    await page.locator('#navChat').click();
    await page.waitForTimeout(300);
    const activeCount = await page.locator('.rail-btn.active').count();
    check('一级菜单只有一个选中态', activeCount === 1, `active=${activeCount}`);

    // 解散群
    await page.locator('#navChat').click();
    await page.locator('#groupInfoBtn').click();
    await page.locator('#gdDissolveBtn').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('#gdDissolveBtn').click();
    await page.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, { timeout: 10000 });
    check('群主解散群聊', true);
    check('PC 无JS异常', errs.length === 0, errs.slice(0, 2).join(' | '));
    await page.screenshot({ path: path.join(OUT, 'pc-contacts-layout.png') });
    await ctx.close();

    // ========== 移动端 ==========
    const mctx = await cookieCtx(browser, { width: 390, height: 844 });
    const mp = await mctx.newPage();
    const merrs = [];
    mp.on('pageerror', (e) => merrs.push(String(e.message)));
    await mp.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await mp.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });

    // ---- 7) 移动端应用中心返回：一次返回直接回二级菜单 ----
    await mp.locator('#navApps').click();
    await mp.waitForTimeout(400);
    await mp.locator('#appDuty').click();
    await mp.waitForTimeout(1200);
    const inSub = await mp.locator('#appsView').isVisible();
    check('移动端进入应用子功能', inSub);
    check('移动端应用子功能有返回按钮', await mp.locator('#appsViewBack').isVisible());
    await mp.locator('#appsViewBack').click();
    await mp.waitForTimeout(800);
    const backToMenu = await mp.locator('#viewApps').isVisible()
      && !(await mp.locator('#appShell').evaluate((e) => e.classList.contains('mobile-main')));
    check('移动端一次返回即回二级菜单（非空白页）', backToMenu);
    await mp.screenshot({ path: path.join(OUT, 'mobile-app-back.png') });

    // ---- 8) 移动端邀请弹窗为全屏子页面 ----
    await mp.locator('#navChat').click();
    await mp.waitForTimeout(400);
    mp.on('dialog', (d) => d.accept());
    await mp.locator('#groupCreateBtn').click();
    await mp.locator('#groupNameInput').fill('P19移动群');
    await mp.evaluate(() => {
      const label = [...document.querySelectorAll('#groupMemberPicker label')].find((l) => !l.textContent.includes('风扇'));
      label?.querySelector('input')?.click();
    });
    await mp.locator('#groupCreateSubmit').click();
    await mp.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, { timeout: 15000 });
    await mp.locator('#groupInfoBtn').click();
    await mp.waitForFunction(() => window.__voiceClient.chat.getState().groupDetail?.members?.length > 0, { timeout: 8000 });
    await mp.locator('#gdInviteBtn').click();
    const inviteFull = await mp.locator('#groupInviteModal .modal-card').evaluate((e) => e.getBoundingClientRect().height >= window.innerHeight - 4);
    check('移动端邀请弹窗为全屏子页面', inviteFull);
    await mp.screenshot({ path: path.join(OUT, 'mobile-invite-page.png') });
    await mp.locator('#gdInviteBack').click();
    await mp.locator('#groupModalClose').click();
    // 解散
    await mp.locator('#groupInfoBtn').click();
    await mp.locator('#gdDissolveBtn').waitFor({ state: 'visible', timeout: 8000 });
    await mp.locator('#gdDissolveBtn').click();
    await mp.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, { timeout: 10000 });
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
