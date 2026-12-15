'use strict';

/**
 * 工单 #5：入站 MCP「产品化」的真实使用场景端到端验收（§2.1c / §P8.1）。
 *
 * 场景定义（本次确定的真实使用场景）：
 *   外部 AI 客户端（WorkBuddy 等）经 Streamable HTTP MCP 以真人身份登录，
 *   读取通讯录/会话，向指定好友发一条带唯一标记的消息，并在**收发两端**
 *   各自读回历史确认这条消息真正落库送达——不是只测 initialize/tools-list 握手。
 *
 * 为什么这样测：旧验收只做到握手（见 HANDBOOK 13.12），握手绿不代表业务可用
 * （§2.2/§2.6）；本用例逐层走到真实 WS 收发 + MySQL 落库，且用双端读回避免
 * 「接口 200 但没送达」的假绿。
 *
 * 运行：node --test test/acceptance/mcp-e2e-deployed.test.js
 * 环境变量（§2.11，禁止写死正式口令）：
 *   MCP_BASE          默认 https://trimdata.cn:2006/jinglei-mcp
 *   TEST_USER/TEST_PASSWORD       发信方体验账号（兜底 19900000001 / Jinglei@2026）
 *   TEST_USER_B/TEST_PASSWORD_B   收信方体验账号（兜底 19900000002 / Jinglei@2026）
 *   MCP_E2E_ATTEMPTS  单步网络重试次数（默认 3，抗公网瞬时抖动）
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = (process.env.MCP_BASE || 'https://trimdata.cn:2006/jinglei-mcp').replace(/\/+$/, '');
const USER_A = process.env.TEST_USER || '19900000001';
const PASS_A = process.env.TEST_PASSWORD || 'Jinglei@2026';
const USER_B = process.env.TEST_USER_B || '19900000002';
const PASS_B = process.env.TEST_PASSWORD_B || 'Jinglei@2026';
const ATTEMPTS = Math.max(1, Number(process.env.MCP_E2E_ATTEMPTS) || 3);

let seq = 0;
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 单次 JSON-RPC；返回 { status, sessionId, body }。 */
async function rpcOnce(sessionId, method, params = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { parseError: text.slice(0, 200) }; }
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), body };
}

/** 公网偶发 ConnectTimeout，重试仅针对网络层错误，业务错误不重试。 */
async function rpc(sessionId, method, params = {}) {
  let last;
  for (let i = 0; i < ATTEMPTS; i++) {
    try { return await rpcOnce(sessionId, method, params); }
    catch (err) {
      last = err;
      const transient = /fetch failed|timeout|ECONNRESET|UND_ERR/i.test(err?.message || '');
      if (!transient || i === ATTEMPTS - 1) throw err;
      await sleep(400 * (i + 1));
    }
  }
  throw last;
}

async function call(session, name, args = {}) {
  const r = await rpc(session, 'tools/call', { name, arguments: args });
  assert.equal(r.status, 200, `${name} HTTP 状态应为 200`);
  assert.ok(!r.body?.error, `${name} 不应返回 JSON-RPC error：${JSON.stringify(r.body?.error)}`);
  const node = r.body?.result;
  assert.ok(node, `${name} 缺少 result`);
  const text = node.content?.[0]?.text;
  assert.ok(text, `${name} 缺少 content[0].text`);
  return { isError: node.isError === true, data: JSON.parse(text) };
}

async function session(account, password) {
  const init = await rpc(null, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'workth-mcp-e2e', version: '1.0' },
  });
  assert.equal(init.status, 200, 'MCP initialize 应返回 200');
  assert.ok(init.sessionId, 'MCP initialize 应下发 Mcp-Session-Id');
  assert.equal(init.body?.result?.serverInfo?.name, 'jinglei-chat-mcp');
  const sid = init.sessionId;
  const login = await call(sid, 'jinglei_login', { account, password });
  assert.equal(login.isError, false, `登录 ${account} 失败：${JSON.stringify(login.data)}`);
  assert.equal(login.data.authenticated, true);
  assert.ok(login.data.user?.id > 0, '登录后应拿到真实 userId');
  return { sid, user: login.data.user };
}

