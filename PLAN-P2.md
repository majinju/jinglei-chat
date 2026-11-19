# P2 实施计划：权限系统（注册 / 登录 / 会话 / 门禁）

> 目标：开放邮箱验证码自助注册 + 手机号/邮箱双账号密码登录 + 会话鉴权门禁，全部功能以部署真机浏览器结果为准（DESIGN.md 8.0）。
> 依据：DESIGN.md 4.1 / 5.2 / 5.3 / 6 / 7；用户 2026-11-19 二次确认（决策 #9-#12）。
> 方法：TDD RED→GREEN；每任务最小实现；阶段末 push→服务器重建→真机验收。
>
> **凭据纪律**：`SMTP_PASS`（授权码）只在服务器 `.env` 填，AI 不接触明文、不写入任何入库文件/日志/测试；`.env.example` 仅空占位。

---

## 任务 1：扩展 db 数据层（验证码/会话/注册支撑）

- **文件路径**：`lib/db.js`、`test/db.test.js`
- **要做**：在已幂等迁移的表上补充 P2 所需查询封装：
  1. `createUser(db, {phone,email,name,passwordHash})` —— 唯一约束冲突时抛可识别错误；
  2. `findUserByAccount(db, account)` —— account 可为手机号或邮箱；
  3. `findUserById(db, id)`；
  4. `saveEmailCode(db, email, code, expiresAt)` / `verifyEmailCode(db, email, code)` —— 含 5 分钟过期、错误尝试上限 5 次、60s 发送间隔；
  5. `createSession(db, userId, token, expiresAt)` / `findSession(db, token)` / `deleteSession(db, token)`。
- **验证**：RED→GREEN 单测覆盖创建/查询/验证码正确/错误/过期/超限/会话 CRUD。

## 任务 2：邮件服务 `lib/services/mail.js`

- **文件路径**：`lib/services/mail.js`（新）、`test/mail.test.js`（新）
- **要做**：
  1. 用 `nodemailer`（新增依赖）封装 `createMailer(config.mail)`，`sendCode(to, code)` 走腾讯企业邮 `smtp.exmail.qq.com:465`；
  2. 支持 `DEMO_SHOW_CODE`：演示模式下不真正发信（或发信失败降级），单测用注入的 `transport` 假实现断言收件人/正文含 6 位码；
  3. 发信失败返回明确错误，便于上层提示。
- **验证**：假 transport 单测（不发真实邮件）；真实发信留到真机阶段验证。

## 任务 3：auth 服务 `lib/services/auth.js`

- **文件路径**：`lib/services/auth.js`（新）、`test/auth.test.js`（新）
- **要做**：
  1. `register({phone,email,name,password,code})` —— 校验验证码 → 唯一性 → bcrypt 哈希 → 建号 → 返回 user（不含哈希）；
  2. `login({account,password})` —— account 为手机或邮箱，bcrypt 校验，返回 user；
  3. `sendCode(email)` —— 生成 6 位码、60s 间隔、写库、发信；
  4. `issueSession(userId)` / `resolveSession(token)` / `revokeSession(token)` —— 32 字节随机 token、24h 过期；
  5. 统一错误类型 `AuthError`（含 code：BAD_CODE / TOO_MANY / EXPIRED / DUP / BAD_CREDENTIALS 等）。
- **验证**：RED→GREEN 覆盖注册成功/验证码错误/重复账号/登录成功(手机+邮箱两种)/密码错误/会话签发与解析/过期。

## 任务 4：HTTP API + WS 握手鉴权接入 server.js

