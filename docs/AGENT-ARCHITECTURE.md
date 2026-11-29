# 智能体（Agent）实现架构与方案对比

> 2026-11-29。本文说明 webth 当前自研智能体 + AnythingLLM RAG 的完整架构，并与 DeepSeek Harness、XXL-AI 做系统对比。

## 1. 完整架构图

![智能体完整架构图](./agent-architecture.svg)

<details><summary>Mermaid 源码（可编辑）</summary>

```mermaid
flowchart TB
  subgraph UI[前端 webth 原生 JS]
    A[聊天输入框 @智能体] --> B[public/chat.js<br/>resolveMentionFromText]
    B --> C[ws dm-send<br/>toUserId=当前会话对方<br/>meta.mention=智能体userId]
    D[agent-admin.html<br/>智能体/技能/MCP/知识库管理] --> E[/api/admin/*]
  end

  subgraph GW[接入层 Node.js]
    C --> F[lib/signaling.js<br/>WS 会话鉴权]
    F --> G[lib/services/chat.js<br/>串行队列 enqueue]
    G --> H[(MySQL / SQLite<br/>conversations + messages)]
    G --> I[agentHook.afterDmSend]
    E --> J[lib/agent/api.js<br/>管理员校验]
  end

  subgraph ENGINE[智能体引擎]
    I --> K[lib/agent/dm-hook.js<br/>按 meta.mention 找智能体]
    K --> L[lib/agent/engine.js<br/>会话历史组装 + 工具白名单]
    L --> M[lib/agent/llm-client.js<br/>智谱 GLM OpenAI 兼容<br/>兼容纯文本 tool_call]
  end

  subgraph TOOLS[工具层]
    L --> N[lib/agent/tools.js<br/>白名单分发]
    N --> O[fan.set<br/>stdio MCP]
    O --> P[mcp-client.js<br/>JSON-RPC 子进程]
    P --> Q[/data/mqtt-mcp<br/>MQTT 发布启动风扇]
    N --> R[knowledge.search<br/>rag-tool.js]
    R --> S[rag-client.js]
    S --> T[(AnythingLLM<br/>jinglei-kb 工作区)]
    T --> U[generic-openai → 智谱 GLM<br/>LanceDB 向量检索]
  end

  L --> V[回复 + agent-action 回执卡片<br/>落回同一 convId]
  V --> W[replyToUser<br/>推给会话双方所有在线终端]
  W --> A

  subgraph VOICE[语音]
    X[录音 WAV] --> Y[/api/chat/upload]
    Y --> H
    X --> Z[/api/agents/transcribe<br/>智谱 glm-asr]
    AA[/api/agents/tts] --> AB[智能体回复播报]
  end
```

</details>

## 2. 各层职责与关键文件

| 层 | 文件 | 职责 |
|---|---|---|
| 账号 | `lib/db.js` `lib/agent/service.js` | `users.account_type=3` 智能体是一等账号；`agents` 表存模型/温度/提示词/头像/工具白名单；创建智能体同时建 user 并自动与所有用户建立好友关系 |
| 会话接入 | `lib/signaling.js` `lib/services/chat.js` | WS 鉴权；`dm-send` 校验好友→落 `conversations/messages`→回执→推对端→异步触发 agentHook；回复落在**同一 convId** |
| 触发 | `lib/agent/dm-hook.js` | 按 `meta.mention`（或私聊对象）找 enabled 智能体；文字直处理、语音需 `meta.transcript`；模型/网络失败回可见兜底消息；回复与工具回执广播给会话双方 |
| 编排 | `lib/agent/engine.js` | 取会话最近 20 条历史，注入系统提示词与工具定义，调用 LLM，解析工具调用并回填结果，输出 `{content, actions}` |
| 模型 | `lib/agent/llm-client.js` | OpenAI 兼容 `/chat/completions`；智谱 GLM 会把 tool call 写成纯文本 `<tool_call>`，客户端兼容解析；剥离 `<think>` |
| 工具 | `lib/agent/tools.js` `lib/agent/mcp-client.js` | 白名单分发；自写 stdio JSON-RPC（initialize / tools/list / tools/call），无第三方依赖 |
| RAG | `lib/agent/rag-client.js` `rag-tool.js` | 调 AnythingLLM 开发者 API：工作区检索；`knowledge.search` 按白名单启用；文档经 `generic-openai` 由智谱向量化，存 LanceDB |
| 回执 | `chat.js` `bubbleHtml` | `agent-action` 卡片展示工具执行结果；验收判据必须是卡片而不是自由文本 |
| 语音 | `public/chat.js` `/api/agents/transcribe` `/api/agents/tts` | WAV 上传落库 + 语音气泡；ASR/TTS 失败降级不阻塞消息本身 |
| 管理面 | `agent-admin.html` `knowledge-admin.html` | 智能体/技能/MCP CRUD、模型下拉、温度滑条、头像上传、工具勾选；知识库文档增删与检索测试 |

