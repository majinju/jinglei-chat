'use strict';

/**
 * HTTP API 路由（P2）
 * ------------------------------------------------------------------
 * 返回 (req, res, pathname) => boolean：处理返回 true，未匹配返回 false。
 * 只暴露白名单字段，绝不泄露 SMTP 凭据/SESSION_SECRET。
 */

const { AuthError } = require('./auth');
const { exportDmHistory, updateUserName } = require('../db');

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function cookieHeader(token, maxAge) {
  return `session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 64 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function createApiHandler({ config, auth }) {
  if (!auth) return () => false;

  const demo = !!config.demo.showCode;
  const allowSignup = config.auth.allowSignup !== false;
  let APP_VERSION = '';
  try { APP_VERSION = require('../../package.json').version || ''; } catch { /* ignore */ }

  return async function handleApi(req, res, pathname) {
    if (!pathname.startsWith('/api/')) return false;
    const method = req.method;

    // 白名单配置
    if (pathname === '/api/config' && method === 'GET') {
      return sendJson(res, 200, {
        authEnabled: !!config.auth.enabled,
        allowSignup,
        demoShowCode: demo,
        appName: 'webth',
        version: APP_VERSION,
      }), true;
    }

    // 当前用户
    if (pathname === '/api/me' && method === 'GET') {
      const token = parseCookies(req.headers.cookie).session;
      const userId = auth.resolveSession(token);
      if (!config.auth.enabled) {
        return sendJson(res, 200, { authEnabled: false, user: null }), true;
      }
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      return sendJson(res, 200, { authEnabled: true, user: auth.getUserById(userId) }), true;
    }

    // 更新个人资料（目前仅支持姓名）
    if (pathname === '/api/me' && (method === 'PATCH' || method === 'PUT')) {
      const token = parseCookies(req.headers.cookie).session;
      const userId = auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const body = await readBody(req);
      const name = String(body.name ?? '').trim();
      if (!name || name.length > 20) {
        return sendJson(res, 400, { error: 'BAD_NAME', message: '姓名需为 1~20 个字符' }), true;
      }
      const user = updateUserName(auth.db, userId, name);
      return sendJson(res, 200, { user }), true;
    }

    // 导出聊天记录（JSON 附件）
    if (pathname === '/api/chat/export' && method === 'GET') {
      const token = parseCookies(req.headers.cookie).session;
      const userId = auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const data = {
        app: 'webth',
        exportedAt: new Date().toISOString(),
        user: auth.getUserById(userId),
        conversations: exportDmHistory(auth.db, userId),
      };
      const body = JSON.stringify(data, null, 2);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="webth-chat-${new Date().toISOString().slice(0, 10)}.json"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return true;
    }

    // 发送验证码
    if (pathname === '/api/auth/send-code' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await auth.sendCode(body.email);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'SEND_FAILED', message: err.message }), true;
      }
    }

    // 注册
    if (pathname === '/api/auth/register' && method === 'POST') {
      if (!allowSignup) return sendJson(res, 403, { error: 'SIGNUP_DISABLED' }), true;
      const body = await readBody(req);
      try {
        const user = await auth.register(body);
        const token = auth.issueSession(user.id);
        return sendJson(res, 200, { user }, {
          'Set-Cookie': cookieHeader(token, auth.SESSION_TTL),
        }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'REGISTER_FAILED', message: err.message }), true;
      }
    }

    // 登录
    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readBody(req);
      try {
        const user = await auth.login(body);
        const token = auth.issueSession(user.id);
        return sendJson(res, 200, { user }, {
          'Set-Cookie': cookieHeader(token, auth.SESSION_TTL),
        }), true;
      } catch (err) {
        const status = err.code === 'BAD_CREDENTIALS' ? 401 : 400;
        return sendJson(res, status, { error: err.code || 'LOGIN_FAILED', message: err.message }), true;
      }
    }

    // 忘记密码：校验邮箱已注册并发送重置验证码
    if (pathname === '/api/auth/forgot' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await auth.requestPasswordReset(body.email);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'SEND_FAILED', message: err.message }), true;
      }
    }

    // 重置密码：验证码校验 + 更新密码（吊销全部会话）
    if (pathname === '/api/auth/reset' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await auth.resetPassword(body);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'RESET_FAILED', message: err.message }), true;
      }
    }

    // 登出
    if (pathname === '/api/auth/logout' && method === 'POST') {
      const token = parseCookies(req.headers.cookie).session;
      auth.revokeSession(token);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': 'session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      }), true;
    }

    return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
  };
}

module.exports = { createApiHandler, parseCookies };
