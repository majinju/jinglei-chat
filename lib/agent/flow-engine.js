'use strict';

/**
 * 可视化流程执行引擎：把管理员配置的节点/边编译成 LangGraph StateGraph。
 *
 * 流程定义只描述「做什么」：上下文、模型、工具、条件、人工确认、固定回复。
 * 与终端用户账号无关；同一条流程可被任意会话触发，用户身份只用于隔离记忆与权限。
 *
 * 节点类型：start / context / model / tools / tool / condition / reply / approval / end
 * 条件分支边用 label=match|else；人工确认分支边用 label=approved|rejected。
 */

const crypto = require('node:crypto');
const {
  StateGraph, Annotation, START, END, MemorySaver, interrupt, Command,
} = require('@langchain/langgraph');
const { extractTextToolCalls, contentOf, isEchoedToolText, roleOf, FALLBACK } = require('./engine');

const MAX_NODES = 60;
const MAX_EDGES = 120;
const MAX_ROUNDS = 8;

function replace(fallback) {
  return Annotation({
    reducer: (current, next) => (next === undefined || next === null ? current : next),
    default: fallback,
  });
}

const State = Annotation.Root({
  agent: replace(() => null),
  userId: replace(() => null),
  convId: replace(() => ''),
  flowId: replace(() => 0),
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
  lastResult: replace(() => null),
  branch: replace(() => ''),
  decisions: replace(() => null),
  approvalId: replace(() => ''),
});

function template(text, state, lastResult) {
  return String(text ?? '')
    .replace(/\$\{lastText\}/g, String(state.content || ''))
    .replace(/\$\{toolResult\}/g, lastResult ? JSON.stringify(lastResult) : '')
    .replace(/\$\{userId\}/g, String(state.userId ?? ''))
    .slice(0, 2000);
}

