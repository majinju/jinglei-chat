# webth v3.0 完整设计文档

> **文档状态**：待用户签字确认。确认后才进入 P1-P5 实施。
> **版本**：v3.0-draft-2（相对 draft-1 补齐：接口协议、UI 设计、安全、测试策略、部署拓扑、P0 验证结论）
> **目标**：修复公网部署缺陷 → 复盘并模块化重构 → 新增权限系统与持久化群聊。
> **交付分支**：P0 已在 `feat/v3-modular-chat-auth` 完成并合并 `main`（提交 `7b1c941`）。

---

## 0. 文档控制

| 项 | 内容 |
|---|---|
| 范围 | WebRTC 语音/视频呼叫 + 多人会议（Mesh/SFU）+ 协作工具（白板/共享/文件）+ 权限 + 群聊 |
| 非目标 | 不做音视频录制回放服务、不做数据库主从、不做原生 App（Electron 壳仅保留现状） |
| 确认方式 | 用户在本文件末尾"待确认清单"逐项确认，或指出需调整项 |
| 变更后动作 | 确认后每阶段单独写实施计划（2-5 分钟任务）并 TDD 执行 |

---

## 1. 项目定位与现状

### 1.1 定位
一个用于演示与面试展示的 WebRTC 实时通信项目：1:1 语音/视频通话、多人会议、桌面共享、白板、文件传输，现扩展权限与群聊，并修复公网部署的黑屏问题。

### 1.2 技术栈
- **前端**：原生 JS（ES2022）+ WebSocket + mediasoup-client（vendor 预打包）+ Canvas 白板 + Document PiP。
- **后端**：Node.js 20 + `ws` + mediasoup（SFU）+ 静态文件服务；即将引入 SQLite（`better-sqlite3`）。
- **部署**：Docker 多阶段构建（glibc 基础镜像编译 mediasoup worker）→ 宿主机 nginx（HTTP/HTTPS 反代 + stream UDP 透传）→ frp 内网穿透 → 公网域名 `example.com:2006`。

### 1.3 现有模块盘点

| 模块 | 现状 | 问题 |
|---|---|---|
| `server.js` | 单文件 ~230 行，HTTP 静态 + WS 升级 + SFU 注入混在一起 | 路由、信令、配置职责耦合 |
| `public/app.js` | 单文件 ~1866 行，1:1 通话 + 会议 + 录音 + PiP + UI 渲染全在里面 | 巨型文件，改一处易回归 |
| `lib/signaling.js` | 内存态信令中枢，编号/房间/呼叫状态机 | 无持久化，重启即失忆 |
| `lib/sfu.js` | mediasoup Worker/Router/Transport | 公告 IP 原为内网值（已修） |
| `public/filetransfer.js` | 选文件即发送，接收按钮在隐藏面板 | 交互缺陷（已修） |
| `test/` | 原 E2E 用假设备 + 直调内部 API + 只查状态字段 | **测试假绿**（已建立真实 UI 测试体系） |

### 1.4 关键约束：网络拓扑
```
公网用户 ──HTTPS:2006──> example.com(CDN/frp)
                            │ frp 透传
                            ▼
                     nginx(192.0.2.10)
                       ├─ http  : 反代 → webth:3000（HTTP + WebSocket 信令）
                       └─ stream: UDP 40000-40015 透传 → webth:40000-40015（媒体）
```
- 信令走 TCP（HTTP/WS 反代可转）；
- **媒体走 UDP**（mediasoup 动态端口），必须靠 frp 的 UDP 映射 + nginx stream 透传，HTTPS 端口映射无法替代。

---

## 2. 复盘：三个缺陷的根因与修复状态

### 2.1 公网视频黑屏 —— ✅ P0 已修复并验证
- **根因**：① `example.com` 前置 CDN（198.51.100.10），HTTPS 反代只转 TCP，WebRTC 的 UDP 媒体流穿不过；② SFU 公告 IP 原为内网 `192.0.2.10`；③ Mesh 跨公网无 TURN 打洞失败。
- **修复**：UDP 端口段收窄为 40000-40015（16 个）；nginx stream 同端口 UDP 透传；SFU 公告 IP 改为 `example.com`；frpc 侧由用户完成 UDP 40000-40015 同端口映射；防火墙放行。
- **验证证据**（`test/public-udp-verify.js`，有头 Chrome + 真实点击 UI + 像素采样 + getStats）：
  - 截图：两端 tile 均显示绿色测试画面（非黑屏），计时器走动；
  - ICE 候选：`local 192.168.1.21 → remote 198.51.100.10:40000/40003/40007/40015/udp`，状态 `succeeded`；
  - 收发字节：`tx ≈ 300KB / rx ≈ 300KB`；`producers=2, consumers=2`；
  - 结论：公网 SFU 视频链路已打通。
