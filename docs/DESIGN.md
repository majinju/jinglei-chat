# webth v3.0 完整设计文档

> **文档状态**：P1-P5 已按计划实施并部署真机验收；P6-P8（客户端式 UI / 权限强制 / MySQL webth 权威持久化 / 十项需求 + 修复轮）已完成；P9（6 项真机反馈修复）已完成并部署真机验收通过（见第 13 节）；P10（8 项真机反馈修复）已完成并部署真机验收通过（见第 14 节）；P11（头像设置、手机设置页全宽、会议菜单收展与通话界面重做）已完成并部署真机验收通过（见第 15 节）；P12（通话页去录音列表、通话按钮状态化图标、会议菜单整列收起）已完成并部署真机验收通过（见第 16 节）；**P13（会议误结束修复）已完成并部署真机验收通过**（见第 17 节）。
> **版本**：v3.6（P13：会议只由「最后一人离会」结束，房间有人时入会校验一律放行并自愈状态）
> **历史版本**：v3.1（落实 7 项确认决策，新增一对一私聊 + 通讯录 + 好友机制、演示模式开关、Mesh 调优方向）
> **目标**：修复公网部署缺陷 → 复盘并模块化重构 → 新增权限系统与持久化聊天（群聊 + 私聊 + 通讯录 + 好友）。
> **交付分支**：P0 已在 `feat/v3-modular-chat-auth` 完成并合并 `main`（提交 `7b1c941`）。
> **设计载体**：设计统一维护在本文件（`docs/DESIGN.md`）；`AGENTS.md` 为开发指引，`.workbuddy/memory/` 为工作记录。不在 README 或多个分散文档中重复维护设计。

---

## 0. 文档控制

| 项 | 内容 |
|---|---|
| 范围 | WebRTC 语音/视频呼叫 + 多人会议（Mesh/SFU）+ 协作工具（白板/共享/文件）+ 权限 + 群聊 + 一对一私聊 + 通讯录 + 好友 |
| 非目标 | 不做音视频录制回放服务、不做数据库主从、不做原生 App（Electron 壳仅保留现状） |
| 确认方式 | ✅ 已于 2026-11-19 逐项确认（见第 12 节"决策确认记录"） |
| 变更后动作 | 每阶段单独写实施计划（小任务）并按 RED → GREEN → 评审 → 提交执行 |
| **验收准则（最高优先级）** | **测试以部署到服务器上、通过浏览器真实测试的结果为准**；本地单测/假设备/headless 仅作开发自测，不得作为阶段通过依据（详见 8.0、AGENTS.md「测试」） |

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
- **Mesh 说明（2026-11-19 更新）**：Mesh 是浏览器间 P2P；用户真机反馈 **Mesh 模式 PC↔手机跨网视频已正常可见**（打洞成功），TURN（40016）已部署为兜底。公网会议仍推荐 SFU（多人规模稳定）。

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

### 2.4 Mesh 同 WiFi 视频/共享黑屏 —— ✅ 代码侧已修复并真机验证；网络侧待现场确认
- 本地同机验证：Mesh 两端 P2P `connected`、远端视频像素 45~100、白板同步正常。
- 用户实测：两端同 WiFi（PC + 手机、服务器不在同一网络）时 Mesh 视频/屏幕共享黑屏，SFU 正常。网络侧根因：
  1. 主机候选被浏览器 mDNS 混淆为 `.local`，手机端无法解析；
  2. 两端同 NAT，srflx 候选需路由器 **NAT 回环（hairpinning）**，多数家用路由器不支持；
  3. 路由器开启 **AP 隔离/访客网络**，同 WiFi 设备二层隔离；
  4. 原先无 TURN relay 兜底。
- **结论（用户认可方向）**：公网主用 **SFU**（媒体走 UDP 40000-40015 已验证）；Mesh 按用户诉求"尽量调好"，代码侧已修复，网络侧需现场配合。

#### Mesh 调优专项（P4 代码修复 + P5 部署兜底，已完成）
- **代码侧（P4，已真机验证）**：`public/meeting.js` 两处修复：
  1. 入会未开视频时预建 video transceiver，共享用 `replaceTrack` 避免 `addTrack` 触发 `onnegotiationneeded` 被 impolite 方忽略；
  2. 关键补充：预建 transceiver 可能 `mid=null` 从未进入 SDP（或协商成 `recvonly`），此时共享方 `replaceTrack` 后媒体无处可发——共享时若链路 stable 则主动发一次 offer，把 video m-line 以可发送方向谈进 SDP（对端此时 stable，不触发 glare）。
  - 部署真机证据：`test/p4-mesh-share-verify.js` 连跑 3/3 全过，B 端共享画面 640px 宽、RGB 跨帧变化，截图 `test/test-artifacts/p4-mesh-share.png` 为真实彩色画面。
- **部署侧（P5+ 本轮收口，已完成）**：coturn 已并入 `docker-compose.yml`（`webth-coturn`），端口规划按用户 frp 实际映射调整为——**监听端口 40016**（替代原 3478，公网未映射）、**中继端口段 40017-40030**（替代原 40100-40120），与 mediasoup 的 40000-40015 无重叠；凭据经 `.env` 注入（`TURN_USERNAME/TURN_CREDENTIAL`），`external-ip=example.com`；防火墙已放行 UDP 40016-40030。**公网 allocate 实测通过**：`iceTransportPolicy:'relay'` 下客户端经 `turn:example.com:40016` 拿到 `198.51.100.10:40030 typ relay` 候选；浏览器 welcome 的 `iceServers` 已含自建 STUN/TURN。
- **现场验收（用户已确认）**：Mesh 模式 PC↔手机视频跨网正常可见（打洞成功）；TURN 作为兜底就绪。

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
> 用户 2026-11-19 二次确认（见 12 节 #9-#12）：**开放邮箱验证码自助注册**；**手机号与邮箱均可作为登录账号，支持密码登录，首次注册走邮箱验证**；预置管理员与注册用户走同一套登录逻辑。

