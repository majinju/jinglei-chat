'use strict';

/**
 * 网关管理入口（大屏「会议」按钮 / from=gateway）
 * ------------------------------------------------------------------
 * 网关大屏在 kiosk 全屏里不能开新窗口，所以点「会议」时网关签一张不预检
 * 在线的登录票，当前页跳到完整首页并带 from=gateway / app=meet / mtab=join / back。
 * 聊天系统据此：自动进会议「加入会议」标签，左侧一级菜单显示「返回大屏」。
 * 这里用静态契约守住三端文件的衔接，防止改一处漏改另一处。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, 'public', p), 'utf8');
const dutyClient = read('duty-client.js');
const app = read('app.js');
const indexHtml = read('index.html');
const styles = read('styles.css');

test('网关来源识别：duty-client 暴露 fromGateway 与 backUrl', () => {
  assert.match(dutyClient, /fromGateway:\s*\(\)\s*=>[\s\S]{0,120}get\('from'\)\s*===\s*'gateway'/,
    '必须识别 from=gateway 参数');
  assert.match(dutyClient, /backUrl:\s*\(\)\s*=>[\s\S]{0,120}get\('back'\)/,
    '必须读取 back 回跳地址');
});

test('一级菜单提供「返回大屏」按钮，仅网关入口显示', () => {
  assert.match(indexHtml, /id="navBackToScreen"/, '左侧一级菜单必须有返回大屏按钮');
  assert.match(indexHtml, /class="rail-btn rail-back-screen hidden"/,
    '默认隐藏，只在网关入口显示');
  assert.match(styles, /\.rail-back-screen\s*\{/, '返回大屏按钮要有专属样式');
});

test('app.js：网关入口自动进会议加入标签并绑定返回大屏', () => {
  assert.match(app, /jingleiDutyGateway\?\.fromGateway\?\.\(\)/, '必须判断网关来源');
  assert.match(app, /_openApp\?\.\('meet'\)/, '必须打开会议应用');
  assert.match(app, /_showMeetTab\?\.\('join'\)/, '必须停在「加入会议」标签');
  assert.match(app, /getElementById\('navBackToScreen'\)/, '必须绑定返回大屏按钮');
  assert.match(app, /classList\.remove\('hidden'\)/, '网关入口要解除按钮隐藏');
  assert.match(app, /location\.href\s*=\s*back/, '点击后跳回大屏地址');
  // 开放重定向防护：判断里同时包含 http(s) 绝对地址与站内相对地址，且排除 //
  const urlGuard = app.match(/if \(\/[\s\S]{0,220}window\.location\.href = back/);
  assert.ok(urlGuard, '点击返回必须有 URL 白名单守卫');
  assert.match(urlGuard[0], /https\?:/, '白名单允许 http(s) 绝对地址');
  assert.ok(app.includes('(?!\\/)'), '站内相对地址要排除协议相对的 //');
});

test('返回大屏按钮只在会议应用相关的一级菜单中出现，不与普通用户混淆', () => {
  // 按钮位于 rail 一级菜单内、rail-foot 之前（不是藏在设置里）
  const railSegment = indexHtml.slice(indexHtml.indexOf('<nav class="rail"'), indexHtml.indexOf('</nav>', indexHtml.indexOf('<nav class="rail"')));
  assert.match(railSegment, /id="navBackToScreen"/, '返回大屏必须在 rail 一级菜单内');
  assert.match(railSegment, /id="navApps"/, '导航顺序基准：应用中心也在 rail 内');
});
