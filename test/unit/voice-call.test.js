'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAgentApi } = require('../../lib/agent/api');

const chatSource = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'chat.js'), 'utf8');

function fakeRes() {
  return {
    status: 0, body: null, headers: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = typeof body === 'string' ? JSON.parse(body) : body; },
  };
}

async function invoke({ audio = Buffer.from('wav'), engineResult, jsonPayload, llm = null, resolveModel = null, visionModel = '', baseUrl = '', tts = null, asr = null, voiceConfig = null, harnessSession = null, fetchImpl = null, currentUserId = 2 } = {}) {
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
    currentUserId: async () => currentUserId,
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
    tts,
    asr,
    voiceConfig,
    harnessSession,
    ...(fetchImpl ? { fetchImpl } : {}),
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

test('AI 语音电话：TTS_UNAVAILABLE 记日志并回 audio:\'\' 降级为文字，不伪装成功', async () => {
  const warn = console.warn;
  const logs = [];
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  try {
    const { res, calls } = await invoke({
      tts: {
        synthesize: async () => {
          throw Object.assign(new Error('本地与云端语音合成均不可用'), {
            code: 'TTS_UNAVAILABLE', localCode: 'TTS_LOCAL_FAILED',
          });
        },
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.audio, '');
    assert.equal(res.body.contentType, '');
    assert.equal(res.body.reply, '风扇已打开', '文字回复仍照常返回并落库');
    assert.equal(calls.length, 2, '文字仍双写，不因 TTS 失败丢失');
    assert.ok(logs.some((line) => line.includes('TTS_UNAVAILABLE')), '日志必须含对外错误码');
    assert.ok(logs.some((line) => line.includes('TTS_LOCAL_FAILED')), '日志应保留内部诊断码');
  } finally {
    console.warn = warn;
  }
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

test('AI 语音电话：空音频返回友好提示，不把错误码暴露给前端', async () => {
  const { res } = await invoke({ audio: Buffer.alloc(0) });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'EMPTY_AUDIO');
  assert.equal(res.body.message, '没听清，请再说一遍');
  assert.doesNotMatch(res.body.message, /EMPTY_AUDIO|BAD_REQUEST|HTTP/);
});

test('「问它看到什么」：无音频但有 question 时跳过 ASR，直接用 question 回复', async () => {
  // jsonPayload 无 audio 字段、带 question；service.transcribe 固定返回「打开风扇」，
  // 若误走 ASR 则 text 会是「打开风扇」，据此断言确实跳过。
  const { res, calls } = await invoke({ jsonPayload: { question: '这是什么' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.text, '这是什么', '应直接使用 question，不调用 ASR');
  assert.ok(res.body.reply, '应有引擎回复');
  assert.equal(calls[0].content, '这是什么');
  assert.equal(calls[0].meta.questionOnly, true, '应标记 questionOnly 而非 voiceAsr');
  assert.notEqual(calls[0].meta.voiceAsr, true);
});

test('「问它看到什么」：无音频也无 question 仍返回 EMPTY_AUDIO', async () => {
  const { res } = await invoke({ jsonPayload: {} });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'EMPTY_AUDIO');
});

// 从 chat.js 抽出纯函数并注入依赖，直接验证空音频拦截与错误文案，而不是只做正则匹配。
function extractFn(marker, nextMarker) {
  const start = chatSource.indexOf(marker);
  assert.ok(start >= 0, `chat.js 缺少 ${marker}`);
  const end = nextMarker ? chatSource.indexOf(nextMarker, start + marker.length) : chatSource.length;
  assert.ok(end > start, `chat.js 缺少 ${nextMarker}`);
  return chatSource.slice(start, end);
}

function loadHasAudibleSamples() {
  const src = extractFn('  function hasAudibleSamples(', '  function hasWavSamples(');
  return new Function(`${src}\nreturn hasAudibleSamples;`)();
}

function loadHasWavSamples() {
  const src = extractFn('  function hasWavSamples(', '  /** 把录音的 PCM 片段编码成');
  return new Function(`${src}\nreturn hasWavSamples;`)();
}

function loadEncodeWav() {
  const src = extractFn('  function encodeWav(', '  async function startVoice(');
  return new Function(`${src}\nreturn encodeWav;`)();
}

function loadAiVoiceTurn({ statuses, fetchImpl }) {
  const src = extractFn('  async function aiVoiceTurn(', '  function flushAiVoice()');
  const aiCall = { active: true, busy: false, peerId: 7, name: 'AI', audio: null, answered: false };
  const deps = {
    aiCall,
    aiCallStatus: (t) => statuses.push(t),
    blobToBase64: async () => 'QUJD',
    captureAiFrame: () => '',
    aiCallLog: () => {},
    hasWavSamples: loadHasWavSamples(),
    fetch: fetchImpl,
  };
  const factory = new Function(...Object.keys(deps), `${src}\nreturn aiVoiceTurn;`);
  return { fn: factory(...Object.values(deps)), aiCall };
}

function loadFlushAiVoice({ turnImpl }) {
  const src = extractFn('  function flushAiVoice()', '  async function startAiCall(');
  const aiCall = { chunks: [], ctx: { sampleRate: 16000 } };
  const deps = {
    aiCall,
    aiVoiceTurn: turnImpl,
    encodeWav: (chunks, sampleRate) => ({ size: 44 + chunks.reduce((n, c) => n + c.length, 0) * 2, sampleRate }),
    hasAudibleSamples: loadHasAudibleSamples(),
    aiCallStatus: () => {},
  };
  const factory = new Function(...Object.keys(deps), `${src}\nreturn flushAiVoice;`);
  return { fn: factory(...Object.values(deps)), aiCall };
}

test('WAV 编码：没有采样时返回 null，不产生空音频 Blob', () => {
  const encodeWav = loadEncodeWav();
  assert.equal(encodeWav([], 16000), null);
  const wav = encodeWav([new Float32Array([0, 0.5, -0.5])], 16000);
  assert.ok(wav.size > 44);
});

test('AI 通话成句：只有 WAV 头 / 无音频时不发 voice-turn 请求', async () => {
  const statuses = [];
  let fetchCalls = 0;
  const { fn } = loadAiVoiceTurn({
    statuses,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('不应发起请求'); },
  });
  await fn({ size: 44, type: 'audio/wav' });
  await fn(null);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(statuses, []);
});

test('AI 通话成句：静音帧直接丢弃，有声音的帧才发送', () => {
  const turns = [];
  const { fn, aiCall } = loadFlushAiVoice({ turnImpl: (wav) => turns.push(wav) });
  aiCall.chunks = [new Float32Array(8000)]; // 0.5s 全静音
  fn();
  assert.equal(turns.length, 0, '全静音帧不应发请求');
  aiCall.chunks = [new Float32Array(100)]; // 太短
  fn();
  assert.equal(turns.length, 0, '太短的帧不应发请求');
  const speech = new Float32Array(8000);
  for (let i = 0; i < speech.length; i += 1) speech[i] = Math.sin(i / 8) * 0.2;
  aiCall.chunks = [speech];
  fn();
  assert.equal(turns.length, 1, '有声音的帧应正常发送');
});

test('AI 通话成句：EMPTY_AUDIO 等技术码不展示给用户', async () => {
  const statuses = [];
  const { fn } = loadAiVoiceTurn({
    statuses,
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'EMPTY_AUDIO' }) }),
  });
  await fn({ size: 200 });
  assert.equal(statuses.at(-1), '没听清，请再说一遍');
  assert.doesNotMatch(statuses.join('|'), /EMPTY_AUDIO|通话异常/);
});

