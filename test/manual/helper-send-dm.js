#!/usr/bin/env node
/** 用体验账号 B 通过 WS 给账号 A 发一条私聊消息（验收辅助）。 */
const WebSocket = require('ws');
const ACCOUNT = process.env.FROM_ACCOUNT || '19900000002';
const PASSWORD = process.env.FROM_PASSWORD || 'Jinglei@2026';
const TO = Number(process.env.TO_UID || '1'); // 19900000001 的用户 id
const TEXT = process.env.DM_TEXT || ('真机通知测试 ' + new Date().toLocaleTimeString('zh-CN'));
const BASE = 'https://trimdata.cn:2006';

async function main() {
  const loginRes = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }),
  });
  const cookie = (loginRes.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ')
    || (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const login = await loginRes.json();
  if (!cookie) throw new Error('登录未拿到 session cookie: ' + JSON.stringify(login).slice(0, 200));
  const ws = new WebSocket('wss://trimdata.cn:2006/ws', {
    rejectUnauthorized: false, headers: { Cookie: cookie },
  });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.send(JSON.stringify({ type: 'dm-send', toUserId: TO, kind: 'text', content: TEXT, clientMid: 'p18-' + Date.now() }));
  console.log('sent:', TEXT, 'from', ACCOUNT, 'to uid', TO, 'cookie', cookie.slice(0, 16) + '...');
  await new Promise(r => setTimeout(r, 1000));
  ws.close();
}
main().catch(e => { console.error(e.message); process.exit(1); });
