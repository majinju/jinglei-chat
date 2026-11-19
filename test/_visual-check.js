// 临时视觉自检：PC 1440 / 移动 375 截图（登录页 + 主界面）
const { chromium } = require('playwright-core');
const fs = require('fs');

(async () => {
  const browser = await chromium.launch({
    executablePath: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find(p => fs.existsSync(p)),
  });
  const outDir = 'test-artifacts/visual-check';
  fs.mkdirSync(outDir, { recursive: true });

  // 1) 登录页（未登录）
  const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p1 = await ctx1.newPage();
  await p1.goto('http://127.0.0.1:3000/', { waitUntil: 'domcontentloaded' });
  await p1.waitForTimeout(1500);
  await p1.screenshot({ path: `${outDir}/pc-auth.png` });
  await ctx1.close();

  // 2) 登录后主界面 PC（复用服务器数据目录的库，直接签发会话）
  const { createDb, migrate, findUserByAccount } = require('../lib/db');
  const { createAuthService } = require('../lib/services/auth');
  const db = createDb({ dataDir: './data' });
  migrate(db);
  const auth = createAuthService({ db });
  const user = findUserByAccount(db, process.env.VISUAL_USER || 'admin@demo.cn');
  if (!user) { console.log('no user found'); process.exit(1); }
  const cookie = { name: 'session', value: auth.issueSession(user.id), url: 'http://127.0.0.1:3000' };

  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx2.addCookies([cookie]);
  const p2 = await ctx2.newPage();
  const errors = [];
  p2.on('pageerror', e => errors.push('pageerror: ' + e.message));
  p2.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await p2.goto('http://127.0.0.1:3000/', { waitUntil: 'networkidle' });
  await p2.waitForTimeout(1200);
  await p2.screenshot({ path: `${outDir}/pc-chat.png` });
  // 通讯录
  await p2.click('#navContacts').catch(() => {});
  await p2.waitForTimeout(500);
  await p2.screenshot({ path: `${outDir}/pc-contacts.png` });
  // 会议
  await p2.click('#navMeet').catch(() => {});
  await p2.waitForTimeout(500);
  await p2.screenshot({ path: `${outDir}/pc-meet.png` });
  // 检查页面级滚动条
  const scrollInfo = await p2.evaluate(() => ({
    bodyScroll: document.documentElement.scrollWidth > window.innerWidth || document.documentElement.scrollHeight > window.innerHeight,
  }));
  await ctx2.close();

  // 3) 移动端 375
  const ctx3 = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  await ctx3.addCookies([cookie]);
  const p3 = await ctx3.newPage();
  await p3.goto('http://127.0.0.1:3000/', { waitUntil: 'networkidle' });
  await p3.waitForTimeout(1200);
  await p3.screenshot({ path: `${outDir}/mobile-chat.png` });
  await p3.click('#navMeet').catch(() => {});
  await p3.waitForTimeout(500);
  await p3.screenshot({ path: `${outDir}/mobile-meet.png` });
  await ctx3.close();

  console.log('scrollInfo:', JSON.stringify(scrollInfo));
  console.log('errors:', errors.length ? errors.slice(0, 10) : 'none');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
