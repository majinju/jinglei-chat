#!/usr/bin/env bash
# 可移植 CI 入口：本地、Gitea Actions、GitHub Actions 共用同一套步骤。
# 本地跳过依赖安装：SKIP_INSTALL=1 bash scripts/ops/ci.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if [[ "${SKIP_INSTALL:-0}" != "1" ]]; then
  echo "==> npm ci"
  npm ci --no-audit --no-fund
fi

echo "==> 原生模块产物校验"
# npm ci 对 install 脚本的输出是静默的：若 prebuild-install（默认走 github，
# 服务器网络对 github 间歇可达）超时而 node-gyp 兜底又被静默吞掉，会出现
# 「npm ci 退出 0 但 better-sqlite3 绑定缺失」的假成功（工单 #14 / 手册 13.33）。
# 这里显式校验产物，缺失则前台重建一次并复检，仍缺失立即失败，禁止带病跑测试。
sqlite_binding="node_modules/better-sqlite3/build/Release/better_sqlite3.node"
msoup_worker="node_modules/mediasoup/worker/out/Release/mediasoup-worker"
rebuild_needed=0
if [[ ! -f "$sqlite_binding" ]]; then echo "缺少 $sqlite_binding，前台重建"; rebuild_needed=1; fi
if [[ ! -f "$msoup_worker" ]]; then echo "缺少 $msoup_worker，前台重建"; rebuild_needed=1; fi
if [[ "$rebuild_needed" == "1" ]]; then
  npm rebuild better-sqlite3 mediasoup --foreground-scripts
  [[ -f "$sqlite_binding" ]] || { echo "FATAL: better-sqlite3 绑定重建后仍缺失"; exit 1; }
  [[ -f "$msoup_worker" ]] || { echo "FATAL: mediasoup-worker 重建后仍缺失"; exit 1; }
fi
echo "原生模块产物 OK"

echo "==> 语法检查"
node --check server.js
for file in lib/*.js lib/services/*.js scripts/dev/*.js scripts/diag/*.js; do
  node --check "$file"
done

echo "==> 主测试套件"
npm test

echo "==> CI 完成"