## 3. 请求链路（一次 @ 智能体）

1. 用户在会话里输入 `@风扇管家 开风扇`；前端解析出 `mention=userId`，**不跳转会话**，消息仍发给当前会话对方。
2. `dm-send` 落库（同一 `convId`），回执给发送者、推送给对方，`agentHook.afterDmSend` 异步执行。
3. hook 找到智能体，按白名单构造工具集，`engine.reply()` 组装历史并请求智谱 GLM。
4. 模型返回正文或工具调用；工具调用经 stdio MCP（风扇）或 AnythingLLM（知识库）执行。
5. 回复与 `agent-action` 回执以智能体 `userId` 为 sender 落回同一 `convId`，并推送给会话双方的所有在线终端；双方都能看到。
6. 工具层超时/文件不存在等情况在回执里给出明确错误，不再静默失败。

## 4. 关键设计取舍

- **不引入第 3 方编排框架**：当前只有单轮工具调用 + 少量工具，引擎约 135 行，接入 IM 的会话/好友/回执语义比通用 Agent 框架更重。
- **可选能力层**：RAG 用 AnythingLLM 独立容器，不开 RAG 时核心 IM 不受影响；模型密钥只在服务端环境变量。
- **MCP 是「保存启动命令」不是「自动安装」**：程序必须预先存在于容器内（线上卷 `/data/mqtt-mcp`），「刷新工具」才真正 spawn 一次。

## 5. 三方案系统对比：当前自研 vs DeepSeek Harness vs XXL-AI

> 调研时间 2026-11-29；DeepSeek Harness 与 XXL-AI 的事实来自其官方 GitHub README / 官网，Harness 处于开发者预览版，结论可能随版本变化。

