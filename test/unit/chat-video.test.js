'use strict';

/**
 * T-7：所有可以发图片的地方都要支持发送视频并播放、截图。
 * ------------------------------------------------------------------
 * 先复现后修复：本文件先证明三处缺口真实存在——
 *   1) /api/chat/upload 上传视频无 video 标记，前端只能当普通文件渲染（无播放）；
 *   2) /api/moments/upload 魔数白名单拒绝 mp4/webm，朋友圈发不了视频；
 *   3) 前端入口 accept 只收 image/*，且气泡无 video 渲染分支。
 * 修复后这些用例必须全绿；图片与危险扩展名的既有红线一并回归。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { mediaKind } = require('../../lib/services/api');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');

const ROOT = path.join(__dirname, '..', '..');
function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

// ---------- 魔数样本 ----------
function mp4Bytes() {
  // 最小 ftyp box：size(4) + 'ftyp' + brand 'isom'
  const head = Buffer.from([0x00, 0x00, 0x00, 0x18]);
  const brand = Buffer.from('ftypisom', 'latin1');
  return Buffer.concat([head, brand, Buffer.alloc(16, 0x33)]);
}
function webmBytes() {
  // EBML 头 0x1A45DFA3 起始
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(20, 0x42)]);
}
function pngBytes() {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(12, 0x11)]);
}

test('T-7 mediaKind：mp4/webm 魔数识别，图片与随机数据不误判', () => {
  assert.equal(mediaKind(mp4Bytes())?.mime, 'video/mp4');
  assert.equal(mediaKind(webmBytes())?.mime, 'video/webm');
  assert.equal(mediaKind(pngBytes()), null);
  assert.equal(mediaKind(Buffer.from('plain text file')), null);
  assert.equal(mediaKind(Buffer.alloc(0)), null);
});

// ---------- HTTP 环境 ----------
async function start(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 't7-data-'));
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true', DATA_DIR: dataDir });
  const { createDb, migrate, closeDb } = require('../../lib/db');
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  const app = createApp({ config, onLog: () => {} });
  t.after(async () => {
    await app.close();
    closeDb(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => resolve(app.server.address().port));
  });
  // 注册并登录一个临时用户，拿会话 Cookie
  const codeRes = await fetch(`http://127.0.0.1:${port}/api/auth/send-code`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 't7@example.com' }),
  });
  const code = (await codeRes.json()).devCode;
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '13900000077', email: 't7@example.com', name: 'T7测试', password: 'pass1234', code }),
  });
  const cookie = (reg.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie && /session=/.test(cookie), '注册应取得会话');
  return { port, cookie, dataDir };
}

async function rawPost(port, cookie, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' }, body,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test('T-7 聊天上传：mp4 标记 video=true 且按 mp4 存储', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/chat/upload?name=clip.mp4&mime=video/mp4', mp4Bytes());
  assert.equal(r.status, 200, `上传应成功：${JSON.stringify(r.json)}`);
  assert.equal(r.json.video, true, '必须返回 video 标记供前端渲染播放气泡');
  assert.equal(r.json.mime, 'video/mp4');
  assert.match(r.json.url, /\.mp4$/, '存储扩展名应为 mp4');
  assert.equal(r.json.image, false);
});

test('T-7 聊天上传：webm 同样识别为视频', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/chat/upload?name=rec.webm&mime=video/webm', webmBytes());
  assert.equal(r.status, 200);
  assert.equal(r.json.video, true);
  assert.equal(r.json.mime, 'video/webm');
});

test('T-7 聊天上传：图片识别不被破坏（回归）', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/chat/upload?name=pic.png&mime=image/png', pngBytes());
  assert.equal(r.status, 200);
  assert.equal(r.json.image, true);
  assert.equal(r.json.video, false);
});

test('T-7 聊天文件读取：mp4 内联响应 Content-Type=video/mp4 可供 <video> 播放', async (t) => {
  const { port, cookie } = await start(t);
  const up = await rawPost(port, cookie, '/api/chat/upload?name=clip.mp4&mime=video/mp4', mp4Bytes());
  const res = await fetch(`http://127.0.0.1:${port}${up.json.url}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4', '内联播放必须给真实 MIME');
  assert.ok(!/attachment/.test(res.headers.get('content-disposition') || ''), '非 download 请求不得强制附件下载');
});

test('T-7 聊天上传：危险扩展名仍被拒绝（回归）', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/chat/upload?name=evil.exe&mime=application/octet-stream', mp4Bytes());
  assert.equal(r.status, 403);
});

test('T-7 朋友圈上传：mp4 可上传并返回视频 URL', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/moments/upload', mp4Bytes());
  assert.equal(r.status, 200, `朋友圈应接受视频：${JSON.stringify(r.json)}`);
  assert.match(r.json.url, /\.mp4$/, '返回 URL 应为 mp4 扩展名');
});

test('T-7 朋友圈上传：webm 可上传', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/moments/upload', webmBytes());
  assert.equal(r.status, 200);
  assert.match(r.json.url, /\.webm$/);
});

test('T-7 朋友圈读取：视频按 video/mp4 内联返回', async (t) => {
  const { port, cookie } = await start(t);
  const up = await rawPost(port, cookie, '/api/moments/upload', mp4Bytes());
  const res = await fetch(`http://127.0.0.1:${port}${up.json.url}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4', 'feed 内 <video> 播放必须给真实 MIME');
});

test('T-7 朋友圈发布：视频 URL 不被 createMomentPost 白名单过滤（走查发现的第三个同类缺陷）', async (t) => {
  const { port, cookie } = await start(t);
  const up = await rawPost(port, cookie, '/api/moments/upload', mp4Bytes());
  const pub = await fetch(`http://127.0.0.1:${port}/api/moments`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'T-7 视频动态', images: [up.json.url] }),
  });
  assert.equal(pub.status, 200, `发布应成功：${JSON.stringify(await pub.json().catch(() => ({})))}`);
  const feed = await fetch(`http://127.0.0.1:${port}/api/moments`, { headers: { Cookie: cookie } });
  const data = await feed.json();
  const post = (data.posts || []).find((p) => p.content === 'T-7 视频动态');
  assert.ok(post, '动态应出现在 feed');
  assert.deepEqual(post.images, [up.json.url], '视频 URL 必须原样落库（曾被 [a-z]{3,4} 白名单静默过滤）');
});

test('T-7 朋友圈上传：非白名单垃圾数据仍被拒绝（回归）', async (t) => {
  const { port, cookie } = await start(t);
  const r = await rawPost(port, cookie, '/api/moments/upload', Buffer.from('not a media file at all'));
  assert.equal(r.status, 400);
});

test('T-7 前端契约：三处发图入口接受 video/*，气泡有视频渲染分支', () => {
  const indexHtml = read('public/index.html');
  for (const id of ['chatImageInput', 'meetChatImageInput', 'momentsImages']) {
    const m = new RegExp(`id="${id}"[^>]*accept="([^"]*)"`);
    assert.match(indexHtml, m, `${id} 必须存在`);
    const accept = indexHtml.match(m)[1];
    assert.match(accept, /video\/\*/, `${id} 的 accept 必须包含 video/*（当前="${accept}"）`);
  }
  const chatJs = read('public/chat.js');
  assert.match(chatJs, /kind === 'video'/, '聊天气泡必须有视频渲染分支');
  assert.match(chatJs, /item\.video/, '单文件上传结果必须按 video 分流');
  assert.match(chatJs, /video: Boolean\(data\.video\)/, 'uploadChatFile 必须把服务端 video 标记透传给结果（T-7 走查发现漏传）');
  const momentsJs = read('public/moments.js');
  assert.match(momentsJs, /<video/, '朋友圈 feed 必须用 <video> 渲染视频动态');
  assert.match(momentsJs, /isVideoUrl|\.mp4|video\//, '朋友圈必须识别视频 URL');
});
