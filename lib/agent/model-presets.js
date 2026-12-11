'use strict';

/**
 * 模型供应商预设：管理页选中即自动填好 Base URL 与常见模型，用户只需填 API Key。
 * 形态参考同机 harness 的 /api/v1/models/presets。全部为公开端点，绝不含密钥。
 * 注意：这些 URL 是供应商公开地址，与用户凭据无关；实际可达性由「测试连通性」验证。
 */
const MODEL_PRESETS = Object.freeze([
  {
    key: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-5.3-flashx', 'glm-5.3-flash', 'glm-4.7', 'glm-4.6', 'glm-4.5-air'],
    needKey: true,
    note: '语音通话主模型建议 glm-5.3-flashx（首句约 6s，比 flash 快近 4 倍）；视觉画面识别只能用 glm-5.3-flash（flashx 不支持图片输入）。',
  },
  {
    key: 'qwen', label: '通义千问（阿里云）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen3-plus', 'qwen-flash'],
    needKey: true,
    note: '阿里云百炼 OpenAI 兼容模式。有免费试用额度时可作智谱之外的补充。',
  },
  {
    key: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'], needKey: true, note: '',
  },
  {
    key: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4o'], needKey: true, note: '',
  },
  {
    key: 'kimi', label: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1',
    models: ['moonshot-v1-8k', 'kimi-k2-0905-preview'], needKey: true, note: '',
  },
  {
    key: 'ollama', label: 'Ollama（本地）', baseUrl: 'http://127.0.0.1:11434/v1',
    models: ['qwen2.5:7b', 'llama3.1:8b'], needKey: false, note: '本机私有部署，无需 API Key。',
  },
  {
    key: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', models: [], needKey: true,
    note: '任意 OpenAI 兼容服务，自行填写 Base URL 与模型名。',
  },
]);

module.exports = { MODEL_PRESETS };