| 维度 | 当前自研 + AnythingLLM | DeepSeek Harness（dsh） | XXL-AI |
|---|---|---|---|
| 开发方 | webth 项目自研 | DeepSeek AI | xuxueli（XXL 开源社区） |
| 开源协议 | MIT | MIT | GPL-3.0（衍生分发需注意传染性） |
| 主语言/技术栈 | Node.js + 原生 JS 前端 + SQLite/MySQL 直连 | TypeScript/Node.js，pnpm monorepo，Cordis 插件内核；含 Python SDK | Java 17+ / Maven / XXL-BOOT 生态，Vue3 + Element Plus 前端 |
| 成熟度 | 已在生产跑通 IM + MCP + RAG，功能按需求定制 | **开发者预览版**，README 声明会有破坏性变更，Release 为空 | 2026-09 发布 1.0.0，功能完整、工程化底座齐备 |
| 定位 | 给现有 IM 加一层智能体能力 | 通用 agent harness「一切皆插件」，面向开发者/编码与任务自动化 | 完整 AI Agent 开发平台（B/S 云版 + 桌面 Desk 版） |
| 多模型供应商 | 单一智谱 GLM（OpenAI 兼容客户端，易于扩展） | 模型适配器是插件，可替换（默认 DeepSeek 路由） | 统一 OpenAI 兼容协议，DeepSeek/GLM/Ollama 等，供应商+模型两级管理 |
| RAG/知识库 | AnythingLLM 独立容器 + LanceDB，`knowledge.search` 工具 | 官方 README 未强调 RAG，依赖插件 | 内置 RAG：文档分片向量化 + Milvus + 对话注入 |
| MCP/工具 | 自写 stdio JSON-RPC，工具白名单按智能体配置 | 一切皆插件，工具以插件形式扩展；README 未声明 MCP 支持 | 内置 MCP（stdio + Streamable HTTP），工具自动装配给 Agent |
| 技能/SKILL | 有 skills 表但仅作为提示词片段，未形成执行体系 | 插件化，部分资料称强调技能累积 | SKILL.md + 文件树，自动物化为技能目录 |
| 多智能体编排 | 无（单智能体单轮工具调用） | 支持复杂 agent 循环/插件组合 | 多 Agent 编排 + 资源多选绑定 + 一键 UUID 发布 |
| 会话/权限/好友 | 与 webth IM 深度耦合（account_type、friendships、会话成员、未读、推送） | 与 IM 无关，需要自己把二者接起来 | 自带租户/SSO/RBAC，但账号体系与 webth 不互通 |
| 流式输出 | 无（一次性回复） | 有运行时事件日志，Web UI 展示 | SSE 流式思考/工具/正文，Redis Stream 断线续传 |
| 作为后台服务 | 本身就是 webth Node 服务的一部分 | 可 `dsh web --no-open` 起本地 Web UI；**未见稳定通用 REST API**，作为后端被调用证据不足 | `xxl-ai-api` 是独立 Java 服务，Docker Compose 可部署；前端产物内嵌 jar 单端口发布；有 `/chat/{uuid}` 公开对话页，但**未承诺正式对外 REST API**，集成需适配 |
| 部署依赖 | 现有 Node 容器 + 可选 AnythingLLM 容器 | Node/pnpm 构建，开发者预览；Dependency 较轻 | MySQL 8 + Redis 7 + Milvus 2.6 + JDK17 + Node22（云版）；桌面版零依赖 |
| 与 webth 契合度 | **最高**：同一进程、同一账号/会话/推送体系 | 低：不同进程/语言生态，IM 语义要重写适配 | 中：可作独立后台，但账号、消息推送、@路由要桥接，且引入 Java 全套中间件 |
| 二次开发成本 | 低（代码都在本仓库，已按模块化分层） | 中~高（插件 API 需学习，预览版升级可能破坏改动） | 高（Java 栈 + GPL 约束 + 双系统账号/权限同步） |
| 运维成本 | 低（现有容器） | 中（新增运行时） | 高（新增 3~4 个中间件与服务） |
| 迁移风险 | 无 | 中高：功能看似全，但 IM 集成、稳定性、API 形态未定 | 高：数据双写/账号映射/消息回推/GPL 合规均需设计 |
| 适用结论 | 继续维护，按用户需求小步迭代 | 适合做**离线/编码型 Agent**试验，不适合直接替换当前 IM 智能体 | 适合作为**独立 AI 平台**评估；若 webth 只做前端，可用它当后台，但要接受账号割裂与重运维 |

### 倾向性建议

1. **短期（推荐）**：保留自研引擎，继续用 AnythingLLM 补 RAG；本轮先修完 10 项真机反馈，把模型选择、工具选择、原地 @ 回复、语音体验做扎实。
2. **中期**：若需要多步任务/流式输出/更多 MCP 生态，优先评估 DeepSeek Harness 的 SDK/ACP 以**旁挂**方式调用（webth 仍管会话与推送），不要整体替换；待其脱离开发者预览再定。
3. **长期**：XXL-AI 是否作为后台服务，取决于是否愿意接受 Java 中间件栈与 GPL-3.0。技术上可行（独立 `xxl-ai-api` + webth 通过 HTTP/SSE 桥接），但「webth 只做前端」意味着要放弃现有账号/好友/会话体系的一致性，收益不明。除非产品方向转为通用 Agent 平台，否则不建议迁移。
