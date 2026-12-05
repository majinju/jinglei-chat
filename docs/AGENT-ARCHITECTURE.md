# 智能体（Agent）实现架构与三方案逐步对比

> 更新：2026-11-30。以**当前线上实现**为准：智能体控制台五个分区（智能体/技能/MCP/知识库/模型配置）、模型供应商数据库配置、原地 @ 回复、MCP 自动安装、AnythingLLM RAG、语音消息。外部方案信息来自其官方文档/仓库，DeepSeek Harness 仍为开发者预览版，结论随版本变化。

## 1. 架构总览

![智能体完整架构图](./agent-architecture.svg)

一句话概括：**webth 是「IM 会话内核 + 轻量自研 Agent 编排 + 可插拔能力（MCP/RAG）」**，模型、工具、知识库都通过管理页配置进数据库，运行时按智能体配置动态装配，结果落回原会话并推送给会话双方。

分层：

| 层 | 组件 | 职责 |
|---|---|---|
| 用户入口 | `public/index.html` `public/chat.js` | 会话、@提及、消息气泡、语音、工具回执卡片 |
| 管理入口 | `public/agent-admin.html` + 4 个 iframe/子页 | 智能体、技能、MCP、知识库、模型配置五分区 |
| 接入 | `lib/signaling.js` `lib/services/auth.js` `lib/services/chat.js` | WS 鉴权、消息串行队列、落库、推送 |
| 触发 | `lib/agent/dm-hook.js` | 从 `meta.mention` 找智能体，触发回复，广播双方 |
| 编排 | `lib/agent/engine.js` `lib/agent/langgraph-engine.js` `lib/agent/tools.js` | 历史组装、LangGraph 状态图、人工确认、白名单、工具调用循环、动作回执 |
| 模型 | `lib/model-config.js` `lib/agent/llm-client.js` | 供应商/模型配置唯一来源；按所选模型动态选 Base URL/Key |
| 工具 | `lib/agent/mcp-client.js` `lib/agent/rag-client.js` `rag-tool.js` | stdio MCP、AnythingLLM 知识库检索、自动安装依赖 |
| 数据 | `lib/db.js` `lib/driver.js` `lib/schema-mysql.js` | SQLite / MySQL **二选一**；表结构同时维护两套 DDL |
| 部署 | `docker-compose.yml` `scripts/` | Node 容器、MySQL、coturn、mediasoup、AnythingLLM |

## 2. 一次 @ 智能体的流程图

```mermaid
sequenceDiagram
  participant U as 用户A（会话A-B）
  participant FE as public/chat.js
  participant WS as signaling + chat.js
  participant DB as 会话库（MySQL/SQLite）
  participant HK as dm-hook.js
  participant EN as engine.js
  participant MC as llm-client.js + model_providers
  participant TL as tools.js
  participant MP as stdio MCP / AnythingLLM
  participant PEER as 用户B

  U->>FE: 输入 @风扇管家 开风扇
  FE->>FE: resolveMentionFromText() 得到 mention=userId
  FE->>WS: dm-send(toUserId=B, meta.mention=智能体)
  WS->>DB: 落 conversations/messages（convId=dm:A:B）
  WS->>PEER: 推送 dm-message（原会话）
  WS->>HK: afterDmSend({from:A,to:B,convId,mentionId})
  HK->>HK: findAgent(mentionId) + enabled 校验
  HK->>EN: reply(agent, history, whitelist)
  EN->>MC: chat({model, messages, tools, baseUrl, apiKey})
  MC-->>EN: content 或 tool_call
  alt 调用工具
    EN->>TL: 白名单分发 tool name
    TL->>MP: fan.set → MCP；knowledge.search → RAG
    MP-->>TL: 执行结果
    TL-->>EN: tool result + action
    EN->>MC: 带结果再请求（多轮）
  end
  EN-->>HK: {content, actions}
  HK->>DB: appendMessage（senderId=智能体userId，同 convId）
  HK->>U: 推送 reply + agent-action
  HK->>PEER: 推送 reply + agent-action
```

关键语义：**智能体是一等账号（`users.account_type=3`），回复不是新会话，而是同一个 `convId` 的一条消息**，所以双方都能看到。

## 3. 每一步使用的组件与业务代码位置

