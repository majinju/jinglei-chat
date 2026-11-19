# P1 实施计划：基础工程（配置外置 + SQLite 数据层 + 种子账号）

> 目标：为 P2 权限、P3 聊天准备好**可注入的配置层**与**幂等的数据层**，同时保持现有运行时行为零变化。
> 依据：`DESIGN.md` 3.1（后端分层）、6（数据模型）、9.3（环境变量）、10（P1 路线）。
> 方法：每个任务 RED（先写失败测试）→ GREEN（最小实现）→ 评审 → 提交。
>
> **验收边界（遵循 DESIGN.md 8.0 行为准则）**：本地 `npm test` 绿灯仅为**开发自测信号**，不是验收。
> P1 是纯后端基础设施，没有浏览器可观测行为，无法单独完成"部署真机验收"；其正确性由
> ①完整的本地单测 ②随 P2 上线后在部署环境 `https://example.com:2006` 上的真实浏览器端到端流程
> 共同判定。P1 报告必须如实标注这一边界，不得宣称"P1 已通过真机验收"。

---

## 任务 1：依赖选型与配置模块 `lib/config.js`

- **文件路径**：`package.json`、`package-lock.json`、`lib/config.js`（新）、`test/config.test.js`（新）
- **选型决策**：
  - SQLite 驱动 **better-sqlite3**（Docker builder 已有 `python3/make/g++` 工具链；同步 API 简单可靠，性能优于异步驱动）；
  - 密码哈希 **bcryptjs**（纯 JS，避免原生编译叠加；API 与 bcrypt 兼容，cost ≥ 10）；
  - `.env` 解析**零依赖自实现**（不引入 dotenv），真实环境变量优先级高于 `.env` 文件。
- **要做的**：
  1. `npm install better-sqlite3 bcryptjs` 写入 dependencies；
  2. `lib/config.js` 导出 `loadConfig(env = process.env, options = {})`，返回分组配置对象：
     - `server`：`port`、`nodeEnv`、`assetVersion` 相关；
     - `sfu`：`enable`、`announcedIp`、`rtcMinPort`、`rtcMaxPort`；
     - `ice`：`stunUrls`（逗号分隔数组）、`turn`（urls/username/credential）；
     - `timeouts`：`sleep/retire/lost`；
     - `tls`：`key/cert`；
     - `auth`：`sessionSecret`、`seed.{phone,email,name,password}`；
     - `mail`：`host/port/secure/user/pass/from`；
     - `data`：`dir`；
     - `demo`：`showCode`（`NODE_ENV=production` 时强制 `false` 并打印醒目告警）。
  3. 所有现有默认值与 `server.js` 历史逻辑**逐字一致**（如 STUN 默认 `stun:stun.miwifi.com:3478,stun:stun.l.google.com:19302`、超时 90_000/300_000/30_000、端口 3000）；
  4. 单测覆盖：默认值、环境变量覆盖、`.env` 文件加载与优先级、逗号拆分、演示模式生产强制关闭。
- **验证（RED→GREEN）**：先写 `test/config.test.js` 断言期望结构 → 运行见红 → 实现见绿。

## 任务 2：`server.js` 接入 config（行为保持）

- **文件路径**：`server.js`
- **要做的**：
  1. 顶部引入 `loadConfig()`，在 `createApp()` 内解析一次并注入；
  2. `buildIceServers()`、SFU 开关/公告 IP/端口、超时、TLS 证书路径、监听端口、`printAddresses()` 协议判断全部改读 config；
  3. **不改任何协议、UI、响应结构**；默认值不变，现有 49 项测试行为不变。
- **验证**：`npm test` 全量无回归（属**本地自测**）；`node -c server.js` 语法通过。

## 任务 3：SQLite 数据层 `lib/db.js`

- **文件路径**：`lib/db.js`（新）、`test/db.test.js`（新）
- **要做的**：
  1. `createDb({ dataDir, driver })`：连接 `path.join(dataDir, 'webth.db')`，开启 WAL、外键约束；允许注入内存库（`:memory:`）便于测试；
  2. `migrate(db)`：幂等执行 `DESIGN.md` 第 6 节全部 DDL —— `users`、`email_codes`、`sessions`、`conversations`、`messages`、`friendships`、`contact_groups`，以及 `messages(conv_id,seq)`、`messages(conv_id,client_mid)`、`email_codes(expires_at)`、`conversations(user_a,user_b)` 索引；
  3. `seedAdmin(db, { phone, email, name, password })`：
     - 若手机号或邮箱已存在则跳过（幂等）；
     - `password` 未提供时用 `crypto.randomInt` 生成强密码（每类字符至少一个，≥16 位），bcryptjs cost 10 哈希后入库；
     - **明文仅通过返回值交给调用方打印一次**，不落库、不写日志、不进 `.env`；
  4. `closeDb(db)`。
- **验证（RED→GREEN）**：单测覆盖 —— 迁移连续执行两次不报错且表/索引齐全；种子账号可建、bcrypt 可校验、明文≠哈希、重复 seed 不重复插入、自定义密码可用。

## 任务 4：环境模板与容器适配

- **文件路径**：`.env.example`（新）、`.gitignore`、`package.json`、`Dockerfile`、`docker-compose.yml`
- **要做的**：
  1. `.env.example` 全量模板：QQ SMTP 默认（`smtp.qq.com` / 465 / secure=true）、`SEED_PHONE=13800000000`、`SEED_EMAIL=admin@example.com`、`SEED_NAME=管理员`、`SEED_PASSWORD=`（空，由脚本生成）、`SESSION_SECRET=`、`DATA_DIR=/data`、`DEMO_SHOW_CODE=false`，并逐行中文注释；密钥字段仅留空占位；
  2. `.gitignore` 增加 `.env`、`.env.local`、`data/`、`test-artifacts/`；
  3. `docker-compose.yml` 增加 `DATA_DIR=/data` 与具名卷 `webth-data:/data` 持久化数据库；SFU UDP 端口与 nginx 透传保持不变；
  4. `Dockerfile` 确认 `lib/` 已整体 COPY（config/db 自动包含），新依赖随 `package.json` 进入 builder 安装；无需改动媒体端口暴露；
  5. `package.json` 增加 `db:init` 脚本（调用 `lib/db.js` 的 CLI 入口打印种子强密码一次）与 `test:p1`（config+db 单测）。
- **验证**：`node -c` 全通过；`npm test` 无回归；`.env.example` 不含任何真实密钥。

## 任务 5：工作日志与阶段评审

- **文件路径**：`.workbuddy/memory/2026-11-19.md`
- **要做的**：记录 P1 选型（better-sqlite3 / bcryptjs / 零依赖 .env）、改动清单、本地测试结果，并**明确标注真机验收边界**（随 P2 上线在部署环境验证）。
- **验证**：日志已追加；`git status` 仅含预期文件。

---

## P1 完成标准

- [ ] `lib/config.js` 与 `lib/db.js` 单测全绿，默认值与历史行为一致；
- [ ] 迁移幂等、7 张表与索引齐全、种子管理员可建且强密码仅显示一次；
- [ ] `server.js` 已用 config，`npm test` 全量无回归；
- [ ] `.env.example` / `.gitignore` / Docker 卷就位，无任何明文密钥入库；
- [ ] 两段式评审（规格符合度 + 代码质量）通过并单独提交；
- [ ] **报告注明**：以上均为本地自测；P1 的最终验证随 P2 在服务器部署后由真实浏览器端到端流程完成（遵循 8.0 行为准则）。