test('AI 通话成句：限流与未知错误码也显示友好文案', async () => {
  const statuses = [];
  const { fn } = loadAiVoiceTurn({
    statuses,
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: 'RATE_LIMITED' }) }),
  });
  await fn({ size: 200 });
  assert.equal(statuses.at(-1), '当前人数较多，请稍后再试');
});

// ---------------------------------------------------------------- P29 证据契约

test('P29 voice-turn：旧 6 字段不变，新增 8 个证据字段均有确定值', async () => {
  const { res } = await invoke({
    engineResult: { content: '风扇已打开', actions: [], think: '', historyCount: 3, degraded: '' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.text, '打开风扇');
  assert.equal(res.body.reply, '风扇已打开');
  assert.equal(Buffer.from(res.body.audio, 'base64').toString(), 'mp3');
  assert.equal(res.body.contentType, 'audio/mpeg');
  assert.equal(res.body.pendingApproval, null);
  assert.equal(res.body.vision, false);
  for (const key of ['convId', 'turn', 'historyCount', 'asrCode', 'ttsCode', 'ttsFallback', 'visionCode', 'degraded']) {
    assert.ok(Object.prototype.hasOwnProperty.call(res.body, key), `缺少新证据字段 ${key}`);
  }
  assert.equal(res.body.convId, 'dm:2:7');
  assert.equal(res.body.historyCount, 3);
  assert.equal(res.body.turn, 2);
  assert.equal(res.body.asrCode, '');
  assert.equal(res.body.ttsCode, '');
  assert.equal(res.body.ttsFallback, '');
  assert.equal(res.body.visionCode, '');
  assert.equal(res.body.degraded, '');
});

test('P29 voice-turn：第 5 轮 historyCount=9 / turn=5 可从回包取证', async () => {
  const { res } = await invoke({
    engineResult: { content: '你叫李明，在做 P29 项目', actions: [], think: '', historyCount: 9, degraded: '' },
  });
  assert.equal(res.body.historyCount, 9);
  assert.equal(res.body.turn, 5);
});

test('P29 voice-turn：audio:\'\' 必带非空 ttsCode 且日志含 localCode/fallback', async () => {
  const warn = console.warn;
  const logs = [];
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  try {
    const { res } = await invoke({
      tts: {
        synthesize: async () => {
          throw Object.assign(new Error('本地与云端均不可用'), {
            code: 'TTS_UNAVAILABLE', localCode: 'TTS_LOCAL_FAILED', publicCode: 'TTS_UNAVAILABLE', cloudCode: '429',
          });
        },
      },
    });
    assert.equal(res.body.audio, '');
    assert.equal(res.body.contentType, '');
    assert.equal(res.body.ttsCode, 'TTS_UNAVAILABLE');
    assert.equal(res.body.ttsFallback, 'cloud');
    assert.equal(res.body.degraded, 'TTS_UNAVAILABLE');
    assert.ok(logs.some((line) => line.includes('TTS_UNAVAILABLE') && line.includes('localCode=TTS_LOCAL_FAILED')
      && line.includes('fallback=cloud')), '日志必须含对外码/localCode/fallback');
  } finally {
    console.warn = warn;
  }
});

test('P29 voice-turn：未回退云端时暴露本地根因码 TTS_LOCAL_NOT_CONFIGURED', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { res } = await invoke({
      tts: {
        synthesize: async () => {
          throw Object.assign(new Error('本地 TTS 未配置 harness 会话'), {
            code: 'TTS_UNAVAILABLE', localCode: 'TTS_LOCAL_NOT_CONFIGURED', publicCode: 'TTS_LOCAL_NOT_CONFIGURED',
          });
        },
      },
    });
    assert.equal(res.body.audio, '');
    assert.equal(res.body.ttsCode, 'TTS_LOCAL_NOT_CONFIGURED');
    assert.equal(res.body.ttsFallback, '');
    assert.equal(res.body.degraded, 'TTS_LOCAL_NOT_CONFIGURED');
  } finally {
    console.warn = warn;
  }
});

