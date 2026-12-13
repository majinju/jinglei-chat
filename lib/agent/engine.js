'use strict';

/**
 * 智能体引擎：把会话历史交给大模型，处理 tool calling 循环。
 * 不负责落库与推送，由调用方（chat 服务）完成。
 */

const MAX_ROUNDS = 3;
const FALLBACK = '抱歉，我暂时无法回复，请稍后再试。';
const TOOL_TAG_RE = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;

function parseTextToolCall(payload) {
  if (!payload) return null;
  let text = String(payload).trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) text = fence[1].trim();
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj.tool_calls)) obj = obj.tool_calls[0];
  if (!obj || typeof obj !== 'object') return null;
  const name = obj.name || obj.tool || obj.function?.name;
  if (typeof name !== 'string' || !name) return null;
  let args = obj.arguments ?? obj.args ?? obj.parameters ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { /* 保留原字符串，由工具层提示参数错误 */ }
  }
  return { name, arguments: args };
}

function extractTextToolCalls(content, allowedNames) {
  if (typeof content !== 'string' || !/<tool_call>/i.test(content)) {
    return { calls: [], text: content || '' };
  }
  TOOL_TAG_RE.lastIndex = 0;
  const calls = [];
  const text = content.replace(TOOL_TAG_RE, (_, payload) => {
    const parsed = parseTextToolCall(payload);
    // 白名单外的名字一律只剥离、不执行，避免模型在文本里编造工具。
    if (!parsed || !allowedNames.has(parsed.name)) return '';
    calls.push({ id: `text-${calls.length + 1}`, name: parsed.name, arguments: parsed.arguments });
    return '';
  });
  return { calls, text: text.replace(/\n{3,}/g, '\n\n').trim() };
}

function contentOf(message) {
  if (message.kind === 'agent-action') {
    // 工具回执只用于界面展示，不作为模型上下文的「待办模板」。
    // 早期这里输出「工具：待人工确认：fan.set(...)」，glm 会照抄成普通文本，
    // 结果既不走审批卡片也不真正调用工具。回执语义改为已完成的事实陈述。
    const meta = message.meta || {};
    if (meta.approvalStatus === 'pending') return '（一条等待用户决定的设备操作）';
    if (meta.approvalStatus === 'rejected' || meta.cancelled) return '（一条设备操作已被用户取消，未执行）';
    if (meta.ok === false) return `（工具执行失败：${meta.summary || message.content || '未知原因'}）`;
    return `（工具已执行完成：${meta.summary || message.content || '已执行'}）`;
  }
  if (message.kind === 'voice') {
    const transcript = String(message.meta?.transcript || '').trim();
    return transcript ? `（语音消息）${transcript}` : '[语音消息，未能转写]';
  }
  return message.content ?? '';
}

/**
 * 历史里模型曾把工具调用写成「工具：待人工确认：fan.set({...})」这样的纯文本，
 * 这类文本既是照抄模板又不是合法工具调用，必须从模型上下文里剔除。
 */
