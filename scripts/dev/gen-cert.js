'use strict';

/**
 * 生成局域网 HTTPS 自签名证书（跨平台，不依赖 bash）。
 * 手机端使用麦克风必须运行在安全上下文（HTTPS），这是"手机通话没声音"最常见的原因。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT, 'certs');
const KEY = path.join(OUT_DIR, 'key.pem');
const CERT = path.join(OUT_DIR, 'cert.pem');

function lanIps() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) ips.push(item.address);
    }
  }
  return ips;
}

function hasOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function generate() {
  if (!hasOpenssl()) {
    console.error(
      '未找到 openssl，无法自动生成证书。\n' +
        '请安装 OpenSSL 后重试，或手动提供证书并通过环境变量 TLS_KEY / TLS_CERT 指定。',
    );
    process.exit(1);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const ips = lanIps();
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map((ip) => `IP:${ip}`)].join(',');

  const args = [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', KEY,
    '-out', CERT,
    '-days', '365',
    '-subj', '/CN=voice-call-demo',
  ];

  // 不同 OpenSSL 版本对 -addext 支持不一致，失败时回退到配置文件方式
  try {
    execFileSync('openssl', [...args, '-addext', `subjectAltName=${san}`], { stdio: 'ignore' });
  } catch {
    const confPath = path.join(OUT_DIR, 'openssl.cnf');
    fs.writeFileSync(
      confPath,
      `[req]\ndistinguished_name=req_distinguished_name\nx509_extensions=v3_req\n` +
        `[req_distinguished_name]\n[ v3_req ]\nsubjectAltName=${san}\n`,
      'utf8',
    );
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CERT, '-days', '365', '-subj', '/CN=voice-call-demo', '-config', confPath], { stdio: 'ignore' });
  }

  console.log('证书已生成：');
  console.log('  key :', KEY);
  console.log('  cert:', CERT);
  console.log('覆盖地址：', san);
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  if (fs.existsSync(KEY) && fs.existsSync(CERT) && !force) {
    console.log('证书已存在，如需重新生成：npm run cert -- --force');
    console.log('  key :', KEY);
    console.log('  cert:', CERT);
  } else {
    generate();
  }
}

module.exports = { generate, lanIps, KEY, CERT };
