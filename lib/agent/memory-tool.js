'use strict';

/** 把长期记忆维护暴露为模型可调用的 memory.write 工具。 */

const NAME = 'memory.write';

function createMemoryTool({ memoryStore, allowed = [] } = {}) {
  const enabled = Boolean(memoryStore) && allowed.includes(NAME);

  function definitions() {
    if (!enabled) return [];
    return [{
      type: 'function',
      function: {
        name: NAME,
        description: [
          '维护「当前用户」的长期记忆，按用户与智能体隔离，绝不能操作其他用户的数据。',
          '当用户明确表达喜好/厌恶、身份、习惯、长期计划，或要求你记住/忘掉某事时，必须主动调用本工具。',
          'add=新增，update=修改，delete=删除，list=查看已有记忆（拿 id 后再 update/delete）。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string', enum: ['add', 'update', 'delete', 'list'],
              description: '要执行的记忆操作',
            },
            content: { type: 'string', description: '记忆内容（add/update 必填，一句话写清事实）' },
            id: { type: 'integer', description: '记忆编号（update/delete 必填，可先 list 获取）' },
          },
          required: ['action'],
        },
      },
    }];
  }

  async function invoke(name, args, ctx) {
    if (name !== NAME || !enabled) throw new Error(`tool ${name} not allowed`);
    // 归属只取运行时上下文，忽略模型传来的任何 userId/agentUserId，防止越权。
    const userId = Number(ctx?.userId);
    const agentUserId = Number(ctx?.agent?.userId);
    if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(agentUserId) || agentUserId <= 0) {
      return { ok: false, summary: '记忆工具缺少用户或智能体上下文' };
    }
    const action = String(args?.action || '').trim();
    try {
      if (action === 'list') {
        const rows = await memoryStore.list({ userId, agentUserId, limit: 50 });
        if (!rows.length) return { ok: true, summary: '当前没有长期记忆。', memories: [], ctx };
        const summary = `当前长期记忆（${rows.length} 条）：\n${rows.map((r) => `#${r.id} ${r.content}`).join('\n')}`;
        return { ok: true, summary, memories: rows, ctx };
      }
      if (action === 'add') {
        const content = String(args?.content || '').trim();
        if (!content) return { ok: false, summary: '记忆内容不能为空' };
        const rules = ctx?.agent?.memoryRules || {};
        const maxCount = Math.max(1, Math.min(1000, Number(rules.maxCount) || 100));
        const row = await memoryStore.create({ userId, agentUserId, content, maxCount });
        return {
          ok: true,
          summary: `已记住：${row.content}（当前共 ${row.total || 1} 条）`,
          memory: row, ctx,
        };
      }
      if (action === 'update') {
        const id = Number(args?.id);
        const content = String(args?.content || '').trim();
        if (!Number.isInteger(id) || id <= 0 || !content) {
          return { ok: false, summary: 'update 需要有效的 id 和 content' };
        }
        const row = await memoryStore.update(id, { content, userId, agentUserId });
        return { ok: true, summary: `已更新记忆 #${row.id}：${row.content}`, memory: row, ctx };
      }
      if (action === 'delete') {
        const id = Number(args?.id);
        if (!Number.isInteger(id) || id <= 0) return { ok: false, summary: 'delete 需要有效的 id' };
        await memoryStore.remove(id, { userId, agentUserId });
        return { ok: true, summary: `已删除记忆 #${id}`, ctx };
      }
      return { ok: false, summary: `未知的记忆操作：${action}` };
    } catch (err) {
      return { ok: false, summary: `记忆操作失败：${err?.message || '未知错误'}` };
    }
  }

  return { definitions, invoke };
}

module.exports = { createMemoryTool, MEMORY_TOOL_NAME: NAME };
