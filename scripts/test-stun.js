'use strict';
// 临时诊断脚本：测试各 STUN 服务器可达性（UDP 3478/19302 Binding Request）
const dgram = require('node:dgram');
const { randomBytes } = require('node:crypto');

function test(server, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const [host, portStr] = server.split(':');
    const port = Number(portStr || 3478);
    const sock = dgram.createSocket('udp4');
    const tid = randomBytes(12);
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(0x0001, 0);
    msg.writeUInt16BE(0, 2);
    msg.writeUInt32BE(0x2112A442, 4);
    tid.copy(msg, 8);
    const finish = (result) => {
      try { sock.close(); } catch { /* 忽略 */ }
      resolve({ server, ...result });
    };
    const timer = setTimeout(() => finish({ ok: false, err: '超时（3 秒无响应）' }), timeoutMs);
    sock.on('error', (err) => { clearTimeout(timer); finish({ ok: false, err: err.message }); });
    sock.on('message', (data) => {
      clearTimeout(timer);
      let mapped = '响应正常（未解析出映射地址）';
      const COOKIE = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
      for (let i = 20; i + 4 <= data.length; ) {
        const type = data.readUInt16BE(i);
        const len = data.readUInt16BE(i + 2);
        if (type === 0x0020 && len >= 8 && i + 4 + len <= data.length) {
          const p = data.readUInt16BE(i + 6) ^ 0x2112;
          const ip = [...data.slice(i + 8, i + 12)].map((b, idx) => b ^ COOKIE[idx]).join('.');
          mapped = `公网映射地址：${ip}:${p}`;
          break;
        }
        i += 4 + len + ((4 - (len % 4)) % 4);
      }
      finish({ ok: true, mapped });
    });
    sock.send(msg, port, host, () => {});
  });
}

(async () => {
  const servers = [
    'stun.l.google.com:19302',
    'stun.miwifi.com:3478',
    'stun.qq.com:3478',
    'stun.chat.bilibili.com:3478',
  ];
  for (const s of servers) {
    const r = await test(s);
    console.log(`${r.ok ? '✅' : '❌'} ${s}  ${r.ok ? r.mapped : r.err}`);
  }
})();