- **Mesh 说明**：Mesh 是浏览器间 P2P，跨公网仍需 TURN 打洞。本期公网主用 **SFU 模式**，Mesh 保留给局域网演示（或后续补 TURN）。

### 2.2 文件传输失效 —— ✅ P0 已修复（两轮）
- **根因一（交互层）**：选文件立即发 `ft-offer`，但发送要等接收方回 `ft-accept` 才开始；"接收"按钮藏在默认 `hidden` 的 `filePanel` 里，对端看不到 → 进度永远 0。
- **根因二（信令层，第二轮真机发现）**：SFU 模式下 `SfuClientSession.onMessage` 对非 `sfu-*` 的 room-signal（含 `ft-*`/`wb-*`）返回 `false`，而 `app.js.onMessage` switch 原本**没有** `case 'room-signal'`，导致协作信令被彻底丢弃。Mesh 模式正常（其 `onMessage` 正确处理并返回 true），所以旧测试全用 mesh 模式 → **假绿**。
- **修复**：
  - 交互：两步发送（待发送 → 点"发送"）+ 常驻接收卡片 + 离会清理/防重入/入参校验/XSS 转义；
  - 信令：`app.js.onMessage` 新增 `case 'room-signal'` 兜底分发 wb-/ft-/share-*（SFU 落入，Mesh 已消费不重复）；
  - 纵深加固（评审后）：共享者异常离会清理、getScreenStream 按共享者过滤、onended 单次 stop、Mesh ontrack 替换旧视频轨。
- **验证**：`test/tmp-sfu-collab-repro.js`（RED）先复现 SFU 下白板 strokes=0、文件对端无反应；修复后 GREEN（strokes=1、文件落地一致）；`test/sfu-e2e.test.js` 新增 2 项共享 E2E。

### 2.3 桌面共享对端不可见 —— ✅ P0 已修复
- **根因**：共享开始时未广播任何信令；`_renderMeeting` 只在 `this.sharing && screenStream` 时渲染共享 tile（仅共享者自己）。对端不知道谁在共享、无独立共享画面。SFU 还叠加一个 bug：客户端把 `source` 放在 `appData`，服务端 `lib/sfu.js:141` 读顶层 `data.source`，导致屏幕 producer 被标成 `camera`。
- **修复**：新增 `share-start`/`share-stop` room-signal 广播；`_onShareSignal` 幂等统一入口（onMessage + _onMeetingEvent 双入口）；`_renderMeeting` 按 `sharerId` 渲染共享主画面（自己用 screenStream、SFU 用 screen consumer、Mesh 用共享者 peer stream）；`sfu-produce` 把 `source` 提到顶层；共享者 off-ended/离会均补广播。
- **验证**：E2E 证据——B 端收到 `[{"kind":"share-start","sharerId":A.id}]` 并渲染 `.tile-share[data-sharer=A.id]`，视频轨 id === screen consumer 轨（非摄像头）。

### 2.4 Mesh 公网不通 —— ⚠️ 网络限制，非代码 bug
- 本地同机验证：Mesh 两端 P2P `connected`、远端视频像素 45~100、白板同步正常 → **代码无问题**。
- 公网跨设备 Mesh 依赖浏览器间 P2P 打洞，当前链路无 TURN 服务器，跨公网 NAT 通常失败。
- **结论**：公网主用 **SFU**（媒体走 UDP 40000-40015 已验证），Mesh 仅局域网/同机演示。UI 与文档已标注。

### 2.5 测试假绿 —— ✅ 已修正方法论
- 旧测试假绿有三层：① 假设备 + 直调内部 API + 只查状态字段；② headless 下 `videoWidth>0` ≠ 屏幕有画面；③ **全部测试用 mesh 模式**，掩盖了 SFU 模式协作信令丢失。
- 新测试体系：`test/real-ui.test.js`（真实点击 + 像素 + 文件落地）、`test/public-udp-verify.js`（有头 Chrome + ICE 候选）、`test/sfu-e2e.test.js`（SFU/Mesh 双模式协作）。
- **铁律**：任何功能至少在 SFU 模式（公网主用）下走一遍真实 UI 路径，不能只测 mesh。

