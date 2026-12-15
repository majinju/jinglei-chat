'use strict';

/**
 * 部署末尾真实环境验收入口（§2.5，deploy.ps1/deploy.sh acceptance 调用）。
 * node:test 包装 p40-deployed.js（31 条 PC+手机真实浏览器检查，含 #12 原生返回 3 轮），
 * 使其纳入 node --test 与测试活清单（§2.11/§2.12）；子进程非零退出即本用例失败。
 * 运行前提：DEPLOY_URL（默认 https://trimdata.cn:2006）、本机 Chrome、TEST_USER/TEST_PASSWORD 注入。
 */
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('部署末尾验收：PC+手机真实浏览器走查（p40，31 条检查）', { timeout: 600000 }, () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'p40-deployed.js')], {
    stdio: 'inherit',
    env: process.env,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`p40 部署验收失败（exit ${r.status}）——发布中止，现场已保留`);
});
