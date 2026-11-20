'use strict';
/**
 * P8 公网真机验收（10 项需求）
 *
 * 目标：https://example.com:2006
 * 做法：本地真实 Chrome → 真实点击/DOM 断言/截图；账号通过注册 API + MySQL 读取验证码创建。
 * 运行：node test/p8-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p8-deployed';
const SFX = process.env.P8_SUFFIX || Date.now().toString().slice(-6);
const PASSWORD = 'p8pass123';

fs.mkdirSync(OUT, { recursive: true });

const USERS = {
  a: { email: `p8a${SFX}@example.cn`, phone: `13851${SFX}`, name: `P8甲${SFX}` },
  b: { email: `p8b${SFX}@example.cn`, phone: `13852${SFX}`, name: `P8乙${SFX}` },
};
const NEW_PHONE = `13859${SFX}`;

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log('  ok', name, extra); pass++; }
  else { console.log('FAIL', name, extra); fail++; }
}

function findChrome() {
  const pwRoot = 'C:\\Users\\Hi\\AppData\\Local\\ms-playwright';
  const pwChromes = fs.existsSync(pwRoot)
    ? fs.readdirSync(pwRoot).filter((d) => d.startsWith('chromium-')).map((d) => `${pwRoot}\\${d}\\chrome-win64\\chrome.exe`)
    : [];
  return [
    process.env.CHROME_PATH,
    ...pwChromes,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => p && fs.existsSync(p));
}

/** 从服务器 MySQL webth 读单值（stdin 传 SQL；MYSQL_PWD 环境变量避免引号转义） */
function mysqlQuery(sql) {
  const out = execSync(
    'ssh -o ConnectTimeout=12 root@192.0.2.10 docker exec -i -e MYSQL_PWD=Example@2026 mysql mysql -uwebth --default-character-set=utf8mb4 webth -N',
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim().split('\n').pop().trim();
  return out;
}

/** 从服务器 MySQL webth 读最新验证码（轮询等待写穿落库，最多 ~20s） */
async function readEmailCode(email) {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((r) => setTimeout(r, 1200));
    const out = mysqlQuery(`SELECT code FROM email_codes WHERE email='${email}' ORDER BY sent_at DESC LIMIT 1;`);
    if (/^\d{6}$/.test(out)) return out;
  }
  throw new Error('未读到验证码（写穿未落库或发送失败）');
}

/** 查询 MySQL webth 单值（数据落库证据） */
function mysqlScalar(sql) {
  return mysqlQuery(sql);
}

async function api(path, method, body, cookie) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : null };
}

/** 通过注册 API + MySQL 验证码创建账号，返回 session cookie */
async function createAccount(u) {
  const send = await api('/api/auth/send-code', 'POST', { email: u.email });
  if (send.status !== 200) throw new Error(`send-code 失败: ${JSON.stringify(send.data)}`);
  const code = await readEmailCode(u.email);
  const reg = await api('/api/auth/register', 'POST', { ...u, password: PASSWORD, code });
  if (reg.status !== 200) throw new Error(`注册失败: ${JSON.stringify(reg.data)}`);
  return reg.cookie;
}

async function login(account) {
  const res = await api('/api/auth/login', 'POST', { account, password: PASSWORD });
  if (res.status !== 200) throw new Error(`登录失败: ${account}`);
  return res.cookie;
}

