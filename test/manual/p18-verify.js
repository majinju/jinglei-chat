'use strict';

/** P18 真机验收：群聊@自动入群回复 / 通讯录星标 / 群详情微信式成员列表 / 会话语音摘要。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const OUT = path.resolve(__dirname, '../../test-artifacts/p18');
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
    const ctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message)));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });

    const agents = await (await page.request.get(`${BASE}/api/agents`)).json();
    const bot = (agents.agents || []).find((a) => String(a.name).includes('风扇')) || (agents.agents || [])[0];
    const botName = bot?.name || '风扇管家';
    const botId = Number(bot?.userId || 202);

    // ===== 1) 群聊@智能体自动入群回复（建群时不加机器人）=====
    page.on('dialog', (d) => d.accept());
    await page.locator('#groupCreateBtn').click();
    await page.locator('#groupNameInput').fill('P18@验收群');
    // 只选一个好友（非机器人）
    await page.evaluate(() => {
      const label = [...document.querySelectorAll('#groupMemberPicker label')].find((l) => !l.textContent.includes('风扇'));
      label?.querySelector('input')?.click();
    });
    await page.locator('#groupCreateSubmit').click();
    await page.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, { timeout: 15000 });
    const gid = await page.evaluate(() => Number(window.__voiceClient.chat.getState().currentGroupId));
    check('P18 建群成功', gid > 0, String(gid));

    // 确认群内起初没有机器人
    await page.waitForTimeout(600);
    const hadBotBefore = await page.evaluate((id) => {
      const d = window.__voiceClient.chat.getState().groupDetail;
      return !!d?.members?.some((m) => Number(m.userId) === id);
    }, botId);
    check('建群时机器人不在群内', !hadBotBefore);

    // @机器人（通过候选点击）
    await page.locator('#chatInput').fill('@');
    await page.locator('#agentMention [data-agent-id]').first().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('#agentMention [data-agent-id]').first().click();
    await page.locator('#chatInput').type(' 开风扇');
    await page.locator('#chatForm').evaluate((f) => f.requestSubmit());
    let replied = false;
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(1000);
      const msgs = await page.evaluate((g) => (window.__voiceClient.chat.getState().groupMessages || []).map((m) => ({ s: m.senderId, k: m.kind })), gid);
      if (msgs.some((m) => Number(m.s) === botId)) { replied = true; break; }
    }
    check('群聊@机器人自动入群并回复', replied);
    const botNowInGroup = await page.evaluate((id) => {
      const d = window.__voiceClient.chat.getState().groupDetail;
      return !!d?.members?.some((m) => Number(m.userId) === id);
    }, botId);
    check('@后机器人已加入群成员', botNowInGroup);
    await page.screenshot({ path: path.join(OUT, 'group-mention-reply.png') });

    // ===== 2) 群详情微信式：成员列表 + 搜索 + 邀请排除已入群 =====
    await page.locator('#groupInfoBtn').click();
    await page.locator('#groupModal:not(.hidden)').waitFor({ timeout: 8000 });
    await page.waitForFunction(() => window.__voiceClient.chat.getState().groupDetail?.members?.length > 0, { timeout: 8000 });
    const memberRows = await page.locator('#gdMembers .gd-member-row').count();
    check('群详情成员按列表展示', memberRows >= 2, `${memberRows} 行`);
    // 成员搜索
    await page.locator('#gdMemberSearch').fill('不存在的成员XYZ');
    await page.waitForTimeout(200);
    check('群成员搜索过滤生效', await page.locator('#gdMembers .gd-member-row').count() === 0);
    await page.locator('#gdMemberSearch').fill('');
    // 邀请面板排除已在群里的
    await page.locator('#gdInviteBtn').click();
    await page.locator('#gdInvitePanel:not(.hidden)').waitFor({ timeout: 5000 });
    const inviteText = await page.locator('#gdInviteList').textContent();
    check('邀请列表排除群内机器人', !inviteText.includes(botName), inviteText.slice(0, 80));
    await page.screenshot({ path: path.join(OUT, 'group-detail-wechat.png') });
    await page.locator('#gdInviteCancel').click();
    await page.locator('#groupModalClose').click();

    // 解散群
    await page.locator('#groupInfoBtn').click();
    await page.locator('#gdDissolveBtn').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('#gdDissolveBtn').click();
    await page.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, { timeout: 10000 });

    // ===== 3) 通讯录星标 =====
    await page.locator('#navContacts').click();
    await page.waitForTimeout(600);
    const friendStar = page.locator('[data-star]').first();
    check('通讯录好友有星标按钮', await friendStar.count() === 1);
    const starId = await friendStar.getAttribute('data-star');
    if (!(await page.locator('[data-section="starred"]').count())) {
      await friendStar.click();
      await page.waitForTimeout(300);
    }
    check('星标后出现星标朋友分组', await page.locator('[data-section="starred"]').count() === 1);
    check('星标分组含该好友', await page.locator(`[data-section="starred"]`).count() === 1
      && (await page.locator('#contactList .contact-row.starred').count()) >= 1, `starId=${starId}`);
    // 取消星标恢复
    await page.locator('[data-star].on').first().click();
    await page.waitForTimeout(300);
    check('取消星标后分组消失', await page.locator('[data-section="starred"]').count() === 0);
    await page.screenshot({ path: path.join(OUT, 'contacts-star.png') });

    // ===== 4) 会话列表语音摘要 =====
    await page.locator('#navChat').click();
    await page.waitForTimeout(400);
    // 发一条语音（点击语音按钮 -> 等待上传）
    const friendConv = page.locator('#convList [data-conv]').first();
    if (await friendConv.count()) {
      await friendConv.click();
      await page.waitForTimeout(400);
      const beforeBubbles = await page.locator('.chat-voice-bubble').count();
      await page.locator('#chatVoiceSendBtn').click();
      await page.locator('#chatVoiceSendBtn.recording').waitFor({ state: 'attached', timeout: 8000 });
      await page.waitForTimeout(1800);
      await page.locator('#chatVoiceSendBtn').click();
      const bubble = page.locator('.chat-voice-bubble').last();
      await page.waitForFunction((n) => document.querySelectorAll('.chat-voice-bubble').length > n, beforeBubbles, { timeout: 20000 });
      await bubble.waitFor({ state: 'visible', timeout: 8000 });
      // 回到会话列表，看最后一条摘要
      await page.locator('#chatBackBtn').click();
      await page.waitForTimeout(800);
      const preview = await friendConv.locator('.conv-preview').textContent();
      check('会话列表语音显示为[语音]时长', /\[语音\]\s*\d+[″′]/.test(preview || ''), String(preview).slice(0, 60));
      check('会话列表不暴露语音文件路径', !/\.wav|\/api\/voice|uploads/i.test(preview || ''), String(preview).slice(0, 60));
    } else {
      check('会话列表语音显示为[语音]时长', false, '没有好友会话可测');
      check('会话列表不暴露语音文件路径', false, '没有好友会话可测');
    }
    await page.screenshot({ path: path.join(OUT, 'conv-voice-preview.png') });

    check('PC 无JS异常', errs.length === 0, errs.slice(0, 2).join(' | '));
    await ctx.close();
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n总计 ${results.length} 项，失败 ${failed} 项；证据目录 ${OUT}`);
    process.exitCode = failed ? 1 : 0;
  }
})();
