/* test-parse.mjs — 用真实抓包 D:/tmp/dssse-full.txt 校验 parseEvent 的解析规则
 * 目的：改 runtime.js:parseEvent 之前先离线验证，避免反复 reload 页面
 */
import fs from 'node:fs';

const raw = fs.readFileSync('D:/tmp/dssse-full.txt', 'utf8');
const evs = raw.split(/\r?\n\r?\n/).filter(Boolean);

function parseEvent(ev) {
  const out = { deltas: [], done: false, messageId: null };
  const lines = ev.split(/\r?\n/);
  const dataLines = [];
  for (const l of lines) {
    if (/^data:/.test(l)) dataLines.push(l.replace(/^data:\s?/, ''));
  }
  if (!dataLines.length) return out;
  const rawData = dataLines.join('\n').trim();
  if (rawData === '[DONE]' || /^finish$/i.test(rawData)) {
    out.done = true;
    return out;
  }
  let obj = null;
  try { obj = JSON.parse(rawData); } catch (e) { return out; }
  if (obj == null) return out;
  if (obj.message_id) out.messageId = obj.message_id;
  if (obj.msg_id) out.messageId = obj.msg_id;
  if (obj.request_message_id) out.messageId = obj.response_message_id || obj.messageId;
  if (obj.updated_at === undefined && obj.click_behavior !== undefined) out.done = true;

  /* 1) <op> 帧：{"p":path,"o":"APPEND"|"SET"|"BATCH","v":...} */
  if (obj.p && typeof obj.p === 'string') {
    const p = obj.p;
    if (p === 'response/fragments' || p === 'response' || p === 'quasi_status' || p === 'response/status' || p === 'accumulated_token_usage' || p === 'usage_breakdown' || p === 'response/fragments/-1/elapsed_secs') {
      if ((p === 'response/status' || p === 'quasi_status') && obj.v === 'FINISHED') out.done = true;
      return out;
    }
    const m = /^response\/fragments\/(-?\d+)\/content$/.exec(p);
    if (m) {
      if (typeof obj.v === 'string' && obj.v) out.deltas.push({ text: obj.v, think: false });
    }
    return out;
  }

  /* 2) 默认值增量帧 {"v":"<增量文字>"} */
  if (obj.p === undefined && typeof obj.v === 'string') {
    out.deltas.push({ text: obj.v, think: false });
    return out;
  }

  /* 3) 全量 state 帧 {"v":{"response":{...fragments...}}} */
  if (obj.p === undefined && obj.v && typeof obj.v === 'object' && obj.v.response) {
    const r = obj.v.response;
    if (r.status === 'FINISHED') out.done = true;
    const frags = r.fragments || [];
    for (const f of frags) {
      const isThink = f.type === 'THINK' || /think|reason/i.test(String(f.type || ''));
      if (typeof f.content === 'string' && f.content) out.deltas.push({ text: f.content, think: isThink });
    }
    return out;
  }

  /* 4) 旧格式兜底：递归找 node.content（fetch 路径历史格式） */
  const collect = (node, depth) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) { node.forEach((n) => collect(n, depth + 1)); return; }
    if (typeof node !== 'object') return;
    if (typeof node.content === 'string' && node.content) {
      const isThink = /think|reason/i.test(String(node.type || node.role || ''));
      out.deltas.push({ text: node.content, think: isThink });
    }
    for (const k of Object.keys(node)) {
      if (k === 'content' && typeof node.content === 'string') continue;
      collect(node[k], depth + 1);
    }
  };
  collect(obj, 0);
  if (out.done === false && obj.done) out.done = true;
  return out;
}

let text = '';
let think = '';
let msgId = null;
let doneEvents = 0;
let firstDoneAt = -1;
for (let i = 0; i < evs.length; i++) {
  const p = parseEvent(evs[i]);
  if (p.messageId) msgId = p.messageId;
  for (const d of p.deltas) { if (d.think) think += d.text; else text += d.text; }
  if (p.done) { doneEvents++; if (firstDoneAt < 0) firstDoneAt = i; }
}
console.log(JSON.stringify({ events: evs.length, textChars: text.length, thinkChars: think.length, msgId, doneEvents, firstDoneAt }, null, 1));
console.log('--- TEXT HEAD ---');
console.log(text.slice(0, 300));
console.log('--- TEXT TAIL ---');
console.log(text.slice(-200));
console.log('--- THINK ---');
console.log(JSON.stringify(think));