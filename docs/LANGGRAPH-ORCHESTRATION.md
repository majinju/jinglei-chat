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

## 4. 自测命令

```bash
npm test                                   # 全量回归（含 LangGraph/审批/持久化）
node --test test/unit/langgraph-engine.test.js test/unit/langgraph-persistence.test.js
node test/manual/langgraph-approval-check.js  # 生产 PC + 手机真机验收
```
