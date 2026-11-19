'use strict';

/**
 * 邮件服务（P2）
 * ------------------------------------------------------------------
 * - 走 nodemailer，腾讯企业邮 smtp.exmail.qq.com:465（config.mail 提供）。
 * - 演示模式（DEMO_SHOW_CODE）下不真正发信，由前端展示验证码。
 * - transport 可注入，便于单测（不接触真实 SMTP 凭据）。
 */

const nodemailer = require('nodemailer');

function formatCodeEmail(code, minutes = 5) {
  return `
    <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:auto">
      <h2>webth 验证码</h2>
      <p>你正在进行邮箱验证，验证码为：</p>
      <div style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#1a73e8;margin:16px 0">${code}</div>
      <p style="color:#666">验证码 ${minutes} 分钟内有效，请勿转发给他人。</p>
      <p style="color:#999;font-size:12px">若非本人操作，请忽略此邮件。</p>
    </div>
  `;
}

function createMailer(config, injectedTransport = null) {
  const mail = config.mail || {};
  const demoMode = !!(config.demo && config.demo.showCode);
  const transport = injectedTransport || (mail.host
    ? nodemailer.createTransport({
        host: mail.host,
        port: mail.port || 465,
        secure: mail.secure !== false,
        auth: mail.user ? { user: mail.user, pass: mail.pass } : undefined,
      })
    : null);

  return {
    async sendCode(to, code, minutes = 5) {
      if (demoMode) return { skipped: true, reason: 'demo-mode' };
      if (!transport) throw new Error('邮件服务未配置（SMTP_HOST 为空）');
      const info = await transport.sendMail({
        from: mail.from || mail.user,
        to,
        subject: 'webth 邮箱验证码',
        text: `验证码：${code}（${minutes} 分钟内有效）`,
        html: formatCodeEmail(code, minutes),
      });
      return { messageId: info?.messageId };
    },
  };
}

module.exports = { createMailer, formatCodeEmail };
