'use strict';
/* P7 本地真机浏览器自测：品牌/会议新控件/设置全字段/验证码/录音/退出确认/表情/图片查看 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const { createDb } = require('../lib/db');
const { createAuthService } = require('../lib/services/auth');

const BASE = 'http://127.0.0.1:3000';
const OUT = 'test-artifacts/p7-local';
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const exe = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
  const browser = await chromium.launch({ executablePath: exe });
  const db = createDb({ dataDir: './data' });
  const auth = createAuthService({ db });
  const user = db.prepare('SELECT * FROM users WHERE email=?').get('admin@example.com');
  if (!user) throw new Error('测试用户不存在');
  const cookie = { name: 'session', value: auth.issueSession(user.id), url: BASE };

  let pass = 0, fail = 0;
  const check = (name, cond, extra = '') => {
    if (cond) { console.log('  ok', name, extra); pass++; }
    else { console.log('FAIL', name, extra); fail++; }
  };

  // 未登录：应只显示登录页、标题为静雷聊天
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(BASE, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(1000);
    check('标题=静雷聊天', (await p.title()) === '静雷聊天');
    check('登录页可见', await p.locator('#authPage').isVisible());
    check('主界面隐藏', !(await p.locator('#appShell').isVisible()));
    check('登录页用官方 logo', (await p.locator('.auth-logo').getAttribute('src')) === '/logo.svg');
    await p.screenshot({ path: `${OUT}/01-login.png` });
    await ctx.close();
  }

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
  await ctx.addCookies([cookie]);
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await p.goto(BASE, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1000);
  check('rail logo 为官方 svg', (await p.locator('.rail-logo img').getAttribute('src')) === '/logo.svg');
  await p.screenshot({ path: `${OUT}/02-main.png` });

  // 会议首页新控件
  await p.click('#navMeet');
  await p.waitForTimeout(500);
  check('发起按钮文案', (await p.locator('#meetQuickBtn').textContent()).includes('发起新会议'));
  check('预定入口存在', await p.locator('#meetScheduleOpen').isVisible());
  check('密码输入存在', await p.locator('#meetPassword').count() === 1);
  check('视频默认不勾选', !(await p.locator('#meetVideo').isChecked()));
  check('麦克风默认不勾选', !(await p.locator('#meetAudio').isChecked()));
  check('我的会议区存在', await p.locator('#myMeetings').isVisible());
  await p.screenshot({ path: `${OUT}/03-meet-home.png` });

  // 预定面板
  await p.click('#meetScheduleOpen');
  await p.waitForTimeout(200);
  check('预定面板展开', await p.locator('#meetSchedulePanel').isVisible());
  await p.screenshot({ path: `${OUT}/04-schedule.png` });
  await p.click('#schedCancel');

  // 加入不存在会议 → 应被拒
  await p.fill('#meetRoomInput', 'ZZZZZZ');
  await p.click('#meetJoinBtn');
  await p.waitForTimeout(1200);
  const hint = await p.locator('#meetCheckHint').textContent();
  check('加入不存在会议被拒', /不存在|结束/.test(hint || ''), hint || '');

  // 设置面板
  await p.click('#authUserInfo');
  await p.waitForSelector('#settingsModal:not(.hidden)');
  await p.waitForTimeout(400);
  check('姓名只读展示', !(await p.locator('#settingsNameEditor').isVisible()));
  check('手机号有修改按钮', await p.locator('[data-edit="phone"]').isVisible());
  check('邮箱有修改按钮', await p.locator('[data-edit="email"]').isVisible());
  check('录音记录区存在', await p.locator('#recordList').isVisible());
  check('录音搜索存在', await p.locator('#recordSearch').isVisible());
  check('退出按钮存在', await p.locator('#settingsLogout').isVisible());
  await p.screenshot({ path: `${OUT}/05-settings.png` });

  // 改姓名：点修改→编辑→保存
  await p.click('#settingsEditName');
  check('姓名进入编辑态', await p.locator('#settingsNameEditor').isVisible());
  await p.fill('#settingsName', '管理员P7');
  await p.click('#settingsSaveProfile');
  await p.waitForTimeout(800);
  check('姓名已更新', (await p.locator('#settingsNameText').textContent()) === '管理员P7');

  // 改邮箱：点修改→验证码区出现→发送→填入→保存
  await p.click('[data-edit="email"]');
  check('邮箱编辑态', await p.locator('#editor-email').isVisible());
  check('验证码区出现', await p.locator('#profileVerify').isVisible());
  await p.click('#profileSendCode');
  await p.waitForTimeout(600);
  // 本地无 SMTP：直接从库读取验证码（真机脚本从容器内读）
  const codeRow = db.prepare('SELECT code FROM email_codes WHERE email=?').get('admin@example.com');
  const devCode = codeRow?.code ? [codeRow.code] : (await p.locator('#profileDevCode').textContent() || '').match(/\d{6}/);
  check('验证码已生成', Boolean(devCode && /^\d{6}$/.test(devCode[0])));
  if (devCode) {
    await p.fill('#settingsEmailInput', 'p7new@example.cn');
    await p.fill('#profileCode', devCode[0]);
    await p.click('[data-save="email"]');
    await p.waitForTimeout(800);
    check('邮箱已更新', (await p.locator('#settingsEmail').textContent()) === 'p7new@example.cn');
    // 改回原邮箱，避免污染
    await p.click('[data-edit="email"]');
    await p.click('#profileSendCode');
    await p.waitForTimeout(600);
    const dc2row = db.prepare('SELECT code FROM email_codes WHERE email=?').get('p7new@example.cn');
    const dc2 = dc2row?.code ? [dc2row.code] : (await p.locator('#profileDevCode').textContent() || '').match(/\d{6}/);
    if (dc2) {
      await p.fill('#settingsEmailInput', 'admin@example.com');
      await p.fill('#profileCode', dc2[0]);
      await p.click('[data-save="email"]');
      await p.waitForTimeout(600);
    }
  }
  await p.screenshot({ path: `${OUT}/06-settings-edited.png` });

  // 退出确认弹窗
  await p.click('#settingsLogout');
  await p.waitForTimeout(300);
  check('退出确认弹窗出现', await p.locator('#logoutConfirm').isVisible());
  await p.screenshot({ path: `${OUT}/07-logout-confirm.png` });
  await p.click('#logoutCancel');
  check('取消后弹窗关闭', !(await p.locator('#logoutConfirm').isVisible()));
  await p.click('#settingsClose');

  // 私聊表情库：先打开与系统账号的会话
  await p.click('#navContacts');
  await p.waitForTimeout(400);
  const sysRow = p.locator('[data-dm="3"]').first();
  if (await sysRow.count()) await sysRow.click();
  await p.waitForTimeout(600);
  check('私聊窗口已打开', await p.locator('#chatWindow').isVisible());
  await p.click('#chatEmojiBtn');
  await p.waitForTimeout(300);
  const emojiCount = await p.locator('#chatEmojiPicker [data-emoji]').count();
  check('表情数量>40', emojiCount > 40, String(emojiCount));
  const tabCount = await p.locator('#chatEmojiPicker [data-egroup]').count();
  check('表情分类>=6', tabCount >= 6, String(tabCount));
  await p.screenshot({ path: `${OUT}/08-emoji.png` });

  const realErrors = errors.filter((e) => !/400 \(Bad Request\)/.test(e)); // 本地无 SMTP：发验证码预期返回 400
  check('无 JS 报错', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
  await ctx.close();

  // 移动端截图
  const mctx = await browser.newContext({ viewport: { width: 375, height: 667 }, permissions: ['microphone', 'camera'] });
  await mctx.addCookies([cookie]);
  const mp = await mctx.newPage();
  await mp.goto(BASE, { waitUntil: 'networkidle' });
  await mp.waitForTimeout(800);
  await mp.click('#navMeet');
  await mp.waitForTimeout(300);
  await mp.screenshot({ path: `${OUT}/09-mobile-meet.png` });
  await mp.click('#authUserInfo');
  await mp.waitForTimeout(400);
  await mp.screenshot({ path: `${OUT}/10-mobile-settings.png` });
  await mctx.close();

  await browser.close();
  console.log(`\nP7 LOCAL: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
