# AGENTS.md — webth 开发指引

面向后续 AI Agent 与开发者，简明列出约定。详细设计见 `docs/DESIGN.md`，阶段计划见 `docs/PLAN-P0.md` ~ `PLAN-P5.md`，历史界面截图也在 `docs/`。

## 项目定位

WebRTC 实时通信演示：1:1 语音/视频/录音 + 多人会议（Mesh/SFU）+ 白板 + 桌面共享 + 文件传输 + 悬浮窗。
技术栈：Node.js 原生 HTTP + `ws` 信令 + WebRTC + `mediasoup`（SFU）+ SQLite（权限/聊天）+ 原生前端 JS。

## 目录结构

- `server.js` — 启动编排（HTTP/WS/SFU 组装）
- `lib/` — 服务端模块（signaling / sfu / db / services）
- `public/` — 前端（app.js 门面 + core/ + features/ + `theme.js` 主题 + `settings.js` 设置面板）
- `desktop/` — Electron 置顶悬浮窗
- `docs/` — 设计文档（DESIGN）、阶段计划（PLAN-P0~P5）、历史界面截图
- `scripts/` — 证书、HTTPS、隧道、nginx UDP 配置片段、coturn TURN 配置
- `test/` — 单元 / 集成 / E2E / 部署验证 / 真实UI测试

## 开发要求

1. **模块化**：业务职责分层，不往 `app.js`/`server.js` 堆逻辑；模块间用注入的 `send/onChange/onEvent` 通信。
2. **配置外置**：密钥、公网 IP、SMTP 凭据一律走环境变量，提供 `.env.example`，禁止硬编码。
3. **安全**：文件名/用户输入的 HTML 属性输出必须 `escapeHtml`；网络入参（如文件 chunks）必须校验；密码用 bcrypt 哈希。
4. **YAGNI/DRY**：只做被要求的，重复逻辑抽取但不过度抽象。
5. **页面 tab 结构**：`main.grid` 中 `.id-card` 为两组功能共用；`#panelMeeting`（会议表单 + `#meetStage`）与 `#panelCall`（拨号卡 + `#statusCard` + `#recordCard`）由 `.main-tabs` 的 `#tabMeeting`/`#tabCall` 切换（默认会议 tab，由 `VoiceClient._switchTab()` 控制）。切 tab 只控制可见性，绝不中断通话/会议；自动化测试操作隐藏面板内元素前需先点对应 tab。
6. **P7 约定**：会议/私聊文件统一从聊天输入框发送（`#meetChatFileInput` / `#chatFileInput`），独立 `#fileBtn/#filePanel` 仅为兼容保留且默认隐藏；通话记录落库必须用账号 `userId`（`peerUserId`），不是信令终端 `peerId`；「发起新会议」必须在 `meeting-start` 时补写 `meetings` 表，否则会议号唯一性约束失效。

## 测试

> **行为准则（最高优先级，2026-11-19 用户确立）：测试以「部署到服务器上、通过浏览器真实测试」的结果为准。**
> 本地 `npm test`、直调内部 API、假设备、headless 断言一律只作为**开发自测/回归信号**，**不得作为验收依据**，也不得据此宣称某阶段"通过"。
> 任何功能（尤其媒体画面、协作信令、文件落地、权限流程、聊天）的最终判定，必须来自部署环境 `https://example.com:2006` 上的真实浏览器点击与像素/落地/端到端证据。
> 本地绿灯只能说明"没自测出回归"，真机绿灯才算"做完了"。每条阶段验收结论都要注明证据来自本地还是真机。

> 教训：旧测试用假设备 + 直调内部 API + 只查状态字段，导致"黑屏/文件失效"假绿。
> 新测试必须走**真实 UI 点击 + 像素/文件落地校验**。

- 本地全量：`npm test`（49 项，串行）—— 仅开发自测，**不是验收**
- 真实 UI：`npm run test:real-ui`（需本机 Chrome，走 locator 点击 + 截图 + 文件落地）—— 仅本机真机自测
- **部署验证（验收依据）**：`npm run test:deployed`（需 `DEPLOY_URL=https://example.com:2006`）+ `node test/public-p0-verify.js`（公网综合 5 项）+ `npm run test:p6b`（界面/设置/主题/搜索 24 项）+ `npm run test:p6c`（好友申请双向/提示条可读/移动端会议/资料只读 24 项）+ `npm run test:p7`（P7 19 项需求，77 项真机断言）—— **阶段通过以这里的真机结果为准**
  - P7 真机截图与断言输出：`test-artifacts/p7-deployed/`（01~19 张截图 + 终端日志）
  - 本地等价自检：`npm run test:p6c:local`（独立内存库 + 真实浏览器，18 项，不污染开发数据）；P7 另有 `npm run test:p7:api`（后端 13 项）与 `npm run test:p7:local`（本地真实浏览器 31 项），二者仅开发自测。
  - P7 部署结果（2026-11-19）：真机 **77/77 通过**；本地全量 **103/103**、P7 API **13/13**、P7 本地浏览器 **31/31**。