test('P29 voice-turn：兜底文案标记 degraded=LLM_FALLBACK，不伪装正常回复', async () => {
  const warn = console.warn;
  const logs = [];
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  try {
    const { res } = await invoke({ engineResult: { content: '抱歉，我暂时无法回复，请稍后再试。', actions: [], think: '' } });
    assert.equal(res.body.reply, '抱歉，我暂时无法回复，请稍后再试。');
    assert.equal(res.body.degraded, 'LLM_FALLBACK');
    assert.ok(logs.some((line) => line.includes('LLM 兜底') && line.includes('degraded=LLM_FALLBACK')));
  } finally {
    console.warn = warn;
  }
});

test('P29 voice-turn：视觉成功写 describeVideoFrame 日志；失败写 visionCode 不静默', async () => {
  const log = console.log;
  const warn = console.warn;
  const logs = [];
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  const frame = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
  try {
    const ok = await invoke({
      jsonPayload: { audio: Buffer.from('wav').toString('base64'), frame, question: '这是什么' },
      llm: { chat: async () => ({ content: '手里拿的是印有 P29 的红色杯子' }) },
      resolveModel: async () => null,
      visionModel: 'glm-5.3-flash',
    });
    assert.equal(ok.res.body.vision, true);
    assert.equal(ok.res.body.visionCode, '');
    assert.match(ok.engineCalls[0].systemPrompt, /【本轮视频画面】视觉模型观察到：/);
    assert.ok(logs.some((line) => line.includes('describeVideoFrame') && line.includes('红色杯子')
      && line.includes('convId=dm:2:7')), '成功日志须含模型/观察/convId');

    const bad = await invoke({
      jsonPayload: { audio: Buffer.from('wav').toString('base64'), frame, question: '这是什么' },
      llm: { chat: async () => { throw new Error('429'); } },
      resolveModel: async () => null,
    });
    assert.equal(bad.res.body.vision, false);
    assert.equal(bad.res.body.visionCode, 'VISION_FAILED');
    assert.equal(bad.res.body.degraded, 'VISION_FAILED');
    assert.ok(logs.some((line) => line.includes('visionCode=VISION_FAILED')));
  } finally {
    console.log = log;
    console.warn = warn;
  }
});

