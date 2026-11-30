'use strict';

/** 生产环境真实浏览器验收（Edge/Chromium + playwright-core）。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const OUT = path.resolve(__dirname, '../../test-artifacts/browser-final');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function cookieCtx(browser, viewport) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true, permissions: ['microphone'] });
  await ctx.addCookies([{ name: 'session', value: TOKEN, domain: 'trimdata.cn', path: '/', secure: true }]);
  return ctx;
}

(async () => {
  const browser = await chromium.launch({
    executablePath: EDGE, headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    for (const [label, viewport] of [['pc', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
      const ctx = await cookieCtx(browser, viewport);
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message)));
      await page.goto(`${BASE}/agent-admin.html?embed=1`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.aa-tabs', { timeout: 20000 });
      check(`${label}: 智能体管理页可打开`, true);
      check(`${label}: 不显示返回应用中心`, await page.locator('.aa-footer').count() === 0);
      check(`${label}: 五个分区标签（含知识库/模型配置）`, await page.locator('.aa-tab').count() === 5);
      await page.waitForFunction(() => document.querySelector('#aaAgentModel')?.options.length >= 1, { timeout: 10000 }).catch(() => {});
      check(`${label}: 模型为下拉且来自配置`, await page.locator('#aaAgentModel').evaluate((e) => e.tagName === 'SELECT' && e.options.length >= 1));
      check(`${label}: 温度为进度条`, await page.locator('#aaAgentTemp').getAttribute('type') === 'range');
      check(`${label}: 头像可上传`, await page.locator('#aaAgentAvatarFile').count() === 1);
      await page.locator('[data-tab="knowledge"]').click();
      await page.waitForSelector('#aaKnowledgeFrame', { state: 'visible' });
      const frame = page.frameLocator('#aaKnowledgeFrame');
      await frame.locator('text=知识库管理').first().waitFor({ timeout: 20000 });
      check(`${label}: 知识库已合并进智能体页`, true);
      await frame.locator('#kaDocs').evaluate((b) => new Promise((res) => {
        const t = setInterval(() => { if (!b.textContent.includes('加载中')) { clearInterval(t); res(); } }, 100);
        setTimeout(() => { clearInterval(t); res(); }, 8000);
      }));
      const kbText = await frame.locator('#kaDocs').textContent();
      check(`${label}: 知识库文档词数正常`, /[1-9]\d*\s*词/.test(kbText || ''), (kbText || '').slice(0, 120));
      await frame.locator('body').evaluate((b) => new Promise((res) => {
        const t = setInterval(() => {
          if (b.scrollHeight > b.clientHeight + 10) { clearInterval(t); res(); }
        }, 100);
        setTimeout(() => { clearInterval(t); res(); }, 8000);
      }));
      const scroll = await frame.locator('body').evaluate((b) => ({
        overflow: getComputedStyle(b).overflowY, h: b.scrollHeight, c: b.clientHeight,
      }));
      check(`${label}: 知识库页面可滚动`, scroll.overflow === 'auto' && scroll.h > scroll.c, JSON.stringify(scroll));
      await page.screenshot({ path: path.join(OUT, `${label}-knowledge.png`), fullPage: false });
      await page.locator('[data-tab="mcp"]').click();
      check(`${label}: MCP命令可选择`, await page.locator('#aaMcpCommand').evaluate((e) => e.tagName === 'SELECT'));
      check(`${label}: 参数/环境变量为多行`, await page.locator('#aaMcpArgs').evaluate((e) => e.tagName === 'TEXTAREA') && await page.locator('#aaMcpEnv').evaluate((e) => e.tagName === 'TEXTAREA'));
      check(`${label}: MCP安装依赖按钮存在`, await page.locator('#aaMcpInstall').count() === 1);
      check(`${label}: MCP保存后自动安装默认开启`, await page.locator('#aaMcpAutoInstall').isChecked());
      check(`${label}: 无JS异常`, errs.length === 0, errs.slice(0, 2).join(' | '));
      await page.locator('[data-tab="models"]').click();
      await page.waitForSelector('#aaModelsFrame', { state: 'visible' });
      const mframe = page.frameLocator('#aaModelsFrame');
      await mframe.locator('#maBody').waitFor({ timeout: 15000 });
      await mframe.locator('#maBody').evaluate((b) => new Promise((res) => {
        const t = setInterval(() => { if (!b.textContent.includes('加载中')) { clearInterval(t); res(); } }, 100);
        setTimeout(() => { clearInterval(t); res(); }, 8000);
      }));
      check(`${label}: 模型配置在智能体下一级`, await mframe.locator('#maBody').textContent().then((t) => /智谱/.test(t)));
      check(`${label}: 模型页无返回按钮`, await mframe.locator('#maBack').count() === 0);
      check(`${label}: 模型供应商字段齐全`, await mframe.locator('#maName').count() === 1 && await mframe.locator('#maBaseUrl').count() === 1 && await mframe.locator('#maApiKey').count() === 1 && await mframe.locator('#maModels').count() === 1);
      check(`${label}: 表格不换行`, await mframe.locator('.ma-table td').first().evaluate((td) => getComputedStyle(td).whiteSpace === 'nowrap'));
      if (label === 'pc') {
        await mframe.locator('[data-detail="0"]').click();
        check('模型详情弹窗可打开', await mframe.locator('#maDetailModal').isVisible());
        await mframe.locator('#maDetailClose').click();
      }
      if (label === 'pc') {
        await mframe.locator('[data-edit="0"]').click();
        await mframe.locator('#maFetched [data-model]').first().waitFor({ timeout: 8000 });
        const before = await mframe.locator('#maModels').inputValue();
        const chip = mframe.locator('#maFetched [data-model]:not(.selected)').first();
        const chipName = await chip.getAttribute('data-model');
        await chip.click();
        const added = await mframe.locator('#maModels').inputValue();
        check('官方模型标签可加入使用范围', added.split('\n').includes(chipName), chipName);
        await mframe.locator(`#maFetched [data-model="${chipName}"]`).click();
        const removed = await mframe.locator('#maModels').inputValue();
        check('官方模型标签可再次点击移除', removed === before, `${removed.length} vs ${before.length}`);
        const origName = await mframe.locator('#maName').inputValue();
        await mframe.locator('#maName').fill(origName);
        await mframe.locator('#maSave').click();
        await page.waitForTimeout(1200);
        const list = await (await page.request.get(`${BASE}/api/admin/models`)).json();
        check('模型编辑不填密钥时保留原密钥', (list.providers || [])[0]?.apiKeySet === true);
      }
      await ctx.close();
    }

    const mctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const mp = await mctx.newPage();
    const created = await mp.request.post(`${BASE}/api/admin/models`, {
      data: { name: '__verify_model__', baseUrl: 'https://example.invalid/v1', apiKey: 'x', models: ['verify-model-x'], enabled: true },
    });
    const createdData = await created.json();
    const testId = createdData.provider?.id;
    await mp.goto(`${BASE}/agent-admin.html?embed=1`);
    await mp.waitForFunction(() => [...document.querySelectorAll('#aaAgentModel option')].some((o) => o.value === 'verify-model-x'), { timeout: 15000 }).catch(() => {});
    check('模型配置变更实时反映到智能体下拉', await mp.locator('#aaAgentModel option[value="verify-model-x"]').count() === 1);
    if (testId) await mp.request.delete(`${BASE}/api/admin/models?id=${testId}`);
    const providers = await (await mp.request.get(`${BASE}/api/admin/models`)).json();
    const seed = (providers.providers || []).find((p) => /智谱/.test(p.name));
    if (seed) await mp.request.post(`${BASE}/api/admin/models/refresh`, { data: { id: seed.id } });
    const available = await (await mp.request.get(`${BASE}/api/admin/agents/models`)).json();
    check('官方拉取不会扩大项目使用范围', !(available.models || []).includes('glm-5.4'), (available.models || []).join(','));
    await mctx.close();

    const ctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__voiceClient?.chat, { timeout: 25000 });
    await page.evaluate(() => window.__voiceClient.chat.openDm(202, '风扇管家'));
    await page.waitForSelector('#chatWindow:not(.hidden)', { timeout: 10000 });
    const order = await page.evaluate(() => {
      const v = document.getElementById('chatVoiceSendBtn');
      const s = document.getElementById('chatSend');
      return !!(v && s && (v.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
    check('语音发送按钮在发送按钮前', order);
    await page.locator('#chatVoiceSendBtn').click();
    await page.waitForTimeout(1500);
    await page.locator('#chatVoiceSendBtn').click();
    const bubble = page.locator('.chat-voice-bubble').last();
    await bubble.waitFor({ timeout: 20000 });
    const url = await bubble.getAttribute('data-voice-url');
    const resp = await page.request.get(new URL(url, BASE).href);
    check('语音文件返回 audio/wav', resp.status() === 200 && /audio\/wav/.test(resp.headers()['content-type'] || ''), `${resp.status()} ${resp.headers()['content-type']}`);
    await bubble.click();
    await page.waitForTimeout(800);
    check('语音气泡进入播放态', await bubble.evaluate((b) => b.classList.contains('playing')));
    const toast = await page.locator('#chatToast').textContent().catch(() => '');
    check('播放未提示失败', !/失败/.test(toast || ''), toast || '');
    await page.screenshot({ path: path.join(OUT, 'chat-voice.png') });

    const beforePaste = await page.locator('.chat-msg').count();
    await page.evaluate(() => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
      const bin = atob(png);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'paste.png', { type: 'image/png' }));
      document.getElementById('chatInput').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    try {
      await page.waitForFunction((n) => document.querySelectorAll('.chat-msg').length > n, beforePaste, { timeout: 10000 });
      check('粘贴图片直接发送到聊天', true);
    } catch { check('粘贴图片直接发送到聊天', false, '10s 内未出现上传/图片消息'); }

    await page.locator('#chatInput').fill('@风扇管家 你好');
    await page.locator('#chatForm').evaluate((f) => f.requestSubmit());
    await page.waitForTimeout(12000);
    const inAgentConv = await page.evaluate(() => Number(window.__voiceClient.chat.getState().currentDm) === 202);
    check('@智能体后不跳转会话', inAgentConv);
    const hasReply = await page.locator('.chat-msg').count() > 1;
    check('会话中出现智能体回复', hasReply);
    await page.screenshot({ path: path.join(OUT, 'chat-mention.png') });

    const before = await page.locator('.chat-action').count();
    await page.locator('#chatInput').fill('@风扇管家 打开风扇');
    await page.locator('#chatForm').evaluate((f) => f.requestSubmit());
    try {
      await page.waitForFunction((n) => document.querySelectorAll('.chat-action').length > n, before, { timeout: 30000 });
      check('MCP 风扇工具真实执行（工具回执卡片）', true);
    } catch {
      check('MCP 风扇工具真实执行（工具回执卡片）', false, '30s 内未出现 chat-action');
    }
    await page.screenshot({ path: path.join(OUT, 'chat-fan-tool.png') });

    // ---- P17：群聊 ----
    page.on('dialog', (d) => d.accept());
    const agentList = await (await page.request.get(`${BASE}/api/agents`)).json();
    const bot = (agentList.agents || agentList || []).find((a) => String(a.name).includes('风扇'));
    const botId = Number(bot?.userId || bot?.id || 202);
    const botName = bot?.name || '风扇管家';
    await page.locator('#groupCreateBtn').click();
    check('群成员仅在好友范围内搜索', await page.locator('#groupMemberSearch').count() === 1
      && await page.locator('#groupMemberPicker label').count() <= 40);
    await page.locator('#groupNameInput').fill('验收群聊');
    await page.evaluate((name) => {
      const label = [...document.querySelectorAll('#groupMemberPicker label')].find((l) => l.textContent.includes(name));
      label?.querySelector('input')?.click();
    }, botName);
    await page.locator('#groupCreateSubmit').click();
    await page.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, { timeout: 15000 });
    const gid = await page.evaluate(() => Number(window.__voiceClient.chat.getState().currentGroupId));
    check('创建群聊后自动进入群窗口', gid > 0, String(gid));
    check('群窗口标题为群名', (await page.locator('#chatTitle').textContent()).includes('验收群聊'));
    await page.locator('#groupInfoBtn').click();
    await page.waitForSelector('#groupModal:not(.hidden)');
    await page.waitForFunction(() => !!document.querySelector('#gdName')?.textContent
      && /\d+\s*人/.test(document.querySelector('#gdCount')?.textContent || ''), { timeout: 10000 }).catch(() => {});
    check('群详情展示名称/创建时间/群主/成员', !!(await page.locator('#gdName').textContent())
      && !!(await page.locator('#gdCreated').textContent())
      && !!(await page.locator('#gdOwner').textContent())
      && /\d+\s*人/.test(await page.locator('#gdCount').textContent()));
    check('群详情成员列表含机器人', (await page.locator('#gdMembers').textContent()).includes(botName));
    await page.screenshot({ path: path.join(OUT, 'group-detail.png') });
    await page.locator('#groupModalClose').click();

    await page.locator('#chatInput').fill(`@${botName} 群里你好`);
    await page.locator('#chatForm').evaluate((f) => f.requestSubmit());
    try {
      await page.waitForFunction((id) => (window.__voiceClient.chat.getState().groupMessages || [])
        .some((m) => Number(m.senderId) === id), botId, { timeout: 30000 });
      check('群里@机器人原地回复', true);
    } catch { check('群里@机器人原地回复', false, '30s 内未出现机器人回复'); }
    check('群里@机器人不跳会话', await page.evaluate((g) => Number(window.__voiceClient.chat.getState().currentGroupId) === g, gid));
    const gActions = await page.locator('.chat-action').count();
    await page.locator('#chatInput').fill(`@${botName} 打开风扇`);
    await page.locator('#chatForm').evaluate((f) => f.requestSubmit());
    try {
      await page.waitForFunction((n) => document.querySelectorAll('.chat-action').length > n, gActions, { timeout: 30000 });
      check('群里MCP工具真实执行', true);
    } catch { check('群里MCP工具真实执行', false, '30s 内未出现 chat-action'); }
    await page.screenshot({ path: path.join(OUT, 'group-chat.png') });

    await page.locator('#navContacts').click();
    await page.waitForTimeout(800);
    check('通讯录群分区默认收起', !(await page.locator('#contactList').textContent()).includes('验收群聊'));
    await page.locator('[data-section="groups"]').click();
    check('通讯录群列表可展开', (await page.locator('#contactList').textContent()).includes('我的群聊')
      && (await page.locator('#contactList').textContent()).includes('验收群聊'));
    await page.screenshot({ path: path.join(OUT, 'contacts-groups.png') });
    await page.locator('#navChat').click();
    await page.locator('#groupInfoBtn').click();
    await page.locator('#gdDissolveBtn').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('#gdDissolveBtn').click();
    await page.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, { timeout: 10000 });
    check('群主解散群聊', true);

    // ---- 聊聊 @机器人（走真实入口：应用中心 → 聊聊）----
    await page.locator('#navApps').click();
    await page.locator('#appMoments').click();
    await page.waitForSelector('#momentsView:not(.hidden)');
    await page.locator('#momentsPublish').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('#momentsText').fill(`@${botName} 聊聊里测试机器人`);
    await page.locator('#momentsPublish').click();
    let momentOk = false;
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(1000);
      const feed = await (await page.request.get(`${BASE}/api/moments`)).json();
      const post = (feed.posts || []).find((p) => String(p.content || '').includes('聊聊里测试机器人'));
      if (post?.comments?.some((c) => Number(c.userId) === botId)) { momentOk = true; break; }
    }
    check('聊聊@机器人生成机器人评论', momentOk);
    const feedAfter = await (await page.request.get(`${BASE}/api/moments`)).json();
    const targetPost = (feedAfter.posts || []).find((p) => String(p.content || '').includes('聊聊里测试机器人'));
    let cmtOk = false;
    if (targetPost) {
      await page.locator(`[data-cmt-btn="${targetPost.id}"]`).click();
      await page.locator(`[data-cmt-form="${targetPost.id}"] .mp-cmt-input`).fill(`@${botName} 评论测试`);
      await page.locator(`[data-cmt-form="${targetPost.id}"]`).evaluate((f) => f.requestSubmit());
      for (let i = 0; i < 20; i += 1) {
        await page.waitForTimeout(1000);
        const feed2 = await (await page.request.get(`${BASE}/api/moments`)).json();
        const p2 = (feed2.posts || []).find((p) => p.id === targetPost.id);
        if ((p2?.comments || []).filter((c) => Number(c.userId) === botId).length >= 2) { cmtOk = true; break; }
      }
    }
    check('评论@机器人回复对应评论', cmtOk);
    await page.screenshot({ path: path.join(OUT, 'moments-agent.png') });
    await ctx.close();
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n总计 ${results.length} 项，失败 ${failed} 项；证据目录 ${OUT}`);
    process.exitCode = failed ? 1 : 0;
  }
})();
