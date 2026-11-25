'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createApp } = require('../../server');

let app;
let port;
let baseUrl;

before(async () => {
  // 纯信令集成测试：显式关闭鉴权，直接连 WS（鉴权流程由 auth-* / e2e 覆盖）
  app = createApp({ authEnabled: false });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  port = app.server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (app) await app.close();
});

class TestClient {
  constructor(ws) {
    this.ws = ws;
    this.inbox = [];
    this.cursor = 0;
    ws.on('message', (data) => this.inbox.push(JSON.parse(data.toString())));
  }
  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }
  async wait(type, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = this.inbox.findIndex((msg, i) => i >= this.cursor && msg.type === type);
      if (index >= 0) {
        this.cursor = index + 1;
        return this.inbox[index];
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`等待 ${type} 超时；已收到：${this.inbox.map((m) => m.type).join(', ')}`);
  }
  /** 等待某个终端上线（新建是 peer-joined，复用编号是 peer-resumed） */
  async waitPeer(id, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = this.inbox.findIndex(
        (msg, i) => i >= this.cursor && (msg.type === 'peer-joined' || msg.type === 'peer-resumed') && msg.id === id,
      );
      if (index >= 0) {
        this.cursor = index + 1;
        return this.inbox[index];
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`等待终端 ${id} 上线超时；已收到：${this.inbox.map((m) => m.type).join(', ')}`);
  }
  close() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }
}

async function connectClient(key = '') {
  const query = key ? `?k=${encodeURIComponent(key)}` : '';
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`);
  const client = new TestClient(ws); // 先挂监听，避免漏掉服务端立即下发的 welcome
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return client;
}

test('静态资源可访问，且阻止目录穿越', async () => {
  const html = await fetch(baseUrl + '/');
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /text\/html/);
  assert.match(await html.text(), /静雷聊天/);

  const script = await fetch(baseUrl + '/app.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);

  assert.equal((await fetch(baseUrl + '/missing.js')).status, 404);
  assert.equal((await fetch(baseUrl + '/..%2Fserver.js')).status, 403);
});

test('真实 WebSocket 服务：自动编号与在线列表', async () => {
  const a = await connectClient();
  const b = await connectClient();
  try {
    const welcomeA = await a.wait('welcome');
    const welcomeB = await b.wait('welcome');
    assert.match(welcomeA.id, /^\d{6}$/);
    assert.notEqual(welcomeA.id, welcomeB.id);
    // b 的在线列表里应包含 a
    assert.ok(welcomeB.peers.some((p) => p.id === welcomeA.id));
    // a 应收到 b 上线的通知（新建或复用编号）
    const peerEvent = await a.waitPeer(welcomeB.id);
    assert.equal(peerEvent.id, welcomeB.id);
  } finally {
    a.close();
    b.close();
  }
});

test('真实 WebSocket 服务：端到端信令交换与忙线处理', async () => {
  const a = await connectClient();
  const b = await connectClient();
  const c = await connectClient();
  try {
    const idA = (await a.wait('welcome')).id;
    const idB = (await b.wait('welcome')).id;
    const idC = (await c.wait('welcome')).id;
    await a.waitPeer(idB);
    await a.waitPeer(idC);
    await b.waitPeer(idC);

    a.send({ type: 'call', to: idB });
    const calling = await a.wait('calling');
    assert.equal(calling.type, 'calling');
    assert.equal(calling.to, idB);
    assert.equal(calling.toUserId, null);
    assert.equal(calling.targetAwake, true);
    assert.ok(calling.callId);
    const incoming = await b.wait('incoming');
    assert.equal(incoming.type, 'incoming');
    assert.equal(incoming.fromUserId, null);
    assert.equal(incoming.from, idA);
    assert.equal(incoming.video, false);
    assert.equal(incoming.callId, calling.callId);

    c.send({ type: 'call', to: idB });
    assert.deepEqual(await c.wait('busy'), { type: 'busy', from: idB });

    b.send({ type: 'accept', to: idA });
    const accepted = await a.wait('accepted');
    assert.equal(accepted.type, 'accepted');
    assert.equal(accepted.from, idB);
    assert.equal(accepted.fromUserId, null);

    const sdp = { type: 'offer', sdp: 'fake-sdp-offer' };
    a.send({ type: 'offer', to: idB, sdp });
    assert.deepEqual(await b.wait('offer'), { type: 'offer', from: idA, sdp });

    const answer = { type: 'answer', sdp: 'fake-sdp-answer' };
    b.send({ type: 'answer', to: idA, sdp: answer });
    assert.deepEqual(await a.wait('answer'), { type: 'answer', from: idB, sdp: answer });

    const candidate = { candidate: 'candidate:1' };
    b.send({ type: 'ice', to: idA, candidate });
    assert.deepEqual(await a.wait('ice'), { type: 'ice', from: idB, candidate });

    a.send({ type: 'hangup', to: idB });
    assert.deepEqual(await b.wait('hangup'), { type: 'hangup', from: idA, reason: 'hangup' });

    // 释放后可再次呼叫
    c.send({ type: 'call', to: idB });
    const secondCall = await c.wait('calling');
    assert.equal(secondCall.type, 'calling');
    assert.equal(secondCall.to, idB);
    assert.equal(secondCall.toUserId, null);
    assert.equal(secondCall.targetAwake, true);
    assert.ok(secondCall.callId);
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test('真实 WebSocket 服务：断线进入休眠而非离线，编号保留并可复用', async () => {
  const a = await connectClient('phone-1');
  const b = await connectClient('phone-2');
  try {
    const idA = (await a.wait('welcome')).id;
    const welcomeB = await b.wait('welcome');
    assert.ok(welcomeB.peers.some((p) => p.id === idA));

    a.close();
    const sleeping = await b.wait('peer-sleeping');
    assert.equal(sleeping.id, idA);
    // 关键断言：不应立刻判定为离线
    assert.equal(b.inbox.some((m) => m.type === 'peer-left' && m.id === idA), false);

    const a2 = await connectClient('phone-1');
    const welcome = await a2.wait('welcome');
    assert.equal(welcome.id, idA); // 同一终端重连，编号复用
    assert.equal(welcome.resumed, true);
    assert.equal((await b.wait('peer-resumed')).id, idA);
    a2.close();
  } finally {
    a.close();
    b.close();
  }
});

test('真实 WebSocket 服务：拒绝通话与断线清理', async () => {
  const a = await connectClient();
  const b = await connectClient();
  try {
    const idA = (await a.wait('welcome')).id;
    const idB = (await b.wait('welcome')).id;
    await a.waitPeer(idB);

    a.send({ type: 'call', to: idB });
    await b.wait('incoming');
    b.send({ type: 'reject', to: idA });
    assert.deepEqual(await a.wait('rejected'), { type: 'rejected', from: idB, reason: 'rejected' });

    a.send({ type: 'call', to: idB });
    await b.wait('incoming');
    a.close();
    assert.deepEqual(await b.wait('hangup'), { type: 'hangup', from: idA, reason: 'peer-left' });
  } finally {
    a.close();
    b.close();
  }
});

test('未知 WebSocket 路径被拒绝，服务仍可继续工作', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/wrong`);
  const error = await new Promise((resolve) => {
    ws.once('error', resolve);
    ws.once('open', () => resolve(new Error('不应连接成功')));
  });
  assert.ok(error);
  const client = await connectClient();
  try {
    assert.match((await client.wait('welcome')).id, /^\d{6}$/);
  } finally {
    client.close();
  }
});
