'use strict';

/**
 * P6c 公网真机验收（用户四项反馈）
 *
 * 目标：https://example.com:2006（生产容器 webth）
 * 做法：真实 Chrome → 真实点击 → DOM 断言 + 截图；登录态在服务器容器内签发。
 *
 * 覆盖：
 *   1) 好友申请方向：发起方=等待对方同意（无同意按钮），接收方=请求加你为好友（可同意）
 *   2) 点同意后待处理立即消失、双方互相出现在通讯录
 *   3) 浅色/蓝色主题下提示条可读（对比度 ≥ 4.5）
 *   4) 移动端入会后会议界面可见
 *   5) 设置面板资料默认只读
 *
 * 运行：node test/p6c-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p6c-deployed';
fs.mkdirSync(OUT, { recursive: true });

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => fs.existsSync(p));
}

/**
 * 在服务器容器内重置为一条干净的 pending 申请（管理员 → 静雷），并签发两个 session。
 * 幂等：重复运行结果一致。
 *
 * 代码经 base64 传输，避免 Windows cmd / bash 对 ! | " 的转义干扰。
 */
function prepareServer() {
  const script = [
    "const {createDb,findUserByAccount,sendFriendRequest}=require('/app/lib/db');",
    "const {createAuthService}=require('/app/lib/services/auth');",
    "const db=createDb({dataDir:'/data'});",
    "const a=createAuthService({db});",
    "const admin=findUserByAccount(db,'admin@example.com');",
    "const peer=findUserByAccount(db,'p6peer@example.cn');",
    "if(!admin||!peer){console.log('MISSING');process.exit(0);}",
    "db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(Math.min(admin.id,peer.id),Math.max(admin.id,peer.id));",
    "sendFriendRequest(db,admin.id,peer.id);",
    "console.log('ADMIN='+a.issueSession(admin.id));",
    "console.log('PEER='+a.issueSession(peer.id));",
    "console.log('NAMES='+admin.name+'@@'+peer.name);",
  ].join('\n');
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const remote = `echo ${b64} | base64 -d > /tmp/webth-prep.js && docker cp /tmp/webth-prep.js webth:/tmp/webth-prep.js >/dev/null && docker exec webth node /tmp/webth-prep.js; rm -f /tmp/webth-prep.js`;
  const out = execSync(`ssh -o ConnectTimeout=10 root@192.0.2.10 "${remote}"`, { encoding: 'utf8' });
  const admin = (out.match(/ADMIN=([a-f0-9]{32,})/) || [])[1];
  const peer = (out.match(/PEER=([a-f0-9]{32,})/) || [])[1];
  const names = (out.match(/NAMES=(.+)/) || [])[1] || '';
  if (!admin || !peer) throw new Error('无法签发会话：' + out.slice(0, 300));
  const [adminName, peerName] = names.trim().split('@@');
  return { admin, peer, adminName, peerName };
}

