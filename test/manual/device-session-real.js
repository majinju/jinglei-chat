'use strict';
const { connect } = require('./cdp');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  const c = await connect();
  const me = await c.evaluate(`(async()=>{const r=await fetch('/api/me',{credentials:'same-origin',cache:'no-store'});return r.status;})()`);
  console.log('1 会话过期后 /api/me =', me);
  if (me !== 401 && me !== 403) { console.log('会话仍有效，测试无效'); c.ws.close(); return; }
  // 触发原生 resume（等价 MainActivity.onResume）
  await c.evaluate(`window.dispatchEvent(new Event('jinglei-app-resume'))`);
  console.log('2 触发 resume，等待 guardSession 校验+reload…');
  await sleep(5000);
  const st = await c.evaluate(`(function(){
    const auth=document.querySelector('#authPage');
    return {url:location.href, authVisible: auth && !auth.classList.contains('hidden'),
      token:localStorage.getItem('jinglei-session-token')?.slice(0,20)};
  })()`);
  console.log('3 结果', JSON.stringify(st, null, 1));
  console.log(st.authVisible === true ? 'PASS ✅ 会话过期跳回登录页' : 'FAIL ❌ 未跳回登录页');
  c.ws.close();
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
