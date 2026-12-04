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

async function invoke({ audio = Buffer.from('wav'), engineResult, jsonPayload, llm = null, resolveModel = null, visionModel = '', baseUrl = '' } = {}) {
  const calls = [];
  const engineCalls = [];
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
    readBinary: async () => (jsonPayload ? Buffer.from(JSON.stringify(jsonPayload)) : audio),
    sendJson: (r, status, body) => { r.writeHead(status, {}); r.end(JSON.stringify(body)); },
    engine: {
      reply: async (input) => {
        engineCalls.push(input);
        return engineResult || { content: '风扇已打开', actions: [], think: '' };
      },
    },
    toolsFor: () => ({ definitions: () => [], invoke: async () => ({}) }),
    appendMessage: async (db, msg) => { calls.push(msg); return msg; },
    llmConfig: { visionModel, baseUrl },
    llm,
    resolveModel,
  });
  const req = {
    method: 'POST',
    url: '/api/agents/voice-turn?agentUserId=7',
    headers: { 'content-type': jsonPayload ? 'application/json' : 'audio/wav' },
  };
  await api(req, res, '/api/agents/voice-turn');
  return { res, calls, engineCalls };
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

test('AI 视频电话：摄像头画面经视觉模型后并入本轮提示词', async () => {
  const visionCalls = [];
  const frame = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
  const { res, engineCalls } = await invoke({
    jsonPayload: {
      audio: Buffer.from('wav').toString('base64'),
      frame,
      question: '这是什么',
    },
    llm: {
      chat: async (input) => { visionCalls.push(input); return { content: '画面里是一盆绿植' }; },
    },
    resolveModel: async (name) => ({ model: name, baseUrl: 'https://example.test', apiKey: 'k' }),
    visionModel: 'glm-4v-flash',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.vision, true);
  assert.equal(visionCalls.length, 1);
  assert.equal(visionCalls[0].model, 'glm-4v-flash');
  assert.equal(visionCalls[0].messages[1].content[1].type, 'image_url');
  assert.match(engineCalls[0].systemPrompt, /画面里是一盆绿植/);
  assert.match(engineCalls[0].systemPrompt, /结合画面回答/);
});

test('AI 视频电话：视觉模型失败时降级为纯语音，不阻断通话', async () => {
  const frame = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
  const { res, engineCalls } = await invoke({
    jsonPayload: { audio: Buffer.from('wav').toString('base64'), frame },
    llm: { chat: async () => { throw new Error('429'); } },
    resolveModel: async (name) => ({ model: name }),
    visionModel: 'glm-4v-flash',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.vision, false);
  assert.equal(engineCalls[0].systemPrompt, undefined);
});

test('AI 视频电话：智谱兼容接口使用标准 image_url.url 对象', async () => {
  const visionCalls = [];
  const frame = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
  await invoke({
    jsonPayload: { audio: Buffer.from('wav').toString('base64'), frame },
    llm: { chat: async (input) => { visionCalls.push(input); return { content: '看到一张照片' }; } },
    resolveModel: async () => null,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    visionModel: 'glm-5.3-flash',
  });
  assert.equal(visionCalls.length, 1);
  assert.deepEqual(visionCalls[0].messages[1].content[1].image_url, { url: frame });
});
