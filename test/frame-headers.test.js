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
  const { createApp } = require('../server');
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
  delete require.cache[require.resolve('../server')];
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
  const { loadConfig } = require('../lib/config');
  const cfg = loadConfig();
  delete process.env.FRAME_ANCESTORS;
  assert.deepEqual(cfg.server.frameAncestors, ['http://a:1', 'http://b:2', 'http://c:3']);
});
