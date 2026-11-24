'use strict';

/**
 * P29：统一第三方对接规范测试
 * - 服务注册表 CRUD（hosted/relay/direct）
 * - 按服务模式路由呼叫
 * - 页面资源与文案（客服 / 第三方对接）静态约束
 * - 手机端 apps 导航主区域判据
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount,
} = require('../lib/db');
const { createAuthService } = require('../lib/services/auth');
const { createDutyService } = require('../lib/services/duty');
const { createOpenApiService } = require('../lib/services/openapi');

const KEY = 'test-service-api-key-0123456789abcdef';

async function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const hub = { findAllClientsByUserId: () => [], apiCall: () => ({ ok: true, callId: 'c1' }) };
  const duty = createDutyService({ db, auth, config: { duty: { provisionSecret: KEY }, auth: { seed: {} } }, hub });
  await duty.seedDefaults();
  const openapi = createOpenApiService({ db, auth, duty, hub, config: { duty: { provisionSecret: KEY }, auth: { seed: {} } } });
  return { db, auth, duty, openapi, hub };
}

test('服务注册表：默认 duty 服务 + CRUD + 参数校验', async (t) => {
  const { openapi } = await setup(t);
  let list = await openapi.listServices();
  assert.ok(list.find((s) => s.serviceKey === 'duty' && s.mode === 'hosted'), '默认托管服务存在');

  const created = await openapi.saveService({
    serviceKey: 'fire-alarm', name: '火警值守', mode: 'relay', endpoint: 'https://partner.example/cs',
  });
  assert.equal(created.serviceKey, 'fire-alarm');
  assert.equal(created.mode, 'relay');
  assert.equal(created.hasCallbackToken, false);
  list = await openapi.listServices();
  assert.equal(list.length, 2);

  // 更新 + 令牌保留（留空不覆盖）
  await openapi.saveService({ serviceKey: 'fire-alarm', mode: 'direct', endpoint: 'https://x.example', callbackToken: 'sec' });
  let one = await openapi.getService('fire-alarm');
  assert.equal(one.mode, 'direct');
  assert.equal(one.hasCallbackToken, true);
  await openapi.saveService({ serviceKey: 'fire-alarm', mode: 'direct', endpoint: 'https://y.example' });
  one = await openapi.getService('fire-alarm');
  assert.equal(one.hasCallbackToken, true, '空 callbackToken 不覆盖已有令牌');

  await assert.rejects(() => openapi.saveService({ serviceKey: 'bad mode', mode: 'relay', endpoint: 'https://x' }), (e) => e.code === 'BAD_SERVICE');
  await assert.rejects(() => openapi.saveService({ serviceKey: 'svc2', mode: 'weird', endpoint: 'https://x' }), (e) => e.code === 'BAD_MODE');
  await assert.rejects(() => openapi.saveService({ serviceKey: 'svc3', mode: 'relay' }), (e) => e.code === 'NO_ENDPOINT');
  await assert.rejects(() => openapi.saveService({ serviceKey: 'svc4', mode: 'relay', endpoint: 'ftp://x' }), (e) => e.code === 'BAD_ENDPOINT');

  await assert.rejects(() => openapi.removeService('duty'), (e) => e.code === 'DEFAULT_SERVICE');
  await openapi.removeService('fire-alarm');
  assert.equal(await openapi.getService('fire-alarm'), null);
});

test('call-service：hosted 模式走平台坐席路由', async (t) => {
  const { openapi, hub } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-H', gateway: true });
  let captured = null;
  hub.apiCall = (from, targets, opts) => { captured = { from, opts }; return { ok: true, callId: 'c-host' }; };
  hub.findAllClientsByUserId = () => [{ socket: {}, state: 'idle', awake: true, roomId: null }];
  const res = await openapi.callService({ from: 'GW-H', serviceKey: 'duty' });
  assert.equal(res.mode, 'hosted');
  assert.equal(res.callId, 'c-host');
  assert.equal(captured.opts.meta.viaOpenApi, true);
});

test('call-service：direct 模式返回 endpoint 与握手信息，平台不呼叫', async (t) => {
  const { openapi, hub } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-D', gateway: true });
  await openapi.saveService({ serviceKey: 'direct-svc', mode: 'direct', endpoint: 'https://partner.example/direct' });
  let called = false;
  hub.apiCall = () => { called = true; return { ok: true, callId: 'x' }; };
  const res = await openapi.callService({ from: 'GW-D', serviceKey: 'direct-svc' });
  assert.equal(res.mode, 'direct');
  assert.equal(res.endpoint, 'https://partner.example/direct');
  assert.ok(res.handshake.ticket);
  assert.equal(called, false, '直连模式平台不参与呼叫');
});

test('call-service：relay 模式推 webhook 并回落 webUrl', async (t) => {
  const { openapi } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-R', gateway: true });
  let received = null;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received = { url: req.url, body: JSON.parse(body || '{}') };
      res.writeHead(200); res.end('ok');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  t.after(() => new Promise((r) => srv.close(r)));
  await openapi.saveService({ serviceKey: 'relay-svc', mode: 'relay', endpoint: `http://127.0.0.1:${port}/cs` });
  const res = await openapi.callService({ from: 'GW-R', serviceKey: 'relay-svc', callerName: '网关R' });
  assert.equal(res.mode, 'relay');
  assert.equal(res.webhookDelivered, true);
  assert.ok(res.webUrl.includes('ticket='));
  assert.ok(received, '服务方应收到 webhook');
  assert.equal(received.body.event, 'call.incoming');
  assert.equal(received.body.serviceKey, 'relay-svc');
  assert.equal(received.body.from, 'GW-R');
  assert.ok(received.body.ticket);
});

test('P29 静态约束：客服文案 / 第三方对接页 / 手机端 apps 判据 / 网关无弹窗', async () => {
  const root = path.resolve(__dirname, '..');
  const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert(index.includes('第三方对接'), '应用菜单含第三方对接入口');
  assert(index.includes('appOpenapi'), '第三方对接按钮存在');
  assert(index.includes('>客服<'), '一级二级菜单文案为客服');
  const dutyHtml = fs.readFileSync(path.join(root, 'public/duty.html'), 'utf8');
  assert(dutyHtml.includes('客服中心'), '客服页面标题');
  assert(!dutyHtml.includes('值守中心'), '客服页面不含值守中心文案');

  const openapiHtml = fs.readFileSync(path.join(root, 'public/openapi.html'), 'utf8');
  for (const kw of ['如何申请接入', '托管', '中转', '直连', '/api/open/v1/call-service', 'x-api-key']) {
    assert(openapiHtml.includes(kw), `对接页应说明 ${kw}`);
  }

  const appJs = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  assert(appJs.includes("nav === 'apps'"), '手机端 _syncMobileMain 必须含 apps 导航');
  assert(appJs.includes('_reportWidgetState'), '内嵌呼叫状态回报存在');
  assert(appJs.includes('cs-call-state'), '状态消息类型正确');

  const gatewayAlarm = fs.readFileSync(path.resolve(root, '../mygateway/public/alarm.js'), 'utf8');
  assert(gatewayAlarm.includes('cs-call-state'), '网关接收状态回报');
  assert(gatewayAlarm.includes('in-call'), '网关有通话中状态');
});
