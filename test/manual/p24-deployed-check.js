const { chromium } = require('playwright-core');
const path = require('node:path');
const BASE = process.env.AGENT_TEST_URL || 'https://trimdata.cn:2006';
const OUT = path.resolve(__dirname, '../../test-artifacts/p24');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) { console.error('请设置 ADMIN_TOKEN（临时管理员会话 token）'); process.exit(1); }
const checks = [];
function check(name, ok, extra) { checks.push({ name, ok, extra }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : '')); }
async function loginCookie(account, password) {
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account, password }) });
  return (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)[1];
}
async function newCtx(browser, viewport, token) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/', secure: true }]);
  return ctx;
}
async function verifyFlowPage(browser, viewport, label) {
  const ctx = await newCtx(browser, viewport, ADMIN_TOKEN);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${BASE}/flow-admin.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#flowSel', { timeout: 20000 });
  check(`${label} 流程编排页可打开`, true);
  await page.locator('#btnTemplate').click();
  const nodes = await page.locator('#canvas .node').count();
  check(`${label} 示例流程加载 4 个节点`, nodes === 4);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  check(`${label} 页面无横向溢出`, !overflow);
  await page.screenshot({ path: path.join(OUT, `${label}-flow-admin.png`) });
  if (label === 'pc') {
    await page.locator('#flowName').fill('真机验收流程');
    await page.locator('#agentSel').selectOption(String(process.env.AGENT_USER_ID || 202));
    await page.locator('#btnSave').click();
    await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('已保存'), null, { timeout: 20000 });
    check('PC 流程保存成功并绑定智能体', true);
    const flows = await page.evaluate(async () => (await fetch('/api/admin/flows')).json());
    check('PC 流程可从管理接口读回', (flows.flows || []).some((f) => f.agentUserId === Number(process.env.AGENT_USER_ID || 202) && f.name === '真机验收流程'));
  }
  check(`${label} 无 JS 报错`, errors.length === 0);
  await ctx.close();
}
async function verifyAiCall(browser, viewport, label, userToken) {
  const ctx = await newCtx(browser, viewport, userToken);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 6; i++) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(600);
  }
  await page.waitForSelector('.contact-row [data-dm]', { state: 'attached', timeout: 20000 });
  await page.locator('.contact-row', { hasText: '风扇管家' }).first().locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible', { timeout: 15000 });
  const voiceVisible = await page.locator('#dmCallVoice').isVisible();
  const videoVisible = await page.locator('#dmCallVideo').isVisible();
  check(`${label} 智能体会话复用普通语音/视频按钮`, voiceVisible && videoVisible);
  if (!voiceVisible || !videoVisible) { await ctx.close(); return; }
  const noSpecialIcon = await page.locator('#aiVoiceCallBtn').count();
  check(`${label} 没有单独的 AI 通话图标`, noSpecialIcon === 0);

  await page.locator('#dmCallVoice').click();
  await page.waitForSelector('#aiCallOverlay:not(.hidden)', { timeout: 20000 });
  check(`${label} 语音通话浮层打开`, true);
  check(`${label} 语音模式不显示摄像头`, await page.locator('#aiCallVideoWrap').isHidden());
  await page.screenshot({ path: path.join(OUT, `${label}-ai-call.png`) });
  await page.locator('#aiCallHangup').click();
  await page.waitForFunction(() => document.getElementById('aiCallOverlay')?.classList.contains('hidden'), null, { timeout: 5000 });

  await page.locator('#dmCallVideo').click();
  await page.waitForSelector('#aiCallVideoWrap:not(.hidden)', { timeout: 20000 });
  await page.waitForFunction(() => {
    const v = document.getElementById('aiCallVideo');
    return v && v.readyState >= 2 && v.videoWidth > 0;
  }, null, { timeout: 10000 }).catch(() => {});
  const videoInfo = await page.evaluate(() => {
    const v = document.getElementById('aiCallVideo');
    return { exists: !!v, readyState: v?.readyState, width: v?.videoWidth, height: v?.videoHeight, src: !!v?.srcObject, hidden: document.getElementById('aiCallVideoWrap')?.classList.contains('hidden') };
  });
  const videoReady = videoInfo.exists && videoInfo.readyState >= 2 && videoInfo.width > 0 && videoInfo.src && !videoInfo.hidden;
  check(`${label} 视频通话显示本地画面`, videoReady, JSON.stringify(videoInfo));
  check(`${label} 视频模式显示视觉提问按钮`, await page.locator('#aiCallAskVision').isVisible());
  await page.screenshot({ path: path.join(OUT, `${label}-ai-video-call.png`) });
  await page.locator('#aiCallHangup').click();
  await page.waitForFunction(() => document.getElementById('aiCallOverlay')?.classList.contains('hidden'), null, { timeout: 5000 });
  check(`${label} 挂断后摄像头区隐藏`, await page.locator('#aiCallVideoWrap').isHidden());
  check(`${label} 无 JS 报错`, errors.length === 0);
  await ctx.close();
}
(async () => {
  const fs = require('node:fs');
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: 'C://Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const userToken = await loginCookie(process.env.AGENT_TEST_ACCOUNT || '13900000001', process.env.AGENT_TEST_PASSWORD || '123456');
  await verifyFlowPage(browser, { width: 1440, height: 900 }, 'pc');
  await verifyFlowPage(browser, { width: 390, height: 844 }, 'mobile');
  await verifyAiCall(browser, { width: 1440, height: 900 }, 'pc', userToken);
  await verifyAiCall(browser, { width: 390, height: 844 }, 'mobile', userToken);
  await browser.close();
  const passed = checks.filter((c) => c.ok).length;
  console.log(`RESULT ${passed}/${checks.length}`);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(checks, null, 2));
  process.exitCode = passed === checks.length ? 0 : 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
