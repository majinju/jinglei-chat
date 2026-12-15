'use strict';

/**
 * 数据层（P1，P16 重构为「二选一」）
 * ------------------------------------------------------------------
 * - 本地/单机：SQLite 文件库（DATA_DIR/jinglei-chat.db）
 * - 生产：MySQL 直连（配置 MYSQL_HOST 即切换）
 *
 * P16 变化：**不再有 SQLite 内存镜像**。旧实现把 MySQL 全量载入内存库、
 * 写操作先写内存再异步写穿，导致「直接改库不生效」「镜像与 MySQL 自增 id 分叉」
 * 等问题，且直接改库必须重启进程。现在两种库都是唯一权威数据源。
 *
 * 所有导出函数都是 async（SQLite 驱动内部同步，外观统一 Promise）。
 * 写操作经 `locked()` 串行化：db.js 里多处是「先读后写」（取 seq 再插入、
 * 查验证码再累加次数），并发交错会破坏 seq 单调性与未读数。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const { openDatabase, createSqliteDriver, createMysqlDriver } = require('./driver');
const { MYSQL_DDL } = require('./schema-mysql');

const BCRYPT_COST = 10;

/** 账号类型：1 普通账号，2 系统账号，3 智能体，4 网关账号（users.account_type） */
const ACCOUNT_TYPE = Object.freeze({ NORMAL: 1, SYSTEM: 2, AGENT: 3, GATEWAY: 4 });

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

// ---------- 写串行化 ----------
// 只包「最内层写函数」，外层组合函数（如 linkSystemFriendsAll）不再加锁，
// 否则会自己等自己造成死锁。
let writeChain = Promise.resolve();
function locked(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(() => {}, () => {});
  return run;
}

/**
 * 创建数据库连接。
 * - 传 mysql（含 host）→ MySQL 直连（返回 Promise 型驱动，连接池懒建）
 * - 否则 → SQLite 文件库（同步返回，测试里可直接用）
 *
 * 注意：本函数**不是** async——SQLite 分支必须同步返回，
 * 否则测试里 `const db = createDb(...)` 拿到的是 Promise。
 * 调用方写 `await createDb(...)` 对两种返回值都成立。
 */
function createDb({ dataDir = './data', filename = 'jinglei-chat.db', codeIntervalMs, mysql: mysqlCfg } = {}) {
  if (mysqlCfg && (mysqlCfg.host || mysqlCfg.enabled)) {
    return createMysqlDriver(mysqlCfg, { codeIntervalMs });
  }
  if (dataDir === ':memory:') return createSqliteDriver({ file: ':memory:', codeIntervalMs });
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, filename);
  return createSqliteDriver({ file, codeIntervalMs });
}

