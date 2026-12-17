'use strict';
const { connect } = require('./cdp');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const c=await connect();
  await c.evaluate(`document.querySelector('#navApps')?.click()`); await sleep(500);
  await c.evaluate(`(function(){const b=[...document.querySelectorAll('.apps-nav-item,.apps-switch-item')].find(x=>/客服/.test(x.textContent));b?.click();})()`); await sleep(1800);
  const st=async()=>c.evaluate(`(function(){const v=document.getElementById('appsView'),sh=document.getElementById('appShell'),bb=document.getElementById('appsViewBack');return {stack:(window.JingleiNavigation?.stack||[]).map(e=>e.key),backBtnVisible:bb&&!bb.classList.contains('hidden'),viewHidden:v?.classList.contains('hidden'),appsHome:v?.classList.contains('apps-home'),mobileMain:sh?.classList.contains('mobile-main'),sub:sh?.classList.contains('apps-sub-open')};})()`);
  console.log('客服中',JSON.stringify(await st()));
  // 点 appsViewBack（iframe 内返回箭头）
  await c.evaluate(`document.getElementById('appsViewBack')?.click()`); await sleep(300);
  console.log('点返回300ms',JSON.stringify(await st()));
  await sleep(700);
  console.log('点返回1s',JSON.stringify(await st()));
  c.ws.close();
})().catch(e=>{console.error(e.message);process.exitCode=1;});
