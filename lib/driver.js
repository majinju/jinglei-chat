'use strict';

/**
 * 数据驱动层（P16）
 * ------------------------------------------------------------------
 * 目标：**二选一**，不再维护「MySQL 权威 + SQLite 内存镜像」的双写结构。
 *
 *   - 未配置 MYSQL_HOST → SQLite 文件库（本地开发 / 单机部署）
 *   - 配置了 MYSQL_HOST → MySQL 直连（生产）
 *
 * 两种驱动对外暴露完全一致的 Promise 接口，lib/db.js 的 SQL 只写一份
 * （SQLite 方言），MySQL 侧经 toMysqlSql 转换。
 *
 * 为什么统一成 Promise：better-sqlite3 是同步的，mysql2 是异步的；把 SQLite
 * 的同步结果包一层 async 即可得到同一套语义，调用方一律 await。
 *
 * 与旧实现的区别：没有内存副本，改库立即生效；没有 id 分叉；
 * 不再需要 syncAutoIncrement 之类的补偿逻辑。
 */

const Database = require('better-sqlite3');
const mysql = require('mysql2/promise');

/** 把 SQLite 方言的写 SQL 转成 MySQL 方言 */
function toMysqlSql(sql) {
  let s = sql
    .replace(/\bINSERT\s+OR\s+IGNORE\b/gi, 'INSERT IGNORE')
    .replace(/\bINSERT\s+OR\s+REPLACE\b/gi, 'REPLACE');
  // excluded.col → VALUES(col)（必须在 ON CONFLICT 改写之前做）
  s = s.replace(/\bexcluded\.([a-z_][a-z0-9_]*)/gi, (_m, col) => `VALUES(${col})`);
  // ON CONFLICT(cols) DO UPDATE SET … → ON DUPLICATE KEY UPDATE …
  s = s.replace(/ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+UPDATE\s+SET\s+/gi, 'ON DUPLICATE KEY UPDATE ');
  // SQLite 的两参 MAX 是「取较大值」，MySQL 对应 GREATEST
  s = s.replace(/\bMAX\s*\(\s*last_read_seq\s*,\s*VALUES\(([^)]*)\)\s*\)/gi,
    (_m, expr) => `GREATEST(last_read_seq, VALUES(${expr}))`);
  return s;
}

/** undefined 在两种驱动里都不合法，统一转 null */
function clean(params) {
  return params.map((v) => (v === undefined ? null : v));
}

/**
 * SQLite 驱动（同步底层）
 * ------------------------------------------------------------------
 * 刻意不加 Promise 包装：db.js 里统一写 `await db.prepare(...).get(...)`，
 * 而 `await` 对非 Promise 值是透明的，所以同步实现照样能跑；
 * 好处是测试里可以直接 `db.prepare(...).get(...)` 断言，不必全部改成异步。
 * MySQL 驱动返回 Promise，两者在 await 语义下等价。
 * @param {object} opts { file, codeIntervalMs }
 */
function createSqliteDriver(opts = {}) {
  const raw = new Database(opts.file || ':memory:');
  if (opts.file !== ':memory:') raw.pragma('journal_mode = WAL');
  raw.pragma('foreign_keys = ON');

  return {
    dialect: 'sqlite',
    codeIntervalMs: Number(opts.codeIntervalMs) || 0,
    file: opts.file,
    prepare(sql) { return raw.prepare(sql); },
    exec(sql) { raw.exec(sql); },
    pragma(sql, options) { return raw.pragma(sql, options); },
    close() { raw.close(); },
  };
}

/**
 * MySQL 驱动（直连，无镜像）
 * @param {object} cfg { host, port, user, password, database }
 * @param {object} opts { connectionLimit }
 */
function createMysqlDriver(cfg = {}, opts = {}) {
  const pool = mysql.createPool({
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port) || 3306,
    user: cfg.user || 'root',
    password: cfg.password || '',
    database: cfg.database || 'jinglei_chat',
    waitForConnections: true,
    connectionLimit: Number(opts.connectionLimit) || 8,
    charset: 'utf8mb4',
    timezone: '+00:00',
    // 让 UPDATE 的 affectedRows 返回「匹配行数」而不是「实际改变行数」，
    // 与 SQLite 的 changes 语义一致（否则把备注设成相同值会被判成「没改」）
    flags: ['FOUND_ROWS'],
  });

  return {
    dialect: 'mysql',
    codeIntervalMs: Number(opts.codeIntervalMs) || 0,
    prepare(sql) {
      const text = toMysqlSql(sql);
      return {
        async get(...params) {
          const [rows] = await pool.query(text, clean(params));
          return rows[0];
        },
        async all(...params) {
          const [rows] = await pool.query(text, clean(params));
          return rows;
        },
        async run(...params) {
          const [res] = await pool.query(text, clean(params));
          return { lastInsertRowid: Number(res.insertId) || 0, changes: Number(res.affectedRows) || 0 };
        },
      };
    },
    async exec(sql) {
      // 允许多语句（migrate 的 DDL 块）
      await pool.query({ sql: toMysqlSql(sql), multipleStatements: true }).catch(async () => {
        for (const stmt of splitStatements(sql)) await pool.query(stmt);
      });
    },
    async pragma() { return undefined; }, // MySQL 无 PRAGMA，调用方按方言分支
    async query(sql, params = []) {
      const [rows] = await pool.query(sql, params);
      return rows;
    },
    async close() { await pool.end(); },
  };
}

/** 极简多语句拆分（仅在驱动层兜底用，DDL 内不含分号字面量） */
function splitStatements(sql) {
  return sql.split(';').map((s) => s.trim()).filter(Boolean);
}

/**
 * 建库：按配置二选一
 * @param {object} config 应用配置（含 data / mysql）
 * @returns {Promise<object>} 驱动对象
 */
async function openDatabase(config) {
  const dataCfg = config.data || {};
  if (config.mysql?.enabled) {
    const drv = createMysqlDriver(config.mysql, { connectionLimit: config.mysql.poolSize });
    return drv;
  }
  const fs = require('node:fs');
  const path = require('node:path');
  const dataDir = dataCfg.dir || './data';
  const filename = dataCfg.filename || 'jinglei-chat.db';
  let file = ':memory:';
  if (dataDir !== ':memory:') {
    fs.mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, filename);
  }
  return createSqliteDriver({ file, codeIntervalMs: config.auth?.codeIntervalMs });
}

module.exports = { openDatabase, createSqliteDriver, createMysqlDriver, toMysqlSql };