### 2.6 布局改造（腾讯会议风格） —— ✅ P0 已做
- 用户诉求：通话与会议功能独立，顶部 tab 切换。
- 实现：`.main-tabs`（#tabCall/#tabMeeting）+ `#panelCall`/`#panelMeeting` 两个面板；编号卡片共用；呼叫/来电自动切 call tab、加入会议确保 meeting tab；切换 tab 不中断进行中的通话/会议（已验证 meetingActive/joined 保持 true）。
- 所有 DOM id 未改，测试仅加"切 tab"准备步骤，业务断言不变。

---

## 3. 目标架构（模块化）

### 3.1 后端分层
```
server.js                 启动编排（监听端口、组装 service、优雅关闭）
lib/
  config.js               环境变量解析 + 校验 + 默认值
  http.js                 静态资源 + 页面路由
  ws.js                   WebSocket 连接生命周期 + 消息分发
  signaling.js            呼叫/房间状态机（保留，去耦合）
  sfu.js                  mediasoup（公告 IP 配置化）
  db.js                   SQLite 连接 + 迁移 + 种子
  services/
    auth.js               注册/登录/验证码/token/鉴权中间件
    mail.js               SMTP 发送封装
    chat.js               消息存取 + 广播
```

### 3.2 前端模块化
```
public/
  app.js                  门面 + 编排（瘦身到 ~300 行）
  core/
    socket.js             WebSocket 收发 + 重连
    state.js              全局状态
  features/
    call.js  meeting.js  chat.js  recording.js  pip.js  whiteboard.js  files.js
  ui/
    render.js  toast.js
  styles.css
```

### 3.3 设计原则
1. **依赖倒置**：业务模块不直接碰 DOM/WebSocket，通过注入的 `send` / `onChange` / `onEvent` 通信（现有 meeting/whiteboard/files 已是此模式，推广之）。
2. **门面兼容**：保留 `window.__voiceClient`，现有测试与调试接口不破坏。
3. **配置外置**：密钥、公网 IP、SMTP 凭据全走环境变量，提供 `.env.example`，绝不硬编码。
4. **YAGNI**：只做被要求的，不提前造抽象。
5. **每阶段可独立验证**：RED → GREEN → 重构 → 评审 → 提交。

---

## 4. 需求规格

### 4.1 权限系统（P2）
**账号**：预置管理员 —— 手机号 `13800000000`、邮箱 `admin@example.com`、姓名（待用户指定，默认"管理员"）、密码（按此前选择由系统生成强密码并告知一次，bcrypt 哈希后入库）。

**注册/登录流程**：
1. 表单输入：手机号、邮箱、姓名、密码；
2. 点击"发送验证码" → 服务端生成 6 位码（5 分钟过期、错误尝试上限 5 次）→ SMTP 发送到填写邮箱；
3. 填入验证码 → 提交 → 服务端校验 → 签发会话 token（`httpOnly` Cookie + SQLite session 表，24 小时过期）；
4. 未登录访问受保护功能（会议/聊天/文件）→ 拦截并跳转登录页。

**SMTP 配置**：环境变量 `SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / SMTP_FROM`，提供 `.env.example` 与 QQ/163/企业邮箱配置指引。**授权码不在对话中明文传输，由用户在服务器 `.env` 填写。**

**验收**：注册 → 收真实邮件 → 填码 → 登录 → 访问受保护页成功；错误验证码被拒；未登录被拦截；错误次数超限被锁定。

### 4.2 聊天系统（P3）
**入口**：会议内"聊天"面板，与白板/文件/共享并列。

**能力**：
- 文字消息（多行、Enter 发送 / Shift+Enter 换行）；
- 表情选择器（常用 emoji 面板，点击插入）；
- 图片传输（复用文件分片机制，base64 走信令，单图 ≤ 2MB 限制）；
- 文件传输（**把现有文件传输整合进聊天窗口**，保留原"传文件"入口兼容）；
- 消息气泡展示：自己/他人区分、头像（姓名首字）、时间戳、发送状态（发送中/已送达）；
- 历史持久化：所有群聊消息写 SQLite `messages` 表，进入会议按 `room_id` 加载最近 100 条，新消息增量推送。

**验收**：多人会议中 A 发文字/表情/图片/文件，B 实时收到；刷新页面后历史仍在；图片/文件可下载且内容一致。

### 4.3 文件传输交互（P0 已完成，见 2.2）