function invokeQuery({ pathname, url = pathname, method = 'GET', voiceConfig = null, harnessSession = null, fetchImpl = null, currentUserId = 2 }) {
  const res = fakeRes();
  const api = createAgentApi({
    db: {},
    store: { getAgentByUserId: async () => ({ userId: 7, enabled: true }) },
    memoryStore: {},
    service: {},
    isAdmin: async () => 0,
    currentUserId: async () => currentUserId,
    readBody: async () => ({}),
    readBinary: async () => Buffer.alloc(0),
    sendJson: (r, status, body) => { r.writeHead(status, {}); r.end(JSON.stringify(body)); },
    engine: null, toolsFor: null,
    voiceConfig, harnessSession,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return api({ method, url, headers: {} }, res, pathname).then(() => res);
}

test('P29 GET /api/agents/voice/config：登录可读、只回布尔/路径、不含密钥', async () => {
  const snapshot = {
    asr: { mode: 'local', configured: true, baseUrlSet: true },
    tts: { mode: 'local', configured: true, baseUrlSet: true, path: '/api/v1/voice/tts', fallbackCloud: true },
    harness: { sharedSession: true, sameBaseUrl: true },
    vision: { model: 'glm-5.3-flash' }, maxHistory: 20,
  };
  const ok = await invokeQuery({ pathname: '/api/agents/voice/config', voiceConfig: () => snapshot });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, snapshot);
  assert.doesNotMatch(JSON.stringify(ok.body), /password|token|apiKey|secret/i);
  const unauthorized = await invokeQuery({ pathname: '/api/agents/voice/config', currentUserId: 0 });
  assert.equal(unauthorized.status, 401);
});

test('P29 GET /api/agents/voice/modes：共享 JWT 代理 harness，失败回 502 且不回传 token', async () => {
  const calls = [];
  const harnessSession = {
    baseUrl: 'http://harness.test/',
    isConfigured: () => true,
    getToken: async () => 'jwt-shared',
  };
  const ok = await invokeQuery({
    pathname: '/api/agents/voice/modes',
    harnessSession,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ tts_enabled: true, asr: { current: 'faster-whisper' }, token: 'must-not-leak' }) };
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.tts_enabled, true);
  assert.equal(ok.body.asr.current, 'faster-whisper');
  assert.equal(calls[0].url, 'http://harness.test/api/v1/voice/modes');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer jwt-shared');
  assert.doesNotMatch(JSON.stringify(ok.body), /must-not-leak|jwt-shared/);

  const notConfigured = await invokeQuery({ pathname: '/api/agents/voice/modes' });
  assert.equal(notConfigured.status, 502);
  assert.equal(notConfigured.body.code, 'HARNESS_AUTH_NOT_CONFIGURED');
});

