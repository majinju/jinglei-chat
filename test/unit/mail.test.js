'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMailer, formatCodeEmail } = require('../../lib/services/mail');

test('mail: formatCodeEmail 含验证码与有效期', async () => {
  const html = formatCodeEmail('123456', 5);
  assert.match(html, /123456/);
  assert.match(html, /5\s*分钟/);
});

test('mail: sendCode 用注入 transport 发给指定邮箱', async () => {
  const sent = [];
  const transport = { sendMail: async (msg) => { sent.push(msg); return { messageId: 'x' }; } };
  const mailer = createMailer({
    mail: { from: 'no-reply@example.com', host: 'smtp.exmail.qq.com', port: 465, secure: true },
  }, transport);
  await mailer.sendCode('user@example.com', '654321');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'user@example.com');
  assert.equal(sent[0].from, 'no-reply@example.com');
  assert.match(sent[0].subject, /验证码/);
  assert.match(sent[0].html, /654321/);
});

test('mail: 演示模式（demoMode=true）不发真实邮件', async () => {
  let called = 0;
  const transport = { sendMail: async () => { called++; } };
  const mailer = createMailer({ mail: { from: 'a@b.c' }, demo: { showCode: true } }, transport);
  const result = await mailer.sendCode('x@y.z', '111111');
  assert.equal(called, 0);
  assert.equal(result.skipped, true);
});

test('mail: 发信失败抛出可识别错误', async () => {
  const transport = { sendMail: async () => { throw new Error('SMTP down'); } };
  const mailer = createMailer({ mail: { from: 'a@b.c' } }, transport);
  await assert.rejects(() => mailer.sendCode('x@y.z', '222222'), /SMTP down/);
});
