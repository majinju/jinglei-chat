'use strict';

/**
 * MySQL 持久化门面（P8）
 * ------------------------------------------------------------------
 * 目标：把应用权威数据落到 MySQL 库，同时保持 lib/db.js 全部同步 API 不变
 *      （外部 243 处调用、内部 30 处互调零改动）。
 *
 * 架构：
 *   - 内存 SQLite 作为「查询镜像」：所有 SELECT/get/all 命中内存，零延迟、保持同步语义。
 *   - 所有 run()（写）在同步更新内存镜像后，把 {sql, params} 压入串行写穿队列，
 *     由 mysql2 依序 flush 到 MySQL；队列保证顺序一致，避免后写覆盖先写。
 *   - 启动时从 MySQL 全量加载所有表到内存镜像；MySQL 为空时由调用方 seed。
 *   - 进程退出前 await flush() 保证队列落盘。
 *
 * 为什么不用全 async：db.js 有 54 个同步导出、外部约 243 处调用，其中大量位于
 *   server.js 的 WS upgrade 回调、chatService.handle() 的同步 switch、hub 回调中，
 *   全量 async 化会波及 22 个文件，风险与工作量都不可控。
 */

const Database = require('better-sqlite3');
const mysql = require('mysql2/promise');

/** 需要持久化的表（与 db.js migrate 一致，顺序即加载顺序，避免外键顺序问题） */
const TABLES = [
  'users', 'email_codes', 'sessions', 'conversations', 'messages',
  'friendships', 'contact_groups', 'group_members', 'conv_reads',
  'meetings', 'call_records',
  'moments_posts', 'moments_likes', 'moments_comments',
];

/** MySQL 方言 DDL。id 列用 BIGINT/AUTO_INCREMENT，TEXT 主键给足长度。 */
const MYSQL_DDL = `
CREATE TABLE IF NOT EXISTS users(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(128) NOT NULL UNIQUE,
  email VARCHAR(191) NOT NULL UNIQUE,
  name VARCHAR(191) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  verified INT DEFAULT 0,
  created_at VARCHAR(64) NOT NULL,
  is_system INT DEFAULT 0,
  avatar_url VARCHAR(191) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS email_codes(
  email VARCHAR(191) NOT NULL PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts INT DEFAULT 0,
  sent_at BIGINT DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS sessions(
  token VARCHAR(128) NOT NULL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS conversations(
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  type VARCHAR(32) NOT NULL,
  room_id VARCHAR(128),
  user_a BIGINT,
  user_b BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE KEY idx_conversations_pair (user_a, user_b)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS messages(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  conv_id VARCHAR(191) NOT NULL,
  sender_id BIGINT NOT NULL,
  kind VARCHAR(64) NOT NULL,
  content LONGTEXT,
  meta LONGTEXT,
  client_mid VARCHAR(128),
  seq BIGINT NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  KEY idx_messages_conv_seq (conv_id, seq),
  UNIQUE KEY idx_messages_conv_mid (conv_id, client_mid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS friendships(
  user_a BIGINT NOT NULL,
  user_b BIGINT NOT NULL,
  status VARCHAR(32) NOT NULL,
  requester BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  remark_a TEXT NULL,
  note_a TEXT NULL,
  remark_b TEXT NULL,
  note_b TEXT NULL,
  PRIMARY KEY (user_a, user_b)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS contact_groups(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  name VARCHAR(191) NOT NULL,
  UNIQUE KEY uk_group_user_name (user_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS group_members(
  group_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  PRIMARY KEY (group_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS conv_reads(
  conv_id VARCHAR(191) NOT NULL,
  user_id BIGINT NOT NULL,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (conv_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS meetings(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  room_id VARCHAR(64) NOT NULL UNIQUE,
  topic VARCHAR(255),
  host_id BIGINT NOT NULL,
  scheduled_start BIGINT,
  scheduled_end BIGINT,
  password_hash VARCHAR(255),
  status VARCHAR(32) NOT NULL DEFAULT 'scheduled',
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  ended_at BIGINT,
  KEY idx_meetings_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS call_records(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  scope VARCHAR(32) NOT NULL,
  peer_id BIGINT,
  room_id VARCHAR(64),
  kind VARCHAR(64) NOT NULL,
  started_at BIGINT NOT NULL,
  duration_sec INT NOT NULL DEFAULT 0,
  file_path VARCHAR(512),
  created_at BIGINT NOT NULL,
  KEY idx_call_records_user (user_id, started_at),
  KEY idx_call_records_peer (peer_id, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS moments_posts(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  content MEDIUMTEXT NOT NULL,
  images MEDIUMTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_moments_posts_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS moments_likes(
  post_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (post_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS moments_comments(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  post_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  content VARCHAR(1024) NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_moments_comments_post (post_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`;

