'use strict';

/**
 * 集中配置模块（P1）
 * ------------------------------------------------------------------
 * - 零依赖解析 .env，真实环境变量优先级高于文件值（不覆盖 process.env）。
 * - 所有默认值与历史 server.js 逻辑逐字一致，保证接入后行为不变。
 * - 只做解析，不产生副作用（除生产环境演示模式的醒目告警外）。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_STUN = 'stun:stun.miwifi.com:3478,stun:stun.l.google.com:19302';

function toInt(value, fallback) {
  if (value === undefined || value === '' || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function splitUrls(value) {
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

/** 解析 .env 文件为对象（支持 # 注释、export 前缀、引号） */
function parseEnvFile(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    // 去掉成对引号
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * 加载配置。
 * @param {object} env 外部注入的环境变量（默认 process.env）
 * @param {object} options { envFile?: string } 指定 .env 路径；默认自动探测 cwd 与项目根的 .env
 */
function loadConfig(env = process.env, options = {}) {
  let fileValues = {};
  if (options.envFile) {
    fileValues = parseEnvFile(options.envFile);
  } else {
    // 自动探测：cwd/.env → 项目根/.env（取第一个存在的）
    const candidates = [
      path.join(process.cwd(), '.env'),
      path.join(__dirname, '..', '.env'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        fileValues = parseEnvFile(candidate);
        break;
      }
    }
  }
  const get = (key) => (env[key] !== undefined ? env[key] : fileValues[key]);
  const has = (key) => get(key) !== undefined && get(key) !== '';

  const nodeEnv = get('NODE_ENV') || '';

  // 演示模式：生产强制关闭并告警
  let showCode = get('DEMO_SHOW_CODE') === 'true' || get('DEMO_SHOW_CODE') === '1';
  if (nodeEnv === 'production' && showCode) {
    showCode = false;
    console.warn('[SECURITY] DEMO_SHOW_CODE 在生产环境被强制关闭（NODE_ENV=production）。');
  }

  const turnUrls = has('TURN_URL') ? splitUrls(get('TURN_URL')) : undefined;
  let turn;
  if (turnUrls) {
    turn = { urls: turnUrls };
    if (has('TURN_USERNAME')) turn.username = get('TURN_USERNAME');
    if (has('TURN_CREDENTIAL')) turn.credential = get('TURN_CREDENTIAL');
  }

  return {
    app: {
      // 应用显示名（HTML 标题 / 登录页 / 桌面通知）；开源默认值中性，部署时可用 APP_NAME 覆盖
      name: get('APP_NAME') || '静雷聊天',
    },
    server: {
      port: toInt(get('PORT'), 3000),
      nodeEnv,
      // 允许被哪些外部源用 iframe 嵌入（网关大屏嵌入通话组件 `?widget=1` 需要）。
      // 空 = 只允许同源（frame-ancestors 'self'）。多个源用空格/逗号分隔。
      frameAncestors: String(get('FRAME_ANCESTORS') || '')
        .split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
    },
    sfu: {
      enable: get('ENABLE_SFU') === '1',
      announcedIp: has('SFU_ANNOUNCED_IP') ? get('SFU_ANNOUNCED_IP') : undefined,
      rtcMinPort: has('SFU_RTC_MIN_PORT') ? toInt(get('SFU_RTC_MIN_PORT'), undefined) : undefined,
      rtcMaxPort: has('SFU_RTC_MAX_PORT') ? toInt(get('SFU_RTC_MAX_PORT'), undefined) : undefined,
    },
    ice: {
      stunUrls: splitUrls(get('STUN_URL') || DEFAULT_STUN),
      turn,
    },
    timeouts: {
      sleep: toInt(get('SLEEP_TIMEOUT'), 90_000),
      retire: toInt(get('RETIRE_TIMEOUT'), 300_000),
      lost: toInt(get('LOST_TIMEOUT'), 30_000),
    },
    tls: {
      enabled: has('TLS_KEY') && has('TLS_CERT'),
      key: get('TLS_KEY'),
      cert: get('TLS_CERT'),
    },
    auth: {
      // 默认开启鉴权（本地与生产一致，强制登录后再使用）；显式 AUTH_ENABLED=0 可关闭（纯信令调试/老测试）
      enabled: has('AUTH_ENABLED') ? get('AUTH_ENABLED') === '1' : true,
      allowSignup: has('ALLOW_SIGNUP') ? get('ALLOW_SIGNUP') === '1' : true,
      // 验证码发送限频窗口（毫秒），默认 60s；测试可调小
      codeIntervalMs: toInt(get('CODE_INTERVAL_MS'), 60_000),
      sessionSecret: has('SESSION_SECRET') ? get('SESSION_SECRET') : undefined,
      seed: {
        // 开源安全默认值：示例手机号/邮箱，仅用于本地首次启动；生产务必用环境变量覆盖
        phone: get('SEED_PHONE') || '13800000000',
        email: get('SEED_EMAIL') || 'admin@example.com',
        name: get('SEED_NAME') || '管理员',
        password: get('SEED_PASSWORD') || '',
      },
      // 系统消息账号（所有人默认联系人，禁止真人登录）；密码留空时随机生成并只存哈希
      system: {
        phone: get('SYSTEM_PHONE') || 'system',
        email: get('SYSTEM_EMAIL') || 'system@example.com',
        name: get('SYSTEM_NAME') || '系统消息',
        password: get('SYSTEM_PASSWORD') || '',
      },
    },
    mail: {
      host: get('SMTP_HOST') || '',
      port: toInt(get('SMTP_PORT'), 465),
      secure: get('SMTP_SECURE') === undefined ? true : (get('SMTP_SECURE') === 'true' || get('SMTP_SECURE') === '1'),
      user: get('SMTP_USER') || '',
      pass: get('SMTP_PASS') || '',
      from: get('SMTP_FROM') || '',
      // 未配置 SMTP 时是否允许「开发模式发信」：验证码打印到控制台并写入 DATA_DIR/mail-outbox.log
      // 生产环境（NODE_ENV=production）强制关闭，避免验证码出现在日志里
      logCodes: nodeEnv !== 'production' && get('MAIL_LOG_CODES') !== '0',
    },
    data: {
      dir: get('DATA_DIR') || './data',
    },
    // 值守中心：网关初始化令牌只在服务端保存；网关侧保存同一令牌用于换取一次性登录票据。
    // 网关账号密码留空时由服务端随机生成，网关无需知道密码（走票据自动登录）。
    duty: {
      provisionSecret: get('DUTY_PROVISION_SECRET') || '',
      gatewayPassword: get('DUTY_GATEWAY_PASSWORD') || '',
      // 换票账号白名单策略：默认只允许「设备/网关账号」（account_type=4）换票，
      // 真人账号（尤其管理员）不能凭服务端密钥被冒名登录。
      // 自研平台确有需要时才用 OPEN_TICKET_ANY_ACCOUNT=1 放开（仍禁止管理员/系统账号）。
      openTicketAnyAccount: get('OPEN_TICKET_ANY_ACCOUNT') === '1',
    },
    // P8：MySQL 权威持久化（留空 host 则继续用 SQLite 本地库，便于纯单测）
    mysql: {
      enabled: has('MYSQL_HOST'),
      host: get('MYSQL_HOST') || '127.0.0.1',
      port: toInt(get('MYSQL_PORT'), 3306),
      user: get('MYSQL_USER') || 'root',
      password: get('MYSQL_PASSWORD') || '',
      database: get('MYSQL_DATABASE') || 'jinglei_chat',
    },
    // 智能体：大模型与工具执行配置，API 密钥只从环境变量/本地 .env 读取
    agent: {
      enabled: get('AGENT_ENABLED') !== '0',
      baseUrl: get('LLM_BASE_URL') || 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: get('LLM_API_KEY') || '',
      model: get('LLM_MODEL') || 'glm-5.3-flash',
      asrModel: get('LLM_ASR_MODEL') || 'glm-asr-2512',
      // ASR：默认走同机 harness 的本地 whisper；云端智谱只作可选回退（需 LLM_API_KEY）。
      // 部署时 ASR_LOCAL_BASE_URL 必须填容器内可达的内网地址，如 http://192.168.1.25:8098。
      asrProvider: get('ASR_PROVIDER') || 'local',
      asrFallbackCloud: get('ASR_FALLBACK_CLOUD') !== '0',
      // P32：qwen = 阿里云 Qwen-ASR 优先（OpenAI 兼容 input_audio，实测 650ms/高准确率），失败回退本地 harness。
      asrQwenApiKey: get('ASR_QWEN_API_KEY') || '',
      asrQwenBaseUrl: get('ASR_QWEN_BASE_URL') || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      asrQwenModel: get('ASR_QWEN_MODEL') || 'qwen3-asr-flash',
      asrLocalBaseUrl: get('ASR_LOCAL_BASE_URL') || 'http://127.0.0.1:8098',
      asrLocalAccount: get('ASR_LOCAL_ACCOUNT') || '13800000000',
      asrLocalPassword: get('ASR_LOCAL_PASSWORD') || '',
      asrLocalTimeoutMs: toInt(get('ASR_LOCAL_TIMEOUT_MS'), 30000),
      // TTS：默认与 ASR 走同一 harness（同一 JWT 会话）；云端智谱仅作可选回退。
      ttsProvider: get('TTS_PROVIDER') || 'local',
      ttsFallbackCloud: get('TTS_FALLBACK_CLOUD') !== '0',
      // 留空即复用 ASR_LOCAL_BASE_URL，保证 ASR/TTS 同源；路径可由探测结果覆盖。
      ttsLocalBaseUrl: get('TTS_LOCAL_BASE_URL') || '',
      ttsLocalPath: get('TTS_LOCAL_PATH') || '/api/v1/voice/tts',
      ttsLocalTimeoutMs: toInt(get('TTS_LOCAL_TIMEOUT_MS'), 30000),
      // 以下两项仅 cloud 回退使用，保留既有语义。
      ttsModel: get('LLM_TTS_MODEL') || 'glm-tts',
      ttsVoice: get('LLM_TTS_VOICE') || 'female',
      // P31：阿里云 Qwen-Audio-TTS（TTS_PROVIDER=qwen 时优先，失败回退本地 harness）。
      // 专属端点非 OpenAI 兼容，故单独配置 key；模型/音色默认值见 qwen-tts.js。
      ttsQwenApiKey: get('TTS_QWEN_API_KEY') || '',
      ttsQwenEndpoint: get('TTS_QWEN_ENDPOINT') || '',
      ttsQwenModel: get('TTS_QWEN_MODEL') || '',
      ttsQwenVoice: get('TTS_QWEN_VOICE') || '',
      // 视频通话需要视觉模型；默认跟随主模型（智谱 glm-5.3-flash 已支持图像），可单独覆盖。
      visionModel: get('AGENT_VISION_MODEL') || get('LLM_MODEL') || 'glm-5.3-flash',
      timeoutMs: toInt(get('LLM_TIMEOUT_MS'), 60000),
      maxHistory: toInt(get('AGENT_MAX_HISTORY'), 20),
      // LangGraph 编排；设为 0 回退旧引擎。敏感工具需人工确认，逗号分隔。
      langGraph: get('AGENT_LANGGRAPH') !== '0',
      approvalTools: (get('AGENT_APPROVAL_TOOLS') || 'fan.set').split(',').map((s) => s.trim()).filter(Boolean),
      // 审批记录已持久化，默认允许 24 小时内确认，避免“过一会儿点就没反应”。
      approvalTtlMs: toInt(get('AGENT_APPROVAL_TTL_MS'), 24 * 60 * 60 * 1000),
      mcpCommand: get('MCP_SERVER_COMMAND') || '',
      mcpArgs: (get('MCP_SERVER_ARGS') || '').split(',').map((s) => s.trim()).filter(Boolean),
      mcpCwd: get('MCP_SERVER_CWD') || '',
      mcpEnv: get('MQTT_MCP_CONFIG_DIR') ? { MQTT_MCP_CONFIG_DIR: get('MQTT_MCP_CONFIG_DIR') } : undefined,
      ragBaseUrl: get('RAG_BASE_URL') || '',
      ragApiKey: get('RAG_API_KEY') || '',
      ragWorkspace: get('RAG_WORKSPACE') || 'jinglei-kb',
    },
    demo: {
      showCode,
    },
  };
}

/**
 * P29：语音配置只读诊断快照。
 * ------------------------------------------------------------------
 * 只输出布尔值、模式名、接口路径与模型名，供 GET /api/agents/voice/config 与启动日志使用。
 * 绝不输出 LLM_API_KEY / harness 密码 / JWT / 完整 base URL 中的凭据部分。
 * `agent` 参数既可是完整 config.agent，也可是注入的整数值对象（测试/嵌入场景）。
 */
function voiceConfigSnapshot(agent = {}) {
  const options = agent && typeof agent === 'object' ? agent : {};
  const rawAsrMode = String(options.asrProvider || 'local').toLowerCase();
  const asrMode = rawAsrMode === 'cloud' ? 'cloud' : (rawAsrMode === 'qwen' && options.asrQwenApiKey ? 'qwen' : 'local');
  const rawTtsMode = String(options.ttsProvider || 'local').toLowerCase();
  const ttsMode = rawTtsMode === 'cloud' ? 'cloud' : (rawTtsMode === 'qwen' ? 'qwen' : 'local');
  const asrBase = String(options.asrLocalBaseUrl || 'http://127.0.0.1:8098');
  // TTS 未单独配置 baseUrl 时复用 ASR 地址（runtime.js 的 harnessSession 即这样构造）。
  const ttsBase = String(options.ttsLocalBaseUrl || asrBase);
  const harnessConfigured = Boolean(asrBase && options.asrLocalAccount && options.asrLocalPassword);
  const cloudConfigured = Boolean(options.apiKey);
  const normalizeBase = (value) => String(value).replace(/\/+$/, '');
  const fallbackCloud = options.ttsFallbackCloud !== false && options.ttsFallbackCloud !== '0';

  return {
    asr: {
      mode: asrMode,
      configured: asrMode === 'cloud' ? cloudConfigured : (asrMode === 'qwen' ? Boolean(options.asrQwenApiKey) : harnessConfigured),
      baseUrlSet: Boolean(asrBase),
    },
    tts: {
      mode: ttsMode,
      configured: ttsMode === 'cloud' ? cloudConfigured
        : (ttsMode === 'qwen' ? Boolean(options.ttsQwenApiKey) : harnessConfigured),
      baseUrlSet: Boolean(ttsBase),
      path: String(options.ttsLocalPath || '/api/v1/voice/tts'),
      fallbackCloud,
    },
    harness: {
      // runtime.js 进程内只创建一个 harnessSession，ASR/TTS 注入同一实例。
      sharedSession: true,
      sameBaseUrl: normalizeBase(ttsBase) === normalizeBase(asrBase),
    },
    vision: { model: String(options.visionModel || options.model || 'glm-5.3-flash') },
    maxHistory: toInt(options.maxHistory, 20),
  };
}

module.exports = { loadConfig, parseEnvFile, splitUrls, voiceConfigSnapshot };
