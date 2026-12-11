'use strict';
/** 在生产容器内直接验证 qwen TTS provider 的端到端输出（真实 key/端点）。 */
const {loadConfig}=require('/app/lib/config');
const {createTtsProvider}=require('/app/lib/agent/tts-provider');
(async()=>{
  const cfg=loadConfig().agent||{};
  console.log('mode',cfg.ttsProvider,'qwenKeySet',!!cfg.ttsQwenApiKey,'model',cfg.ttsQwenModel||'(default)');
  const p=createTtsProvider({config:cfg});
  const t0=Date.now();
  const r=await p.synthesize('你好，这是阿里云语音合成的测试。');
  console.log('OK',Date.now()-t0+'ms','bytes',r.buffer.length,'contentType',r.contentType,'fallback',r.fallback||'-');
  console.log('header',r.buffer.slice(0,4).toString('hex'));
})().catch(e=>{console.error('FAIL',e.code||'',e.message.slice(0,200));process.exitCode=1;});
