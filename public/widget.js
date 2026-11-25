/**
 * 轻量通话组件页启动逻辑（/widget.html 专用）。
 *
 * 加载链：core/util.js → core/voice-client.js → 本文件。
 * 只做主题初始化、鉴权门禁与 VoiceClient 实例化，不加载
 * client-shell.js / client-meeting.js（导航、聊天、会议、白板等首页模块）。
 * 通话状态机、WS 信令、WebRTC、来源守卫与状态回报全部复用类本体，零重复逻辑。
 */
(async function bootstrapWidget() {
  window.Theme?.init?.();

  const auth = window.jingleiChatAuth;
  let allowed = true;
  let user = null;
  if (auth && typeof auth.bootstrap === 'function') {
    const result = await auth.bootstrap();
    allowed = result.allowed;
    user = result.user;
  }
  if (!allowed) return; // 未登录：auth-ui 已显示登录页

  const client = new VoiceClient();
  client.authUser = user;
  window.__voiceClient = client; // 供网关联调与自动化测试读取
})();