test('MCP 部署验收：initialize + tools/list 暴露完整业务工具集', async () => {
  const init = await rpc(null, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'workth-mcp-e2e', version: '1.0' },
  });
  assert.equal(init.status, 200);
  const listed = await rpc(init.sessionId, 'tools/list');
  const names = listed.body?.result?.tools?.map((t) => t.name) || [];
  const required = [
    'jinglei_login', 'jinglei_auth_start', 'jinglei_auth_status', 'jinglei_logout',
    'jinglei_list_conversations', 'jinglei_get_history', 'jinglei_send_message',
    'jinglei_send_image', 'jinglei_send_file', 'jinglei_list_contacts',
    'jinglei_search_contacts', 'jinglei_list_groups', 'jinglei_send_group_message',
    'jinglei_list_pending_approvals', 'jinglei_approve_action',
  ];
  for (const name of required) assert.ok(names.includes(name), `tools/list 缺少 ${name}`);
});

test('MCP 部署验收：真实场景——读通讯录/会话、发消息、收发双端读回确认送达', { timeout: 180000 }, async () => {
  const a = await session(USER_A, PASS_A);
  const b = await session(USER_B, PASS_B);

  // 认证态：jinglei_auth_status 必须回真人 id（不是 401/空壳）
  const statusA = await call(a.sid, 'jinglei_auth_status', {});
  assert.equal(statusA.data.authenticated, true);
  assert.equal(statusA.data.user.id, a.user.id);
  const statusB = await call(b.sid, 'jinglei_auth_status', {});
  assert.equal(statusB.data.user.id, b.user.id, '两端必须是独立 MCP 会话，不能串号');

  // 通讯录：能读到收信方
  const contacts = await call(a.sid, 'jinglei_list_contacts', {});
  assert.equal(contacts.isError, false);
  assert.ok(Array.isArray(contacts.data.friends));
  const peer = contacts.data.friends.find((f) => f.id === b.user.id);
  assert.ok(peer, `A 的通讯录应能读到收信方 id=${b.user.id}`);

  // 会话列表：WS 真实拉取
  const convs = await call(a.sid, 'jinglei_list_conversations', {});
  assert.equal(convs.isError, false);
  assert.ok(Array.isArray(convs.data.conversations));

  // 发消息：带唯一标记，便于双端精确定位
  const marker = `[MCP-E2E ${new Date().toISOString()} ${Math.random().toString(36).slice(2, 8)}]`;
  const sent = await call(a.sid, 'jinglei_send_message', {
    toUserId: b.user.id, text: `${marker} 工单#5 端到端验证`,
  });
  assert.equal(sent.isError, false, `发消息失败：${JSON.stringify(sent.data)}`);
  assert.equal(sent.data.ok, true);
  assert.equal(sent.data.toUserId, b.user.id);
  const msgId = sent.data.message?.id;
  const clientMid = sent.data.message?.clientMid;
  assert.ok(msgId > 0, '服务端应返回落库后的 message.id');
  assert.ok(clientMid, '服务端应回 clientMid（去重键）');

  // 发信端读回：按 clientMid 精确定位（避免只比文本尾部）
  const histA = await call(a.sid, 'jinglei_get_history', { peerId: b.user.id, limit: 10 });
  assert.equal(histA.isError, false);
  const hitA = (histA.data.messages || []).find((m) => m.clientMid === clientMid);
  assert.ok(hitA, `发信端历史应有 clientMid=${clientMid} 的消息`);
  assert.equal(hitA.content.includes(marker), true);
  assert.equal(hitA.senderId, a.user.id);

  // 收信端读回：换一个 MCP 会话以 B 身份拉与 A 的历史，确认真正送达
  const histB = await call(b.sid, 'jinglei_get_history', { peerId: a.user.id, limit: 10 });
  assert.equal(histB.isError, false);
  const hitB = (histB.data.messages || []).find((m) => m.id === msgId || m.clientMid === clientMid);
  assert.ok(hitB, `收信端历史应按 id=${msgId}/clientMid=${clientMid} 找到同一条消息（真送达）`);
  assert.equal(hitB.content.includes(marker), true);
  assert.equal(hitB.senderId, a.user.id);

  // 其余只读工具冒烟：证明暴露的工具不是空壳
  const search = await call(a.sid, 'jinglei_search_contacts', { q: '体验' });
  assert.equal(search.isError, false);
  assert.ok(Array.isArray(search.data.users));
  const groups = await call(a.sid, 'jinglei_list_groups', {});
  assert.equal(groups.isError, false);
  assert.ok(Array.isArray(groups.data.groups));
  const approvals = await call(a.sid, 'jinglei_list_pending_approvals', {});
  assert.equal(approvals.isError, false);
  assert.ok(Array.isArray(approvals.data.approvals));
});
