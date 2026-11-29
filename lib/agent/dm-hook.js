'use strict';

/**
 * 私聊消息落到智能体账号时的异步钩子。
 * 由 chat 服务在 dm-send 落库并回执后调用，不阻塞消息串行队列。
 */

function createDmHook({ db, findAgent, engine, toolsFor, appendMessage, dmListFor, replyToUser } = {}) {
  if (!db || !findAgent || !engine || !appendMessage || !replyToUser) {
    throw new Error('dm hook 缺少依赖');
  }

  async function afterDmSend({ fromUserId, toUserId, convId, mentionId, message }) {
    if (!message) return;
    // 文本直接处理；语音消息只有在转写成功（meta.transcript）时才交给模型，
    // 否则模型会看到一串图片 URL，无法理解。语音本身已落库，不影响收发。
    let incoming = message;
    if (message.kind === 'voice') {
      const transcript = String(message.meta?.transcript || '').trim();
      if (!transcript) return;
      incoming = { ...message, kind: 'text', content: transcript };
    } else if (message.kind !== 'text') return;
    // @了谁就唤醒谁：普通会话里 @ 智能体时 toUserId 是会话对方，
    // 智能体仍在同一 convId 里回复，会话双方都能看到。
    const agent = await findAgent(mentionId || toUserId);
    if (!agent || !agent.enabled) return;

    const recipients = [
      { userId: fromUserId, peerId: toUserId },
      { userId: toUserId, peerId: fromUserId },
    ];
    function broadcast(type, payload) {
      for (const r of recipients) replyToUser(r.userId, type, { scope: 'dm', peerId: r.peerId, ...payload });
    }

    // 工具注册表按智能体白名单动态构造，必须每次随请求注入引擎。
    const tools = typeof toolsFor === 'function' ? toolsFor(agent) : undefined;
    let result;
    try {
      result = await engine.reply({ agent, convId, userId: fromUserId, tools });
    } catch (err) {
      // 模型/网络失败必须回一条可见消息，否则用户只看到「没有任何回复」。
      console.error('[agent-dm-hook] 模型调用失败:', err?.message || err);
      const hint = err?.code === 'TIMEOUT' ? '响应超时'
        : err?.code === 'BAD_STATUS' ? '模型服务异常'
          : err?.code === 'NO_KEY' ? '未配置模型密钥' : '服务异常';
      result = { content: `智能体暂时无法回复（${hint}），请稍后再试。`, actions: [] };
    }
    let saved = await appendMessage(db, {
      convId,
      senderId: agent.userId,
      kind: 'text',
      content: result.content || '抱歉，我暂时无法回复，请稍后再试。',
    });
    if (!saved) saved = { convId, senderId: agent.userId, kind: 'text', content: result.content };

    broadcast('dm-message', { message: saved });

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
        broadcast('dm-message', { message: actionMessage });
      }
    }

    if (typeof dmListFor === 'function') {
      for (const r of recipients) {
        replyToUser(r.userId, 'dm-list-result', { conversations: await dmListFor(r.userId) });
      }
    }
  }

  return {
    afterDmSend: (payload) => Promise.resolve(afterDmSend(payload)).catch((err) => {
      console.error('[agent-dm-hook] 处理失败:', err?.message || err);
    }),
  };
}

module.exports = { createDmHook };
