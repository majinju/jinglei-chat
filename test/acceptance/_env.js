'use strict';

/**
 * 部署验收脚本的公共环境
 * ------------------------------------------------------------------
 * 这些脚本直接打「已部署地址」，并通过 SSH 在服务器上读写数据库，用来：
 *   · 造隔离的测试账号（读邮箱验证码）
 *   · 断言会议在库里的真实状态
 * 因此必须提供服务器访问方式，不是给普通贡献者本地跑的（本地回归用 npm test）。
 *
 * 环境变量：
 *   DEPLOY_URL            目标地址，默认 http://127.0.0.1:3000
 *   DEPLOY_SSH_HOST       SSH 目标，如 root@192.0.2.10
 *   DEPLOY_MYSQL_PWD      MySQL 口令（服务器 .env 的 MYSQL_PASSWORD）
 *   DEPLOY_MYSQL_CONTAINER MySQL 容器名，默认 mysql
 *   DEPLOY_MYSQL_USER     默认 jinglei
 *   DEPLOY_MYSQL_DB       默认 jinglei
 *   CHROME_PATH           本机 Chrome/Chromium 路径（不填则自动探测）
 */

const fs = require('node:fs');
const { execSync } = require('node:child_process');

const BASE = process.env.DEPLOY_URL || 'http://127.0.0.1:3000';
const SSH_HOST = process.env.DEPLOY_SSH_HOST || '';
const MYSQL_PWD = process.env.DEPLOY_MYSQL_PWD || '';
const MYSQL_CONTAINER = process.env.DEPLOY_MYSQL_CONTAINER || 'mysql';
const MYSQL_USER = process.env.DEPLOY_MYSQL_USER || 'jinglei';
const MYSQL_DB = process.env.DEPLOY_MYSQL_DB || 'jinglei-chat';

if (!SSH_HOST || !MYSQL_PWD) {
  console.error('缺少 DEPLOY_SSH_HOST / DEPLOY_MYSQL_PWD：验收脚本需要读取服务器数据库中的验证码与会议状态。');
  process.exit(3);
}

/** 在服务器 MySQL 上执行一条 SQL，返回纯文本结果 */
function mysql(sql) {
  return execSync(
    `ssh -o BatchMode=yes -o ConnectTimeout=12 ${SSH_HOST} docker exec -i -e MYSQL_PWD='${MYSQL_PWD}' ${MYSQL_CONTAINER} mysql -u${MYSQL_USER} --default-character-set=utf8mb4 ${MYSQL_DB} -N`,
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim();
}

/** 找本机可用的 Chrome（Playwright 缓存 / 系统安装 / CHROME_PATH） */
function findChrome() {
  const candidates = [process.env.CHROME_PATH];
  const pwRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.platform === 'win32' ? `${process.env.LOCALAPPDATA}\\ms-playwright` : `${process.env.HOME}/.cache/ms-playwright`,
  ].filter(Boolean);
  for (const root of pwRoots) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root).filter((d) => d.startsWith('chromium-'))) {
      for (const bin of ['chrome-win64/chrome.exe', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        candidates.push(`${root}/${dir}/${bin}`);
      }
    }
  }
  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  return candidates.find((p) => p && fs.existsSync(p));
}

/** 统一的结果统计 */
function createChecker(label) {
  let pass = 0;
  let fail = 0;
  const check = (name, cond, extra = '') => {
    console.log(`  ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
    cond ? pass++ : fail++;
  };
  const summary = () => {
    console.log(`\n== ${label} 结果：${pass} pass / ${fail} fail ==`);
    return { pass, fail };
  };
  return { check, summary, get pass() { return pass; }, get fail() { return fail; } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { BASE, SSH_HOST, MYSQL_PWD, mysql, findChrome, createChecker, sleep };
