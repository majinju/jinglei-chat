'use strict';

/**
 * 邮件服务（P2）
 * ------------------------------------------------------------------
 * - 配置了 SMTP_HOST 时走真实 SMTP（nodemailer），支持任意服务商。
 * - 未配置 SMTP 时：
 *     · 开发/测试环境（NODE_ENV != production）：验证码打印到控制台并追加到
 *       DATA_DIR/mail-outbox.log，保证 clone 下来不配邮箱也能完整走通找回密码；
 *     · 生产环境：直接报错，避免验证码落到日志里。
 * - 演示模式（DEMO_SHOW_CODE=1）下不真正发信，由前端展示验证码。
 * - transport 可注入，便于单测（不接触真实 SMTP 凭据）。
 */

const fs = require('node:fs');
const path = require('node:path');
const nodemailer = require('nodemailer');

function formatCodeEmail(code, minutes = 5, appName = 'WebTH') {
  return `
    <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:auto">
      <h2>${appName} 验证码</h2>
      <p>你正在进行邮箱验证，验证码为：</p>
      <div style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#1a73e8;margin:16px 0">${code}</div>
      <p style="color:#666">验证码 ${minutes} 分钟内有效，请勿转发给他人。</p>
      <p style="color:#999;font-size:12px">若非本人操作，请忽略此邮件。</p>
    </div>
  `;
}

/**
 * 开发模式发信：写日志文件 + 控制台。
 * 返回收件箱文件路径，方便使用者直接 tail 查看验证码。
 */
function createFileTransport({ dataDir = './data', appName = 'WebTH' } = {}) {
  let file = null;
  return {
    async sendMail({ to, text, subject }) {
      const at = new Date().toISOString();
      const line = `[${at}] to=${to} subject=${subject}\n${text}\n`;
      console.log(`\n[MAIL] ${subject} → ${to}\n${text}\n`);
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        file = path.join(dataDir, 'mail-outbox.log');
        fs.appendFileSync(file, line, 'utf8');
      } catch (err) {
        console.warn(`[MAIL] 写本地收件箱失败：${err.message}`);
      }
      return { messageId: `local-${Date.now()}`, local: true, file };
    },
  };
}

function createMailer(config, injectedTransport = null) {
  const mail = config.mail || {};
  const appName = config.app?.name || 'WebTH';
  const demoMode = !!(config.demo && config.demo.showCode);
  const devFallback = mail.logCodes !== false && (config.server?.nodeEnv !== 'production');
  let transport = injectedTransport;
  if (!transport) {
    if (mail.host) {
      transport = nodemailer.createTransport({
        host: mail.host,
        port: mail.port || 465,
        secure: mail.secure !== false,
        auth: mail.user ? { user: mail.user, pass: mail.pass } : undefined,
      });
    } else if (devFallback) {
      transport = createFileTransport({ dataDir: config.data?.dir || './data', appName });
    }
  }

  return {
    /** 当前发信方式：smtp | file（本地收件箱）| none */
    mode: mail.host ? 'smtp' : (transport ? 'file' : 'none'),
    async sendCode(to, code, minutes = 5) {
      if (demoMode) return { skipped: true, reason: 'demo-mode' };
      if (!transport) throw new Error('邮件服务未配置（SMTP_HOST 为空）');
      const info = await transport.sendMail({
        from: mail.from || mail.user || `no-reply@${appName.toLowerCase()}.local`,
        to,
        subject: `${appName} 邮箱验证码`,
        text: `验证码：${code}（${minutes} 分钟内有效）`,
        html: formatCodeEmail(code, minutes, appName),
      });
      return { messageId: info?.messageId, local: info?.local };
    },
  };
}

module.exports = { createMailer, createFileTransport, formatCodeEmail };
