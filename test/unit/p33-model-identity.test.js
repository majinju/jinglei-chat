'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('P33：切换模型后智能体须如实报出当前模型名', () => {
  for (const file of ['lib/agent/engine.js', 'lib/agent/langgraph-engine.js']) {
    const code = read(file);
    assert.match(code, /【当前模型】/, `${file} 应注入当前模型标识`);
    assert.match(code, /必须如实报出这个名字/, `${file} 应要求如实回答模型名`);
  }
  // 启停智能体不得用表单残留模型覆盖自身模型
  const ui = read('public/agent-admin-ui.js');
  assert.match(ui, /model: a\.model \|\| DEFAULT_MODEL/, '启停须保留 agent.model');
  assert.doesNotMatch(ui, /model: readChoosable\('#aaAgentModel', '#aaAgentModelCustom'\) \|\| a\.model/, '不得用表单覆盖');
});

test('P33：模型页选预设后保持编辑态，更新不会变新建', () => {
  const ui = read('public/model-admin-ui.js');
  const body = ui.slice(ui.indexOf('function applyPreset'), ui.indexOf('async function loadPresets'));
  assert.doesNotMatch(body, /editingId = null/, '选预设不得清空 editingId');
  const store = read('lib/model-config.js');
  assert.match(store, /名称「\$\{name\}」已存在/, '服务端友好错误文案');
});

test('P33：TTS 播放期间保持 busy，避免回音打断导致只播一点', () => {
  const chat = read('public/chat.js');
  assert.match(chat, /aiCall\.playing = true/);
  assert.match(chat, /if \(!aiCall\.playing\) \{\s*aiCall\.busy = false/);
  assert.match(chat, /if \(aiCall\.playing\) return;/);
  assert.match(chat, /const pad = Math\.round\(sampleRate \* 0\.12\)/, 'WAV 首尾补静音提升识别完整度');
});

test('P33：AI 视频为直播式全屏画面 + 文字浮层', () => {
  const css = read('public/styles.css');
  assert.match(css, /\.ai-call-card-video \.ai-call-video-wrap \{[^}]*position: absolute; inset: 0/);
  assert.match(css, /\.ai-call-card-video \.ai-call-log \{[^}]*position: absolute[^}]*height: 45dvh/);
});

test('P34：知识库/模型配置为控制台页内分区，不跳转不 iframe', () => {
  const html = read('public/agent-admin.html');
  const ui = read('public/agent-admin-ui.js');
  assert.doesNotMatch(html, /<iframe|id="aaKnowledgeFrame"|id="aaModelsFrame"/);
  assert.doesNotMatch(html, /href="\/(model|knowledge)-admin\.html/);
  assert.match(html, /data-tab="models"[\s\S]*data-tab="knowledge"/);
  assert.match(html, /id="aaModelsHost"[\s\S]*id="aaKnowledgeHost"|id="aaKnowledgeHost"[\s\S]*id="aaModelsHost"/);
  assert.match(ui, /loadEmbeddedPanel/);
});

test('P34：编辑态选预设不清空字段，空密钥不抹掉凭据', () => {
  const ui = read('public/model-admin-ui.js');
  const store = read('lib/model-config.js');
  assert.match(ui, /editing\s*&&\s*String\(el\.value\)\.trim\(\)/);
  assert.match(store, /patch\.apiKey.*String\(patch\.apiKey\)\.trim\(\)/);
});
