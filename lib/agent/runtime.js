'use strict';

const path = require('node:path');
const { createAgentStore } = require('./store');
const { createMemoryStore } = require('./memory-store');
const { createModelStore } = require('../model-config');
const { createLlmClient } = require('./llm-client');
const { createMcpClient } = require('./mcp-client');
const { createToolRegistry } = require('./tools');
const { createRagClient } = require('./rag-client');
const { createRagTool, RAG_TOOL_NAME } = require('./rag-tool');
const { createMemoryTool, MEMORY_TOOL_NAME } = require('./memory-tool');
const { createAgentEngine } = require('./engine');
const { createLangGraphEngine } = require('./langgraph-engine');
const { createApprovalStore } = require('./approval-store');
const { createDbCheckpointer } = require('./db-checkpointer');
const { createDmHook } = require('./dm-hook');
const { createAgentApi } = require('./api');
const agentService = require('./service');
const { appendMessage, listMessages, listDmConversations, updateMessageMeta } = require('../db');

/** 组装智能体运行期依赖；MCP 子进程按需启动，避免无工具调用时占用进程 */
function createAgentRuntime({ config = {}, db, hub, ready } = {}) {
  if (!db) throw new Error('agent runtime 需要 db');
  const options = config.agent || {};
  const store = createAgentStore(db);
  const memoryStore = createMemoryStore(db);
  const modelStore = createModelStore(db);
  // 首次启动用环境变量种子化一条智谱配置，之后全部由管理页动态维护
  Promise.resolve(ready).then(async () => {
    try {
      if (!(await modelStore.list()).length && options.baseUrl && options.apiKey) {
        const defaults = [options.model || 'glm-5.3-flash', 'glm-4.6', 'glm-4.5-air', 'glm-4.5-flash'];
        await modelStore.create({
          name: '智谱 GLM（默认）', baseUrl: options.baseUrl, apiKey: options.apiKey,
          models: Array.from(new Set(defaults)), enabled: true, isDefault: true,
        });
      }
    } catch (err) { console.warn('[model-config] 初始化跳过:', err?.message); }
    try {
      // mqtt-mcp 是外部 stdio MCP 样例：空库时落一条管理记录，
      // 让「MCP 服务」页能查询到，并走在线安装依赖 / 刷新工具流程，
      // 不再只靠环境变量隐式回退（后者仍保留为运行期兜底）。
      if (!(await store.listMcpServers()).length) {
        const script = (options.mcpArgs || [])[0] || '/data/mqtt-mcp/dist/index.js';
        const cwd = options.mcpCwd
          || (/\.js$/.test(script) ? path.dirname(path.dirname(script)) : undefined);
        await store.createMcpServer({
          name: 'MQTT MCP（样例）',
          command: options.mcpCommand || process.execPath,
          args: options.mcpArgs?.length ? options.mcpArgs : [script],
          cwd, env: options.mcpEnv || {}, enabled: true, tools: [],
        });
        console.log('[agent] 已种子化外部 MCP 样例「MQTT MCP（样例）」，可在管理页在线安装依赖并刷新工具');
      }
    } catch (err) { console.warn('[agent] MCP 样例初始化跳过:', err?.message); }
  });
  const llm = createLlmClient({
    baseUrl: options.baseUrl || 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: options.apiKey || '',
    model: options.model || 'glm-5.3-flash',
    timeoutMs: options.timeoutMs || 60000,
  });

  let mcpClient = null;
  let mcpPromise = null;
  let mcpConfigPromise = null;
  // 管理页里启用的 MCP 服务优先，未配置时回退到环境变量/默认 MQTT MCP。
  function resolveMcpConfig() {
    if (!mcpConfigPromise) {
      mcpConfigPromise = store.listMcpServers()
        .then((servers) => servers.find((s) => s.enabled) || null)
        .catch(() => null);
    }
    return mcpConfigPromise;
  }
  function ensureMcp() {
    if (!mcpPromise) {
      mcpPromise = resolveMcpConfig().then((saved) => {
        const args0 = saved?.args?.length ? saved.args : (options.mcpArgs || []);
        if (!args0.length) throw new Error('MCP 未配置启动参数：请检查 MCP 服务配置或环境变量');
        mcpClient = createMcpClient({
          command: saved?.command || options.mcpCommand || process.execPath,
          args: saved?.args?.length ? saved.args : (options.mcpArgs || []),
          cwd: saved?.cwd || options.mcpCwd || undefined,
          env: saved?.env || options.mcpEnv || undefined,
          timeoutMs: options.mcpTimeoutMs || 30000,
        });
        return mcpClient.start();
      }).then(() => mcpClient).catch((err) => {
        mcpPromise = null;
        throw err;
      });
    }
    return mcpPromise;
  }
  const lazyMcp = {
    async callTool(name, args) {
      const client = await ensureMcp();
      return client.callTool(name, args);
    },
    async listTools() {
      const client = await ensureMcp();
      return client.listTools();
    },
  };

  // 知识库是可选能力：配置了 AnythingLLM 才注册 knowledge.search 工具。
  const rag = createRagClient({
    baseUrl: options.ragBaseUrl || '',
    apiKey: options.ragApiKey || '',
    workspace: options.ragWorkspace || 'jinglei-kb',
  });

  function toolsFor(agent) {
    const registry = createToolRegistry({ mcp: lazyMcp, allowedTools: agent.tools || [] });
    const allowed = Array.isArray(agent.tools) ? agent.tools : [];
    const ragTool = createRagTool({ rag, allowed });
    const memoryTool = createMemoryTool({ memoryStore, allowed });
    const extraDefs = [...ragTool.definitions(), ...memoryTool.definitions()];
    if (!extraDefs.length) return registry;
    return {
      definitions: () => [...registry.definitions(), ...extraDefs],
      invoke: (name, args, ctx) => {
        if (name === RAG_TOOL_NAME) return ragTool.invoke(name, args, ctx);
        if (name === MEMORY_TOOL_NAME) return memoryTool.invoke(name, args, ctx);
        return registry.invoke(name, args, ctx);
      },
    };
  }

  // 人工确认：敏感工具（默认控制风扇）先 interrupt，由会话成员确认后再恢复图。
  // AGENT_LANGGRAPH=0 可退回旧版单轮引擎，便于灰度/回滚。
  const approvalStore = createApprovalStore({ ttlMs: options.approvalTtlMs, db, dbReady: ready });
  const checkpointer = createDbCheckpointer(db, ready);
  const engineOptions = {
    db, listMessages, llm, memoryStore, maxHistory: options.maxHistory || 20,
    resolveModel: (name) => modelStore.byModel(name, {
      baseUrl: options.baseUrl, apiKey: options.apiKey,
    }),
  };
  const engine = options.langGraph === false
    ? createAgentEngine(engineOptions)
    : createLangGraphEngine({
      ...engineOptions,
      approvalStore,
      checkpointer,
      sensitiveTools: options.approvalTools,
    });

  const dmHook = createDmHook({
    approvalStore,
    decideApproval: (payload) => decideApproval(payload),
    db,
    findAgent: (userId) => store.getAgentByUserId(userId),
    engine,
    toolsFor,
    appendMessage,
    dmListFor: (userId) => listDmConversations(db, userId),
    chatGroupMemberIds: (gid) => require('../db').chatGroupMemberIds(db, gid),
    // @智能体时静默拉其入群（不经管理员邀请校验），保证@即有回复
    ensureGroupAgent: async (gid, userId) => {
      await db.prepare('INSERT OR IGNORE INTO chat_group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)')
        .run(gid, userId, 'member', Date.now());
    },
    groupListFor: (userId) => require('../db').listChatGroups(db, userId),
    replyToUser: (userId, type, payload) => {
      if (!hub?.findAllClientsByUserId) return;
      for (const client of hub.findAllClientsByUserId(userId, true)) {
        hub.sendToClient(client, { type, ...payload });
      }
    },
  });

  async function decideApproval({ id, decision, by }) {
    await approvalStore.ready;
    const approval = approvalStore.get(id);
    if (!approval || approval.status !== 'pending') return { ok: false, error: 'NOT_PENDING' };
    if (!approvalStore.isParticipant(approval, by)) return { ok: false, error: 'FORBIDDEN' };
    if (decision !== 'approve' && decision !== 'reject') return { ok: false, error: 'BAD_DECISION' };
    approvalStore.resolve(id, decision, by);
    if (approval.messageId) {
      await updateMessageMeta(db, approval.messageId, {
        approvalStatus: decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: by, decidedAt: Date.now(),
      }).catch(() => {});
    }
    // 服务可能已经重启，工具注册表不在内存里；按智能体白名单重建后再恢复图。
    const agent = await store.getAgentByUserId(approval.agentUserId);
    const tools = agent ? toolsFor(agent) : undefined;
    const result = await engine.resume({ approval, decision, by, tools });
    await dmHook.publishApprovalResult(approval, result, decision);
    return { ok: true, result };
  }

  function createApi({ isAdmin, currentUserId, readBody, readBinary, sendJson }) {
    return createAgentApi({
      db, store, memoryStore, service: agentService, isAdmin, currentUserId, readBody, readBinary, sendJson,
      approvalStore, decideApproval,
      createMcpClient, rag, modelStore,
      avatarDir: config.data?.dir
        ? require('node:path').join(config.data.dir, 'avatars') : null,
      llmConfig: {
        baseUrl: options.baseUrl, apiKey: options.apiKey,
        asrModel: options.asrModel, ttsModel: options.ttsModel, ttsVoice: options.ttsVoice,
      },
    });
  }

  async function close() {
    if (mcpClient) await mcpClient.stop();
    mcpClient = null;
    mcpPromise = null;
  }

  return {
    store, memoryStore, modelStore, service: agentService, llm, engine, dmHook, toolsFor, createApi, close, rag,
    approvalStore, decideApproval,
    enabled: options.enabled !== false,
    linkAllAgentsToUser: (userId) => agentService.linkAllAgentsToUser(db, userId),
  };
}

module.exports = { createAgentRuntime };
