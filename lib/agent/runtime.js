'use strict';

const path = require('node:path');
const { createAgentStore } = require('./store');
const { createLlmClient } = require('./llm-client');
const { createMcpClient } = require('./mcp-client');
const { createToolRegistry } = require('./tools');
const { createAgentEngine } = require('./engine');
const { createDmHook } = require('./dm-hook');
const { createAgentApi } = require('./api');
const agentService = require('./service');
const { appendMessage, listMessages, listDmConversations } = require('../db');

/** 组装智能体运行期依赖；MCP 子进程按需启动，避免无工具调用时占用进程 */
function createAgentRuntime({ config = {}, db, hub } = {}) {
  if (!db) throw new Error('agent runtime 需要 db');
  const options = config.agent || {};
  const store = createAgentStore(db);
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
        mcpClient = createMcpClient({
          command: saved?.command || options.mcpCommand || process.execPath,
          args: saved?.args?.length ? saved.args
            : (options.mcpArgs || [path.resolve('F:/workspace/mqtt-mcp/dist/index.js')]),
          cwd: saved?.cwd || options.mcpCwd || undefined,
          env: saved?.env || options.mcpEnv || undefined,
          timeoutMs: options.mcpTimeoutMs || 15000,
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

  function toolsFor(agent) {
    return createToolRegistry({ mcp: lazyMcp, allowedTools: agent.tools || [] });
  }

  const engine = createAgentEngine({
    db, listMessages, llm, maxHistory: options.maxHistory || 20,
  });

  const dmHook = createDmHook({
    db,
    findAgent: (userId) => store.getAgentByUserId(userId),
    engine,
    toolsFor,
    appendMessage,
    dmListFor: (userId) => listDmConversations(db, userId),
    replyToUser: (userId, type, payload) => {
      if (!hub?.findAllClientsByUserId) return;
      for (const client of hub.findAllClientsByUserId(userId, true)) {
        hub.sendToClient(client, { type, ...payload });
      }
    },
  });

  function createApi({ isAdmin, readBody, readBinary, sendJson }) {
    return createAgentApi({
      db, store, service: agentService, isAdmin, readBody, readBinary, sendJson,
      createMcpClient,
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
    store, service: agentService, llm, engine, dmHook, toolsFor, createApi, close,
    enabled: options.enabled !== false,
    linkAllAgentsToUser: (userId) => agentService.linkAllAgentsToUser(db, userId),
  };
}

module.exports = { createAgentRuntime };