| # | 步骤 | 组件/能力 | 业务代码 | 数据/协议 |
|---|---|---|---|---|
| 1 | 输入 @ 名称 | 原生 JS 解析器 | `public/chat.js` `resolveMentionFromText()` | 文本匹配智能体 name |
| 2 | 发送 DM | WS 信令 | `lib/signaling.js` → `lib/services/chat.js` `dm-send` | `toUserId=当前会话对方`，`meta.mention=智能体 userId`；**不跳转会话** |
| 3 | 消息落库与推送 | 串行 `enqueue()` | `lib/services/chat.js` | `conversations` / `messages`；`pushDmMessage` |
| 4 | 触发智能体 | hook | `lib/agent/dm-hook.js` `afterDmSend()` | 白名单精确转发，`meta.mention` 优先 |
| 5 | 找智能体 | 账号+配置 | `lib/agent/store.js` `findAgent()` `mapAgent()` | `users`(account_type=3) + `agents` |
| 6 | 组历史 | 会话历史 | `lib/agent/engine.js` `listMessages()` | 最近 20 条，含同一 convId |
| 7 | 解析模型 | 模型配置 | `lib/model-config.js` `byModel()` | `model_providers.models_json` / `base_url` / `api_key` |
| 8 | 调模型 | OpenAI 兼容客户端 | `lib/agent/llm-client.js` | `/chat/completions`；兼容智谱纯文本 `<tool_call>`；剥离 `<think>` |
| 9 | 白名单分发 | 工具路由 | `lib/agent/tools.js` `toolsFor()` | 仅智能体勾选的工具可用 |
| 10 | MCP 调用 | 自写 stdio JSON-RPC | `lib/agent/mcp-client.js` | `initialize`/`tools/list`/`tools/call`；`fan.set` → `/data/mqtt-mcp` → MQTT |
| 11 | MCP 安装 | 依赖自动安装 | `lib/agent/api.js` `POST /api/admin/mcp/:id/install` | npx/uvx 预拉取；本地 cwd `npm install --include=dev --ignore-scripts` |
| 12 | 知识库检索 | AnythingLLM API | `lib/agent/rag-client.js` `rag-tool.js` | `/workspace/{slug}/chat`；`metadata` JSON 字符串解析出标题/词数 |
| 13 | 结果回填 | 动作回执 | `lib/agent/engine.js` `bubbleHtml()` | `agent-action` 卡片 |
| 14 | 回复落库/广播 | hook + 推送 | `lib/agent/dm-hook.js` `broadcast()` | 同 `convId`；推给会话双方所有在线终端 |
| 15 | 语音消息 | ASR/TTS | `public/chat.js` `/api/agents/transcribe` `/api/agents/tts` | WAV 上传落库；文件返回 `audio/wav` |
| 16 | 管理配置 | 控制台 | `public/agent-admin.html` `model-admin.html` `knowledge-admin.html` | 五分区表单 + iframe |

## 4. 当前实现的关键语义

### 4.1 数据模型（`lib/db.js` + `lib/schema-mysql.js`）

| 表 | 关键字段 | 用途 |
|---|---|---|
| `users` | `account_type=3` | 智能体是账号，有 userId、好友关系、消息 senderId |
| `agents` | `model` `temperature` `system_prompt` `avatar_url` `tools_json` | 智能体运行配置；工具白名单 |
| `model_providers` | `base_url` `api_key` `models_json` `fetched_models_json` | **模型配置唯一来源**：前者是项目使用范围，后者是官方接口候选缓存 |
| `skills` | `name` `content` | 技能片段，目前作为提示词上下文 |
| `mcp_servers` | `command` `args_json` `cwd` `env_json` `enabled` | MCP 启动配置，保存时可自动安装依赖 |
| `conversations` / `messages` | `convId` `senderId` `kind` `meta` | IM 会话与消息；`meta.mention` 触发智能体 |
| `friends` | `userA/userB` | 智能体创建时与所有用户自动建好友 |

> 数据层是**二选一**：服务器 `MYSQL_HOST` 有值时只走 MySQL 直连（日志 `[MySQL] 已连接 …（直连，无 SQLite 镜像）`）；本地为空时走 SQLite。两套 DDL 只是兼容两种运行模式，不是双写、不是同步。

### 4.2 智能体控制台（五分区）

`public/agent-admin.html` 是父页面，通过五个 Tab 切换；知识库与模型配置以 iframe 嵌入，保持与智能体同一层级：

| Tab | 页面 | 功能 |
|---|---|---|
| 01 智能体 | `agent-admin.html` 内联面板 | CRUD、模型下拉、温度滑条、头像上传、工具白名单勾选 |
| 02 技能 | `agent-admin.html` 内联面板 | 技能提示词片段 CRUD |
| 03 MCP 服务 | `agent-admin.html` 内联面板 | command 下拉、args/env 多行、保存后自动安装、刷新发现工具 |
| 04 知识库 | `knowledge-admin.html?embed=1` | 文档增删、词数/发布时间、检索测试 |
| 05 模型配置 | `model-admin.html?embed=1` | 供应商 CRUD、官方模型拉取、候选标签点选/取消、手动输入、连通性测试 |

### 4.3 模型与调用链路

- 模型下拉只列 `model_providers.models_json`（项目使用范围），不会因「拉取官方列表」自动扩大；
- 官方 `/models` 结果写 `fetched_models_json`，在管理页以可点标签展示，点一次加入、再点一次移除，也支持直接输入；
- 编辑供应商时 API Key 输入框留空 = 保持原密钥，掩码值不会被回写；
- `engine.reply()` 调 `resolveModel(agent.model)` → `modelStore.byModel()` 找到对应供应商 Base URL/Key，再交给 `llm-client` 发 `/chat/completions`。

### 4.4 MCP 工具

- 命令用下拉（node/python/npx/uvx/自定义），args 每行一个、env 每行 `KEY=VALUE`；
- 保存时默认自动安装依赖：npx/uvx 预拉取包，本地目录在 cwd 执行 `npm install --include=dev --ignore-scripts`（跳过 prepare，兼容已编译 dist）；
- 「刷新工具」才真正 spawn 子进程做 `tools/list`；工具执行走自写 JSON-RPC，没有引入第三方 MCP SDK；
- 典型工具 `fan.set`：stdio MCP → `/data/mqtt-mcp/dist/index.js` → MQTT 发布指令；结果以 `agent-action` 卡片回显，超时/缺路径给明确错误。

### 4.5 RAG 与语音

- RAG 走 AnythingLLM 开发者 API，工作区 `jinglei-kb`，向量库 LanceDB，embedding/chat 由智谱提供；
- `knowledge.search` 在工具白名单勾选后可用；文档 `metadata` 是 JSON 字符串，客户端解析出 title/wordCount/published 再展示；
- 语音消息：录音 WAV → `/api/chat/upload` → 气泡，`audio/wav` MIME 正确；工具栏麦克风走 `ASR → 文本进输入框`；智能体回复可 TTS 播报。