**账号体系**：
- 预置管理员：手机号 `13800000000`、邮箱 `admin@example.com` 指向**同一用户**，姓名 **"管理员"**；手机/邮箱都能登录；
- **注册用户**：开放自助注册（填手机号 + 邮箱 + 姓名 + 密码 → 邮箱验证码验证 → 建号），之后用手机号**或**邮箱 + 密码登录；
- 密码统一 bcrypt 哈希（cost ≥ 10），种子管理员密码由 `SEED_PASSWORD` 指定（P1 的 `db:init` 在未提供时生成强密码仅显示一次）。

**注册/登录流程**：
1. 注册表单：手机号、邮箱、姓名、密码；点"发送验证码" → 服务端生成 6 位码（5 分钟过期、每邮箱错误上限 5 次、60s 发送间隔）→ SMTP 发到填写邮箱；
2. 填验证码提交 → 校验通过 → 建号（`verified=1`）→ 签发会话 token（`httpOnly + Secure + SameSite=Lax` Cookie + SQLite `sessions` 表，24h 过期）；
3. 登录表单：**账号（手机号或邮箱）+ 密码** → bcrypt 校验 → 签发会话 token；验证码仅用于注册/找回，不作为常规登录凭据；
4. 未登录访问受保护功能（会议/聊天/文件）→ 拦截并跳转登录页；WS 握手同样校验会话。

**SMTP 配置**：`example.com` 的 MX 指向 `mxbiz1/mxbiz2.qq.com`，确认为**腾讯企业邮箱**（非个人 QQ 邮箱）；环境变量 `SMTP_HOST=smtp.exmail.qq.com` / `SMTP_PORT=465` / `SMTP_SECURE=true` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM`。**发信账号与授权码仅在服务器 `.env` 填写，AI 不接触明文、不写入任何入库文件/日志；`/api/config` 白名单与前端均不含该项。** 开发自测可用 `DEMO_SHOW_CODE=true` 让页面显示验证码（生产强制 false）。

**验收**：注册 → 收真实邮件 → 填码 → 登录 → 访问受保护页成功；用手机号和邮箱分别登录成功；错误验证码/密码被拒；未登录被拦截；错误次数超限被锁定。**以部署真机浏览器结果为准。**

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

### 4.2b 一对一私聊 + 通讯录 + 好友（P3，决策 #4 新增）
> 用户 2026-11-19 确认：聊天范围**包含一对一私聊**，配套通讯录与加好友机制（相对 v3.0"当前设计不含、属后续"为范围扩大）。

**好友机制**：
- 通讯录入口：搜索用户（手机号 / 邮箱 / 终端编号）→ 发送好友申请 → 对方同意后建立双向好友关系；
- 关系状态：`pending`（待处理）/ `accepted`（已建立）/ `blocked`（拉黑）；重复申请去重；
- 只有互为好友才能发起一对一私聊；未登录用户访问这些功能返回鉴权错误。

**一对一私聊**：
- 会话按双方账号 id 规范化（`dm:<小id>:<大id>`），天然去重；
- 消息类型复用群聊的 text/emoji/image/file；在线直推 + 离线落库，上线补推；
- 已读回执 + 按 `seq` 增量同步；与群聊共用一张 `messages` 表（以 `conv_id` 区分）。

**通讯录**：
- 展示好友列表 + 在线状态（复用三态：在线/休眠/离线）；
- 每项支持「私聊」与「呼叫」（呼叫按**账号 userId** 解析好友在线终端 `call-friend` 信令，无需手输终端编号）；
- 分组（可选，P3 内若时间允许）。

**验收**：加好友全流程（搜索→申请→同意→通讯录可见）；互为好友后可私聊；未加好友发私聊被拒；离线消息上线后补推；刷新后历史仍在。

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
| `chat-send` / `chat-message` | 双向 | `{convId, kind:'text'\|'emoji'\|'image'\|'file', content, meta}` | 群聊消息（convId=`room:<id>`） | **新增 P3** |
| `chat-history` / `chat-history-result` | 双向 | `{convId, limit, beforeSeq?}` / `{messages[], hasMore}` | 历史加载（群聊/私聊共用） | **新增 P3** |
| `dm-send` / `dm-message` | 双向 | `{toUserId, clientMid, body}` | 一对一私聊（在线直推+落库） | **新增 P3** |
| `dm-read` / `dm-read-ack` | 双向 | `{peerUserId, upToSeq}` | 私聊已读回执 | **新增 P3** |
| `friend-request` / `friend-request-in` | 双向 | `{by:'phone'\|'email'\|'code', value}` | 加好友申请 | **新增 P3** |
| `friend-reply` / `friend-reply-in` | 双向 | `{fromUserId, accept}` | 处理好友申请 | **新增 P3** |
| `friend-list` / `friend-list-result` | 双向 | `{}` / `{friends[]}`（含在线状态） | 通讯录列表 | **新增 P3** |

**约定**：所有房间内协作消息（白板 `wb-*`、文件 `ft-*`、聊天 `chat-*`）统一走 `room-signal` 信封，服务端按 `to` 定向或房间广播，不感知业务 payload。

### 5.2 HTTP REST API（新增 P2/P3）

| 方法 | 路径 | 说明 | 鉴权 |
|---|---|---|---|
| `POST` | `/api/auth/send-code` | 发送邮箱验证码 `{email}` | 否（限流） |
| `POST` | `/api/auth/register` | 注册（含验证码校验） | 否 |
| `POST` | `/api/auth/login` | 登录 | 否 |
| `POST` | `/api/auth/logout` | 登出 | 是 |
| `GET` | `/api/me` | 当前用户信息 | 是 |
| `GET` | `/api/rooms/:id/messages?limit=100` | 群聊历史 | 是 |
| `GET` | `/api/contacts` | 通讯录（好友列表 + 在线状态） | 是 |
| `POST` | `/api/friends/request` | 发起好友申请 | 是 |
| `POST` | `/api/friends/:id/accept` | 同意好友申请 | 是 |
| `GET` | `/api/dm/:userId/messages?limit=100` | 私聊历史 | 是 |
| `GET` | `/api/config` | 客户端可见配置（演示模式开关等，无敏感项） | 否 |

> 演示模式开关 `DEMO_SHOW_CODE=true` 时，验证码在注册/登录页直接显示，便于无 SMTP 自测；**生产必须设为 false**。该开关通过 `/api/config` 下发（白名单，仅含 `{demo:{showCode}, auth:{enabled}, features:{...}}`，绝不含授权码/密钥）。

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
sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)
conversations(id TEXT PRIMARY KEY,            -- room:<roomId> 或 dm:<小uid>:<大uid>
              type TEXT NOT NULL,             -- room | dm
              room_id TEXT, user_a INTEGER, user_b INTEGER,
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)
messages(id INTEGER PRIMARY KEY, conv_id TEXT NOT NULL, sender_id INTEGER NOT NULL,
         kind TEXT NOT NULL, content TEXT, meta TEXT, client_mid TEXT,
         seq INTEGER NOT NULL, created_at TEXT NOT NULL)
friendships(user_a INTEGER NOT NULL, user_b INTEGER NOT NULL,  -- 规范化 a<b
            status TEXT NOT NULL,             -- pending | accepted | blocked
            requester INTEGER NOT NULL,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
            PRIMARY KEY (user_a, user_b))
contact_groups(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL,
               UNIQUE (user_id, name))
```
- 迁移：启动时执行幂等 `CREATE TABLE IF NOT EXISTS`；种子账号由 `SEED_*` 环境变量控制首次创建。
- 索引：`messages(conv_id, seq)`、`messages(conv_id, client_mid)`（发送去重）、`email_codes(expires_at)`；私聊 `conversations(user_a, user_b)` 唯一。
- 存储位置：`DATA_DIR/webth.db`（Docker volume 持久化，compose 具名卷 `webth-data`）。
- **驱动版本约束**：`better-sqlite3` 锁定 **v12.x**（`^12.11.1`）—— v13 要求 Node ≥22，而 Docker runtime 是 `node:20-bookworm-slim`，v13 会导致镜像启动失败；v12 兼容 Node 20/22。密码哈希用纯 JS 的 `bcryptjs`（无原生编译叠加）。
- `from` 一律以连接身份为准，不信客户端自报；`conv_id` 由服务端根据房间/双方 uid 生成，客户端不可伪造。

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
| 凭据外泄 | SMTP / 种子密码 / SESSION_SECRET 全走环境变量；`.env` 加入 `.gitignore`；提供 `.env.example`；`/api/config` 仅白名单 |
| 演示模式泄露验证码 | `DEMO_SHOW_CODE` 仅开发期开启；`NODE_ENV=production` 时强制 false 并打醒目警告 |

