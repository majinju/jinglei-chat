'use strict';

/**
 * P29 前端契约静态断言。
 * ------------------------------------------------------------------
 * 目的不是替代真机验收，而是守住「增量不回退」红线：
 * P28 的 #settingsMenu / .form-subpage / 返回栈钩子一行都不许被误删。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

const indexHtml = read('public/index.html');
const stylesCss = read('public/styles.css');
const appJs = read('public/app.js');
const utilJs = read('public/core/util.js');
const settingsJs = read('public/settings.js');
const dutyHtml = read('public/duty.html');
const dutyUiJs = read('public/duty-ui.js');
const chatJs = read('public/chat.js');
const clientShell = read('public/core/client-shell.js');
const formHost = read('public/core/form-host.js');
const navigation = read('public/core/navigation.js');

test('P29 红线：P28 移动返回结构仍在（#settingsMenu / .form-subpage / 返回钩子）', () => {
  assert.match(indexHtml, /id="settingsMenu"/, '#settingsMenu 不得删除');
  assert.match(indexHtml, /class="settings-menu-item"/, '设置菜单项不得删除');
  assert.match(indexHtml, /class="settings-back icon-btn"/, '设置返回按钮不得删除');
  assert.match(settingsJs, /function showMenu\(show\)/, 'settings.js showMenu 不得删除');
  assert.match(settingsJs, /function open\(\)/, 'settings.js open 不得删除');
  assert.match(settingsJs, /function close\(\)/, 'settings.js close 不得删除');
  assert.match(formHost, /form-subpage/, 'FormHost 移动子页类名不得删除');
  assert.match(formHost, /form-subpage-back/, 'FormHost 返回按钮不得删除');
  assert.match(stylesCss, /\.form-subpage-back\s*\{/, 'form-subpage-back 样式不得删除');
  assert.match(navigation, /function closeOverlay\(\)/, 'closeOverlay 钩子不得删除');
  assert.match(navigation, /function subpageOpen\(\)/, 'subpageOpen 钩子不得删除');
  assert.match(navigation, /function applyBack\(entry\)/, 'applyBack 钩子不得删除');
});

test('P29 P0-2：PC 专属装饰统一挂 .pc-only-decor，920px 断点隐藏且 PC 规则不覆写', () => {
  assert.match(indexHtml, /class="rail-logo pc-only-decor"/);
  assert.match(stylesCss, /\.pc-only-decor\s*\{/, '必须有基类定义');
  const mobile = stylesCss.slice(stylesCss.indexOf('@media (max-width: 920px)'));
  assert.match(mobile.slice(0, 4000), /\.pc-only-decor\s*\{\s*display:\s*none\s*!important/, '移动端必须隐藏 PC 装饰');
});

test('P29 P0-3：头像可点、首字兜底、面板未就绪时排队到 settings-ready', () => {
  assert.match(indexHtml, /id="authUserInfo"[^>]*class="rail-avatar/);
  assert.match(appJs, /jinglei-chat:settings-ready/, '头像点击兜底需监听 ready 事件');
  assert.match(appJs, /window\.__pendingSettingsOpen/, '未就绪点击必须排队');
  assert.match(settingsJs, /dispatchEvent\(new CustomEvent\('jinglei-chat:settings-ready'\)\)/, 'settings.js 必须派发 ready');
  assert.match(utilJs, /function setAvatar\(el, user, fallback\)/, '复用既有 setAvatar，不重写');
  assert.match(utilJs, /charAt\(0\)\.toUpperCase\(\) \|\| '用'/, '空用户首字兜底必须非空');
  const mobile = stylesCss.slice(stylesCss.indexOf('@media (max-width: 920px)'));
  assert.match(mobile.slice(0, 4000), /\.rail-avatar\s*\{[\s\S]{0,240}width:\s*44px/, '移动端头像 ≥44px');
  assert.match(stylesCss.slice(stylesCss.indexOf('@media (max-width: 430px)')), /\.rail-avatar\s*\{[\s\S]{0,160}min-width:\s*44px/);
});

test('P29 Round1 防复发：头像图加载后仍是 44px，.avatar-image 不得用 height:auto 覆盖按钮高度', () => {
  // QA 真机复现：图加载后 util.setAvatar 加 .avatar-image 并清空首字，
  // 窄屏 img/.chat-img/.avatar-image { height:auto } 与 .rail-avatar 特异性相同且更靠后，
  // 于是按钮塌成 0px、不可点。这里静态守住「层叠后的结果」，而不只是文本里出现 44px。
  const narrow = stylesCss.slice(stylesCss.indexOf('@media (max-width: 430px)'));
  const autoHeightRules = [...narrow.matchAll(/([^{}]+)\{([^{}]*height:\s*auto[^{}]*)\}/g)];
  for (const [, selector] of autoHeightRules) {
    assert.doesNotMatch(selector, /\.avatar-image/,
      '窄屏 height:auto 规则不得命中 .avatar-image（否则头像按钮 0px）');
  }
  // 通用图片自适应不能被误删，只是不再包含头像按钮。
  assert.match(narrow, /img,\s*\.chat-img\s*\{[\s\S]{0,120}height:\s*auto/);
  // 更高特异性兜底放在 .rail-avatar 之后：即使将来有人给 .avatar-image 加 height:auto，按钮仍是 44px。
  const railAt = narrow.indexOf('.rail-avatar {');
  const buttonAt = narrow.indexOf('button.avatar-image {');
  assert.ok(buttonAt > railAt && buttonAt > 0, 'button.avatar-image 兜底规则须位于 .rail-avatar 之后');
  assert.match(narrow.slice(buttonAt), /button\.avatar-image\s*\{[^}]*height:\s*44px[^}]*\}/,
    'button.avatar-image 必须显式给出 44px 高度');
});

test('P29 P0-4：移动端隐藏横向 .settings-nav，用左上角返回回分区菜单（无「切换分区」按钮）', () => {
  assert.match(stylesCss, /@media \(max-width: 920px\)\s*\{[\s\S]{0,6000}?\.settings-nav\s*\{\s*display:\s*none/,
    '移动端顶部二级菜单必须隐藏');
  // 用户复核：切换分区按钮多余，左上角已有返回；此处守住它不被重新引入。
  assert.doesNotMatch(indexHtml, /id="settingsSwitchSection"/, '不得再出现「切换分区」按钮');
  assert.doesNotMatch(settingsJs, /settingsSwitchSection/, '不得再有切换分区绑定');
  assert.match(indexHtml, /class="settings-back icon-btn"/, '左上角返回按钮必须存在');
  assert.match(settingsJs, /\.settings-back'\).forEach\(\(b\) => b\.addEventListener\('click'/, '返回按钮仍绑定');
  assert.match(navigation, /settings\?\.isOpen\?\.\(\)/, '返回栈仍处理设置页');
  assert.match(navigation, /!settings\.isMenu\?\.\(\).*showMenu\?\.\(true\)/, '分区态返回回到分区菜单');
});

test('P29 P0-4：客服 embed 隐藏顶部页签，独立页保留；支持 ?tab= 深链', () => {
  assert.match(dutyHtml, /\.duty-shell\.embedded #dutyTabs[\s\S]{0,160}display:\s*none\s*!important/);
  assert.match(dutyHtml, /get\('embed'\)\s*===\s*'1'/, 'embed 判定保留');
  assert.match(dutyHtml, /getElementById\('dutyTabs'\)\?\.setAttribute\('hidden', ''\)/);
  // 用户复核：embed 后顶部仍有「服务单位—坐席—客服人员」一行，须连面包屑一起隐藏。
  assert.match(dutyHtml, /\.duty-shell\.embedded \.path-map[\s\S]{0,80}display:\s*none\s*!important/);
  assert.match(dutyHtml, /getElementById\('pathMap'\)\?\.setAttribute\('hidden', ''\)/);
  assert.match(dutyUiJs, /getElementById\('pathMap'\)\?\.setAttribute\('hidden', ''\)/);
  assert.match(dutyUiJs, /function bootFromQuery\(\)/);
  assert.match(dutyUiJs, /\['mine', 'units', 'seats', 'devices'\]/, 'tab 白名单存在');
  assert.match(dutyUiJs, /bootFromQuery\(\);/, 'boot 必须调用深链解析');
  assert.match(clientShell, /\/duty\.html\?embed=1&tab=mine/, '应用中心入口默认我的值班');
});

test('P29 P0-5：前端展示后端 ttsCode，证据写入 data-* 且用户文本仍用 textContent', () => {
  assert.match(chatJs, /data\.ttsCode \|\| 'TTS_UNAVAILABLE'/, '不能再统一显示固定文案');
  assert.match(chatJs, /p\.dataset\.turn = String\(meta\.turn\)/);
  assert.match(chatJs, /p\.dataset\.vision = String\(Boolean\(meta\.vision\)\)/);
  assert.match(chatJs, /p\.dataset\.historyCount = String\(meta\.historyCount\)/);
  assert.match(chatJs, /document\.createTextNode\(stripSpeechMarks\(text\)\.slice\(0, 240\)\)/, '文本仍走 createTextNode（先清洗 Markdown）');
  assert.doesNotMatch(chatJs.slice(chatJs.indexOf('function aiCallLog('), chatJs.indexOf('function aiCallStatus(')), /innerHTML/);
});

test('P29：断点与窄屏细则保持 920/430，未引入新依赖', () => {
  assert.match(stylesCss, /@media \(max-width: 920px\)/);
  assert.match(stylesCss, /@media \(max-width: 430px\)/);
  assert.match(settingsJs, /matchMedia\('\(max-width: 920px\)'\)/, 'isMobile 判据不变');
  const pkg = JSON.parse(read('package.json'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  for (const forbidden of ['react', 'vue', 'tailwindcss']) {
    assert.equal(deps.includes(forbidden), false, `本轮不应新增依赖 ${forbidden}`);
  }
});

test('P29/P32 提速+听完整：VAD 断句可配（默认1100ms）、立即发送入口、客服embed单列、聊聊宽屏居中、子应用隐藏切换条', () => {
  // P32：700→1100ms（中文自然停顿不被切断），仍可 window 覆盖；立即发送入口保留
  assert.match(chatJs, /AI_VAD_SILENCE_MS = Number\(window\.AI_VAD_SILENCE_MS\) > 0 \? Number\(window\.AI_VAD_SILENCE_MS\) : 1100/);
  assert.match(chatJs, /now - aiCall\.lastVoiceAt > AI_VAD_SILENCE_MS/, '仍用可配断句阈值');
  assert.doesNotMatch(chatJs, /lastVoiceAt > 900/, '不得残留写死的 900ms');
  // 立即发送：点波形 + 空格/回车
  assert.match(chatJs, /wave\.addEventListener\('click'/, '波形可点击强制成句');
  assert.match(chatJs, /e\.code === 'Space' \|\| e\.code === 'Enter'/, '键盘可强制成句');
  // PC 通讯录列表栏加宽到 340（名字区不再被按钮挤成窄列）
  assert.match(stylesCss, /grid-template-columns: 64px 340px 1fr/);
  assert.match(stylesCss, /left: 404px/, '会议入口跟随列表栏加宽');
  // 客服 embed 单列撑满，不留 190px 空位
  assert.match(stylesCss, /\.duty-shell\.embedded \.duty-layout\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  // 聊聊宽屏居中加宽
  assert.match(stylesCss, /\.moments-feed \{ max-width: 860px; margin-left: auto; margin-right: auto; \}/);
  // 进入子应用隐藏应用切换条，返回恢复
  assert.match(clientShell, /appShell\?\.classList\.add\('apps-sub-open'\)/);
  assert.match(navigation, /classList\.remove\('apps-sub-open'\)/);
  assert.match(stylesCss, /\.app\.apps-sub-open \.apps-switch \{ display: none; \}/);
});
