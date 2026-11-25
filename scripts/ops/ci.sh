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

echo "==> 语法检查"
node --check server.js
for file in lib/*.js lib/services/*.js scripts/dev/*.js scripts/diag/*.js; do
  node --check "$file"
done

echo "==> 主测试套件"
npm test

echo "==> CI 完成"