function createFlowEngine({
  db, flow, listMessages, llm, tools, resolveModel, memoryStore, approvalStore,
  checkpointer = null, sensitiveTools = ['fan.set'], maxHistory = 20,
} = {}) {
  if (!flow || !Array.isArray(flow.definition?.nodes)) throw new Error('流程定义无效');
  if (!llm || typeof llm.chat !== 'function') throw new Error('流程引擎需要 llm.chat');
  if (!approvalStore || typeof approvalStore.create !== 'function') throw new Error('流程引擎需要 approvalStore');

  const sensitive = new Set(Array.isArray(sensitiveTools) ? sensitiveTools : ['fan.set']);
  const nodes = flow.definition.nodes.slice(0, MAX_NODES);
  const edges = (flow.definition.edges || []).slice(0, MAX_EDGES);
  const byId = new Map(nodes.map((node) => [String(node.id), node]));
  const toolkitByThread = new Map();
  const fallbackCallsByThread = new Map();
  const list = typeof listMessages === 'function' ? listMessages : db?.listMessages;
  if (!list) throw new Error('流程引擎需要 listMessages');

  function outgoing(nodeId) {
    return edges.filter((edge) => String(edge.from) === String(nodeId));
  }

  function nextOf(nodeId, state) {
    const listOfEdges = outgoing(nodeId);
    if (!listOfEdges.length) return END;
    let picked = listOfEdges[0];
    if (state.branch) {
      picked = listOfEdges.find((edge) => String(edge.label || '') === state.branch)
        || listOfEdges.find((edge) => !edge.label)
        || listOfEdges[0];
    }
    const target = String(picked?.to || '');
    return byId.has(target) ? target : END;
  }

  async function contextNode(state) {
    const [rows, memoryText, modelOptions] = await Promise.all([
      state.history?.length ? Promise.resolve(state.history) : list(db, state.convId, { limit: maxHistory }),
      memoryStore?.promptFor
        ? memoryStore.promptFor({
          userId: state.userId,
          agentUserId: state.agent.userId,
          max: Math.min(50, Math.max(1, Number(state.agent.memoryRules?.maxCount) || 50)),
        }).catch(() => '') : Promise.resolve(''),
      typeof resolveModel === 'function' ? Promise.resolve(resolveModel(state.agent.model)) : Promise.resolve(null),
    ]);
    const base = state.systemPrompt || state.agent.systemPrompt || '你是一个友善的助手。';
    const echoRule = state.definitions.length
      ? '\n\n【工具调用规则】需要执行操作时必须真正发起工具调用，禁止用文字描述工具调用或审批过程。历史中的工具回执与确认提示只是状态记录，不要模仿它们的文字格式。'
      : '';
    const usable = rows.filter((r) => !r.meta?.systemNotice && !isEchoedToolText(r)
      && !(r.kind === 'agent-action' && (r.meta?.approvalId || r.meta?.approvalStatus === 'pending')));
    return {
      messages: [
        { role: 'system', content: `${base}${echoRule}${memoryText ? `\n\n${memoryText}` : ''}` },
        ...usable.map((r) => (r.role ? r : { role: roleOf(r, state.agent.userId), content: contentOf(r) })),
      ],
      modelOptions,
      allowedNames: state.definitions.map((d) => d?.function?.name || d?.name).filter(Boolean),
      // P29：历史条数随图状态流转，供最终回包取证明。
      historyCount: Array.isArray(rows) ? rows.length : 0,
    };
  }

  async function callModel(state, params) {
    const request = {
      messages: state.messages,
      temperature: Number(params.temperature ?? state.agent.temperature ?? 0.7),
      maxTokens: Number(params.maxTokens ?? state.agent.maxTokens ?? 1024),
    };
    const definitions = params.useTools === false ? [] : state.definitions;
    if (definitions.length) request.tools = definitions;
    const response = await llm.chat({ ...request, ...(state.modelOptions || {}) });
    const allowed = new Set(state.allowedNames);
    const parsed = extractTextToolCalls(response.content, allowed);
    const calls = response.toolCalls?.length ? response.toolCalls : parsed.calls;
    const messages = [...state.messages];
    if (calls.length) {
      messages.push({
        role: 'assistant',
        content: parsed.text || null,
        tool_calls: calls.map((call) => ({
          id: call.id, type: 'function',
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

  /** 敏感工具在真正执行前 interrupt；与默认引擎共用同一套审批记录与恢复协议。 */
  async function executeCalls(state, calls, config, lastResult) {
    const threadId = config?.configurable?.thread_id;
    const toolkit = toolkitByThread.get(threadId);
    const sensitiveCalls = calls.filter((c) => sensitive.has(c.name));
    let decision = state.decisions;
    let approvalId = state.approvalId;
    if (sensitiveCalls.length && !decision) {
      approvalId = `flow:${flow.id}:${state.convId}:${state.agent.userId}:${state.round}`;
      decision = interrupt({
        approvalId,
        flowId: flow.id,
        reason: `「${sensitiveCalls.map((c) => c.name).join('、')}」涉及设备控制，需要你确认后再执行。`,
        calls: sensitiveCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments ?? {} })),
        agentName: state.agent.name || '智能体',
      });
    }
    const approved = decision?.decision === 'approve' || decision?.approve === true;
    const actions = [...state.actions];
    const toolMessages = [];
    if (!state.calls?.length && calls.length) {
      toolMessages.unshift({
        role: 'assistant', content: null,
        tool_calls: calls.map((call) => ({
          id: call.id || `approval-${Date.now()}`, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        })),
      });
    }
    for (const call of calls) {
      let result;
      if (sensitive.has(call.name) && !approved) {
        result = { ok: false, cancelled: true, summary: `已取消：${call.name}，未执行任何设备操作。` };
      } else {
        try {
          result = await toolkit?.invoke(call.name, call.arguments ?? {}, {
            agent: state.agent, convId: state.convId, userId: state.userId,
          });
        } catch (err) {
          result = { ok: false, summary: err?.message || '工具执行失败' };
        }
      }
      actions.push(result);
      toolMessages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      lastResult = result;
    }
    return {
      actions,
      messages: [...state.messages, ...toolMessages],
      calls: [], decisions: null, approvalId: '', lastResult,
    };
  }

  const builders = {
    start: () => async () => ({}),
    context: () => contextNode,
    model: (params) => async (state, config) => {
      const updated = await callModel(state, params);
      if (!updated.calls.length || params.executeTools === false) return updated;
      // 默认自动执行模型发起的工具调用；管理员也可关掉并显式连到 tools 节点。
      const after = await executeCalls(state, updated.calls, config, null);
      return { ...updated, ...after };
    },
    tools: () => async (state, config) => {
      if (!state.calls?.length) return {};
      return executeCalls(state, state.calls, config, null);
    },
    tool: (params) => async (state, config) => {
      const args = params.args && typeof params.args === 'object' ? { ...params.args } : {};
      for (const [key, value] of Object.entries(args)) {
        if (typeof value === 'string' && value.includes('${')) args[key] = template(value, state, null);
      }
      const call = { id: `flow-tool-${Date.now()}`, name: String(params.name || ''), arguments: args };
      if (!call.name) return {};
      return executeCalls(state, [call], config, null);
    },
    condition: (params) => async (state) => {
      const field = String(params.field || 'lastText');
      const value = field === 'lastText' ? String(state.content || '')
        : field === 'toolResult' ? JSON.stringify(state.lastResult || {})
          : field === 'round' ? String(state.round) : '';
      const expected = String(params.value || '');
      const op = String(params.op || 'contains');
      let hit = false;
      try {
        if (op === 'equals') hit = value === expected;
        else if (op === 'regex') hit = expected ? new RegExp(expected, 'i').test(value) : false;
        else if (op === 'empty') hit = !value.trim();
        else hit = expected ? value.toLowerCase().includes(expected.toLowerCase()) : Boolean(value);
      } catch { hit = false; }
      return { branch: hit ? 'match' : 'else' };
    },
    reply: (params) => async (state) => ({
      content: template(params.text || state.content || FALLBACK, state, state.lastResult),
    }),
    approval: (params) => async (state) => {
      const decision = interrupt({
        approvalId: `flow-approval:${flow.id}:${state.convId}:${Date.now()}`,
        flowId: flow.id,
        reason: String(params.reason || '这一步需要你确认后再继续。'),
        calls: [],
        agentName: state.agent.name || '智能体',
      });
      return { branch: decision?.decision === 'approve' ? 'approved' : 'rejected' };
    },
    end: () => async () => ({ finish: true }),
  };

  const graph = new StateGraph(State);
  for (const node of nodes) {
    const type = String(node.type || 'start');
    if (!builders[type]) continue;
    graph.addNode(String(node.id), builders[type](node.params || {}));
  }
  const starts = nodes.filter((node) => !edges.some((edge) => byId.has(String(edge.from))
    && String(edge.to) === String(node.id)));
  const entry = starts.find((node) => node.type === 'start') || starts[0] || nodes[0];
  graph.addEdge(START, String(entry.id));
  for (const node of nodes) {
    if (!builders[node.type] || node.type === 'end') continue;
    const out = outgoing(node.id);
    if (!out.length) { graph.addEdge(String(node.id), END); continue; }
    if (node.type === 'condition' || node.type === 'approval') {
      const map = {};
      for (const edge of out) map[String(edge.label || (node.type === 'approval' ? 'approved' : 'match'))] = byId.has(String(edge.to)) ? String(edge.to) : END;
      graph.addConditionalEdges(String(node.id), (state) => {
        const key = state.branch || (node.type === 'approval' ? 'approved' : 'match');
        return map[key] ? key : Object.keys(map)[0];
      }, map);
    } else {
      const target = byId.has(String(out[0].to)) ? String(out[0].to) : END;
      graph.addEdge(String(node.id), target);
    }
  }
  for (const node of nodes) if (node.type === 'end') graph.addEdge(String(node.id), END);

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
    return `flow:${flow.id}:${convId}:${agent.userId}:${userId}:${crypto.randomBytes(6).toString('hex')}`;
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
    return {
      content,
      actions: state.actions || [],
      think: (state.thinks || []).join('\n\n'),
      backend: `flow:${flow.id}`,
      historyCount: Number(state.historyCount) || 0,
      degraded: content === FALLBACK ? 'LLM_FALLBACK' : '',
      ...(state.content ? {} : { internalNotice: true, degradedCode: 'EMPTY_REPLY' }),
    };
  }

  async function pendingOf(state, { threadId, convId, agent, userId }) {
    await approvalStore.ready;
    const value = state.__interrupt__?.[0]?.value;
    if (!value) return null;
    const record = approvalStore.create({
      threadId, convId, agentUserId: agent.userId, requesterUserId: userId,
      payload: { ...value, flowId: flow.id },
    });
    const listOfCalls = (value.calls || []).map((c) => `${c.name}(${JSON.stringify(c.arguments)})`).join('、');
    return {
      result: {
        content: `⚠️ ${value.reason}\n${listOfCalls ? `操作：${listOfCalls}\n` : ''}请点下方「确认」或「取消」，也可以直接回复“确认”/“取消”。`,
        actions: [{
          ok: null, kind: 'approval',
          summary: value.calls?.length ? `待人工确认：${listOfCalls}` : `待人工确认：${value.reason}`,
          approvalId: record.id, approvalStatus: 'pending', calls: value.calls || [],
        }],
        think: (state.thinks || []).join('\n\n'),
        historyCount: Number(state.historyCount) || 0,
        degraded: '',
        internalNotice: true,
        pendingApproval: {
          id: record.id, convId, agentUserId: agent.userId,
          reason: value.reason, calls: value.calls || [], flowId: flow.id,
        },
      },
    };
  }

  async function resumeWithoutCheckpoint({ approval, decision, by, activeTools }) {
    const calls = Array.isArray(approval.payload?.calls) ? approval.payload.calls : [];
    const actions = [];
    for (const call of calls) {
      if (sensitive.has(call.name) && decision !== 'approve') {
        actions.push({ ok: false, cancelled: true, summary: `已取消：${call.name}，未执行任何设备操作。` });
        continue;
      }
      try {
        actions.push(await activeTools?.invoke(call.name, call.arguments ?? {}, {
          agent: { userId: approval.agentUserId }, convId: approval.convId,
          userId: approval.requesterUserId || by,
        }));
      } catch (err) {
        actions.push({ ok: false, summary: err?.message || '工具执行失败' });
      }
    }
    const summary = summaryOfActions(actions);
    const cancelled = decision === 'reject' || decision === 'cancel';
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
        return { content: response.content.trim(), actions, think: response.think || '' };
      }
    } catch (err) {
      console.warn('[flow-engine] 恢复后确认文案生成失败，改用工具回执摘要:', err?.message || err);
    }
    return { content, actions, think: '' };
  }

  return {
    backend: `flow:${flow.id}`,
    flowId: flow.id,

    async reply({ agent, convId, userId, tools: toolsOverride, history, systemPrompt }) {
      try {
        const threadId = newThread(convId, agent, userId);
        const activeTools = toolsOverride || tools;
        toolkitByThread.set(threadId, activeTools);
        const definitions = typeof activeTools?.definitions === 'function' ? activeTools.definitions() : [];
        const state = await (await compiled()).invoke({
          agent, convId, userId, flowId: flow.id,
          definitions, systemPrompt: systemPrompt || '', history: history || null,
        }, { configurable: { thread_id: threadId } });
        const pending = await pendingOf(state, { threadId, convId, agent, userId });
        if (pending) return pending.result;
        return resultOf(state);
      } catch (err) {
        console.error('[flow-engine] 执行失败:', err?.message || err);
        return {
          content: `流程执行失败：${err?.message || '未知错误'}`,
          actions: [], think: '', historyCount: 0, degraded: 'LLM_FALLBACK',
        };
      }
    },

    async resume({ approval, decision, by, tools: toolsOverride }) {
      try {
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
          threadId: approval.threadId, convId: approval.convId,
          agent: { userId: approval.agentUserId }, userId: by,
        });
        if (pending) return pending.result;
        return resultOf(state);
      } catch (err) {
        console.error('[flow-engine] 恢复失败:', err?.message || err);
        return {
          content: `人工确认后恢复执行失败：${err?.message || '未知错误'}`,
          actions: [], think: '', internalNotice: true, degraded: 'RESUME_FAILED',
        };
      }
    },
  };
}

module.exports = { createFlowEngine, MAX_NODES, MAX_EDGES };
