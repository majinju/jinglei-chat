'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('流程编排页：管理员专用页面与拖拽脚本齐全', () => {
  const html = read('public/flow-admin.html');
  const js = read('public/flow-admin-ui.js');
  assert.match(html, /id="canvas"/);
  assert.match(html, /id="flowSel"/);
  assert.match(html, /id="agentSel"/);
  assert.match(html, /draggable="true" data-type="model"/);
  assert.match(html, /\/flow-admin-ui\.js/);
  assert.match(js, /\/api\/admin\/flows/);
  assert.match(js, /'match'/);
});

test('页面入口：管理页链接与管理员鉴权白名单', () => {
  assert.match(read('public/agent-admin.html'), /href="\/flow-admin\.html"/);
  assert.match(read('server.js'), /\/flow-admin\.html/);
});

test('AI 语音/视频电话：复用普通通话按钮，浮层支持摄像头画面', () => {
  const html = read('public/index.html');
  const js = read('public/chat.js');
  assert.doesNotMatch(html, /id="aiVoiceCallBtn"/);
  assert.match(html, /id="dmCallVoice"/);
  assert.match(html, /id="dmCallVideo"/);
  assert.match(html, /id="aiCallVideo"/);
  assert.match(html, /id="aiCallAskVision"/);
  assert.match(html, /id="aiCallOverlay"/);
  assert.match(html, /id="aiCallHangup"/);
  assert.match(js, /callDmPeer\(peerId/);
  assert.match(js, /getUserMedia\(\{[\s\S]*video: video/);
  assert.match(js, /captureAiFrame/);
  assert.match(js, /\/api\/agents\/voice-turn/);
  assert.match(js, /encodeWav\(chunks, aiCall\.ctx\.sampleRate\)/);
  assert.match(js, /new Audio\(`data:/);
});

test('语音电话后端：ASR → 智能体 → TTS 且落库为通话消息', () => {
  const api = read('lib/agent/api.js');
  assert.match(api, /pathname === '\/api\/agents\/voice-turn'/);
  assert.match(api, /service\.transcribe\(audio/);
  assert.match(api, /engine\.reply\(\{/);
  assert.match(api, /service\.synthesize\(reply/);
  assert.match(api, /voiceCall: true/);
  assert.match(api, /pendingApproval/);
});
