'use strict';

/**
 * 智能体相关 HTTP 接口。由 lib/services/api.js 在路由链中调用。
 * 返回的 boolean 表示是否已消费该请求。
 */

const { voiceConfigSnapshot } = require('../config');
const { asrCodeOf } = require('./asr-provider');
const { ttsPublicCode } = require('./tts-provider');
const { toSpeechText } = require('./speech-text');
const { MODEL_PRESETS } = require('./model-presets');

const FLOW_NODE_TYPES = new Set(['start', 'context', 'model', 'tools', 'tool', 'condition', 'reply', 'approval', 'end']);

/** P29：兜底文案必须被标记为降级，不能当「正常回复」通过 A4-1。 */
const FALLBACK_TEXTS = new Set([
  '抱歉，我暂时无法回复，请稍后再试。',
  '刚才没听清，请再说一遍。',
]);
const DEFAULT_VISION_MODEL = 'glm-5.3-flash';

/** 管理员保存流程时做白名单清洗：只保留可执行节点与连线，不接收任意代码。 */
function normalizeFlowDefinition(definition) {
  const source = definition && typeof definition === 'object' ? definition : {};
  const nodes = Array.isArray(source.nodes) ? source.nodes.slice(0, 60) : [];
  const edges = Array.isArray(source.edges) ? source.edges.slice(0, 120) : [];
  const cleanNodes = nodes.filter((node) => node && FLOW_NODE_TYPES.has(String(node.type)))
    .map((node) => ({
      id: String(node.id || '').slice(0, 60),
      type: String(node.type),
      name: String(node.name || node.type).slice(0, 80),
      x: Number(node.x) || 0, y: Number(node.y) || 0,
      params: node.params && typeof node.params === 'object' && !Array.isArray(node.params)
        ? node.params : {},
    }))
    .filter((node) => node.id);
  const ids = new Set(cleanNodes.map((node) => node.id));
  const cleanEdges = edges.filter((edge) => edge && ids.has(String(edge.from)) && ids.has(String(edge.to)))
    .map((edge) => ({
      from: String(edge.from), to: String(edge.to),
      label: String(edge.label || '').slice(0, 30),
    }));
  return { nodes: cleanNodes, edges: cleanEdges };
}

/** 视频通话帧：只接受常见图片 data URL，限制 800KB，避免撑爆请求体/模型上下文。 */
function parseVideoFrame(dataUrl) {
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > 800 * 1024) return null;
  return { buffer, dataUrl: `data:image/${match[1]};base64,${match[2]}` };
}

/** 先让视觉模型看一眼画面，再把观察结果并入智能体本轮系统提示词。 */
async function describeVideoFrame({ llm, resolveModel, visionModel, frame, question }) {
  if (!llm?.chat || !frame) return '';
  const modelOptions = typeof resolveModel === 'function'
    ? await resolveModel(visionModel).catch(() => null) : null;
  const response = await llm.chat({
    ...(modelOptions || {}),
    model: visionModel,
    messages: [
      { role: 'system', content: '你在视频通话中帮用户看画面。用简短中文客观描述与问题相关的可见内容，看不清就直说，不要编造。' },
      { role: 'user', content: [
        { type: 'text', text: String(question || '请描述你现在看到的画面').slice(0, 300) },
        // OpenAI 兼容标准格式：image_url.url 收 data URL；智谱 glm-5.3-flash 实测只接受这种对象形式。
        { type: 'image_url', image_url: { url: frame.dataUrl } },
      ] },
    ],
    temperature: 0.2,
    maxTokens: 300,
  });
  return String(response?.content || '').trim();
}