---

## 8. 测试策略

### 8.0 验收准则（最高优先级行为准则，2026-11-19 用户确立）
> **测试以「部署到服务器上、通过浏览器真实测试」的结果为准。**

- 本地 `npm test`、直调内部 API、假设备、headless 断言一律只作为**开发自测/回归信号**，**不得作为验收依据**，也不得据此宣称某阶段"通过"。
- 任何功能（媒体画面、协作信令、文件落地、权限流程、聊天与关系等）的最终判定，必须来自部署环境 `https://example.com:2006` 上的真实浏览器点击，并留存像素/落地/端到端证据。
- 每条阶段验收结论必须注明证据来源：**本地自测** 或 **部署真机**；只有后者可判定"完成"。
- 部署流程与真机专项见 9.4、8.4；验收动作清单固化在 `AGENTS.md`「测试」章节。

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

### 8.4 部署真机验收结果（准则 8.0 证据）
目标 `https://example.com:2006`，均为部署服务器上的真实浏览器点击，凭据仅从环境变量读取：

| 脚本 / 阶段 | 结果 | 关键证据 |
|---|---|---|
| `test/public-p0-verify.js`（P0 综合，已适配鉴权） | ✅ 5/5 | tab 切换；SFU 视频像素 min45/max116；白板对端 strokes>0；文件下载落地内容一致；共享 tile 对端可见 |
| `test/p2-deployed-verify.js`（P2 权限） | ✅ 7/7 | 未登录拦截、登录、刷新保持、用户显示、登出、错误密码拒绝；另完成真实企业邮验证码注册闭环 |
| `test/p3-deployed-verify.js`（P3/P4） | ✅ 6/6 | 登录、SFU 入会、群聊回显、刷新历史保留、通讯录、白板重做按钮 |
| `test/p4-mesh-share-verify.js`（P4 Mesh 专项） | ✅ 4/4（连跑 3 次） | 不开视频入会；Mesh 对端出现；共享对端 640px 画面、RGB 跨帧变化；截图 `p4-mesh-share.png` |
| TURN 注入专项 | ✅ PASS | 浏览器 welcome 后 `iceServers` 含自建 STUN/TURN（`turn:example.com:40016`）与凭据 |
| TURN allocate 公网专项 | ✅ PASS | `iceTransportPolicy:'relay'` 下经 `turn:example.com:40016` 拿到 `198.51.100.10:40030 typ relay` |
| `test/p3plus-account-verify.js`（账号体系公网专项） | ✅ 4/4 | 登录；账号卡显示「姓名（账号）」；成员 tile 显示账号姓名（昵称默认生效）；忘记密码入口 + 未注册邮箱报错 |
| `npm test`（本地，仅开发自测） | 97 项全过 | 不作为阶段通过依据 |

**本轮遗留（非代码）**：无。frp UDP 40000-40030 同端口映射已由用户完成；真人双设备确认 Mesh 视频已由用户反馈可用。

---

## 9. 部署设计

