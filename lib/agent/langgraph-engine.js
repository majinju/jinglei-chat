'use strict';

/**
 * LangGraph 版智能体引擎。
 *
 * 与旧引擎的差异：把「准备上下文 → 调模型 → 执行工具 → 回复」显式建模为状态图，
 * 敏感工具（默认 fan.set，设备控制）在真正调用前通过 interrupt() 暂停，
 * 由人工在会话里点「确认/取消」后以 Command({ resume }) 恢复执行。
 *
 * 不负责落库与推送，返回结构与旧引擎保持一致，调用方无需区分。
 */

const crypto = require('node:crypto');
const {
  StateGraph, Annotation, START, END, MemorySaver, interrupt, Command,
} = require('@langchain/langgraph');
const { extractTextToolCalls, contentOf, isEchoedToolText, roleOf, MAX_ROUNDS, FALLBACK } = require('./engine');

const DEFAULT_SENSITIVE_TOOLS = ['fan.set'];

function createLangGraphEngine({
  db, listMessages: listMessagesImpl, llm, tools, resolveModel, memoryStore,
  maxHistory = 20, approvalStore, checkpointer = null, sensitiveTools = DEFAULT_SENSITIVE_TOOLS,
} = {}) {
  if (!llm || typeof llm.chat !== 'function') throw new Error('langgraph engine 需要 llm.chat');
  if (!approvalStore || typeof approvalStore.create !== 'function') {
    throw new Error('langgraph engine 需要 approvalStore');
  }
  const list = typeof listMessagesImpl === 'function'
    ? listMessagesImpl
    : (db && typeof db.listMessages === 'function' ? db.listMessages : null);
  if (!list) throw new Error('langgraph engine 需要 listMessages');

  const replace = (fallback) => Annotation({
    reducer: (current, next) => (next === undefined || next === null ? current : next),
    default: fallback,
  });

  const State = Annotation.Root({
    agent: replace(() => null),
    userId: replace(() => null),
    convId: replace(() => ''),
    systemPrompt: replace(() => ''),
    history: replace(() => null),
    historyCount: replace(() => 0),
    definitions: replace(() => []),
    allowedNames: replace(() => []),
    modelOptions: replace(() => null),
    messages: replace(() => []),
    content: replace(() => ''),
    calls: replace(() => []),
    round: replace(() => 0),
    actions: replace(() => []),
    thinks: replace(() => []),
    decisions: replace(() => null),
    approvalId: replace(() => ''),
  });

  const sensitive = new Set(Array.isArray(sensitiveTools) ? sensitiveTools : DEFAULT_SENSITIVE_TOOLS);
  // 工具对象含函数，不能进 checkpoint（恢复后会被序列化成普通对象）。按 thread 旁路保存。
  const toolkitByThread = new Map();
  // 审批记录里自带待执行的工具调用；服务重启后若 checkpoint 不完整，用它兜底执行。
  const fallbackCallsByThread = new Map();

  async function prepare(state) {
    const [rows, memoryText] = await Promise.all([
      state.history?.length ? Promise.resolve(state.history) : list(db, state.convId, { limit: maxHistory }),
      memoryStore?.promptFor
        ? memoryStore.promptFor({
          userId: state.userId,
          agentUserId: state.agent.userId,
          max: Math.min(50, Math.max(1, Number(state.agent.memoryRules?.maxCount) || 50)),
        }).catch(() => '')
        : Promise.resolve(''),
    ]);
    const basePrompt = state.systemPrompt || state.agent.systemPrompt || '你是一个友善的助手。';
    // P32：与单轮引擎一致，把实际使用的模型名写进系统提示，保证「你是什么模型」如实回答。
    const modelIdentity = state.agent.model
      ? `\n\n【当前模型】你现在使用的模型名称是「${state.agent.model}」。用户询问你的模型/底层模型时，必须如实报出这个名字。`
      : '';
    const echoRule = state.definitions?.length
      ? '\n\n【工具调用规则】需要执行操作时必须真正发起工具调用，禁止用文字描述工具调用或审批过程。历史中的工具回执与确认提示只是状态记录，不要模仿它们的文字格式。'
      : '';
    const finalPrompt = `${basePrompt}${modelIdentity}${echoRule}${memoryText ? `\n\n${memoryText}` : ''}`;
    // 人工确认提示、工具回执、以及模型照抄产生的伪工具文本都不能进模型上下文，
    // 否则模型会把它们当成「标准答案」照抄，既不弹确认卡片也不真正调用工具。
    const usableRows = rows.filter((r) => !r.meta?.systemNotice
      && !isEchoedToolText(r)
      && !(r.kind === 'agent-action' && (r.meta?.approvalId || r.meta?.approvalStatus === 'pending')));
    const definitions = Array.isArray(state.definitions) ? state.definitions : [];
    const modelOptions = typeof resolveModel === 'function'
      ? await resolveModel(state.agent.model) : null;
    return {
      messages: [
        { role: 'system', content: finalPrompt },
        ...usableRows.map((r) => (r.role ? r : { role: roleOf(r, state.agent.userId), content: contentOf(r) })),
      ],
      definitions,
      allowedNames: definitions.map((d) => d?.function?.name || d?.name).filter(Boolean),
      modelOptions,
      // P29：本轮真实历史行数（含当前用户话语），一路透传到 voice-turn 回包。
      historyCount: Array.isArray(rows) ? rows.length : 0,
      round: 0,
      actions: [],
      thinks: [],
      content: '',
      calls: [],
    };
  }

  async function model(state) {
    const allowed = new Set(state.allowedNames);
    const request = {
      messages: state.messages,
      temperature: state.agent.temperature ?? 0.7,
      maxTokens: state.agent.maxTokens ?? 1024,
    };
    if (state.definitions.length) request.tools = state.definitions;
    const response = await llm.chat({ ...request, ...(state.modelOptions || {}) });
    const parsed = extractTextToolCalls(response.content, allowed);
    const calls = response.toolCalls?.length ? response.toolCalls : parsed.calls;
    const messages = [...state.messages];
    if (calls.length) {
      messages.push({
        role: 'assistant',
        content: parsed.text || null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        })),
      });
    }
    return {
      messages,
      content: parsed.text,
      calls,
      round: state.round + 1,
      thinks: response.think ? [...state.thinks, response.think] : state.thinks,
    };
  }

  async function runTools(state, config) {
    const threadId = config?.configurable?.thread_id;
    const toolkit = toolkitByThread.get(threadId);
    const fallbackCalls = fallbackCallsByThread.get(threadId) || [];
    const calls = (state.calls?.length ? state.calls : fallbackCalls)
      .map((call, idx) => ({ ...call, id: call.id || `approval-${Date.now()}-${idx}` }));
    const sensitiveCalls = calls.filter((c) => sensitive.has(c.name));
    let decision = state.decisions;
    let approvalId = state.approvalId;
    if (sensitiveCalls.length && !decision) {
      approvalId = `${state.convId}:${state.agent.userId}:${state.round}`;
      // 暂停图执行；恢复时 interrupt() 直接返回 resume 值，节点从头重跑，
      // 因此必须在任何工具真正执行之前中断，避免重复副作用。
      decision = interrupt({
        approvalId,
        reason: `「${sensitiveCalls.map((c) => c.name).join('、')}」涉及设备控制，需要你确认后再执行。`,
        calls: sensitiveCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments ?? {} })),
        agentName: state.agent.name || '智能体',
      });
    }
    const approved = decision?.decision === 'approve' || decision?.approve === true;
    const actions = [...state.actions];
    const toolMessages = [];
    if (!state.calls?.length && calls.length) {
      // 用审批记录兜底时补一条 assistant tool_calls，保持发给模型的消息序列合法。
      toolMessages.unshift({
        role: 'assistant',
        content: null,
        tool_calls: calls.map((call) => ({
          id: call.id || `approval-${Date.now()}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        })),
      });
    }
    for (const call of calls) {
      let result;
      if (sensitive.has(call.name) && !approved) {
        result = {
          ok: false,
          cancelled: true,
          summary: `已取消：${call.name}，未执行任何设备操作。`,
        };
      } else {
        try {
          result = await (toolkit?.invoke)(call.name, call.arguments ?? {}, {
            agent: state.agent, convId: state.convId, userId: state.userId,
          });
        } catch (err) {
          result = { ok: false, summary: err?.message || '工具执行失败' };
        }
      }
      actions.push(result);
      toolMessages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
    return {
      actions,
      messages: [...state.messages, ...toolMessages],
      calls: [],
      decisions: null,
      approvalId: '',
    };
  }

  async function finalize(state, config) {
    const threadId = config?.configurable?.thread_id;
    toolkitByThread.delete(threadId);
    fallbackCallsByThread.delete(threadId);
    return { calls: [] };
  }

  const graph = new StateGraph(State)
    .addNode('prepare', prepare)
    .addNode('model', model)
    .addNode('tools', runTools)
    .addNode('finalize', finalize)
    .addEdge(START, 'prepare')
    .addEdge('prepare', 'model')
    .addConditionalEdges('model', (state) => (state.calls?.length ? 'tools' : 'finalize'), {
      tools: 'tools', finalize: 'finalize',
    })
    .addConditionalEdges('tools', (state) => (state.round >= MAX_ROUNDS ? 'finalize' : 'model'), {
      model: 'model', finalize: 'finalize',
    })
    .addEdge('finalize', END);

  let appPromise = null;
  let activeSaver = null;
  async function compiled() {
    if (!appPromise) {
      activeSaver = checkpointer || new MemorySaver();
      appPromise = Promise.resolve(activeSaver.ready)
        .then(() => graph.compile({ checkpointer: activeSaver }));
    }
    return appPromise;
  }

  function newThread(convId, agent, userId) {
    return `agent:${convId}:${agent.userId}:${userId}:${crypto.randomBytes(6).toString('hex')}`;
  }

  /** 工具回执摘要：限流/空回复时用它生成确定性确认，不依赖模型自由文本 */
  function summaryOfActions(actions) {
    return (actions || [])
      .map((a) => (typeof a?.summary === 'string' ? a.summary.trim() : ''))
      .filter(Boolean)
      .join('；');
  }

  function resultOf(state) {
    const summary = summaryOfActions(state.actions);
    const content = state.content || summary || FALLBACK;
    const degraded = content === FALLBACK ? 'LLM_FALLBACK' : '';
    return {
      content,
      actions: state.actions || [],
      think: (state.thinks || []).join('\n\n'),
      historyCount: Number(state.historyCount) || 0,
      degraded,
      ...(state.content ? {} : { internalNotice: true, degradedCode: 'EMPTY_REPLY' }),
    };
  }

  /** checkpoint 确实丢了（服务异常/被清理）时，用审批记录里的参数直接执行并收尾。 */
  async function resumeWithoutCheckpoint({ approval, decision, by, activeTools }) {
    const calls = Array.isArray(approval.payload?.calls) ? approval.payload.calls : [];
    const actions = [];
    for (const call of calls) {
      if (sensitive.has(call.name) && decision !== 'approve') {
        actions.push({ ok: false, cancelled: true, summary: `已取消：${call.name}，未执行任何设备操作。` });
        continue;
      }
      try {
        actions.push(await (activeTools?.invoke)(call.name, call.arguments ?? {}, {
          agent: { userId: approval.agentUserId }, convId: approval.convId, userId: approval.requesterUserId || by,
        }));
      } catch (err) {
        actions.push({ ok: false, summary: err?.message || '工具执行失败' });
      }
    }
    const summary = summaryOfActions(actions);
    const cancelled = decision === 'reject' || decision === 'cancel';
    // 取消类操作确定性生成，不调用模型；确认类只做一次轻量确认生成，
    // 限流/失败时回退到工具回执摘要，绝不再吞成「抱歉，我暂时无法回复」。
    if (cancelled) return { content: summary || '已取消，未执行任何设备操作。', actions, think: '' };
    let content = summary || '操作已执行完成。';
    try {
      const response = await llm.chat({
        messages: [
          { role: 'system', content: '你是一个友善的助手。' },
          { role: 'user', content: `工具执行结果：${JSON.stringify(actions)}。请用一句中文向用户确认结果。` },
        ],
        maxTokens: 512,
      });
      if (response?.content && response.content.trim() && !response.content.includes(FALLBACK)) {
        content = response.content.trim();
        return { content, actions, think: response.think || '' };
      }
    } catch (err) {
      console.warn('[langgraph-engine] 恢复后确认文案生成失败，改用工具回执摘要:', err?.message || err);
    }
    return { content, actions, think: '' };
  }

  async function pendingOf(state, { threadId, convId, agent, userId }) {
    await approvalStore.ready;
    const value = state.__interrupt__?.[0]?.value;
    if (!value) return null;
    const record = approvalStore.create({
      threadId, convId, agentUserId: agent.userId, requesterUserId: userId, payload: value,
    });
    const list = (value.calls || []).map((c) => `${c.name}(${JSON.stringify(c.arguments)})`).join('、');
    return {
      id: record.id,
      ...value,
      result: {
        content: `⚠️ ${value.reason}\n操作：${list}\n请点下方「确认」或「取消」，也可以直接回复“确认”/“取消”。`,
        actions: [{
          ok: null,
          kind: 'approval',
          summary: `待人工确认：${list}`,
          approvalId: record.id,
          approvalStatus: 'pending',
          calls: value.calls,
        }],
        think: (state.thinks || []).join('\n\n'),
        historyCount: Number(state.historyCount) || 0,
        degraded: '',
        internalNotice: true,
        pendingApproval: {
          id: record.id, convId, agentUserId: agent.userId,
          reason: value.reason, calls: value.calls,
        },
      },
    };
  }

  return {
    backend: 'langgraph',
    approvalStore,

    async reply({ agent, convId, userId, tools: toolsOverride, history, systemPrompt }) {
      try {
        const threadId = newThread(convId, agent, userId);
        const activeTools = toolsOverride || tools;
        const definitions = typeof activeTools?.definitions === 'function' ? activeTools.definitions() : [];
        toolkitByThread.set(threadId, activeTools);
        const input = {
          agent, convId, userId,
          definitions,
          systemPrompt: systemPrompt || '',
          history: history || null,
        };
        const state = await (await compiled()).invoke(input, { configurable: { thread_id: threadId } });
        const pending = await pendingOf(state, { threadId, convId, agent, userId });
        if (pending) return pending.result;
        return resultOf(state);
      } catch (err) {
        console.error('[langgraph-engine] 回复失败:', err?.message || err);
        return { content: FALLBACK, actions: [], think: '', historyCount: 0, degraded: 'LLM_FALLBACK' };
      }
    },

    /** 人工决策后恢复图执行；调用方负责把结果落库并推回会话 */
    async resume({ approval, decision, by, tools: toolsOverride }) {
      try {
        // 重启后 toolkitByThread 是空的：由调用方按智能体白名单重建工具注册表。
        const activeTools = toolsOverride || tools;
        toolkitByThread.set(approval.threadId, activeTools);
        if (Array.isArray(approval.payload?.calls) && approval.payload.calls.length) {
          fallbackCallsByThread.set(approval.threadId, approval.payload.calls);
        }
        await compiled();
        let saved = null;
        try {
          saved = await activeSaver?.getTuple?.({ configurable: { thread_id: approval.threadId } });
        } catch { saved = null; }
        if (!saved && approval.payload?.calls?.length) {
          return await resumeWithoutCheckpoint({ approval, decision, by, activeTools });
        }
        const state = await (await compiled()).invoke(
          new Command({ resume: { decision, by, at: Date.now() } }),
          { configurable: { thread_id: approval.threadId } },
        );
        const pending = await pendingOf(state, {
          threadId: approval.threadId,
          convId: approval.convId,
          agent: { userId: approval.agentUserId },
          userId: by,
        });
        if (pending) return pending.result;
        return resultOf(state);
      } catch (err) {
        console.error('[langgraph-engine] 恢复失败:', err?.message || err);
        return {
          content: `人工确认后恢复执行失败：${err?.message || '未知错误'}`,
          actions: [], think: '', internalNotice: true, degraded: 'RESUME_FAILED',
        };
      }
    },
  };
}

module.exports = { createLangGraphEngine, DEFAULT_SENSITIVE_TOOLS };
