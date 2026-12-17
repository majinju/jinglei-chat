#!/usr/bin/env bash
# ============================================================
# jinglei-chat 服务器部署脚本（唯一服务器端入口）— AGENTS §4.1 / §4.7
# 运行位置：生产服务器项目目录（/data/jinglei-chat），禁止另建脚本作为部署手段。
# 用法：bash deploy.sh <action> [参数]
#   oneclick            一键幂等部署（依赖未变：cp+commit；依赖变：先 build）
#   init                检查基础环境（docker/compose/.env/目录）
#   base                启动基础设施（coturn / 可选 mysql profile）
#   build               Dockerfile.overlay 重建镜像 jinglei-chat:local
#   pack / zip          打包源码为部署 tar（服务器本地）
#   upload / copy       从本地接收部署 tar（配合 deploy.ps1）
#   stage               解包 tar 到项目目录
#   port                校验 3006 / UDP 40000-40030 监听
#   app / deploy        代码 cp 进容器 + commit + compose force-recreate
#   start/stop/restart  运行控制（只操作本 compose 的服务）
#   status              容器状态 + 关键端口
#   logs [服务] [行]     查看日志（默认 jinglei-chat）
#   verify              关键端点验收，任一失败退出非零（§4.8）
#   acceptance          部署末尾真实环境测试（§2.5）：node --test test/acceptance/，
#                       地址/账号环境变量注入；宿主机无浏览器则显式 SKIP（门禁由
#                       本地 deploy.ps1 部署末尾执行，见 deploy.ps1 Invoke-Acceptance）
#   backup              当前镜像打 rollback tag（滚动保留 1 个）
#   bbqh [tag]          备份回滚（§4.7）：先 backup+backup-data 保留现场，再回滚指定 tag（默认 rollback）
#   restore <tag>       回滚到指定镜像 tag
#   prune [--duplicates] 删除悬空/无引用镜像（见下方策略，§4.5）
#   backup-data         调用 scripts/ops/backup.sh 做数据备份
#   clean / rmc / del / destroy  清理（按破坏性递增，destroy 需 YES 确认）
# 注意：本脚本只操作 jinglei-chat / coturn / 可选 mysql，不碰同宿主其它项目容器。
# ============================================================
set -euo pipefail

ROOT="${ROOT:-/data/jinglei-chat}"
cd "$ROOT"
COMPOSE_FILE="${COMPOSE_FILE:-$ROOT/docker-compose.yml}"
dc() { docker compose -f "$COMPOSE_FILE" "$@"; }
APP_SVC="jinglei-chat"
APP_CONTAINER="jinglei-chat"
APP_IMAGE="jinglei-chat:local"
ACTION="${1:-}"; shift || true

usage() { sed -n '2,30p' "$0"; exit 1; }