/** MySQL 模式：幂等建表 + 补列 */
async function ensureMySqlSchema(db) {
  // 驱动层 exec 支持多语句拆分兜底
  await db.exec(MYSQL_DDL);
  // 老库缺列时补齐（MySQL 没有 ADD COLUMN IF NOT EXISTS）
  const extra = [
    { table: 'users', column: 'avatar_url', ddl: 'VARCHAR(191) NULL' },
    { table: 'users', column: 'account_type', ddl: 'INT NOT NULL DEFAULT 1' },
    { table: 'friendships', column: 'remark_a', ddl: 'TEXT NULL' },
    { table: 'friendships', column: 'note_a', ddl: 'TEXT NULL' },
    { table: 'friendships', column: 'remark_b', ddl: 'TEXT NULL' },
    { table: 'friendships', column: 'note_b', ddl: 'TEXT NULL' },
    { table: 'duty_tickets', column: 'target_user_id', ddl: 'BIGINT NOT NULL DEFAULT 0' },
    { table: 'duty_tickets', column: 'parent_origin', ddl: "VARCHAR(512) NOT NULL DEFAULT ''" },
    { table: 'duty_callers', column: 'device_user_id', ddl: 'BIGINT NOT NULL DEFAULT 0' },
    { table: 'model_providers', column: 'fetched_models_json', ddl: 'TEXT NULL' },
    { table: 'chat_groups', column: 'description', ddl: "VARCHAR(500) NOT NULL DEFAULT ''" },
    { table: 'agents', column: 'memory_rules_json', ddl: "TEXT NULL" },
  ];
  for (const { table, column, ddl } of extra) {
    const rows = await db.query(
      'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
      [table, column],
    );
    if (!rows.length) {
      try {
        await db.exec(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
        console.warn(`[MySQL] 已为 ${table} 补列 ${column}`);
      } catch (err) {
        // 多实例同时启动时可能都读到「缺列」，后一个会撞重复列错误；幂等忽略
        if (!/Duplicate column name|ER_DUP_FIELDNAME/i.test(err.message)) throw err;
      }
    }
  }
  // 旧列回填后删除：is_system=1 → account_type=2，is_gateway=1 → account_type=4。
  // 仅当旧列存在时执行；重复迁移自动跳过。
  const legacy = await db.query(
    'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME IN (?,?)',
    ['users', 'is_system', 'is_gateway'],
  );
  const legacyCols = new Set(legacy.map((r) => r.COLUMN_NAME));
  if (legacyCols.has('is_system')) {
    await db.exec('UPDATE users SET account_type=2 WHERE is_system=1');
    await db.exec('ALTER TABLE `users` DROP COLUMN `is_system`');
  }
  if (legacyCols.has('is_gateway')) {
    await db.exec('UPDATE users SET account_type=4 WHERE is_gateway=1');
    await db.exec('ALTER TABLE `users` DROP COLUMN `is_gateway`');
  }
  // 大数据量支撑：MySQL 没有 ADD INDEX IF NOT EXISTS，重复索引直接忽略
  const indexes = [
    ['duty_groups', 'idx_duty_groups_flag', 'flag'],
    ['duty_members', 'idx_duty_members_user', 'user_id'],
    ['duty_members', 'idx_duty_members_group', 'group_id'],
  ];
  for (const [table, name, column] of indexes) {
    try {
      await db.exec(`ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (\`${column}\`)`);
    } catch (err) {
      if (!/Duplicate key name|ER_DUP_KEYNAME/i.test(err.message)) throw err;
    }
  }
}

/** 幂等迁移：SQLite 走本地 DDL；MySQL 走 schema-mysql 的 DDL */
function migrate(db) {
  // MySQL 建表是异步的（返回 Promise）；SQLite 全同步，调用方可直接使用
  if (db.dialect === 'mysql') return ensureMySqlSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      verified INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      avatar_url TEXT,
      account_type INTEGER NOT NULL DEFAULT 1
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
    -- P17：持久群聊（通讯录分组 group_members 不是群聊，勿混用）
    CREATE TABLE IF NOT EXISTS chat_groups(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      owner_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_group_members(
      group_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, user_id)
    );
    -- P21：智能体记忆——按 (终端用户, 智能体账号) 隔离，每个用户独立
    CREATE TABLE IF NOT EXISTS agent_memories(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      agent_user_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_memories_pair ON agent_memories(user_id, agent_user_id);
    -- P23：LangGraph 人工确认记录与图状态，持久化以支持服务重启后继续审批
    CREATE TABLE IF NOT EXISTS agent_approval_state(
      id INTEGER PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_graph_state(
      id INTEGER PRIMARY KEY,
      storage_json TEXT NOT NULL,
      writes_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    -- P24：管理员可视化编排的流程定义；按 agent_user_id 绑定智能体，与终端用户账号无关
    CREATE TABLE IF NOT EXISTS agent_flows(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      agent_user_id INTEGER NOT NULL DEFAULT 0,
      definition_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_flows_agent ON agent_flows(agent_user_id);
    -- 智能体参会（Phase 0）：虚拟与会者生命周期 + 发言轨迹；不写 sessions、不生成登录凭证
    CREATE TABLE IF NOT EXISTS agent_participations(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_user_id INTEGER NOT NULL,
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'PRESENT',
      role TEXT NOT NULL DEFAULT 'guest',
      joined_at INTEGER NOT NULL,
      last_spoke_at INTEGER,
      ended_at INTEGER,
      meta_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_agent_part_scope ON agent_participations(scope, scope_id, ended_at);
    CREATE TABLE IF NOT EXISTS agent_speech_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participation_id INTEGER NOT NULL,
      direction TEXT NOT NULL,
      transcript TEXT,
      reply TEXT,
      asr_ms INTEGER NOT NULL DEFAULT 0,
      llm_ms INTEGER NOT NULL DEFAULT 0,
      tts_ms INTEGER NOT NULL DEFAULT 0,
      segments_json TEXT NOT NULL DEFAULT '[]',
      degraded_code TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_speech_part ON agent_speech_events(participation_id, created_at);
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
    -- 值守中心：呼叫标志 / 账号组 / 组员上岗状态 / 按呼叫方路由 / 一次性登录票据
    CREATE TABLE IF NOT EXISTS duty_flags(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flag TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      default_group TEXT NOT NULL DEFAULT 'default',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS duty_groups(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flag TEXT NOT NULL,
      name TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      UNIQUE (flag, name)
    );
    CREATE TABLE IF NOT EXISTS duty_members(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      on_duty INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 0,
      last_assigned_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE (group_id, user_id)
    );
    -- 服务单位下的网关设备（被服务账号）。group_name = 呼进来落哪个坐席。
    CREATE TABLE IF NOT EXISTS duty_callers(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flag TEXT NOT NULL,
      caller_account TEXT NOT NULL,
      group_name TEXT NOT NULL,
      device_user_id INTEGER NOT NULL DEFAULT 0,
      UNIQUE (flag, caller_account)
    );
    -- 上万服务单位 / 每单位数百坐席：列表与路由全走索引，避免全表扫
    CREATE INDEX IF NOT EXISTS idx_duty_groups_flag ON duty_groups(flag);
    CREATE INDEX IF NOT EXISTS idx_duty_members_user ON duty_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_duty_members_group ON duty_members(group_id);
    CREATE INDEX IF NOT EXISTS idx_duty_callers_flag ON duty_callers(flag);
    CREATE INDEX IF NOT EXISTS idx_duty_callers_account ON duty_callers(caller_account);
    CREATE TABLE IF NOT EXISTS duty_tickets(
      ticket_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      flag TEXT NOT NULL DEFAULT 'duty',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      target_user_id INTEGER NOT NULL DEFAULT 0,
      parent_origin TEXT NOT NULL DEFAULT ''
    );
    -- 智能体：配置与关联的聊天身份（users.account_type=3）
    CREATE TABLE IF NOT EXISTS agents(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      avatar_url TEXT,
      system_prompt TEXT,
      model TEXT,
      temperature REAL DEFAULT 0.7,
      max_tokens INTEGER DEFAULT 1024,
      tools_json TEXT DEFAULT '[]',
      welcome_message TEXT,
      automation_json TEXT DEFAULT '[]',
      memory_rules_json TEXT DEFAULT '{}',
      enabled INTEGER DEFAULT 1,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- 模型供应商配置：智能体模型下拉与调用凭据的唯一动态来源
    CREATE TABLE IF NOT EXISTS model_providers(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      base_url TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      models_json TEXT NOT NULL DEFAULT '[]',
      fetched_models_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER DEFAULT 1,
      is_default INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skills(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      content TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_servers(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      command TEXT NOT NULL,
      args_json TEXT DEFAULT '[]',
      cwd TEXT,
      env_json TEXT DEFAULT '{}',
      enabled INTEGER DEFAULT 1,
      tools_json TEXT DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  // P30：票据记录「按账号直呼」的被叫，浏览器无需再拿密钥查账号目录
  const ticketCols = db.pragma('table_info(duty_tickets)').map((r) => r.name);
  if (!ticketCols.includes('target_user_id')) {
    db.exec('ALTER TABLE duty_tickets ADD COLUMN target_user_id INTEGER NOT NULL DEFAULT 0');
  }
  // 票据绑定可信父窗口 origin（postMessage 入站/出站校验；空 = 仅同源）
  if (!ticketCols.includes('parent_origin')) {
    db.exec("ALTER TABLE duty_tickets ADD COLUMN parent_origin TEXT NOT NULL DEFAULT ''");
  }
  // 服务单位设备表：设备账号 id 落库，避免每次按手机号/邮箱反查
  const callerCols = db.pragma('table_info(duty_callers)').map((r) => r.name);
  if (!callerCols.includes('device_user_id')) {
    db.exec('ALTER TABLE duty_callers ADD COLUMN device_user_id INTEGER NOT NULL DEFAULT 0');
    db.exec(`UPDATE duty_callers SET device_user_id = COALESCE(
      (SELECT id FROM users WHERE users.phone = duty_callers.caller_account LIMIT 1), 0)`);
  }
  // email_codes 在 P1 初始建表时没有 sent_at（发送间隔）；幂等补列以兼容已有库
  const cols = db.pragma('table_info(email_codes)').map((r) => r.name);
  if (!cols.includes('sent_at')) {
    db.exec('ALTER TABLE email_codes ADD COLUMN sent_at INTEGER DEFAULT 0');
  }
  // 账号类型：account_type 单一字段（1普通 2系统 3智能体 4网关）。
  // 老库可能仍有 is_system / is_gateway：先补列、回填，再删旧列；可重复执行。
  const userCols = db.pragma('table_info(users)').map((r) => r.name);
  if (!userCols.includes('account_type')) {
    db.exec('ALTER TABLE users ADD COLUMN account_type INTEGER NOT NULL DEFAULT 1');
  }
  if (userCols.includes('is_system')) {
    db.exec('UPDATE users SET account_type=2 WHERE is_system=1');
    db.exec('ALTER TABLE users DROP COLUMN is_system');
  }
  if (userCols.includes('is_gateway')) {
    db.exec('UPDATE users SET account_type=4 WHERE is_gateway=1');
    db.exec('ALTER TABLE users DROP COLUMN is_gateway');
  }
  // P11：用户头像（服务端图片 URL），幂等补列兼容老库
  if (!userCols.includes('avatar_url')) {
    db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT');
  }
  // P8：friendships 增加双向备注（remark=备注名称，note=备注资料）；幂等补列
  const friendCols = db.pragma('table_info(friendships)').map((r) => r.name);
  for (const col of ['remark_a', 'note_a', 'remark_b', 'note_b']) {
    if (!friendCols.includes(col)) {
      db.exec(`ALTER TABLE friendships ADD COLUMN ${col} TEXT`);
    }
  }
  // P19：群描述
  const groupCols = db.pragma('table_info(chat_groups)').map((r) => r.name);
  if (!groupCols.includes('description')) {
    db.exec("ALTER TABLE chat_groups ADD COLUMN description TEXT NOT NULL DEFAULT ''");
  }
  // P22：智能体记忆维护规则
  const agentCols = db.pragma('table_info(agents)').map((r) => r.name);
  if (!agentCols.includes('memory_rules_json')) {
    db.exec("ALTER TABLE agents ADD COLUMN memory_rules_json TEXT DEFAULT '{}'");
  }
}

// ---------- P1：用户与鉴权 ----------

/** 创建用户；唯一约束冲突抛带 code=DUP 的错误 */
async function createUser(db, { phone, email, name, passwordHash }) {
  return locked(async () => {
    try {
      const info = await db.prepare(
        'INSERT INTO users(phone,email,name,password_hash,verified,created_at) VALUES(?,?,?,?,1,?)',
      ).run(phone, email, name, passwordHash, new Date().toISOString());
      return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid));
    } catch (err) {
      if (/UNIQUE|Duplicate/i.test(err.message)) {
        const e = new Error('手机号或邮箱已被注册');
        e.code = 'DUP';
        throw e;
      }
      throw err;
    }
  });
}

/** 对外用户对象：剔除敏感字段 */
function publicUser(row) {
  if (!row) return undefined;
  const { id, phone, email, name, verified, created_at, avatar_url, account_type } = row;
  return { id, phone, email, name, verified, created_at, avatar_url: avatar_url || null, accountType: Number(account_type) || 1 };
}

async function findUserByAccount(db, account) {
  if (!account) return undefined;
  return publicUser(await db.prepare('SELECT * FROM users WHERE phone=? OR email=? LIMIT 1').get(account, account));
}

async function findUserById(db, id) {
  return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(id));
}

/** 取密码哈希（仅供 auth 校验，不对外） */
async function getPasswordHash(db, account) {
  const row = await db.prepare('SELECT password_hash FROM users WHERE phone=? OR email=? LIMIT 1').get(account, account);
  return row?.password_hash;
}

/** P3+：更新用户密码（忘记密码重置流程） */
async function updateUserPassword(db, userId, passwordHash) {
  return locked(() => db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash, userId));
}

/** P3+：吊销某用户全部会话（密码重置后强制所有终端重新登录） */
async function deleteUserSessions(db, userId) {
  return locked(() => db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId));
}

/** 记录验证码发送；间隔窗口内重复发送抛 TOO_SOON（间隔可经 db.codeIntervalMs 覆盖，默认 60s） */
async function saveEmailCode(db, email, code, expiresAt, now = Date.now()) {
  return locked(async () => {
    const interval = Number(db.codeIntervalMs) > 0 ? Number(db.codeIntervalMs) : 60_000;
    const last = await lastCodeSentAt(db, email);
    if (last && now - last < interval) {
      const e = new Error('验证码发送过于频繁，请稍后再试');
      e.code = 'TOO_SOON';
      throw e;
    }
    await db.prepare(
      `INSERT INTO email_codes(email,code,expires_at,attempts,sent_at) VALUES(?,?,?,0,?)
       ON CONFLICT(email) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at,
       attempts=0, sent_at=excluded.sent_at`,
    ).run(email, code, expiresAt, now);
  });
}

async function lastCodeSentAt(db, email) {
  const row = await db.prepare('SELECT sent_at FROM email_codes WHERE email=?').get(email);
  return row?.sent_at || 0;
}

/** 校验验证码：OK / BAD_CODE / TOO_MANY / EXPIRED / NOT_FOUND */
async function verifyEmailCode(db, email, code, now = Date.now()) {
  return locked(async () => {
    const row = await db.prepare('SELECT * FROM email_codes WHERE email=?').get(email);
    if (!row) return 'NOT_FOUND';
    if (now > row.expires_at) {
      await db.prepare('DELETE FROM email_codes WHERE email=?').run(email);
      return 'EXPIRED';
    }
    if ((row.attempts || 0) >= 5) return 'TOO_MANY';
    if (String(row.code) !== String(code)) {
      await db.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE email=?').run(email);
      return (row.attempts || 0) + 1 >= 5 ? 'TOO_MANY' : 'BAD_CODE';
    }
    // 不删除记录：保留 sent_at 以维持 60s 发送间隔，仅清空 code 表示已消费
    await db.prepare("UPDATE email_codes SET code='' WHERE email=?").run(email);
    return 'OK';
  });
}

async function createSession(db, userId, token, expiresAt) {
  return locked(() => db.prepare('INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,?)').run(token, userId, expiresAt));
}

/** 返回 user_id；过期或不存在返回 undefined */
async function findSession(db, token, now = Date.now()) {
  if (!token) return undefined;
  return locked(async () => {
    const row = await db.prepare('SELECT user_id,expires_at FROM sessions WHERE token=?').get(token);
    if (!row) return undefined;
    if (now > row.expires_at) {
      await db.prepare('DELETE FROM sessions WHERE token=?').run(token);
      return undefined;
    }
    return row.user_id;
  });
}

async function deleteSession(db, token) {
  return locked(() => db.prepare('DELETE FROM sessions WHERE token=?').run(token));
}

/**
 * 种子管理员账号（幂等）。
 * @returns {{created:boolean, plainPassword?:string}}
 */
async function seedAdmin(db, { phone, email, name = '管理员', password = '' } = {}) {
  return locked(async () => {
    const existing = await db.prepare('SELECT id FROM users WHERE phone=? OR email=? LIMIT 1').get(phone, email);
    if (existing) return { created: false };

    const plainPassword = password ? String(password) : generateStrongPassword();
    const hash = bcrypt.hashSync(plainPassword, BCRYPT_COST);
    await db.prepare(
      'INSERT INTO users(phone,email,name,password_hash,verified,created_at) VALUES(?,?,?,?,1,?)',
    ).run(phone, email, name, hash, new Date().toISOString());

    // 仅在自动生成时回传明文供调用方显示一次；用户显式提供的密码不回传
    return password ? { created: true } : { created: true, plainPassword };
  });
}

// ---------- P3：聊天与关系 ----------

/** 会话 upsert：room:<id> 或 dm:<小uid>:<大uid>，规范化去重 */
async function upsertConversation(db, { type, roomId, userA, userB }) {
  return locked(async () => {
    let id;
    if (type === 'room') {
      id = `room:${roomId}`;
      await db.prepare('INSERT OR IGNORE INTO conversations(id,type,room_id,created_at,updated_at) VALUES(?,?,?,?,?)')
        .run(id, 'room', roomId, Date.now(), Date.now());
    } else {
      const a = Math.min(userA, userB);
      const b = Math.max(userA, userB);
      id = `dm:${a}:${b}`;
      await db.prepare('INSERT OR IGNORE INTO conversations(id,type,user_a,user_b,created_at,updated_at) VALUES(?,?,?,?,?,?)')
        .run(id, 'dm', a, b, Date.now(), Date.now());
    }
    await db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(Date.now(), id);
    return id;
  });
}

// ---------- P17：持久群聊 ----------
/** 建群：创建者自动成为群主，成员去重；会话 id 为 grp:<gid> */
async function createChatGroup(db, { name, description = '', ownerId, memberIds = [] }) {
  const title = String(name || '').trim();
  if (!title) throw new Error('群名称不能为空');
  const desc = String(description || '').trim().slice(0, 500);
  return locked(async () => {
    const ts = Date.now();
    const info = await db.prepare('INSERT INTO chat_groups(name,description,owner_id,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(title, desc, ownerId, ts, ts);
    const gid = Number(info.lastInsertRowid);
    const ids = [Number(ownerId), ...memberIds.map(Number)].filter((x) => Number.isInteger(x) && x > 0);
    for (const uid of new Set(ids)) {
      await db.prepare('INSERT OR IGNORE INTO chat_group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)')
        .run(gid, uid, uid === Number(ownerId) ? 'owner' : 'member', ts);
    }
    await db.prepare('INSERT OR IGNORE INTO conversations(id,type,created_at,updated_at) VALUES(?,?,?,?)')
      .run(`grp:${gid}`, 'grp', ts, ts);
    return getChatGroup(db, gid, ownerId);
  });
}

async function isChatGroupMember(db, gid, userId) {
  const row = await db.prepare('SELECT 1 AS x FROM chat_group_members WHERE group_id=? AND user_id=? LIMIT 1').get(gid, userId);
  return !!row;
}

async function getChatGroup(db, gid, userId) {
  const row = await db.prepare('SELECT * FROM chat_groups WHERE id=?').get(gid);
  if (!row) return null;
  const members = await db.prepare(`SELECT gm.user_id, gm.role, gm.joined_at, u.name, u.avatar_url, u.account_type
    FROM chat_group_members gm LEFT JOIN users u ON u.id=gm.user_id
    WHERE gm.group_id=? ORDER BY gm.role='owner' DESC, gm.joined_at, gm.user_id`).all(gid);
  return {
    id: row.id, name: row.name, description: row.description || '', ownerId: row.owner_id,
    createdAt: row.created_at, updatedAt: row.updated_at,
    memberCount: members.length,
    members: members.map((m) => ({
      userId: m.user_id, name: m.name || String(m.user_id), avatarUrl: m.avatar_url || '',
      role: m.role, joinedAt: m.joined_at, accountType: m.account_type,
    })),
    isMember: userId ? members.some((m) => m.user_id === Number(userId)) : false,
    myRole: members.find((m) => m.user_id === Number(userId))?.role || '',
  };
}

async function listChatGroups(db, userId) {
  const rows = await db.prepare(`SELECT g.* FROM chat_groups g
    JOIN chat_group_members gm ON gm.group_id=g.id WHERE gm.user_id=?
    ORDER BY g.updated_at DESC`).all(userId);
  const out = [];
  for (const g of rows) {
    const convId = `grp:${g.id}`;
    const last = await listMessages(db, convId, { limit: 1 });
    out.push({
      id: g.id, name: g.name, description: g.description || '', ownerId: g.owner_id,
      createdAt: g.created_at, updatedAt: g.updated_at,
      memberCount: (await db.prepare('SELECT COUNT(*) n FROM chat_group_members WHERE group_id=?').get(g.id)).n,
      convId, last: last[0] || null, unread: await unreadCount(db, convId, userId),
    });
  }
  return out;
}

async function addChatGroupMembers(db, gid, userIds, byUserId) {
  return locked(async () => {
    const me = await db.prepare('SELECT role FROM chat_group_members WHERE group_id=? AND user_id=?').get(gid, byUserId);
    if (!me || !['owner', 'admin'].includes(me.role)) throw new Error('只有群主/管理员可邀请成员');
    const ts = Date.now();
    for (const uid of new Set((userIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))) {
      await db.prepare('INSERT OR IGNORE INTO chat_group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)')
        .run(gid, uid, 'member', ts);
    }
    await db.prepare('UPDATE chat_groups SET updated_at=? WHERE id=?').run(ts, gid);
    return getChatGroup(db, gid, byUserId);
  });
}

/** 修改群名称/描述：仅群主或管理员 */
async function updateChatGroup(db, gid, userId, { name, description }) {
  return locked(async () => {
    const me = await db.prepare('SELECT role FROM chat_group_members WHERE group_id=? AND user_id=?').get(gid, userId);
    if (!me || !['owner', 'admin'].includes(me.role)) throw new Error('只有群主/管理员可修改群信息');
    const sets = [];
    const args = [];
    if (name !== undefined) {
      const title = String(name).trim();
      if (!title) throw new Error('群名称不能为空');
      sets.push('name=?'); args.push(title.slice(0, 100));
    }
    if (description !== undefined) {
      sets.push('description=?'); args.push(String(description || '').trim().slice(0, 500));
    }
    if (!sets.length) return getChatGroup(db, gid, userId);
    sets.push('updated_at=?'); args.push(Date.now(), gid);
    await db.prepare(`UPDATE chat_groups SET ${sets.join(',')} WHERE id=?`).run(...args);
    return getChatGroup(db, gid, userId);
  });
}

/** 移除群成员：群主可移除任意非群主成员；管理员可移除普通成员；不可移除自己（请解散） */
async function removeChatGroupMember(db, gid, userId, targetId) {
  return locked(async () => {
    const me = await db.prepare('SELECT role FROM chat_group_members WHERE group_id=? AND user_id=?').get(gid, userId);
    if (!me || !['owner', 'admin'].includes(me.role)) throw new Error('只有群主/管理员可移除成员');
    const target = await db.prepare('SELECT role FROM chat_group_members WHERE group_id=? AND user_id=?').get(gid, targetId);
    if (!target) throw new Error('该成员不在群内');
    if (Number(targetId) === Number(userId)) throw new Error('不能移除自己');
    if (target.role === 'owner') throw new Error('不能移除群主');
    if (me.role === 'admin' && target.role === 'admin') throw new Error('管理员不能移除其他管理员');
    await db.prepare('DELETE FROM chat_group_members WHERE group_id=? AND user_id=?').run(gid, targetId);
    await db.prepare('UPDATE chat_groups SET updated_at=? WHERE id=?').run(Date.now(), gid);
    return getChatGroup(db, gid, userId);
  });
}

async function dissolveChatGroup(db, gid, userId) {
  return locked(async () => {
    const row = await db.prepare('SELECT owner_id FROM chat_groups WHERE id=?').get(gid);
    if (!row) throw new Error('群不存在');
    if (Number(row.owner_id) !== Number(userId)) throw new Error('只有群主可解散群聊');
    const convId = `grp:${gid}`;
    await db.prepare('DELETE FROM messages WHERE conv_id=?').run(convId);
    await db.prepare('DELETE FROM conv_reads WHERE conv_id=?').run(convId);
    await db.prepare('DELETE FROM conversations WHERE id=?').run(convId);
    await db.prepare('DELETE FROM chat_group_members WHERE group_id=?').run(gid);
    await db.prepare('DELETE FROM chat_groups WHERE id=?').run(gid);
    return { ok: true };
  });
}

async function chatGroupMemberIds(db, gid) {
  const rows = await db.prepare('SELECT user_id FROM chat_group_members WHERE group_id=?').all(gid);
  return rows.map((r) => Number(r.user_id));
}

/** 取会话下一个 seq（调用方若不在 locked 内，需自行保证与插入的原子性） */
async function nextSeq(db, convId) {
  const row = await db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM messages WHERE conv_id=?').get(convId);
  return Number(row.n);
}

/** 内部：把消息行转成对外结构 */
function mapMessage(r) {
  return {
    id: r.id, convId: r.conv_id, senderId: r.sender_id, kind: r.kind,
    content: r.content, meta: r.meta ? JSON.parse(r.meta) : null,
    clientMid: r.client_mid, seq: r.seq, createdAt: r.created_at,
  };
}

/** 追加消息；clientMid 去重，成功返回 message，重复返回 null。
 *  seq 未传时在同一把锁内取「MAX+1」，保证并发下不重号。 */
async function appendMessage(db, { convId, senderId, kind, content, meta, clientMid, seq, createdAt }) {
  return locked(async () => {
    if (clientMid) {
      const dup = await db.prepare('SELECT id FROM messages WHERE conv_id=? AND client_mid=? LIMIT 1').get(convId, clientMid);
      if (dup) return null;
    }
    const useSeq = Number(seq) > 0 ? Number(seq) : await nextSeq(db, convId);
    const info = await db.prepare(
      'INSERT INTO messages(conv_id,sender_id,kind,content,meta,client_mid,seq,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ).run(convId, senderId, kind, content ?? null, meta ? JSON.stringify(meta) : null, clientMid ?? null, useSeq, createdAt || new Date().toISOString());
    const row = await db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid);
    return row ? mapMessage(row) : null;
  });
}

/** 按 seq 倒序取最近 N 条再正序返回；beforeSeq 用于增量 */
async function listMessages(db, convId, { limit = 100, beforeSeq } = {}) {
  let rows;
  if (beforeSeq) {
    rows = await db.prepare('SELECT * FROM messages WHERE conv_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(convId, beforeSeq, limit);
  } else {
    rows = await db.prepare('SELECT * FROM messages WHERE conv_id=? ORDER BY seq DESC LIMIT ?').all(convId, limit);
  }
  return rows.reverse().map(mapMessage);
}

/** 发送好友申请（规范化 a<b，记录 requester） */
async function sendFriendRequest(db, from, to) {
  return locked(async () => {
    const a = Math.min(from, to);
    const b = Math.max(from, to);
    const existing = await friendStatus(db, from, to);
    if (existing && existing.status !== 'rejected') return existing;
    await db.prepare('INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(a, b, 'pending', from, Date.now(), Date.now());
    return friendStatus(db, from, to);
  });
}

async function acceptFriendRequest(db, accepter, requester) {
  return locked(async () => {
    const a = Math.min(accepter, requester);
    const b = Math.max(accepter, requester);
    await db.prepare('UPDATE friendships SET status=?, updated_at=? WHERE user_a=? AND user_b=?')
      .run('accepted', Date.now(), a, b);
  });
}

async function blockFriend(db, from, to) {
  return locked(async () => {
    const a = Math.min(from, to);
    const b = Math.max(from, to);
    await db.prepare('INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(a, b, 'blocked', from, Date.now(), Date.now());
  });
}

/** 规范化查询好友关系 */
async function friendStatus(db, u1, u2) {
  const a = Math.min(u1, u2);
  const b = Math.max(u1, u2);
  const row = await db.prepare('SELECT status,requester FROM friendships WHERE user_a=? AND user_b=?').get(a, b);
  return row || null;
}

/** 好友列表（accepted 且未被拉黑） */
async function listFriends(db, userId) {
  return db.prepare(`
    SELECT u.id, u.name, u.phone, u.email,
      CASE WHEN f.user_a=? THEN f.remark_a ELSE f.remark_b END AS remark,
      CASE WHEN f.user_a=? THEN f.note_a ELSE f.note_b END AS note
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
    WHERE (f.user_a=? OR f.user_b=?) AND f.status='accepted'
  `).all(userId, userId, userId, userId, userId);
}

/** P8：保存我对某好友的备注（备注名 + 备注资料）；方向性写入 */
async function setFriendRemark(db, userId, peerId, { remark, note } = {}) {
  return locked(async () => {
    const a = Math.min(userId, peerId);
    const b = Math.max(userId, peerId);
    const col = userId < peerId ? 'a' : 'b';
    const fields = [];
    const args = [];
    if (remark !== undefined) { fields.push(`remark_${col}=?`); args.push(String(remark).slice(0, 30)); }
    if (note !== undefined) { fields.push(`note_${col}=?`); args.push(String(note).slice(0, 500)); }
    if (!fields.length) return false;
    args.push(a, b);
    const info = await db.prepare(`UPDATE friendships SET ${fields.join(', ')} WHERE user_a=? AND user_b=?`).run(...args);
    return info.changes > 0;
  });
}

/** P8：好友个人资料（对方用户信息 + 我设置的备注） */
async function getFriendProfile(db, userId, peerId) {
  const row = await db.prepare(`
    SELECT u.id, u.name, u.phone, u.email, u.created_at, u.account_type,
      CASE WHEN f.user_a=? THEN f.remark_a ELSE f.remark_b END AS remark,
      CASE WHEN f.user_a=? THEN f.note_a ELSE f.note_b END AS note
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
    WHERE (f.user_a=? OR f.user_b=?) AND f.status='accepted' AND u.id=?
  `).get(userId, userId, userId, userId, userId, peerId);
  if (!row) return null;
  const { id, name, phone, email, created_at, account_type, remark, note } = row;
  return { id, name, phone, email, createdAt: created_at, accountType: Number(account_type) || 1, remark: remark || '', note: note || '' };
}

// ---------- P6：已读水位与未读数 ----------

/** 标记会话已读到某 seq（只前进不后退） */
async function markConvRead(db, convId, userId, seq) {
  return locked(() => db.prepare(`
    INSERT INTO conv_reads(conv_id,user_id,last_read_seq) VALUES(?,?,?)
    ON CONFLICT(conv_id,user_id) DO UPDATE SET last_read_seq=MAX(last_read_seq, excluded.last_read_seq)
  `).run(convId, userId, Number(seq) || 0));
}

/** 会话内某人未读条数（对方发的、seq 大于已读水位的消息） */
async function unreadCount(db, convId, userId) {
  const row = await db.prepare(`
    SELECT COUNT(*) AS n FROM messages
    WHERE conv_id=? AND sender_id!=?
      AND seq > COALESCE((SELECT last_read_seq FROM conv_reads WHERE conv_id=? AND user_id=?), 0)
  `).get(convId, userId, convId, userId);
  return Number(row?.n || 0);
}

/** 合并更新消息 meta（人工确认后把待审批卡片标记为已决策） */
async function updateMessageMeta(db, id, patch) {
  if (!id || !patch) return null;
  const row = await db.prepare('SELECT meta FROM messages WHERE id=?').get(id);
  if (!row) return null;
  let meta = {};
  try { meta = row.meta ? JSON.parse(row.meta) : {}; } catch { meta = {}; }
  await db.prepare('UPDATE messages SET meta=? WHERE id=?')
    .run(JSON.stringify({ ...meta, ...patch }), id);
  return true;
}

/** P45：会话列表里的最后一条消息摘要（合并附件显示附件数） */
function previewOf(last) {
  if (last.kind === 'image') return '[图片]';
  if (last.kind === 'file') return '[文件]';
  if (last.kind === 'voice') {
    let meta = last.meta;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
    const sec = Math.max(1, Math.round((Number(meta?.durationMs) || 0) / 1000));
    const label = sec < 60 ? `${sec}″` : `${Math.floor(sec / 60)}′${String(sec % 60).padStart(2, '0')}″`;
    return `[语音] ${label}`;
  }
  if (last.kind === 'files') {
    let meta = last.meta;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
    const count = Number(meta?.count || meta?.files?.length || 0);
    return `[${count}个附件]`;
  }
  return String(last.content ?? '').slice(0, 200);
}

/** 当前用户的私聊会话列表：对端信息 + 最后一条消息 + 未读数（按更新时间倒序） */
async function listDmConversations(db, userId) {
  const convs = await db.prepare(`
    SELECT id, user_a, user_b, updated_at FROM conversations
    WHERE type='dm' AND (user_a=? OR user_b=?)
    ORDER BY updated_at DESC LIMIT 200
  `).all(userId, userId);
  const out = [];
  for (const conv of convs) {
    const peerId = conv.user_a === userId ? conv.user_b : conv.user_a;
    const peer = publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(peerId));
    if (!peer) continue;
    const rel = await friendStatus(db, userId, peerId);
    if (!rel || rel.status !== 'accepted') continue; // 非好友会话不进列表
    const last = await db.prepare(
      'SELECT sender_id,kind,content,meta,seq,created_at FROM messages WHERE conv_id=? ORDER BY seq DESC LIMIT 1',
    ).get(conv.id);
    out.push({
      convId: conv.id,
      peerId,
      peer,
      unread: await unreadCount(db, conv.id, userId),
      updatedAt: conv.updated_at,
      last: last
        ? {
            mine: last.sender_id === userId,
            kind: last.kind,
            content: previewOf(last),
            createdAt: last.created_at,
          }
        : null,
    });
  }
  return out;
}

/** 导出某用户的全部私聊记录（按会话分组，消息升序），供「聊天记录导出」使用 */
async function exportDmHistory(db, userId) {
  const convs = await listDmConversations(db, userId);
  const out = [];
  for (const c of convs) {
    const rows = await db.prepare('SELECT * FROM messages WHERE conv_id=? ORDER BY seq ASC').all(c.convId);
    out.push({
      conversationId: c.convId,
      peer: { id: c.peerId, name: c.peer?.name || '', phone: c.peer?.phone || '', email: c.peer?.email || '' },
      messages: rows.map((r) => ({
        id: r.id,
        senderId: r.sender_id,
        mine: r.sender_id === userId,
        kind: r.kind,
        content: r.content,
        meta: r.meta ? JSON.parse(r.meta) : null,
        seq: r.seq,
        createdAt: r.created_at,
      })),
    });
  }
  return out;
}

/** 更新用户显示姓名（个人资料设置，保留兼容） */
async function updateUserName(db, userId, name) {
  return locked(async () => {
    await db.prepare('UPDATE users SET name=? WHERE id=?').run(String(name), userId);
    return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(userId));
  });
}

/** 查询手机或邮箱是否已被他人占用（改资料查重用） */
async function accountTakenBy(db, { phone, email }, excludeUserId) {
  if (phone) {
    const r = await db.prepare('SELECT id FROM users WHERE phone=? AND id!=?').get(phone, excludeUserId);
    if (r) return '手机号已被使用';
  }
  if (email) {
    const r = await db.prepare('SELECT id FROM users WHERE email=? AND id!=?').get(email, excludeUserId);
    if (r) return '邮箱已被使用';
  }
  return null;
}

/** 全字段更新个人资料；调用方须已核验邮箱验证码 */
async function updateUserProfile(db, userId, { name, phone, email } = {}) {
  return locked(async () => {
    const cur = await db.prepare('SELECT * FROM users WHERE id=?').get(userId);
    if (!cur) return undefined;
    const next = {
      name: name === undefined ? cur.name : String(name).trim(),
      phone: phone === undefined ? cur.phone : String(phone).trim(),
      email: email === undefined ? cur.email : String(email).trim(),
    };
    await db.prepare('UPDATE users SET name=?, phone=?, email=? WHERE id=?')
      .run(next.name, next.phone, next.email, userId);
    return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(userId));
  });
}

/** 更新用户头像 URL（P11）；传 null 可恢复默认文字头像 */
async function updateUserAvatar(db, userId, url) {
  return locked(async () => {
    const value = url ? String(url) : null;
    await db.prepare('UPDATE users SET avatar_url=? WHERE id=?').run(value, userId);
    return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(userId));
  });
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
async function seedSystemAccount(db, options = {}) {
  return locked(async () => {
    const cfg = { ...SYSTEM_ACCOUNT, ...options };
    let row = await db.prepare('SELECT * FROM users WHERE phone=? OR email=? LIMIT 1')
      .get(cfg.phone, cfg.email);
    if (!row) {
      // 已有部署可能用别的手机/邮箱创建过系统账号：直接复用，避免升级后出现两个系统账号
      const legacy = await db.prepare('SELECT * FROM users WHERE account_type=2 LIMIT 1').get();
      if (legacy) return publicUser(legacy);
    }
    if (!row) {
      const plain = cfg.password ? String(cfg.password) : generateStrongPassword(24);
      const hash = bcrypt.hashSync(plain, BCRYPT_COST);
      await db.prepare('INSERT INTO users(phone,email,name,password_hash,verified,created_at,account_type) VALUES(?,?,?,?,1,?,2)')
        .run(cfg.phone, cfg.email, cfg.name, hash, new Date().toISOString());
      row = await db.prepare('SELECT * FROM users WHERE phone=?').get(cfg.phone);
    } else if (Number(row.account_type) !== 2) {
      await db.prepare('UPDATE users SET account_type=2 WHERE id=?').run(row.id);
      row = await db.prepare('SELECT * FROM users WHERE id=?').get(row.id);
    }
    return publicUser(row);
  });
}

/** 取系统账号 publicUser（不存在则返回 undefined） */
async function getSystemAccount(db) {
  return publicUser(await db.prepare('SELECT * FROM users WHERE account_type=2 LIMIT 1').get());
}

/** P9：判断账号/用户是否为系统账号（禁止真人登录，避免多人共享同一身份串消息） */
async function isSystemAccount(db, { account, userId } = {}) {
  if (userId != null) {
    return Boolean(await db.prepare('SELECT 1 AS x FROM users WHERE id=? AND account_type=2 LIMIT 1').get(userId));
  }
  if (account) {
    return Boolean(await db.prepare('SELECT 1 AS x FROM users WHERE (phone=? OR email=?) AND account_type=2 LIMIT 1').get(account, account));
  }
  return false;
}

/** 值守中心：判断是否为网关账号（account_type=4，网关呼叫允许非好友落通话记录） */
async function isGatewayUser(db, userId) {
  if (!userId) return false;
  return Boolean(await db.prepare('SELECT 1 AS x FROM users WHERE id=? AND account_type=4 LIMIT 1').get(userId));
}

/** 值守中心：管理员判定（沿用种子管理员 id=1，兼容按种子账号识别） */
async function isAdminUser(db, userId, seed = {}) {
  if (!userId) return false;
  const row = await db.prepare('SELECT phone,email FROM users WHERE id=?').get(userId);
  if (!row) return false;
  if (Number(userId) === 1) return true;
  return Boolean((seed.phone && row.phone === seed.phone) || (seed.email && row.email === seed.email));
}

/** 用户管理：分页列出用户（含账号类型/管理员标记），只返回公开字段 */
async function listUsersPaged(db, { q = '', limit = 20, offset = 0 } = {}, seed = {}) {
  const like = `%${String(q || '').trim()}%`;
  const where = q ? 'WHERE phone LIKE ? OR email LIKE ? OR name LIKE ?' : '';
  const args = q ? [like, like, like] : [];
  const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM users ${where}`).get(...args);
  const rows = await db.prepare(
    `SELECT id, phone, email, name, verified, created_at, account_type FROM users ${where} ORDER BY id LIMIT ? OFFSET ?`,
  ).all(...args, limit, offset);
  const users = rows.map((r) => {
    const admin = Number(r.id) === 1
      || Boolean((seed.phone && r.phone === seed.phone) || (seed.email && r.email === seed.email));
    return {
      id: r.id, phone: r.phone, email: r.email, name: r.name,
      verified: Boolean(r.verified), createdAt: r.created_at,
      isAdmin: admin, accountType: Number(r.account_type) || 1,
    };
  });
  return { users, total: totalRow?.n || 0 };
}

/** 用户管理：更新用户资料（姓名/邮箱/手机号）；密码单独更新 */
async function adminUpdateUser(db, id, { name, email, phone } = {}) {
  return locked(() => db.prepare('UPDATE users SET name=?, email=?, phone=? WHERE id=?')
    .run(name ?? null, email ?? null, phone ?? null, id));
}

/** 用户管理：删除用户及其关联数据（会话/好友/消息/值守成员/通话记录） */
async function adminDeleteUser(db, id) {
  return locked(async () => {
    // 群聊：先解散该用户创建的群，再清理其所有群成员身份
    try {
      const owned = await db.prepare('SELECT id FROM chat_groups WHERE owner_id=?').all(id);
      for (const g of owned) {
        const convId = `grp:${g.id}`;
        await db.prepare('DELETE FROM messages WHERE conv_id=?').run(convId);
        await db.prepare('DELETE FROM conv_reads WHERE conv_id=?').run(convId);
        await db.prepare('DELETE FROM conversations WHERE id=?').run(convId);
        await db.prepare('DELETE FROM chat_group_members WHERE group_id=?').run(g.id);
        await db.prepare('DELETE FROM chat_groups WHERE id=?').run(g.id);
      }
      await db.prepare('DELETE FROM chat_group_members WHERE user_id=?').run(id);
    } catch { /* 老库无群表则跳过 */ }
    const tables = [
      'sessions', 'friendships', 'conv_reads', 'messages', 'conversations',
      'duty_members', 'duty_tickets', 'call_records', 'contact_groups',
      'email_codes', 'moments_posts', 'moments_likes', 'moments_comments',
    ];
    for (const t of tables) {
      try {
        if (t === 'friendships') await db.prepare('DELETE FROM friendships WHERE user_a=? OR user_b=?').run(id, id);
        else if (t === 'conversations') await db.prepare('DELETE FROM conversations WHERE user_a=? OR user_b=?').run(id, id);
        else if (t === 'conv_reads' || t === 'messages') {
          await db.prepare(`DELETE FROM ${t} WHERE conv_id IN (SELECT id FROM conversations WHERE user_a=? OR user_b=?)`).run(id, id);
        } else if (t === 'contact_groups') await db.prepare('DELETE FROM contact_groups WHERE user_id=?').run(id);
        else await db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(id);
      } catch { /* 表不存在或字段不同则跳过 */ }
    }
    return db.prepare('DELETE FROM users WHERE id=?').run(id);
  });
}

/** 让系统账号与某人成为好友（双向 accepted 关系），幂等 */
async function linkSystemFriend(db, userId) {
  return locked(async () => {
    const sys = await getSystemAccount(db);
    if (!sys || sys.id === userId) return;
    const a = Math.min(sys.id, userId);
    const b = Math.max(sys.id, userId);
    await db.prepare(`INSERT OR IGNORE INTO friendships(user_a,user_b,status,requester,created_at,updated_at)
      VALUES(?,?,'accepted',?,?,?)`).run(a, b, sys.id, Date.now(), Date.now());
  });
}

/** 给所有现存用户补上系统账号好友（迁移/启动时调用，幂等） */
async function linkSystemFriendsAll(db) {
  const sys = await getSystemAccount(db);
  if (!sys) return 0;
  const users = await db.prepare('SELECT id FROM users WHERE id!=?').all(sys.id);
  for (const u of users) await linkSystemFriend(db, u.id);
  return users.length;
}

// ---------- P7：通话/录音记录 ----------

/** 记录一条通话/录音（scope=dm 用 peerId，scope=meeting 用 roomId） */
async function addCallRecord(db, { userId, scope, peerId, roomId, kind, startedAt, durationSec = 0, filePath = null }) {
  return locked(async () => {
    const info = await db.prepare(
      `INSERT INTO call_records(user_id,scope,peer_id,room_id,kind,started_at,duration_sec,file_path,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(userId, scope, peerId ?? null, roomId ?? null, kind, startedAt, durationSec, filePath, Date.now());
    return getCallRecord(db, Number(info.lastInsertRowid));
  });
}

async function getCallRecord(db, id) {
  const r = await db.prepare('SELECT * FROM call_records WHERE id=?').get(id);
  if (!r) return undefined;
  return {
    id: r.id, userId: r.user_id, scope: r.scope, peerId: r.peer_id, roomId: r.room_id,
    kind: r.kind, startedAt: r.started_at, durationSec: r.duration_sec,
    filePath: r.file_path, createdAt: r.created_at,
  };
}

/** 通话/录音记录查询条件（供列表与计数复用） */
function _callRecordWhere(userId, { q = '', scope = '' } = {}) {
  // P27：录音录像记录页只展示真正落盘的文件。call-end 写入的通话记录没有文件，
  // 混进来就会表现为"基本都是空文件"（无法播放/下载）。通话历史仍在私聊消息里。
  let where = ' WHERE cr.user_id=? AND cr.file_path IS NOT NULL AND cr.file_path <> \'\'';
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
async function countCallRecords(db, userId, opts = {}) {
  const { where, args } = _callRecordWhere(userId, opts);
  const sql = `SELECT COUNT(*) AS n FROM call_records cr
    LEFT JOIN users peer ON peer.id = cr.peer_id${where}`;
  const row = await db.prepare(sql).get(...args);
  return Number(row?.n || 0);
}

/** 某用户的通话/录音记录（可按关键词搜索对象名/会议号），联表补对象名；支持分页 offset */
async function listCallRecords(db, userId, { q = '', scope = '', limit = 200, offset = 0 } = {}) {
  const { where, args } = _callRecordWhere(userId, { q, scope });
  let sql = `
    SELECT cr.*, peer.name AS peer_name, u.name AS user_name
    FROM call_records cr
    LEFT JOIN users peer ON peer.id = cr.peer_id
    LEFT JOIN users u ON u.id = cr.user_id${where}
    ORDER BY cr.started_at DESC LIMIT ? OFFSET ?`;
  args.push(limit, offset);
  const rows = await db.prepare(sql).all(...args);
  return rows.map((r) => ({
    id: r.id, userId: r.user_id, scope: r.scope, peerId: r.peer_id, roomId: r.room_id,
    kind: r.kind, startedAt: r.started_at, durationSec: r.duration_sec,
    filePath: r.file_path, createdAt: r.created_at,
    peerName: r.peer_name || null, hasFile: Boolean(r.file_path),
  }));
}

async function updateCallRecordFile(db, id, filePath, durationSec) {
  return locked(async () => {
    if (durationSec !== undefined) {
      await db.prepare('UPDATE call_records SET file_path=?, duration_sec=? WHERE id=?').run(filePath, durationSec, id);
    } else {
      await db.prepare('UPDATE call_records SET file_path=? WHERE id=?').run(filePath, id);
    }
    return getCallRecord(db, id);
  });
}

async function deleteCallRecord(db, id, userId) {
  return locked(async () => {
    const info = await db.prepare('DELETE FROM call_records WHERE id=? AND user_id=?').run(id, userId);
    return info.changes > 0;
  });
}

// ---------- P7：会议管理 ----------

/** 判断会议号是否"有效"（预定中或进行中） */
async function isRoomActive(db, roomId) {
  const row = await db.prepare(
    "SELECT id,status,scheduled_end FROM meetings WHERE room_id=? AND status IN ('scheduled','live')",
  ).get(roomId);
  if (!row) return false;
  // 预定会议过期后视为失效（结束时间已过 1 小时）
  if (row.status === 'scheduled' && row.scheduled_end && Date.now() - row.scheduled_end > 3600_000) return false;
  return true;
}

/** 创建会议；若会议号已被有效会议占用抛 code=ROOM_TAKEN */
async function createMeeting(db, { roomId, topic, hostId, scheduledStart, scheduledEnd, passwordHash }) {
  return locked(async () => {
    if (await isRoomActive(db, roomId)) {
      const e = new Error('会议号已被占用，请换一个');
      e.code = 'ROOM_TAKEN';
      throw e;
    }
    const existing = await db.prepare('SELECT id FROM meetings WHERE room_id=?').get(roomId);
    if (existing) {
      // 复用历史会议号记录：重置为新的预定
      await db.prepare(`UPDATE meetings SET topic=?,host_id=?,scheduled_start=?,scheduled_end=?,password_hash=?,
        status='scheduled',started_at=NULL,ended_at=NULL,created_at=? WHERE room_id=?`)
        .run(topic || '', hostId, scheduledStart || null, scheduledEnd || null, passwordHash || null, Date.now(), roomId);
    } else {
      await db.prepare(`INSERT INTO meetings(room_id,topic,host_id,scheduled_start,scheduled_end,password_hash,status,created_at)
        VALUES(?,?,?,?,?,?,'scheduled',?)`)
        .run(roomId, topic || '', hostId, scheduledStart || null, scheduledEnd || null, passwordHash || null, Date.now());
    }
    return getMeeting(db, roomId);
  });
}

async function getMeeting(db, roomId) {
  const r = await db.prepare(`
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
async function startMeeting(db, roomId) {
  return locked(async () => {
    await db.prepare("UPDATE meetings SET status='live', started_at=COALESCE(started_at,?) WHERE room_id=?").run(Date.now(), roomId);
    return getMeeting(db, roomId);
  });
}

/** 会议结束（最后一人退出）；记录结束时间 */
async function endMeeting(db, roomId) {
  return locked(async () => {
    await db.prepare("UPDATE meetings SET status='ended', ended_at=? WHERE room_id=? AND status='live'").run(Date.now(), roomId);
    return getMeeting(db, roomId);
  });
}

/** 生成不与有效会议重复的新会议号（6 位大写字母数字） */
async function genUniqueRoomId(db) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let room = '';
    for (let i = 0; i < 6; i += 1) room += alphabet[crypto.randomInt(0, alphabet.length)];
    if (!(await isRoomActive(db, room))) return room;
  }
  // 极端兜底：时间戳后缀
  return `M${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

/** 会议列表（可按 host/状态过滤），供后台与预定列表；支持分页 offset。
 *  状态为展示用「有效状态」：预定中但结束时间已过 1 小时的会议按已结束展示，
 *  与 isRoomActive 的判定保持一致，避免列表显示预定中、加入却报不存在。 */
async function listMeetings(db, { hostId, status, limit = 100, offset = 0 } = {}) {
  let sql = 'SELECT * FROM meetings WHERE 1=1';
  const args = [];
  if (hostId) { sql += ' AND host_id=?'; args.push(hostId); }
  if (status) { sql += ' AND status=?'; args.push(status); }
  sql += ' ORDER BY COALESCE(scheduled_start,created_at) DESC LIMIT ? OFFSET ?';
  args.push(limit, offset);
  const rows = await db.prepare(sql).all(...args);
  return rows.map((r) => {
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
async function countMeetings(db, { hostId } = {}) {
  let sql = 'SELECT COUNT(*) AS n FROM meetings WHERE 1=1';
  const args = [];
  if (hostId) { sql += ' AND host_id=?'; args.push(hostId); }
  const row = await db.prepare(sql).get(...args);
  return Number(row?.n || 0);
}

async function createContactGroup(db, userId, name) {
  return locked(async () => {
    await db.prepare('INSERT OR IGNORE INTO contact_groups(user_id,name) VALUES(?,?)').run(userId, name);
    const row = await db.prepare('SELECT id FROM contact_groups WHERE user_id=? AND name=?').get(userId, name);
    return row.id;
  });
}

async function addFriendToGroup(db, groupId, userId) {
  return locked(() => db.prepare('INSERT OR IGNORE INTO group_members(group_id,user_id) VALUES(?,?)').run(groupId, userId));
}

async function listContactGroups(db, userId) {
  const groups = await db.prepare('SELECT id,name FROM contact_groups WHERE user_id=? ORDER BY id').all(userId);
  const out = [];
  for (const g of groups) {
    const members = await db.prepare(`
      SELECT u.id,u.name FROM group_members gm JOIN users u ON u.id=gm.user_id WHERE gm.group_id=?
    `).all(g.id);
    out.push({ ...g, members });
  }
  return out;
}

/** 按手机/邮箱/姓名模糊搜索用户（通讯录加好友） */
async function findUsersByQuery(db, q) {
  if (!q) return [];
  const like = `%${q}%`;
  return db.prepare(
    'SELECT id,name,phone,email FROM users WHERE phone LIKE ? OR email LIKE ? OR name LIKE ? LIMIT 30',
  ).all(like, like, like);
}

async function closeDb(db) {
  if (db) await db.close();
}

// ---------- P8：聊聊（朋友圈式动态） ----------

/** 可见性：自己或好友发的动态对自己可见 */
async function momentVisibleTo(db, userId, postId) {
  const post = await db.prepare('SELECT user_id FROM moments_posts WHERE id=?').get(postId);
  if (!post) return null;
  if (post.user_id === userId) return post.user_id;
  const rel = await db.prepare(
    "SELECT 1 AS x FROM friendships WHERE status='accepted' AND ((user_a=? AND user_b=?) OR (user_a=? AND user_b=?))",
  ).get(Math.min(userId, post.user_id), Math.max(userId, post.user_id), Math.min(userId, post.user_id), Math.max(userId, post.user_id));
  return rel ? post.user_id : null;
}

async function createMomentPost(db, userId, { content = '', images = [] } = {}) {
  // 只收服务端图片/视频 URL（/api/moments/img/…）或 data URL（历史数据），杜绝任意 URL 注入
  // T-7：扩展名段必须允许数字（mp4/webm），否则视频 URL 会被静默过滤成空数组
  const imgs = (Array.isArray(images) ? images : []).slice(0, 9)
    .map((s) => String(s || ''))
    .filter((s) => s.startsWith('data:') || /^\/api\/moments\/img\/[a-zA-Z0-9_]+\.[a-z0-9]{3,4}$/.test(s));
  return locked(async () => {
    const info = await db.prepare('INSERT INTO moments_posts(user_id,content,images,created_at) VALUES(?,?,?,?)')
      .run(userId, String(content || '').slice(0, 2000), JSON.stringify(imgs), Date.now());
    return db.prepare('SELECT * FROM moments_posts WHERE id=?').get(info.lastInsertRowid);
  });
}

/** 动态流（自己 + 好友），倒序分页；带作者名、点赞列表、评论列表 */
async function listMomentPosts(db, userId, { limit = 30, offset = 0 } = {}) {
  const rows = await db.prepare(`
    SELECT p.*, u.name AS author_name
    FROM moments_posts p JOIN users u ON u.id = p.user_id
    WHERE p.user_id=? OR p.user_id IN (
      SELECT CASE WHEN f.user_a=? THEN f.user_b ELSE f.user_a END
      FROM friendships f WHERE f.status='accepted' AND (f.user_a=? OR f.user_b=?)
    )
    ORDER BY p.created_at DESC LIMIT ? OFFSET ?
  `).all(userId, userId, userId, userId, limit, offset);
  const out = [];
  for (const r of rows) {
    const likes = await db.prepare(`
      SELECT l.user_id, u.name FROM moments_likes l JOIN users u ON u.id = l.user_id
      WHERE l.post_id=? ORDER BY l.created_at`).all(r.id);
    const comments = await db.prepare(`
      SELECT c.id, c.user_id, u.name AS user_name, c.content, c.created_at
      FROM moments_comments c JOIN users u ON u.id = c.user_id
      WHERE c.post_id=? ORDER BY c.created_at`).all(r.id);
    out.push({
      id: r.id, userId: r.user_id, author: r.author_name,
      content: r.content, images: JSON.parse(r.images || '[]'),
      createdAt: r.created_at,
      likes: likes.map((l) => ({ userId: l.user_id, name: l.name })),
      comments: comments.map((c) => ({
        id: c.id, userId: c.user_id, name: c.user_name, content: c.content, createdAt: c.created_at,
      })),
    });
  }
  return out;
}

async function deleteMomentPost(db, userId, postId) {
  return locked(async () => {
    if (!(await momentVisibleTo(db, userId, postId))) return false;
    const info = await db.prepare('DELETE FROM moments_posts WHERE id=? AND user_id=?').run(postId, userId);
    if (info.changes) {
      await db.prepare('DELETE FROM moments_likes WHERE post_id=?').run(postId);
      await db.prepare('DELETE FROM moments_comments WHERE post_id=?').run(postId);
    }
    return info.changes > 0;
  });
}

/** 点赞/取消点赞；返回 { liked, count } */
async function toggleMomentLike(db, userId, postId) {
  return locked(async () => {
    if (!(await momentVisibleTo(db, userId, postId))) return null;
    const existing = await db.prepare('SELECT 1 AS x FROM moments_likes WHERE post_id=? AND user_id=?').get(postId, userId);
    if (existing) {
      await db.prepare('DELETE FROM moments_likes WHERE post_id=? AND user_id=?').run(postId, userId);
    } else {
      await db.prepare('INSERT INTO moments_likes(post_id,user_id,created_at) VALUES(?,?,?)').run(postId, userId, Date.now());
    }
    const row = await db.prepare('SELECT COUNT(*) AS n FROM moments_likes WHERE post_id=?').get(postId);
    return { liked: !existing, count: Number(row.n) };
  });
}

async function addMomentComment(db, userId, postId, content) {
  return locked(async () => {
    if (!(await momentVisibleTo(db, userId, postId))) return null;
    const text = String(content || '').trim().slice(0, 500);
    if (!text) return null;
    const info = await db.prepare('INSERT INTO moments_comments(post_id,user_id,content,created_at) VALUES(?,?,?,?)')
      .run(postId, userId, text, Date.now());
    return db.prepare('SELECT id FROM moments_comments WHERE id=?').get(info.lastInsertRowid);
  });
}

/** 删除评论：评论者本人或动态作者可删 */
async function deleteMomentComment(db, userId, commentId) {
  return locked(async () => {
    const c = await db.prepare('SELECT post_id, user_id FROM moments_comments WHERE id=?').get(commentId);
    if (!c) return false;
    const post = await db.prepare('SELECT user_id FROM moments_posts WHERE id=?').get(c.post_id);
    if (c.user_id !== userId && post?.user_id !== userId) return false;
    await db.prepare('DELETE FROM moments_comments WHERE id=?').run(commentId);
    return true;
  });
}

// ---------- 启动期：把库准备好（建表 + 种子） ----------

/**
 * 一次性完成建表与种子数据，供 server 启动调用。
 * 顺序很关键：先建表再种子，否则 seed 会报「no such table」。
 */
async function initDatabase(db, config) {
  await migrate(db);
  const admin = await seedAdmin(db, config.auth.seed);
  await seedSystemAccount(db, config.auth.system);
  await linkSystemFriendsAll(db);
  // P9：吊销系统账号历史会话——此前它可能被人登录，残留 session 仍可访问共享身份
  const sysAccount = await getSystemAccount(db);
  if (sysAccount) {
    try { await deleteUserSessions(db, sysAccount.id); } catch { /* 老库无会话时忽略 */ }
  }
  return { admin, sysAccount };
}

/** CLI 入口：node lib/db.js [dataDir]，打印种子强密码一次 */
if (require.main === module) {
  (async () => {
    const { loadConfig } = require('./config');
    const config = loadConfig();
    const dataDir = process.argv[2] || config.data.dir;
    const db = await createDb({ dataDir, codeIntervalMs: config.auth?.codeIntervalMs });
    await migrate(db);
    const result = await seedAdmin(db, config.auth.seed);
    await seedSystemAccount(db, config.auth.system);
    await closeDb(db);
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
  })().catch((err) => {
    console.error('[db] 初始化失败：', err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  createDb, migrate, initDatabase, seedAdmin, closeDb, generateStrongPassword, ACCOUNT_TYPE,
  createUser, findUserByAccount, findUserById, getPasswordHash, publicUser,
  saveEmailCode, lastCodeSentAt, verifyEmailCode,
  createSession, findSession, deleteSession,
  updateUserPassword, deleteUserSessions,
  updateUserProfile, updateUserAvatar, accountTakenBy,
  seedSystemAccount, getSystemAccount, isSystemAccount, isGatewayUser, isAdminUser,
  listUsersPaged, adminUpdateUser, adminDeleteUser,
  linkSystemFriend, linkSystemFriendsAll, SYSTEM_ACCOUNT,
  addCallRecord, getCallRecord, listCallRecords, countCallRecords, updateCallRecordFile, deleteCallRecord,
  isRoomActive, createMeeting, getMeeting, startMeeting, endMeeting, genUniqueRoomId, listMeetings, countMeetings,
  upsertConversation, nextSeq, appendMessage, listMessages, updateMessageMeta,
  createChatGroup, getChatGroup, listChatGroups, isChatGroupMember, addChatGroupMembers, updateChatGroup, removeChatGroupMember, dissolveChatGroup, chatGroupMemberIds,
  sendFriendRequest, acceptFriendRequest, blockFriend, friendStatus, listFriends,
  setFriendRemark, getFriendProfile,
  createMomentPost, listMomentPosts, deleteMomentPost, toggleMomentLike, addMomentComment, deleteMomentComment,
  markConvRead, unreadCount, listDmConversations, exportDmHistory, updateUserName,
  createContactGroup, addFriendToGroup, listContactGroups, findUsersByQuery,
};
