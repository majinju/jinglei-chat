'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { toSpeechText } = require('../../lib/agent/speech-text');

test('剥离加粗/斜体/删除线记号，保留文字', () => {
  assert.equal(toSpeechText('**你好**世界'), '你好世界');
  assert.equal(toSpeechText('这是 *重点* 和 __强调__'), '这是 重点 和 强调');
  assert.equal(toSpeechText('~~已取消~~'), '已取消');
});

test('剥离标题/引用/列表/代码围栏记号', () => {
  assert.equal(toSpeechText('## 标题\n正文'), '标题\n正文');
  assert.equal(toSpeechText('> 引用一句话'), '引用一句话');
  assert.equal(toSpeechText('- 第一项\n- 第二项'), '第一项\n第二项');
  assert.equal(toSpeechText('1. 准备\n2. 开始'), '准备\n开始');
  assert.equal(toSpeechText('```js\nconst a = 1;\n```'), 'const a = 1;');
});

test('链接与图片保留可读文字，去掉 URL', () => {
  assert.equal(toSpeechText('见[帮助文档](https://example.com/x)'), '见帮助文档');
  assert.equal(toSpeechText('![封面](data:image/png;base64,aaa)'), '封面');
});

test('行内代码反引号被去掉', () => {
  assert.equal(toSpeechText('请调用 `openFan` 工具'), '请调用 openFan 工具');
});

test('中文句读与普通文本不受破坏', () => {
  assert.equal(toSpeechText('我叫李明，正在做 P29 项目。'), '我叫李明，正在做 P29 项目。');
  assert.equal(toSpeechText(''), '');
  assert.equal(toSpeechText(null), '');
});

test('连续空行收敛，减少朗读长停顿', () => {
  assert.equal(toSpeechText('第一段\n\n\n\n第二段'), '第一段\n第二段');
});
