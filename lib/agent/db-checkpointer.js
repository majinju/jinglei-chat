'use strict';

/**
 * 持久化版 LangGraph checkpointer。
 *
 * 复用官方 MemorySaver 的完整协议实现（include/list/中断恢复都依赖它），
 * 只把它的两份内部表序列化到 agent_graph_state。这样既不用引入第二套数据库，
 * 也避免自己实现 checkpoint 协议时漏掉 pendingWrites / parentConfig 等细节。
 */

const { MemorySaver } = require('@langchain/langgraph');

const UPSERT = `
  INSERT INTO agent_graph_state(id,storage_json,writes_json,updated_at) VALUES(1,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    storage_json=excluded.storage_json,
    writes_json=excluded.writes_json,
    updated_at=excluded.updated_at
`;

function asNullProto(value) {
  return Object.assign(Object.create(null), value || {});
}

// serde 的序列化结果是 [type, Uint8Array]，普通 JSON 会把 Uint8Array 变成对象。
function encodeState(value) {
  return JSON.stringify(value, (_key, item) => (item instanceof Uint8Array
    ? { __typed: 'Uint8Array', data: Array.from(item) } : item));
}

function decodeState(text) {
  return JSON.parse(text || '{}', (_key, item) => (item && item.__typed === 'Uint8Array'
    ? new Uint8Array(item.data) : item));
}

function createDbCheckpointer(db, ready) {
  if (!db || typeof db.prepare !== 'function') throw new Error('db checkpointer 需要数据库驱动');

  class DbCheckpointer extends MemorySaver {
    constructor() {
      super();
      this.writeQueue = Promise.resolve();
      this.ready = Promise.resolve(ready).then(() => this.load()).catch((err) => {
        console.error('[checkpointer] 初始化失败，退回空状态:', err?.message || err);
      });
    }

    async load() {
      const row = await db.prepare('SELECT storage_json,writes_json FROM agent_graph_state WHERE id=1').get();
      if (!row) return;
      try {
        this.storage = asNullProto(decodeState(row.storage_json));
        this.writes = asNullProto(decodeState(row.writes_json));
      } catch (err) {
        console.error('[checkpointer] 读取持久化状态失败:', err?.message || err);
      }
    }

    persist() {
      const storage = encodeState(this.storage);
      const writes = encodeState(this.writes);
      this.writeQueue = this.writeQueue
        .then(() => db.prepare(UPSERT).run(storage, writes, Date.now()))
        .catch((err) => console.error('[checkpointer] 持久化失败:', err?.message || err));
      return this.writeQueue;
    }

    flush() {
      return this.writeQueue;
    }

    async put(config, checkpoint, metadata) {
      const result = await super.put(config, checkpoint, metadata);
      this.persist();
      await this.flush();
      return result;
    }

    async putWrites(config, writes, taskId, taskPath) {
      const result = await super.putWrites(config, writes, taskId, taskPath);
      await this.persist();
      return result;
    }

    async deleteThread(threadId) {
      const result = await super.deleteThread(threadId);
      await this.persist();
      return result;
    }
  }

  return new DbCheckpointer();
}

module.exports = { createDbCheckpointer };
