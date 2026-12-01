'use strict';

/**
 * 私聊消息落到智能体账号时的异步钩子。
 * 由 chat 服务在 dm-send 落库并回执后调用，不阻塞消息串行队列。
 */

function createDmHook({
  db, findAgent, engine, toolsFor, appendMessage, dmListFor, replyToUser,
  chatGroupMemberIds, groupListFor, ensureGroupAgent,
} = {}) {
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
    await respond({ agent, fromUserId, convId, incoming, recipients, scope: 'dm' });
  }

  /** 群里 @智能体：回复落在群会话，推给所有群成员（在线终端各推一次） */
  async function afterGroupSend({ groupId, fromUserId, convId, mentionId, message }) {
    let incoming = message;
    if (message?.kind === 'voice') {
      const transcript = String(message.meta?.transcript || '').trim();
      if (!transcript) return;
      incoming = { ...message, kind: 'text', content: transcript };
    } else if (message?.kind !== 'text') return;
    const agent = await findAgent(mentionId);
    if (!agent || !agent.enabled || !chatGroupMemberIds) return;
    let ids = await chatGroupMemberIds(groupId);
    // @智能体即拉其入群并回复：用户不必先手动把机器人加进群（否则@了没反应）。
    if (!ids.includes(agent.userId) && typeof ensureGroupAgent === 'function') {
      await ensureGroupAgent(groupId, agent.userId);
      ids = await chatGroupMemberIds(groupId);
    }
    if (!ids.includes(agent.userId)) return;
    await respond({
      agent, fromUserId, convId, incoming, groupId,
      recipients: ids.map((uid) => ({ userId: uid, peerId: groupId })),
      scope: 'grp',
    });
  }

  async function respond({ agent, fromUserId, convId, incoming, recipients, scope, groupId }) {
    const isGroup = scope === 'grp';
    function broadcast(message) {
      for (const r of recipients) {
        replyToUser(r.userId, isGroup ? 'group-message' : 'dm-message',
          isGroup ? { scope: 'grp', groupId, message } : { scope: 'dm', peerId: r.peerId, message });
      }
    }

    // 工具注册表按智能体白名单动态构造，必须每次随请求注入引擎。
    const tools = typeof toolsFor === 'function' ? toolsFor(agent) : undefined;
    let result;
    try {
      result = await engine.reply({ agent, convId, userId: fromUserId, tools });
    } catch (err) {
      console.error('[agent-hook] 模型调用失败:', err?.message || err);
      const hint = err?.code === 'TIMEOUT' ? '响应超时'
        : err?.code === 'BAD_STATUS' ? '模型服务异常'
          : err?.code === 'NO_KEY' ? '未配置模型密钥' : '服务异常';
      result = { content: `智能体暂时无法回复（${hint}），请稍后再试。`, actions: [] };
    }
    // 思考过程放进 meta.think，不污染可见正文；前端默认折叠、可主动展开。
    const think = typeof result.think === 'string' ? result.think.trim() : '';
    let saved = await appendMessage(db, {
      convId, senderId: agent.userId, kind: 'text',
      content: result.content || '抱歉，我暂时无法回复，请稍后再试。',
      meta: think ? { think } : undefined,
    });
    if (!saved) saved = {
      convId, senderId: agent.userId, kind: 'text',
      content: result.content, meta: think ? { think } : undefined,
    };
    broadcast(saved);

    for (const action of result.actions || []) {
      if (!action || !action.summary) continue;
      const actionThink = typeof action.think === 'string' ? action.think.trim() : '';
      const actionMessage = await appendMessage(db, {
        convId, senderId: agent.userId, kind: 'agent-action',
        content: null, meta: {
          summary: action.summary, ok: action.ok !== false,
          ...(actionThink ? { think: actionThink } : {}),
        },
      });
      if (actionMessage) broadcast(actionMessage);
    }

    if (isGroup) {
      if (typeof groupListFor === 'function') {
        for (const r of recipients) replyToUser(r.userId, 'group-list-result', { groups: await groupListFor(r.userId) });
      }
    } else if (typeof dmListFor === 'function') {
      for (const r of recipients) replyToUser(r.userId, 'dm-list-result', { conversations: await dmListFor(r.userId) });
    }
  }

  return {
    afterDmSend: (payload) => Promise.resolve(afterDmSend(payload)).catch((err) => {
      console.error('[agent-dm-hook] 处理失败:', err?.message || err);
    }),
    afterGroupSend: (payload) => Promise.resolve(afterGroupSend(payload)).catch((err) => {
      console.error('[agent-group-hook] 处理失败:', err?.message || err);
    }),
  };
}

module.exports = { createDmHook };
