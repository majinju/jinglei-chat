'use strict';

/**
 * postMessage 来源守卫测试
 * ------------------------------------------------------------------
 * 覆盖两层：
 * 1. 服务端：签票时声明的 parentOrigin 归一化落库，兑换时与 FRAME_ANCESTORS 合并下发；
 * 2. 浏览器：只接受「自己的父窗口 + 可信 origin」，出站目标永不为 '*'。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeOrigin, originsOf, joinOrigins } = require('../../lib/origins');
const { createDb, migrate, closeDb, seedAdmin, seedSystemAccount } = require('../../lib/db');
const { createAuthService } = require('../../lib/services/auth');
const { createDutyService } = require('../../lib/services/duty');

test('origin 归一化：拒绝通配符、路径、用户信息与非 http(s) 协议', () => {
  assert.equal(normalizeOrigin('  https://gw.example:8080/  '), 'https://gw.example:8080');
  for (const bad of ['*', 'null', 'https://gw.example/path', 'https://u:p@gw.example',
    'ftp://gw.example', 'javascript:alert(1)', '//gw.example', '']) {
    assert.equal(normalizeOrigin(bad), '', `应拒绝：${bad}`);
  }
  assert.deepEqual(originsOf('https://a.example, https://b.example https://a.example'),
    ['https://a.example', 'https://b.example']);
  assert.equal(joinOrigins(['https://a.example', 'bad']), 'https://a.example');
});

test('浏览器守卫：只接受可信父窗口，出站目标不使用通配符', () => {
  const code = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'core', 'util.js'), 'utf8');
  const parent = { id: 'gateway-parent' };
  const sandbox = { window: { location: { origin: 'https://app.example' }, parent }, URL };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const util = sandbox.window.jingleiChatUtil;
  assert.ok(util?.isTrustedParent && util?.parentMessageTargets);

  sandbox.window.__widgetParentOrigins = ['https://gw.example:8080'];
  assert.equal(util.isTrustedParent({ source: parent, origin: 'https://gw.example:8080' }), true);
  assert.equal(util.isTrustedParent({ source: parent, origin: 'https://app.example' }), true, '同源父窗口允许');
  assert.equal(util.isTrustedParent({ source: parent, origin: 'https://evil.example' }), false);
  assert.equal(util.isTrustedParent({ source: { id: 'other' }, origin: 'https://gw.example:8080' }), false);
  assert.equal(util.isTrustedParent({ source: parent, origin: 'null' }), false);
  assert.equal(util.isTrustedParent(null), false);

  const targets = util.parentMessageTargets();
  assert.deepEqual([...targets].sort(), ['https://app.example', 'https://gw.example:8080'].sort());
  assert.ok(!targets.includes('*'), "targetOrigin 不能是 '*'");

  // 未绑定任何集成方时：只回本站，跨源父窗口的命令被拒绝
  sandbox.window.__widgetParentOrigins = [];
  assert.equal(util.isTrustedParent({ source: parent, origin: 'https://gw.example:8080' }), false);
  assert.deepEqual([...util.parentMessageTargets()], ['https://app.example']);
});

test('票据：parentOrigin 与全局白名单在兑换时合并下发，非法声明被忽略', async (t) => {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  await seedAdmin(db, {
    phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#',
  });
  await seedSystemAccount(db, {});
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const clients = new Map();
  const hub = {
    findAllClientsByUserId: (uid) => clients.get(Number(uid)) || [],
    sendToClient: () => {},
    clients,
  };
  const config = {
    duty: { provisionSecret: 'test-token', gatewayPassword: '' },
    auth: { seed: { phone: '13800000000', email: 'admin@example.com' } },
    server: { frameAncestors: ['https://global.example'] },
  };
  const duty = createDutyService({ db, auth, config, hub });
  await duty.seedDefaults();
  await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  clients.set(1, [{ socket: { send() {}, readyState: 1 }, id: 'agent', state: 'idle', awake: true, roomId: null }]);

  const ticket = await duty.issueTicket({
    account: 'GW001', token: 'test-token', flag: 'default',
    parentOrigin: 'https://gw.example:8080/',
  });
  const exchanged = await duty.exchangeTicket(ticket.ticket);
  assert.deepEqual([...exchanged.parentOrigins].sort(),
    ['https://global.example', 'https://gw.example:8080'].sort());

  const badTicket = await duty.issueTicket({
    account: 'GW001', token: 'test-token', flag: 'default',
    parentOrigin: '* https://gw.example:8080/evil',
  });
  const badExchange = await duty.exchangeTicket(badTicket.ticket);
  assert.deepEqual(badExchange.parentOrigins, ['https://global.example']);
});