### 9.1 网络链路（关键）
- 信令：`公网:2006 → frp → nginx http 反代 → webth:3000`（TCP，WebSocket 可用）。
- 媒体：`公网 UDP 40000-40015 → frp UDP 同端口映射 → nginx stream 同端口透传 → webth:40000-40015`（SFU 动态端口，整段同端口）。
- TURN（Mesh 跨网兜底）：`公网 UDP 40016 → frp 同端口 → webth-coturn:40016`；中继分配 `40017-40030`（同端口直达容器）。用户 frp 已映射整段 `UDP 40000-40030`（同端口）。
- SFU 公告 IP：`example.com`；coturn `external-ip=example.com`。
- 防火墙：放行 TCP 2006、UDP 40000-40030。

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
STUN_URL=stun:example.com:40016,stun:stun.miwifi.com:3478,stun:stun.l.google.com:19302
# P5+ TURN（coturn 监听 40016 / 中继 40017-40030）
TURN_URL=turn:example.com:40016?transport=udp   TURN_USERNAME=   TURN_CREDENTIAL=   TURN_EXTERNAL_IP=example.com
# P2 新增
SMTP_HOST=smtp.exmail.qq.com   SMTP_PORT=465   SMTP_SECURE=true
SMTP_USER=no-reply@example.com   SMTP_PASS=   # 授权码仅服务器 .env 填，勿入库
SMTP_FROM=no-reply@example.com
SEED_PHONE=13800000000   SEED_EMAIL=admin@example.com
SEED_NAME=管理员          SEED_PASSWORD=   # 生成强密码由脚本生成并仅显示一次
SESSION_SECRET=     # 随机 32 字节
DATA_DIR=/data
DEMO_SHOW_CODE=false  # 生产必须 false；开发自测可 true（页面显示验证码）
CODE_INTERVAL_MS=     # 验证码限频窗口（毫秒，默认 60000）
# 生成强密码工具内置（crypto.randomInt，每类字符至少一个），不依赖 Math.random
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
| **P1** | 基础工程：`config.js`/`db.js` 模块化 + SQLite 迁移 + `.env.example` | 单测通过、种子账号可建 | ✅ 已完成；随 P2 部署真机端到端验证（种子登录 7/7） |
| **P2** | 权限系统：注册/登录/邮箱验证码/token + 前端登录页 | 真实邮件流程端到端通过、未登录被拦截 | ✅ 部署真机 7/7 + 真实企业邮验证码注册闭环通过（提交 `7910c2b`） |
| **P3** | 聊天与关系：群聊 + 文字/表情/图片/文件 + 历史持久化；一对一私聊 + 通讯录 + 好友 | 多人/私聊实时 + 好友全流程 + 刷新历史端到端通过 | ✅ 本地双浏览器 UI 测试通过；部署真机 6/6（提交 `9991746`/`452398c`） |
| **P4** | 前端模块化 + 白板重做 + **Mesh 共享协商修复** | 全量测试无回归；不开视频入会共享对端可见 | ✅ 预建 transceiver + 共享时主动重协商；Mesh 共享真机 3/3 连跑全过（提交 `f328f16`/`fa5666c`） |
| **P5** | 部署服务器 + 公网真机验证 + coturn（Mesh TURN 兜底）+ tag v3.1.0 | 部署真机全绿；TURN 注入浏览器 | ✅ 代码与部署侧完成：P0 5/5、P2 7/7、P3/P4 6/6、Mesh 4/4；coturn allocate 自测通过。TURN 端口后续按用户 frp 规划调整为 40016 监听 / 40017-40030 中继 |
| **P6/P6b/P6c** | 客户端式界面重构 + 好友/私聊未读 + 登录强制 + 主题 + 请求-响应回发起端 + 通讯录修复 | 部署真机各阶段全绿 | ✅ 已实施（见 AGENTS.md 历史记录） |
| **P7** | 品牌统一（静雷聊天）+ 通话记录按账号落库 + 会议增强 | 部署真机 77/77 | ✅ 已实施 |
| **P8** | MySQL webth 权威持久化 + 聊天分页 + 设置二级菜单 + 会议四标签 + 通讯录资料页 + 朋友圈 + 十项修复 | 部署真机 58/58 + 修复专项 16/16 | ✅ 已实施 |
| **P9** | 6 项真机反馈：一级菜单常驻 / 呼叫无反应+通话记录 / 通话中状态卡住 / 系统账号串消息 / 会议录像+共享布局 | 部署真机验证全绿 | ✅ 主验证 17/17 + 呼叫专项 12/12 + 录像专项 7/7；本地 104/104；P8 回归 58/58 |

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

## 12. 决策确认记录（2026-11-19 ✅ 已确认）

| # | 议题 | 确认结果 | 对设计的影响 |
|---|---|---|---|
| 1 | 整体架构 | ✅ 后端分层 + 前端模块化 + 门面兼容 + 配置外置 | 按第 3 节执行，`window.__voiceClient` 门面不变 |
| 2 | 权限流程 | ✅ 预置账号 `13800000000` / `admin@example.com`；姓名"管理员"；系统生成强密码仅告知一次 | 种子账号 `SEED_*`；强密码工具内置；bcrypt 入库 |
| 3 | SMTP | ✅ 服务商 **QQ 邮箱**；授权码由用户在服务器 `.env` 填写，AI 不接触明文 | 模板默认 `SMTP_HOST=smtp.qq.com` / `PORT=465` / `SECURE=true` |
| 4 | 聊天范围 | ✅ 会议群聊 + 文字/表情/图片/文件 + SQLite；**另含一对一私聊 + 通讯录 + 加好友** | 相对 v3.0 范围扩大，新增 4.2b 节、5.x 协议、第 6 节数据表、P3 路线 |
| 5 | 公网策略 | ✅ 认可 SFU 主用；Mesh 需"尽量调好"（同 WiFi 视频/共享黑屏） | 2.4 节新增 Mesh 调优专项，纳入 P4（共享协商）+ P5（coturn） |
| 6 | 阶段顺序 | ✅ P1 基础 → P2 权限 → P3 聊天 → P4 前端重构 → P5 部署 | 路线表不变，P3 扩容见第 10 节 |
| 7 | 演示模式开关 | ✅ 显示（页面显示验证码，便于无 SMTP 自测） | `DEMO_SHOW_CODE` 开关 + `/api/config` 下发；生产强制 false |
| 8 | 验收准则（2026-11-19 追加） | ✅ 测试以部署到服务器上、通过浏览器真实测试的结果为准 | 写入 8.0 + AGENTS.md「测试」；本地测试仅自测，阶段通过须真机证据 |
| 9 | 注册开放范围（二次确认） | ✅ 开放邮箱验证码自助注册 | 注册页 + 邮箱验证流程纳入 P2 |
| 10 | 登录方式（二次确认） | ✅ 手机号与邮箱均可作账号，支持密码登录；首次注册走邮箱验证 | 登录接受 `account`（手机或邮箱）+ 密码；验证码用于注册 |
| 11 | 部署节奏（二次确认） | ✅ 每阶段 push → 服务器重建 → 浏览器真机验证 | P2/P3/P4 各自单独部署验收，符合准则 8.0 |
| 12 | 好友机制（二次确认） | ✅ 申请-同意制 | search → request → accept → 通讯录可见 → 才可私聊（4.2b 原即此方案） |
| — | SMTP 归属（环境探测确认） | example.com MX → 腾讯企业邮 `smtp.exmail.qq.com:465`（非个人 QQ） | 4.1 与 9.3 模板默认值已更正 |