- **文件路径**：`server.js`、`test/auth-http.test.js`（新）
- **要做**：
  1. 在 `serveStatic` 之前插入 API 路由（保持现有静态资源行为）：
     - `POST /api/auth/send-code` `{email}` → 发验证码（演示模式在响应里返回 `devCode` 仅当 `DEMO_SHOW_CODE=true`）；
     - `POST /api/auth/register` `{phone,email,name,password,code}` → 建号 + `Set-Cookie: session=<token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`；
     - `POST /api/auth/login` `{account,password}` → 同上签发会话；
     - `POST /api/auth/logout` → 删会话 + 清 Cookie；
     - `GET  /api/me` → 当前用户或 401；
     - `GET  /api/config` → 白名单：`{demoShowCode, allowSignup:true, ...非敏感项}`，**绝不含 SMTP 凭据**；
  2. WS 握手（`server.on('upgrade')`）：解析 Cookie 中的 session token，无效则拒绝升级（401）；把解析出的 `userId` 挂到 ws 上供信令使用；现有测试直连 WS 的行为通过"开发环境/无 auth 模式"兼容（见任务 4 验证）；
  3. Cookie 解析零依赖实现。
- **兼容性**：现有 49 项测试通过 WS 直连，需保证未启用鉴权（如 test 环境 `AUTH_ENABLED=0` 或无 cookie 的本地测试）时行为不变；生产默认 `AUTH_ENABLED=1`。用 config 增加 `auth.enabled` 开关，默认随 `NODE_ENV`（production 开、其他关），测试环境显式关闭。
- **验证**：HTTP 集成测试覆盖注册→登录→me→logout 全链路、401 门禁、演示码接口；全量 npm test 无回归。

## 任务 5：前端登录/注册页 + 门禁

- **文件路径**：`public/auth.js`（新）、`public/index.html`、`public/styles.css`、`public/app.js`
- **要做**：
  1. `public/auth.js` 提供登录/注册表单渲染与 API 调用（fetch 带 credentials），复用现有视觉风格；
  2. `index.html` 增加登录/注册容器（默认隐藏），保留原主界面结构；
  3. `app.js` 启动时先 `GET /api/me`：
     - 401 → 显示登录页，阻断主功能初始化；
     - 200 → 正常初始化 `window.__voiceClient`（门面不变）；
  4. 演示模式：`/api/config` 返回 `demoShowCode` 时，页面显示验证码输入框旁的开发码提示；
  5. 登录/注册成功后 reload 进入主界面；登出入口（右上角）。
- **验证**：真实 UI 测试 `test/auth-ui.test.js` —— 浏览器打开 → 未登录见登录页 → 注册流程 → 登录 → 主界面 → 刷新保持登录 → 登出回登录页。

## 任务 6：部署 + 真机验收（唯一判定依据）

- **文件路径**：服务器 `/data/webth/.env`（本地不落地明文）
- **要做**：
  1. 本地全量测试 GREEN → `git push origin main`；
  2. SSH 服务器：`git pull` → 配置 `.env`（`SMTP_HOST=smtp.exmail.qq.com` / `PORT=465` / `SMTP_USER`、`SMTP_PASS`、`SMTP_FROM=no-reply@example.com`、`SEED_PASSWORD`、`SESSION_SECRET`、`DEMO_SHOW_CODE=false`、`AUTH_ENABLED=1`）→ `docker compose build && up -d --force-recreate`；
  3. 真机浏览器（playwright chromium，走 `https://example.com:2006`）：注册（收真实邮件验证码）→ 登录（手机 + 邮箱两种）→ 主界面 → 未登录访问被拦截 → 错误密码被拒；
  4. **只有真机全绿才算 P2 完成**；失败则回到对应任务修复重测。
- **验证**：真机测试脚本 + 截图证据；工作日志记录真机结果。

---

## P2 完成标准
- [ ] 全部 auth 单测 + HTTP 集成测试 GREEN，全量 npm test 无回归；
- [ ] 前端登录/注册/门禁真实 UI 测试 GREEN；
- [ ] 部署服务器成功，浏览器真机完成注册/收信/登录/拦截全流程；
- [ ] 两段式评审通过并单独提交；
- [ ] **验收结论注明证据来自部署真机**（DESIGN.md 8.0），未真机通过不得宣称完成。
