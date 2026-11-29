'use strict';

/**
 * 私聊消息落到智能体账号时的异步钩子。
 * 由 chat 服务在 dm-send 落库并回执后调用，不阻塞消息串行队列。
 */

function createDmHook({ db, findAgent, engine, toolsFor, appendMessage, dmListFor, replyToUser } = {}) {
  if (!db || !findAgent || !engine || !appendMessage || !replyToUser) {
    throw new Error('dm hook 缺少依赖');
  }

  async function afterDmSend({ fromUserId, toUserId, convId, message }) {
    if (!message || message.kind !== 'text') return;
    const agent = await findAgent(toUserId);
    if (!agent || !agent.enabled) return;

    // 工具注册表按智能体白名单动态构造，必须每次随请求注入引擎。
    const tools = typeof toolsFor === 'function' ? toolsFor(agent) : undefined;
    const result = await engine.reply({ agent, convId, userId: fromUserId, tools });
    let saved = await appendMessage(db, {
      convId,
      senderId: agent.userId,
      kind: 'text',
      content: result.content || '抱歉，我暂时无法回复，请稍后再试。',
    });
    if (!saved) saved = { convId, senderId: agent.userId, kind: 'text', content: result.content };

    replyToUser(fromUserId, 'dm-message', {
      scope: 'dm', peerId: agent.userId, message: saved,
    });

    for (const action of result.actions || []) {
      if (!action || !action.summary) continue;
      const actionMessage = await appendMessage(db, {
        convId,
        senderId: agent.userId,
        kind: 'agent-action',
        content: null,
        meta: { summary: action.summary, ok: action.ok !== false },
      });
      if (actionMessage) {
        replyToUser(fromUserId, 'dm-message', {
          scope: 'dm', peerId: agent.userId, message: actionMessage,
        });
      }
    }

    if (typeof dmListFor === 'function') {
      replyToUser(fromUserId, 'dm-list-result', { conversations: await dmListFor(fromUserId) });
    }
  }

  return {
    afterDmSend: (payload) => Promise.resolve(afterDmSend(payload)).catch((err) => {
      console.error('[agent-dm-hook] 处理失败:', err?.message || err);
    }),
  };
}

module.exports = { createDmHook };
