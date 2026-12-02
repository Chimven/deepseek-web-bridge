/* 端到端：deepseek-reasoner（thinking=on 期望）→ 校验 REQBODY.thinking_enabled 与 text/think 分流 */
const http = require('http');
const fs = require('fs');
const path = require('path');
/* 令牌解析：环境变量优先，其次读桥落盘的 .data/bridge-info.json */
function readBridgeToken() {
  if (process.env.DS_BRIDGE_TOKEN || process.env.TOK || process.env.T) return process.env.DS_BRIDGE_TOKEN || process.env.TOK || process.env.T;
  const p = __dirname + '/../.data/bridge-info.json';
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')).token;
  throw new Error('找不到桥令牌：先启动桥生成 .data/bridge-info.json，或设 DS_BRIDGE_TOKEN');
}
const TOK = readBridgeToken();
const MODEL = process.env.M || 'deepseek-reasoner';
const PROMPT = process.env.P || '用一句中文描写冬天的湖水，20 字以内';
function newestGenDir() {
  const dir = path.join(__dirname, '..', 'gens');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => /^\d+\.txt$/.test(f));
  if (!files.length) return null;
  let best = null;
  for (const f of files) {
    const st = fs.statSync(path.join(dir, f));
    if (!best || st.mtimeMs > best.st.mtimeMs) best = { f: f, st: st };
  }
  return best.f;
}
const before = newestGenDir();
(async () => {
  const body = JSON.stringify({ model: MODEL, stream: false, messages: [{ role: 'user', content: PROMPT }] });
  const t0 = Date.now();
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 8757, path: '/v1/chat/completions', method: 'POST',
      headers: { authorization: 'Bearer ' + TOK, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; });
      r.on('end', () => resolve({ status: r.statusCode, body: b }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
  console.log('STATUS', res.status, 'ms', Date.now() - t0);
  let j = null;
  try { j = JSON.parse(res.body); } catch (e) {}
  if (j && j.choices) {
    console.log('FINISH', JSON.stringify(j.choices[0].finish_reason || null));
    console.log('TEXT', JSON.stringify(j.choices[0].message && j.choices[0].message.content));
    console.log('REASONING', JSON.stringify(j.choices[0].message && (j.choices[0].message.reasoning_content || null)));
  } else {
    console.log('BODY', res.body.slice(0, 500));
  }
  const after = newestGenDir();
  console.log('GENFILE before=' + before + ' after=' + after + (after && after !== before ? ' (new)' : ' (same!)'));
  if (after) {
    const txt = fs.readFileSync(path.join(__dirname, '..', 'gens', after), 'utf8');
    const head = txt.split('---RAW---')[0];
    const m = head.match(/^REQBODY: (.*)$/m);
    if (m) {
      let rq = m[1];
      for (let i = 0; i < 3; i++) { try { rq = JSON.parse(rq); } catch (e) { break; } }
      console.log('REQBODY thinking_enabled=' + (rq && rq.thinking_enabled) + ' model_type=' + (rq && rq.model_type) + ' parent=' + JSON.stringify(rq && rq.parent_message_id));
    }
    const tc = head.match(/TEXT-CHARS (\d+)/);
    const hc = head.match(/THINK-CHARS (\d+)/);
    console.log('TEXT-CHARS', tc && tc[1], 'THINK-CHARS', hc && hc[1]);
    const th = head.match(/^THINK: (.*)$/m);
    if (th) console.log('THINK_HEAD', th[1].slice(0, 120));
    const tx = head.match(/^TEXT: (.*)$/m);
    if (tx) console.log('TEXT_FULL', tx[1].slice(0, 300));
  }
})();
