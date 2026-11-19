'use strict';
/* P7 后端 API 端到端验证（真实 HTTP server + fetch + 内存库） */
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../server');
const { createDb, migrate, findUserByAccount } = require('../lib/db');
const bcrypt = require('bcryptjs');

function listen(app) {
  return new Promise((resolve) => app.server.listen(0, '127.0.0.1', () => resolve(app.server.address().port)));
}

(async () => {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  const seedHash = bcrypt.hashSync('seedpass', 10);
  db.prepare('INSERT INTO users(phone,email,name,password_hash,verified,created_at) VALUES(?,?,?,?,1,?)')
    .run('13900000001', 'me@t.cn', '我', seedHash, new Date().toISOString());
  const config = {
    ...require('../lib/config').loadConfig(),
    __db: db,
    data: { dir: ':memory:' },
    demo: { showCode: true },
    auth: { enabled: true, allowSignup: true, seed: { phone: '13999999999', email: 'seed@t.cn', name: '管理员', password: 'seedpass' }, codeIntervalMs: 0 },
    tls: { enabled: false },
  };
  const mailer = { sendCode: async () => ({ skipped: true }) };
  config.__mailer = mailer;
  const app = createApp({ config, authEnabled: true });
  const port = await listen(app);
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  let pass = 0;
  const check = (name, cond, extra = '') => {
    assert.ok(cond, `${name} ${extra}`);
    console.log('  ok', name, extra);
    pass += 1;
  };

  try {
    // 登录拿 cookie
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'me@t.cn', password: 'seedpass' }),
    });
    check('登录成功', login.status === 200);
    cookie = (login.headers.get('set-cookie') || '').split(';')[0];

    // 发资料变更验证码（demo 回传 devCode）
    const sc = await fetch(`${base}/api/me/send-code`, { method: 'POST', headers: { cookie } });
    const scBody = await sc.json();
    check('发送资料验证码', sc.status === 200 && scBody.devCode, JSON.stringify(scBody));
    const code = scBody.devCode;

    // 改姓名（无需验证码）
    const r1 = await fetch(`${base}/api/me`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '新名字' }),
    });
    const b1 = await r1.json();
    check('改姓名成功', r1.status === 200 && b1.user.name === '新名字');

    // 改邮箱无验证码 → 400
    const r2 = await fetch(`${base}/api/me`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new@t.cn' }),
    });
    check('改邮箱缺验证码被拒', r2.status === 400);

    // 改邮箱带验证码 → 200
    const r3 = await fetch(`${base}/api/me`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new@t.cn', code }),
    });
    const b3 = await r3.json();
    check('改邮箱带验证码成功', r3.status === 200 && b3.user.email === 'new@t.cn');

    // 系统账号存在且是默认好友
    const sysRow = db.prepare('SELECT * FROM users WHERE is_system=1').get();
    check('系统账号已初始化', sysRow && sysRow.phone === 'jlxxtx');
    const meRow = findUserByAccount(db, 'new@t.cn');
    check('系统账号是默认好友', Boolean(db.prepare(`SELECT 1 FROM friendships WHERE status='accepted' AND ((user_a=? AND user_b=?) OR (user_a=? AND user_b=?))`).get(sysRow.id, meRow.id, meRow.id, sysRow.id)));

    // 会议号生成 + 预定 + 重复拦截
    const nr = await (await fetch(`${base}/api/meetings/new-room`, { headers: { cookie } })).json();
    check('生成新会议号', /^[A-Z2-9]{6}$/.test(nr.roomId), nr.roomId);
    const mk = await fetch(`${base}/api/meetings`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: nr.roomId, topic: '周会', password: '1234', scheduledStart: Date.now(), scheduledEnd: Date.now() + 3600000 }),
    });
    check('预定会议成功', mk.status === 200);
    const dup = await fetch(`${base}/api/meetings`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: nr.roomId, topic: '重复' }),
    });
    check('有效会议号重复被拦', dup.status === 400);
    const chk = await (await fetch(`${base}/api/meetings/check?room=${nr.roomId}`, { headers: { cookie } })).json();
    check('会议存在+有密码', chk.exists && chk.active && chk.hasPassword, JSON.stringify(chk));

    // 录音记录列表
    db.prepare(`INSERT INTO call_records(user_id,scope,peer_id,kind,started_at,duration_sec,created_at) VALUES(?,?,?,?,?,?,?)`)
      .run(meRow.id, 'dm', sysRow.id, 'voice', Date.now(), 90, Date.now());
    const recRes = await (await fetch(`${base}/api/records`, { headers: { cookie } })).json();
    check('录音记录列表', recRes.records.length === 1 && recRes.records[0].peerName === '静雷消息');
    const recSearch = await (await fetch(`${base}/api/records?q=静雷`, { headers: { cookie } })).json();
    check('录音记录搜索', recSearch.records.length === 1);

    await new Promise((r) => app.close(r));
    console.log(`\nALL ${pass} CHECKS PASSED`);
  } catch (err) {
    console.error('FAIL:', err.message);
    try { await new Promise((r) => app.close(r)); } catch {}
    process.exit(1);
  }
})();