### 4.6 关键取舍与已知边界

- **LangGraph 编排 + 自研兜底**：默认用 `StateGraph`（准备上下文 → 模型 → 工具 → 回复）跑智能体，`AGENT_LANGGRAPH=0` 可退回旧版单轮引擎；
- **原地回复**优先于通用 Agent 会话：保持 IM 会话语义（双方可见、未读、推送）；
- **能力可选**：不开 RAG/MCP 时核心 IM 不受影响；
- **尚不具备**：多 Agent 编排、SSE 流式、跨会话长期记忆、内置向量库、工具沙箱、完整可观测轨迹。

### 4.7 人工确认（LangGraph interrupt）

- 敏感工具默认 `fan.set`（`AGENT_APPROVAL_TOOLS` 可配）。模型发出工具调用后，图在真正调用前 `interrupt()`，工具一次都没执行；
- 会话里落一条 `agent-action` 消息，`meta.approvalId` + `meta.approvalStatus='pending'` 让前端渲染「确认执行 / 取消」按钮；也可直接回复“确认 / 取消”；
- 两种入口都走 `POST /api/agents/approvals/:id/decide`（会话参与者或管理员），服务端 `Command({resume})` 恢复同一张图：批准后执行工具并把最终结果推回原会话，拒绝则生成 `cancelled` 回执；
- 记录放在 `lib/agent/approval-store.js`，默认 TTL 15 分钟；传入 `db` 时整表序列化到 `agent_approval_state`，重启后仍可查/可审批；
- 图状态由 `lib/agent/db-checkpointer.js` 持久化到 `agent_graph_state`（复用官方 `MemorySaver` 协议实现，不另起数据库）；工具注册表含函数不能进 checkpoint，按 thread 旁路保存，重启后由 `runtime.decideApproval` 按智能体白名单重建再恢复图；若 checkpoint 确实缺失，审批记录里的 `payload.calls` 可直接执行并收尾。

### 4.8 MCP Server（把 IM 能力开放给 WorkBuddy）

- `mcp/server.js`：JSON-RPC 2.0 协议核心（`initialize` / `ping` / `tools/list` / `tools/call`），stdio 与 HTTP 共用；`mcp/http-server.js` 提供 **Streamable HTTP** 传输（`POST /mcp`、`Mcp-Session-Id`），默认 `127.0.0.1:3007`；
- 认证优先走浏览器弹窗：`jinglei_auth_start()` 返回本地 `/auth?state=…` → 用户浏览器输入账号密码 → `POST /auth/callback` 转发登录并保存 token → `jinglei_auth_wait(state)` 一次性领取身份；密码不进入模型上下文、不写盘、不回显。`jinglei_login(account,password)` 与 `JINGLEI_SESSION`/`JINGLEI_ACCOUNT+JINGLEI_PASSWORD` 仍作兼容；
- 工具：登录状态、会话列表、历史消息、发文本/图片/附件、通讯录、群聊、待审批列表、审批确认；
- 聊天/通讯录走 WS（`/ws?st=<token>`，串行请求避免回包串包），上传/登录/审批走 HTTP；WS 地址由 `JINGLEI_BASE_URL` 自动推导；
- WorkBuddy 配置在 `~/.workbuddy/mcp.json`，`type: "streamableHttp"` + `url: "http://127.0.0.1:3007/mcp"`；需先 `npm run mcp:http` 启动服务，再在连接器界面信任/重载。编排细节另见 `docs/LANGGRAPH-ORCHESTRATION.md`。

## 5. 逐步对比：当前实现 vs DeepSeek Harness vs XXL-AI

> 判读口径：**「更强」**指该环节第三方方案原生能力明显更完整；**「不如」**指换成第三方后会丢失 webth 现有语义；**「旁挂」**指只把它当后台能力、webth 仍管会话。DSH 信息来自官方文档站（插件 SDK、LLM Streaming、Session/Persistence、Tool Pipeline、API Gateway、Python SDK、MCP Memory、Web Server 等目录），XXL-AI 来自官网/README 与既往调研（Agent 编排、MCP/SKILL/RAG、多供应商、SSE、租户/RBAC、MySQL/Redis/Milvus、`xxl-ai-api`）。

