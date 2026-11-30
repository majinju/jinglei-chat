'use strict';

/** P17 修复轮真机验收：群里@可选/会话混排+置顶/通讯录进群/知识库改删/移动端点进群。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const OUT = path.resolve(__dirname, '../../test-artifacts/p17-fixes');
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

    const agents = await (await page.request.get(`${BASE}/api/agents`)).json();
    const bot = (agents.agents || []).find((a) => String(a.name).includes('风扇')) || (agents.agents || [])[0];
    const botName = bot?.name || '风扇管家';

    // 建群
    page.on('dialog', (d) => d.accept());
    await page.locator('#groupCreateBtn').click();
    await page.locator('#groupNameInput').fill('P17修复验收群');
    await page.evaluate((name) => {
      const label = [...document.querySelectorAll('#groupMemberPicker label')].find((l) => l.textContent.includes(name));
      label?.querySelector('input')?.click();
    }, botName);
    await page.locator('#groupCreateSubmit').click();
    await page.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, { timeout: 15000 });
    const gid = await page.evaluate(() => Number(window.__voiceClient.chat.getState().currentGroupId));
    check('PC 建群成功', gid > 0, String(gid));

    // 1) 群里 @ 点击候选可选
    await page.locator('#chatInput').fill('@');
    await page.locator('#agentMention [data-agent-id]').first().waitFor({ state: 'visible', timeout: 8000 });
    const mentionCount = await page.locator('#agentMention [data-agent-id]').count();
    check('群里@候选列表弹出', mentionCount >= 1, `${mentionCount} 个候选`);
    const chosenName = await page.locator('#agentMention [data-agent-id] .agent-mention-name').first().textContent();
    await page.locator('#agentMention [data-agent-id]').first().click();
    const afterPick = await page.locator('#chatInput').inputValue();
    check('群里点击@候选写入输入框', afterPick.includes('@' + chosenName.trim()), afterPick.trim());

    // 2) 会话混排 + 置顶：点一个好友会话，群聊不再 active
    await page.locator('#chatInput').fill('');
    await page.locator('#navChat').click();
    await page.waitForTimeout(500);
    const friendConv = page.locator('#convList [data-conv]').first();
    if (await friendConv.count()) {
      await friendConv.click();
      await page.waitForTimeout(400);
      const groupActive = await page.evaluate((g) => {
        const row = document.querySelector(`#convList [data-group="${g}"]`);
        return !!row && row.classList.contains('active');
      }, gid);
      check('打开好友后群聊不再选中', !groupActive);
    } else {
      check('打开好友后群聊不再选中', false, '会话列表没有好友会话可点');
    }

    // 置顶按钮：点群聊行的星标后，群聊排到第一位
    await page.evaluate((g) => {
      const btn = document.querySelector(`#convList [data-group="${g}"] [data-pin]`);
      if (btn && !btn.classList.contains('pinned')) btn.click();
    }, gid);
    await page.waitForTimeout(300);
    const firstIsGroup = await page.evaluate((g) => {
      const first = document.querySelector('#convList .conv-row');
      return !!first && Number(first.dataset.group) === g;
    }, gid);
    check('置顶后群聊排到第一位', firstIsGroup);
    // 取消置顶
    await page.evaluate((g) => {
      const btn = document.querySelector(`#convList [data-group="${g}"] [data-pin]`);
      if (btn && btn.classList.contains('pinned')) btn.click();
    }, gid);

    // 3) 通讯录群聊点进去进入群聊而非个人资料
    await page.locator('#navContacts').click();
    await page.waitForTimeout(400);
    if (await page.locator('[data-section="groups"]').count()
      && !(await page.locator('#contactList').textContent()).includes('P17修复验收群')) {
      await page.locator('[data-section="groups"]').click();
    }
    const groupRow = page.locator('[data-contact-group]').filter({ hasText: 'P17修复验收群' }).first();
    if (await groupRow.count()) {
      await groupRow.click();
      await page.waitForTimeout(500);
      const inGroup = await page.evaluate((g) => Number(window.__voiceClient.chat.getState().currentGroupId) === g, gid);
      const profileHidden = await page.locator('#contactProfile').evaluate((e) => e.classList.contains('hidden'));
      check('通讯录群聊行点击进入群聊', inGroup);
      check('通讯录群聊行不进入个人资料', profileHidden);
      const title = await page.locator('#chatTitle').textContent();
      check('群聊窗口标题为群名', String(title).includes('P17修复验收群'), String(title));
    } else {
      check('通讯录群聊行点击进入群聊', false, '通讯录未找到群聊行');
      check('通讯录群聊行不进入个人资料', false, '通讯录未找到群聊行');
    }
    await page.screenshot({ path: path.join(OUT, 'pc-contact-group.png') });

    // 解散群聊，清理数据
    await page.locator('#navChat').click();
    await page.locator('#groupInfoBtn').click();
    await page.locator('#gdDissolveBtn').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('#gdDissolveBtn').click();
    await page.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, { timeout: 10000 });
    check('群主解散群聊', true);

    // 4) 知识库修改/删除按钮存在
    const kb = await cookieCtx(browser, { width: 1440, height: 900 });
    const kp = await kb.newPage();
    await kp.goto(`${BASE}/knowledge-admin.html`, { waitUntil: 'domcontentloaded' });
    await kp.waitForFunction(() => !document.getElementById('kaDocs')?.textContent.includes('加载中'), { timeout: 20000 });
    const docCount = await kp.locator('#kaDocs .ka-item').count();
    check('知识库文档列表非空', docCount >= 1, `${docCount} 篇`);
    if (docCount) {
      check('知识库文档有编辑按钮', await kp.locator('#kaDocs [data-ka-edit]').count() >= 1);
      check('知识库文档有删除按钮', await kp.locator('#kaDocs [data-ka-del]').count() >= 1);
      // 编辑：点编辑后按钮变保存修改、标题载入
      await kp.locator('#kaDocs [data-ka-edit]').first().click();
      check('知识库点编辑进入编辑态', (await kp.locator('#kaAdd').textContent()).includes('保存修改'));
    }
    await kp.screenshot({ path: path.join(OUT, 'pc-knowledge-edit.png') });

    check('PC 无JS异常', errs.length === 0, errs.slice(0, 2).join(' | '));
    await ctx.close();
    await kb.close();

    // ========== 移动端 ==========
    const mctx = await cookieCtx(browser, { width: 390, height: 844 });
    const mp = await mctx.newPage();
    const merrs = [];
    mp.on('pageerror', (e) => merrs.push(String(e.message)));
    await mp.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await mp.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });

    // 5) 移动端点群聊会话可进入
    mp.on('dialog', (d) => d.accept());
    await mp.locator('#groupCreateBtn').click();
    await mp.locator('#groupNameInput').fill('P17移动验收群');
    await mp.evaluate((name) => {
      const label = [...document.querySelectorAll('#groupMemberPicker label')].find((l) => l.textContent.includes(name));
      label?.querySelector('input')?.click();
    }, botName);
    await mp.locator('#groupCreateSubmit').click();
    await mp.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, { timeout: 15000 });
    const mgid = await mp.evaluate(() => Number(window.__voiceClient.chat.getState().currentGroupId));
    // 关闭会话，回到列表，再点群聊行进入
    await mp.evaluate(() => window.__voiceClient.chat.closeDm());
    await mp.waitForTimeout(400);
    const mainHiddenBefore = await mp.locator('#appShell').evaluate((e) => !e.classList.contains('mobile-main'));
    check('移动端关闭会话回到列表', mainHiddenBefore);
    const mGroupRow = mp.locator(`#convList [data-group="${mgid}"]`);
    check('移动端会话列表有群聊', await mGroupRow.count() === 1);
    await mGroupRow.click();
    await mp.waitForTimeout(500);
    const mInGroup = await mp.evaluate((g) => Number(window.__voiceClient.chat.getState().currentGroupId) === g, mgid);
    const mMainShown = await mp.locator('#appShell').evaluate((e) => e.classList.contains('mobile-main'));
    check('移动端点群聊进入会话', mInGroup);
    check('移动端群聊主区域可见', mMainShown);
    const mChatVisible = await mp.locator('#chatWindow').isVisible();
    check('移动端群聊窗口可见', mChatVisible);
    await mp.screenshot({ path: path.join(OUT, 'mobile-group-chat.png') });

    // 清理移动群
    await mp.locator('#groupInfoBtn').click();
    await mp.locator('#gdDissolveBtn').waitFor({ state: 'visible', timeout: 8000 });
    await mp.locator('#gdDissolveBtn').click();
    await mp.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, { timeout: 10000 });
    check('移动端解散群聊', true);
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
