# jinglei-chat MCP Server 安装与使用

把本系统的收发消息、图片/附件、通讯录、群聊、人工审批等能力暴露给 WorkBuddy，以某个真实用户身份在 WorkBuddy 里聊天。

## 一、新用户安装（3 步）

### 1. 启动本地 HTTP 服务

MCP 服务是**本机进程**，必须先启动，WorkBuddy 才能连上：

```bash
cd F:/workspace/webth
npm run mcp:http          # 默认监听 127.0.0.1:3007
```

看到 `[jinglei-mcp] Streamable HTTP 已启动：http://127.0.0.1:3007/mcp` 即可。

- 需要开机自启时，把这条命令做成计划任务 / 开机启动项；
- 换端口：设置环境变量 `JINGLEI_MCP_PORT`；
- -terminal 关掉服务就停，WorkBuddy 里工具会全部不可用。

### 2. 在 WorkBuddy 注册连接器

入口：左侧「专家·技能·连接器」→「连接器」→右上角「自定义连接器」→「配置 MCP / 新增 MCP」，把下面这段合并进 `~/.workbuddy/mcp.json` 的 `mcpServers`（不要覆盖已有条目，比如 mqtt）：

```json
{
  "mcpServers": {
    "jinglei-chat": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:3007/mcp"
    }
  }
}
```

**关键格式要求**（WorkBuddy 5.x 实测）：

| 项 | 正确 | 错误（会被静默跳过） |
|---|---|---|
| 传输类型 | `"type": "streamable-http"` | `streamableHttp`、`streamable_http`、`http` |
| 允许字段 | 仅 `type` / `url` / `headers` | 额外写 `timeout`、`description` 会导致整个条目被忽略 |
| URL | 以 `/mcp` 结尾的 HTTP 地址 | 只写到 `http://127.0.0.1:3007` |

保存后回到 MCP 列表，找到 `jinglei-chat`，点「信任」启用；状态圆点变绿即连接成功。若列表里没出现，说明格式写错或 WorkBuddy 没重载——完全退出 WorkBuddy 再打开一次。

### 3. 浏览器弹窗登录

在 WorkBuddy 对话里说「连接 Jinglei Chat / 登录」，模型会调用：

1. `jinglei_auth_start()` → 返回 `authUrl`（如 `http://127.0.0.1:3007/auth?state=...`）
2. 用浏览器打开该 URL，输入聊天系统的手机号/邮箱和密码，点「登录并授权」
3. 回到 WorkBuddy 说「登录完成」，模型调用 `jinglei_auth_wait(state)` 领取身份

密码只在认证页提交给本服务并转发到聊天服务器，**不进入模型上下文、不写盘、不回显**。登录成功后只把会话 token 存到本地 `~/.jinglei-mcp-session.json`（权限 0600，可用 `JINGLEI_SESSION_FILE` 改路径），服务端会话失效时自动清理。

认证页是**通用 OAuth 式授权页**，不写死 WorkBuddy——Trae、Cursor 或任意 MCP 客户端打开同一个 `authUrl` 都能用，文案只提示“返回你的 AI 客户端”。state 5 分钟有效；`jinglei_auth_wait(state)` 可重复调用，返回同样的已认证结果，不会因重试被误判为“登录态失效”。登录回调会**立刻注入所有已创建的 MCP 会话**，因此认证后每个操作自动复用身份，不需要每个工具重新登录。

也可用 `jinglei_login(account, password)` 直接登录（密码仍不回显），或预先设置 `JINGLEI_SESSION` / `JINGLEI_ACCOUNT` + `JINGLEI_PASSWORD` 环境变量自动登录。

登录后可直接说：「给张三发一条消息：晚上见」「发张图片给李四」「查一下我的好友列表」「列出待我确认的操作」。

## 二、正式环境部署（trimdata.cn:2006）

已部署在 `https://trimdata.cn:2006/jinglei-mcp/`，由 nginx 反代到服务器本机 `127.0.0.1:3007`。任何 MCP 客户端（WorkBuddy / Trae / Cursor 等）用同一份配置即可：

```json
{
  "mcpServers": {
    "jinglei-chat": {
      "type": "streamable-http",
      "url": "https://trimdata.cn:2006/jinglei-mcp/mcp"
    }
  }
}
```

服务端部署命令（代码已 pull 到 `/data/webth`）：

```bash
cd /data/webth
pm2 start mcp/ecosystem.config.js --env production   # 或 pm2 restart jinglei-mcp
pm2 save
curl -k https://trimdata.cn:2006/jinglei-mcp/healthz # {"ok":true,...}
```

- `mcp/ecosystem.config.js` 固定回环监听、`JINGLEI_BASE_URL=http://127.0.0.1:3006`（容器内主服务）、对外地址 `JINGLEI_MCP_PUBLIC_URL=https://trimdata.cn:2006/jinglei-mcp`。
- 认证页里的回调地址会跟随这个对外前缀，避免提交到主站 404。
- 会话 token 落在服务器 `/data/webth/.mcp-session.json`（不在仓库内），一次认证后新会话自动复用。

## 三、常见问题

**Q：浏览器访问 `http://127.0.0.1:3007/mcp` 空白 / 405？**
正常。Streamable HTTP 的 `/mcp` 只接受 POST（JSON-RPC），浏览器地址栏是 GET，会返回 405。健康检查请访问 `/healthz`，应返回 `{"ok":true,...}`。

**Q：WorkBuddy 连接器列表里没有 jinglei-chat？**
按顺序排查：
1. `npm run mcp:http` 是否已启动（`curl http://127.0.0.1:3007/healthz` 有响应）；
2. `mcp.json` 的 `type` 是否严格为 `streamable-http`、是否只有 `type/url/headers` 三个字段；
3. 改完配置是否完全退出并重启了 WorkBuddy；
4. 列表里是否点过「信任」。

**Q：工具能列出来，但调用报未认证？**
先调用 `jinglei_auth_status`：它会校验服务端会话是否有效、并从本地 token 文件恢复身份。如果确实失效，再走第 3 步浏览器登录一次即可，后续工具自动复用，不必每次登录。若刚认证完就报未认证，说明 MCP HTTP 服务不是本次修复后的版本，重启 `npm run mcp:http`。

**Q：远程机器/局域网访问？**
设置 `JINGLEI_MCP_HOST=0.0.0.0` 和 `JINGLEI_MCP_PUBLIC_URL=http://<你的IP>:3007`，并把 mcp.json 的 url 换成对应地址；注意这是明文 HTTP，仅限可信网络使用。

## 四、可用工具

在线登录、登录状态、会话列表、历史消息、发文本/图片/附件、通讯录、搜索、群聊创建/列表/发消息、待审批列表、审批确认。完整清单见 `mcp/server.js` 的 `TOOLS` 常量，或在 WorkBuddy 里调用 `tools/list` 查看。
