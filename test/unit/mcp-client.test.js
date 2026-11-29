'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');

const { createMcpClient } = require('../../lib/agent/mcp-client');
const { createToolRegistry, ToolDeniedError } = require('../../lib/agent/tools');

const ROOT = path.join(__dirname, '..', '..');

// 可注入的假 spawn：模拟换行分隔 JSON-RPC 的 stdout、日志 stderr。
function makeFakeSpawn(handler) {
  const fakeSpawn = function fakeSpawn(command, args, opts) {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.writes = [];
    child.signals = [];
    child.kill = (signal) => {
      child.signals.push(signal);
      if (signal === 'SIGTERM') {
        setImmediate(() => child.emit('exit', null, 'SIGTERM'));
      }
      return true;
    };
    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        child.writes.push(msg);
        if (handler) handler(msg, child);
      }
    });
    fakeSpawn.lastChild = child;
    fakeSpawn.lastCall = { command, args, opts };
    return child;
  };
  return fakeSpawn;
}

function send(child, obj) {
  child.stdout.write(JSON.stringify(obj) + '\n');
}

function log(child, text) {
  child.stderr.write(text + '\n');
}

const SERVER_INFO = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  serverInfo: { name: 'mqtt-mcp', version: '1.0.0' },
};
const TOOLS = [
  { name: 'mqtt_send', description: '发送 MQTT 消息', inputSchema: { type: 'object', properties: { template: { type: 'string' } } } },
  { name: 'mqtt_subscribe', description: '订阅主题', inputSchema: { type: 'object' } },
];

function defaultHandler(msg, child) {
  if (msg.method === 'initialize') {
    // 服务器主动发来的 notification（无 id），客户端应忽略
    send(child, { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'ready' } });
    log(child, 'MCP server started');
    setImmediate(() => send(child, { jsonrpc: '2.0', id: msg.id, result: SERVER_INFO }));
    return;
  }
  if (msg.method === 'notifications/initialized') return; // 通知，不应有响应
  if (msg.method === 'tools/list') {
    setImmediate(() => send(child, { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } }));
    return;
  }
  if (msg.method === 'tools/call') {
    setImmediate(() => send(child, {
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: 'ok' }], isError: false },
    }));
    return;
  }
}

test('mcp-client: 握手写入 initialize 与 initialized，忽略服务器 notification', async () => {
  const fake = makeFakeSpawn(defaultHandler);
  const client = createMcpClient({ command: 'node', args: ['dist/index.js'], cwd: ROOT, spawnImpl: fake });
  assert.equal(client.state, 'idle');
  await client.start();
  assert.equal(client.state, 'ready');

  const child = fake.lastChild;
  assert.ok(child, '应调用 spawnImpl 启动子进程');
  assert.equal(fake.lastCall.command, 'node');

  const init = child.writes.find((m) => m.method === 'initialize');
  assert.deepEqual(init, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'jinglei-agent', version: '1.0.0' },
    },
  });
  const notif = child.writes.find((m) => m.method === 'notifications/initialized');
  assert.ok(notif, '握手完成后应写 notifications/initialized');
  assert.equal(notif.id, undefined, 'initialized 是通知，不应携带 id');

  await client.stop();
  assert.equal(client.state, 'stopped');
  assert.ok(child.signals.includes('SIGTERM'), 'stop 应先发 SIGTERM 优雅退出');
});

test('mcp-client: listTools 返回 tools 数组', async () => {
  const fake = makeFakeSpawn(defaultHandler);
  const client = createMcpClient({ command: 'node', args: [], spawnImpl: fake });
  await client.start();
  assert.deepEqual(await client.listTools(), TOOLS);
  await client.stop();
});

test('mcp-client: callTool 发送 name/arguments 并返回解析结果', async () => {
  let callMsg;
  const fake = makeFakeSpawn((msg, child) => {
    if (msg.method === 'tools/call') callMsg = msg;
    defaultHandler(msg, child);
  });
  const client = createMcpClient({ command: 'node', args: [], spawnImpl: fake });
  await client.start();

  const args = { template: '启动风扇', variables: {} };
  const result = await client.callTool('mqtt_send', args);
  assert.deepEqual(result, { content: [{ type: 'text', text: 'ok' }], isError: false });
  assert.ok(callMsg, '应发出 tools/call');
  assert.equal(callMsg.params.name, 'mqtt_send');
  assert.deepEqual(callMsg.params.arguments, args);

  await client.stop();
});