> **范围声明（更新于 2026-11-19 P5+ 本轮）**：P0-P5 代码与部署均已实施并闭环。用户已完成 frpc UDP 40000-40030 同端口映射；coturn 已按新端口规划（40016 / 40017-40030）收口并公网实测 allocate 通过；Mesh 跨网视频用户真机确认可用。

### 9.4 本轮增量（P5+，2026-11-19 下午）
1. **文档统一**：`DESIGN.md` 与 `PLAN-P0~P5.md` 全部移入 `docs/`，README/AGENTS 引用同步更新。
2. **账号体系接入**（用户决策：编号弱化、昵称保留默认账号名）：
   - 编号卡改为「当前账号」卡：主显 `姓名（账号）`，终端编号降为辅助行（信令寻址仍用编号，兼容未登录/跨账号呼叫与既有测试）；
   - 会议昵称不填默认取登录账号姓名（`authUser.name`），成员 tile 显示姓名；
   - 通讯录好友行新增「呼叫」按钮：`call-friend {userId}` 信令按账号解析好友在线终端，复用标准 1:1 呼叫流程；来电方显示好友姓名（`incoming.fromUserId`）。
3. **TURN 端口迁移**：旧独立容器（3478 / 40100-40120，公网未映射）下线；coturn 并入 compose——监听 **40016**、中继 **40017-40030**、`external-ip=example.com`、凭据走 `.env`；公网 relay allocate 实测通过（`198.51.100.10:40030 typ relay`）。
4. **忘记密码**：`POST /api/auth/forgot`（校验已注册 + 复用验证码通道）→ `POST /api/auth/reset`（验证码 + bcrypt 更新 + 吊销全部会话）；登录页「忘记密码？」入口全流程真实 UI 测试通过（演示模式 devCode）。生产 SMTP 已配置，用户可用 `admin@example.com` 自助找回管理员密码。
5. **验证码限频可配置**：`CODE_INTERVAL_MS`（默认 60000），测试环境调小以保证流程确定性。

---

## 13. P9 真机反馈修复（2026-11-20，v3.2）

用户基于部署环境 `https://example.com:2006` 手机端真实使用反馈 6 项问题，全部修复并部署真机验收通过。

| # | 问题 | 根因 | 修复 | 真机证据 |
|---|---|---|---|---|
| 1 | 文档规范 | 设计散落 | 已在 P5+ 统一 `docs/`（本轮延续，无新增） | — |
| 2 | 手机端点聊聊/设置后一级菜单消失 | 聊聊页/设置页用 `position:fixed; inset:0` 全屏层盖住底部 rail | 移动端两页底部留出 rail 高度（`calc(58px + safe-area)`）；`_switchNav` 切页时自动关闭设置页 | 截图 `p9-deployed/01/02`：聊聊/设置页底部导航常驻可见 |
| 3 | 语音/视频呼叫对方没反应、无通话记录 | ① `_startRingTimeout` 超时只提示不挂断→主叫永久卡 calling、服务端状态残留 CALLING；② 来电弹窗 z-index 80 被设置页(110)盖住；③ **被叫健康检查在"等 offer 无 pc"时误杀通话**（真机 getUserMedia 较慢必现）；④ `call-end` 未接通被提前 return 不写记录 | 超时自动挂断+发起前 reset-call 自愈；来电弹窗 z-index 200；健康检查不再因无 pc 误杀；未接通也写记录（时间+时长）；主叫立即记录 peerUserId/呼叫时刻 | `test/p9-call-deployed.js` 12/12：两端 pc connected、ICE 22/9 交换、私聊出现"语音通话 · 0:06"、挂断后可再拨 |
| 4 | 分明没通话却显示"通话中" | 同 #3 服务端/前端状态残留 | 同 #3 自愈逻辑 + welcome 时 `reset-call` | 同 #3 |
| 5 | "静雷消息"系统账号能看到所有聊天、给自己发消息别人也看见 | **无越权代码**：系统账号是所有人默认好友且用固定密码 `Example@2026` 可被多人登录，共享 userId → 多端互推消息/会话列表 | 禁止真人登录系统账号（`isSystemAccount` 校验 + `SYSTEM_NO_LOGIN` 错误码），启动时吊销其历史会话；保留默认好友关系与一对一私聊能力 | `test/p9-deployed.js`：`jlxxtx` 与 `no-reply@example.com` 登录均返回 400 SYSTEM_NO_LOGIN |
| 6 | 会议录像没生效、底部按钮不好看/不支持显隐、共享时人员大画面乱 | 录像只画标题文字（黑屏）+ rAF 后台节流不出帧→blob 空；无工具条显隐；共享时 tile 横跨整行无主次 | 录像改为实时绘制真实画面 + setInterval 15fps 出帧 + 停止 requestData flush + 总是落库；新增工具条收起/显示按钮；共享时共享画面占主区、成员右侧竖排、默认隐藏可切换 | `test/p9-record-deployed.js` 7/7：录像 222KB、落库 meeting-video 含时长/路径；`p9-deployed.js`：显隐逻辑、共享布局 CSS 契约 |

**P9 验收汇总（全部部署真机）**：主验证 17/17 + 呼叫专项 12/12 + 录像专项 7/7 = **36/36**；本地 `npm test` 104/104；P8 部署回归 58/58 无回归。验证脚本：`test/p9-deployed.js` / `p9-call-deployed.js` / `p9-record-deployed.js`。提交 `dd47e2e` → `933bad5` → `148993e` → `2828e8d`。

**仍待用户决策/配合**：
- **管理员密码**：用户反馈"管理账号密码我还不知道"。数据库管理员（id=1，`13800000000`/`admin@example.com`）当前密码与 `.env` 的 `SEED_PASSWORD` 不一致，且该邮箱非用户可收信邮箱，忘记密码流程对用户不可用。需用户决定：① 用可收信邮箱（如 `no-reply@example.com`）自助重置，或 ② 由部署侧直接重置为一个用户指定密码。**AI 未擅自改动密码**。
- **安全**：邮箱/系统账号密码 `Example@2026` 曾在历史 commit 与工具输出出现，建议轮换。

