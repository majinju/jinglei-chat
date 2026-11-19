# webth v3.0 设计文档（待确认）

> 状态：**头脑风暴产物，等待用户签字确认**。确认后才进入实施计划与编码。
> 目标：修复公网部署缺陷 + 复盘重构为模块化架构 + 新增权限系统与持久化群聊。

---

## 一、现状复盘（基于真实证据，不是猜测）

### 1.1 现有实现盘点

| 模块 | 现状 | 问题 |
|---|---|---|
| `server.js` | 单文件 ~230 行，HTTP 静态 + WS 升级 + SFU 注入混在一起 | 路由、信令、配置职责耦合 |
| `public/app.js` | 单文件 ~1800 行，1:1 通话 + 会议 + 录音 + PiP + UI 渲染全在里面 | 巨型文件，改一处易回归，测试难写 |
| `lib/signaling.js` | 内存态信令中枢，编号/房间/呼叫状态机 | 无持久化，重启即失忆 |
| `lib/sfu.js` | mediasoup Worker/Router/Transport | 公告 IP 配置为内网值，公网不可用 |
| `public/filetransfer.js` | 选文件即发送，接收按钮在隐藏面板 | 交互缺陷：无独立发送按钮、进度卡 0、对端无感知 |
| `test/` | E2E 用假设备 + 直调内部 API + 只查状态字段 | **测试假绿**：没走真实 UI 点击、没校验像素/落地 |

### 1.2 三个"测试没测出来"的真实缺陷（根因已定位）

1. **远端视频黑屏**：截图实证本端有画面、远端整块黑。根因是网络层——`example.com` 走 CDN（198.51.100.10），WebRTC 的 UDP 媒体流无法穿透 CDN；且 SFU 公告 IP 为内网 `192.0.2.10`。**Mesh 与 SFU 都会黑**。
2. **文件传输失效**：选文件立即发 `ft-offer`，但发送要等接收方回 `ft-accept` 才开始；"接收"按钮在默认 `hidden` 的 `filePanel` 里，对端看不到 → 进度永远 0。
3. **白板**：产品逻辑本身正常（滚动到可见后 pointer 生效、strokes 正确）。风险点在白板区位于长页面下方，真机小屏可能需滚动才可见 —— 需 UX 改进（打开白板时自动滚入视口）。

### 1.3 我的测试为什么"没效果"（必须修正的方法论）

- 用 `--use-fake-device` 只验证"连接建立"，没验证"真实画面渲染"；
- 直接调 `files.sendFile()` / 读 `board.strokes`，绕过了真人点击路径；
- headless 下 `videoWidth>0` ≠ 屏幕上有画面。

**改进**：新测试一律走 `page.locator().click()` 真实点击 + 截图/像素/下载文件落地校验；公网专项测试直连 `https://example.com:2006`。

---

## 二、改进方向（模块化重构原则）

1. **后端分层**：`server.js` 瘦身为启动编排；职责拆到 `lib/http.js`（静态/路由）、`lib/ws.js`（连接管理）、`lib/config.js`（配置校验）、`lib/db.js`（SQLite）、各业务 service。
2. **前端拆分**：`app.js` 拆为 `core/`（WebSocket、状态机）+ `features/`（call / meeting / chat / recording / pip / whiteboard / files）+ `ui/`（渲染）；保留 `window.__voiceClient` 门面兼容现有测试。
3. **依赖倒置**：业务模块不直接碰 DOM / WebSocket，通过注入的 `send` / `onChange` 接口通信（现有 meeting/whiteboard 已是此模式，推广之）。
4. **配置外置**：所有密钥、公网 IP、SMTP 凭据走环境变量，提供 `.env.example`，绝不硬编码。
5. **YAGNI**：只做被要求的，不提前造抽象。

---

## 三、需求规划（确认范围）

### A. 公网视频修复（用户选：方案 A — frp 透传 UDP）
- **网络链路**：公网用户 → `example.com:2006`（frp + nginx HTTPS 反代）→ webth:3006。
- **根因**：HTTPS 反代只转 TCP；WebRTC 媒体走 UDP（mediasoup 监听 `40000-40200/udp`），UDP 没穿透 → 黑屏。nginx 已编译 `stream` 模块，防火墙已开 UDP 段。
- **方案（我已经在服务器侧做）**：
  1. mediasoup 的 UDP 端口段收窄为 **40000-40015（16 个端口）**，满足十来人演示；
  2. nginx `stream{}` 新增 UDP 反代：把这 16 个公网 UDP 端口转到容器对应端口；
  3. SFU 公告 IP 设为 `example.com`（客户端 ICE 候选指向域名，由 frp 透传）；
  4. docker-compose 映射 UDP 40000-40015。
- **需要你配合（frp 在另一台服务器，我操作不到）**：在 frpc 里把 **UDP 40000-40015** 做同端口映射（协议选 udp），映射完成后告诉我，我更新设计状态并做真机验证。
- **Mesh 模式说明**：Mesh 走浏览器间 P2P，仍需 STUN/TURN 打洞；frp 场景下 Mesh 跨网可能仍不通。本期以 **SFU 模式**作为公网主用方案，Mesh 保留给局域网演示。
- 验收：真机从公网用**两台不同设备**加入同一会议（SFU 模式），双方视频画面可见、共享画面可见，非黑屏。

