import fs from 'node:fs';
/* 令牌解析：环境变量优先，其次读桥落盘的 .data/bridge-info.json */
function readBridgeToken() {
  if (process.env.DS_BRIDGE_TOKEN || process.env.TOK || process.env.T) return process.env.DS_BRIDGE_TOKEN || process.env.TOK || process.env.T;
  const p = new URL('../.data/bridge-info.json', import.meta.url);
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')).token;
  throw new Error('找不到桥令牌：先启动桥生成 .data/bridge-info.json，或设 DS_BRIDGE_TOKEN');
}
const TOK = readBridgeToken();
const M = process.env.M || 'deepseek-reasoner';
const P = process.env.P || '用一句中文描写冬天的湖水，20 字以内';
const body = {
  model: M,
  stream: true,
  messages: [{ role: 'user', content: P }],
  extra: { forceNewChat: true },
};
const res = await fetch('http://127.0.0.1:8757/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOK },
  body: JSON.stringify(body),
});
console.log('STATUS', res.status, res.headers.get('content-type'));
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '';
let text = '';
let think = '';
let chunks = 0;
let thinkChunks = 0;
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const ev = buf.slice(0, i);
    buf = buf.slice(i + 2);
    if (!ev.startsWith('data: ')) continue;
    const payload = ev.slice(6);
    if (payload === '[DONE]') { console.log('[DONE]'); continue; }
    let j = null;
    try { j = JSON.parse(payload); } catch (e) { continue; }
    chunks++;
    const d = j.choices && j.choices[0] && j.choices[0].delta || {};
    if (d.reasoning_content) { think += d.reasoning_content; thinkChunks++; }
    if (d.content) text += d.content;
    const fr = j.choices && j.choices[0] && j.choices[0].finish_reason;
    if (fr) console.log('finish_reason', fr);
  }
}
console.log('CHUNKS', chunks, 'THINK-CHUNKS', thinkChunks);
console.log('TEXT', JSON.stringify(text));
console.log('THINK-CHARS', think.length, JSON.stringify(think.slice(0, 120)));