/** 内存 SQLite 建表：完全复用 db.js migrate 的 DDL（此处内联，保持与之一致） */
const SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, password_hash TEXT NOT NULL, verified INTEGER DEFAULT 0,
  created_at TEXT NOT NULL, is_system INTEGER DEFAULT 0, avatar_url TEXT
);
CREATE TABLE IF NOT EXISTS email_codes(
  email TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL,
  attempts INTEGER DEFAULT 0, sent_at INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations(
  id TEXT PRIMARY KEY, type TEXT NOT NULL, room_id TEXT, user_a INTEGER, user_b INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, conv_id TEXT NOT NULL, sender_id INTEGER NOT NULL,
  kind TEXT NOT NULL, content TEXT, meta TEXT, client_mid TEXT, seq INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS friendships(
  user_a INTEGER NOT NULL, user_b INTEGER NOT NULL, status TEXT NOT NULL, requester INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  remark_a TEXT, note_a TEXT, remark_b TEXT, note_b TEXT, PRIMARY KEY (user_a, user_b)
);
CREATE TABLE IF NOT EXISTS contact_groups(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT NOT NULL, UNIQUE (user_id, name)
);
CREATE TABLE IF NOT EXISTS group_members(
  group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS conv_reads(
  conv_id TEXT NOT NULL, user_id INTEGER NOT NULL, last_read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conv_id, user_id)
);
CREATE TABLE IF NOT EXISTS meetings(
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT UNIQUE NOT NULL, topic TEXT, host_id INTEGER NOT NULL,
  scheduled_start INTEGER, scheduled_end INTEGER, password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled', created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS call_records(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, scope TEXT NOT NULL,
  peer_id INTEGER, room_id TEXT, kind TEXT NOT NULL, started_at INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0, file_path TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conv_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_conv_mid ON messages(conv_id, client_mid);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_pair ON conversations(user_a, user_b);
CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status);
CREATE INDEX IF NOT EXISTS idx_call_records_user ON call_records(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_call_records_peer ON call_records(peer_id, started_at);
CREATE TABLE IF NOT EXISTS moments_posts(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
  content TEXT NOT NULL DEFAULT '', images TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moments_posts_user ON moments_posts(user_id, created_at);
CREATE TABLE IF NOT EXISTS moments_likes(
  post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
);
CREATE TABLE IF NOT EXISTS moments_comments(
  id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  content TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moments_comments_post ON moments_comments(post_id, created_at);
`;

/**
 * 把内存镜像的自增序列对齐到各表当前 MAX(id)，避免与 MySQL AUTO_INCREMENT 分叉。
 * 仅处理带 id 自增列的表；sqlite_sequence 表只对 AUTOINCREMENT 列存在。
 */
function syncAutoIncrement(mem, nextIds = null) {
  const hasSeq = mem.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get();
  if (!hasSeq) return;
  for (const table of ['users', 'messages', 'contact_groups', 'meetings', 'call_records', 'moments_posts', 'moments_comments']) {
    // 优先用 MySQL 真实的 AUTO_INCREMENT：删过尾部记录后它比 MAX(id)+1 大得多，
    // 只按 MAX(id) 校准会让镜像与 MySQL 再次分叉（都是自增，但起点不同）。
    const next = Number(nextIds?.[table]);
    let seq;
    if (Number.isFinite(next) && next > 0) {
      seq = next - 1;
    } else {
      try {
        seq = Number(mem.prepare(`SELECT IFNULL(MAX(id),0) AS m FROM ${table}`).get().m || 0);
      } catch {
        continue;
      }
    }
    // sqlite_sequence 没有唯一约束，INSERT OR REPLACE 会插出重复行，
    // SQLite 读取时可能取到旧的小值 → 必须先删后插。
    mem.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(table);
    mem.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run(table, seq);
  }
}

/** 读取 MySQL 各表当前的 AUTO_INCREMENT（无自增列的表不会出现在结果里） */
async function readAutoIncrement(pool) {
  const [rows] = await pool.query(
    `SELECT TABLE_NAME AS t, AUTO_INCREMENT AS a FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND AUTO_INCREMENT IS NOT NULL`,
  );
  const map = {};
  for (const row of rows) map[String(row.t).toLowerCase()] = Number(row.a);
  return map;
}

/** 把 MySQL 行里的 null/对象规整成内存库可写的形式 */
function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) out[k] = null;
    else if (Buffer.isBuffer(v)) out[k] = v.toString('utf8');
    else if (v instanceof Date) out[k] = v.getTime();
    else out[k] = v;
  }
  return out;
}

/** 把 SQLite 写 SQL 转成 MySQL 方言 */
function toMysqlSql(sql) {
  let s = sql.replace(/\bINSERT\s+OR\s+IGNORE\b/gi, 'INSERT IGNORE')
    .replace(/\bINSERT\s+OR\s+REPLACE\b/gi, 'REPLACE');
  // excluded.xxx → VALUES(xxx)（先做，避免 ON CONFLICT 改写后丢失上下文）
  s = s.replace(/\bexcluded\.([a-z_][a-z0-9_]*)/gi, (_m, col) => `VALUES(${col})`);
  // ON CONFLICT(cols) DO UPDATE SET … → ON DUPLICATE KEY UPDATE …
  s = s.replace(/ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+UPDATE\s+SET\s+/gi, 'ON DUPLICATE KEY UPDATE ');
  // MAX(last_read_seq, VALUES(x)) → GREATEST(last_read_seq, VALUES(x))
  s = s.replace(/\bMAX\s*\(\s*last_read_seq\s*,\s*VALUES\(([^)]*)\)\s*\)/gi,
    (_m, expr) => `GREATEST(last_read_seq, VALUES(${expr}))`);
  return s;
}

/**
 * 读取一个 SQLite 库的全部表数据（用于首次迁移 backfill）。
 * @param {string} file SQLite 文件路径
 * @returns {object|null} { users: [rows], ... }；文件不存在或读失败返回 null
 */
function readSqliteSnapshot(file) {
  const fs = require('node:fs');
  if (!file || !fs.existsSync(file)) return null;
  let src;
  try {
    src = new Database(file, { readonly: true });
  } catch {
    return null;
  }
  const snap = {};
  for (const table of TABLES) {
    try {
      snap[table] = src.prepare(`SELECT * FROM ${table}`).all().map(normalizeRow);
    } catch {
      snap[table] = []; // 老库可能缺表
    }
  }
  src.close();
  return snap;
}

/**
 * 创建 MySQL 连接与内存镜像，返回包装后的 db 对象（接口与 better-sqlite3 一致）。
 * @param {object} cfg { host, port, user, password, database }
 * @param {object} opts { codeIntervalMs, onWarn, backfillFile }
 *   backfillFile: 当 MySQL 库为空时，从该 SQLite 文件迁移存量数据（一次性）
 */
async function createMySqlDb(cfg, opts = {}) {
  const pool = mysql.createPool({
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port) || 3306,
    user: cfg.user || 'root',
    password: cfg.password || '',
    database: cfg.database || 'jinglei-chat',
    waitForConnections: true,
    connectionLimit: 4,
    charset: 'utf8mb4',
    timezone: '+00:00',
  });

  // 1) 幂等建表
  for (const stmt of MYSQL_DDL.split(';').map((s) => s.trim()).filter(Boolean)) {
    await pool.query(stmt);
  }

  // 1b) 幂等补列：版本演进新增的列在已有 MySQL 表上补齐（MySQL 不支持 ADD COLUMN IF NOT EXISTS）
  const MYSQL_EXTRA_COLUMNS = [
    { table: 'users', column: 'avatar_url', ddl: 'VARCHAR(191) NULL' },
    { table: 'friendships', column: 'remark_a', ddl: 'TEXT NULL' },
    { table: 'friendships', column: 'note_a', ddl: 'TEXT NULL' },
    { table: 'friendships', column: 'remark_b', ddl: 'TEXT NULL' },
    { table: 'friendships', column: 'note_b', ddl: 'TEXT NULL' },
  ];
  for (const { table, column, ddl } of MYSQL_EXTRA_COLUMNS) {
    const [cols] = await pool.query(
      'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?',
      [cfg.database || 'jinglei-chat', table, column],
    );
    if (!cols.length) {
      await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
      console.warn(`[MySQL] 已为 ${table} 补列 ${column}`);
    }
  }

  // 2) 建内存镜像
  const mem = new Database(':memory:');
  mem.pragma('journal_mode = MEMORY');
  mem.exec(SQLITE_DDL);
  if (Number(opts.codeIntervalMs) > 0) mem.codeIntervalMs = Number(opts.codeIntervalMs);

  // 3) 首次迁移：MySQL 为空且有 SQLite 存量库 → backfill 到 MySQL（一次性）
  const [userCountRows] = await pool.query('SELECT COUNT(*) AS n FROM users');
  const mysqlEmpty = Number(userCountRows[0]?.n || 0) === 0;
  if (mysqlEmpty && opts.backfillFile) {
    const snap = readSqliteSnapshot(opts.backfillFile);
    if (snap && (snap.users?.length || 0) > 0) {
      for (const table of TABLES) {
        const rows = snap[table] || [];
        if (!rows.length) continue;
        // 显式带上 id 等列，保持主键/AUTOINCREMENT 与 SQLite 一致
        const cols = Object.keys(rows[0]).filter((c) => c !== undefined);
        const colList = cols.map((c) => `\`${c}\``).join(',');
        const placeholders = cols.map(() => '?').join(',');
        const sql = `REPLACE INTO \`${table}\`(${colList}) VALUES(${placeholders})`;
        for (const r of rows) {
          await pool.query(sql, cols.map((c) => (r[c] === undefined ? null : r[c])));
        }
      }
      // 校准自增计数器，避免新写入与存量 id 冲突
      for (const table of ['users', 'messages', 'contact_groups', 'meetings', 'call_records']) {
        try {
          await pool.query(
            `ALTER TABLE \`${table}\` AUTO_INCREMENT = (SELECT IFNULL(MAX(id),0)+1 FROM (SELECT MAX(id) AS id FROM \`${table}\`) t)`,
          );
        } catch { /* 无 id 列或权限不足时跳过 */ }
      }
      if (typeof opts.onLog === 'function') opts.onLog('[MySQL] 已从 SQLite 存量库迁移数据到 MySQL');
    }
  }

  // 4) 从 MySQL 全量加载到内存镜像（按表顺序）
  for (const table of TABLES) {
    const [rows] = await pool.query(`SELECT * FROM \`${table}\``);
    if (!rows.length) continue;
    const cols = Object.keys(normalizeRow(rows[0]));
    const colList = cols.map((c) => `\`${c}\``).join(',');
    const placeholders = cols.map(() => '?').join(',');
    const insert = mem.prepare(`INSERT OR REPLACE INTO ${table}(${colList}) VALUES(${placeholders})`);
    const insertMany = mem.transaction((allRows) => {
      for (const r of allRows) {
        const n = normalizeRow(r);
        insert.run(...cols.map((c) => (n[c] === undefined ? null : n[c])));
      }
    });
    insertMany(rows);
  }

  // 3.1) 内存镜像自增序列对齐 MySQL
  // 不校准会出大事：INSERT OR REPLACE 显式 id 不会推进 sqlite_sequence，
  // 新用户/消息只拿到从小数字开始的镜像 id，而 MySQL 侧走 AUTO_INCREMENT，
  // 两边 id 从此错位（表现为头像/录音按 id 查不到、更新 0 行）。
  syncAutoIncrement(mem, await readAutoIncrement(pool));

  // 4) 包装写操作：同步更新内存 → 入队异步写穿 MySQL
  let queue = Promise.resolve();
  let pending = 0;
  let failures = 0;
  const onWarn = typeof opts.onWarn === 'function' ? opts.onWarn : (msg) => console.warn(msg);

  function enqueue(sql, params) {
    pending += 1;
    queue = queue.then(async () => {
      const mysqlSql = toMysqlSql(sql);
      try {
        await pool.query(mysqlSql, params);
      } catch (err) {
        failures += 1;
        onWarn(`[MySQL] 写穿失败（${sql.slice(0, 60)}…）：${err.message}`);
        // 写穿失败不抛出到业务层（业务已同步成功），但计数供监控
      } finally {
        pending -= 1;
      }
    });
  }

  const rawPrepare = mem.prepare.bind(mem);
  function wrappedPrepare(sql) {
    const stmt = rawPrepare(sql);
    const rawRun = stmt.run.bind(stmt);
    stmt.run = function (...params) {
      const info = rawRun(...params); // 同步写内存镜像，保持返回值语义（含 lastInsertRowid / changes）
      if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) enqueue(sql, params);
      return info;
    };
    return stmt;
  }
  mem.prepare = wrappedPrepare;

  // db.js 的 migrate() 会在启动时执行 PRAGMA table_info 与 CREATE TABLE IF NOT EXISTS；
  // 内存镜像已建好全部表，这些操作幂等无害。exec 直接透传（migrate 的 ALTER 补列也幂等）。

  mem.__mysql = {
    /** 等待所有写穿任务落盘（进程退出前调用） */
    async flush() { await queue; },
    stats() { return { pending, failures }; },
    async close() { await queue; await pool.end(); mem.close(); },
  };

  return mem;
}

module.exports = { createMySqlDb, toMysqlSql, syncAutoIncrement, readAutoIncrement, TABLES };
