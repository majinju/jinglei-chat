# jinglei-chat · WebRTC 实时通信

基于 Node.js 与 WebRTC 的自托管实时通信项目：**1:1 语音/视频呼叫、多人会议、即时聊天、白板、桌面共享、文件传输、录音录像**，同时提供浏览器、手机网页与 Electron 桌面端三种形态。

> 不需要云服务：一台装了 Node.js 的机器（或一台 Docker 主机）就能跑起来；默认使用 SQLite，需要时可切到 MySQL。

---

## 功能

| 模块 | 能力 |
| --- | --- |
| 账号 | 邮箱验证码注册、手机号/邮箱登录、忘记密码重置、会话 24h、头像上传、个人资料 |
| 1:1 通话 | 按编号/好友呼叫、多终端同时振铃、首个接听者获会话、静音、开关摄像头、通话录音 |
| 多人会议 | 会议号入会、预定会议、会议密码、P2P Mesh（≤6 人）与 SFU（mediasoup）双模式 |
| 会议协作 | 白板、屏幕共享、文件传输、会议内聊天、成员列表、宫格/演讲布局、全屏、悬浮窗 |
| 聊天 | 好友私聊、群聊、未读数、已读水位、图片/文件、聊天记录导出、系统消息 |
| 通讯录 | 好友申请/同意/拉黑、备注与备注资料、分组、按手机号/邮箱/姓名搜索 |
| 聊聊 | 朋友圈式动态：发图文、点赞、评论，仅好友可见 |
| 记录 | 通话/会议录音录像落库、在线回放、下载、按对象搜索、分页 |
| 桌面端 | Electron 壳：复用 Web UI，会议可弹出系统级置顶悬浮窗（含静音/关摄像头/离开） |
| 响应式 | 桌面三栏、手机全屏通话层与浮动按钮（5 秒无操作自动隐藏） |

技术栈：原生 Node.js HTTP + `ws` 信令 + WebRTC + `mediasoup`/`mediasoup-client`（SFU）+ `better-sqlite3`/`mysql2` + `nodemailer` + Electron。

---

## 在线体验

不想自己部署？直接用公开演示环境体验完整功能（浏览器打开即可，无需安装）：

| 项目 | 内容 |
| --- | --- |
| 地址 | **<https://trimdata.cn:2006>** |
| 体验账号 A | **19900000001**（邮箱 `demo@trimdata.cn`） |
| 体验账号 B | **19900000002**（邮箱 `demo2@trimdata.cn`） |
| 密码 | **Jinglei@2026**（两个账号通用） |

登录后可以体验私聊、群聊、通讯录、朋友圈、1:1 音视频呼叫与多人会议等全部功能。**测试通话/会议请用两个浏览器窗口（或浏览器 + 手机 App）分别登录账号 A 和账号 B**——两账号已互为好友，可互相发起语音/视频呼叫与加入同一会议。首次使用请在浏览器里允许麦克风与摄像头权限。

> 这两个是共享的演示账号，数据可能被其他体验者改动；请勿在其中存放私人信息。管理员账号仅用于系统维护，日常体验与开发测试请勿使用。想完整掌控数据请按下面的步骤本地部署。

---

## 快速开始（3 分钟）

环境要求：**Node.js 20+（推荐 22）**。`mediasoup` 的传递依赖声明了 Node ≥ 22，用 20 时 `npm install` 会有 engine 告警，功能正常。

```bash
git clone <your-repo-url> jinglei-chat
cd jinglei-chat
npm install

cp .env.example .env      # 已给出一套可直接运行的默认值
npm run setup             # 建库 + 创建管理员 + 写入演示数据
npm run dev               # 开发模式：页面直接显示邮箱验证码
```

打开 <http://localhost:3000>，用演示账号登录：

| 账号 | 密码 | 说明 |
| --- | --- | --- |
| `13800000001` | `Demo@123456` | 演示用户甲 |
| `13800000002` | `Demo@123456` | 演示用户乙 |
| 示例会议号 | `DEMO01` | 有效期 1 小时 |

管理员账号在 `npm run setup` 时创建，初始密码只在控制台打印一次（`SEED_*` 可自定义）。