function createAgentApi({ db, store, memoryStore, service, isAdmin, currentUserId, readBody, readBinary, sendJson, createMcpClient, rag, avatarDir = null, modelStore = null, llmConfig = {}, approvalStore, decideApproval, flowStore = null, engine = null, toolsFor = null, appendMessage = null, llm = null, resolveModel = null, asr = null, tts = null, harnessSession = null, voiceConfig = null, fetchImpl = globalThis.fetch }) {
  if (!db || !store || !service || !isAdmin || !sendJson) throw new Error('agent api 缺少依赖');

  // 所有 ASR 入口统一走 provider（本地优先）；未注入 provider 的嵌入场景保留直连云端的能力。
  async function transcribeAudio(audio, mimeType) {
    if (asr?.transcribe) return asr.transcribe(audio, { mimeType });
    return service.transcribe(audio, {
      baseUrl: llmConfig.baseUrl, apiKey: llmConfig.apiKey,
      model: llmConfig.asrModel || 'glm-asr-2512', mimeType,
    });
  }

  // 与 transcribeAudio 对称：所有 TTS 入口统一走 provider（本地 harness 优先），
  // 未注入 provider 的嵌入场景保留原有云端直连行为，voice-turn 回包结构不变。
  async function synthesizeSpeech(text, { voice } = {}) {
    if (tts?.synthesize) return tts.synthesize(text, { voice });
    return service.synthesize(text, {
      baseUrl: llmConfig.baseUrl, apiKey: llmConfig.apiKey,
      model: llmConfig.ttsModel || 'glm-tts', voice: voice || llmConfig.ttsVoice || 'female',
    });
  }

  function adminOnly(req, res) {
    return Promise.resolve(isAdmin(req)).then((id) => {
      if (!id) sendJson(res, 403, { error: 'FORBIDDEN', message: '需要管理员权限' });
      return Boolean(id);
    });
  }

  function idOf(req) {
    try {
      return Number(new URL(req.url || '/', 'http://localhost').searchParams.get('id'));
    } catch {
      return Number.NaN;
    }
  }

  async function handle(req, res, pathname) {
    const method = req.method || 'GET';

    // ---------- 人工确认（LangGraph interrupt）----------
    if (pathname.startsWith('/api/agents/approvals')) {
      const userId = currentUserId ? await currentUserId(req) : 0;
      if (!userId) { sendJson(res, 401, { error: 'UNAUTHORIZED' }); return true; }
      if (pathname === '/api/agents/approvals' && method === 'GET') {
        const convId = new URL(req.url || '/', 'http://localhost').searchParams.get('convId') || '';
        if (approvalStore?.ready) await approvalStore.ready;
        sendJson(res, 200, { approvals: approvalStore?.list({ userId, convId }) || [] });
        return true;
      }
      const match = /^\/api\/agents\/approvals\/([a-f0-9]+)\/decide$/.exec(pathname);
      if (match && method === 'POST') {
        if (!decideApproval) { sendJson(res, 503, { error: 'APPROVAL_DISABLED' }); return true; }
        try {
          const body = await readBody(req);
          const decision = body.decision === 'approve' ? 'approve' : body.decision === 'reject' ? 'reject' : '';
          if (!decision) { sendJson(res, 400, { error: 'BAD_DECISION' }); return true; }
          const result = await decideApproval({ id: match[1], decision, by: userId });
          if (!result.ok) {
            const status = result.error === 'FORBIDDEN' ? 403
              : result.error === 'EXPIRED' || result.error === 'NOT_FOUND' ? 410
                : 409;
            sendJson(res, status, { error: result.error });
            return true;
          }
          sendJson(res, 200, { ok: true, content: result.result?.content || '' });
        } catch (err) {
          sendJson(res, 500, { error: 'APPROVAL_FAILED', message: err?.message || '确认失败' });
        }
        return true;
      }
      sendJson(res, 404, { error: 'NOT_FOUND' });
      return true;
    }

    if (pathname === '/api/agents' && method === 'GET') {
      sendJson(res, 200, { agents: await store.listPublicAgents() });
      return true;
    }

    // ---------- P29：语音配置只读诊断（登录用户可读，只回布尔/路径，无密钥/JWT）----------
    if (pathname === '/api/agents/voice/config' && method === 'GET') {
      const userId = currentUserId ? await currentUserId(req) : 0;
      if (!userId) { sendJson(res, 401, { error: 'UNAUTHORIZED' }); return true; }
      const snapshot = typeof voiceConfig === 'function' ? voiceConfig() : voiceConfig;
      sendJson(res, 200, snapshot || voiceConfigSnapshot({}));
      return true;
    }

    // ---------- P29：用共享 harness JWT 代理 /voice/modes，作为 A4-4 同源证据 ----------
    if (pathname === '/api/agents/voice/modes' && method === 'GET') {
      const userId = currentUserId ? await currentUserId(req) : 0;
      if (!userId) { sendJson(res, 401, { error: 'UNAUTHORIZED' }); return true; }
      if (!harnessSession?.isConfigured?.()) {
        sendJson(res, 502, { error: 'VOICE_MODES_UNAVAILABLE', code: 'HARNESS_AUTH_NOT_CONFIGURED' });
        return true;
      }
      try {
        const token = await harnessSession.getToken();
        const base = String(harnessSession.baseUrl || '').replace(/\/$/, '');
        const response = await fetchImpl(`${base}/api/v1/voice/modes`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10_000) : undefined,
        });
        if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { code: 'HARNESS_MODES_FAILED' });
        const data = await response.json();
        // 白名单透传，避免 harness 未来把 token/配置原文塞进响应时被带出。
        const asr = data?.asr && typeof data.asr === 'object' ? data.asr : {};
        sendJson(res, 200, {
          tts_enabled: data?.tts_enabled === true || data?.ttsEnabled === true,
          asr: {
            current: String(asr.current ?? data?.asr_current ?? ''),
            ...(typeof asr.mode === 'string' ? { mode: asr.mode.slice(0, 40) } : {}),
            ...(typeof asr.configured === 'boolean' ? { configured: asr.configured } : {}),
          },
        });
      } catch (err) {
        sendJson(res, 502, { error: 'VOICE_MODES_UNAVAILABLE', code: err?.code || 'HARNESS_MODES_FAILED' });
      }
      return true;
    }

    // ---------- AI 语音/视频电话：ASR（可选画面）→ 智能体回复 → TTS ----------
    if (pathname === '/api/agents/voice-turn' && method === 'POST') {
      const url = new URL(req.url || '/', 'http://localhost');
      const agentUserId = Number(url.searchParams.get('agentUserId'));
      const userId = currentUserId ? await currentUserId(req) : 0;
      if (!userId) { sendJson(res, 401, { error: 'UNAUTHORIZED' }); return true; }
      if (!agentUserId || !engine || !toolsFor) { sendJson(res, 400, { error: 'BAD_REQUEST' }); return true; }
      try {
        // P29：本轮全部证据字段先给默认值，任何失败分支都带可读错误码，禁止静默空音频。
        let asrCode = '';
        let visionCode = '';
        let ttsCode = '';
        let ttsFallback = '';
        let historyCount = 0;
        let turn = 1;
        let degraded = '';
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim();
        let payload = {};
        let audio;
        let mimeType = contentType || 'audio/wav';
        if (contentType === 'application/json') {
          // 视频通话：音频与一帧画面一起提交；旧版纯 audio/wav 请求保持兼容。
          const raw = await readBinary(req, 2 * 1024 * 1024);
          try { payload = JSON.parse(raw.toString('utf8')) || {}; } catch { payload = {}; }
          audio = Buffer.from(String(payload.audio || ''), 'base64');
          mimeType = String(payload.mimeType || 'audio/wav');
        } else {
          audio = await readBinary(req);
        }
        // 「问它看到什么」按钮只发 question + frame、没有音频：跳过 ASR，
        // 直接用 question 走视觉+引擎回复，不再误报 EMPTY_AUDIO。
        const questionOnly = !audio?.length && Boolean(String(payload.question || '').trim());
        if (!audio?.length && !questionOnly) { sendJson(res, 400, { error: 'EMPTY_AUDIO', message: '没听清，请再说一遍' }); return true; }
        let text = '';
        try {
          text = questionOnly ? String(payload.question).trim() : await transcribeAudio(audio, mimeType);
        } catch (err) {
          // ASR 失败时回填可读码，外层 502 回包与日志都能定位到本地/云端哪一段。
          throw Object.assign(err instanceof Error ? err : new Error('语音识别失败'), {
            asrCode: asrCodeOf(err),
          });
        }
        if (!text.trim()) {
          sendJson(res, 200, { text: '', reply: '刚才没听清，请再说一遍。', audio: '', contentType: '' });
          return true;
        }
        const agent = await store.getAgentByUserId(agentUserId);
        if (!agent || !agent.enabled) { sendJson(res, 404, { error: 'AGENT_NOT_FOUND' }); return true; }
        const convId = `dm:${Math.min(userId, agentUserId)}:${Math.max(userId, agentUserId)}`;
        if (appendMessage) {
          await appendMessage(db, {
            convId, senderId: userId, kind: 'text', content: text,
            meta: questionOnly ? { voiceCall: true, questionOnly: true } : { voiceCall: true, voiceAsr: true },
          }).catch(() => {});
        }
        // 视频模式下把当前画面交给视觉模型看一眼，再把观察结果并入本轮提示词；
        // 视觉失败只降级为纯语音，不阻断通话，但必须留下 visionCode 与日志（A5-7）。
        let visionPrompt = '';
        const frame = parseVideoFrame(payload.frame);
        if (frame) {
          const visionModel = llmConfig.visionModel || DEFAULT_VISION_MODEL;
          try {
            const seen = await describeVideoFrame({
              llm, resolveModel, visionModel,
              frame, question: payload.question || text,
            });
            if (seen) {
              visionPrompt = `\n\n【本轮视频画面】视觉模型观察到：${seen.slice(0, 500)}。请结合画面回答用户刚才的话。`;
              // 观察摘录 ≤300 字，绝不打印 data URL（安全红线）。
              console.log(`[voice-turn] describeVideoFrame model=${visionModel} convId=${convId} 观察="${seen.slice(0, 300)}"`);
            } else {
              visionCode = 'VISION_EMPTY';
              console.warn(`[voice-turn] 视觉观察为空，降级为纯语音: visionCode=VISION_EMPTY convId=${convId} model=${visionModel}`);
            }
          } catch (err) {
            visionCode = 'VISION_FAILED';
            console.warn(`[voice-turn] 视觉识别失败，降级为纯语音: visionCode=VISION_FAILED convId=${convId} model=${visionModel}`,
              String(err?.message || err).slice(0, 200));
          }
        }
        const result = await engine.reply({
          agent, convId, userId, tools: toolsFor(agent),
          ...(visionPrompt ? { systemPrompt: `${agent.systemPrompt || '你是一个友善的助手。'}${visionPrompt}` } : {}),
        });
        const reply = String(result?.content || '').trim() || '抱歉，我暂时无法回复，请稍后再试。';
        historyCount = Number(result?.historyCount) || 0;
        // turn = Math.floor(historyCount/2)+1：第 N 轮请求时历史应为 2N-1 条。
        turn = historyCount > 0 ? Math.floor(historyCount / 2) + 1 : 1;
        console.log(`[voice-turn] history convId=${convId} count=${historyCount} turn=${turn}`);

        const engineDegraded = String(result?.degraded || '');
        if (FALLBACK_TEXTS.has(reply) || engineDegraded) {
          degraded = engineDegraded && engineDegraded !== 'EMPTY_REPLY' ? engineDegraded : 'LLM_FALLBACK';
          console.warn(`[voice-turn] LLM 兜底 convId=${convId} degraded=${degraded}`);
        }
        if (appendMessage) {
          await appendMessage(db, {
            convId, senderId: agentUserId, kind: 'text', content: reply,
            meta: { voiceCall: true, ...(result?.think ? { think: result.think } : {}) },
          }).catch(() => {});
        }
        let audioBase64 = '';
        let audioContentType = '';
        if (!result?.pendingApproval) {
          try {
            // P29：朗读前剥离 Markdown 记号，避免把 **、#、` 等当字念出来；落库仍为原文。
            const spoken = await synthesizeSpeech(toSpeechText(reply).slice(0, 200));
            audioBase64 = spoken.buffer.toString('base64');
            audioContentType = spoken.contentType;
            ttsFallback = spoken?.fallback === 'cloud' ? 'cloud' : '';
          } catch (err) {
            // 禁止静默伪装成功：必须留含 errorCode/localCode/fallback 的日志，再回 audio:'' 降级为文字。
            ttsCode = ttsPublicCode(err);
            ttsFallback = err?.cloudCode ? 'cloud' : '';
            console.warn(`[voice-turn] TTS 失败 convId=${convId} code=${ttsCode}`
              + ` localCode=${err?.localCode || ''} cloudCode=${err?.cloudCode || ''} fallback=${ttsFallback || 'none'}`,
              String(err?.message || err).slice(0, 200));
          }
        } else {
          // 等待人工确认时本轮不合成；audio:'' 仍带码，避免被误判为「TTS 静默成功」。
          ttsCode = 'TTS_UNAVAILABLE';
          console.warn(`[voice-turn] TTS 未执行 convId=${convId} code=TTS_UNAVAILABLE reason=PENDING_APPROVAL`);
        }
        if (asrCode) degraded = degraded || 'ASR_FAILED';
        if (visionCode === 'VISION_FAILED') degraded = degraded || 'VISION_FAILED';
        if (ttsCode) degraded = degraded || ttsCode;

        const pendingApproval = result?.pendingApproval
          ? { id: result.pendingApproval.id, convId, reason: result.pendingApproval.reason }
          : null;
        // 旧 6 字段保持不变；新 8 字段为附加，前端既有播放/落库流程不改。
        sendJson(res, 200, {
          text, reply, audio: audioBase64, contentType: audioContentType, pendingApproval,
          vision: Boolean(visionPrompt),
          convId, turn, historyCount, asrCode, ttsCode, ttsFallback, visionCode, degraded,
          // P32：「换模型不生效」核查证据——回包带出本轮真实使用的模型名。
          model: agent.model || '', modelBaseUrl: resolveModel
            ? (await resolveModel(agent.model).catch(() => null))?.baseUrl || '' : '',
        });
      } catch (err) {
        const busy = err?.status === 429;
        if (err?.asrCode) {
          console.warn(`[voice-turn] ASR 失败 code=${err.asrCode} agentUserId=${agentUserId}`,
            String(err?.message || err).slice(0, 200));
        }
        sendJson(res, busy ? 429 : 502, {
          error: busy ? 'RATE_LIMITED' : 'VOICE_TURN_FAILED',
          message: busy ? '当前人数较多，请稍后再试' : (err?.message || '语音通话处理失败'),
          ...(err?.asrCode ? { asrCode: err.asrCode } : {}),
        });
      }
      return true;
    }

    if (pathname === '/api/agents/transcribe' && method === 'POST') {
      try {
        const audio = await readBinary(req);
        const mimeType = (req.headers['content-type'] || 'audio/wav').split(';')[0];
        const text = await transcribeAudio(audio, mimeType);
        sendJson(res, 200, { text });
      } catch (err) {
        sendJson(res, 502, { error: 'TRANSCRIBE_FAILED', message: err?.message || '语音识别失败' });
      }
      return true;
    }

    if (pathname === '/api/agents/tts' && method === 'POST') {
      try {
        const body = await readBody(req);
        const { buffer, contentType } = await synthesizeSpeech(toSpeechText(body.text || ''), { voice: body.voice });
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
        res.end(buffer);
      } catch (err) {
        sendJson(res, 502, {
          error: 'TTS_FAILED', code: err?.code || 'TTS_UNAVAILABLE',
          message: err?.message || '语音合成失败',
        });
      }
      return true;
    }

    const adminRoute = pathname.startsWith('/api/admin/agents')
      || pathname.startsWith('/api/admin/skills')
      || pathname.startsWith('/api/admin/mcp')
      || pathname.startsWith('/api/admin/models')
      || pathname.startsWith('/api/admin/memories')
      || pathname.startsWith('/api/admin/flows')
      || pathname.startsWith('/api/admin/knowledge');
    if (!adminRoute) return false;
    if (!(await adminOnly(req, res))) return true;

    // 智能体头像上传：二进制落 avatars 目录，同步 users.avatar_url / agents.avatar_url
    if (pathname === '/api/admin/agents/avatar' && method === 'POST') {
      const handler = require('./avatar-upload').createAvatarHandler({ db, store, sendJson, readBinary, avatarDir });
      return handler(req, res);
    }
    // ---------- 知识库（AnythingLLM RAG） ----------
    if (pathname === '/api/admin/knowledge' && method === 'GET') {
      if (!rag?.configured) {
        sendJson(res, 200, { configured: false, workspaces: [], documents: [] });
        return true;
      }
      try {
        const workspaces = await rag.listWorkspaces();
        const slug = String(new URL(req.url || '/', 'http://localhost').searchParams.get('workspace') || 'jinglei-kb');
        const documents = await rag.listDocuments(slug);
        sendJson(res, 200, { configured: true, workspaces, documents, workspace: slug });
      } catch (err) {
        sendJson(res, 502, { error: 'KNOWLEDGE_FAILED', message: err?.message || '知识库请求失败' });
      }
      return true;
    }

    if (pathname === '/api/admin/knowledge/add' && method === 'POST') {
      if (!rag?.configured) { sendJson(res, 400, { error: 'NOT_CONFIGURED', message: '知识库未配置' }); return true; }
      try {
        const body = await readBody(req);
        const title = String(body.title || 'knowledge.txt').slice(0, 180);
        const text = String(body.text || '').slice(0, 200000);
        if (!text.trim()) { sendJson(res, 400, { error: 'EMPTY_TEXT', message: '内容不能为空' }); return true; }
        const result = await rag.addText(text, title);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 502, { error: 'KNOWLEDGE_FAILED', message: err?.message || '入库失败' });
      }
      return true;
    }

    if (pathname === '/api/admin/knowledge/delete' && method === 'POST') {
      if (!rag?.configured) { sendJson(res, 400, { error: 'NOT_CONFIGURED', message: '知识库未配置' }); return true; }
      try {
        const body = await readBody(req);
        const docId = String(body.docId || body.id || '').slice(0, 200);
        if (!docId) { sendJson(res, 400, { error: 'BAD_ID', message: '缺少文档 ID' }); return true; }
        const ws = String(body.workspace || 'jinglei-kb').slice(0, 100);
        await rag.deleteDocument(docId, ws);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 502, { error: 'KNOWLEDGE_FAILED', message: err?.message || '删除失败' });
      }
      return true;
    }

    if (pathname === '/api/admin/knowledge/update' && method === 'POST') {
      if (!rag?.configured) { sendJson(res, 400, { error: 'NOT_CONFIGURED', message: '知识库未配置' }); return true; }
      try {
        const body = await readBody(req);
        const docId = String(body.docId || body.id || '').slice(0, 200);
        const text = String(body.text || '').slice(0, 200000);
        const title = String(body.title || 'knowledge.txt').slice(0, 180);
        if (!docId) { sendJson(res, 400, { error: 'BAD_ID', message: '缺少文档 ID' }); return true; }
        if (!text.trim()) { sendJson(res, 400, { error: 'EMPTY_TEXT', message: '内容不能为空' }); return true; }
        const ws = String(body.workspace || 'jinglei-kb').slice(0, 100);
        const result = await rag.updateDocument(docId, text, title, ws);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 502, { error: 'KNOWLEDGE_FAILED', message: err?.message || '更新失败' });
      }
      return true;
    }

    if (pathname === '/api/admin/knowledge/query' && method === 'POST') {
      if (!rag?.configured) { sendJson(res, 400, { error: 'NOT_CONFIGURED', message: '知识库未配置' }); return true; }
      try {
        const body = await readBody(req);
        const result = await rag.query(String(body.query || '').slice(0, 2000), { mode: 'query' });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 502, { error: 'KNOWLEDGE_FAILED', message: err?.message || '检索失败' });
      }
      return true;
    }

    // MCP 一键安装：npx/uvx 预拉取包；本地 node/python 项目安装依赖
    if (/^\/api\/admin\/mcp\/\d+\/install$/.test(pathname) && method === 'POST') {
      const id = Number(pathname.split('/')[4]);
      const s = (await store.listMcpServers()).find((x) => Number(x.id) === id);
      if (!s) { sendJson(res, 404, { error: 'NOT_FOUND' }); return true; }
      const { spawnSync } = require('node:child_process');
      const path = require('node:path');
      const fs = require('node:fs');
      let cmd = 'npm', args = ['install', '--include=dev', '--ignore-scripts']; // 跳过 prepare：成品 dist 已在卷里，源码常缺 tsconfig
      let cwd = s.cwd || undefined;
      if (s.command === 'npx' || s.command === 'uvx') {
        const pkg = (s.args || []).find((a) => !String(a).startsWith('-'));
        if (!pkg) { sendJson(res, 400, { error: 'NO_PACKAGE', message: '参数中缺少包名' }); return true; }
        cmd = s.command; args = ['-y', pkg, '--help'];
      } else {
        const script = (s.args || []).find((a) => String(a).endsWith('.js'));
        if (!cwd && script) cwd = path.dirname(path.dirname(script));
        if (s.command === 'python' && fs.existsSync(path.join(cwd || '.', 'requirements.txt'))) {
          cmd = 'python'; args = ['-m', 'pip', 'install', '-r', 'requirements.txt'];
        }
      }
      const r = spawnSync(cmd, args, {
        cwd, env: { ...process.env, ...(s.env || {}) },
        encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024,
      });
      const log = String(r.stdout || '') + String(r.stderr || '');
      sendJson(res, r.status === 0 ? 200 : 500, { ok: r.status === 0, log: log.slice(-6000) });
      return true;
    }

    if (pathname === '/api/admin/agents/models' && method === 'GET') {
      const models = modelStore ? await modelStore.available() : [];
      // 未配置任何模型时给一个最小可用兜底，避免智能体表单空下拉
      const fallback = models.length ? [] : ['glm-5.3-flash'];
      sendJson(res, 200, { models: Array.from(new Set([...models, ...fallback])) });
      return true;
    }

    // ---------- 模型配置管理（独立页面） ----------
    // 预设供应商：选中即自动填好 Base URL 与常见模型，用户只需填 API Key。
    // 参考同机 harness 的 /api/v1/models/presets；全是公开 URL，不含任何密钥。
    if (pathname === '/api/admin/models/presets' && method === 'GET') {
      sendJson(res, 200, { presets: MODEL_PRESETS });
      return true;
    }
    if (pathname === '/api/admin/models' && method === 'GET') {
      sendJson(res, 200, { providers: modelStore ? await modelStore.list() : [] });
      return true;
    }
    if (pathname === '/api/admin/models' && method === 'POST') {
      try {
        const body = await readBody(req);
        const patch = {
          name: body.name, baseUrl: body.baseUrl, apiKey: body.apiKey,
          models: Array.isArray(body.models) ? body.models : [],
          enabled: body.enabled !== false, isDefault: !!body.isDefault,
        };
        const p = body.id ? await modelStore.update(Number(body.id), patch) : await modelStore.create(patch);
        sendJson(res, 200, { ok: true, provider: p });
      } catch (err) { sendJson(res, 400, { error: 'SAVE_FAILED', message: err?.message }); }
      return true;
    }
    if (pathname === '/api/admin/models' && method === 'DELETE') {
      try { await modelStore.remove(idOf(req)); sendJson(res, 200, { ok: true }); }
      catch (err) { sendJson(res, 400, { error: 'DELETE_FAILED', message: err?.message }); }
      return true;
    }
    if (pathname === '/api/admin/models/refresh' && method === 'POST') {
      const body = await readBody(req);
      const row = body.id ? await modelStore.raw(Number(body.id)) : null;
      if (body.id && !row) { sendJson(res, 404, { error: 'NOT_FOUND' }); return true; }
      const baseUrl = String(body.baseUrl || row?.base_url || '').replace(/\/$/, '');
      const apiKey = String(body.apiKey || row?.api_key || '');
      if (!baseUrl || !apiKey) { sendJson(res, 400, { error: 'BAD_PARAMS', message: 'Base URL 与密钥必填' }); return true; }
      try {
        const u = `${baseUrl}/models`;
        const r = await fetch(u, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const models = (Array.isArray(data?.data) ? data.data : []).map((m) => m.id).filter(Boolean);
        // 只更新「官方可选」缓存，不覆盖项目已配置的使用范围
        if (row) await modelStore.update(row.id, { fetchedModels: models });
        sendJson(res, 200, { ok: true, models, configured: row ? JSON.parse(row.models_json || '[]') : [] });
      } catch (err) { sendJson(res, 502, { error: 'REFRESH_FAILED', message: err?.message }); }
      return true;
    }
    if (pathname === '/api/admin/models/test' && method === 'POST') {
      const body = await readBody(req);
      const row = body.id ? await modelStore.raw(Number(body.id)) : null;
      const baseUrl = String(body.baseUrl || row?.base_url || '').replace(/\/$/, '');
      const apiKey = String(body.apiKey || row?.api_key || '');
      const model = String(body.model || (row ? JSON.parse(row.models_json || '[]')[0] : '') || '');
      if (!baseUrl || !apiKey || !model) { sendJson(res, 400, { error: 'BAD_PARAMS', message: 'Base URL、密钥与测试模型必填' }); return true; }
      try {
        const r = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: '回复 OK' }], max_tokens: 8 }),
          signal: AbortSignal.timeout(20000),
        });
        const text = await r.text();
        sendJson(res, r.ok ? 200 : 502, { ok: r.ok, status: r.status, detail: text.slice(0, 300) });
      } catch (err) { sendJson(res, 502, { ok: false, message: err?.message }); }
      return true;
    }

    // ---------- P24：管理员可视化流程编排 ----------
    if (pathname.startsWith('/api/admin/flows')) {
      if (!flowStore) { sendJson(res, 503, { error: 'FLOW_DISABLED' }); return true; }
      try {
        if (pathname === '/api/admin/flows' && method === 'GET') {
          sendJson(res, 200, { flows: await flowStore.list() });
          return true;
        }
        if (pathname === '/api/admin/flows' && method === 'POST') {
          const body = await readBody(req);
          const definition = normalizeFlowDefinition(body.definition);
          const flow = await flowStore.create({
            name: body.name, agentUserId: body.agentUserId, definition, enabled: body.enabled !== false,
          });
          sendJson(res, 200, { ok: true, flow });
          return true;
        }
        if (pathname === '/api/admin/flows/update' && method === 'POST') {
          const body = await readBody(req);
          const patch = { name: body.name, enabled: body.enabled };
          if (body.agentUserId !== undefined) patch.agentUserId = body.agentUserId;
          if (body.definition !== undefined) patch.definition = normalizeFlowDefinition(body.definition);
          const flow = await flowStore.update(Number(body.id), patch);
          if (!flow) { sendJson(res, 404, { error: 'NOT_FOUND' }); return true; }
          sendJson(res, 200, { ok: true, flow });
          return true;
        }
        if (pathname === '/api/admin/flows/delete' && method === 'POST') {
          const body = await readBody(req);
          await flowStore.remove(Number(body.id));
          sendJson(res, 200, { ok: true });
          return true;
        }
      } catch (err) {
        sendJson(res, 400, { error: 'FLOW_FAILED', message: err?.message || '流程操作失败' });
        return true;
      }
      sendJson(res, 404, { error: 'NOT_FOUND' });
      return true;
    }

    // ---------- P21：智能体记忆（按用户 + 智能体隔离） ----------
    if (pathname === '/api/admin/memories/users' && method === 'GET') {
      try {
        // 记忆按「用户 + 智能体」隔离；网关/系统账号也可能产生记忆，不能只列普通账号，
        // 否则管理页会误以为记忆丢失。只排除智能体自己的聊天身份。
        const rows = await db.prepare("SELECT id,name,phone,email,account_type FROM users WHERE account_type<>3 ORDER BY id LIMIT 500").all();
        sendJson(res, 200, { users: rows.map((u) => ({
          id: Number(u.id), name: u.name || '', phone: u.phone || '', email: u.email || '',
          accountType: Number(u.account_type) || 1,
        })) });
      } catch (err) { sendJson(res, 400, { error: 'USERS_FAILED', message: err?.message }); }
      return true;
    }
    if (pathname === '/api/admin/memories' && method === 'GET') {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const userId = url.searchParams.get('userId') || '';
        const agentUserId = url.searchParams.get('agentUserId') || '';
        sendJson(res, 200, { memories: await memoryStore.list({ userId, agentUserId }) });
      } catch (err) { sendJson(res, 400, { error: 'LIST_FAILED', message: err?.message }); }
      return true;
    }
    if (pathname === '/api/admin/memories' && method === 'POST') {
      try {
        const body = await readBody(req);
        const memory = await memoryStore.create({ userId: body.userId, agentUserId: body.agentUserId, content: body.content });
        sendJson(res, 200, { ok: true, memory });
      } catch (err) { sendJson(res, 400, { error: 'CREATE_FAILED', message: err?.message || '新增失败' }); }
      return true;
    }
    if (pathname === '/api/admin/memories/update' && method === 'POST') {
      try {
        const body = await readBody(req);
        const memory = await memoryStore.update(Number(body.id), {
          content: body.content, userId: body.userId, agentUserId: body.agentUserId,
        });
        sendJson(res, 200, { ok: true, memory });
      } catch (err) { sendJson(res, 400, { error: 'UPDATE_FAILED', message: err?.message || '更新失败' }); }
      return true;
    }
    if (pathname === '/api/admin/memories/delete' && method === 'POST') {
      try {
        const body = await readBody(req);
        await memoryStore.remove(Number(body.id), { userId: body.userId, agentUserId: body.agentUserId });
        sendJson(res, 200, { ok: true });
      } catch (err) { sendJson(res, 400, { error: 'DELETE_FAILED', message: err?.message || '删除失败' }); }
      return true;
    }

    if (pathname === '/api/admin/agents' && method === 'GET') {
      sendJson(res, 200, { agents: await store.listAgents() });
      return true;
    }
    if (pathname === '/api/admin/agents' && method === 'POST') {
      try {
        const body = await readBody(req);
        const patch = {
          name: body.name, description: body.description, avatarUrl: body.avatarUrl,
          systemPrompt: body.systemPrompt, model: body.model, temperature: body.temperature,
          maxTokens: body.maxTokens, tools: body.tools, welcomeMessage: body.welcomeMessage,
          automation: body.automation, memoryRules: body.memoryRules, enabled: body.enabled,
        };
        const agent = body.id
          ? await service.updateAgentAccount(db, store, Number(body.id), patch)
          : await service.createAgentAccount(db, store, { ...patch, createdBy: body.createdBy });
        sendJson(res, 200, { ok: true, agent });
      } catch (err) {
        sendJson(res, 400, { error: 'AGENT_SAVE_FAILED', message: err?.message || '保存失败' });
      }
      return true;
    }
    if (pathname === '/api/admin/agents' && method === 'DELETE') {
      const id = idOf(req);
      if (!id) { sendJson(res, 400, { error: 'BAD_ID' }); return true; }
      const hard = new URL(req.url || '/', 'http://localhost').searchParams.get('hard') === '1';
      const result = await service.deleteAgentAccount(db, store, id, { hard });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    if (pathname === '/api/admin/skills' && method === 'GET') {
      sendJson(res, 200, { skills: await store.listSkills() });
      return true;
    }
    if (pathname === '/api/admin/skills' && method === 'POST') {
      const body = await readBody(req);
      const patch = { name: body.name, description: body.description, content: body.content, enabled: body.enabled };
      const skill = body.id ? await store.updateSkill(Number(body.id), patch) : await store.createSkill(patch);
      sendJson(res, 200, { ok: true, skill });
      return true;
    }
    if (pathname === '/api/admin/skills' && method === 'DELETE') {
      await store.deleteSkill(idOf(req));
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/admin/mcp' && method === 'GET') {
      sendJson(res, 200, { servers: await store.listMcpServers() });
      return true;
    }
    if (pathname === '/api/admin/mcp' && method === 'POST') {
      const body = await readBody(req);
      const patch = {
        name: body.name, command: body.command, args: body.args, cwd: body.cwd,
        env: body.env, enabled: body.enabled, tools: body.tools,
      };
      const server = body.id
        ? await store.updateMcpServer(Number(body.id), patch)
        : await store.createMcpServer(patch);
      sendJson(res, 200, { ok: true, server });
      return true;
    }
    if (pathname === '/api/admin/mcp' && method === 'DELETE') {
      await store.deleteMcpServer(idOf(req));
      sendJson(res, 200, { ok: true });
      return true;
    }
    const refreshMatch = pathname.match(/^\/api\/admin\/mcp\/(\d+)\/refresh$/);
    if (refreshMatch && method === 'POST') {
      try {
        if (!createMcpClient) throw new Error('MCP 客户端不可用');
        const server = (await store.listMcpServers()).find((s) => s.id === Number(refreshMatch[1]));
        if (!server) { sendJson(res, 404, { error: 'NOT_FOUND' }); return true; }
        const updated = await service.refreshMcpTools(store, server, createMcpClient);
        sendJson(res, 200, { ok: true, tools: updated.tools });
      } catch (err) {
        sendJson(res, 502, { error: 'MCP_REFRESH_FAILED', message: err?.message || '工具发现失败' });
      }
      return true;
    }
    return false;
  }

  return handle;
}

module.exports = { createAgentApi, normalizeFlowDefinition };
