'use strict';
const { connect } = require('./cdp');
const sleep = ms => new Promise(r=>setTimeout(r,ms));
(async()=>{
  const c=await connect();
  async function type(sel,text){await c.evaluate(`(function(){const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.focus();e.value='';return true})()`);await c.send('Input.insertText',{text});}
  let logged=await c.evaluate(`document.querySelector('#authPage')?.classList.contains('hidden')`);
  if(!logged){await type('#authEmail','19900000001');await type('#authPassword','Jinglei@2026');await c.evaluate(`document.querySelector('#authSubmit')?.click()`);await sleep(3500);}
  console.log('登录态',await c.evaluate(`document.querySelector('#authPage')?.classList.contains('hidden')`));
  c.ws.close();
})().catch(e=>{console.error(e.message);process.exitCode=1;});
