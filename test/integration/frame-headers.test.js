'use strict';

/**
 * 帧嵌入安全头（P29）
 * ------------------------------------------------------------------
 * 网关大屏用隐藏 iframe 承载通话组件（`/?ticket=...&widget=1`），父页面在网关
 * 自己的 origin（如 http://10.9.0.8:8081），属于跨源嵌入：
 *   - 默认必须只允许同源（CSP frame-ancestors 'self' + X-Frame-Options: SAMEORIGIN）
 *   - 配置 FRAME_ANCESTORS 后放开白名单，并去掉 X-Frame-Options（避免 SAMEORIGIN 盖掉白名单）
 */

const test = require('node:test');
const assert = require('node:assert/strict');

async function bootAndGetHeaders() {
  const { createApp } = require('../../server');
  const app = createApp({ authEnabled: false });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = app.server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/index.html`);
    assert.equal(res.status, 200);
    return {
      csp: res.headers.get('content-security-policy') || '',
      xfo: res.headers.get('x-frame-options'),
    };
  } finally {
    await app.close();
  }
}

function reloadServerModule() {
  delete require.cache[require.resolve('../../server')];
}

test('默认：仅允许同源嵌入（无白名单）', async () => {
  delete process.env.FRAME_ANCESTORS;
  reloadServerModule();
  const { csp, xfo } = await bootAndGetHeaders();
  assert.match(csp, /frame-ancestors 'self'/, 'CSP 应只允许同源');
  assert.doesNotMatch(csp, /frame-ancestors 'self' http/, 'CSP 不应含外部源');
  assert.equal(xfo, 'SAMEORIGIN', '默认必须下发 X-Frame-Options');
});

test('配置 FRAME_ANCESTORS：放开白名单并移除 X-Frame-Options', async (t) => {
  process.env.FRAME_ANCESTORS = 'http://10.9.0.8:8081 http://10.9.0.18:8081';
  t.after(() => { delete process.env.FRAME_ANCESTORS; });
  reloadServerModule();
  const { csp, xfo } = await bootAndGetHeaders();
  assert.match(csp, /frame-ancestors 'self' http:\/\/10\.9\.0\.8:8081 http:\/\/10\.9\.0\.18:8081/);
  assert.equal(xfo, null, '配置白名单后不能再发 SAMEORIGIN');
});

test('config 解析：FRAME_ANCESTORS 支持空格与逗号分隔', () => {
  process.env.FRAME_ANCESTORS = 'http://a:1,http://b:2  http://c:3';
  const { loadConfig } = require('../../lib/config');
  const cfg = loadConfig();
  delete process.env.FRAME_ANCESTORS;
  assert.deepEqual(cfg.server.frameAncestors, ['http://a:1', 'http://b:2', 'http://c:3']);
});

/**
 * 跨站 iframe 的会话必须走「分区 Cookie（CHIPS）」：
 * 普通 Cookie 是 SameSite=Lax，第三方上下文既不发也不存，网关 iframe 里会一直停在登录页。
 * 这里用真实 HTTP 走一遍 登记账号 → 取票据 → 兑换，断言 Set-Cookie 同时下发两枚。
 */
test('票据兑换：同时下发普通 Cookie 与分区 Cookie', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jinglei-chat-p29-'));
  process.env.DATA_DIR = dataDir;
  process.env.DUTY_PROVISION_SECRET = 'test-frame-key-0123456789abcdef';
  t.after(() => {
    delete process.env.DATA_DIR;
    delete process.env.DUTY_PROVISION_SECRET;
    // Windows 上 SQLite 文件可能仍被占用，清理失败不算测试失败
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  reloadServerModule();
  const { createApp } = require('../../server');
  const app = createApp({});
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  const key = process.env.DUTY_PROVISION_SECRET;
  t.after(() => app.close());

  const account = `P29-GW-${Date.now()}`;
  const reg = await fetch(`${base}/api/open/v1/account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ account, name: 'P29 测试网关', gateway: true }),
  });
  assert.equal(reg.status, 200, '账号登记应成功');

  // 按账号直呼不触发「坐席是否有人」的预检，这里只验证 Cookie 是否成对下发
  const target = `P29-AGT-${Date.now()}`;
  await fetch(`${base}/api/open/v1/account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ account: target, name: 'P29 测试坐席' }),
  });
  const tk = await fetch(`${base}/api/open/v1/ticket`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ account, callTarget: target }),
  });
  assert.equal(tk.status, 200);
  const { ticket } = await tk.json();
  assert.ok(ticket, '应返回票据');

  const ex = await fetch(`${base}/api/duty/gateway/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  assert.equal(ex.status, 200);
  const exBody = await ex.json();
  assert.ok(exBody.session, '兑换接口必须返回 session 令牌（跨站 iframe 用请求头/WS 参数鉴权）');
  assert.ok(exBody.user?.id, '兑换接口应返回用户信息');

  // 用令牌代替 Cookie：/api/me 应能识别
  const me = await fetch(`${base}/api/me`, { headers: { 'x-session-token': exBody.session } });
  assert.equal(me.status, 200, 'x-session-token 头应可作为会话凭证');
  const meBody = await me.json();
  assert.equal(meBody.user?.phone || meBody.user?.id, exBody.user.phone || exBody.user.id);

  const setCookie = ex.headers.getSetCookie ? ex.headers.getSetCookie() : [ex.headers.get('set-cookie') || ''];
  const joined = setCookie.join(' | ');
  assert.match(joined, /session=/, '应下发 session');
  assert.match(joined, /SameSite=Lax/, '应保留普通 Cookie');
  assert.match(joined, /SameSite=None/, '应有跨站 Cookie');
  assert.match(joined, /Partitioned/, '跨站 Cookie 必须是分区 Cookie（CHIPS）');
});
