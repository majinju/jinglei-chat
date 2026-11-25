'use strict';

/**
 * 轻量通话组件页（/widget.html）
 * ------------------------------------------------------------------
 * 网关/第三方页面 iframe 嵌入的专用页：只加载认证与呼叫所需脚本，
 * 复用与完整首页同一个 VoiceClient，避免两套通话逻辑各自演进。
 * 这里校验页面结构与 app.js 的节点契约，防止改 app.js 时漏改页面。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb } = require('../../lib/db');

const ROOT = path.resolve(__dirname, '..', '..');
const WIDGET = fs.readFileSync(path.join(ROOT, 'public', 'widget.html'), 'utf8');
const CORE_JS = fs.readFileSync(path.join(ROOT, 'public', 'core', 'voice-client.js'), 'utf8');
const WIDGET_JS = fs.readFileSync(path.join(ROOT, 'public', 'widget.js'), 'utf8');

/** voice-client.js 会在构造期直接引用（无空值保护）的通话节点，专用页必须提供 */
const REQUIRED_IDS = [
  'authPage', 'authCard', 'appShell', 'connBadge', 'myId',
  'panelCall', 'statusCard', 'statusDot', 'statusText', 'statusPeer', 'timer',
  'videoPanel', 'remoteVideo', 'videoWaiting', 'localVideo', 'bgHint',
  'muteBtn', 'camBtn', 'resetBtn', 'hangupBtn',
  'incoming', 'incomingBadge', 'incomingFrom', 'rejectBtn', 'acceptBtn',
  'mediaWarn', 'mediaWarnText', 'playHint', 'toast', 'remoteAudio',
];

test('专用页标记轻量模式，且提供通话核心必需的节点', () => {
  assert.match(WIDGET, /data-widget="call"/, '根节点必须标记轻量模式');
  for (const id of REQUIRED_IDS) {
    assert.match(WIDGET, new RegExp(`id="${id}"`), `缺少通话节点 #${id}`);
  }
});

test('通话核心按轻量模式跳过首页专属绑定', () => {
  assert.match(CORE_JS, /this\.lightMode = document\.documentElement\.dataset\.widget === 'call'/);
  assert.match(CORE_JS, /if \(!this\.lightMode\) this\._bindAppChrome\(\)/);
  assert.match(CORE_JS, /if \(!this\.lightMode\) this\._bindMeetTools\(\)/);
  // 通话控件绑定必须在共用区（不被 lightMode 条件包住）
  assert.match(CORE_JS, /this\.widgetMode\) \{\s*window\.addEventListener\('message'/);
  assert.match(CORE_JS, /this\.dom\.acceptBtn\.addEventListener/);
});

test('专用页只加载必要脚本，不含 mediasoup/聊天/会议等重型模块', () => {
  const scripts = [...WIDGET.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts.map((s) => s.split('?')[0]), [
    '/core/util.js', '/core/voice-client.js', '/duty-client.js', '/auth-ui.js', '/widget.js',
  ]);
  assert.ok(!WIDGET.includes('mediasoup'), '不得加载 mediasoup 客户端');
  assert.ok(!WIDGET.includes('meeting.js'), '不得加载会议模块');
  assert.ok(!WIDGET.includes('chat.js'), '不得加载聊天模块');
  assert.ok(!WIDGET.includes('client-shell.js'), '不得加载首页外壳模块');
  assert.ok(!WIDGET.includes('client-meeting.js'), '不得加载首页会议模块');
});

test('专用页引用独立样式与模板变量', () => {
  assert.match(WIDGET, /href="\/widget\.css\?v=__V__"/);
  assert.match(WIDGET, /content="__APP_NAME__"/);
  assert.match(fs.readFileSync(path.join(ROOT, 'public', 'widget.css'), 'utf8'), /@import url\('\/styles\.css'\)/);
});

function start(t) {
  const config = loadConfig({
    NODE_ENV: 'development',
    AUTH_ENABLED: '1',
    DEMO_SHOW_CODE: 'true',
    SEED_PHONE: '13800000000',
    SEED_PASSWORD: 'Aa12345678#',
  });
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  const app = createApp({ config, onLog: () => {} });
  t.after(async () => { await app.close(); closeDb(db); });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => resolve({ app, port: app.server.address().port }));
  });
}

test('签票返回的 webUrl 指向专用页并保留自动呼叫参数', async (t) => {
  const {
    createDb, migrate, closeDb, seedAdmin, seedSystemAccount,
  } = require('../../lib/db');
  const { createAuthService } = require('../../lib/services/auth');
  const { createDutyService } = require('../../lib/services/duty');
  const { createOpenApiService } = require('../../lib/services/openapi');

  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const cfg = { duty: { provisionSecret: 'test-key-0123456789abcdef' }, auth: { seed: {} } };
  const duty = createDutyService({ db, auth, config: cfg, hub: { apiCall: () => ({ ok: true }) } });
  await duty.seedDefaults();
  const openapi = createOpenApiService({ db, auth, duty, hub: {}, config: cfg });
  await openapi.upsertAccount({ account: 'GW-WIDGET', gateway: true });

  const issued = await openapi.issueTicket({ account: 'GW-WIDGET', flag: 'default', standby: true });
  assert.ok(issued.webUrl.startsWith('/widget.html?'), `webUrl 应指向专用页，实际 ${issued.webUrl}`);
  assert.match(issued.webUrl, /widget=1/);
  assert.match(issued.webUrl, /ticket=/);
  assert.ok(!/apiKey/i.test(issued.webUrl));
});

test('服务端返回专用页时替换模板变量并允许访问', async (t) => {
  const { port } = await start(t);
  const res = await fetch(`http://127.0.0.1:${port}/widget.html`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const body = await res.text();
  assert.ok(!body.includes('__V__'), '脚本版本号占位符应已替换');
  assert.ok(!body.includes('__APP_NAME__'), '应用名占位符应已替换');
  assert.match(body, /data-widget="call"/);
});
