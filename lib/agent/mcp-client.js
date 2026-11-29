'use strict';

/**
 * MCP stdio 客户端。
 * 与 mqtt-mcp 等 stdio MCP Server 通过换行分隔的 JSON-RPC 通信：
 * 每行一个 JSON 对象，日志由服务端写到 stderr。
 * 仅使用 Node 内置 child_process，不引入额外依赖。
 */

const { spawn: defaultSpawn } = require('node:child_process');

const MAX_STDERR_CHARS = 500;
const SIGTERM_GRACE_MS = 2000;

function createMcpClient({
  command,
  args = [],
  cwd,
  env,
  timeoutMs = 15000,
  spawnImpl = defaultSpawn,
} = {}) {
  let currentState = 'idle';
  let child = null;
  let nextId = 1;
  let buffer = '';
  let stderrTail = '';
  let startPromise = null;
  const pending = new Map(); // id -> { resolve, reject, timer, method }
  const cleanupFns = [];

  function listen(target, event, handler) {
    target.on(event, handler);
    cleanupFns.push(() => target.removeListener(event, handler));
  }

  function appendStderr(chunk) {
    // 只保留末尾片段：既能带上最近的错误上下文，又不会把整段敏感配置写进错误。
    stderrTail = (stderrTail + chunk.toString()).slice(-MAX_STDERR_CHARS);
  }

  function withStderr(message) {
    return stderrTail ? `${message}\nstderr: ${stderrTail}` : message;
  }

  function failPending(error) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      pending.delete(id);
    }
  }

  function handleStdout(chunk) {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // 忽略非 JSON 行（服务端日志误入 stdout 的情况）
      }
      if (!msg || typeof msg !== 'object') continue;
      // 服务器主动推送的 notification 没有 id，直接忽略。
      if (msg.id === undefined || msg.id === null) continue;
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const detail = msg.error.message || JSON.stringify(msg.error);
        entry.reject(new Error(withStderr(`MCP 请求 ${entry.method} 失败: ${detail}`)));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  function write(payload) {
    if (!child || !child.stdin || typeof child.stdin.write !== 'function') {
      throw new Error('MCP 子进程未启动或 stdin 不可用');
    }
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  function request(method, params) {
    if (currentState !== 'ready' && method !== 'initialize') {
      return Promise.reject(new Error(withStderr(`MCP client 未就绪（state=${currentState}）`)));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(withStderr(`MCP 请求 ${method} 超时（${timeoutMs}ms），请检查 MCP 程序路径/依赖是否存在于运行环境`)));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      const payload = { jsonrpc: '2.0', id, method };
      if (params !== undefined) payload.params = params;
      try {
        write(payload);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    write(payload);
  }

  async function start() {
    if (currentState === 'ready') return;
    if (currentState === 'starting' && startPromise) return startPromise;
    currentState = 'starting';

    startPromise = (async () => {
      child = spawnImpl(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      listen(child.stdout, 'data', handleStdout);
      listen(child.stderr, 'data', appendStderr);
      listen(child, 'error', (err) => {
        currentState = 'stopped';
        failPending(new Error(withStderr(`MCP 子进程错误: ${err?.message || err}`)));
      });
      listen(child, 'exit', (_code, signal) => {
        if (currentState === 'stopped') return;
        currentState = 'stopped';
        failPending(new Error(withStderr(`MCP 子进程已退出（${signal || 'exit'}）`)));
      });

      await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'jinglei-agent', version: '1.0.0' },
      });
      notify('notifications/initialized');
      currentState = 'ready';
    })().catch((err) => {
      currentState = 'stopped';
      startPromise = null;
      throw err;
    });

    return startPromise;
  }

  async function listTools() {
    const result = await request('tools/list');
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async function callTool(name, args) {
    const result = await request('tools/call', { name, arguments: args });
    if (!result || typeof result !== 'object') return result;
    if (result.isError === true) {
      const texts = Array.isArray(result.content)
        ? result.content.filter((c) => c && typeof c.text === 'string').map((c) => c.text)
        : [];
      const detail = texts.join('\n');
      throw new Error(withStderr(`MCP 工具 ${name} 执行失败${detail ? `: ${detail}` : ''}`));
    }
    return result;
  }

  async function stop() {
    const proc = child;
    currentState = 'stopped';
    startPromise = null;
    child = null;
    buffer = '';

    failPending(new Error(withStderr('MCP client 已停止')));
    for (const off of cleanupFns.splice(0)) off();
    if (!proc) return;

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        proc.removeListener('exit', finish);
        proc.removeListener('close', finish);
        resolve();
      };
      const killTimer = setTimeout(() => {
        // 优雅退出超时，强制结束；无论 kill 是否成功都要结束等待。
        try {
          if (typeof proc.kill === 'function') proc.kill('SIGKILL');
        } catch {
          /* 进程可能已退出 */
        }
        finish();
      }, SIGTERM_GRACE_MS);
      proc.once('exit', finish);
      proc.once('close', finish);
      try {
        if (typeof proc.kill === 'function') proc.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  return {
    start,
    listTools,
    callTool,
    stop,
    get state() {
      return currentState;
    },
  };
}

module.exports = { createMcpClient };