### 4.4 白板 UX 改进（P4）
打开白板时自动 `scrollIntoView`，确保小屏可见；保留现有归一化坐标、撤销、清空、同步逻辑。

### 4.5 AGENTS.md（P4 已完成）
面向后续 AI Agent 与开发者的简明指引：项目定位、目录结构、开发规范、本地测试命令、部署服务端测试步骤、环境变量、公网的坑（CDN/UDP/SFU IP）。控制 1-2 屏。

---

## 5. 接口设计

### 5.1 WebSocket 信令协议（现有 + 新增）

| 类型 | 方向 | 载荷 | 说明 | 状态 |
|---|---|---|---|---|
| `hello` / `id` | 双向 | `{id}` | 连接分配编号 | 现有 |
| `call` / `incoming` | 双向 | `{to, video}` | 1:1 呼叫 | 现有 |
| `accept` / `hangup` | 双向 | `{to}` | 接听/挂断 | 现有 |
| `offer` / `answer` / `ice` | 双向 | `{to, sdp/candidate}` | WebRTC 协商 | 现有 |
| `room-join` / `room-joined` / `room-leave` | 双向 | `{roomId, mode, name}` | 加入/离开会议 | 现有 |
| `room-mode` | 双向 | `{mode}` | Mesh/SFU 切换 | 现有 |
| `room-signal` | 双向 | `{from, data}` | 房间内定向/广播透传（白板/文件/聊天复用） | 现有 |
| `sfu-join` / `sfu-produce` / `sfu-consumer` 等 | 双向 | `{rid, kind, ...}` | mediasoup 协商，`rid` 关联请求应答 | 现有 |
| `auth-register` / `auth-login` | C→S | `{phone,email,name,password,code?}` | 注册/登录请求 | **新增 P2** |
| `auth-result` | S→C | `{ok, token?, error?}` | 认证结果 | **新增 P2** |
| `chat-send` / `chat-message` | 双向 | `{roomId, kind:'text'\|'emoji'\|'image'\|'file', content, meta}` | 群聊消息 | **新增 P3** |
| `chat-history` / `chat-history-result` | 双向 | `{roomId, limit}` / `{messages[]}` | 历史加载 | **新增 P3** |

**约定**：所有房间内协作消息（白板 `wb-*`、文件 `ft-*`、聊天 `chat-*`）统一走 `room-signal` 信封，服务端按 `to` 定向或房间广播，不感知业务 payload。

### 5.2 HTTP REST API（新增 P2/P3）

| 方法 | 路径 | 说明 | 鉴权 |
|---|---|---|---|
| `POST` | `/api/auth/send-code` | 发送邮箱验证码 `{email}` | 否（限流） |
| `POST` | `/api/auth/register` | 注册（含验证码校验） | 否 |
| `POST` | `/api/auth/login` | 登录 | 否 |
| `POST` | `/api/auth/logout` | 登出 | 是 |
| `GET` | `/api/me` | 当前用户信息 | 是 |
| `GET` | `/api/rooms/:id/messages?limit=100` | 聊天历史 | 是 |

### 5.3 鉴权约定
- 会话 token 通过 `httpOnly; SameSite=Lax; Secure`（HTTPS）Cookie 下发；
- WebSocket 升级时校验 Cookie 中的 token，未认证连接仅允许 `hello`，其余类型拒绝；
- 服务端所有 `chat-*` / `room-join` 消息校验 token 有效性。

---

## 6. 数据模型（SQLite）

```sql
users(id INTEGER PRIMARY KEY, phone TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL, password_hash TEXT NOT NULL, verified INTEGER DEFAULT 0,
      created_at TEXT NOT NULL)
email_codes(email TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL,
            attempts INTEGER DEFAULT 0)
messages(id INTEGER PRIMARY KEY, room_id TEXT NOT NULL, sender_id INTEGER NOT NULL,
         kind TEXT NOT NULL, content TEXT, meta TEXT, created_at TEXT NOT NULL)
sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)
```
- 迁移：启动时执行幂等 `CREATE TABLE IF NOT EXISTS`；种子账号由 `SEED_*` 环境变量控制首次创建。
- 索引：`messages(room_id, created_at)`、`email_codes(expires_at)`。
- 存储位置：`DATA_DIR/webth.db`（Docker volume 持久化）。

---

## 7. 安全设计

