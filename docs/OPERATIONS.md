# 部署与运维规范

本文件只写**通用规范**；具体服务器地址、账号与口令属于私有信息，不进开源分支。

## 1. 配置与启动

- 所有敏感配置来自 `.env`（模板 `.env.example`），文件权限建议 `600`，绝不入库。
- 本地/测试：`npm run dev`（演示验证码可见）；生产：`docker compose up -d --build`。
- 健康检查：`GET /` 返回 200；`GET /api/me` 未登录返回 401（不是 404/500）。
- HTTPS 为必需条件（麦克风/摄像头 API 要求安全上下文）；反向代理必须透传 WebSocket Upgrade。
- `FRAME_ANCESTORS` 只填确实需要 iframe 嵌入本平台的父窗口 origin（空格/逗号分隔）。
  集成方也可在签票时传 `parentOrigin`，票据级绑定与全局白名单等价；两者都不填时跨源
  `postMessage` 命令一律拒绝。

## 2. 测试与 CI

- 唯一 CI 入口：`scripts/ops/ci.sh`（安装依赖 → 语法检查 → `npm test`）。
- `.gitea/workflows/ci.yml` 与 `.github/workflows/ci.yml` 都调用该脚本，避免两套流水线行为漂移。
- 本地快速自检：`SKIP_INSTALL=1 bash scripts/ops/ci.sh`。
- 测试目录分类与运行方式见 `test/README.md`；真机/部署验收脚本不进默认套件，需按需执行。
- 合并规范：功能开发在 `main`，测试通过后单向合并 `private`；`private` 不得反向覆盖 `main`。

## 3. 备份

`scripts/ops/backup.sh` 做三件事：容器内 `mysqldump` 逻辑备份、数据目录打包、生成
`MANIFEST.txt` + `SHA256SUMS`，并按 `RETENTION_DAYS`（默认 7 天）清理旧备份。

```bash
# 默认对应 docker-compose.yml
bash scripts/ops/backup.sh

# 生产：用实际环境覆盖（口令留在容器内，不出现在命令行）
ENV_FILE=/path/to/.env \
MYSQL_CONTAINER=<mysql容器名> \
MYSQL_DATABASE=<库名> \
BACKUP_DIR=/data/backups/jinglei-chat \
RETENTION_DAYS=14 \
bash scripts/ops/backup.sh
```

建议用 cron / systemd timer 每日执行，并保留至少一份**异地**副本。校验备份完整性：

```bash
cd /data/backups/jinglei-chat/<时间戳> && sha256sum -c SHA256SUMS
```

## 4. 恢复（务必先在预发演练）

1. 停止应用容器，避免恢复过程中继续写入。
2. 解开数据目录：`tar -xzf <备份>/data.tar.gz -C <目标父目录>`。
3. 恢复数据库：`docker exec -i <mysql容器> mysql -u root -p < <备份>/mysql.sql`
   （口令用交互输入或容器环境变量，不要写进 shell 历史）。
4. 启动应用，执行健康检查与一次登录/呼叫冒烟；确认数据一致后再恢复定时任务。

## 5. 常见排错

- WS 连不上：先查反向代理是否透传 `Upgrade`/`Connection`，再看 `/api/me` 是否 401。
- 跨站 iframe 无法呼叫：检查 HTTPS、CSP `frame-ancestors`、`parentOrigin`/`FRAME_ANCESTORS`
  是否与父页面真实 origin 完全一致（ scheme、主机名、端口都要一致）。
- 媒体单通：检查 `SFU_ANNOUNCED_IP`、TURN 配置与 UDP 端口映射。