> `npm run dev` 会设置 `DEMO_SHOW_CODE=1`，注册/找回密码的验证码直接显示在页面上，无需配置邮箱。
> 想用接近生产的方式启动：`npm start`（启用 SFU，多人会议走服务端转发）。
>
> 两种模式取验证码的方式不同：
> - `npm run dev`：验证码回传前端并显示在页面上，**不会发信，也不会写收件箱文件**。
> - `npm start`：不显示验证码，改写入 `data/mail-outbox.log` 并打印到控制台，`tail -f data/mail-outbox.log` 即可取到。

### 桌面端

```bash
npm run desktop
```

- **默认加载公开体验环境 `https://trimdata.cn:2006`**（与移动端默认地址一致，无需本地起服务）。
- **服务器地址可设置**：登录页底部「服务器设置」可展开，填地址后点「切换」（有「线上体验环境 / 本机服务」快捷按钮）；地址保存在本机 `%APPDATA%/Electron/jinglei-server.json`，下次启动自动使用。连接不上时会自动弹出本地设置页，不会出现"连不上又改不了"的死锁。
- 本地开发：在登录页切到 `http://127.0.0.1:3000`，服务未启动时会自动拉起；或用环境变量 `JINGLEI_CHAT_URL=http://127.0.0.1:3000 npm run desktop` 临时指定（优先级最高，不写入配置）。`JINGLEI_CHAT_NO_SPAWN=1` 禁止自动拉起。
- 会议中点工具栏「悬浮窗」即可弹出置顶小窗，可拖动、可静音/关摄像头/离开。
- 国内网络如果 `npm install` 卡在 Electron 下载：

  ```bash
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install electron
  ```

### 移动端（React Native）

Android 客户端已与 Web 端功能对齐：登录/注册/找回密码、私聊与会议群聊（文字/图片/文件/表情/分页/灯箱）、通讯录与好友申请、1:1 语音/视频通话、多人会议（Mesh + SFU）、白板、文件传输、会议录音、聊聊动态、个人资料、录音录像播放/下载、聊天导出与主题切换。默认连接公开体验环境 `https://trimdata.cn:2006`，可在登录页「服务器设置」里切换地址。

```bash
cd mobile
npm install
npm run android
# 打 release 包：mobile/android/app/build/outputs/apk/release/app-release.apk
```

构建依赖 JDK 17（Gradle toolchain）与 JDK 21（主 JDK），Android SDK 需包含 platform-tools 与对应 API。真机首次安装需要允许 USB 调试，并在系统弹窗中授予摄像头与麦克风权限。

### 移动端（Capacitor 壳）

`capacitor/` 提供直接加载线上 Web 端的安卓壳，Web 功能与浏览器 100% 一致，同时补齐原生能力：

- 摄像头 / 麦克风 / 通知权限由安卓系统弹窗授权（WebRTC 走原生 WebView 权限回调）。
- 新消息与来电使用安卓系统通知通道，退到后台或锁屏仍可见；点击通知回到应用。
- 小程序式本地缓存：聊天记录写 IndexedDB，图片/附件缓存到本地；安卓端额外写入 `Documents/JingleiChat`，设置页可查看占用与一键清理。
- 原生分享、震动反馈、网络状态、设备信息等通过 Capacitor 插件桥接，浏览器环境自动降级不影响功能。

```bash
cd capacitor
npm install
npx cap sync android
cd android && ./gradlew assembleDebug
# APK：capacitor/android/app/build/outputs/apk/debug/app-debug.apk
```

默认加载 `https://trimdata.cn:2006`；包名 `com.jinglei.chat.web`，可与 RN 版并存。

---

## 配置

