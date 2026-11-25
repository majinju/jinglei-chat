'use strict';

/**
 * 服务端权威入会校验（checkRoomAccess）回归测试
 * ------------------------------------------------------------------
 * 背景：前端 meeting-check 曾在超时/异常时 fail-open 放行，而 signaling 的
 * room-join 不复核密码，导致加密会议可被绕过。本测试确保注入 checkRoomAccess 后：
 *  - 校验拒绝时不产生 room-joined，并下发 room-join-denied；
 *  - 校验通过时正常入会；
 *  - 钩子抛错时安全拒绝。
 * 这些是单元测试（自测信号），UI/真机验收见 docs/REVIEW-2026-11.md。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { SignalingHub } = require('../../lib/signaling');

class FakeSocket {
  constructor() { this.messages = []; this.readyState = 1; }
  send(raw) { this.messages.push(JSON.parse(raw)); }
  last(type) { return [...this.messages].reverse().find((m) => m.type === type); }
  types() { return this.messages.map((m) => m.type); }
}

function client(hub) {
  const socket = new FakeSocket();
  hub.attach(socket);
  return socket;
}

/** 等待异步 room-join 处理完成（Promise.resolve(...).catch 的微任务） */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('注入 checkRoomAccess 拒绝时：不下发 room-joined，下发 room-join-denied', async () => {
  const hub = new SignalingHub({
    checkRoomAccess: async () => ({ ok: false, reason: '会议密码错误' }),
  });
  const a = client(hub);
  hub.handle(a, JSON.stringify({ type: 'room-join', roomId: 'ABC123', mode: 'mesh' }));
  await tick();
  assert.equal(a.last('room-joined'), undefined);
  const denied = a.last('room-join-denied');
  assert.ok(denied, '应收到 room-join-denied');
  assert.equal(denied.roomId, 'ABC123');
  assert.equal(denied.reason, '会议密码错误');
  assert.equal(hub.rooms.has('ABC123'), false, '拒绝时不应创建房间');
});

test('checkRoomAccess 要求密码时：denied 携带 needPassword', async () => {
  const hub = new SignalingHub({
    checkRoomAccess: async () => ({ ok: false, needPassword: true, reason: '该会议设置了密码，请输入会议密码' }),
  });
  const a = client(hub);
  hub.handle(a, JSON.stringify({ type: 'room-join', roomId: 'SECRET1', mode: 'mesh' }));
  await tick();
  const denied = a.last('room-join-denied');
  assert.equal(denied.needPassword, true);
  assert.equal(a.last('room-joined'), undefined);
});

test('checkRoomAccess 通过时：正常入会', async () => {
  const hub = new SignalingHub({ checkRoomAccess: async () => ({ ok: true }) });
  const a = client(hub);
  hub.handle(a, JSON.stringify({ type: 'room-join', roomId: 'OPEN123', mode: 'mesh' }));
  await tick();
  const joined = a.last('room-joined');
  assert.ok(joined, '应收到 room-joined');
  assert.equal(joined.roomId, 'OPEN123');
  assert.equal(hub.rooms.has('OPEN123'), true);
});

test('checkRoomAccess 抛错时：安全拒绝，不创建房间', async () => {
  const hub = new SignalingHub({
    checkRoomAccess: async () => { throw new Error('数据库异常'); },
  });
  const a = client(hub);
  hub.handle(a, JSON.stringify({ type: 'room-join', roomId: 'ERR1234', mode: 'mesh' }));
  await tick();
  assert.equal(a.last('room-joined'), undefined);
  assert.equal(hub.rooms.has('ERR1234'), false);
  assert.ok(a.types().includes('error'), '抛错应下发 error');
});

test('未注入 checkRoomAccess 时：保持原有放行行为（独立用法兼容）', async () => {
  const hub = new SignalingHub();
  const a = client(hub);
  hub.handle(a, JSON.stringify({ type: 'room-join', roomId: 'NORMAL1', mode: 'mesh' }));
  await tick();
  assert.ok(a.last('room-joined'), '未注入钩子时应正常入会');
});