function isEchoedToolText(message) {
  if (message?.kind !== 'text') return false;
  const text = String(message.content || '');
  return /^\s*工具\s*[:：]\s*(待人工确认|待确认|将人工确认)/.test(text)
    || /^\s*fan\.set\s*\(/.test(text);
}

function roleOf(message, agentUserId) {
  return message.senderId === agentUserId ? 'assistant' : 'user';
}

function createAgentEngine({ db, listMessages: listMessagesImpl, llm, tools, resolveModel, memoryStore, maxHistory = 20 } = {}) {
  const list = typeof listMessagesImpl === 'function'
    ? listMessagesImpl
    : (db && typeof db.listMessages === 'function' ? db.listMessages : null);
  if (!list) throw new Error('agent engine 需要 listMessages');
  if (!llm || typeof llm.chat !== 'function') throw new Error('agent engine 需要 llm.chat');

  return {
    async reply({ agent, convId, userId, tools: toolsOverride, history, systemPrompt }) {
      const actions = [];
      const thinks = [];
      let content = '';
      // P29：本轮实际取到的历史条数（含本轮用户话语），供 voice-turn 回包与 A5-4 取证。
      let historyCount = 0;
      try {
        // 记忆读取与历史读取并行；失败不影响主回复（降级为无记忆）
        const [rows, memoryText] = await Promise.all([
          history ? Promise.resolve(history) : list(db, convId, { limit: maxHistory }),
          memoryStore?.promptFor
            ? memoryStore.promptFor({
              userId, agentUserId: agent.userId,
              max: Math.min(50, Math.max(1, Number(agent.memoryRules?.maxCount) || 50)),
            }).catch(() => '')
            : Promise.resolve(''),
        ]);
        historyCount = Array.isArray(rows) ? rows.length : 0;
        const activeTools = toolsOverride || tools;
        const definitions = typeof activeTools?.definitions === 'function' ? activeTools.definitions() : [];
        const basePrompt = systemPrompt || agent.systemPrompt || '你是一个友善的助手。';
        // P32：把本轮真正使用的模型名写进系统提示——用户问「你是什么模型」时
        // 必须按实际配置回答，不能靠模型自己的训练记忆瞎猜（切换模型后答旧名字）。
        const modelIdentity = agent.model
          ? `\n\n【当前模型】你现在使用的模型名称是「${agent.model}」。用户询问你的模型/底层模型时，必须如实报出这个名字。`
          : '';
        const echoRule = definitions.length
          ? '\n\n【工具调用规则】需要执行操作时必须真正发起工具调用，禁止用文字描述工具调用或审批过程。历史中的工具回执与确认提示只是状态记录，不要模仿它们的文字格式。'
          : '';
        const finalPrompt = `${basePrompt}${modelIdentity}${echoRule}${memoryText ? `\n\n${memoryText}` : ''}`;
        const usableRows = rows.filter((r) => !r.meta?.systemNotice
          && !isEchoedToolText(r)
          && !(r.kind === 'agent-action' && (r.meta?.approvalId || r.meta?.approvalStatus === 'pending')));
        const messages = [
          { role: 'system', content: finalPrompt },
          ...usableRows.map((r) => (r.role ? r : { role: roleOf(r, agent.userId), content: contentOf(r) })),
        ];
        const allowedNames = new Set(definitions.map((d) => d?.function?.name || d?.name).filter(Boolean));
        const request = {
          messages,
          temperature: agent.temperature ?? 0.7,
          maxTokens: agent.maxTokens ?? 1024,
        };
        if (definitions.length) request.tools = definitions;

        const modelOptions = typeof resolveModel === 'function'
          ? await resolveModel(agent.model) : null;
        for (let round = 0; round < MAX_ROUNDS; round += 1) {
          const response = await llm.chat({ ...request, ...(modelOptions || {}) });
          if (response.think) thinks.push(response.think);
          // glm-5.3-flash 有时把 tool call 写成纯文本 <tool_call> 标签。
          // 结构化 tool_calls 优先；否则解析文本标签，并从回复中剥离协议文本。
          const parsed = extractTextToolCalls(response.content, allowedNames);
          content = parsed.text;
          const calls = response.toolCalls?.length ? response.toolCalls : parsed.calls;
          if (!calls.length) {
            const answer = content || FALLBACK;
            return {
              content: answer, actions, think: thinks.join('\n\n'),
              historyCount, degraded: answer === FALLBACK ? 'LLM_FALLBACK' : '',
            };
          }

          messages.push({
            role: 'assistant',
            content: content || null,
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            })),
          });
          for (const call of calls) {
            let result;
            try {
              result = await activeTools.invoke(call.name, call.arguments ?? {}, { agent, convId, userId });
            } catch (err) {
              result = { ok: false, summary: err?.message || '工具执行失败' };
            }
            actions.push(result);
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(result),
            });
          }
        }
        const answer = content || FALLBACK;
        return {
          content: answer, actions, think: thinks.join('\n\n'),
          historyCount, degraded: answer === FALLBACK ? 'LLM_FALLBACK' : '',
        };
      } catch (err) {
        console.error('[agent-engine] 回复失败:', err?.message || err);
        return { content: FALLBACK, actions, think: thinks.join('\n\n'), historyCount, degraded: 'LLM_FALLBACK' };
      }
    },
  };
}

module.exports = { createAgentEngine, parseTextToolCall, extractTextToolCalls, contentOf, isEchoedToolText, roleOf, MAX_ROUNDS, FALLBACK };
