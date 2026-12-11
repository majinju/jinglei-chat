'use strict';

/**
 * 语音播报文本清洗（P29）。
 * ------------------------------------------------------------------
 * 大模型回复常带 Markdown（**加粗**、# 标题、`代码`、> 引用、列表符号、
 * [链接](url) 等）。TTS 会把这些记号当字念出来（"星号星号…"），通话记录
 * 里也碍眼。本模块把回复转成「适合朗读/展示的纯文本」：
 *   - 去掉强调/标题/引用/列表/代码围栏等记号，保留其中的文字；
 *   - 链接保留锚文本、去掉 URL；图片保留 alt；
 *   - 合并多余空行，避免朗读时出现长停顿。
 * 只用于 TTS 与通话气泡展示；落库仍保存原始 reply，不污染会话记忆上下文。
 */

/** 去掉成对强调符与行内代码记号，保留中间文字。 */
function stripInlineMarks(text) {
  return String(text)
    .replace(/^\s*```[^\n]*$/gm, '')                // 代码围栏整行（须先于行内代码处理）
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')       // 图片 → alt
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')        // 链接 → 锚文本
    .replace(/`([^`]*)`/g, '$1')                    // 行内代码
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')          // 粗斜体
    .replace(/\*\*([^*]+)\*\*/g, '$1')              // 加粗
    .replace(/__([^_]+)__/g, '$1')                  // 加粗（下划线式）
    .replace(/(^|[^\w*])\*([^*\n]+)\*/g, '$1$2')    // 斜体
    .replace(/~~([^~]+)~~/g, '$1')                  // 删除线
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')            // 标题 #
    .replace(/^\s{0,3}>\s?/gm, '')                  // 引用 >
    .replace(/^\s*[-*+]\s+/gm, '')                  // 无序列表
    .replace(/^\s*\d+[.)]\s+/gm, '')                // 有序列表
    .replace(/(^|[^\w])_([\w\u4e00-\u9fa5]+)_(?=[^\w]|$)/g, '$1$2'); // 单下划线斜体
}

/**
 * 转成适合朗读的纯文本。
 * @param {string} text 原始回复
 * @returns {string} 清洗后的文本
 */
function toSpeechText(text) {
  if (text == null) return '';
  let out = stripInlineMarks(String(text));
  // 表格分隔行、水平分割线对朗读无意义
  out = out.replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, '');
  // 收敛连续空行/多余空白，保留中文句读
  out = out.replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  return out;
}

module.exports = { toSpeechText, stripInlineMarks };
