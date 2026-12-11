'use strict';
const { execFileSync } = require('node:child_process');
const ADB='F:/android-sdk/platform-tools/adb.exe', DEV=process.env.DEV;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function back(){execFileSync(ADB,['-s',DEV,'shell','input','keyevent','4'],{stdio:'ignore'});}
function top(){const o=execFileSync(ADB,['-s',DEV,'shell','dumpsys','activity','activities'],{encoding:'utf8'});const m=o.match(/ResumedActivity: ActivityRecord\{[^}]* ([^ ]+)\/([^ }]+)/);return m?m[1]+'/'+m[2]:'?';}
(async()=>{
  console.log('start',top());
  back(); console.log('back#1'); await sleep(600);
  const log=execFileSync(ADB,['-s',DEV,'logcat','-d','-t','50'],{encoding:'utf8'});
  console.log('Toast 再按一次:', /再按一次/.test(log));
  console.log('after#1',top());
  back(); console.log('back#2'); await sleep(1500);
  console.log('after#2',top());
  const final=top();
  console.log(final.includes('jinglei.chat.web')?'FAIL 仍在 App':'PASS 已退出 App');
})().catch(e=>{console.error(e.message);process.exitCode=1;});
