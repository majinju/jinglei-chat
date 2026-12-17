#!/usr/bin/env bash
# 生产备份：MySQL 逻辑备份 + 本地数据目录打包 + SHA256 + 保留期清理。
#
# 用法（默认值对应 docker-compose.yml）：
#   bash scripts/ops/backup.sh
# 生产服务器按实际环境覆盖：
#   ENV_FILE=/data/jinglei-chat/.env MYSQL_CONTAINER=mysql MYSQL_DATABASE=jllt \
#   BACKUP_DIR=/data/backups/jinglei-chat bash scripts/ops/backup.sh
#
# 口令始终留在容器内（mysqldump 读取容器环境变量），不写入命令行、日志或备份文件名。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

BACKUP_DIR="${BACKUP_DIR:-/data/backups/jinglei-chat}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
MYSQL_CONTAINER="${MYSQL_CONTAINER:-jinglei-chat-mysql}"
MYSQL_DATABASE="${MYSQL_DATABASE:-jinglei_chat}"
APP_DATA_DIR="${APP_DATA_DIR:-$ROOT/data}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$BACKUP_DIR/$STAMP"
mkdir -p "$DEST"

if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx "$MYSQL_CONTAINER"; then
  echo "==> 备份 MySQL 库 $MYSQL_DATABASE（容器 $MYSQL_CONTAINER）"
  docker exec "$MYSQL_CONTAINER" sh -c \
    'mysqldump -u root -p"${MYSQL_ROOT_PASSWORD:-}" --single-transaction --routines --events --databases "$MYSQL_DATABASE"' \
    > "$DEST/mysql.sql.tmp"
  mv "$DEST/mysql.sql.tmp" "$DEST/mysql.sql"
else
  echo "==> 容器 $MYSQL_CONTAINER 未运行，跳过 MySQL 备份（外部数据库请自行接入 mysqldump）" >&2
fi

if [[ -d "$APP_DATA_DIR" ]]; then
  echo "==> 备份数据目录 $APP_DATA_DIR"
  tar -czf "$DEST/data.tar.gz.tmp" -C "$(dirname "$APP_DATA_DIR")" "$(basename "$APP_DATA_DIR")"
  mv "$DEST/data.tar.gz.tmp" "$DEST/data.tar.gz"
fi

cat > "$DEST/MANIFEST.txt" <<EOF
created_at_utc: $STAMP
mysql_container: $MYSQL_CONTAINER
mysql_database: $MYSQL_DATABASE
app_data_dir: $APP_DATA_DIR
EOF
( cd "$BACKUP_DIR" && sha256sum "$STAMP"/* ) > "$DEST/SHA256SUMS"

echo "==> 清理超过 ${RETENTION_DAYS} 天的旧备份"
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -mtime "+$RETENTION_DAYS" -exec rm -rf {} +

echo "==> 完成：$DEST"