| 风险 | 措施 |
|---|---|
| 密码泄露 | bcrypt（cost ≥ 10）哈希，绝不存明文、绝不日志打印 |
| 会话劫持 | `httpOnly + Secure + SameSite=Lax` Cookie；token 随机 32 字节；24h 过期；登出即删 |
| 验证码爆破 | 6 位码、5 分钟过期、每邮箱 5 次错误上限、60s 发送间隔 |
| XSS | 所有用户内容（昵称、消息、文件名）渲染前 `escapeHtml`；CSP 头 |
| WS 消息伪造 | 服务端校验 token + 房间成员身份；`room-signal` 的 `from` 以连接身份为准，不信客户端自报 |
| 文件传输滥用 | 分片大小/index 校验、总大小上限、`<input type=file>` 类型/大小前端提示 |
| 凭据外泄 | SMTP / 种子密码全走环境变量；`.env` 加入 `.gitignore`；提供 `.env.example` |

---

## 8. 测试策略

### 8.1 分层
- **单元测试**：signaling 状态机、配置解析、DB 迁移、auth 逻辑（node:test）。
- **集成测试**：HTTP API + WebSocket 协议（真实 server 实例）。
- **真实 UI 测试**（反假绿核心）：`playwright-core` 驱动有头 Chrome，`page.locator().click()` 真实点击，校验像素/下载落地/截图。
- **公网专项**：直连 `https://example.com:2006`，SFU 视频 + ICE 候选 + 文件传输。

### 8.2 反假绿铁律
1. 不直接调用 `window.__voiceClient.*` 的业务方法完成测试动作（读状态断言可以）；
2. 视频必须采样像素（min/max 差值 > 10）且 `!paused && readyState>=2`；
3. 文件必须 `waitForEvent('download')` 并读取内容比对；
4. 涉及画布先 `scrollIntoView`；
5. 用 `waitForFunction` 条件等待，不用固定 sleep（媒体稳定等待除外）。

### 8.3 测试命令
```bash
npm test                        # 本地全量（49 项，不含需真实服务器的专项）
npm run test:real-ui            # 真实 UI（需 DEPLOY_URL / CHROME_PATH）
npm run test:deployed           # 部署验证（10 项）
node test/public-udp-verify.js  # 公网 UDP 专项（HEADFUL=1）
node test/public-p0-verify.js   # 公网 P0 综合（tab/视频/白板/文件/共享，HEADFUL=1）
```

### 8.4 公网 P0 综合验证结果（部署后必跑）
`test/public-p0-verify.js` 有头 Chrome 真实点击 `https://example.com:2006`：
| 项 | 结果 | 证据 |
|---|---|---|
| ① tab 切换 | PASS | call/meeting 面板可见性切换正确 |
| ② SFU 视频非黑屏 | PASS | 像素 min45/max117 |
| ③ SFU 白板同步 | PASS | 对端 strokes>0 |
| ④ SFU 文件传输 | PASS | 下载落地内容一致 |
| ⑤ SFU 共享对端可见 | PASS | 对端出现 `.tile-share[data-sharer]` |

部署后 `npm test` 49/49 + 公网 5/5 全绿。

---

## 9. 部署设计

### 9.1 网络链路（关键）
- 信令：`公网:2006 → frp → nginx http 反代 → webth:3000`（TCP，WebSocket 可用）。
- 媒体：`公网 UDP 40000-40015 → frp UDP 同端口映射 → nginx stream 同端口透传 → webth:40000-40015`（SFU 动态端口，整段同端口）。
- SFU 公告 IP：`example.com`（ICE 候选指向公网域名，由 frp 转发）。
- 防火墙：放行 TCP 2006、UDP 40000-40015。

### 9.2 Docker 多阶段构建
- **builder**：`node:20-bookworm-slim` + `python3 python3-pip make g++`，源码编译 mediasoup worker（预编译二进制不兼容当前环境）；
- **runtime**：仅保留编译产物 + 运行依赖，镜像小；
- **端口**：`127.0.0.1:3006:3000`（TCP）、`40000-40015:40000-40015/udp`。

### 9.3 环境变量清单
```env
NODE_ENV=production
PORT=3000
ENABLE_SFU=1
SFU_ANNOUNCED_IP=example.com
SFU_RTC_MIN_PORT=40000
SFU_RTC_MAX_PORT=40015
STUN_URL=stun:stun.miwifi.com:3478,stun:stun.l.google.com:19302
# P2 新增
SMTP_HOST=          SMTP_PORT=          SMTP_SECURE=
SMTP_USER=          SMTP_PASS=          SMTP_FROM=
SEED_PHONE=13800000000   SEED_EMAIL=admin@example.com
SEED_NAME=管理员          SEED_PASSWORD=   # 生成强密码填此处
SESSION_SECRET=     # 随机 32 字节
DATA_DIR=/data
```

