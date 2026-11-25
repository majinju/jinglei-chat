'use strict';

/**
 * 以 HTTPS 模式启动服务（跨平台，不依赖 bash 的环境变量前缀写法）。
 * 若证书不存在会先自动生成。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const KEY = path.join(ROOT, 'certs', 'key.pem');
const CERT = path.join(ROOT, 'certs', 'cert.pem');

if (!fs.existsSync(KEY) || !fs.existsSync(CERT)) {
  console.log('未找到证书，正在自动生成…');
  require('./gen-cert').generate();
}

const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    TLS_KEY: KEY,
    TLS_CERT: CERT,
    PORT: process.env.PORT || '3443',
  },
});

child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => child.kill(sig));
}
