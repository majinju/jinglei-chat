'use strict';

/**
 * 智能体工具注册表：把 MCP 能力包装成 OpenAI function-calling 工具。
 */

class ToolDeniedError extends Error {
  constructor(name) {
    super(`工具不在白名单中: ${name}`);
    this.name = 'ToolDeniedError';
  }
}

// 当前 MQTT 场景的工具目录。模板「启动风扇」固定发往 common/wggl。
const CATALOG = {
  'fan.set': {
    name: 'fan.set',
    description: '控制风扇开关。参数 action（模型也可用 power）取值 on 启动、off 关闭；当前 MQTT 模板仅支持启动。',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['on', 'off'] } },
      required: ['action'],
    },
  },
};

function createToolRegistry({ mcp, allowedTools = [] } = {}) {
  const allowed = new Set(Array.isArray(allowedTools) ? allowedTools : []);

  function definitions() {
    return Object.keys(CATALOG)
      .filter((name) => allowed.has(name))
      .map((name) => {
        const def = CATALOG[name];
        return {
          type: 'function',
          function: {
            name: def.name,
            description: def.description,
            parameters: def.parameters,
          },
        };
      });
  }

  async function invoke(name, args, ctx) {
    if (!allowed.has(name)) throw new ToolDeniedError(name);

    if (name === 'fan.set') {
      // 智谱 glm-5.3-flash 偶尔把 action 生成成 power，两种写法都接受。
      const action = args?.action ?? args?.power;
      if (action === 'off') {
        // 现有模板只有启动指令，不能假装发一条关闭指令。
        return { ok: false, summary: '当前模板仅支持启动，暂不支持关闭风扇。' };
      }
      if (action !== 'on') {
        return { ok: false, summary: '参数 action 无效，请使用 on 或 off。' };
      }
      if (!mcp || typeof mcp.callTool !== 'function') {
        return { ok: false, summary: 'MCP 客户端不可用，无法控制风扇。' };
      }
      await mcp.callTool('mqtt_send', { template: '启动风扇', variables: {} });
      return { ok: true, summary: '已通过模板「启动风扇」发送启动指令，风扇已打开。' };
    }

    // 白名单中但目录未实现的工具，显式拒绝而不是静默成功。
    throw new ToolDeniedError(name);
  }

  return { definitions, invoke };
}

module.exports = { createToolRegistry, ToolDeniedError };