---

## 14. P10 真机反馈修复（2026-11-20，v3.3）

用户基于部署环境 `https://example.com:2006` 再次反馈 8 项问题，要求「严格按腾讯会议效果调整」，并以**部署后真实浏览器 + 手机/桌面视口交叉测试**为唯一验收依据。全部修复并验收通过。

| # | 用户反馈 | 根因 | 修复 | 真机证据 |
|---|---|---|---|---|
| 1 | 设置里开启浏览器消息后，每条消息仍弹系统提示 | `chat.js` 先 `say()` 页面提示，又调 `WebthNotify.push()` 系统通知；开关只控制后者，页面 toast 不受控 | 新增统一入口 `notifyMessage()`：系统 `Notification` 与页面 toast 二选一，由「浏览器消息通知」设置项统一控制；好友申请/同意也走同一入口 | `test/p10-deployed.js`：关闭通知后消息 0 提示；开启后只计 1 次 |
| 2 | 手机呼叫电脑无反应，挂断后电脑立刻出现消息 | 服务端 `findClientByUserId` 只找一个终端；同账号多端时来电可能落到后台/冻结标签页；`call-end` 却广播给所有终端 | 改 `findAllClientsByUserId` 多端同时振铃；引入 `callId/ringTargets/ringCount`，首个接听者获得会话，其他终端收到 `hangup { reason:'answered-elsewhere' }`；`_onResetCall()` 仅在服务端确有通话时影响对端 | 截图 `05-mobile-fullscreen-call.png`、`04-answered-elsewhere.png`；P10 手机呼叫同账号电脑双终端用例通过；P9 呼叫专项 12/12 |
| 3 | 手机接通后仍是小窗口，应像微信通话全屏 | `.call-layer` 仍是居中卡片布局，来电弹窗层级/尺寸也非全屏 | 移动端 `.call-layer` / `.call-stage` / `.video-panel` 铺满 `100dvh`，`#incoming` z-index 220；桌面保持原卡片样式 | 截图 `05-mobile-fullscreen-call.png`：390×844 视口与通话层尺寸一致，层级 180 |
| 4 | 电脑端进入设置仍隐藏一级菜单 | 设置页 `position:fixed; inset:0` 盖住左侧 rail | 桌面 `.settings-page { inset:0 0 0 64px }`，`.rail { z-index:111 }`；移动端仍保留底部 rail 高度 | P10：rail 位置 `{x:0,width:64}` 且可点击切走 |
| 5 | 录音大量空文件、没有文件 | `fetch(...,{keepalive:true})` 请求体约 64KB 上限，稍大录像直接 `Failed to fetch`；服务端先写库后写文件，出现「有记录无文件」 | 去掉 `keepalive`；客户端 blob `<1024B` 不上传；服务端 `<1024B` 返回 `EMPTY_FILE` 且**先写文件再落库**；Node 上传上限与 nginx `client_max_body_size` 提升到 100MB；`<video>` 播放会议录像/`<audio>` 播放私聊录音 | P10 录像 136KB~223KB 有效文件落库并可下载（200 / video/webm）；P9 录像专项 7/7 |
| 6 | 会议人员画面变形 | tile 无固定比例，`object-fit:cover` 把人压成横条；共享布局主次不清 | tile 固定 16:9 + `object-fit:contain`；新增 `.member-filmstrip`，共享/演讲者布局改为「主画面 + 成员条」；手机成员条改 160px 宽 16:9 缩略图 | P10：tile ratio=1.78；截图 `06-mobile-sharing-tiles.png` / `07-desktop-sharing.png` 无压扁 |
| 7 | 手机会议视频常卡住，开关一下只刷新一帧又不动 | ① `innerHTML` 全量重建视频节点导致解码器反复重建；② `track.enabled=false` 制造冻结帧；③ 移动端带音轨 video 被自动播放策略拦截；④ `sender.track` 变 null 后无法反查 sender | tile 复用 + 只移动 DOM 节点；`srcObject` 仅轨变化时更新；Mesh 用固定 `videoSender` + `replaceTrack(null/track)`，SFU 用 `producer.pause()/resume()`；tile 全部 `muted`，远端音频走 `#meetMixAudio`；帧回调检测 + `requestFrame()` + `refreshTrack()` 分级自愈 | P10：手机关摄像头 `videoEnabled=false` → 再开 `videoEnabled=true` 且 sender 恢复带轨；桌面远端 `readyState=4 / videoWidth=640 / paused=false / frames=3` |
| 8 | 会议按钮未逐一交叉测试，实用性不足 | 旧脚本只测少数按钮，缺手机/桌面互切矩阵 | 新增 `test/p10-deployed.js`：通知开关、多终端呼叫、全屏通话、桌面 rail、按钮矩阵（摄像头/布局/共享/成员/白板/聊天/工具条/悬浮窗/离会）、tile 比例、video 复用、录像落库、三端 JS 错误 | **41 pass / 0 fail**，截图 `test-artifacts/p10-deployed/01~08`；P8 58/58、P8 修复 16/16、P9 36/36 回归全绿 |

**P10 验收汇总（全部部署真机）**：`test/p10-deployed.js` **41/41**；回归 P8 `p8-deployed.js` 58/58、`p8-fix-deployed.js` 16/16，P9 17/17 + 12/12 + 7/7 = 36/36；本地 `npm test` 105 项：81 pass / 24 skip / 0 fail。公网 `curl https://example.com:2006/` 200；产品提交为 `31ad1c8`、`5b779e8`、`fd1e0c0`，后续测试/文档提交已同步到服务器。

**测试环境说明**：部署机没有可用物理摄像头（浏览器报 `Requested device not found`）。P10 脚本在**真实浏览器内**用 `canvas.captureStream(15)` 注入持续变化的摄像头画面；麦克风、WebRTC 链路、信令、共享、录像文件落地均走公网真实环境。这是为了让「开关摄像头 / 远端出帧」可重复验证，不改变产品代码路径。

**部署注记**：本地 `git push` 因远端认证失败未成功，采用 `git bundle create --all` + `scp` + 服务器 `git fetch/reset --hard` + `Dockerfile.p8` 重建容器同步；不影响运行版本，但远端 Git 仓库仍需用户恢复认证后补推。