| 环节 | webth 当前实现 | DeepSeek Harness（dsh）对应 | XXL-AI 对应 | 结论 |
|---|---|---|---|---|
| 用户入口 | `chat.js` 原生 JS，气泡/@/语音/工具卡片 | Web UI（127.0.0.1:3080）+ Web Client 模块/Slots | Vue3 + Element Plus 管理台、独立 `/chat/{uuid}` 页 | webth **更贴合 IM**；第三方 UI 需重做接入 |
| 会话通道 | WS `dm-send`，好友+会话+未读+推送一体 | 无 IM 语义；需写插件把 webth 消息桥进 Cordis 事件系统 | 自带会话但账号体系独立，需桥接 | 不换，webth **远优于**通用框架的 IM 语义 |
| @触发与原地回复 | `meta.mention` → 同 `convId` 回复，双方可见 | 需自定义 trigger 插件把 mention 映射为 harness 会话 | 需把 @ 转成 XXL-AI 的 agent 调用并回写消息 | 不换，**不如自研** |
| 身份/权限 | `users.account_type=3`，智能体即账号、好友关系复用 | 插件/运行时权限预设、审批、沙箱（面向工具执行） | 租户/SSO/RBAC，平台级权限更完整（但与 webth 不互通） | XXL-AI 平台权限**更强**，但要双账号映射 |
| 会话历史 | 最近 20 条 `messages`，按 `convId` | Session/Session Query/Persistence/Spill/Telemetry，完整会话投影 | 平台会话存储 + Redis Stream 续传 | DSH/XXL-AI **更强**；webth 够用但无长期记忆 |
| 模型配置 | `model_providers` 表动态配置，官方候选 vs 使用范围分离，掩码密钥 | Provider 配置 + LLM Adapter + Token 计量/上下文压缩，模型可插拔 | 供应商/模型两级管理，多模型供应商（DeepSeek/GLM/Ollama 等） | 两者**都不如当前 UI 的简单动态配置**那么贴合 webth；高级能力可参考 |
| 模型调用 | `llm-client.js` OpenAI 兼容，手动解析 `<tool_call>`，剥离 `<think>` | LLM Streaming、Token Meter、Compaction、系统提示词管理更完整 | SSE 流式思考/工具/正文，OpenAI 兼容统一协议 | DSH/XXL-AI **更强**（流式/计量），但需替换调用层 |
| 工具白名单 | `agents.tools_json`，按智能体勾选 | Tool Catalog + Tool Execution Pipeline，插件注册 | Agent 资源绑定，工具由平台装配 | 两者更强但粒度不同；webth 白名单**足够且直观** |
| MCP | 自写 stdio JSON-RPC；保存时自动安装依赖；刷新发现工具 | 官方文档有「记忆 MCP」集成；通用 MCP 客户端需按插件核实 | 内置 MCP（stdio + Streamable HTTP），更完整 | XXL-AI **更强**；webth 已在补齐自动安装 |
| RAG | AnythingLLM 独立容器 + LanceDB，`knowledge.search` 工具 | 官方目录未把 RAG 列为核心模块，需插件/外部服务 | 内置 RAG（文档分片+向量化+Milvus+对话注入） | XXL-AI **更强**；webth 胜在容器可选、IM 不受影响 |
| 技能/SKILL | `skills` 表，仅提示词片段 | Tools/Skills/Workflow/Subagent 子系统更完整 | SKILL.md + 文件树，自动物化成技能目录 | DSH/XXL-AI **明显更强** |
| 编排能力 | 单 Agent、单轮工具调用，约 200 行引擎 | 多轮、Workflow、Subagent、PTC（程序化工具调用）、计划模式 | Agent 编排、多 Agent、资源绑定、一键发布 | DSH/XXL-AI **明显更强**；当前不是同类产品 |
| 流式输出 | 一次性回复 | LLM Streaming + Trajectory/会话日志 | SSE 流式思考/工具/正文，Redis Stream 续传 | DSH/XXL-AI **更强**；webth 需改前端气泡协议 |
| 可观测性 | 工具回执卡片 + 服务端日志 | 完整会话日志（append-only）、Trajectory 视图、遥测 | 平台日志与会话追踪（细节依版本） | DSH **明显更强**，适合调试复杂 Agent |
| 管理后台 | 智能体控制台五分区（与 IM 同页面） | Web UI + 插件配置，面向开发者 | 完整平台后台（Agent/模型/RAG/MCP/租户） | webth 对本项目运维**更顺手**；XXL-AI 功能更全 |
| 部署形态 | 一个 Node 容器 + 可选 AnythingLLM + 现有 MySQL/SQLite | Node/pnpm monorepo，开发者预览，新增运行时 | `xxl-ai-api` + MySQL + Redis + Milvus + JDK17 + Node22 | webth **最轻**；XXL-AI 运维成本最高 |
| 数据一致性 | 单一数据源（MySQL 或 SQLite 二选一），与 IM 同库同事务语义 | 需把 harness 会话库与 webth 库做同步/映射 | 平台库与 webth 库分离，需双写/映射 | 不换，**不如自研** |
| 扩展方式 | 改本仓库模块 + 数据库配置 | 写 Cordis 插件，注册副作用随插件卸载撤销 | Java 扩展 + 平台配置 | DSH 插件模型优雅但需要新语言栈；XXL-AI 生态大但重 |
| 对外 API | Webth 自有 WS/HTTP，管理端 API 自用 | API Gateway / Python SDK，但**未承诺稳定的通用 REST 供 IM 调用** | `xxl-ai-api` 可独立部署，但**未承诺正式对外 REST API** | 两者作为「后台服务」都要写适配层 |
| 开源协议 | MIT | MIT | GPL-3.0（衍生分发需注意） | XXL-AI 有合规成本 |

### 逐环节更换建议

1. **入口、会话、@路由、回执、账号体系**：保留自研。换成 DSH/XXL-AI 都会丢失「在哪个会话 @ 就在哪个会话回复、双方可见」的产品语义。
2. **模型配置与调用**：保留当前数据库配置 UI；可以借鉴 DSH 的 LLM Adapter / Token Meter / Compaction 与 XXL-AI 的多供应商模型管理，增强计量和流式，但不必整体替换。
3. **工具/MCP**：当前自写 JSON-RPC 已跑通且可自动安装，短期保留；若需要 Streamable HTTP、工具治理、沙箱，XXL-AI 的 MCP 子系统更强，可**旁挂**评估。
4. **RAG**：XXL-AI 内置 Milvus 更完整；webth 的 AnythingLLM 容器足够且可选，继续保留；若做大规模知识库再迁移。
5. **技能/编排/流式/可观测**：这是第三方优势区。若要复杂 Agent，优先用 DSH 以**插件/SDK 旁挂**（让 harness 做推理，webth 继续做会话与推送），而不是替换 IM 内核；SSRF/GPL/Java 栈让 XXL-AI 仅作为独立平台备选。
6. **不建议整体迁移**：三者不是同一层产品——webth 是 IM，DSH 是 agent harness，XXL-AI 是 Agent 平台。整体替换 = 重写会话/好友/推送/权限，并引入新运行时和数据库映射。

