'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { imageKind } = require('../../lib/services/api');

const chatSource = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'chat.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
const cssSource = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'styles.css'), 'utf8');

test('语音消息：有录音按钮与语音气泡样式', () => {
  assert.match(htmlSource, /id="chatVoiceBtn"/);
  assert.match(cssSource, /\.chat-voice-bubble/);
  assert.match(cssSource, /\.chat-voice-wave/);
});

test('语音消息：录音走上传接口，发送 voice 类型消息', () => {
  assert.match(chatSource, /sendDm\('voice'/);
  assert.match(chatSource, /api\/chat\/upload/);
  assert.match(chatSource, /durationMs/);
});

test('语音消息：气泡显示时长并可播放', () => {
  assert.match(chatSource, /new Audio\(/);
  assert.match(chatSource, /formatVoiceDuration/);
  assert.match(chatSource, /data-voice-url/);
  assert.match(chatSource, /playVoice/);
});

test('语音消息：会话列表预览显示语音标签', () => {
  assert.match(chatSource, /\[语音\]/);
});

test('语音消息：WAV 不被误判成 webp', () => {
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0); wav.write('WAVE', 8);
  assert.equal(imageKind(wav), undefined);
  const webp = Buffer.alloc(16);
  webp.write('RIFF', 0); webp.write('WEBP', 8);
  assert.equal(imageKind(webp)?.ext, 'webp');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  assert.equal(imageKind(png)?.ext, 'png');
});

test('语音消息：智能体收到语音时按转写文本处理', () => {
  const hookSource = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'agent', 'dm-hook.js'), 'utf8');
  const engineSource = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'agent', 'engine.js'), 'utf8');
  assert.match(hookSource, /kind === 'voice'/);
  assert.match(hookSource, /meta\?\.transcript/);
  assert.match(engineSource, /kind === 'voice'/);
  assert.match(engineSource, /transcript/);
});
