'use strict';

/**
 * SQLite 数据层（P1）
 * ------------------------------------------------------------------
 * - createDb：连接 DATA_DIR/webth.db（或 :memory:），开启 WAL 与外键约束。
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
function createDb({ dataDir = './data', filename = 'webth.db', codeIntervalMs } = {}) {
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
      created_at TEXT NOT NULL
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
    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conv_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_conv_mid ON messages(conv_id, client_mid);
    CREATE INDEX IF NOT EXISTS idx_email_codes_expires ON email_codes(expires_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_pair ON conversations(user_a, user_b);
  `);
  // email_codes 在 P1 初始建表时没有 sent_at（发送间隔）；幂等补列以兼容已有库
  const cols = db.prepare('PRAGMA table_info(email_codes)').all().map((r) => r.name);
  if (!cols.includes('sent_at')) {
    db.exec('ALTER TABLE email_codes ADD COLUMN sent_at INTEGER DEFAULT 0');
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
  const { id, phone, email, name, verified, created_at } = row;
  return { id, phone, email, name, verified, created_at };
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
    SELECT u.id, u.name, u.phone, u.email FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
    WHERE (f.user_a=? OR f.user_b=?) AND f.status='accepted'
  `).all(userId, userId, userId);
  return rows;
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

/** 更新用户显示姓名（个人资料设置） */
function updateUserName(db, userId, name) {
  db.prepare('UPDATE users SET name=? WHERE id=?').run(String(name), userId);
  return publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(userId));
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

/** CLI 入口：node lib/db.js [dataDir]，打印种子强密码一次 */
if (require.main === module) {
  const { loadConfig } = require('./config');
  const config = loadConfig();
  const dataDir = process.argv[2] || config.data.dir;
  const db = createDb({ dataDir });
  migrate(db);
  const result = seedAdmin(db, config.auth.seed);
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
  upsertConversation, nextSeq, appendMessage, listMessages,
  sendFriendRequest, acceptFriendRequest, blockFriend, friendStatus, listFriends,
  markConvRead, unreadCount, listDmConversations, exportDmHistory, updateUserName,
  createContactGroup, addFriendToGroup, listContactGroups, findUsersByQuery,
};
