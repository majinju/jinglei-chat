'use strict';
/** 极简 CDP 客户端：直连 WebView page websocket，避免 Browser context 管理限制。 */
const http = require('node:http');
function getPages() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9223/json/list', (r) => {
      let s = ''; r.on('data', (d) => s += d); r.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
async function connect() {
  const pages = await getPages();
  const page = pages.find((x) => x.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const listeners = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
    else if (m.method) listeners.forEach((fn) => fn(m));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id; pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  };
  return { ws, send, evaluate, on: (fn) => listeners.push(fn), url: page.url };
}
module.exports = { connect };
