'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentApi } = require('../../lib/agent/api');

function fakeRes() {
  return {
    status: 0, body: null, headers: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = typeof body === 'string' ? JSON.parse(body) : body; },
  };
}

async function invoke({ audio = Buffer.from('wav'), engineResult } = {}) {
  const calls = [];
  const res = fakeRes();
  const api = createAgentApi({
    db: {},
    store: { getAgentByUserId: async () => ({ userId: 7, name: 'AI 助手', enabled: true }) },
    memoryStore: {},
    service: {
      transcribe: async () => '打开风扇',
      synthesize: async () => ({ buffer: Buffer.from('mp3'), contentType: 'audio/mpeg' }),
    },
    isAdmin: async () => 0,
    currentUserId: async () => 2,
    readBody: async () => ({}),
    readBinary: async () => audio,
    sendJson: (r, status, body) => { r.writeHead(status, {}); r.end(JSON.stringify(body)); },
    engine: {
      reply: async () => engineResult || { content: '风扇已打开', actions: [], think: '' },
    },
    toolsFor: () => ({ definitions: () => [], invoke: async () => ({}) }),
    appendMessage: async (db, msg) => { calls.push(msg); return msg; },
    llmConfig: {},
  });
  const req = {
    method: 'POST',
    url: '/api/agents/voice-turn?agentUserId=7',
    headers: { 'content-type': 'audio/wav' },
  };
  await api(req, res, '/api/agents/voice-turn');
  return { res, calls };
}

test('AI 语音电话：识别后的文本与回复都落到会话，返回可播放语音', async () => {
  const { res, calls } = await invoke();
  assert.equal(res.status, 200);
  assert.equal(res.body.text, '打开风扇');
  assert.equal(res.body.reply, '风扇已打开');
  assert.equal(res.body.contentType, 'audio/mpeg');
  assert.equal(Buffer.from(res.body.audio, 'base64').toString(), 'mp3');
  assert.equal(calls.length, 2, '用户话语与智能体回复都要落库');
  assert.equal(calls[0].meta.voiceCall, true);
  assert.equal(calls[1].senderId, 7);
  assert.equal(calls[1].convId, 'dm:2:7');
});

test('AI 语音电话：待人工确认时不播 TTS，回传审批信息', async () => {
  const { res } = await invoke({
    engineResult: {
      content: '需要人工确认', actions: [], think: '',
      pendingApproval: { id: 'a1', convId: 'dm:2:7', reason: '需要你确认' },
    },
  });
  assert.equal(res.body.audio, '');
  assert.equal(res.body.pendingApproval.id, 'a1');
});