所有配置走环境变量或 `.env`（`.env` 不会入库）。完整列表与注释见 [`.env.example`](.env.example)，常用项：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `APP_NAME` | `静雷聊天` | 页面标题/登录页/通知里的应用名 |
| `DATA_DIR` | `./data` | SQLite、头像、录音、本地收件箱所在目录 |
| `NODE_ENV` | `development` | `production` 会强制关闭演示模式与本地收件箱，并给 Cookie 加 `Secure` |
| `ENABLE_SFU` | `0` | 是否启用 mediasoup（多人会议 SFU 模式） |
| `SFU_ANNOUNCED_IP` | `127.0.0.1` | SFU 对外公告地址，公网部署填域名或公网 IP |
| `STUN_URL` / `TURN_URL` | 公共 STUN | 逗号分隔；TURN 用于跨网兜底 |
| `SESSION_SECRET` | 空 | 留空则每次启动随机（重启后旧会话失效），生产建议固定 |
| `SEED_PHONE` / `SEED_EMAIL` / `SEED_NAME` / `SEED_PASSWORD` | 示例值 | 首次启动创建的管理员；密码留空则随机生成并打印一次 |
| `SYSTEM_PHONE` / `SYSTEM_EMAIL` / `SYSTEM_NAME` / `SYSTEM_PASSWORD` | 示例值 | 系统消息账号（禁止登录），密码留空则随机 |
| `SMTP_*` | 空 | 注册/找回密码发信；留空时开发环境写入 `DATA_DIR/mail-outbox.log` |
| `ALLOW_SIGNUP` | `1` | `0` 关闭注册 |
| `MYSQL_HOST` 等 | 空 | 填写后切换到 MySQL（见下文） |

### 数据库：SQLite ↔ MySQL

- **默认 SQLite**：`DATA_DIR/jinglei-chat.db`，启动自动建表，零依赖。
- **切换 MySQL**：在 `.env` 里填 `MYSQL_HOST/MYSQL_PORT/MYSQL_USER/MYSQL_PASSWORD/MYSQL_DATABASE` 后重启即可。
  - 启动时自动建表、补列；
  - MySQL 为空且本地存在 SQLite 存量库时，会自动迁移一次；
  - 运行期所有读写直接走 MySQL，**不再保留 SQLite 内存镜像或写穿队列**；两者严格二选一。
- 本地想用 MySQL 容器：`docker compose --profile mysql up -d`，并把 `MYSQL_HOST` 设为 `mysql`。

> 迁移/备份：SQLite 直接拷贝 `DATA_DIR` 即可；MySQL 用 `mysqldump`。切换前建议先备份。

---

## 测试

```bash
npm test              # 标准回归：信令/配置/数据层/鉴权/邮件/聊天/集成/端到端/SFU
npm run test:desktop  # Electron 桌面端冒烟：登录 → 入会 → 悬浮窗
npm run test:desktop:server  # 桌面端服务器地址可设置：桥接/预设/IPC 切换/配置持久化
npm run test:unit     # 只跑纯单元测试
npm run test:integration  # 集成测试
npm run test:e2e      # 浏览器端到端（本地起服务 + 真实 Chrome；headless，仅作开发自测）
npm run test:deployed # 部署环境验证（需 DEPLOY_URL）
npm run test:real-ui  # 本机真实 UI（真实 Chrome 点击 + 截图 + 文件落地）
```

> 注意：按项目行为准则，本地 `npm test` 与 headless/E2E 只算**开发自测信号**，不能作为验收依据。
> 功能完成的判定以部署环境真机双端（PC 浏览器 + 手机浏览器）真实点击证据为准，见 `AGENTS.md` 测试准则。

部署到服务器后的真机验收脚本在 `test/acceptance/`，需要 SSH 与 MySQL 访问权限（用于读取测试验证码与断言会议状态）：

```bash
DEPLOY_URL=https://your-host \
DEPLOY_SSH_HOST=root@your-server \
DEPLOY_MYSQL_PWD=*** \
node test/acceptance/13-meeting-lifecycle.js
```

---

## 部署（Docker + nginx）

```bash
cp .env.example .env      # 生产至少改：NODE_ENV=production、SFU_ANNOUNCED_IP、SEED_*、SESSION_SECRET、SMTP_*
docker compose build
docker compose up -d
```

> 国内网络建议带三个构建参数（不传也能构建，只是会慢很多）：
> ```bash
> docker compose build \
>   --build-arg APT_MIRROR=mirrors.aliyun.com \
>   --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
>   --build-arg BUILD_JOBS=2
> ```
> - `NPM_REGISTRY`：npm 源，直连 `registry.npmjs.org` 在部分网络下会卡死。
> - `APT_MIRROR`：Debian 源，用于装编译工具链。
> - `BUILD_JOBS`：C++ 编译并发（默认 2）。`mediasoup` 和 `better-sqlite3` 编译吃内存，2C/4G 机器给 1，否则可能被 OOM kill。
>
> 首次构建会编译 `mediasoup` worker：它会用 meson wrap 从 GitHub 拉 openssl / libsrtp / libwebrtc 等子项目（几十 MB）。这一步的下载速度取决于出网带宽，慢的话可能要二三十分钟，属于正常现象。