---

## 15. P11 界面与头像增强（2026-11-20，v3.4）

用户反馈 4 项新需求，全部修复并部署真机验收通过。

| # | 需求 | 实现 | 真机证据 |
|---|---|---|---|
| 1 | 还没有头像设置功能 | 新增 `users.avatar_url`（SQLite/MySQL 幂等补列）；`POST /api/me/avatar` 二进制上传（≤5MB，jpg/png/gif/webp 魔数校验）落 `<data>/avatars/` 并回写用户；`GET /api/avatar/:name` 登录可读；设置-个人资料提供点击头像/「更换头像」选图；`webthUtil.avatarHtml/setAvatar` 统一渲染一级菜单、设置页、会话列表、联系人、消息气泡、联系人资料；URL 只允许本站路径 | 截图 `p11-deployed/01-avatar-settings.png`；API 回读 `/api/avatar/...`、MySQL 落库、图片 200/image-png/70B、刷新后仍为图片头像 |
| 2 | 手机端设置页变形（截图左侧露出上一页） | PC 为保护左侧 rail 设置的 `inset:0 0 0 64px` 在 `max-width:720px` 未被覆盖；在窄屏媒体查询末尾显式 `left:0;right:0` 覆盖，菜单也全宽 | 截图 `02-mobile-settings-fullwidth.png`；`#settingsPage` / `#settingsMenu` 均为 `x=0,width=390` |
| 3 | PC 进入会议后二级菜单未隐藏，需要支持收展 | 入会默认给 `#viewMeet` 加 `menu-collapsed`，隐藏 `#meetTabs` 与 `.meet-home`；标题栏新增「展开菜单/收起菜单」按钮，可反复切换；离会恢复 | 截图 `03-desktop-meeting-menu-collapsed.png`；真机断言默认收起、可展开、可再收起、离会恢复 |
| 4 | 通话按钮太 low；手机全屏按钮浮动底部、无背景、点击显示/5 秒隐藏；PC 改右侧手机宽面板 | 通话层改为深色全屏/右侧面板统一布局；按钮组绝对定位底部、无容器背景、圆形图标 + 文字；`_showCallUi()` 在点击/触摸/移动时重置 5 秒定时器，`controls-hidden` 淡出顶部状态与按钮组；PC `body.call-active .app` 收窄 390px，`#panelCall` 固定右侧 390px 全高 | 截图 `04-desktop-call-panel.png` / `05-mobile-call-controls.png`；PC 面板 `x=890,w=390,h=800`，私聊窗口 920→530，按钮组与按钮背景均 `rgba(0,0,0,0)`；两端 5 秒自动隐藏、轻触恢复 |

**P11 验收汇总（部署真机）**：`test/p11-deployed.js` **30 pass / 0 fail**；截图 `test-artifacts/p11-deployed/01~05`。回归：P10 41/41、P9 17/17 + 12/12 + 7/7、P8 58/58 + 16/16；本地 `npm test` 105 项 81 pass / 24 skip / 0 fail。产品提交 `e9231b1`、`5f04e81`。

**实现约束**：头像 URL 只接受 `/api/avatar/<数字>_<字母数字下划线>.<扩展名>`，避免任意外链注入；头像文件随具名卷 `webth-data:/data` 持久化。部署机无物理摄像头，P11 脚本同样在真实浏览器内注入 canvas 摄像头源，通话链路仍走公网真实 WebRTC/信令。

---

## 16. P12 通话与会议体验修复（2026-11-20，v3.5）

用户 3 项反馈：通话页录音列表碍眼、通话按钮点了没状态变化且两端图标不一致、会议「收起菜单」没有真正让出空间。全部修复并部署真机验收通过。

| # | 需求 | 根因 | 实现 | 真机证据 |
|---|---|---|---|---|
| 1 | 视频聊天页面不要显示录音文件列表 | 通话层底部内置 `#recordCard` / `#recordings`，录音结束就把文件条目挂在通话界面里 | 删除通话页录音卡片与条目渲染，`_saveRecording()` 只负责上传落库；停止录音提示改为「可在设置-录音录像记录中查看」；清理 `.call-record / .record-item` 死样式 | P12：`#recordCard`、`#recordings` 均为 `null`，`.call-record` 数量 0；录音后 `call_records(scope=dm)` 仍 +1，设置页可查 |
| 2 | 通话按钮点了没变化、两端图标不一致、不够好看 | 按钮是 emoji/纯文本，静音只加 `.on` 类、关摄像头只改文字，全靠 `_setToolText` 各自设置；手机与 PC 各自一套 | 统一 `.call-ctl` 结构：会议同风格线性 SVG 图标（`ico-a` 常态 / `ico-b` 关闭或录音态），新增 `_renderCallControls()` 由真实状态统一推导图标、文案、`aria-pressed`、红色关闭态；静音/关摄像头/录音中一律「红色圆底 + 反向文案」；无音轨/无视频时给出明确 toast 而不是静默 | P12：静音 `is-off + 取消静音 + rgb(230,67,64)`、音轨 `enabled=false`；关摄像头 `开启摄像头 + 红色斜杠`；录音 `is-recording + 停止录音 + 红圈脉冲`；手机与 PC 结构完全一致，按钮本体背景透明 |
| 3 | 会议「收起菜单」没有给会议留更多空间 | 只隐藏了列表栏内部的分区（`#meetTabs` / `.meet-home`），296px 的列表列仍然存在，舞台宽度不变 | 收起语义改为**整列收起**：`#appShell.meet-focus` 时隐藏 `.listpanel` 并把网格改为 `64px minmax(0,1fr)`；按钮移入会议舞台顶栏（`stage-top`），收起后仍可展开；切到聊聊/通讯录自动还原列表，离会复位 | P12：收起后 `panelW=0`、舞台 `x=64 w=1216`（1280 视口）；展开后 `panelW=296`、舞台 920；再收起回到 1216；切聊聊自动还原、离会复位 |

**P12 验收汇总（部署真机）**：`test/p12-deployed.js` **29 pass / 0 fail**，截图 `test-artifacts/p12-deployed/01~04`。回归：P11 30/30、P10 41/41、P9 17/17 + 12/12 + 7/7、P8 58/58 + 16/16；本地 `npm test` 105 项 81 pass / 24 skip / 0 fail；公网 `https://example.com:2006` 200。

