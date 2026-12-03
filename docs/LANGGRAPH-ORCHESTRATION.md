# LangGraph 编排说明：在哪、怎么改、自己怎么扩

## 1. 编排代码在哪

| 文件 | 职责 |
|---|---|
| `lib/agent/langgraph-engine.js` | **状态图的唯一编排入口**：`Annotation.Root` 定义状态通道，`new StateGraph(State)` 定义节点与边 |
| `lib/agent/runtime.js` | 组装引擎、工具注册表、审批存储、持久化 checkpointer；人工确认后重建工具并恢复图 |
| `lib/agent/dm-hook.js` | 把私聊/群聊 @ 消息交给引擎，并把回复/工具回执落回同一会话 |
| `lib/agent/approval-store.js` | 审批记录（持久化到 `agent_approval_state`） |
| `lib/agent/db-checkpointer.js` | 图状态持久化（复用官方 `MemorySaver` 协议，落到 `agent_graph_state`） |
| `lib/agent/api.js` | `POST /api/agents/approvals/:id/decide` 等 HTTP 入口 |
| `public/chat.js` | 审批卡片渲染与点击 |

一句话：**要改流程，只改 `langgraph-engine.js`；要改工具白名单/敏感工具，用管理页或环境变量；要改审批交互，改 `chat.js` + `api.js`。**

## 2. 当前图长什么样

```
START → prepare → model ──有工具调用──→ tools ──未到最大轮数──→ model
                    │                     │
                    └──无工具调用────────→ finalize → END
                                          ↑
                           tool 里的 interrupt() 暂停
                           人工确认 → Command({resume}) → 从 tools 节点继续
```

节点函数（都在 `lib/agent/langgraph-engine.js`）：

- `prepare(state)`：查历史消息 + 注入长期记忆 + 生成工具定义；过滤 `meta.systemNotice` 的审批提示，避免模型照抄；
- `model(state)`：调 LLM，解析 `toolCalls`（兼容模型把 tool call 写成纯文本的情况）；
- `runTools(state, config)`：**敏感工具在这里先 `interrupt()`，确认前绝不执行**；普通工具直接执行；工具结果写成 `role: tool` 消息；
- `finalize(state, config)`：清理按 thread 保存的工具注册表。

边由 `addEdge` / `addConditionalEdges` 定义；条件分别是「模型有没有发工具调用」和「是否达到 `MAX_ROUNDS`」。

## 3. 我自己怎么编排（改流程）

### 3.1 增加一个节点（例：模型调用前先做敏感词审查）

在 `createLangGraphEngine` 内、`prepare` 后面加一个普通函数：

```js
async function guard(state) {
  if (/(删除库|格式化)/.test(state.content || '')) {
    return { content: '这个请求我不能处理。', calls: [], actions: [], __finish: true };
  }
  return {}; // 不改状态
}
```

然后改图：

```js
const graph = new StateGraph(State)
  .addNode('prepare', prepare)
  .addNode('guard', guard)          // 新增
  .addNode('model', model)
  // ...其余节点不变
  .addEdge(START, 'prepare')
  .addEdge('prepare', 'guard')      // 原先直接到 model
  .addConditionalEdges('guard', (s) => (s.__finish ? 'finalize' : 'model'), {
    model: 'model', finalize: 'finalize',
  })
  // ...其余边不变
```

如果新增了状态字段（如 `__finish`），必须在 `Annotation.Root` 里声明，例如 `finish: replace(() => false)`；否则 LangGraph 不会保存/传递它。

### 3.2 新增/移除敏感工具

不用改图：

- 管理页「智能体 → 工具白名单」勾选工具，模型才看得到；
- 环境变量 `AGENT_APPROVAL_TOOLS=fan.set,device.power` 指定哪些工具需要人工确认（逗号分隔）；
- `AGENT_LANGGRAPH=0` 一键回退旧版单轮引擎。

敏感工具的语义在这里：**interrupt 必须发生在 `tools.invoke()` 之前**。恢复后节点会从头重跑，所以不要在 interrupt 前产生副作用。

### 3.3 注意事项（踩过的坑）

1. **函数不能进 checkpoint**：工具注册表含 `invoke` 函数，被序列化后会失效。代码用 `toolkitByThread` 按 thread 旁路保存；服务重启后由 `runtime.decideApproval()` 重建并传给 `engine.resume({ tools })`。新增自定义工具时要保证 `toolsFor(agent)` 能重建出来。
2. **节点名不能和 state channel 同名**：曾经把节点叫 `tools`、state 也叫 `tools`，导致状态解析异常；现在节点叫 `tools`、state 叫 `definitions`。
3. **给会话看的提示不要进模型上下文**：审批提示必须带 `meta.systemNotice` 并从历史里过滤，否则模型会照抄“等待确认”而不调用工具。
4. **持久化**：审批记录和图状态都在业务库（`agent_approval_state` / `agent_graph_state`），重启后仍可点确认；新增表要同时改 `lib/db.js` 的 `DDL` 和 `lib/schema-mysql.js` 的 `MYSQL_DDL`。checkpoint 若异常缺失，`resume()` 会用审批记录里的 `payload.calls` 直接执行并收尾，所以敏感工具的调用参数必须写进审批记录。
5. **改完必须重启服务**，并用真机验证 PC + 手机两端；本地 `npm test` 只是回归信号。