case "$ACTION" in
  init)
    command -v docker >/dev/null || { echo "FAIL: docker 未安装"; exit 1; }
    docker compose version >/dev/null 2>&1 || { echo "FAIL: compose 插件缺失"; exit 1; }
    [[ -f "$ROOT/.env" ]] || { echo "FAIL: .env 缺失"; exit 1; }
    mkdir -p "$ROOT/data"
    echo "OK: 基础环境就绪"
    ;;
  base)
    dc up -d --no-build coturn
    echo "OK: coturn 已启动"
    ;;
  build)
    echo "==> 构建 $APP_IMAGE（overlay，参数见 P4.2）"
    APT_MIRROR="${APT_MIRROR:-mirrors.aliyun.com}" \
    NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}" \
    BUILD_JOBS="${BUILD_JOBS:-2}" \
      dc build --build-arg APT_MIRROR="$APT_MIRROR" \
               --build-arg NPM_REGISTRY="$NPM_REGISTRY" "$APP_SVC"
    ;;
  pack|zip)
    STAMP="$(date +%Y%m%d-%H%M%S)"
    OUT="${1:-$ROOT/dist/jinglei-chat-$STAMP.tgz}"
    mkdir -p "$(dirname "$OUT")"
    # test/ 随包分发：部署末尾 acceptance（§2.5）要在宿主机 node --test 跑真实环境用例
    tar -czf "$OUT" -C "$ROOT" \
      public lib integrations scripts test server.js package.json package-lock.json \
      Dockerfile Dockerfile.overlay docker-compose.yml 2>/dev/null || \
    tar -czf "$OUT" -C "$ROOT" public lib test server.js package.json Dockerfile docker-compose.yml
    echo "OK: $OUT"
    ;;
  upload|copy|stage)
    # 注意：顶部已 shift，这里 $1 才是 tar 路径（曾误写 ${2:-} 导致 stage 永远"未找到部署包"）
    TAR="${1:-}"
    [[ -n "$TAR" && -f "$TAR" ]] || { echo "FAIL: 未找到部署包"; exit 1; }
    tar -xzf "$TAR" -C "$ROOT"
    echo "OK: 已解包 $TAR"
    ;;
  port)
    # 以 HTTP 实探为准（ss 在多项目宿主上输出很长且可能截断）。服务器代理失效须清空。
    code=$(env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
           curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3006/ || true)
    [[ "$code" == "200" ]] || { echo "FAIL: 3006 HTTP $code"; exit 1; }
    ss -lun 2>/dev/null | grep -qE ':4000[0-9]' || echo "WARN: UDP 媒体端口未监听"
    echo "OK: 端口校验通过（3006 HTTP 200）"
    ;;
  app|deploy|oneclick)
    # 依赖未变：热更新代码进容器并提交镜像；依赖变：先执行 build。
    if [[ "${1:-}" == "--build" ]]; then bash "$0" build; fi
    echo "==> 备份当前镜像（滚动）"
    bash "$0" backup
    echo "==> cp 代码进容器"
    for d in public lib integrations scripts; do
      [[ -d "$ROOT/$d" ]] && docker cp "$ROOT/$d/." "$APP_CONTAINER:/app/$d/"
    done
    for f in server.js package.json; do
      [[ -f "$ROOT/$f" ]] && docker cp "$ROOT/$f" "$APP_CONTAINER:/app/$f"
    done
    docker commit "$APP_CONTAINER" "$APP_IMAGE" >/dev/null
    dc up -d --force-recreate --no-build "$APP_SVC"
    echo "==> 验收"
    bash "$0" verify
    echo "==> 部署末尾真实环境测试（§2.5）"
    bash "$0" acceptance
    ;;
  start)   dc up -d --no-build "${@:-$APP_SVC}" ;;
  stop)    dc stop "${@:-$APP_SVC}" ;;
  restart) dc restart "${@:-$APP_SVC}"; bash "$0" verify ;;
  status)  dc ps; bash "$0" port ;;
  logs)    dc logs --tail="${2:-100}" "${1:-$APP_SVC}" ;;
  verify)
    # §4.8：验收结论即发布结论，任一失败非零退出。服务器 curl 走失效代理，必须 -u 清空。
    # §0.7：recreate 后应用要等 MySQL/SFU 初始化完才 listen（实测可达 1 分钟+，
    # 2026-12-15 曾 60s 窗口偶发超时误报 HTTP 000），轮询就绪最多 180s。
    code="000"
    for i in $(seq 1 90); do
      code=$(env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
             curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3006/ || true)
      [[ "$code" == "200" ]] && break
      sleep 2
    done
    [[ "$code" == "200" ]] || { echo "FAIL: / HTTP $code"; exit 1; }
    # 启动标记在日志开头，容器长跑后不在 tail 里；用全量日志过滤兜底。
    LOG="$(docker logs "$APP_CONTAINER" 2>&1)"
    grep -q '\[MySQL\] 已连接' <<<"$LOG" || { echo "FAIL: MySQL 未连接"; exit 1; }
    grep -q '\[SFU\] mediasoup worker 已启动' <<<"$LOG" \
      || { echo "FAIL: SFU 未启动"; exit 1; }
    echo "OK: verify 通过（HTTP 200 + MySQL + SFU）"
    ;;
  acceptance)
    # §2.5：部署末尾自动对真实环境跑测试，失败即发布失败并保留现场（不自动回滚）。
    # 浏览器用例依赖宿主机 Chrome/Chromium；服务器无浏览器时显式 SKIP——发布门禁
    # 由唯一本地入口 deploy.ps1 在部署末尾强制执行（invoke Invoke-Acceptance）。
    # 服务器代理失效（localhost:7890）：测试进程一律 -u 清空代理环境变量。
    NODE_BIN="$(command -v node || true)"
    CHROME_BIN="$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)"
    [[ -z "$CHROME_BIN" && -n "${CHROME_PATH:-}" && -x "${CHROME_PATH:-}" ]] && CHROME_BIN="$CHROME_PATH"
    if [[ -z "$NODE_BIN" ]]; then echo "SKIP: 宿主机无 node，acceptance 由本地 deploy.ps1 执行"; exit 0; fi
    if [[ -z "$CHROME_BIN" ]]; then echo "SKIP: 宿主机无 Chrome/Chromium，acceptance 由本地 deploy.ps1 执行"; exit 0; fi
    export CHROME_PATH="$CHROME_BIN"
    export DEPLOY_URL="${DEPLOY_URL:-https://trimdata.cn:2006}"
    # 账号环境变量注入（TEST_USER/TEST_PASSWORD），禁止写死正式环境密码（§2.5）
    [[ -n "${TEST_USER:-}" ]] && export TEST_USER
    [[ -n "${TEST_PASSWORD:-}" ]] && export TEST_PASSWORD
    FILES=""
    for f in ${DEPLOY_ACCEPTANCE_FILES:-test/acceptance/deploy-smoke.test.js}; do FILES="$FILES $ROOT/$f"; done
    echo "==> node --test acceptance（DEPLOY_URL=$DEPLOY_URL）"
    env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
      "$NODE_BIN" --test $FILES
    ;;
  backup)
    # §4.5：统一 rollback tag，滚动保留 1 个，禁止日期散落命名。
    docker tag "$APP_IMAGE" jinglei-chat:rollback 2>/dev/null || true
    echo "OK: jinglei-chat:rollback 已更新"
    ;;
  restore)
    TAG="${1:-jinglei-chat:rollback}"
    docker image inspect "$TAG" >/dev/null || { echo "FAIL: 镜像 $TAG 不存在"; exit 1; }
    docker tag "$TAG" "$APP_IMAGE"
    dc up -d --force-recreate --no-build "$APP_SVC"
    bash "$0" verify
    ;;
  bbqh)
    # §4.7 备份回滚一键动作：先保留现场（镜像 rollback tag + 数据备份），再回滚到指定 tag（默认 rollback）。
    TAG="${1:-jinglei-chat:rollback}"
    bash "$0" backup
    bash "$0" backup-data
    bash "$0" restore "$TAG"
    ;;
  prune)
    # §4.5：删除悬空 + 无引用镜像；绝不动被任何容器（含 Exited/Created）引用的镜像。
    # 默认只清理本项目陈旧镜像；--duplicates 额外清理无引用的重复 tag 公共镜像（可重新 pull）。
    DUPLICATES=0; [[ "${1:-}" == "--duplicates" ]] && DUPLICATES=1
    MAP="$(mktemp)"; LIST="$(mktemp)"; trap 'rm -f "$MAP" "$LIST"' EXIT
    for c in $(docker ps -aq); do docker inspect -f '{{.Image}}' "$c"; done \
      | sed 's/^sha256://' | cut -c1-12 | sort -u > "$MAP"
    docker images --format '{{.ID}}|{{.Repository}}:{{.Tag}}' > "$LIST"
    deleted=0
    # 1) 悬空镜像
    for id in $(docker images -q -f dangling=true); do docker rmi -f "$id" >/dev/null && deleted=$((deleted+1)); done
    # 2) 本项目陈旧备份镜像：按 §4.5 只保留最新一次成功版本（tag 字典序最大），其余删除。
    KEEP=$(awk -F'|' '$2 ~ /^jinglei-chat:backup-/ {print $2}' "$LIST" | sort | tail -1 || true)
    [[ -n "$KEEP" ]] && echo "  keep last-good backup: $KEEP"
    while IFS='|' read -r id ref; do
      [[ "$ref" == jinglei-chat:backup-* ]] || continue
      [[ "$ref" == "$KEEP" ]] && continue
      grep -q "^${id:0:12}$" "$MAP" && continue
      # docker commit 的旧镜像常是现有镜像的父层，不能按 ID 强删；按 tag 摘除引用即可，
      # 底层共享层仍被子镜像使用，不产生额外占用。
      echo "  untag stale: $ref ($id)"; docker rmi "$ref" >/dev/null 2>&1 && deleted=$((deleted+1))
    done < "$LIST"
    # 3) 无引用的重复 tag 公共镜像（同一 ID 多 tag 且均未被引用；可重新 pull，可逆）
    if [[ "$DUPLICATES" == "1" ]]; then
      # 先按 ID 去重（同一镜像多 tag 只删一次），避免因二次 rmi 失败被 set -e 中断。
      DUP_IDS=$(awk -F'|' '{n[$1]++} END{for(i in n) if(n[i]>=2) print i}' "$LIST")
      for id in $DUP_IDS; do
        grep -q "^${id:0:12}$" "$MAP" && continue
        tags=$(awk -F'|' -v i="$id" '$1==i{printf "%s ",$2}' "$LIST")
        # 优先按 ID 整体删除（真正释放空间）；有子层依赖时逐个 tag 摘除。
        if docker rmi -f "$id" >/dev/null 2>&1; then
          echo "  rm duplicate-unref: $tags ($id)"; deleted=$((deleted+1))
        else
          for ref in $(awk -F'|' -v i="$id" '$1==i{print $2}' "$LIST"); do
            docker rmi "$ref" >/dev/null 2>&1 && { echo "  untag duplicate-unref: $ref ($id)"; deleted=$((deleted+1)); }
          done
        fi
      done
    fi
    echo "OK: prune 删除 $deleted 个镜像"
    ;;
  backup-data)
    bash "$ROOT/scripts/ops/backup.sh"
    ;;
  clean)
    dc stop "$APP_SVC" 2>/dev/null || true
    echo "OK: 服务已停止（容器保留）"
    ;;
  rmc)
    dc rm -f "$APP_SVC"
    echo "OK: 容器已移除（镜像/数据保留）"
    ;;
  del)
    echo "FAIL: del（删数据）需显式 YES：bash deploy.sh del YES"
    [[ "${1:-}" == "YES" ]] || exit 1
    dc down -v --remove-orphans
    echo "OK: 卷已删除"
    ;;
  destroy)
    echo "FAIL: destroy 需显式 YES-DELETE-ALL：bash deploy.sh destroy YES-DELETE-ALL"
    [[ "${1:-}" == "YES-DELETE-ALL" ]] || exit 1
    dc down -v --rmi all --remove-orphans
    echo "OK: 容器/镜像/卷全部清除"
    ;;
  *)
    usage
    ;;
esac