test('mcp-client: callTool 遇到 isError=true 时抛错', async () => {
  const fake = makeFakeSpawn((msg, child) => {
    if (msg.method === 'tools/call') {
      setImmediate(() => send(child, {
        jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: '设备离线，推送失败' }], isError: true },
      }));
      return;
    }
    defaultHandler(msg, child);
  });
  const client = createMcpClient({ command: 'node', args: [], spawnImpl: fake });
  await client.start();
  await assert.rejects(
    () => client.callTool('mqtt_send', {}),
    (err) => err instanceof Error && /推送失败/.test(err.message),
  );
  await client.stop();
});

test('tools: definitions 遵守白名单，fan.set 定义完整', () => {
  const mcp = { callTool: async () => ({}) };
  assert.deepEqual(createToolRegistry({ mcp, allowedTools: [] }).definitions(), []);

  const defs = createToolRegistry({ mcp, allowedTools: ['fan.set'] }).definitions();
  assert.equal(defs.length, 1);
  assert.equal(defs[0].type, 'function');
  assert.equal(defs[0].function.name, 'fan.set');
  assert.match(defs[0].function.description, /风扇/);
  assert.deepEqual(defs[0].function.parameters, {
    type: 'object',
    properties: { action: { type: 'string', enum: ['on', 'off'] } },
    required: ['action'],
  });
});

test('tools: fan.set 开机调用模板，关机仅提示且不乱发', async () => {
  const calls = [];
  const mcp = {
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: 'text', text: 'sent' }] };
    },
  };
  const reg = createToolRegistry({ mcp, allowedTools: ['fan.set'] });

  const on = await reg.invoke('fan.set', { action: 'on' }, {});
  assert.equal(on.ok, true);
  assert.match(on.summary, /风扇|启动|打开/);
  assert.deepEqual(calls, [{ name: 'mqtt_send', args: { template: '启动风扇', variables: {} } }]);

  const off = await reg.invoke('fan.set', { action: 'off' }, {});
  assert.equal(off.ok, false);
  assert.match(off.summary, /当前模板仅支持启动/);
  assert.equal(calls.length, 1, 'action=off 不应调用 mqtt_send');
});

test('tools: 兼容模型生成的 power 参数别名', async () => {
  const calls = [];
  const mcp = { callTool: async (name, args) => { calls.push({ name, args }); return { content: [] }; } };
  const reg = createToolRegistry({ mcp, allowedTools: ['fan.set'] });

  const on = await reg.invoke('fan.set', { power: 'on' }, {});
  assert.equal(on.ok, true);
  assert.match(on.summary, /风扇/);
  assert.equal(calls.length, 1);

  const off = await reg.invoke('fan.set', { power: 'off' }, {});
  assert.equal(off.ok, false);
  assert.match(off.summary, /仅支持启动/);
  assert.equal(calls.length, 1, 'power=off 不应调用 mqtt_send');
});

test('tools: 不在白名单的工具抛 ToolDeniedError', async () => {
  const mcp = { callTool: async () => ({}) };
  const reg = createToolRegistry({ mcp, allowedTools: ['fan.set'] });
  await assert.rejects(() => reg.invoke('system.echo', {}), ToolDeniedError);
  await assert.rejects(
    () => createToolRegistry({ mcp, allowedTools: [] }).invoke('fan.set', { action: 'on' }),
    ToolDeniedError,
  );
  assert.ok(new ToolDeniedError('x') instanceof Error);
});

test('mcp-client: 请求超时抛错，stderr 截断且不泄露完整敏感配置', async () => {
  const secret = 'SECRET=' + 'X'.repeat(2000);
  const fake = makeFakeSpawn((msg, child) => {
    if (msg.method === 'initialize') {
      log(child, secret);
      defaultHandler(msg, child);
      return;
    }
    if (msg.method === 'tools/list') return; // 故意不回应，触发超时
    defaultHandler(msg, child);
  });
  const client = createMcpClient({ command: 'node', args: [], spawnImpl: fake, timeoutMs: 80 });
  await client.start();

  let err;
  try {
    await client.listTools();
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error, '超时应抛出 Error');
  assert.match(err.message, /timed out|超时/);
  assert.ok(!err.message.includes(secret), '错误信息不得包含完整 stderr 敏感配置');
  assert.ok(err.message.length < 1000, 'stderr 应被截断');

  await client.stop();
});
