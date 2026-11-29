'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../../lib/config');
const path = require('node:path');

// 本地调试 .env 不应影响默认值断言；显式指向不存在的文件以隔离自动探测。
const NO_ENV = { envFile: path.join(__dirname, '__no-env-file__') };

test('config: 默认值与历史 server.js 逐字一致', async () => {
  const c = loadConfig({}, NO_ENV);
  assert.equal(c.server.port, 3000);
  assert.equal(c.server.nodeEnv, '');
  assert.equal(c.sfu.enable, false);
  assert.equal(c.sfu.announcedIp, undefined);
  assert.equal(c.sfu.rtcMinPort, undefined);
  assert.equal(c.sfu.rtcMaxPort, undefined);
  assert.deepEqual(c.ice.stunUrls, ['stun:stun.miwifi.com:3478', 'stun:stun.l.google.com:19302']);
  assert.equal(c.ice.turn, undefined);
  assert.equal(c.timeouts.sleep, 90_000);
  assert.equal(c.timeouts.retire, 300_000);
  assert.equal(c.timeouts.lost, 30_000);
  assert.equal(c.tls.enabled, false);
  assert.equal(c.data.dir, './data');
  assert.equal(c.demo.showCode, false);
});

test('config: 环境变量覆盖与逗号拆分', async () => {
  const c = loadConfig({
    PORT: '4567',
    NODE_ENV: 'production',
    ENABLE_SFU: '1',
    SFU_ANNOUNCED_IP: 'example.com',
    SFU_RTC_MIN_PORT: '40000',
    SFU_RTC_MAX_PORT: '40015',
    STUN_URL: ' stun:a:3478 , stun:b:3478 ',
    TURN_URL: 'turn:x:3478,turns:x:5349',
    TURN_USERNAME: 'u',
    TURN_CREDENTIAL: 'p',
    SLEEP_TIMEOUT: '1000',
    RETIRE_TIMEOUT: '2000',
    LOST_TIMEOUT: '3000',
    TLS_KEY: '/k.pem',
    TLS_CERT: '/c.pem',
    DATA_DIR: '/data',
  }, NO_ENV);
  assert.equal(c.server.port, 4567);
  assert.equal(c.sfu.enable, true);
  assert.equal(c.sfu.announcedIp, 'example.com');
  assert.equal(c.sfu.rtcMinPort, 40000);
  assert.equal(c.sfu.rtcMaxPort, 40015);
  assert.deepEqual(c.ice.stunUrls, ['stun:a:3478', 'stun:b:3478']);
  assert.deepEqual(c.ice.turn, { urls: ['turn:x:3478', 'turns:x:5349'], username: 'u', credential: 'p' });
  assert.equal(c.timeouts.sleep, 1000);
  assert.equal(c.timeouts.retire, 2000);
  assert.equal(c.timeouts.lost, 3000);
  assert.equal(c.tls.enabled, true);
  assert.equal(c.tls.key, '/k.pem');
  assert.equal(c.tls.cert, '/c.pem');
  assert.equal(c.data.dir, '/data');
});

test('config: 非法数字回退到默认值', async () => {
  const c = loadConfig({ PORT: 'abc', SLEEP_TIMEOUT: 'NaN', SFU_RTC_MIN_PORT: 'xx' }, NO_ENV);
  assert.equal(c.server.port, 3000);
  assert.equal(c.timeouts.sleep, 90_000);
  assert.equal(c.sfu.rtcMinPort, undefined);
});

test('config: 演示模式开发环境可开、生产环境强制关闭', async () => {
  const dev = loadConfig({ NODE_ENV: 'development', DEMO_SHOW_CODE: 'true' }, NO_ENV);
  assert.equal(dev.demo.showCode, true);
  const prod = loadConfig({ NODE_ENV: 'production', DEMO_SHOW_CODE: 'true' }, NO_ENV);
  assert.equal(prod.demo.showCode, false);
});

test('config: P2/P3 预留键（auth/mail/seed）结构齐全', async () => {
  const c = loadConfig({
    SESSION_SECRET: 's', SEED_PHONE: '13900001111', SEED_EMAIL: 'user@example.com',
    SEED_NAME: '管理员', SEED_PASSWORD: 'pw',
    SMTP_HOST: 'smtp.qq.com', SMTP_PORT: '465', SMTP_SECURE: 'true',
    SMTP_USER: 'user@example.com', SMTP_PASS: 'code', SMTP_FROM: 'a@b.c',
  }, NO_ENV);
  assert.equal(c.auth.sessionSecret, 's');
  assert.deepEqual(c.auth.seed, {
    phone: '13900001111', email: 'user@example.com', name: '管理员', password: 'pw',
  });
  assert.equal(c.mail.host, 'smtp.qq.com');
  assert.equal(c.mail.port, 465);
  assert.equal(c.mail.secure, true);
  assert.equal(c.mail.user, 'user@example.com');
  assert.equal(c.mail.pass, 'code');
  assert.equal(c.mail.from, 'a@b.c');
});

test('config: 种子账号默认值（姓名管理员，密码空由脚本生成）', async () => {
  const c = loadConfig({}, NO_ENV);
  assert.equal(c.auth.seed.phone, '13800000000');
  assert.equal(c.auth.seed.email, 'admin@example.com');
  assert.equal(c.auth.seed.name, '管理员');
  assert.equal(c.auth.seed.password, '');
  // 系统消息账号：默认示例值，密码留空由 seedSystemAccount 随机生成（不再有固定明文）
  assert.equal(c.auth.system.phone, 'system');
  assert.equal(c.auth.system.email, 'system@example.com');
  assert.equal(c.auth.system.password, '');
  assert.equal(c.app.name, '静雷聊天');
});

test('config: .env 文件加载，真实环境变量优先', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jinglei-chat-envtest-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'PORT=7788\nDEMO_SHOW_CODE=true\n# comment\nSEED_NAME=来自文件\n');
  try {
    const loaded = loadConfig({}, { envFile });
    assert.equal(loaded.server.port, 7788);
    assert.equal(loaded.demo.showCode, true);
    assert.equal(loaded.auth.seed.name, '来自文件');
    // 真实环境变量优先于 .env 文件
    const overridden = loadConfig({ PORT: '9999' }, { envFile });
    assert.equal(overridden.server.port, 9999);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
