'use strict';
/* P8 修复点快速本地验证：聊聊带图发布（上传→发帖→feed 回读）+ 我的会议分页 API */
const fs = require('node:fs');
const path = require('node:path');
const BASE = process.env.BASE || 'http://localhost:3000';
const { createDb } = require('../lib/db');
const { createAuthService } = require('../lib/services/auth');

async function api(p, opt = {}, cookie) {
  const res = await fetch(BASE + p, {
    ...opt,
    headers: { ...(opt.headers || {}), ...(cookie ? { cookie } : {}) },
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: type.includes('json') ? await res.json() : null, headers: res.headers };
}

function makePng() {
  // 1x1 PNG
  return Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f030005fe02fea72d3f800000000049454e44ae426082', 'hex');
}

(async () => {
  let failed = 0;
  const check = (name, ok, extra = '') => {
    console.log(` ${ok ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
    if (!ok) failed += 1;
  };

  // 与 p8-local 相同方式：直接向本地库要一个会话 cookie
  const db = createDb({ dataDir: './data' });
  const auth = createAuthService({ db });
  const user = db.prepare('SELECT * FROM users WHERE email=?').get('admin@example.com');
  if (!user) throw new Error('本地测试用户不存在');
  const cookie = `session=${auth.issueSession(user.id)}`;
  check('签发本地会话', Boolean(cookie));

  // 1) 图片二进制上传
  const up = await api('/api/moments/upload', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: makePng(),
  }, cookie);
  check('图片上传成功', up.status === 200 && typeof up.data?.url === 'string', JSON.stringify(up.data));
  check('上传返回图片 URL 格式', /^\/api\/moments\/img\/[a-zA-Z0-9_]+\.png$/.test(up.data?.url || ''), up.data?.url);

  // 2) 带 URL 图片发帖（旧版服务端会过滤掉非 data: 图片 → 发布的动态不带图）
  const post = await api('/api/moments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: `P8修复带图发布-${Date.now()}`, images: [up.data.url] }),
  }, cookie);
  check('带图发帖成功', post.status === 200 && post.data?.post?.id, JSON.stringify(post.data).slice(0, 80));

  // 3) feed 回读带图片 URL
  const feed = await api('/api/moments', {}, cookie);
  const mine = (feed.data?.posts || []).find((p) => p.id === post.data.post.id);
  check('feed 回读动态存在', Boolean(mine));
  check('动态带服务端图片 URL', Array.isArray(mine?.images) && mine.images[0] === up.data.url, JSON.stringify(mine?.images));

  // 4) 图片可访问（登录态）
  const img = await api(up.data.url, {}, cookie);
  check('动态图片可访问', img.status === 200 && (img.headers.get('content-type') || '').startsWith('image/'));

  // 5) 未登录不可读图
  const imgAnon = await api(up.data.url);
  check('未登录读取图片被拒', imgAnon.status === 401);

  // 6) 我的会议分页 API
  const mp = await api('/api/meetings?page=1&pageSize=5', {}, cookie);
  check('会议分页 API 字段齐全', mp.status === 200 && Array.isArray(mp.data.meetings)
    && typeof mp.data.total === 'number' && typeof mp.data.pages === 'number',
  `total=${mp.data?.total} pages=${mp.data?.pages}`);
  check('过期预定会议展示为已结束', (mp.data.meetings || []).every(
    (m) => !(m.status === 'scheduled' && m.scheduledEnd && Date.now() - m.scheduledEnd > 3600_000),
  ));

  console.log(failed ? `\n== ${failed} FAILED ==` : '\n== P8-fix local checks: all passed ==');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
