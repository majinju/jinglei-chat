'use strict';

/**
 * 客服对接协议测试（服务层）
 * ------------------------------------------------------------------
 * 只验证三件事，都是线上真实踩过的坑：
 * 1) 签票前必须预检：没人能接就当场失败，不能让呼叫方停在「呼叫中」；
 * 2) 接入密钥不能用来登录任意账号（尤其管理员）；
 * 3) 界面与代码里不再有「直连 / 中转 / 托管」这类模式概念——只有一份协议。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount,
} = require('../lib/db');
const { createAuthService } = require('../lib/services/auth');
const { createDutyService } = require('../lib/services/duty');
const { createOpenApiService } = require('../lib/services/openapi');

const KEY = 'test-open-api-key-0123456789abcdef';
const root = path.join(__dirname, '..');

function onlineClient() {
  return { socket: { send() {}, readyState: 1 }, state: 'idle', awake: true, roomId: null };
}

async function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const clients = new Map();
  const hub = {
    findAllClientsByUserId: (u) => clients.get(Number(u)) || [],
    apiCall: () => ({ ok: true, callId: 'call-1' }),
  };
  const config = { duty: { provisionSecret: KEY }, auth: { seed: {} } };
  const duty = createDutyService({ db, auth, config, hub });
  await duty.seedDefaults();
  const openapi = createOpenApiService({ db, auth, duty, hub, config });
  return { db, auth, duty, openapi, hub, clients };
}

test('换票：没人在岗时当场失败，且不落地票据', async (t) => {
  const { openapi, duty, db } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-1', gateway: true });
  await duty.setMyDuty(1, { unit: 'default', onDuty: true }); // 在岗但不在线
  const before = await db.prepare('SELECT COUNT(*) AS c FROM duty_tickets').get();
  await assert.rejects(
    () => openapi.issueTicket({ account: 'GW-1', flag: 'default' }),
    (e) => e.code === 'NO_ONLINE_AGENT' && /不在线|没有人在岗/.test(e.message),
  );
  const after = await db.prepare('SELECT COUNT(*) AS c FROM duty_tickets').get();
  assert.equal(after.c, before.c, '预检失败不能留下票据');
});

test('换票：有人在岗在线才发 webUrl', async (t) => {
  const { openapi, clients } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-2', gateway: true });
  clients.set(1, [onlineClient()]);
  const res = await openapi.issueTicket({ account: 'GW-2', flag: 'default' });
  assert.match(res.ticket, /^[a-f0-9]{48}$/);
  assert.ok(res.webUrl.includes('ticket='));
  assert.ok(res.webUrl.includes('autocall=default'));
  assert.ok(!/apiKey/i.test(res.webUrl), 'webUrl 不得携带密钥');
});

test('换票：接入密钥不能用来登录管理员或真人账号', async (t) => {
  const { openapi, clients } = await setup(t);
  clients.set(1, [onlineClient()]);
  await assert.rejects(
    () => openapi.issueTicket({ account: '13800000000', flag: 'default' }),
    (e) => e.code === 'FORBIDDEN_ACCOUNT',
  );
  // 真人账号（非设备）同样不行，除非运维显式放开 OPEN_TICKET_ANY_ACCOUNT
  await openapi.upsertAccount({ account: 'HUMAN-1', name: '真人' });
  await assert.rejects(
    () => openapi.issueTicket({ account: 'HUMAN-1', flag: 'default' }),
    (e) => e.code === 'FORBIDDEN_ACCOUNT',
  );
});

test('按标志呼叫：路由到坐席并交给信令层', async (t) => {
  const { openapi, duty, hub, clients } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-3', gateway: true });
  await duty.addAgent({ unit: 'default', seat: 'default', userId: 1 });
  clients.set(1, [onlineClient()]);
  let captured = null;
  hub.apiCall = (from, targets, opts) => {
    captured = { from, count: targets.length, opts };
    return { ok: true, callId: 'call-xyz' };
  };
  const res = await openapi.call({ from: 'GW-3', flag: 'default' });
  assert.equal(res.ok, true);
  assert.equal(res.callId, 'call-xyz');
  assert.equal(captured.count, 1);
  assert.equal(captured.opts.meta.viaOpenApi, true);
  assert.equal(captured.opts.meta.target.group, 'default');
});

test('按标志呼叫：无人可接时明确报错，不返回假成功', async (t) => {
  const { openapi, clients } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-4', gateway: true });
  clients.set(1, []);
  await assert.rejects(
    () => openapi.call({ from: 'GW-4', flag: 'default' }),
    (e) => e.code === 'NO_ONLINE_AGENT',
  );
});

test('协议收口：界面与代码里不再有「模式」概念', () => {
  const openapiHtml = fs.readFileSync(path.join(root, 'public/openapi.html'), 'utf8');
  const openapiJs = fs.readFileSync(path.join(root, 'public/openapi-ui.js'), 'utf8');
  const dutyHtml = fs.readFileSync(path.join(root, 'public/duty.html'), 'utf8');
  const dutyJs = fs.readFileSync(path.join(root, 'public/duty-ui.js'), 'utf8');
  const openapiSrc = fs.readFileSync(path.join(root, 'lib/services/openapi.js'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(root, 'lib/services/api.js'), 'utf8');

  // 没有 hosted/relay/direct 注册表，也没有私有协议
  for (const bad of ['cs-direct', 'CS_MODE', 'CS_ENDPOINT', 'x-cs-key', 'open_services', 'call-service', 'direct-profile']) {
    assert.ok(!openapiHtml.includes(bad), `规范页不应出现 ${bad}`);
    assert.ok(!openapiJs.includes(bad), `规范页脚本不应出现 ${bad}`);
    assert.ok(!openapiSrc.includes(bad), `openapi 服务不应出现 ${bad}`);
    assert.ok(!apiSrc.includes(bad), `api 路由不应出现 ${bad}`);
  }
  assert.ok(openapiHtml.includes('/api/open/v1/ticket'), '规范页必须写清唯一入口');
  assert.ok(openapiHtml.includes('409'), '规范页要说明无可接听时的 409');
  assert.ok(openapiHtml.includes('frame-ancestors'), '规范页要说明嵌入要求');

  // 三层命名
  for (const word of ['服务单位', '坐席', '客服人员']) {
    assert.ok(openapiHtml.includes(word), `规范页应出现「${word}」`);
    assert.ok(dutyHtml.includes(word), `配置页应出现「${word}」`);
  }
  // 配置页拆成四个页签，列表走分页接口（上万服务单位不能一次拉全量）
  for (const pane of ['mine', 'units', 'seats', 'devices']) {
    assert.ok(dutyHtml.includes(`data-pane="${pane}"`), `缺少页签 ${pane}`);
  }
  for (const ep of ['/api/duty/units', '/api/duty/agents', '/api/duty/devices', '/api/duty/callable']) {
    assert.ok(dutyJs.includes(ep), `配置页应调用 ${ep}`);
  }
  assert.ok(dutyJs.includes('pages'), '列表必须分页');

  // SQL 方言红线：LIKE 的转义符不能是反斜杠。
  // MySQL 字符串里 '\' 会被当成转义起始符，`ESCAPE '\\'` 直接语法错误——
  // 本地 SQLite 能跑通，生产 MySQL 全是 400，只能靠这条断言守住。
  const dutySrc = fs.readFileSync(path.join(root, 'lib/services/duty.js'), 'utf8');
  assert(!dutySrc.includes("ESCAPE '\\'"), "LIKE 转义符必须用 '!' 而不是反斜杠（MySQL 会语法错误）");
  assert(dutySrc.includes("ESCAPE '!'"), 'LIKE 转义符统一用 !');

  // 三层只是本平台实现，不是协议门槛；反叫范围是坐席不是单位
  assert.ok(openapiHtml.includes('不是协议的要求'), '规范页必须说明三层不是协议强制');
  assert.ok(!openapiHtml.includes('所属单位的网关'), '规范页不能再说「所属单位的网关」（应是坐席绑定）');
  assert.ok(openapiHtml.includes('绑在我的某个坐席上'), '反叫范围要写成坐席级');
  assert.ok(openapiHtml.includes('仅管理员可见'), '规范页要标明可见范围');
});

test('反向呼叫：呼叫方自身不在线时给出「打开工作台」的明确指引，不混成「网关忙」', () => {
  const apiSrc = fs.readFileSync(path.join(root, 'lib/services/api.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(root, 'public/duty-ui.js'), 'utf8');

  // 三种失败原因必须分开：自己没开工作台 / 网关不在线 / 网关忙
  assert.ok(apiSrc.includes("result.code === 'CALLER_OFFLINE'"), '必须区分呼叫方离线');
  assert.ok(apiSrc.includes("result.code === 'TARGET_OFFLINE'"), '必须区分被叫离线');
  assert.ok(/工作台不在线/.test(apiSrc), '提示要指出是坐席自己的工作台没开');
  assert.ok(uiSrc.includes("err.code === 'CALLER_OFFLINE'"), '界面要能识别该错误码');
  assert.ok(uiSrc.includes("text: '打开工作台'"), '界面要给出打开工作台的入口');
  assert.ok(uiSrc.includes('通话在客服工作台中进行'), '要说明通话发生在工作台，不在配置页');
  // 先校验呼叫方自己，再校验网关：否则「自己没开工作台」会被「网关离线」掩盖
  assert.ok(
    apiSrc.indexOf('hub.callerClients(userId)') < apiSrc.indexOf('scope.target.id'),
    '反向呼叫必须先判断呼叫方有没有在线终端',
  );
});