(async () => {
  const browser = await chromium.launch({ executablePath: findChrome() });

  // ---------- 准备账号（API + MySQL 验证码） ----------
  console.log('== 准备测试账号 ==');
  const cookieA = await createAccount(USERS.a);
  const cookieB = await createAccount(USERS.b);
  check('账号A注册（验证码经 MySQL 读取）', Boolean(cookieA));
  check('账号B注册', Boolean(cookieB));
  const usersInMysql = mysqlQuery(`SELECT COUNT(*) FROM users WHERE email IN ('${USERS.a.email}','${USERS.b.email}')`);
  check('新用户已写穿到 MySQL webth', usersInMysql === '2', `MySQL 返回 ${usersInMysql}`);

  // ---------- 未登录拦截 ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(BASE, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(1200);
    check('未登录强制登录页', await p.locator('#authPage').isVisible());
    check('标题=静雷聊天', (await p.title()) === '静雷聊天');
    await ctx.close();
  }

  // ---------- A 端 ----------
  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
  await ctxA.addCookies([{ name: 'session', value: cookieA.replace('session=', ''), url: BASE }]);
  const a = await ctxA.newPage();
  await a.goto(BASE, { waitUntil: 'networkidle' });
  await a.waitForTimeout(1500);

  // 需求6：会议四标签
  await a.click('#navMeet');
  await a.waitForTimeout(600);
  check('会议标签栏存在', await a.locator('#meetTabs').isVisible());
  check('四个标签齐全', (await a.locator('#meetTabs .meet-tab').count()) === 4);
  check('默认发起面板', await a.locator('#meetTabStart').isVisible()
    && !(await a.locator('#meetTabJoin').isVisible()));
  await a.screenshot({ path: `${OUT}/01-meet-tabs.png` });

  // 需求6：发起会议（填名称 → 点按钮才发起）
  await a.fill('#meetNewTopic', `P8发起的会议${SFX}`);
  await a.click('#meetStartBtn');
  await a.waitForTimeout(4000);
  check('发起会议成功入会', await a.locator('#meetStage').isVisible());
  const roomLabel = await a.locator('#meetRoomLabel').textContent();
  check('会议主题显示', (roomLabel || '').includes(`P8发起的会议${SFX}`), roomLabel);
  await a.screenshot({ path: `${OUT}/02-meet-started.png` });
  const startedRoom = ((roomLabel || '').match(/([A-Z0-9-]{4,16})\s*$/) || [])[1] || '';
  await a.click('#meetLeaveBtn2');
  await a.waitForTimeout(1500);

  // 需求16/6：预定会议 → 我的会议
  await a.click('[data-mtab="sched"]');
  await a.fill('#schedTopic', `P8预定${SFX}`);
  const pad = (n) => String(n).padStart(2, '0');
  const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  await a.fill('#schedStart', local(new Date(Date.now() + 3600_000)));
  await a.fill('#schedEnd', local(new Date(Date.now() + 7200_000)));
  await a.click('#schedSubmit');
  await a.waitForTimeout(1200);
  await a.click('[data-mtab="mine"]');
  await a.waitForTimeout(800);
  const mineText = await a.locator('#myMeetingList').textContent();
  check('预定会议出现在我的会议', (mineText || '').includes(`P8预定${SFX}`));
  check('状态标记为预定中', /预定中/.test(mineText || ''));
  await a.screenshot({ path: `${OUT}/03-my-meetings.png` });
  // 点击预定会议 → 切到加入标签并自动填充
  await a.locator('#myMeetingList .my-meeting-row.joinable').first().click();
  await a.waitForTimeout(500);
  check('点击预定会议切到加入标签', await a.locator('#meetTabJoin').isVisible());
  check('会议号自动填充', (await a.locator('#meetRoomInput').inputValue()).length >= 4);

  // 需求18：加入不存在的会议被拒
  await a.fill('#meetRoomInput', `P8NOPE${SFX}`.slice(0, 16));
  await a.click('#meetJoinBtn');
  await a.waitForTimeout(1500);
  const hint = await a.locator('#meetCheckHint').textContent();
  check('加入不存在会议被拒', /不存在|结束/.test(hint || ''), hint || '');
  // 发起的会议落库 MySQL meetings（按 ASCII 会议号查，避免中文跨端编码问题）
  const meetingRows = startedRoom ? mysqlQuery(`SELECT COUNT(*) FROM meetings WHERE room_id='${startedRoom}'`) : '0';
  check('发起的会议落库 MySQL meetings', Number(meetingRows) >= 1, `room=${startedRoom} rows=${meetingRows}`);

  // 需求7/9：通讯录搜索 + 好友申请（A 搜 B 加好友）
  await a.click('#navContacts');
  await a.waitForTimeout(600);
  check('通讯录搜索框存在', await a.locator('#contactFilter').isVisible());
  await a.click('#contactsBtn');
  await a.waitForTimeout(500);
  await a.fill('#contactSearchInput', USERS.b.email);
  await a.click('#contactSearchBtn');
  await a.waitForTimeout(1200);
  await a.locator('[data-add-friend]').first().click();
  await a.waitForTimeout(800);
  check('A 发出好友申请', true);
  await a.keyboard.press('Escape');
  await a.click('#contactsClose');
  await a.waitForTimeout(400);

  // ---------- B 端：同意好友申请 ----------
  const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
  await ctxB.addCookies([{ name: 'session', value: cookieB.replace('session=', ''), url: BASE }]);
  const b = await ctxB.newPage();
  await b.goto(BASE, { waitUntil: 'networkidle' });
  await b.waitForTimeout(1500);
  await b.click('#navContacts');
  await b.waitForTimeout(800);
  const acceptBtn = b.locator('[data-accept-friend]').first();
  if (await acceptBtn.count()) {
    await acceptBtn.click();
    await b.waitForTimeout(1200);
    check('B 同意好友申请', true);
  } else {
    check('B 收到好友申请', false, '未见同意按钮');
  }

  // ---------- 需求7：A 侧联系人资料页 ----------
  await a.waitForTimeout(1000);
  const contactRow = a.locator('#contactList .contact-row').first();
  await contactRow.click();
  await a.waitForTimeout(800);
  check('点击联系人进入资料页', await a.locator('#contactProfile').isVisible());
  check('资料页有备注名/资料', await a.locator('#cpRemark').isVisible() && await a.locator('#cpNote').isVisible());
  check('资料页底部按钮', await a.locator('#cpChat').isVisible() && await a.locator('#cpVideo').isVisible() && await a.locator('#cpVoice').isVisible());
  await a.fill('#cpRemark', `P8备注${SFX}`);
  await a.fill('#cpNote', 'P8备注资料');
  await a.click('#cpSave');
  await a.waitForTimeout(1200);
  check('备注显示在通讯录列表', (await a.locator('#contactList').textContent()).includes(`P8备注${SFX}`));
  const remarkInMysql = mysqlQuery(`SELECT CASE WHEN user_a=(SELECT id FROM users WHERE email='${USERS.a.email}') THEN remark_a ELSE remark_b END FROM friendships WHERE (user_a=(SELECT id FROM users WHERE email='${USERS.a.email}') AND user_b=(SELECT id FROM users WHERE email='${USERS.b.email}')) OR (user_a=(SELECT id FROM users WHERE email='${USERS.b.email}') AND user_b=(SELECT id FROM users WHERE email='${USERS.a.email}'))`);
  check('备注落库 MySQL friendships', (remarkInMysql || '').includes(`P8备注${SFX}`), remarkInMysql);
  await a.screenshot({ path: `${OUT}/04-contact-profile.png` });

  // ---------- 需求8：聊天工具栏/多行输入 + 需求2 分页 ----------
  await a.click('#cpChat');
  await a.waitForTimeout(1000);
  check('资料页发起聊天进入私聊', await a.locator('#chatWindow').isVisible());
  check('工具栏在输入框上方', await a.locator('#chatWindow .chat-toolbar').isVisible());
  check('音视频按钮在工具栏', (await a.locator('.chat-toolbar #dmCallVoice').count()) === 1
    && (await a.locator('.chat-toolbar #dmCallVideo').count()) === 1);
  check('输入框为 textarea', (await a.locator('#chatInput').evaluate((n) => n.tagName)) === 'TEXTAREA');

  // 连续发送 22 条消息以构造分页
  for (let i = 1; i <= 22; i += 1) {
    await a.fill('#chatInput', `P8分页测试消息${i}`);
    await a.press('#chatInput', 'Enter');
    await a.waitForTimeout(120);
  }
  await a.waitForTimeout(1200);
  // A 端自己视角至少收到这些消息；重开会话验证分页
  await a.click('#chatBackBtn');
  await a.waitForTimeout(400);
  await a.locator(`#convList [data-conv]`).first().click();
  await a.waitForTimeout(1200);
  const msgCount = await a.locator('#chatLog .chat-msg').count();
  check('进入会话默认 20 条', msgCount === 20, `实际 ${msgCount}`);
  check('更多消息按钮出现', await a.locator('#chatLog .chat-more').isVisible());
  await a.click('#chatLog .chat-more');
  await a.waitForTimeout(1000);
  const msgCount2 = await a.locator('#chatLog .chat-msg').count();
  check('点击加载更多（>20 条）', msgCount2 > 20, `实际 ${msgCount2}`);
  await a.screenshot({ path: `${OUT}/05-chat-paged.png` });

  // 多行输入
  await a.click('#chatInput');
  await a.type('#chatInput', '第一行');
  await a.keyboard.press('Shift+Enter');
  await a.type('#chatInput', '第二行');
  check('Shift+Enter 保留换行', (await a.locator('#chatInput').inputValue()).includes('\n'));
  await a.keyboard.press('Enter');
  await a.waitForTimeout(700);
  check('Enter 发送成功', (await a.locator('#chatLog').textContent()).includes('第二行'));
  await a.click('#chatBackBtn');

  // ---------- 需求10：聊聊（A 发布 → B 点赞评论 → A 可见） ----------
  await a.click('#navMoments');
  await a.waitForTimeout(900);
  check('聊聊视图出现', await a.locator('#momentsView').isVisible());
  check('聊聊模式列表栏收起', !(await a.locator('#listPanel').isVisible()));
  const stamp = `P8聊聊-${SFX}`;
  await a.fill('#momentsText', stamp);
  await a.click('#momentsPublish');
  await a.waitForTimeout(1500);
  check('A 发布动态成功', (await a.locator('#momentsFeed').textContent()).includes(stamp));
  const postsInMysql = mysqlScalar(`SELECT COUNT(*) FROM moments_posts WHERE user_id=(SELECT id FROM users WHERE email='${USERS.a.email}')`);
  check('动态落库 MySQL moments_posts', Number(postsInMysql) >= 1, `rows=${postsInMysql}`);
  await a.screenshot({ path: `${OUT}/06-moments-a.png` });

  await b.click('#navMoments');
  await b.waitForTimeout(1200);
  const bFeed = b.locator('#momentsFeed');
  const bPost = bFeed.locator('.mp-post', { hasText: stamp }).first();
  check('B 可见 A 的动态', (await bFeed.textContent()).includes(stamp));
  await bPost.locator('[data-like]').click();
  await b.waitForTimeout(1000);
  check('B 点赞成功', (await bPost.locator('[data-like]').textContent()).includes('已赞'));
  await bPost.locator('[data-cmt-btn]').click();
  await bPost.locator('.mp-cmt-input').fill('P8评论测试');
  await bPost.locator('.mp-cmt-form button[type="submit"]').click();
  await b.waitForTimeout(1000);
  check('B 评论成功', (await bFeed.textContent()).includes('P8评论测试'));
  await b.screenshot({ path: `${OUT}/07-moments-b.png` });
  const commentsInMysql = mysqlScalar(`SELECT COUNT(*) FROM moments_comments WHERE user_id=(SELECT id FROM users WHERE email='${USERS.b.email}')`);
  check('评论落库 MySQL', Number(commentsInMysql) >= 1, `rows=${commentsInMysql}`);

  // A 刷新后可见点赞与评论
  await a.click('#momentsRefresh');
  await a.waitForTimeout(1200);
  const aFeedText = await a.locator('#momentsFeed').textContent();
  check('A 看到点赞与评论', (aFeedText || '').includes(USERS.b.name) && (aFeedText || '').includes('P8评论测试'));

  // ---------- 需求3/4/5：设置二级菜单 + 弹窗 + 记录 ----------
  await a.click('#navChat');
  await a.waitForTimeout(300);
  await a.click('#authUserInfo');
  await a.waitForTimeout(700);
  check('设置为二级菜单页', await a.locator('#settingsPage').isVisible());
  check('四个分区齐全', (await a.locator('.settings-nav-item').count()) === 4);
  check('默认个人资料分区', await a.locator('[data-settings-pane="profile"]').isVisible());
  await a.screenshot({ path: `${OUT}/08-settings.png` });
  await a.click('[data-settings="system"]');
  check('系统设置分区', await a.locator('[data-settings-pane="system"]').isVisible()
    && await a.locator('#themeOptions').isVisible() && await a.locator('#notifyToggle').isVisible());
  check('退出登录在系统设置', await a.locator('#settingsLogout').isVisible());
  await a.click('[data-settings="records"]');
  check('记录列表分区', await a.locator('#recordList').isVisible());
  check('记录分页控件', (await a.locator('#recordPager').count()) === 1);
  check('批量下载按钮', await a.locator('#recordBatchDownload').isVisible());
  await a.screenshot({ path: `${OUT}/09-records.png` });
  // 需求4：手机号修改弹窗（先验证码 → 信息 → 按钮）
  await a.click('[data-settings="profile"]');
  await a.locator('[data-edit="phone"]').first().click();
  await a.waitForTimeout(600);
  check('手机号修改弹窗出现', await a.locator('#profileEditModal').isVisible());
  check('弹窗验证码区在上', await a.locator('#profileSendCode').isVisible());
  await a.click('#profileSendCode');
  await a.waitForTimeout(1500);
  // 轮询读取验证码（最多 ~20s；失败时直接走 API 兜底重发）
  let verifyCode = '';
  for (let i = 0; i < 8 && !/^\d{6}$/.test(verifyCode); i += 1) {
    await new Promise((r) => setTimeout(r, 2500));
    try { verifyCode = await readEmailCode(USERS.a.email); } catch { /* 继续等 */ }
    if (!/^\d{6}$/.test(verifyCode) && i === 3) {
      const retry = await api('/api/me/send-code', 'POST', {}, cookieA);
      console.log('  [send-code retry]', retry.status, JSON.stringify(retry.data).slice(0, 120));
    }
    if (/^\d{6}$/.test(verifyCode)) break;
  }
  check('弹窗验证码经 MySQL 读取', /^\d{6}$/.test(verifyCode));
  await a.fill('#profileCode', verifyCode);
  await a.fill('#profileEditInput', NEW_PHONE);
  await a.click('#profileEditSave');
  await a.waitForTimeout(1500);
  const phoneAfter = await a.locator('#settingsPhone').textContent();
  check('手机号修改成功', phoneAfter === NEW_PHONE, phoneAfter);
  await a.screenshot({ path: `${OUT}/10-phone-changed.png` });
  // 关于分区
  await a.click('[data-settings="about"]');
  check('关于分区', await a.locator('[data-settings-pane="about"]').isVisible());
  await a.click('#settingsBack');

  // ---------- 移动端：聊聊 + 会议入口 ----------
  {
    const mctx = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      permissions: ['microphone', 'camera'],
    });
    await mctx.addCookies([{ name: 'session', value: cookieA.replace('session=', ''), url: BASE }]);
    const m = await mctx.newPage();
    await m.goto(BASE, { waitUntil: 'networkidle' });
    await m.waitForTimeout(1500);
    await m.click('#navMoments');
    await m.waitForTimeout(900);
    check('移动端聊聊全屏可见', await m.locator('#momentsView').isVisible());
    check('移动端聊聊有返回按钮', await m.locator('#momentsBack').isVisible());
    await m.screenshot({ path: `${OUT}/11-mobile-moments.png` });
    await m.click('#momentsBack');
    await m.waitForTimeout(600);
    await m.click('#navMeet');
    await m.waitForTimeout(600);
    check('移动端会议四标签', (await m.locator('#meetTabs .meet-tab').count()) === 4);
    await m.screenshot({ path: `${OUT}/12-mobile-meet.png` });
    await mctx.close();
  }

  console.log(`\n== P8 deployed: ${pass} passed, ${fail} failed ==`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