### 9.4 部署流程
1. `git push origin main` → 服务器 `cd /data/webth && git fetch && git reset --hard origin/main`；
2. `docker compose build && docker compose up -d --force-recreate`（代码变更必须强制重建，否则旧镜像继续运行）；
3. 验证：`docker logs` 看 SFU worker 启动、`curl -k https://example.com:2006` 返回 200；
4. 跑公网专项测试 + 真人双设备验证。

---

## 10. 实施路线（每阶段 RED → GREEN → 评审 → 提交）

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| **P0** | 真实 UI 测试体系 + 文件传输交互修复 + 公网 UDP 配置 + SFU 协作信令修复 + 共享屏幕端到端 + 通话/会议 tab 布局 + AGENTS.md | 公网 SFU 视频非黑屏（ICE+像素证据）；SFU 下白板/文件/共享真实点击链路通过；两种模式 tab 切换不中断 | ✅ 已完成（提交 `9a688df`，49/49 测试） |
| **P1** | 基础工程：`config.js`/`db.js` 模块化 + SQLite 迁移 + `.env.example` | 单测通过、种子账号可建 | 待确认后开始 |
| **P2** | 权限系统：注册/登录/邮箱验证码/token + 前端登录页 | 真实邮件流程端到端通过、未登录被拦截 | 待确认后开始 |
| **P3** | 聊天系统：群聊窗口 + 文字/表情/图片 + 文件整合 + 历史持久化 | 多人实时 + 刷新历史端到端通过 | 待确认后开始 |
| **P4** | 前端 `app.js` 模块化重构 + 白板 UX + AGENTS.md 复核 | 全量测试无回归 | 待确认后开始 |
| **P5** | 部署服务器 + 公网真机验证 + 打 tag v3.0.0 | 部署地址真人验证全绿 | 待确认后开始 |

> 每个阶段开始前向用户呈现该阶段实施计划；每个任务派全新上下文子代理，两段式评审（规格符合度 + 代码质量）。

---

## 11. 风险与权衡

| 风险 | 影响 | 应对 |
|---|---|---|
| frp UDP 映射变动 | 公网视频再次黑屏 | 保留 `public-udp-verify.js`，部署后必跑；ICE 候选可快速定位 |
| Mesh 跨网仍不通 | 用户误以为"会议全坏" | UI 明确标注公网推荐 SFU；文档写清 Mesh 局限 |
| mediasoup node 版本警告 | 未来升级可能不兼容 | 当前运行正常；P1 评估升级 node22 或锁定兼容版本 |
| 前端大重构回归 | 现有功能被破坏 | 门面 `window.__voiceClient` 不变 + 每步全量测试 + 分阶段提交 |
| SMTP 凭据缺失 | P2 无法端到端验证 | 用户填 `.env` 后可测；开发期可提供演示模式开关（页面显示验证码）便于自测 |

---

## 12. 待确认清单（请逐项确认或指出调整）

1. **整体架构**：后端分层 + 前端模块化 + 门面兼容 + 配置外置，是否同意？
2. **权限流程**：预置账号（手机 `13800000000` / 邮箱 `admin@example.com`）；姓名默认"管理员"是否可？密码由系统生成强密码并告知一次是否同意？
3. **SMTP**：确认由你在服务器 `.env` 填授权码（我不接触明文）；邮箱服务商是？（QQ/163/企业邮箱，决定模板默认值）
4. **聊天范围**：会议内群聊 + 文字/表情/图片/文件整合 + SQLite 历史持久化，是否同意？是否需要一对一私聊（当前设计**不含**，属后续）？
5. **公网策略**：公网主用 SFU（视频/协作均已真机验证）、Mesh 因无 TURN 仅局域网演示 —— 该判断基于实测证据，是否认可？
6. **阶段顺序**：P1 基础工程 → P2 权限 → P3 聊天 → P4 前端重构 → P5 部署，是否同意？
7. **演示模式开关**：开发/自测期是否需要"页面显示验证码"的开关（便于无 SMTP 时验证流程）？

> **本轮范围声明**：按用户要求，当前只进行 P0（含本次真机问题修复 + tab 布局 + 文档完善）。P1-P5 严格冻结，须用户明确确认后才启动，不在本轮实施。

> 请回复"确认"或列出需调整项。确认后我按阶段逐个写实施计划并开工。
