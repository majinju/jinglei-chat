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
  // P28：voice-turn 改走统一 synthesizeSpeech（provider 优先，未注入时仍回退 service.synthesize）。
  // P29：送 TTS 前先经 toSpeechText 清洗 Markdown 符号，避免 ** 等被朗读。
  assert.match(api, /synthesizeSpeech\(toSpeechText\(reply\)\.slice\(0, 200\)\)/);
  assert.match(api, /tts\?\.synthesize/);
  assert.match(api, /voiceCall: true/);
  assert.match(api, /pendingApproval/);
});

test('AI 通话与普通通话一致：挂断上报 call-end 生成通话记录', () => {
  const js = read('public/chat.js');
  assert.match(js, /startedAt: Date\.now\(\), answered: false/);
  assert.match(js, /sendQ\(\{ type: 'call-end', peerId: peerUserId/);
  assert.match(js, /aiCall\.answered = true/);
  assert.match(js, /durationSec: aiCall\.answered \? Math\.max/);
});

test('长内容显示：会话列表两行预览 + 全文 title + 正文保留换行', () => {
  const js = read('public/chat.js');
  const css = read('public/styles.css');
  assert.match(js, /convPreviewOf\(c\.last, state\.myUserId\)/);
  assert.match(js, /class="conv-preview" title="\$\{esc\(preview\)\}"/);
  assert.match(js, /replace\(\/\\s\+\/g, ' '\)/);
  assert.match(js, /class="chat-text"/);
  assert.match(css, /\.conv-preview \{[\s\S]*?-webkit-line-clamp: 2/);
  assert.match(css, /\.chat-text \{ white-space: pre-wrap/);
});

test('审批恢复失败不再伪装成"已确认，继续执行"', () => {
  const hook = read('lib/agent/dm-hook.js');
  const langgraph = read('lib/agent/langgraph-engine.js');
  const flow = read('lib/agent/flow-engine.js');
  assert.match(hook, /failed \? '⚠️ 已确认，但结果生成异常：'/);
  assert.match(langgraph, /summaryOfActions/);
  assert.match(langgraph, /degraded: 'RESUME_FAILED'/);
  assert.match(flow, /degraded: 'RESUME_FAILED'/);
});