**实现细节与踩坑**：

- **网格列必须同步减少**：`grid-template-columns: 64px 0 1fr` 只把列宽压到 0，主区域会自动排进第二列（0 宽），表现为「按钮被 appShell 拦截 / 会议画面挤成一条」。收起时应直接把列表列从网格移除（`display:none` + 两列模板）。
- **图标互斥的 CSS 权重**：`.call-ico svg { display:block }` 的权重高于 `.call-ctl .ico-b { display:none }`，会导致两套图标重叠；必须写成 `.call-ctl .call-ico .ico-b`。
- **亮画面下的对比度**：通话控件圆底原为 `rgba(255,255,255,.16)`，在亮色视频上几乎消失；改为深色半透明 `rgba(8,14,22,.44)` + 白色描边 + 文字阴影，任何画面都清晰。
- **手机端真正全屏**：`object-fit:contain` 会让 16:9 远端画面在竖屏上只剩一条，实际观感仍是小窗；手机媒体查询内改为 `cover` 并把 `.video-panel` 绝对定位铺满整屏，顶部状态栏加渐变压暗，控件悬浮其上。
- **收起状态要与导航联动**：会议进行中切到聊聊必须恢复列表列，否则会把聊天列表一起吞掉；`_switchNav()` 末尾统一调用 `_syncMeetFocus()` 收敛。


---

## 17. P13 会议误结束修复（2026-11-20，v3.6）

用户反馈：**「会议退出就不能再进了，其他人还都在里面，会议怎么就结束了」**。排查确认是会议生命周期判定缺陷，并非网络或浏览器问题。

### 17.1 根因

服务端原本有正确的收尾机制：`signaling._leaveRoom()` 只在 `room.members.size === 0` 时触发 `onRoomEnd` → `endMeeting()`。但链路上还有一条**覆盖它的旁路**：

1. 前端 `_leaveMeeting()` 在 `meeting.leave()`（发 `room-leave`）之后，**无条件**再发一条 `{ type: 'meeting-end' }`，注释写着「服务端幂等判定」；
2. `lib/services/chat.js` 的 `meeting-end` 分支直接 `endMeeting(db, roomId)`，`endMeeting` 只做 `UPDATE ... SET status='ended' WHERE status='live'`，**完全不看房间里是否还有人**；
3. `isRoomActive()` 只认 `status IN ('scheduled','live')`，于是 `meeting-check` 对所有人回「该会议号不存在或已结束」。

结果：**任何一个人点「离开会议」，整场会议就被判结束**，其他成员虽然还连着媒体流，但一旦刷新、断线重连或新成员要加入，都会被拒绝。

### 17.2 修复（三层一致性）

| 层 | 文件 | 修改 |
|---|---|---|
| 结束条件 | `lib/services/chat.js` | `meeting-end` 分支增加 `hasRoomMembers(roomId)` 判断：内存房间仍有成员时**忽略**该消息，不写库；只有房间空无一人时才兜底调用 `endMeeting` |
| 入会校验 | `lib/services/chat.js` `meeting-check` | 判定改为 `isRoomActive(db, roomId) || hasRoomMembers(roomId)`，房间有人即放行，可自愈被误置 `ended` 的历史记录 |
| HTTP 校验 | `lib/services/api.js` | `/api/meetings/check` 通过新增的 `isRoomLive(roomId)` 回调读取内存房间成员数，与 WS 校验口径一致 |
| 状态自愈 | `lib/signaling.js` `_onRoomJoin` | `onRoomStart` 从「仅首人入会」改为**每次入会都调用**（`startMeeting` 幂等，`started_at` 用 `COALESCE` 保留首次值），有人在场即把 `ended` 拉回 `live` |
| 装配 | `server.js` | `apiHandler` 移到 `hub` 创建之后赋值，注入 `isRoomLive: (roomId) => Boolean(hub.rooms.get(roomId)?.members?.size)` |

**语义边界**（明确的会议生命周期）：

- 会议进行中，任何人离会 → 会议**不结束**，剩余成员继续，会议号仍可再加入；
- 最后一人离会 → 房间回收 + `status='ended'` + `ended_at` 落库；
- 会议确实结束后，再用该会议号加入 → 拒绝（「该会议号不存在或已结束」），这是预期行为；
- 断线/关浏览器由 `detach()` → `_leaveRoom()` 同样按「房间是否还有成员」处理，不会误杀其他人的会议。

### 17.3 真机验收

`test/p13-deployed.js`（**22 pass / 0 fail**，截图 `test-artifacts/p13-deployed/01~04`）：

| 场景 | 断言结果 |
|---|---|
| A 发起会议、B 手机加入 | 两端 `active=true`，互相可见 `peers=1/1`，库 `status=live` |
| **A 中途离会** | A 回到 idle；库 `status` 仍为 `live`；B 仍 `active=true` 且舞台可见、会议号未清空、`peers=0`（只看到自己） |
| A 用同一会议号重新加入 | 加入成功，库仍 `live`，两端重新互见 `1/1` |
| 库被强行置 `ended` 但房间有人 | `/api/meetings/check` 返回 `active=true`；A 重新入会成功并把状态自愈回 `live` |
| B 离会（A 仍在） | 库仍 `live` |
| A 最后一人离会 | 库变 `ended`；`check` 返回 `active=false`；再加入被拒 |
| 运行时错误 | 两端 0 错误 |

回归：P12 29/29、P11 30/30、P10 41/41、P9 17/17 + 12/12 + 7/7、P8 58/58 + 16/16；本地 `npm test` 106 项 82 pass / 24 skip / 0 fail；公网 200。

### 17.4 部署方式恢复

此前一轮 `git push` 报 `Failed to authenticate user`，改用 `git bundle + scp + fetch` 兜底。本轮验证**远端仓库认证已恢复正常**（`be19062..3b3988f`、`3b3988f..703efc2` 均推送成功），部署已回到标准流程：`git push` → 服务器 `git fetch origin main && git reset --hard origin/main` → `Dockerfile.p8` 重建 → `docker compose up -d --force-recreate webth`。bundle 兜底仅作为认证再次异常时的应急手段，不再是常态路径。