(async () => {
  const { admin, peer, adminName, peerName } = prepareServer();
  console.log(`目标：${BASE}\n账号：${adminName} / ${peerName}`);

  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--no-sandbox',
    ],
  });

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  };

  async function open(token, opts = {}) {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: opts.viewport || { width: 1440, height: 900 },
      permissions: ['microphone', 'camera'],
    });
    await ctx.addCookies([{ name: 'session', value: token, url: BASE }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 20000 });
    return { ctx, page, errors };
  }

  try {
    // ---------- 1. 发起方（管理员）视角 ----------
    const s = await open(admin);
    await s.page.locator('#navContacts').click();
    await s.page.waitForFunction(
      () => document.querySelectorAll('#pendingList .pending-row').length >= 1,
      null, { timeout: 12000 },
    );
    await s.page.screenshot({ path: `${OUT}/01-sender-contacts.png` });
    const senderText = await s.page.locator('#pendingList').textContent();
    check('发起方卡片显示「等待对方同意」', /等待对方同意/.test(senderText), senderText.replace(/\s+/g, ' ').trim().slice(0, 40));
    check('发起方没有「同意」按钮（不是自己加自己）', (await s.page.locator('#pendingList [data-accept-friend]').count()) === 0);
    check('发起方通讯录徽标不计数', await s.page.locator('#navContactsBadge').evaluate((n) => n.classList.contains('hidden')));

    // ---------- 2. 接收方（静雷）视角 + 同意 ----------
    const r = await open(peer);
    await r.page.locator('#navContacts').click();
    await r.page.waitForFunction(
      () => document.querySelectorAll('#pendingList [data-accept-friend]').length === 1,
      null, { timeout: 12000 },
    );
    await r.page.screenshot({ path: `${OUT}/02-receiver-contacts.png` });
    const receiverText = await r.page.locator('#pendingList').textContent();
    check('接收方卡片显示「请求加你为好友」', /请求加你为好友/.test(receiverText), receiverText.replace(/\s+/g, ' ').trim().slice(0, 40));
    check('接收方显示申请人姓名', receiverText.includes(adminName));
    check('接收方徽标 = 1', (await r.page.locator('#navContactsBadge').textContent()).trim() === '1');

    await r.page.locator('#pendingList [data-accept-friend]').click();
    await r.page.waitForFunction(
      () => document.querySelectorAll('#pendingList [data-accept-friend]').length === 0,
      null, { timeout: 12000 },
    );
    await r.page.waitForTimeout(600);
    await r.page.screenshot({ path: `${OUT}/03-after-accept.png` });
    check('点同意后待处理区立即收起', await r.page.locator('#pendingBox').evaluate((n) => n.classList.contains('hidden')));
    check('接收方通讯录出现新好友', (await r.page.locator('#contactList .contact-row').count()) >= 1);
    await s.page.waitForFunction(
      () => document.querySelectorAll('#pendingList .pending-row').length === 0,
      null, { timeout: 12000 },
    );
    check('发起方申请记录同步消失（收到已通过）', true);
    check('发起方通讯录出现新好友', (await s.page.locator('#contactList .contact-row').count()) >= 1);

    // ---------- 3. 提示条在三种主题下可读 ----------
    for (const [theme, file] of [['', '04-toast-blue.png'], ['light', '05-toast-light.png'], ['graphite', '06-toast-graphite.png']]) {
      await s.page.evaluate((t) => window.Theme.apply(t), theme);
      await s.page.evaluate(() => {
        const el = document.getElementById('toast');
        el.textContent = `${'提示'}：好友申请已发送`;
        el.classList.remove('hidden');
      });
      await s.page.waitForTimeout(150);
      const ratio = await s.page.evaluate(() => {
        const cs = getComputedStyle(document.getElementById('toast'));
        const parse = (c) => (c.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
        const lum = ([r, g, b]) => {
          const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const l1 = lum(parse(cs.color)); const l2 = lum(parse(cs.backgroundColor));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      });
      await s.page.screenshot({ path: `${OUT}/${file}`, clip: { x: 380, y: 750, width: 680, height: 140 } });
      check(`提示条可读（${theme || '蓝色主题'}）`, ratio >= 4.5, `${ratio.toFixed(1)}:1`);
      await s.page.evaluate(() => document.getElementById('toast').classList.add('hidden'));
    }
    await s.page.evaluate(() => window.Theme.apply(''));

    // ---------- 4. 设置面板默认只读 ----------
    await s.page.locator('#authUserInfo').click();
    await s.page.waitForSelector('#settingsModal:not(.hidden)', { timeout: 6000 });
    await s.page.waitForTimeout(300);
    await s.page.screenshot({ path: `${OUT}/07-settings-readonly.png` });
    check('资料默认只读（不显示输入框）', !(await s.page.locator('#settingsNameEditor').isVisible()));
    check('打开设置不自动聚焦姓名', (await s.page.evaluate(() => document.activeElement?.id || '')) !== 'settingsName');
    check('只读态展示姓名', (await s.page.locator('#settingsNameText').textContent()).trim().length > 0);
    await s.page.locator('#settingsEditName').click();
    await s.page.waitForTimeout(250);
    await s.page.screenshot({ path: `${OUT}/08-settings-edit.png` });
    check('点「修改」进入编辑并聚焦', (await s.page.evaluate(() => document.activeElement?.id)) === 'settingsName');
    await s.page.locator('#settingsCancelName').click();
    check('取消后回到只读', !(await s.page.locator('#settingsNameEditor').isVisible()));
    await s.page.locator('#settingsClose').click();

    // ---------- 5. 移动端入会展示会议界面 ----------
    const room = `M${Date.now().toString().slice(-6)}`;
    const m1 = await open(admin, { viewport: { width: 375, height: 667 } });
    const m2 = await open(peer, { viewport: { width: 375, height: 667 } });
    for (const m of [m1, m2]) {
      await m.page.locator('#navMeet').click();
      await m.page.locator('#meetRoomInput').fill(room);
      await m.page.locator('#meetJoinBtn').click();
      await m.page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 25000 });
    }
    await m1.page.waitForFunction(
      () => document.querySelectorAll('#meetGrid .meet-tile').length >= 2,
      null, { timeout: 25000 },
    );
    await m1.page.waitForTimeout(800);
    await m1.page.screenshot({ path: `${OUT}/09-mobile-meeting.png` });
    check('移动端入会后主区域覆盖列表栏', await m1.page.locator('#appShell').evaluate((n) => n.classList.contains('mobile-main')));
    check('移动端会议舞台可见', await m1.page.locator('#meetStage').isVisible());
    check('移动端显示会议号', (await m1.page.locator('#meetRoomLabel').textContent()).includes(room));
    check('移动端显示两位参会者', (await m1.page.locator('#meetGrid .meet-tile').count()) >= 2);
    await m1.page.locator('#meetLeaveBtn2').click();
    await m1.page.waitForFunction(
      () => !document.getElementById('appShell')?.classList.contains('mobile-main'),
      null, { timeout: 10000 },
    );
    check('离会后回到会议入口', await m1.page.locator('#viewMeet').isVisible());

    // ---------- 6. 前端无 JS 错误 ----------
    const allErrors = [...s.errors, ...r.errors, ...m1.errors, ...m2.errors]
      .filter((e) => !/favicon|Failed to load resource/i.test(e));
    check('无前端 JS 错误', allErrors.length === 0, allErrors.slice(0, 2).join(' | '));

    await m1.ctx.close();
    await m2.ctx.close();
    await s.ctx.close();
    await r.ctx.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过，截图：${OUT}/`);
  process.exit(failed.length ? 1 : 0);
})();