## 3.4 一定要写代码吗？有没有"扣子"那样的可视化界面？

直接回答：**当前版本是代码编排，没有拖拽式可视化界面**；但"实现一个流程就要写很多代码"这个印象需要澄清。

### 为什么这样设计

- 本项目里的智能体是**IM 会话内嵌的智能体**：它要读写本系统的会话、好友、群、审批消息，节点逻辑和数据库/WS 深度耦合。扣子、Dify 这类可视化平台是**独立托管**的工作流，把 IM 会话接进去反而要写更多胶水代码。
- LangGraph 本身是**代码优先**的框架，官方也提供 LangGraph Studio 做可视化调试/观测，但节点定义仍然是代码。可视化拖拽和代码编排不是互斥关系。
- 真正改流程时，通常只动 20～40 行（一个节点函数 + 两三条边），不是"实现一次写一大坨"。日常调整（提示词、工具白名单、哪些工具要审批、记忆条数）全部在管理页/环境变量里完成，**不需要写代码、不需要改图**。

### 什么时候该考虑可视化

| 需求 | 建议 |
|---|---|
| 改提示词、工具白名单、审批工具、记忆条数 | 管理页/`.env`，不用改代码 |
| 加一两个固定节点（如前置审查、后置总结） | 按 3.1 写 20 行代码，最省事 |
| 业务流程频繁变更、需要非技术人员自行拖拽编排 | 才值得引入可视化编排器（Dify / LangFlow / 自研） |
| 需要多智能体协作、复杂分支、人工节点 | LangGraph 代码编排反而更可控 |

### 如果确实要可视化，有三条路

1. **LangGraph Studio**：官方工具，可视化看图和调试时点，但编排仍写代码。接入成本最低。
2. **Dify / LangFlow**：拖拽编排 + 自带 Web 界面。但它们的服务、账号、工具体系和本系统不同，需要把"发消息/通讯录/审批"重新封装成它们的工具插件，工作量和维护成本明显更高。
3. **自研轻量编排页**：把节点/边存进数据库，前端拖拽后生成图配置，引擎按配置组装。适合流程变化很频繁的场景；对本项目的固定四节点流程属于过度工程。

**结论**：当前这个场景用代码编排是主流且合理的做法（LangGraph 官方就是这样用的）。等真的出现"非技术人员要频繁改流程"的需求，再评估第 2/3 条路，届时的工具接口已经现成，迁移成本可控。

## 4. 自测命令

```bash
npm test                                   # 全量回归（含 LangGraph/审批/持久化）
node --test test/unit/langgraph-engine.test.js test/unit/langgraph-persistence.test.js
node test/manual/langgraph-approval-check.js  # 生产 PC + 手机真机验收
```

## 5. 管理员可视化编排（P24，面向复杂场景）

前面第 3.4 节写的是「代码编排够用」的旧结论。按你的要求，现已提供**管理员可视化编排**，按复杂场景设计，不依赖某个终端用户账号。

### 5.1 入口与权限

- 页面：`/flow-admin.html`（已加入服务端管理员页面白名单，未登录跳转首页，非管理员 403）。
- 入口：智能体控制台顶部「流程编排」标签。
- 配置主体只有**管理员**；终端用户只触发流程，看不到、也改不了流程定义。流程按 `agent_user_id` 绑定到智能体身份，**不涉及任何用户账号、密码或会话**。

### 5.2 怎么配

1. 打开 `/flow-admin.html`，左侧拖节点到画布：开始 / 准备上下文 / 调用模型 / 执行待调用工具 / 指定工具 / 条件分支 / 固定回复 / 人工确认 / 结束。
2. 点节点右上角的 `○`，再点目标节点即可连线；条件分支的连线标签填 `match` / `else`，人工确认填 `approved` / `rejected`。
3. 点节点在右侧改参数（提示词之外的温度、工具名与参数 JSON、条件表达式、回复模板、确认文案）。
4. 顶部填流程名、选择要绑定的智能体，点「保存」。停用的流程不生效，切回默认 LangGraph 引擎。
5. 「载入示例流程」给出最小可用链路：开始 → 准备上下文 → 调用模型 → 结束。

### 5.3 执行与存储

- 定义存在 `agent_flows` 表（`definition_json`），只保存白名单节点类型和边，不接受任意代码。
- `lib/agent/flow-engine.js` 把定义编译成 `StateGraph`：每个节点是普通 `async` 函数，条件/审批用 `addConditionalEdges`，敏感工具仍在 `invoke()` 之前 `interrupt()`。
- `runtime.js` 只做分发：智能体绑定了启用流程就走流程引擎，否则走默认引擎；未决审批按 `payload.flowId` 找回原流程，重启后仍可确认。
- 支持 `${lastText}` / `${toolResult}` 模板变量，可在固定回复里引用上一轮结果。

### 5.4 边界

- 当前节点集是执行型（上下文/模型/工具/条件/回复/审批），不是图灵完备脚本；复杂分支通过多个条件节点串联实现。
- 流程切换立即生效（`updatedAt` 变化时重建引擎）；正在执行中的审批按发起时的流程 ID 恢复。
- 真机修改流程后仍需按项目红线做 PC + 手机双端验收。