- 环境变量：`CHROME_PATH`（Chrome 路径）、`DEPLOY_URL`（测试目标地址）

## 本地启动

```bash
npm install
npm start                       # HTTP :3000，含 SFU
npm run test:real-ui            # 真实 UI 回归
```

> P6b 起**本地默认也开启鉴权**（与生产一致，先登录再使用）；纯信令调试可用 `AUTH_ENABLED=0 npm start` 关闭。
> 本地库中的管理员账号见 `data/webth.db`（默认 `admin@example.com` / 手机 `13800000000`），密码为初始化时的 SEED_PASSWORD。

## 部署服务端测试

部署在 `root@192.0.2.10:/data/webth`，Docker + 宝塔 nginx HTTPS 反代（2006）+ frp 内网穿透。

1. 服务器拉取：`cd /data/webth && git fetch origin main && git reset --hard origin/main`
2. 重建：`docker compose up -d --build`（mediasoup worker 首次编译约 15 分钟）
   - **镜像源不可用时的离线部署**：服务器 Docker 拉不到 `node:20-bookworm-slim`（DNS/加速源超时）时，用现有运行镜像作运行时基础、只覆盖代码（无依赖变更时有效）：
     ```bash
     docker tag webth:local webth:snapshot-<旧提交>
     printf "FROM webth:snapshot-<旧提交>\nWORKDIR /app\nCOPY package.json ./\nCOPY server.js ./\nCOPY lib/ ./lib/\nCOPY public/ ./public/\n" > Dockerfile.overlay
     docker build -f Dockerfile.overlay -t webth:local .
     docker compose up -d --force-recreate --no-build
     ```
   - 纯静态改动也必须重建镜像，否则旧镜像继续运行
3. nginx HTTPS 反代：2006 → 容器 3006；HTTP 静态与 WSS 信令走此端口。
4. **公网视频（关键坑）**：WebRTC 媒体走 UDP，HTTPS 反代转不了。
   - nginx `stream{}` 已配 UDP `40000-40015` 同端口透传到容器（片段见 `scripts/nginx-udp-webth.conf`）；
   - frpc（另一台服务器）已由用户映射 **UDP 40000-40030 同端口**；
   - SFU 公告地址 `SFU_ANNOUNCED_IP=example.com`（ICE 候选指向域名，靠 frp 透传）。
5. **TURN/coturn（P5+）**：compose 内 `webth-coturn` 服务——监听 **UDP 40016**、中继段 **40017-40030**（`external-ip=example.com`，凭据走服务器 `.env`）。用户 frp 已映射整段 40000-40030，无需 nginx 透传这两个段。
6. 验证：`curl -k https://example.com:2006/` 应 200；`docker logs webth` 应见 `[SFU] mediasoup worker 已启动`；真机公网双设备入会视频非黑屏；`iceTransportPolicy:'relay'` 可从 `turn:example.com:40016` 拿到 relay 候选。

## 公网的坑（必记）

- `example.com` 解析到 CDN 节点，**CDN 只转 HTTP/TCP，WebRTC 的 UDP 媒体穿不过** → 必须 frp 同端口 UDP 映射绕过。
- 只映射 2006（HTTPS）能通信令、能入会，但**媒体黑屏**——缺的是 UDP 段映射。
- mediasoup 每个 transport 随机占用端口段内一个 UDP 端口，故整段 40000-40015 都要透传且端口不变。
- TURN 端口同理：coturn relay 候选公告的端口必须是公网可直达端口，因此用 40016（监听）+ 40017-40030（中继），不做端口翻译。
- 本地测试用 `SFU_ANNOUNCED_IP=127.0.0.1` 避免绕外网；公网部署才用域名。
- 生产开启鉴权后，WS 握手必须带有效 session cookie；真机验证脚本需先真实登录。