- 容器内 `3000`，宿主机映射 `127.0.0.1:3006`；由 nginx 终结 TLS 并反代。
- 需要跨网通话时启用 `coturn` 服务，并把 `40000-40030/udp` 映射到公网（参见 `docker-compose.yml` 注释）。
- HTTPS 必须：浏览器只允许在 `https://` 或 `localhost` 下使用麦克风/摄像头。
- 反向代理需要透传 WebSocket：`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`。

---

## 目录结构

按职责分层，不按模块名平铺：

```
server.js              HTTP/WS/SFU 启动编排（TLS 由 nginx 终结，见「部署」）
lib/                   服务端核心
  config.js origins.js model-config.js     配置/白名单
  db.js driver.js schema-mysql.js          数据层（SQLite/MySQL 二选一）
  signaling.js sfu.js                      信令与 SFU
  services/            HTTP 业务：auth/chat/duty/openapi/mail/api
  agent/               智能体：编排/记忆/工具/审批/MCP/RAG/ASR/TTS
integrations/          外部集成层（独立部署的对接服务）
  mcp/                 MCP Server（streamable-http + stdio，独立 pm2）
public/                浏览器前端（无构建步骤的原生 JS）
  index.html app.js chat.js settings.js    主界面与 IM
  core/                shell/navigation/meeting/voice-client/form-host/util
  *.html               独立管理页：agent/flow/knowledge/model/user-admin、openapi、duty、widget
  vendor/              第三方库（mediasoup-client）
desktop/               Electron 置顶悬浮窗
capacitor/             Capacitor 壳（主力手机端，加载线上 Web，同源复用全部功能）
mobile/                React Native 原生客户端（早期方案，完整媒体栈）
scripts/               dev 开发 / diag 诊断 / ops 运维
test/                  unit / integration / e2e / acceptance / desktop / manual / artifacts
docs/
  HANDBOOK.md          工程手册（唯一权威文档，含系统设计/子系统/工程实践/专项问题记录）
  agent-architecture.svg  智能体架构图
```

HTTPS 走正式证书 `https://trimdata.cn:2006/`，由 nginx 终结，项目内不保留自签名证书。
完整设计、目录职责、各子系统原理与前因后果，见 [`docs/HANDBOOK.md`](docs/HANDBOOK.md)。`AGENTS.md` 是给 AI Agent 的开发约定（不入库），项目行为准则以其中「测试」章节为准。

---

## 安全与隐私默认值

- 仓库内**不含**真实手机号、邮箱、SMTP 授权码、数据库口令；示例值统一为 `example.com` / `138000000xx`。
- `.env`、`data/`、数据库文件、测试截图、本地 AI 记忆目录均已加入 `.gitignore`。
- 会话 Cookie：`HttpOnly` + `SameSite=Lax`，生产加 `Secure`；会话 token 32 字节随机、24 小时过期。
- 密码 `bcrypt`（cost 10）存储；验证码 6 位、5 分钟有效、5 次尝试上限、60 秒发送间隔。
- 上传：图片按魔数校验，录制文件 100MB 上限；文件名服务端生成，读取做归属校验，无目录穿越。
- 写请求校验 `Origin` 同源；HTML 响应带 CSP / `X-Frame-Options` / `nosniff`。
- 登录失败 8 次锁定 5 分钟；同一邮箱 1 小时最多 12 封验证码。

发现安全问题请私下联系维护者，不要直接开公开 issue。

---

## 已知限制

- 单进程部署：在线状态与限流计数在内存中，多实例需要外置状态（Redis）。
- Mesh 模式适合小房间（≤6 人）；更多成员请用 SFU。
- 录音录像为浏览器端 `MediaRecorder` 产物（webm/mp4），Safari 兼容性有限。
- 邮件未配置 SMTP 时，生产环境会拒绝发送验证码（防止验证码进日志）。

## License

[MIT](LICENSE)
