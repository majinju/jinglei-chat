'use strict';

/**
 * SQLite 数据层（P1）
 * ------------------------------------------------------------------
 * - createDb：连接 DATA_DIR/jinglei-chat.db（或 :memory:），开启 WAL 与外键约束。
 * - migrate：幂等执行 DESIGN.md 第 6 节全部 DDL（7 张表 + 索引）。
 * - seedAdmin：首次创建预置管理员；未提供密码时用强密码工具生成，
 *             明文仅通过返回值交给调用方显示一次，不落库、不写日志。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const BCRYPT_COST = 10;

/** 生成强密码（>=16 位，每类字符至少一个），使用 crypto.randomInt 而非 Math.random */
function generateStrongPassword(length = 20) {
  const sets = [
    'abcdefghijklmnopqrstuvwxyz',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    '0123456789',
    '!@#$%^&*-_=+',
  ];
  const all = sets.join('');
  const pick = (s) => s[crypto.randomInt(0, s.length)];
  // 每类至少一个
  const chars = sets.map(pick);
  while (chars.length < length) chars.push(pick(all));
  // Fisher-Yates 洗牌，避免固定前缀顺序
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** 创建数据库连接；dataDir=':memory:' 时创建内存库 */
function createDb({ dataDir = './data', filename = 'jinglei-chat.db', codeIntervalMs } = {}) {
  if (dataDir !== ':memory:') fs.mkdirSync(dataDir, { recursive: true });
  const file = dataDir === ':memory:' ? ':memory:' : path.join(dataDir, filename);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // 验证码发送限频窗口（毫秒）；config.auth.codeIntervalMs 可覆盖默认 60s
  if (Number(codeIntervalMs) > 0) db.codeIntervalMs = Number(codeIntervalMs);
  return db;
}

/** 幂等迁移（DESIGN.md 第 6 节） */
function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      verified INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      avatar_url TEXT
    );
    CREATE TABLE IF NOT EXISTS email_codes(
      email TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions(
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations(
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      room_id TEXT,
      user_a INTEGER,
      user_b INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conv_id TEXT NOT NULL,
      sender_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      content TEXT,
      meta TEXT,
      client_mid TEXT,
      seq INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS friendships(
      user_a INTEGER NOT NULL,
      user_b INTEGER NOT NULL,
      status TEXT NOT NULL,
      requester INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_a, user_b)
    );
    CREATE TABLE IF NOT EXISTS contact_groups(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      UNIQUE (user_id, name)
    );
    CREATE TABLE IF NOT EXISTS group_members(
      group_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (group_id, user_id)
    );
    -- P6：会话已读水位——私聊未读数按 seq 计算，解决"离线消息上线无通知"
    CREATE TABLE IF NOT EXISTS conv_reads(
      conv_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conv_id, user_id)
    );
    -- P7：会议表——发起人/预定/实际起止时间/密码（有效会议号 = scheduled|live）
    CREATE TABLE IF NOT EXISTS meetings(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT UNIQUE NOT NULL,
      topic TEXT,
      host_id INTEGER NOT NULL,
      scheduled_start INTEGER,
      scheduled_end INTEGER,
      password_hash TEXT,
      status TEXT NOT NULL DEFAULT 'scheduled',
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status);
    -- P7：通话/录音录像记录（私聊通话与会议录制统一；每个参与者一条）
    CREATE TABLE IF NOT EXISTS call_records(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      scope TEXT NOT NULL,           -- dm | meeting
      peer_id INTEGER,               -- 私聊对象（scope=dm）
      room_id TEXT,                  -- 会议号（scope=meeting）
      kind TEXT NOT NULL,            -- voice | video | meeting-voice | meeting-video
      started_at INTEGER NOT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      file_path TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_call_records_user ON call_records(user_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_call_records_peer ON call_records(peer_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conv_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_conv_mid ON messages(conv_id, client_mid);
    CREATE INDEX IF NOT EXISTS idx_email_codes_expires ON email_codes(expires_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_pair ON conversations(user_a, user_b);
    -- P8：聊聊（朋友圈式动态）——帖子 / 点赞 / 评论
    CREATE TABLE IF NOT EXISTS moments_posts(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      images TEXT NOT NULL DEFAULT '[]',   -- JSON 数组（dataURL）
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_moments_posts_user ON moments_posts(user_id, created_at);
    CREATE TABLE IF NOT EXISTS moments_likes(
      post_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (post_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS moments_comments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_moments_comments_post ON moments_comments(post_id, created_at);
  `);
  // email_codes 在 P1 初始建表时没有 sent_at（发送间隔）；幂等补列以兼容已有库
  const cols = db.prepare('PRAGMA table_info(email_codes)').all().map((r) => r.name);
  if (!cols.includes('sent_at')) {
    db.exec('ALTER TABLE email_codes ADD COLUMN sent_at INTEGER DEFAULT 0');
  }
  // P7：users 增加 is_system 标记（系统消息账号）；幂等补列兼容老库
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  if (!userCols.includes('is_system')) {
    db.exec('ALTER TABLE users ADD COLUMN is_system INTEGER DEFAULT 0');
  }
  // P11：用户头像（服务端图片 URL），幂等补列兼容老库
  if (!userCols.includes('avatar_url')) {
    db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT');
  }
  // P8：friendships 增加双向备注（remark=备注名称，note=备注资料）；幂等补列
  const friendCols = db.prepare('PRAGMA table_info(friendships)').all().map((r) => r.name);
  for (const col of ['remark_a', 'note_a', 'remark_b', 'note_b']) {
    if (!friendCols.includes(col)) {
      db.exec(`ALTER TABLE friendships ADD COLUMN ${col} TEXT`);
    }
  }
}

/** 创建用户；唯一约束冲突抛带 code=DUP 的错误 */
function createUser(db, { phone, email, name, passwordHash }) {
  try {
    const info = db.prepare(
      'INSERT INTO users(phone,email,name,password_hash,verified,created_at) VALUES(?,?,?,?,1,?)',
    ).run(phone, email, name, passwordHash, new Date().toISOString());
    return publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid));
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) {
      const e = new Error('手机号或邮箱已被注册');
      e.code = 'DUP';
      throw e;
    }
    throw err;
  }
}

/** 对外用户对象：剔除敏感字段 */
function publicUser(row) {
  if (!row) return undefined;
  const { id, phone, email, name, verified, created_at, avatar_url } = row;
  return { id, phone, email, name, verified, created_at, avatar_url: avatar_url || null };
}

function findUserByAccount(db, account) {
  if (!account) return undefined;
  return publicUser(db.prepare('SELECT * FROM users WHERE phone=? OR email=? LIMIT 1').get(account, account));
}

function findUserById(db, id) {
  return publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id));
}

/** 取密码哈希（仅供 auth 校验，不对外） */
function getPasswordHash(db, account) {
  const row = db.prepare('SELECT password_hash FROM users WHERE phone=? OR email=? LIMIT 1').get(account, account);
  return row?.password_hash;
}

/** P3+：更新用户密码（忘记密码重置流程） */
function updateUserPassword(db, userId, passwordHash) {
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash, userId);
}

/** P3+：吊销某用户全部会话（密码重置后强制所有终端重新登录） */
function deleteUserSessions(db, userId) {
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
}

/** 记录验证码发送；间隔窗口内重复发送抛 TOO_SOON（间隔可经 db.codeIntervalMs 覆盖，默认 60s） */
function saveEmailCode(db, email, code, expiresAt, now = Date.now()) {
  const interval = Number(db.codeIntervalMs) > 0 ? Number(db.codeIntervalMs) : 60_000;
  const last = lastCodeSentAt(db, email);
  if (last && now - last < interval) {
    const e = new Error('验证码发送过于频繁，请稍后再试');
    e.code = 'TOO_SOON';
    throw e;
  }
  db.prepare(
    `INSERT INTO email_codes(email,code,expires_at,attempts,sent_at) VALUES(?,?,?,0,?)
     ON CONFLICT(email) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at,
     attempts=0, sent_at=excluded.sent_at`,
  ).run(email, code, expiresAt, now);
}

function lastCodeSentAt(db, email) {
  const row = db.prepare('SELECT sent_at FROM email_codes WHERE email=?').get(email);
  return row?.sent_at || 0;
}

/** 校验验证码：OK / BAD_CODE / TOO_MANY / EXPIRED / NOT_FOUND */
function verifyEmailCode(db, email, code, now = Date.now()) {
  const row = db.prepare('SELECT * FROM email_codes WHERE email=?').get(email);
  if (!row) return 'NOT_FOUND';
  if (now > row.expires_at) {
    db.prepare('DELETE FROM email_codes WHERE email=?').run(email);
    return 'EXPIRED';
  }
  if ((row.attempts || 0) >= 5) return 'TOO_MANY';
  if (String(row.code) !== String(code)) {
    db.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE email=?').run(email);
    return (row.attempts || 0) + 1 >= 5 ? 'TOO_MANY' : 'BAD_CODE';
  }
  // 不删除记录：保留 sent_at 以维持 60s 发送间隔，仅清空 code 表示已消费
  db.prepare("UPDATE email_codes SET code='' WHERE email=?").run(email);
  return 'OK';
}

function createSession(db, userId, token, expiresAt) {
  db.prepare('INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,?)').run(token, userId, expiresAt);
}

/** 返回 user_id；过期或不存在返回 undefined */
function findSession(db, token, now = Date.now()) {
  const row = db.prepare('SELECT user_id,expires_at FROM sessions WHERE token=?').get(token);
  if (!row) return undefined;
  if (now > row.expires_at) {
    db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    return undefined;
  }
  return row.user_id;
}

function deleteSession(db, token) {
  db.prepare('DELETE FROM sessions WHERE token=?').run(token);
}

/**
 * 种子管理员账号（幂等）。
 * @returns {{created:boolean, plainPassword?:string}}
 */
function seedAdmin(db, { phone, email, name = '管理员', password = '' } = {}) {
  const existing = db.prepare('SELECT id FROM users WHERE phone=? OR email=? LIMIT 1').get(phone, email);
  if (existing) return { created: false };

  const plainPassword = password ? String(password) : generateStrongPassword();
  const hash = bcrypt.hashSync(plainPassword, BCRYPT_COST);
  db.prepare(
    'INSERT INTO users(phone,email,name,password_hash,verified,created_at) VALUES(?,?,?,?,1,?)',
  ).run(phone, email, name, hash, new Date().toISOString());

  // 仅在自动生成时回传明文供调用方显示一次；用户显式提供的密码不回传
  return password ? { created: true } : { created: true, plainPassword };
}

// ---------- P3：聊天与关系 ----------

/** 会话 upsert：room:<id> 或 dm:<小uid>:<大uid>，规范化去重 */
function upsertConversation(db, { type, roomId, userA, userB }) {
  let id;
  if (type === 'room') {
    id = `room:${roomId}`;
    db.prepare('INSERT OR IGNORE INTO conversations(id,type,room_id,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(id, 'room', roomId, Date.now(), Date.now());
  } else {
    const a = Math.min(userA, userB);
    const b = Math.max(userA, userB);
    id = `dm:${a}:${b}`;
    db.prepare('INSERT OR IGNORE INTO conversations(id,type,user_a,user_b,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id, 'dm', a, b, Date.now(), Date.now());
  }
  db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(Date.now(), id);
  return id;
}

/** 取会话下一个 seq（并发安全：在同连接事务内 MAX+1） */
function nextSeq(db, convId) {
  const row = db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM messages WHERE conv_id=?').get(convId);
  return row.n;
}

/** 追加消息；clientMid 去重，成功返回 message 行，重复返回 null */
function appendMessage(db, { convId, senderId, kind, content, meta, clientMid, seq, createdAt }) {
  if (clientMid) {
    const dup = db.prepare('SELECT id FROM messages WHERE conv_id=? AND client_mid=? LIMIT 1').get(convId, clientMid);
    if (dup) return null;
  }
  const info = db.prepare(
    'INSERT INTO messages(conv_id,sender_id,kind,content,meta,client_mid,seq,created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run(convId, senderId, kind, content ?? null, meta ? JSON.stringify(meta) : null, clientMid ?? null, seq, createdAt || new Date().toISOString());
  return listMessages(db, convId, { limit: 1 }).find((m) => m.id === Number(info.lastInsertRowid)) || null;
}

/** 按 seq 倒序取最近 N 条再正序返回；beforeSeq 用于增量 */
function listMessages(db, convId, { limit = 100, beforeSeq } = {}) {
  let rows;
  if (beforeSeq) {
    rows = db.prepare('SELECT * FROM messages WHERE conv_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(convId, beforeSeq, limit);
  } else {
    rows = db.prepare('SELECT * FROM messages WHERE conv_id=? ORDER BY seq DESC LIMIT ?').all(convId, limit);
  }
  return rows.reverse().map((r) => ({
    id: r.id, convId: r.conv_id, senderId: r.sender_id, kind: r.kind,
    content: r.content, meta: r.meta ? JSON.parse(r.meta) : null,
    clientMid: r.client_mid, seq: r.seq, createdAt: r.created_at,
  }));
}

/** 发送好友申请（规范化 a<b，记录 requester） */
function sendFriendRequest(db, from, to) {
  const a = Math.min(from, to);
  const b = Math.max(from, to);
  const existing = friendStatus(db, from, to);
  if (existing && existing.status !== 'rejected') return existing;
  db.prepare('INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(a, b, 'pending', from, Date.now(), Date.now());
  return friendStatus(db, from, to);
}

function acceptFriendRequest(db, accepter, requester) {
  const a = Math.min(accepter, requester);
  const b = Math.max(accepter, requester);
  db.prepare('UPDATE friendships SET status=?, updated_at=? WHERE user_a=? AND user_b=?')
    .run('accepted', Date.now(), a, b);
}

function blockFriend(db, from, to) {
  const a = Math.min(from, to);
  const b = Math.max(from, to);
  db.prepare('INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(a, b, 'blocked', from, Date.now(), Date.now());
}

/** 规范化查询好友关系 */
function friendStatus(db, u1, u2) {
  const a = Math.min(u1, u2);
  const b = Math.max(u1, u2);
  const row = db.prepare('SELECT status,requester FROM friendships WHERE user_a=? AND user_b=?').get(a, b);
  return row || null;
}

/** 好友列表（accepted 且未被拉黑） */
function listFriends(db, userId) {
  const rows = db.prepare(`
    SELECT u.id, u.name, u.phone, u.email,
      CASE WHEN f.user_a=? THEN f.remark_a ELSE f.remark_b END AS remark,
      CASE WHEN f.user_a=? THEN f.note_a ELSE f.note_b END AS note
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
    WHERE (f.user_a=? OR f.user_b=?) AND f.status='accepted'
  `).all(userId, userId, userId, userId, userId);
  return rows;
}

/** P8：保存我对某好友的备注（备注名 + 备注资料）；方向性写入 */
function setFriendRemark(db, userId, peerId, { remark, note } = {}) {
  const a = Math.min(userId, peerId);
  const b = Math.max(userId, peerId);
  const col = userId < peerId ? 'a' : 'b';
  const fields = [];
  const args = [];
  if (remark !== undefined) { fields.push(`remark_${col}=?`); args.push(String(remark).slice(0, 30)); }
  if (note !== undefined) { fields.push(`note_${col}=?`); args.push(String(note).slice(0, 500)); }
  if (!fields.length) return false;
  args.push(a, b);
  const info = db.prepare(`UPDATE friendships SET ${fields.join(', ')} WHERE user_a=? AND user_b=?`).run(...args);
  return info.changes > 0;
}

/** P8：好友个人资料（对方用户信息 + 我设置的备注） */
function getFriendProfile(db, userId, peerId) {
  const row = db.prepare(`
    SELECT u.id, u.name, u.phone, u.email, u.created_at, u.is_system,
      CASE WHEN f.user_a=? THEN f.remark_a ELSE f.remark_b END AS remark,
      CASE WHEN f.user_a=? THEN f.note_a ELSE f.note_b END AS note
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
    WHERE (f.user_a=? OR f.user_b=?) AND f.status='accepted' AND u.id=?
  `).get(userId, userId, userId, userId, userId, peerId);
  if (!row) return null;
  const { id, name, phone, email, created_at, is_system, remark, note } = row;
  return { id, name, phone, email, createdAt: created_at, isSystem: Boolean(is_system), remark: remark || '', note: note || '' };
}

// ---------- P6：已读水位与未读数 ----------

/** 标记会话已读到某 seq（只前进不后退） */
function markConvRead(db, convId, userId, seq) {
  db.prepare(`
    INSERT INTO conv_reads(conv_id,user_id,last_read_seq) VALUES(?,?,?)
    ON CONFLICT(conv_id,user_id) DO UPDATE SET last_read_seq=MAX(last_read_seq, excluded.last_read_seq)
  `).run(convId, userId, Number(seq) || 0);
}

/** 会话内某人未读条数（对方发的、seq 大于已读水位的消息） */
function unreadCount(db, convId, userId) {
  const row = db.prepare(`
    SELECT COUNT(*) AS n FROM messages
    WHERE conv_id=? AND sender_id!=?
      AND seq > COALESCE((SELECT last_read_seq FROM conv_reads WHERE conv_id=? AND user_id=?), 0)
  `).get(convId, userId, convId, userId);
  return row.n;
}

/** 当前用户的私聊会话列表：对端信息 + 最后一条消息 + 未读数（按更新时间倒序） */
function listDmConversations(db, userId) {
  const convs = db.prepare(`
    SELECT id, user_a, user_b, updated_at FROM conversations
    WHERE type='dm' AND (user_a=? OR user_b=?)
    ORDER BY updated_at DESC LIMIT 200
  `).all(userId, userId);
  const out = [];
  for (const conv of convs) {
    const peerId = conv.user_a === userId ? conv.user_b : conv.user_a;
    const peer = publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(peerId));
    if (!peer) continue;
    const rel = friendStatus(db, userId, peerId);
    if (!rel || rel.status !== 'accepted') continue; // 非好友会话不进列表
    const last = db.prepare(
      'SELECT sender_id,kind,content,meta,seq,created_at FROM messages WHERE conv_id=? ORDER BY seq DESC LIMIT 1',
    ).get(conv.id);
    out.push({
      convId: conv.id,
      peerId,
      peer,
      unread: unreadCount(db, conv.id, userId),
      updatedAt: conv.updated_at,
      last: last
        ? {
            mine: last.sender_id === userId,
            kind: last.kind,
            content: last.kind === 'image' ? '[图片]' : last.kind === 'file' ? '[文件]' : String(last.content ?? ''),
            createdAt: last.created_at,
          }
        : null,
    });
  }
  return out;
}

/** 导出某用户的全部私聊记录（按会话分组，消息升序），供「聊天记录导出」使用 */
function exportDmHistory(db, userId) {
  const convs = listDmConversations(db, userId);
  return convs.map((c) => ({
    conversationId: c.convId,
    peer: { id: c.peerId, name: c.peer?.name || '', phone: c.peer?.phone || '', email: c.peer?.email || '' },
    messages: db.prepare('SELECT * FROM messages WHERE conv_id=? ORDER BY seq ASC').all(c.convId).map((r) => ({
      id: r.id,
      senderId: r.sender_id,
      mine: r.sender_id === userId,
      kind: r.kind,
      content: r.content,
      meta: r.meta ? JSON.parse(r.meta) : null,
      seq: r.seq,
      createdAt: r.created_at,
    })),
  }));
}

/** 更新用户显示姓名（个人资料设置，保留兼容） */
function updateUserName(db, userId, name) {
  db.prepare('UPDATE users SET name=? WHERE id=?').run(String(name), userId);
  return publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(userId));
}

/** 查询手机或邮箱是否已被他人占用（改资料查重用） */
function accountTakenBy(db, { phone, email }, excludeUserId) {
  if (phone) {
    const r = db.prepare('SELECT id FROM users WHERE phone=? AND id!=?').get(phone, excludeUserId);
    if (r) return '手机号已被使用';
  }
  if (email) {
    const r = db.prepare('SELECT id FROM users WHERE email=? AND id!=?').get(email, excludeUserId);
    if (r) return '邮箱已被使用';
  }
  return null;
}

/** 全字段更新个人资料；调用方须已核验邮箱验证码 */
function updateUserProfile(db, userId, { name, phone, email } = {}) {
  const cur = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if (!cur) return undefined;
  const next = {
    name: name === undefined ? cur.name : String(name).trim(),
    phone: phone === undefined ? cur.phone : String(phone).trim(),
    email: email === undefined ? cur.email : String(email).trim(),
  };
  db.prepare('UPDATE users SET name=?, phone=?, email=? WHERE id=?')
    .run(next.name, next.phone, next.email, userId);
  return publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(userId));
}

/** 更新用户头像 URL（P11）；传 null 可恢复默认文字头像 */
function updateUserAvatar(db, userId, url) {
  const value = url ? String(url) : null;
  db.prepare('UPDATE users SET avatar_url=? WHERE id=?').run(value, userId);
  return publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(userId));
}

// ---------- P7：系统消息账号 ----------

/**
 * 系统账号默认值（所有人默认联系人，用于系统推送）。
 * 注意：这是「示例值」，生产部署应在 .env 用 SYSTEM_PHONE / SYSTEM_EMAIL / SYSTEM_NAME 覆盖；
 * 密码不设固定明文——未配置 SYSTEM_PASSWORD 时随机生成，只保存哈希。
 */
const SYSTEM_ACCOUNT = Object.freeze({
  phone: 'system',
  email: 'system@example.com',
  name: '系统消息',
});

/** 幂等创建系统账号，返回其 publicUser；密码用 bcrypt 哈希，未配置则随机 */
function seedSystemAccount(db, options = {}) {
  const cfg = { ...SYSTEM_ACCOUNT, ...options };
  let row = db.prepare('SELECT * FROM users WHERE phone=? OR email=? LIMIT 1')
    .get(cfg.phone, cfg.email);
  if (!row) {
    // 已有部署可能用别的手机/邮箱创建过系统账号：直接复用，避免升级后出现两个系统账号
    const legacy = db.prepare('SELECT * FROM users WHERE is_system=1 LIMIT 1').get();
    if (legacy) return publicUser(legacy);
  }
  if (!row) {
    const plain = cfg.password ? String(cfg.password) : generateStrongPassword(24);
    const hash = bcrypt.hashSync(plain, BCRYPT_COST);
    db.prepare('INSERT INTO users(phone,email,name,password_hash,verified,created_at,is_system) VALUES(?,?,?,?,1,?,1)')
      .run(cfg.phone, cfg.email, cfg.name, hash, new Date().toISOString());
    row = db.prepare('SELECT * FROM users WHERE phone=?').get(cfg.phone);
  } else if (!row.is_system) {
    db.prepare('UPDATE users SET is_system=1 WHERE id=?').run(row.id);
  }
  return publicUser(row);
}

/** 取系统账号 publicUser（不存在则返回 undefined） */
function getSystemAccount(db) {
  return publicUser(db.prepare('SELECT * FROM users WHERE is_system=1 LIMIT 1').get());
}

/** P9：判断账号/用户是否为系统账号（禁止真人登录，避免多人共享同一身份串消息） */
function isSystemAccount(db, { account, userId } = {}) {
  if (userId != null) {
    return Boolean(db.prepare('SELECT 1 FROM users WHERE id=? AND is_system=1 LIMIT 1').get(userId));
  }
  if (account) {
    return Boolean(db.prepare('SELECT 1 FROM users WHERE (phone=? OR email=?) AND is_system=1 LIMIT 1').get(account, account));
  }
  return false;
}

/** 让系统账号与某人成为好友（双向 accepted 关系），幂等 */
function linkSystemFriend(db, userId) {
  const sys = getSystemAccount(db);
  if (!sys || sys.id === userId) return;
  const a = Math.min(sys.id, userId);
  const b = Math.max(sys.id, userId);
  db.prepare(`INSERT OR IGNORE INTO friendships(user_a,user_b,status,requester,created_at,updated_at)
    VALUES(?,?,'accepted',?,?,?)`).run(a, b, sys.id, Date.now(), Date.now());
}

/** 给所有现存用户补上系统账号好友（迁移/启动时调用，幂等） */
function linkSystemFriendsAll(db) {
  const sys = getSystemAccount(db);
  if (!sys) return 0;
  const users = db.prepare('SELECT id FROM users WHERE id!=?').all(sys.id);
  for (const u of users) linkSystemFriend(db, u.id);
  return users.length;
}

// ---------- P7：通话/录音记录 ----------

/** 记录一条通话/录音（scope=dm 用 peerId，scope=meeting 用 roomId） */
function addCallRecord(db, { userId, scope, peerId, roomId, kind, startedAt, durationSec = 0, filePath = null }) {
  const info = db.prepare(
    `INSERT INTO call_records(user_id,scope,peer_id,room_id,kind,started_at,duration_sec,file_path,created_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(userId, scope, peerId ?? null, roomId ?? null, kind, startedAt, durationSec, filePath, Date.now());
  return getCallRecord(db, Number(info.lastInsertRowid));
}

function getCallRecord(db, id) {
  const r = db.prepare('SELECT * FROM call_records WHERE id=?').get(id);
  if (!r) return undefined;
  return {
    id: r.id, userId: r.user_id, scope: r.scope, peerId: r.peer_id, roomId: r.room_id,
    kind: r.kind, startedAt: r.started_at, durationSec: r.duration_sec,
    filePath: r.file_path, createdAt: r.created_at,
  };
}

/** 通话/录音记录查询条件（供列表与计数复用） */
function _callRecordWhere(userId, { q = '', scope = '' } = {}) {
  let where = ' WHERE cr.user_id=?';
  const args = [userId];
  if (scope) { where += ' AND cr.scope=?'; args.push(scope); }
  if (q) {
    where += ' AND (peer.name LIKE ? OR cr.room_id LIKE ? OR cr.kind LIKE ?)';
    const like = `%${q}%`;
    args.push(like, like, like);
  }
  return { where, args };
}

/** 某用户的通话/录音记录总数（分页用） */
function countCallRecords(db, userId, opts = {}) {
  const { where, args } = _callRecordWhere(userId, opts);
  const sql = `SELECT COUNT(*) AS n FROM call_records cr
    LEFT JOIN users peer ON peer.id = cr.peer_id${where}`;
  return Number(db.prepare(sql).get(...args)?.n || 0);
}

/** 某用户的通话/录音记录（可按关键词搜索对象名/会议号），联表补对象名；支持分页 offset */
function listCallRecords(db, userId, { q = '', scope = '', limit = 200, offset = 0 } = {}) {
  const { where, args } = _callRecordWhere(userId, { q, scope });
  let sql = `
    SELECT cr.*, peer.name AS peer_name, u.name AS user_name
    FROM call_records cr
    LEFT JOIN users peer ON peer.id = cr.peer_id
    LEFT JOIN users u ON u.id = cr.user_id${where}
    ORDER BY cr.started_at DESC LIMIT ? OFFSET ?`;
  args.push(limit, offset);
  return db.prepare(sql).all(...args).map((r) => ({
    id: r.id, userId: r.user_id, scope: r.scope, peerId: r.peer_id, roomId: r.room_id,
    kind: r.kind, startedAt: r.started_at, durationSec: r.duration_sec,
    filePath: r.file_path, createdAt: r.created_at,
    peerName: r.peer_name || null, hasFile: Boolean(r.file_path),
  }));
}

function updateCallRecordFile(db, id, filePath, durationSec) {
  if (durationSec !== undefined) {
    db.prepare('UPDATE call_records SET file_path=?, duration_sec=? WHERE id=?').run(filePath, durationSec, id);
  } else {
    db.prepare('UPDATE call_records SET file_path=? WHERE id=?').run(filePath, id);
  }
  return getCallRecord(db, id);
}

function deleteCallRecord(db, id, userId) {
  return db.prepare('DELETE FROM call_records WHERE id=? AND user_id=?').run(id, userId).changes > 0;
}

// ---------- P7：会议管理 ----------

/** 判断会议号是否"有效"（预定中或进行中） */
function isRoomActive(db, roomId) {
  const row = db.prepare(
    "SELECT id,status,scheduled_end FROM meetings WHERE room_id=? AND status IN ('scheduled','live')",
  ).get(roomId);
  if (!row) return false;
  // 预定会议过期后视为失效（结束时间已过 1 小时）
  if (row.status === 'scheduled' && row.scheduled_end && Date.now() - row.scheduled_end > 3600_000) return false;
  return true;
}

/** 创建会议；若会议号已被有效会议占用抛 code=ROOM_TAKEN */
function createMeeting(db, { roomId, topic, hostId, scheduledStart, scheduledEnd, passwordHash }) {
  if (isRoomActive(db, roomId)) {
    const e = new Error('会议号已被占用，请换一个');
    e.code = 'ROOM_TAKEN';
    throw e;
  }
  const existing = db.prepare('SELECT id FROM meetings WHERE room_id=?').get(roomId);
  if (existing) {
    // 复用历史会议号记录：重置为新的预定
    db.prepare(`UPDATE meetings SET topic=?,host_id=?,scheduled_start=?,scheduled_end=?,password_hash=?,
      status='scheduled',started_at=NULL,ended_at=NULL,created_at=? WHERE room_id=?`)
      .run(topic || '', hostId, scheduledStart || null, scheduledEnd || null, passwordHash || null, Date.now(), roomId);
  } else {
    db.prepare(`INSERT INTO meetings(room_id,topic,host_id,scheduled_start,scheduled_end,password_hash,status,created_at)
      VALUES(?,?,?,?,?,?,'scheduled',?)`)
      .run(roomId, topic || '', hostId, scheduledStart || null, scheduledEnd || null, passwordHash || null, Date.now());
  }
  return getMeeting(db, roomId);
}

function getMeeting(db, roomId) {
  const r = db.prepare(`
    SELECT m.*, u.name AS host_name FROM meetings m LEFT JOIN users u ON u.id=m.host_id WHERE m.room_id=?
  `).get(roomId);
  if (!r) return undefined;
  return {
    roomId: r.room_id, topic: r.topic, hostId: r.host_id, hostName: r.host_name,
    scheduledStart: r.scheduled_start, scheduledEnd: r.scheduled_end,
    hasPassword: Boolean(r.password_hash), passwordHash: r.password_hash,
    status: r.status, createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at,
  };
}

/** 会议开始（首人入会）；幂等 */
function startMeeting(db, roomId) {
  db.prepare("UPDATE meetings SET status='live', started_at=COALESCE(started_at,?) WHERE room_id=?").run(Date.now(), roomId);
  return getMeeting(db, roomId);
}

/** 会议结束（最后一人退出）；记录结束时间 */
function endMeeting(db, roomId) {
  db.prepare("UPDATE meetings SET status='ended', ended_at=? WHERE room_id=? AND status='live'").run(Date.now(), roomId);
  return getMeeting(db, roomId);
}

/** 生成不与有效会议重复的新会议号（6 位大写字母数字） */
function genUniqueRoomId(db) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let room = '';
    for (let i = 0; i < 6; i += 1) room += alphabet[crypto.randomInt(0, alphabet.length)];
    if (!isRoomActive(db, room)) return room;
  }
  // 极端兜底：时间戳后缀
  return `M${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

/** 会议列表（可按 host/状态过滤），供后台与预定列表；支持分页 offset。
 *  状态为展示用「有效状态」：预定中但结束时间已过 1 小时的会议按已结束展示，
 *  与 isRoomActive 的判定保持一致，避免列表显示预定中、加入却报不存在。 */
function listMeetings(db, { hostId, status, limit = 100, offset = 0 } = {}) {
  let sql = 'SELECT * FROM meetings WHERE 1=1';
  const args = [];
  if (hostId) { sql += ' AND host_id=?'; args.push(hostId); }
  if (status) { sql += ' AND status=?'; args.push(status); }
  sql += ' ORDER BY COALESCE(scheduled_start,created_at) DESC LIMIT ? OFFSET ?';
  args.push(limit, offset);
  return db.prepare(sql).all(...args).map((r) => {
    let st = r.status;
    if (st === 'scheduled' && r.scheduled_end && Date.now() - r.scheduled_end > 3600_000) st = 'ended';
    return {
      roomId: r.room_id, topic: r.topic, hostId: r.host_id,
      scheduledStart: r.scheduled_start, scheduledEnd: r.scheduled_end,
      hasPassword: Boolean(r.password_hash), status: st,
      createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at,
    };
  });
}

/** 会议总数（我的会议分页用） */
function countMeetings(db, { hostId } = {}) {
  let sql = 'SELECT COUNT(*) AS n FROM meetings WHERE 1=1';
  const args = [];
  if (hostId) { sql += ' AND host_id=?'; args.push(hostId); }
  return Number(db.prepare(sql).get(...args)?.n || 0);
}

function createContactGroup(db, userId, name) {  db.prepare('INSERT OR IGNORE INTO contact_groups(user_id,name) VALUES(?,?)').run(userId, name);
  const row = db.prepare('SELECT id FROM contact_groups WHERE user_id=? AND name=?').get(userId, name);
  return row.id;
}

function addFriendToGroup(db, groupId, userId) {
  db.prepare('INSERT OR IGNORE INTO group_members(group_id,user_id) VALUES(?,?)').run(groupId, userId);
}

function listContactGroups(db, userId) {
  const groups = db.prepare('SELECT id,name FROM contact_groups WHERE user_id=? ORDER BY id').all(userId);
  return groups.map((g) => ({
    ...g,
    members: db.prepare(`
      SELECT u.id,u.name FROM group_members gm JOIN users u ON u.id=gm.user_id WHERE gm.group_id=?
    `).all(g.id),
  }));
}

/** 按手机/邮箱/姓名模糊搜索用户（通讯录加好友） */
function findUsersByQuery(db, q) {
  if (!q) return [];
  const like = `%${q}%`;
  return db.prepare(
    'SELECT id,name,phone,email FROM users WHERE phone LIKE ? OR email LIKE ? OR name LIKE ? LIMIT 30',
  ).all(like, like, like);
}

function closeDb(db) {
  if (db && db.open) db.close();
}

// ---------- P8：聊聊（朋友圈式动态） ----------

/** 可见性：自己或好友发的动态对自己可见 */
function momentVisibleTo(db, userId, postId) {
  const post = db.prepare('SELECT user_id FROM moments_posts WHERE id=?').get(postId);
  if (!post) return null;
  if (post.user_id === userId) return post.user_id;
  const rel = db.prepare(
    "SELECT 1 FROM friendships WHERE status='accepted' AND ((user_a=? AND user_b=?) OR (user_a=? AND user_b=?))",
  ).get(Math.min(userId, post.user_id), Math.max(userId, post.user_id), Math.min(userId, post.user_id), Math.max(userId, post.user_id));
  return rel ? post.user_id : null;
}

function createMomentPost(db, userId, { content = '', images = [] } = {}) {
  // 只收服务端图片 URL（/api/moments/img/…）或 data URL（历史数据），杜绝任意 URL 注入
  const imgs = (Array.isArray(images) ? images : []).slice(0, 9)
    .map((s) => String(s || ''))
    .filter((s) => s.startsWith('data:') || /^\/api\/moments\/img\/[a-zA-Z0-9_]+\.[a-z]{3,4}$/.test(s));
  const info = db.prepare('INSERT INTO moments_posts(user_id,content,images,created_at) VALUES(?,?,?,?)')
    .run(userId, String(content || '').slice(0, 2000), JSON.stringify(imgs), Date.now());
  return db.prepare('SELECT * FROM moments_posts WHERE id=?').get(info.lastInsertRowid);
}

/** 动态流（自己 + 好友），倒序分页；带作者名、点赞列表、评论列表 */
function listMomentPosts(db, userId, { limit = 30, offset = 0 } = {}) {
  const rows = db.prepare(`
    SELECT p.*, u.name AS author_name
    FROM moments_posts p JOIN users u ON u.id = p.user_id
    WHERE p.user_id=? OR p.user_id IN (
      SELECT CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
      FROM friendships f WHERE f.status='accepted' AND (f.user_a=? OR f.user_b=?)
    )
    ORDER BY p.created_at DESC LIMIT ? OFFSET ?
  `).all(userId, userId, userId, userId, limit, offset);
  const likeStmt = db.prepare(`
    SELECT l.user_id, u.name FROM moments_likes l JOIN users u ON u.id = l.user_id
    WHERE l.post_id=? ORDER BY l.created_at`);
  const cmtStmt = db.prepare(`
    SELECT c.id, c.user_id, u.name AS user_name, c.content, c.created_at
    FROM moments_comments c JOIN users u ON u.id = c.user_id
    WHERE c.post_id=? ORDER BY c.created_at`);
  return rows.map((r) => ({
    id: r.id, userId: r.user_id, author: r.author_name,
    content: r.content, images: JSON.parse(r.images || '[]'),
    createdAt: r.created_at,
    likes: likeStmt.all(r.id).map((l) => ({ userId: l.user_id, name: l.name })),
    comments: cmtStmt.all(r.id).map((c) => ({
      id: c.id, userId: c.user_id, name: c.user_name, content: c.content, createdAt: c.created_at,
    })),
  }));
}

function deleteMomentPost(db, userId, postId) {
  if (!momentVisibleTo(db, userId, postId)) return false;
  const info = db.prepare('DELETE FROM moments_posts WHERE id=? AND user_id=?').run(postId, userId);
  if (info.changes) {
    db.prepare('DELETE FROM moments_likes WHERE post_id=?').run(postId);
    db.prepare('DELETE FROM moments_comments WHERE post_id=?').run(postId);
  }
  return info.changes > 0;
}

/** 点赞/取消点赞；返回 { liked, count } */
function toggleMomentLike(db, userId, postId) {
  if (!momentVisibleTo(db, userId, postId)) return null;
  const existing = db.prepare('SELECT 1 FROM moments_likes WHERE post_id=? AND user_id=?').get(postId, userId);
  if (existing) {
    db.prepare('DELETE FROM moments_likes WHERE post_id=? AND user_id=?').run(postId, userId);
  } else {
    db.prepare('INSERT INTO moments_likes(post_id,user_id,created_at) VALUES(?,?,?)').run(postId, userId, Date.now());
  }
  const count = db.prepare('SELECT COUNT(*) AS n FROM moments_likes WHERE post_id=?').get(postId).n;
  return { liked: !existing, count };
}

function addMomentComment(db, userId, postId, content) {
  if (!momentVisibleTo(db, userId, postId)) return null;
  const text = String(content || '').trim().slice(0, 500);
  if (!text) return null;
  const info = db.prepare('INSERT INTO moments_comments(post_id,user_id,content,created_at) VALUES(?,?,?,?)')
    .run(postId, userId, text, Date.now());
  return db.prepare('SELECT id FROM moments_comments WHERE id=?').get(info.lastInsertRowid);
}

/** 删除评论：评论者本人或动态作者可删 */
function deleteMomentComment(db, userId, commentId) {
  const c = db.prepare('SELECT post_id, user_id FROM moments_comments WHERE id=?').get(commentId);
  if (!c) return false;
  const post = db.prepare('SELECT user_id FROM moments_posts WHERE id=?').get(c.post_id);
  if (c.user_id !== userId && post?.user_id !== userId) return false;
  db.prepare('DELETE FROM moments_comments WHERE id=?').run(commentId);
  return true;
}

/** CLI 入口：node lib/db.js [dataDir]，打印种子强密码一次 */
if (require.main === module) {
  const { loadConfig } = require('./config');
  const config = loadConfig();
  const dataDir = process.argv[2] || config.data.dir;
  const db = createDb({ dataDir });
  migrate(db);
  const result = seedAdmin(db, config.auth.seed);
  seedSystemAccount(db, config.auth.system);
  closeDb(db);
  if (!result.created) {
    console.log('[db] 管理员账号已存在，跳过。');
  } else if (result.plainPassword) {
    console.log('\n========================================');
    console.log('[db] 管理员账号已创建（密码仅显示这一次）：');
    console.log(`     手机：${config.auth.seed.phone}`);
    console.log(`     邮箱：${config.auth.seed.email}`);
    console.log(`     密码：${result.plainPassword}`);
    console.log('  请立即保存到安全位置，此后无法再次查看明文。');
    console.log('========================================\n');
  } else {
    console.log('[db] 管理员账号已创建（使用 SEED_PASSWORD）。');
  }
}

module.exports = {
  createDb, migrate, seedAdmin, closeDb, generateStrongPassword,
  createUser, findUserByAccount, findUserById, getPasswordHash, publicUser,
  saveEmailCode, lastCodeSentAt, verifyEmailCode,
  createSession, findSession, deleteSession,
  updateUserPassword, deleteUserSessions,
  updateUserProfile, updateUserAvatar, accountTakenBy,
  seedSystemAccount, getSystemAccount, isSystemAccount, linkSystemFriend, linkSystemFriendsAll, SYSTEM_ACCOUNT,
  addCallRecord, getCallRecord, listCallRecords, countCallRecords, updateCallRecordFile, deleteCallRecord,
  isRoomActive, createMeeting, getMeeting, startMeeting, endMeeting, genUniqueRoomId, listMeetings, countMeetings,
  upsertConversation, nextSeq, appendMessage, listMessages,
  sendFriendRequest, acceptFriendRequest, blockFriend, friendStatus, listFriends,
  setFriendRemark, getFriendProfile,
  createMomentPost, listMomentPosts, deleteMomentPost, toggleMomentLike, addMomentComment, deleteMomentComment,
  markConvRead, unreadCount, listDmConversations, exportDmHistory, updateUserName,
  createContactGroup, addFriendToGroup, listContactGroups, findUsersByQuery,
};
