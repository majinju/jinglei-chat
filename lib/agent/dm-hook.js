'use strict';

const { getParticipationStore } = require('./participation-store');
const { allHubs } = require('../signaling');

/**
 * 私聊消息落到智能体账号时的异步钩子。
 * 由 chat 服务在 dm-send 落库并回执后调用，不阻塞消息串行队列。
 */

function createDmHook({
  db, findAgent, engine, toolsFor, appendMessage, dmListFor, replyToUser,
  chatGroupMemberIds, groupListFor, ensureGroupAgent, approvalStore, decideApproval,
} = {}) {
  if (!db || !findAgent || !engine || !appendMessage || !replyToUser) {
    throw new Error('dm hook 缺少依赖');
  }

  /**
   * 会话里直接回复“确认/取消”即可审批待处理动作，
   * 与消息卡片上的按钮走同一条 decideApproval 路径。
   */
  async function tryResolveByText({ convId, fromUserId, content }) {
    if (!approvalStore?.findPending || !decideApproval) return false;
    const text = String(content || '').trim();
    const decision = /^(确认|同意|批准|ok|yes)$/i.test(text) ? 'approve'
      : /^(取消|拒绝|不同意|no)$/i.test(text) ? 'reject' : null;
    if (!decision) return false;
    await approvalStore.ready;
    const pending = approvalStore.findPending({ convId, userId: fromUserId });
    if (!pending) return false;
    await decideApproval({ id: pending.id, decision, by: fromUserId });
    return true;
  }

  async function afterDmSend({ fromUserId, toUserId, convId, mentionId, message }) {
    if (!message) return;
    if (message.kind === 'text' && await tryResolveByText({ convId, fromUserId, content: message.content })) return;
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
    if (message?.kind === 'text' && await tryResolveByText({ convId, fromUserId, content: message.content })) return;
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
    const result = await respond({
      agent, fromUserId, convId, incoming, groupId,
      recipients: ids.map((uid) => ({ userId: uid, peerId: groupId })),
      scope: 'grp',
    });
    // Phase 0 旁路记录：不改回复流程，任何落库失败都不影响已发出的文字回复。
    await recordGroupParticipation({ agent, groupId, incoming, result });
  }

  /** @智能体的文字往返落参会记录与发言轨迹（PRESENT + out 事件），失败只记日志。 */
  async function recordGroupParticipation({ agent, groupId, incoming, result }) {
    try {
      if (!db || typeof db.prepare !== 'function' || !agent?.userId || !groupId) return;
      const store = getParticipationStore(db);
      if (!store) return;
      const participation = await store.ensureActive({
        agentUserId: agent.userId, scope: 'grp', scopeId: String(groupId),
        state: 'PRESENT', meta: { convId: `grp:${groupId}` },
      });
      if (!participation) return;
      // Hub 虚拟 peer 身份骨架（无 socket / 无媒体），失败同样被本 try/catch 吞掉。
      for (const hub of allHubs()) {
        hub.registerVirtualPeer?.({
          userId: agent.userId, scope: 'grp', scopeId: String(groupId),
          state: 'PRESENT', meta: { participationId: participation.id },
        });
      }
      const transcript = String(incoming?.content || '').trim().slice(0, 4000);
      const reply = String(result?.content || '').trim().slice(0, 4000);
      if (!transcript && !reply) return;
      await store.recordEvent({
        participationId: participation.id, direction: 'out', transcript, reply,
      });
    } catch (err) {
      console.error('[agent-participant] 群聊参会轨迹写入失败（不影响回复）:', err?.message || err);
    }
  }

  async function respond({ agent, fromUserId, convId, incoming, recipients, scope, groupId }) {
    const isGroup = scope === 'grp';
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
    if (result.pendingApproval?.id && approvalStore?.enrich) {
      approvalStore.enrich(result.pendingApproval.id, {
        convId, agentUserId: agent.userId, scope, groupId, recipients,
        requesterUserId: fromUserId,
      });
    }
    await persistAndBroadcast({ result, convId, senderId: agent.userId, recipients, isGroup, groupId });
    await refreshLists({ recipients, isGroup });
    return result;
  }

  /** 把智能体回复（正文 + 工具回执）落到同一会话并推给所有成员 */
  async function persistAndBroadcast({ result, convId, senderId, recipients, isGroup, groupId }) {
    function broadcast(message) {
      for (const r of recipients) {
        replyToUser(r.userId, isGroup ? 'group-message' : 'dm-message',
          isGroup ? { scope: 'grp', groupId, message } : { scope: 'dm', peerId: r.peerId, message });
      }
    }
    const think = typeof result.think === 'string' ? result.think.trim() : '';
    const textMeta = {
      ...(think ? { think } : {}),
      ...(result.internalNotice ? { systemNotice: true } : {}),
    };
    let saved = await appendMessage(db, {
      convId, senderId, kind: 'text',
      content: result.content || '抱歉，我暂时无法回复，请稍后再试。',
      meta: Object.keys(textMeta).length ? textMeta : undefined,
    });
    if (!saved) saved = {
      convId, senderId, kind: 'text',
      content: result.content, meta: Object.keys(textMeta).length ? textMeta : undefined,
    };
    broadcast(saved);

    for (const action of result.actions || []) {
      if (!action || !action.summary) continue;
      const actionThink = typeof action.think === 'string' ? action.think.trim() : '';
      const meta = {
        summary: action.summary,
        ok: action.ok !== false,
        ...(actionThink ? { think: actionThink } : {}),
      };
      if (action.kind === 'approval' && action.approvalId) {
        meta.approvalId = action.approvalId;
        meta.approvalStatus = action.approvalStatus || 'pending';
        meta.calls = action.calls;
      }
      const actionMessage = await appendMessage(db, {
        convId, senderId, kind: 'agent-action', content: null, meta,
      });
      if (actionMessage) {
        if (meta.approvalId) approvalStore?.enrich?.(meta.approvalId, { messageId: actionMessage.id });
        broadcast(actionMessage);
      }
    }
  }

  async function refreshLists({ recipients, isGroup }) {
    if (isGroup) {
      if (typeof groupListFor === 'function') {
        for (const r of recipients) replyToUser(r.userId, 'group-list-result', { groups: await groupListFor(r.userId) });
      }
    } else if (typeof dmListFor === 'function') {
      for (const r of recipients) replyToUser(r.userId, 'dm-list-result', { conversations: await dmListFor(r.userId) });
    }
  }

  /** LangGraph 人工确认后，把恢复执行的最终结果推回原会话 */
  async function publishApprovalResult(approval, result, decision) {
    const recipients = approval.recipients || [];
    const isGroup = approval.scope === 'grp';
    // 失败/降级时不要伪装成「已确认，继续执行」，明确告知用户状态。
    const failed = Boolean(result?.degraded);
    const prefix = decision === 'approve'
      ? (failed ? '⚠️ 已确认，但结果生成异常：' : '✅ 已确认，继续执行：')
      : '🚫 已取消：';
    const enriched = {
      ...result,
      content: `${prefix}\n${result.content || ''}`,
      ...(failed ? { internalNotice: true } : {}),
    };
    await persistAndBroadcast({
      result: enriched, convId: approval.convId,
      senderId: approval.agentUserId, recipients, isGroup, groupId: approval.groupId,
    });
    await refreshLists({ recipients, isGroup });
  }

  return {
    afterDmSend: (payload) => Promise.resolve(afterDmSend(payload)).catch((err) => {
      console.error('[agent-dm-hook] 处理失败:', err?.message || err);
    }),
    afterGroupSend: (payload) => Promise.resolve(afterGroupSend(payload)).catch((err) => {
      console.error('[agent-group-hook] 处理失败:', err?.message || err);
    }),
    publishApprovalResult,
  };
}

module.exports = { createDmHook };
