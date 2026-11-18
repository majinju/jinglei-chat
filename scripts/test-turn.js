'use strict';
// 临时诊断脚本：探测 TURN 服务器可达性（发送 Allocate，收到任何响应即视为可达）
const dgram = require('node:dgram');
const { randomBytes } = require('node:crypto');

function probe(server, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const [host, portStr] = server.split(':');
    const port = Number(portStr || 3478);
    const sock = dgram.createSocket('udp4');
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(0x0003, 0); // Allocate
    msg.writeUInt16BE(0, 2);
    msg.writeUInt32BE(0x2112A442, 4);
    randomBytes(12).copy(msg, 8);
    const finish = (r) => { try { sock.close(); } catch { /* 忽略 */ } resolve(r); };
    const timer = setTimeout(() => finish(`${server}: ❌ 超时（无响应）`), timeoutMs);
    sock.on('error', (err) => { clearTimeout(timer); finish(`${server}: ❌ ${err.message}`); });
    sock.on('message', (data) => {
      clearTimeout(timer);
      const type = data.length >= 2 ? data.readUInt16BE(0) : 0;
      const hex = type.toString(16).padStart(4, '0');
      finish(`${server}: ✅ 有响应（消息类型 0x${hex}，${data.length} 字节）——Allocate 正常会回 401/407 要求鉴权`);
    });
    sock.send(msg, port, host, () => {});
  });
}

(async () => {
  console.log(await probe('openrelay.metered.ca:80'));
  console.log(await probe('openrelay.metered.ca:443'));
})();