## 6. 结论

- 当前架构的**不可替代点**：IM 会话语义 + 原地 @ 回复 + 双终端推送 + 与账号/好友同库；这部分 DSH/XXL-AI 都「不如」自研。
- 当前架构的**明显短板**：复杂编排、流式、长期记忆、可观测、技能体系；这部分 DSH/XXL-AI 都「更强」。
- 推荐路线：**保留 webth IM 内核与自研轻量引擎**；按需求从 DSH 汲取/旁挂 LLM Streaming、Trajectory、Subagent 能力；RAG/工具维持可插拔；除非产品转型为通用 Agent 平台，否则不整体迁移到 XXL-AI。

## 7. 当前验证状态

- 生产浏览器验收脚本：`test/manual/browser-final-verify.js`（Edge + playwright-core，PC 1440×900 / 手机 390×844）。
- 最新结果：**63/63 通过**（含 P17 群聊与三场景 @机器人），证据 `test-artifacts/browser-final/`（`results.json` + 截图）。
- 覆盖：五分区层级、知识库滚动与词数、模型动态下拉/候选增删/密钥保留、MCP 自动安装开关、语音文件与播放态、@原地回复、MCP 风扇工具真实回执；P17 群聊创建/自动进入/群详情/通讯录群分区/群主解散、聊天粘贴图片、群里 @机器人原地回复与 MCP 工具执行、聊聊正文 @机器人生成评论以及评论 @机器人回复对应评论。
- 本地全量：`npm test` 252 项，220 pass / 32 skip / 0 fail。
- P17 修复轮真机验收：`test/manual/p17-fixes-verify.js`，**21/21 通过**，证据 `test-artifacts/p17-fixes/`（PC + 手机截图 + `results.json`）。覆盖：群里 @ 候选点击可选、会话时间混排 + 本地置顶、打开好友后群聊不再误选中、通讯录群聊行进入群聊而非资料页、知识库文档编辑/删除按钮与编辑态、移动端点群聊进入会话且主区域可见、关闭群聊不被延迟回包错误重开。
- P18 真机验收：`test/manual/p18-verify.js`，**14/14 通过**，证据 `test-artifacts/p18/`。覆盖：群里 @智能体自动入群并回复、通讯录星标分组、群详情微信式成员列表 + 搜索 + 邀请排除已入群、会话列表语音摘要显示 `[语音] 时长` 且不暴露文件路径。
- P19 真机验收：`test/manual/p19-verify.js`，**22/22 通过**，证据 `test-artifacts/p19/`。覆盖：通讯录星标内嵌名称行布局、建群描述 + 群资料编辑落库、群成员移除按钮、邀请成员独立弹窗（移动端全屏子页面）、群聊表情发到群会话、群语音/视频发起与邀请卡片、应用子功能返回按钮与一次返回回二级菜单、一级菜单选中态唯一。注：群语音在无摄像头生产机用 `getUserMedia` + 自动增益的真实浏览器环境发起，媒体质量未做像素级判定。
- P20 真机验收：`test/manual/p20-verify.js`，**12/12 通过**，证据 `test-artifacts/p20/`。覆盖：设置页（PC + 移动端二级菜单）返回按钮、通话按钮统一到聊天窗口右上角并取消工具栏重复项、私聊/群聊通话按钮互斥显示、右上角语音按钮真实触发呼叫。
- P21 真机验收：`test/manual/p21-memory-verify.js`，**12/12 通过**，证据 `test-artifacts/p21-memory/`。覆盖：智能体记忆按 `(userId, agentUserId)` 隔离、用户侧与管理端增删改查、用户侧越权防护（body 伪造 userId 无效）、管理端切用户不串记忆、设置页记忆分区。记忆在 `engine.reply` 里并行读取并注入 systemPrompt，读取失败降级为无记忆不影响回复。
- 本地全量：`npm test` **259 项，227 pass / 0 fail / 32 skip**（新增 6 项记忆单元测试）。
- P22（RAG 知识库检索修复）：根因是 AnythingLLM 容器 LLM 配置缺失——`docker-compose.yml` 从未注入 provider，`system_settings` 表仅剩 3 条记录，容器缺省走 OpenAI 且无 key，`/workspace/{slug}/chat` 返回 500 `No OpenAI API key was set.`。修复：compose 为 `anythingllm` 显式配置 `LLM_PROVIDER=generic-openai` + `GENERIC_OPEN_AI_BASE_PATH/API_KEY/MODEL_PREF`，复用 webth 的智谱 OpenAI 兼容配置（现有文档向量用 native embedder，无需重嵌）；`.env.example` 补齐 `RAG_BASE_URL/RAG_API_KEY/RAG_WORKSPACE` 并说明两类密钥区别；`rag-client.js` 把上游原始 JSON 错误映射为友好提示，避免上游内部错误泄漏给模型。本地全量：`npm test` **268 项，236 pass / 0 fail / 32 skip**（含 P22 新增 2 项错误脱敏、5 项记忆工具、1 项 llm think、1 项 RAG think 与 1 项 dm-hook think 测试）。真机验收：`test/manual/agent-knowledge-chat-check.js` 通过（Edge，管理员 session）——本次新增回执为「工具已执行：知识库答案：…（来源：内部手册.txt、知识文档.txt）」，智能体回复正确引用年假天数与来源；验收脚本同步修正为只认本次新增回执/回复（避免历史失败回执误判），并支持 `VERIFY_SESSION` 登录。验收 session 已撤销。

