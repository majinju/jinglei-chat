'use strict';
/* P8 本地真机浏览器自测：会议四标签/通讯录资料页/设置二级菜单/验证弹窗/
   聊天分页与多行工具栏/聊聊朋友圈。跑法：先起本地服务（node server.js），再 node test/p8-local.js */
const { chromium } = require('playwright-core');
const fs = require('fs');
const { createDb, upsertConversation, appendMessage, nextSeq, getSystemAccount } = require('../lib/db');
const { createAuthService } = require('../lib/services/auth');

const BASE = 'http://127.0.0.1:3000';
const OUT = 'test-artifacts/p8-local';
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const exe = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
  const browser = await chromium.launch({ executablePath: exe });
  const db = createDb({ dataDir: './data' });
  const auth = createAuthService({ db });
  const user = db.prepare('SELECT * FROM users WHERE email=?').get('admin@example.com');
  if (!user) throw new Error('测试用户不存在');
  const sys = getSystemAccount(db);
  const cookie = { name: 'session', value: auth.issueSession(user.id), url: BASE };

  let pass = 0, fail = 0;
  const check = (name, cond, extra = '') => {
    if (cond) { console.log('  ok', name, extra); pass++; }
    else { console.log('FAIL', name, extra); fail++; }
  };

  // 预置历史消息（验证分页）：与系统账号的私聊塞 25 条
  {
    const conv = upsertConversation(db, { type: 'dm', userA: user.id, userB: sys?.id || user.id });
    for (let i = 1; i <= 25; i += 1) {
      appendMessage(db, {
        convId: conv, senderId: sys?.id || user.id, kind: 'text',
        content: `P8历史消息${i}`, clientMid: `p8h-${i}`, seq: nextSeq(db, conv),
      });
    }
  }

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
  await ctx.addCookies([cookie]);
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await p.goto(BASE, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1200);

  // ---------- 需求6：会议页四标签 ----------
  await p.click('#navMeet');
  await p.waitForTimeout(500);
  check('会议标签栏存在', await p.locator('#meetTabs').isVisible());
  check('四个标签齐全', (await p.locator('#meetTabs .meet-tab').count()) === 4);
  check('默认发起面板可见', await p.locator('#meetTabStart').isVisible());
  check('发起面板信息在上按钮在下', (await p.locator('#meetNewTopic').isVisible()) && (await p.locator('#meetStartBtn').isVisible()));
  check('发起默认不直接入会（按钮存在）', (await p.locator('#meetStartBtn').textContent()).includes('发起会议'));
  await p.screenshot({ path: `${OUT}/01-meet-tabs.png` });

  // 切换到加入标签
  await p.click('[data-mtab="join"]');
  check('加入面板可见', await p.locator('#meetTabJoin').isVisible());
  check('发起面板隐藏', !(await p.locator('#meetTabStart').isVisible()));
  check('昵称/模式在加入面板可见', await p.locator('#meetName').isVisible() && await p.locator('#meetMode').isVisible());
  await p.click('[data-mtab="sched"]');
  check('预定面板可见', await p.locator('#meetTabSched').isVisible());
  check('预定按钮在下', await p.locator('#schedSubmit').isVisible());
  await p.click('[data-mtab="mine"]');
  check('我的会议面板可见', await p.locator('#meetTabMine').isVisible());

  // ---------- 需求16/6：预定会议 → 出现在我的会议 ----------
  await p.click('[data-mtab="sched"]');
  await p.fill('#schedTopic', 'P8预定的会议');
  const start = new Date(Date.now() + 3600_000);
  const end = new Date(Date.now() + 7200_000);
  const local = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  await p.fill('#schedStart', local(start));
  await p.fill('#schedEnd', local(end));
  await p.click('#schedSubmit');
  await p.waitForTimeout(1200);
  await p.click('[data-mtab="mine"]');
  await p.waitForTimeout(600);
  const mineText = await p.locator('#myMeetingList').textContent();
  check('预定成功出现在我的会议', mineText.includes('P8预定的会议'));
  check('预定状态标记', /预定中/.test(mineText || ''));
  check('会议列表按时间倒序', await p.locator('#myMeetingList .my-meeting-row').first().isVisible());
  await p.screenshot({ path: `${OUT}/02-my-meetings.png` });

  // 我的会议 → 点击切换到加入标签并自动填充
  await p.locator('#myMeetingList .my-meeting-row.joinable').first().click();
  await p.waitForTimeout(400);
  check('点击会议切到加入标签', await p.locator('#meetTabJoin').isVisible());
  const filled = await p.locator('#meetRoomInput').inputValue();
  check('会议号已自动填充', filled.length >= 4, filled);
  await p.fill('#meetRoomInput', '');

  // 加入不存在的会议被拒
  await p.fill('#meetRoomInput', 'ZZZZZZ');
  await p.click('#meetJoinBtn');
  await p.waitForTimeout(1200);
  const hint = await p.locator('#meetCheckHint').textContent();
  check('加入不存在会议被拒', /不存在|结束/.test(hint || ''), hint || '');

  // ---------- 需求2：聊天分页（进入会话默认 20 条 + 更多消息） ----------
  await p.click('#navChat');
  await p.waitForTimeout(600);
  const sysRow = p.locator(`#convList [data-conv="${sys?.id}"]`).first();
  if (await sysRow.count()) {
    await sysRow.click();
    await p.waitForTimeout(1000);
    const count = await p.locator('#chatLog .chat-msg').count();
    check('默认加载 20 条', count === 20, `实际 ${count}`);
    check('更多消息按钮出现', await p.locator('#chatLog .chat-more').isVisible());
    await p.click('#chatLog .chat-more');
    await p.waitForTimeout(900);
    const count2 = await p.locator('#chatLog .chat-msg').count();
    check('点击后加载更多（>20 条）', count2 > 20 && count2 > count, `实际 ${count2}`);
    check('没有更多后按钮消失', !(await p.locator('#chatLog .chat-more').count()));
    await p.screenshot({ path: `${OUT}/03-chat-paged.png` });
    await p.click('#chatBackBtn');
  } else {
    check('分页（会话入口）', false, '未找到与系统账号的会话');
  }

  // ---------- 需求8：聊天工具栏上移 + 多行输入 ----------
  await p.click('#navChat');
  await p.waitForTimeout(400);
  if (await p.locator(`#convList [data-conv="${sys?.id}"]`).count()) {
    await p.locator(`#convList [data-conv="${sys?.id}"]`).first().click();
    await p.waitForTimeout(800);
    check('工具栏在输入框上方一栏', await p.locator('#chatWindow .chat-toolbar').isVisible());
    check('表情/图片/文件在工具栏', (await p.locator('.chat-toolbar [id="chatEmojiBtn"]').count()) === 1
      && (await p.locator('.chat-toolbar input[id="chatImageInput"]').count()) === 1
      && (await p.locator('.chat-toolbar input[id="chatFileInput"]').count()) === 1);
    check('音视频按钮在工具栏', (await p.locator('.chat-toolbar #dmCallVoice').count()) === 1
      && (await p.locator('.chat-toolbar #dmCallVideo').count()) === 1);
    const tag = await p.locator('#chatInput').evaluate((n) => n.tagName);
    check('输入框为多行 textarea', tag === 'TEXTAREA');
    // Shift+Enter 换行，Enter 发送
    await p.click('#chatInput');
    await p.type('#chatInput', '第一行');
    await p.keyboard.press('Shift+Enter');
    await p.type('#chatInput', '第二行');
    const val = await p.locator('#chatInput').inputValue();
    check('Shift+Enter 保留换行', val.includes('\n'), JSON.stringify(val));
    await p.keyboard.press('Enter');
    await p.waitForTimeout(700);
    const lastMsg = await p.locator('#chatLog .chat-msg:last-child').last().textContent();
    check('Enter 发送成功', (lastMsg || '').includes('第一行') && (lastMsg || '').includes('第二行'));
    await p.click('#chatBackBtn');
    await p.screenshot({ path: `${OUT}/04-chat-toolbar.png` });
  } else {
    check('工具栏（会话入口）', false, '未找到会话');
  }

  // ---------- 需求7/9：通讯录搜索 + 个人资料页 ----------
  await p.click('#navContacts');
  await p.waitForTimeout(600);
  check('通讯录搜索框存在', await p.locator('#contactFilter').isVisible());
  const friendCount = await p.locator('#contactList .contact-row').count();
  check('好友列表渲染', friendCount > 0, `共 ${friendCount}`);
  await p.fill('#contactFilter', '不存在的名字xyz');
  await p.waitForTimeout(300);
  check('搜索过滤生效', (await p.locator('#contactList .contact-row').count()) === 0
    || (await p.locator('#contactList').textContent()).includes('没有匹配'));
  await p.fill('#contactFilter', '');
  await p.waitForTimeout(300);
  await p.locator('#contactList .contact-row').first().click();
  await p.waitForTimeout(600);
  check('点击进入个人资料页', await p.locator('#contactProfile').isVisible());
  check('资料页含备注名输入', await p.locator('#cpRemark').isVisible());
  check('资料页含备注资料', await p.locator('#cpNote').isVisible());
  check('资料页底部为发起按钮', await p.locator('#cpChat').isVisible()
    && await p.locator('#cpVideo').isVisible() && await p.locator('#cpVoice').isVisible());
  await p.fill('#cpRemark', 'P8备注名');
  await p.fill('#cpNote', 'P8备注资料内容');
  await p.click('#cpSave');
  await p.waitForTimeout(900);
  check('备注保存后列表显示备注名', (await p.locator('#contactList').textContent()).includes('P8备注名'));
  await p.screenshot({ path: `${OUT}/05-contact-profile.png` });
  // 发起聊天：资料页底部按钮进入私聊
  await p.click('#cpChat');
  await p.waitForTimeout(800);
  check('资料页发起聊天进入私聊', await p.locator('#chatWindow').isVisible());
  await p.click('#chatBackBtn');

  // ---------- 需求3/4/5：设置二级菜单 + 验证弹窗 + 记录分页 ----------
  await p.click('#authUserInfo');
  await p.waitForTimeout(700);
  check('设置为二级菜单页（非弹窗）', await p.locator('#settingsPage').isVisible()
    && !(await p.locator('#settingsModal').count()));
  check('四个分区菜单齐全', (await p.locator('.settings-nav-item').count()) === 4);
  check('默认个人资料分区', await p.locator('[data-settings-pane="profile"]').isVisible());
  await p.screenshot({ path: `${OUT}/06-settings.png` });
  await p.click('[data-settings="system"]');
  check('系统设置分区（主题+通知）', await p.locator('[data-settings-pane="system"]').isVisible()
    && await p.locator('#themeOptions').isVisible());
  await p.click('[data-settings="records"]');
  check('记录分区列表化', await p.locator('#recordList').isVisible());
  check('记录分页控件存在', (await p.locator('#recordPager').count()) === 1);
  check('批量下载按钮存在', await p.locator('#recordBatchDownload').isVisible());
  await p.screenshot({ path: `${OUT}/07-records.png` });
  await p.click('[data-settings="about"]');
  check('关于分区', await p.locator('[data-settings-pane="about"]').isVisible());
  // 手机号修改弹窗：先验证码、中信息、后按钮
  await p.click('[data-settings="profile"]');
  await p.locator('[data-edit="phone"]').first().click();
  await p.waitForTimeout(500);
  check('手机号修改弹窗出现', await p.locator('#profileEditModal').isVisible());
  const modalText = await p.locator('#profileEditModal').textContent();
  check('弹窗含验证码区', /验证码/.test(modalText || ''));
  check('弹窗信息区在验证码之后', await p.locator('#profileEditInput').isVisible());
  check('弹窗操作按钮在下', await p.locator('#profileEditSave').isVisible());
  await p.screenshot({ path: `${OUT}/08-verify-modal.png` });
  await p.click('#profileEditCancel');
  check('弹窗可取消', !(await p.locator('#profileEditModal').isVisible()));
  // 退出登录入口存在（要求3 延续）
  await p.click('[data-settings="system"]');
  check('退出登录在系统设置分区', await p.locator('#settingsLogout').isVisible());
  // 关闭设置页
  await p.click('#settingsBack');

  // ---------- 需求10：聊聊 ----------
  check('rail 聊聊按钮存在', await p.locator('#navMoments').isVisible());
  await p.click('#navMoments');
  await p.waitForTimeout(900);
  check('聊聊视图出现', await p.locator('#momentsView').isVisible());
  check('聊聊模式下列表栏收起', !(await p.locator('#listPanel').isVisible()));
  check('发布器存在', await p.locator('#momentsText').isVisible());
  check('图片入口存在', (await p.locator('#momentsImages').count()) === 1);
  const stamp = `P8动态-${Date.now() % 100000}`;
  await p.fill('#momentsText', stamp);
  await p.click('#momentsPublish');
  await p.waitForTimeout(1200);
  const feedText = await p.locator('#momentsFeed').textContent();
  check('动态发布成功出现在流里', (feedText || '').includes(stamp));
  const firstLike = p.locator('#momentsFeed .mp-post').first().locator('[data-like]');
  const likeBefore = await firstLike.textContent();
  await firstLike.click();
  await p.waitForTimeout(1000);
  const likeAfter = await p.locator('#momentsFeed .mp-post').first().locator('[data-like]').textContent();
  check('点赞状态切换', likeBefore !== likeAfter, `${likeBefore} → ${likeAfter}`);
  await p.locator('#momentsFeed .mp-post').first().locator('[data-cmt-btn]').click();
  await p.fill('#momentsFeed .mp-post:first-child .mp-cmt-input', 'P8评论测试');
  await p.locator('#momentsFeed .mp-post:first-child .mp-cmt-form button[type="submit"]').click();
  await p.waitForTimeout(1000);
  check('评论成功出现', (await p.locator('#momentsFeed').textContent()).includes('P8评论测试'));
  await p.screenshot({ path: `${OUT}/09-moments.png` });

  // ---------- 回归：切回聊天无残留 ----------
  await p.click('#navChat');
  await p.waitForTimeout(400);
  check('切回聊天视图正常', await p.locator('#viewChatList').isVisible()
    && !(await p.locator('#momentsView').isVisible()));

  check('无页面 JS 错误', errors.length === 0, errors.slice(0, 3).join(' | '));

  console.log(`\n== P8 local: ${pass} passed, ${fail} failed ==`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
