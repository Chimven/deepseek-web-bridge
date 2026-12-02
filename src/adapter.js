'use strict';
/* adapter.js — 协议适配（无网络、无 Electron 依赖，可在 node --check 下单测）
 * 1. 把 OpenAI 风格 messages 序列化成网页端单条 prompt（含系统指令折叠）
 * 2. 解析网页端 SSE 分片 → 文本增量 / 思考增量 / 完成信号（多形状防御式提取）
 * 3. 生成 OpenAI 兼容 chunk
 * 说明：网页端 SSE 的具体字段形状会在首次实测后用 /capture 校准，这里刻意做宽匹配。
 */
const crypto = require('crypto');

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && (p.text || p.content || '')))
      .filter(Boolean)
      .join('');
  }
  return content == null ? '' : String(content);
}

/* 整段历史折叠为一条消息（用于新开会话的兜底路径） */
function serializeConversation(messages) {
  const sys = messages
    .filter((m) => m.role === 'system')
    .map((m) => contentToText(m.content))
    .filter(Boolean)
    .join('\n');
  let out = '';
  if (sys) out += '【系统指令】\n' + sys + '\n\n';
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') out += '用户：' + contentToText(m.content).trim() + '\n\n';
    else if (m.role === 'assistant') out += '助手：' + contentToText(m.content).trim() + '\n\n';
    else if (m.role === 'tool') out += '工具结果：' + contentToText(m.content).trim() + '\n\n';
  }
  out += '助手：';
  return out.replace(/\n{3,}/g, '\n\n');
}

/* 追加模式：只发最后一条用户消息（页面会话自带历史） */
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return contentToText(messages[i].content);
  }
  return '';
}

/* 系统指令拼接（与 serializeConversation 的【系统指令】段同源） */
function systemText(messages) {
  return messages
    .filter((m) => m.role === 'system')
    .map((m) => contentToText(m.content))
    .filter(Boolean)
    .join('\n');
}

/* 追加模式冷启动 prompt：系统指令（若有）+ 末条用户消息。
 * 历史一律不上传——上下文由网页端会话承载（与真人开新聊天的行为一致）。 */
function appendPrompt(messages) {
  const sys = systemText(messages);
  return (sys ? '【系统指令】\n' + sys + '\n\n' : '') + lastUserText(messages);
}

/* 会话键：只取首条用户消息 的哈希。
 * DSH 同对话多轮中 messages 递增但首条不变 → 键稳定 → 映射到同一个网页端会话。
 * 系统指令刻意不计入：runtime-context/time-context 每轮都不同，纳入键会让「续接」
 * 永远失效、每轮都重发全量历史（v0.2.1 实测：316555 字折叠触发 input-too-large）。 */
function conversationKey(messages) {
  const first = messages.find((m) => m.role === 'user');
  const basis = contentToText((first && first.content) || '');
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

/* ---------------- SSE 解析 ---------------- */

const TEXT_KEYS = new Set(['content', 'text', 'delta_content', 'output']);
const WALK_KEYS = new Set(['fragments', 'choices', 'delta', 'data', 'message', 'chunk', 'body']);

function extractDelta(obj) {
  const res = { text: '', reasoning: '', messageId: null };
  const seen = new Set();
  (function walk(node) {
    if (node == null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'message_id' || k === 'messageId') {
        if (typeof v === 'string') res.messageId = v;
        continue;
      }
      if (k === 'reasoning_content' || k === 'thinking' || k === 'reasoning') {
        if (typeof v === 'string') res.reasoning += v;
        else walk(v);
        continue;
      }
      if (TEXT_KEYS.has(k)) {
        if (typeof v === 'string') res.text += v;
        else if (Array.isArray(v)) {
          for (const item of v) {
            if (item && typeof item === 'string') res.text += item;
            else if (item && typeof item.content === 'string') res.text += item.content;
          }
        }
        continue;
      }
      walk(v);
    }
  })(obj);
  // 防御：单事件文本异常庞大时截断，避免内存问题
  if (res.text.length > 200000) res.text = res.text.slice(0, 200000) + '…';
  return res;
}

function isFinished(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const k of ['is_finished', 'finished', 'isFinished', 'is_final', 'done']) {
    if (obj[k] === true) return true;
  }
  for (const k of ['finish_reason', 'stop_reason', 'finishReason']) {
    if (obj[k] && typeof obj[k] === 'string') return true;
  }
  if (typeof obj.p === 'string' && /finish|complete|done/i.test(obj.p)) return true;
  if (typeof obj.type === 'string' && /finish|complete|done/i.test(obj.type)) return true;
  if (obj.usage && typeof obj.usage === 'object') return true;
  // finish_reason 也可能藏在 choices[i] 里（OpenAI 形状）
  if (Array.isArray(obj.choices)) {
    for (const c of obj.choices) {
      if (c && typeof c === 'object') {
        for (const k of ['finish_reason', 'stop_reason', 'finishReason']) {
          if (c[k] && typeof c[k] === 'string') return true;
        }
      }
    }
  }
  return false;
}

/* 解析一段原始 SSE 文本（可能含多个 event 行） */
function parseEvent(raw) {
  const out = { deltas: [], done: false, messageId: null };
  if (!raw) return out;
  for (const line of String(raw).split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    let data = t.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') {
      out.done = true;
      continue;
    }
    let obj = null;
    try {
      obj = JSON.parse(data);
    } catch (e) {
      continue;
    }
    const piece = extractDelta(obj);
    if (piece.text) out.deltas.push({ text: piece.text });
    if (piece.reasoning) out.deltas.push({ reasoning: piece.reasoning });
    if (piece.messageId) out.messageId = piece.messageId;
    if (isFinished(obj)) out.done = true;
  }
  return out;
}

/* ---------------- OpenAI 兼容 chunk ---------------- */

let idCounter = 0;
function newChunkId() {
  return 'chatcmpl-dswb-' + Date.now().toString(36) + '-' + (++idCounter).toString(36);
}

function openAIChunk(id, model, created, delta) {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: delta.finish_reason || null }],
  };
}

module.exports = {
  contentToText,
  serializeConversation,
  lastUserText,
  systemText,
  appendPrompt,
  conversationKey,
  parseEvent,
  openAIChunk,
  newChunkId,
};