## 7.1 P22 补充：MCP 样例、思考过程与主动记忆

- **MCP 样例**：空库启动时种子化一条「MQTT MCP（样例）」外部 stdio MCP 记录（`runtime.js`），管理页不再显示「暂无 MCP 服务」；列表新增「安装依赖」按钮，走 `/api/admin/mcp/:id/install` 在线拉取依赖（npx/uvx 预拉取或本地 `npm install`）。环境变量回退仍保留为运行兜底。
- **思考过程**：`llm-client.js` 从 `reasoning_content` 与 `<think>` 标签抽取思考，`engine.reply` 多轮收集并通过 `dm-hook` 写入消息 `meta.think`（可见 `content` 保持干净）；`rag-client.js` 把知识库答案拆为 `answer/think`。前端 `bubbleHtml` 渲染 `.chat-think` 折叠块，默认收起、点击展开（与普通附件折叠一致）。
- **主动记忆**：新增 `memory.write` 工具（增/改/删/查），归属强制取运行时 `ctx.userId`/`ctx.agent.userId`，忽略模型伪造的归属参数；勾选白名单后模型在用户表达偏好/要求记住时主动写入。`agents.memory_rules_json` 存维护规则（当前 `maxCount`，默认 100、上限 1000），`memoryStore.create` 超限时淘汰最旧记忆；`promptFor` 按规则限制注入条数（上限 50）。管理端智能体表单提供「记忆上限」输入与工具勾选项。两套 DDL 与老库补列同步完成。真机验收：`test/manual/p22-features-verify.js` **12/12 通过**（Edge 1440×900，证据 `test-artifacts/p22-features/`）——MCP 样例记录与在线安装按钮可见、记忆上限配置项可见、管理员配置后风扇管家白名单含 `memory.write` 且上限生效、@ 后 AI 主动写入「折耳根」偏好并落库、思考块默认收起且点击展开有内容、页面无 JS 报错；生产库确认 MCP 样例 `cwd=/data/mqtt-mcp`（源码与依赖均存在）、`agents.memory_rules_json` 列补全。验收 session 与测试记忆已清理。

## 7.2 LangGraph 人工确认与 MCP Server 验收（2026-12-01）

- 生产部署提交 `d2fe2a0`；敏感工具 `fan.set` 在真正调用前由 LangGraph `interrupt()` 暂停，**未确认时工具零执行**。
- 真机验收 `test/manual/langgraph-approval-check.js`：PC 1440×900 **7/7**、手机 390×844 **7/7**，证据 `test-artifacts/langgraph-approval/`（待确认/已确认/已取消三态截图 + `results.json`）。两端均确认出现真实工具回执「已通过模板『启动风扇』发送启动指令」，取消后不执行设备操作，刷新后无残留待审批按钮，无 JS 报错。
- 验收前需清空 `dm:202:205` 会话历史；历史里残留的旧「工具：待人工确认」文本会诱导模型照抄提示而不真正调用工具（新提示已带 `meta.systemNotice` 并从上下文过滤，旧数据需清理）。
- 线上 MCP Server 用真实账号验证：`jinglei_login` 登录成功（不回显 token）、`jinglei_list_contacts` 返回好友、`jinglei_send_message` 真实落库并回传 message id/convId；测试账号已删除。
- 引入 `@langchain/langgraph@1.7.5`（CJS 构建，容器 Node 26 可用）；`AGENT_LANGGRAPH=0` 可一键回退旧引擎。

## 7.3 P23 修复轮：审批交互、持久化、HTTP MCP（2026-12-02）

- **审批按钮**：后端要等模型恢复图执行才返回（几十秒），前端改为点击后即时锁整张卡片、隐藏两个按钮并显示「已确认，正在执行…」；网络失败才回滚。WS 重渲染也不会让按钮复活（本地 `decidedApprovals`）。PC 1440×900 / 手机 390×844 各 **8/8**，证据 `test-artifacts/langgraph-approval/`。
- **持久化**：`agent_approval_state` + `agent_graph_state` 两张表（SQLite/MySQL DDL 同步）；服务重启后待审批仍可点，真实工具回执落库。生产重启专项：待审批 `74c953d99a56a07e152e5dae` 在 `docker restart` 后确认，回执「已通过模板『启动风扇』发送启动指令，风扇已打开。」；截图 `restart-01-before-restart.png` / `restart-02-after-restart-approved.png`。
- **checkpoint 缺失兜底**：若图状态异常丢失，`engine.resume()` 用审批记录里的 `payload.calls` 直接执行工具并收尾，避免“确认了但什么都没发生”。
- **记忆管理**：用户下拉框原来只列普通账号，且必须选用户才显示；改为包含系统/网关账号并支持「全部用户」视图，避免误判记忆丢失。实测智能体 `memory.write` 正常写入（2 条），管理页可按智能体查全部。
- **MCP HTTP**：`mcp/http-server.js` 提供 Streamable HTTP（`/mcp` + `Mcp-Session-Id`）与 `/auth?state=…` 浏览器认证页、`/auth/callback` 回调接口；`jinglei_auth_start` → 浏览器登录 → `jinglei_auth_wait` 一次性领身份。真机 `test/manual/mcp-browser-auth-check.js` PC/手机各 4 项、合计 **8/8**，证据 `test-artifacts/mcp-browser-auth/`。`~/.workbuddy/mcp.json` 已改为 `type: "streamable-http"`，需先运行 `npm run mcp:http` 再在连接器界面重载。详见 `docs/MCP-SETUP.md`。
- 本地全量 `npm test` **287/287**；生产部署提交 `82be3c5`（完整镜像重建因服务器 apt/wrapdb 代理不可达受阻，本次用容器代码更新 + `docker commit` 部署，代码版本已核对）。