### B. 权限系统（用户选：真实 SMTP + SQLite）
- 预置账号：手机号 `13800000000`、邮箱 `admin@example.com`、姓名、密码（密码不明文存储，bcrypt 哈希；首次启动由 seed 脚本按环境变量创建）。
- 流程：注册/登录表单 → 输入手机/邮箱/姓名/密码 → 发送邮箱验证码 → 校验 → 签发会话 token → 受保护功能需登录。
- 邮箱验证码：真实 SMTP 发送，配置走环境变量（`SMTP_HOST/PORT/USER/PASS/FROM`），提供 `.env.example` 与常见邮箱配置指引；验证码 6 位、5 分钟过期、错误次数限制。
- 用户表字段：`id, phone, email, name, password_hash, verified, created_at`。
- 验收：注册→收邮件→填码→登录→访问受保护页；错误验证码被拒；未登录被拦截。

### C. 聊天功能（用户选：会议群聊 + 持久化）
- 入口：会议内"聊天"面板，与白板/文件并列。
- 能力：文字消息、表情选择器、图片传输、文件传输（**把现有文件传输整合进聊天窗口**，保留原入口兼容）；消息气泡展示（自己/他人区分、头像、时间）。
- 历史持久化：所有群聊消息写入 SQLite `messages` 表，进入会议时按 `room_id` 加载最近 N 条；支持增量推送。
- 图片：base64 走信令通道（复用文件分片机制），单图限制大小，避免撑爆 WS 帧。
- 验收：多人会议中 A 发文字/表情/图片/文件，B 实时收到且刷新后历史仍在。

### D. 文件传输交互修复
- 改为两步：**选择文件 → 列表显示"待发送" → 点"发送"确认**；进度实时刷新。
- 接收提示：**常驻在聊天窗口的接收卡片**（不再藏于隐藏面板），提供"接收/拒绝"，对端即时可见。
- 验收：真人点击路径下，发送进度到 100%，对端收到并落地校验内容一致。

### E. AGENTS.md（简明扼要）
- 内容：项目定位、目录结构、开发规范（模块化/测试要求）、本地测试命令、部署服务端测试步骤、环境变量说明、公网的坑（CDN/UDP/SFU IP）。
- 面向后续 AI Agent 与开发者，控制在 1-2 屏。

---

## 四、架构设计（目标态）

```
后端
server.js                 启动编排（监听端口、组装各 service）
lib/
  config.js               环境变量解析 + 校验 + 默认值
  http.js                 静态资源 + 页面路由
  ws.js                   WebSocket 连接生命周期
  signaling.js            呼叫/房间状态机（保留，去耦合）
  sfu.js                  mediasoup（公告 IP 配置化）
  db.js                   SQLite 连接 + 迁移
  services/
    auth.js               注册/登录/验证码/token
    mail.js               SMTP 发送封装
    chat.js               消息存取 + 广播
    files.js              文件元数据（可选持久化）

前端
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

数据模型（SQLite）：
```
users(id, phone UNIQUE, email UNIQUE, name, password_hash, verified, created_at)
email_codes(email, code, expires_at, attempts)
messages(id, room_id, sender_id, kind, content, meta, created_at)
sessions(token, user_id, expires_at)
```

---

## 五、分阶段实施路线（每阶段可独立验证）

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 修复测试体系（真实 UI 测试）+ 文件传输交互 + 公网 SFU IP 配置 | 用户真人公网双击验证黑屏/文件 |
| P1 | 基础工程：config/db 模块化 + SQLite 迁移 + .env.example | 单测通过，种子账号可建 |
| P2 | 权限系统：注册/登录/邮箱验证码/token + 前端登录页 | 真实邮件流程端到端通过 |
| P3 | 聊天系统：群聊窗口 + 文字/表情/图片 + 文件整合 + 历史持久化 | 多人 + 刷新历史端到端通过 |
| P4 | 前端 app.js 模块化重构 + AGENTS.md | 全量测试通过，无回归 |
| P5 | 部署服务器 + 公网真机验证 + 提交 tag | 部署地址真人验证全绿 |

> 每阶段遵循 superpowers：先写会失败的测试（RED）→ 最小实现（GREEN）→ 重构 → 评审 → 提交。

---

## 六、需要你补充/确认的事项

1. **公网 IP 具体值**：探测到多个出口 IP（112.120.49.85 / 27.10.52.140），请确认哪个是稳定可用于 UDP 直连的公网 IP，或提供可直连的 `sfu.` 子域名。
2. **SMTP 授权码**：不在对话里明文给我。请在部署服务器的 `.env` 中自行填写（我会提供模板和指引），或告诉我邮箱服务商（QQ/163/企业邮箱）以便写好默认配置模板。
3. **预置账号密码**：请指定初始密码（或让我生成一个强密码并告知你）。
4. **是否同意以上架构与阶段划分**：确认后我才开 worktree 写实施计划并开工。