## 7.4 P24：管理员可视化编排、AI 语音电话与认证/审批修复（2026-12-03）

- **可视化编排**：`/flow-admin.html`（管理员白名单）拖拽节点/连线，流程定义存 `agent_flows.definition_json`，按 `agent_user_id` 绑定智能体；配置主体只有管理员，与终端用户账号无关。`lib/agent/flow-engine.js` 把配置编译成 LangGraph `StateGraph`，支持上下文/模型/工具/条件/固定回复/人工确认节点；未绑定流程的智能体继续走默认引擎。详见 `docs/LANGGRAPH-ORCHESTRATION.md` 第 5 节。
- **AI 语音电话**：与智能体私聊时聊天头部出现麦克风按钮，点开通话浮层后持续采集麦克风、VAD 检测停顿，自动走 `POST /api/agents/voice-turn`（ASR → 智能体回复 → TTS）并播放；用户插话会打断播报。用户话语与回复以 `meta.voiceCall=true` 落进同一会话，保证上下文连续；敏感工具仍先走人工确认，不直接播报 TTS。
- **MCP 认证**：认证页改为通用授权页（不再写死 WorkBuddy，Trae/Cursor 等任意 MCP 客户端可用）；登录回调即时注入所有已存在的 MCP 会话，`jinglei_auth_wait` 重复调用仍返回已认证；`jinglei_auth_status` 校验服务端会话并从本地 token 文件恢复，避免“刚认证完每个操作都要重新登录”。每个 MCP 会话使用独立 WS `k`，避免多会话互踢。
- **审批超时**：默认 TTL 从 15 分钟改为 24 小时（`AGENT_APPROVAL_TTL_MS` 可配）；过期/已处理/未授权返回明确错误码，前端显示友好提示而不是“操作失败，重试”。

## 8. P17 补充：群聊与全场景 @机器人

- 群聊是**持久 IM 能力**，不是会议房间临时聊天：新增 `chat_groups` / `chat_group_members`，会话 id 为 `grp:<gid>`，复用 `messages` / `conv_reads` / `appendMessage` / `listMessages`。
- 服务层：`lib/services/chat.js` 的 `group-create/list/detail/invite/dissolve/send/history/read` 与 `HANDLED` 同步；消息按数据库群成员广播（不依赖在线房间），好友/群列表/未读在 `notifyOnline` 一并补推。
- 微信式交互：聊天列表 `+` 发起群聊、通讯录「我的群聊」分区、群详情（名称/创建时间/群主/成员/邀请/群主解散）、群消息支持文本/图片/文件/语音/@机器人。
- @机器人三场景：私聊 `dm-send` → `afterDmSend`；群聊 `group-send` → `afterGroupSend`（机器人必须先在群里）；聊聊 `POST /api/moments` 解析 @名称 → `engine.reply` → 机器人评论落 `moments_comments`，并通过 `moments-updated` WS 推送刷新。
- 验收：生产浏览器 **63/63**，证据 `test-artifacts/browser-final/`（含 `group-detail.png`、`group-chat.png`、`contacts-groups.png`、`moments-agent.png`）。

### P24 真机验收（2026-12-03）

- `test/manual/p24-deployed-check.js`（需 `ADMIN_TOKEN`）：PC 1440×900 与手机 390×844 各验证流程编排页可打开、示例流程 4 节点、无横向溢出、AI 通话按钮出现、浮层打开/挂断、无 JS 报错，合计 **20/20**；截图 `test/artifacts/p24/`。
- 流程执行证据：把绑定风扇管家的流程临时改成「开始 → 固定回复 FLOW-VERIFY-OK → 结束」，从测试账号发消息后会话真实收到 `FLOW-VERIFY-OK`，证明配置驱动引擎生效（已恢复无流程绑定）。
- 本地全量 `npm test` **299/299**；生产以容器代码更新 + `docker commit` 部署（完整镜像重建仍受服务器 apt/wrapdb 代理阻断）。

### P25：AI 通话统一入口与视频视觉问答（2026-12-04）

- 删除独立的 `aiVoiceCallBtn`；与智能体会话时直接显示聊天头部的普通语音/视频按钮（会话列表、通讯录头像、通话记录同样复用 `callDmPeer`）。好友仍走 SFU，智能体走 AI 通话，用户无感切换。
- 视频通话用 `getUserMedia({audio,video})`，浮层内显示本地画面；说话成句时抓取当前帧（640 宽 JPEG）随 `POST /api/agents/voice-turn` 的 JSON body 提交。也可点「问它看到什么」主动发一帧。
- 后端先让视觉模型（默认跟随 `LLM_MODEL`，`AGENT_VISION_MODEL` 可覆盖）用 OpenAI 兼容 `image_url.url` data URL 看画面，再把观察结果并入本轮系统提示词，交给原有 LangGraph/流程引擎继续处理；视觉失败只降级为纯语音。智谱兼容接口实测 `image_url` 必须用 `{url}` 对象，不能用裸字符串。
- 坑：通话里异常/待确认提示曾被 `finally` 的「请说话…」覆盖，现只覆盖正常终态。

### P25 生产 MCP 验收（2026-12-04）

- 地址 `https://trimdata.cn:2006/jinglei-mcp/mcp`（nginx 反代到 pm2 进程 `127.0.0.1:3007`，配置 `mcp/ecosystem.config.js`）；认证页 `/auth?state=` 与回调 `/auth/callback` 均带 `/jinglei-mcp` 前缀。
- 服务器 `/data/webth` 主机侧需要 `ws` 依赖（已用 npm 镜像安装，未改仓库文件）；pm2 已 `save`。
- 全链路 9/9：初始化 → 浏览器认证 → 原会话立即生效 → 工具调用 → 重复 `auth_wait` → 新会话复用持久化登录态 → 真实发消息。生产临时账号与 token 已清理，重启后未残留登录态。
- PC 1440×900 + 手机 390×844 真机 26/26（`test/manual/p24-deployed-check.js`，截图 `test-artifacts/p24/`）；生产视觉模型用真实图片返回「HELLO 123」，ASR/TTS 仍受智谱 429 限制，需配额恢复后补验真人语音。

### P26：审批失败友好化 / 长内容 / 通话记录 / 应用与设置 UI 高端化（2026-12-05）

- **审批「已确认，继续执行：抱歉，我暂时无法回复」**：根因是确认后二次调用模型生成确认文案时遇 429，异常被吞成兜底 `FALLBACK`，又拼上「✅ 已确认」当成功回复落库。现恢复回执优先用工具执行摘要确定性生成；模型确认文案只在成功且非兜底时采用，失败保留原回执。`resultOf` 空内容标 `degraded: EMPTY_REPLY`，恢复异常标 `RESUME_FAILED`，`dm-hook` 据此显示「⚠️ 已确认，但结果生成异常」而非成功话术。
- **长内容显示**：会话列表摘要私聊分支统一走 `convPreviewOf`（此前只有群聊走），折叠空白/压缩长 URL，CSS 两行 `-webkit-line-clamp` + `overflow-wrap: anywhere`，加 `title` 看全文；正文气泡 `.chat-text` 加 `white-space: pre-wrap` 保留会议邀请等多行格式。
- **AI 通话记录**：挂断时 `sendQ({type:'call-end'})` 上报，与好友通话共用服务端落库逻辑，会话内出现可点击重拨的 `kind:'call'` 卡片；有一轮有效对话记为接通。
- **429 治本**：智谱 ASR/TTS 对 429 做有限退避重试（350/900ms），持续限流时语音接口返回 429 + `RATE_LIMITED`，前端显示「当前人数较多，请稍后再试」。注意：**429 是智谱账号限流，不是模型不支持语音**——ASR/TTS 走独立的 `/audio/transcriptions`、`/audio/speech` 端点，与聊天模型（glm-5.3-flash）无关。
- **应用/设置 UI 高端化（专家团三阶段）**：视觉方向 → 体验规范 → 前端落地。定位「专业仪器般的可信质感」，冷青光带签名仅 3 处（主按钮/选中指示条/顶部光晕）；选中态改左侧 3px 指示条；应用中心 6 项平铺改 3 组（沟通协作/业务支撑/管理后台，管理员整组显隐）+ 补知识库入口；设置页 emoji 图标换线性 SVG、开关改轨道 switch + 失败回滚、分组卡化；修复移动端 `isMobile()` 720px 与 CSS/navigation 920px 断点错位 bug。取舍：设置页 7 分区拆分属 P1 未做（保留 5 pane）；一级切换 PPT 动画位移未收敛到 ≤2px。
- **验收**：本地全量 `npm test` **310/310**；P24 双端回归 **26/26**；P26 双端 **24/24**（`test/manual/p26-deployed-check.js`，截图 `test-artifacts/p26/`）。生产临时账号/管理员会话/审批状态/MCP token 均已清理。pm2 daemon 曾重启导致 MCP 502，已重启 `jinglei-mcp` 并重新 `pm2 save`。

### 模型能力澄清（2026-12-05，官方文档核对）

- `glm-5.3-flash` / `glm-5.3-flashx`：GLM-5 首个**原生多模态**模型，输入=视频/图像/文本/文件，输出=文本，1M 上下文，FlashX 200 tokens/s；`image_url.url` 传 URL 或 Base64 Data URL。**语音输入/输出不是这个模型的能力**，智谱用独立的 GLM-ASR（`glm-asr-2512`）/GLM-TTS（`glm-tts`）端点，本项目的语音电话就是这么接的。
- `deepseek-flash`（V4.1-Flash）：原生图像理解，但**音频与视频输入均不支持**（GCP MaaS 文档明确 audio/video not supported）；DeepSeek 另提供独立 ASR/TTS API。因此换 DeepSeek 不能解决智谱 ASR 429，视觉问答也不如多模态的 GLM-5.3-Flash 直接。当前选型（GLM-5.3-Flash 做对话+视觉 + 智谱 ASR/TTS 做语音）是合理的。

### MCP 服务定位澄清（2026-12-05）

MCP 服务**不是独立应用，也不是系统核心**，是 Jinglei Chat 的**可选外部接入适配层**：单独起一个 Node 进程（`mcp/http-server.js`，生产用 pm2），把本系统已有的消息/通讯录/群聊/审批能力按 MCP 协议暴露给 WorkBuddy/Trae/Cursor 等 AI 客户端；以浏览器授权的真实用户身份操作，不存消息、不管账号、不参与会议信令，数据仍在主系统库。之所以是独立进程，是因为 MCP 是 stdio/Streamable-HTTP 协议，需要独立传输层与会话保活；运维上必须单独启动/保活，否则工具不可用。仓库里 `lib/agent/mcp-client.js` 是**反方向**的能力（智能体调用外部 MCP 工具），两者名字相同但方向相反，不要混淆。
