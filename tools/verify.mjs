/* verify.mjs — 端到端核对：桥的 SSE 增量 是否与页面侧真实响应一致
 * 用法： node tools/verify.mjs ["提示词"] [--model deepseek-chat|deepseek-reasoner]
 *
 * 三层证据：
 *  A 桥侧：POST /v1/chat/completions 收全量 SSE，按序拼 content / reasoning_content
 *  B 页面侧：请求前在页面装 addEventListener 探针，独立抓同一个 /api/v0/chat/completion
 *     XHR 的 responseText（不经 inject 的 send 钩子 = 独立通道），用本文件自带的 SSE 解析器
 *     （不复用 runtime.js 的 parseEvent）算出「页面真值」
 *  C 页面 DOM：读最后一条助手回答。注意：DeepSeek SPA 不会 hydrate 本桥创建的会话
 *     （客户端 store 只认自己 UI 建/开的会话），CDP 自动化下消息虚拟列表恒空，
 *     所以 dom 常为 0 字——属环境事实，不据此判失败，只报 domStatus。
 *
 * 判定 PASS = A 非空 + finish=stop + B 非空 + normalize(A.text) === normalize(B.answer)
 *          （dom 匹配则附注 domMatch=true，不匹配或空只记录不判负）
 */
import fs from 'node:fs';
import http from 'node:http';
import { BrowserEngine } from '../src/engine.js';
import { CFG } from '../src/runtime.js';

const argv = process.argv.slice(2);
const PROMPT = (argv.find((a) => !a.startsWith('--')) || '用中文写一句关于春天的话（20 字以内）').trim();
const MODEL = (argv.find((a) => a.startsWith('--model')) || '').split('=')[1] || process.env.M || 'deepseek-chat';
const PORT = 8757;
/* 令牌解析：环境变量优先，其次读桥落盘的 .data/bridge-info.json */
function readBridgeToken() {
  if (process.env.DS_BRIDGE_TOKEN || process.env.TOK || process.env.T) return process.env.DS_BRIDGE_TOKEN || process.env.TOK || process.env.T;
  const p = new URL('../.data/bridge-info.json', import.meta.url);
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')).token;
  throw new Error('找不到桥令牌：先启动桥生成 .data/bridge-info.json，或设 DS_BRIDGE_TOKEN');
}
const TOKEN = readBridgeToken();
const OUT = 'D:/tmp/verify-sse.txt';

const norm = (s) => (s || '').replace(/\s+/g, '');

/* ---------- A 桥侧 ---------- */
function postSse() {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: PROMPT }] });
    const req = http.request(
      {
        host: '127.0.0.1', port: PORT, path: '/v1/chat/completions', method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN, 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        res.on('end', () => resolve({ status: res.statusCode, buf }));
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/* ---------- B 页面侧独立解析器（不复用 runtime.js） ---------- */
function parsePageSse(raw) {
  let mode = 'RESPONSE';
  let answer = '';
  let think = '';
  let frames = 0;
  let named = {};
  let curType = 'RESPONSE';                                   // 当前片段类型（THINK/RESPONSE 由 fragments 帧推断）
  let lastFid = null;                                          // 已播种过首段的片段 id
  for (const f of raw.split(/\n\n/)) {
    if (!f.trim()) continue;
    frames++;
    let evName = '';
    let dataStr = null;
    for (const ln of f.split(/\n/)) {
      if (ln.indexOf('event:') === 0) evName = ln.slice(6).trim();
      else if (ln.indexOf('data:') === 0) dataStr = ln.slice(5).trim();
    }
    if (dataStr == null) continue;
    if (evName) named[evName] = (named[evName] || 0) + 1;
    if (evName === 'title') continue;                       // 标题流，不是正文
    if (evName === 'ready' || evName === 'update_session') continue;
    let o;
    try { o = JSON.parse(dataStr); } catch (e) { continue; }
    if (!o || typeof o !== 'object') continue;
    if (o.o === 'BATCH') continue;                          // 收尾统计批
    if (typeof o.p === 'string' && o.p === 'response/fragments') {
      if (Array.isArray(o.v) && o.v.length) {
        const last = o.v[o.v.length - 1];
        curType = last.type || curType;
        if (last.id !== lastFid) {                          // 新片段首现：其 content 即该片段首段
          lastFid = last.id;
          if (typeof last.content === 'string' && last.content) {
            if (curType === 'THINK') think += last.content; else answer += last.content;
          }
        }
      }
      else if (o.v && typeof o.v === 'object' && o.v.type) curType = o.v.type;              // 追加新片段
      continue;
    }
    if (o.o === 'APPEND' && typeof o.p === 'string' && o.p.indexOf('response/fragments/') === 0) {
      if (o.p.slice(-8) === '/content') { if (typeof o.v === 'string') { if (curType === 'THINK') think += o.v; else answer += o.v; } }
      continue;
    }
    if (typeof o.p === 'string') continue;                   // quasi_status/elapsed_secs/status 等非内容路径
    if (typeof o.v === 'string') {                           // 隐式增量（协议沿用上一个 p 目标）
      if (curType === 'THINK') think += o.v; else answer += o.v;
    } else if (o.v && typeof o.v === 'object') {
      const resp = o.v.response || o.v;                     // 初始全文字帧
      const frags = (resp && resp.fragments) || [];
      if (frags.length) {
        const last = frags[frags.length - 1];
        curType = (last && last.type) || curType;
        lastFid = last && last.id;
        if (last && typeof last.content === 'string' && last.content) {
          if (curType === 'THINK') think += last.content; else answer += last.content;
        }
      }
    }
  }
  return { answer, think, frames, named };
}

/* ---------- 主流程 ---------- */
const t0 = Date.now();
const e = new BrowserEngine({ log: () => {}, cfg: { ...CFG, cdpPort: 9229 } });
let probe = null;
let domInfo = null;
try {
  const ver = await e._httpGetJson('http://127.0.0.1:9229/json/version', 3000);
  await e._attach(ver.webSocketDebuggerUrl);
  const sid = e.sessionId;
  async function ev(expr, timeout = 20000) {
    const r = await e.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, userGesture: true, awaitPromise: true }, sid, timeout);
    if (r && r.exceptionDetails) return { __exc: JSON.stringify(r.exceptionDetails).slice(0, 300) };
    return r && r.result ? r.result.value : null;
  }
  /* 装独立探针：属性覆盖之外的第三方视角（数组 join 安装，避免表达式解析坑） */
  const install = [
    '(function(){',
    '  window.__vp = [];',
    '  var O = XMLHttpRequest.prototype.open, S = XMLHttpRequest.prototype.send;',
    '  XMLHttpRequest.prototype.open = function(m,u){ this.__vpu = u; return O.apply(this, arguments); };',
    '  XMLHttpRequest.prototype.send = function(b){',
    '    var x = this;',
    '    x.addEventListener("loadend", function(){',
    '      var t = ""; try { t = x.responseText || ""; } catch(e2){}',
    '      if (x.__vpu && x.__vpu.indexOf("/api/v0/chat/completion") >= 0 && t) window.__vp.push(t);',
    '    });',
    '    return S.apply(this, arguments);',
    '  };',
    '  return "installed";',
    '})()',
  ].join('\n');
  const inst = await ev(install);
  if (inst !== 'installed') throw new Error('探针安装失败: ' + JSON.stringify(inst));

  const { status, buf } = await postSse();
  fs.writeFileSync(OUT, buf, 'utf8');
  const ms = Date.now() - t0;

  /* 解析桥侧 SSE（层 A） */
  let text = '';
  let think = '';
  let finish = null;
  let id = null;
  const deltas = [];
  for (const line of buf.split(/\r?\n/)) {
    const m = /^data:\s?(.+)$/.exec(line);
    if (!m) continue;
    const payload = m[1].trim();
    if (payload === '[DONE]') continue;
    let o;
    try { o = JSON.parse(payload); } catch (e2) { continue; }
    id = o.id || id;
    const ch = o.choices && o.choices[0];
    const d = (ch && ch.delta) || {};
    if (d.role && text.length === 0 && !d.content) continue;
    if (d.content) { text += d.content; deltas.push(d.content); }
    if (d.reasoning_content) think += d.reasoning_content;
    if (ch && ch.finish_reason) finish = ch.finish_reason;
  }

  /* 读页面探针（层 B）：全长分片拉回，<2KB/片 */
  await new Promise((r) => setTimeout(r, 600));
  const meta = await ev('(function(){var a=(window.__vp||[]);return JSON.stringify({n:a.length,lens:a.map(function(t){return t.length})})})()');
  const pm = typeof meta === 'string' ? JSON.parse(meta || '{}') : (meta || {});
  let pageRaw = '';
  if (pm.n) {
    const len = pm.lens[pm.n - 1];
    for (let off = 0; off < len; off += 700) {
      const piece = await ev(`(function(){var a=(window.__vp||[]);var t=a[${pm.n - 1}]||'';return t.slice(${off},${off + 700})||''})()`);
      if (typeof piece !== 'string') throw new Error('探针分片读取失败 @' + off);
      pageRaw += piece;
    }
  }
  const page = parsePageSse(pageRaw);

  /* DOM（层 C，尽力而为） */
  const dom = await ev(`(function () {
    var t = '';
    var sels = ['.ds-markdown', '[class*="markdown"]', '.ds-virtual-list-items'];
    for (var i = 0; i < sels.length; i++) {
      var l = Array.prototype.slice.call(document.querySelectorAll(sels[i]));
      var cand = l.length ? (l[l.length - 1].innerText || '').trim() : '';
      if (cand.length > t.length) t = cand;
    }
    return JSON.stringify({ text: t.slice(0, 400), chars: t.length, sel: sels[0] });
  })()`);
  if (dom && dom.__exc) domInfo = { exc: dom.__exc };
  else if (dom) domInfo = JSON.parse(dom);

  /* 判定 */
  const a = norm(text);
  const b = norm(page.answer);
  let verdict = 'FAIL';
  let detail = '';
  if (!a.length) { verdict = 'FAIL'; detail = 'empty-bridge'; }
  else if (finish !== 'stop') { verdict = 'FAIL'; detail = 'truncated finish=' + JSON.stringify(finish); }
  else if (!pageRaw.length) { verdict = 'FAIL'; detail = 'page-probe-empty'; }
  else if (!b.length) { verdict = 'FAIL'; detail = 'page-answer-empty'; }
  else if (a === b) { verdict = 'PASS'; detail = 'exact'; }
  else {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    verdict = 'FAIL';
    detail = 'firstDiffAt=' + i;
  }
  const domNorm = norm(domInfo && domInfo.text);
  const domMatch = !!domNorm.length && domNorm === a;
  console.log(JSON.stringify({
    verdict, detail, status, ms,
    bridge: { chars: a.length, text, thinkChars: norm(think).length, thinkHead: think.slice(0, 80), deltaCount: deltas.length },
    page: { rawBytes: pageRaw.length, answerChars: b.length, thinkChars: norm(page.think).length, frames: page.frames, named: page.named, answerHead: page.answer.slice(0, 80) },
    dom: { status: domInfo && domInfo.chars ? 'read' : 'empty', chars: (domInfo && domInfo.chars) || 0, note: (domInfo && !domInfo.chars) ? 'spa-does-not-hydrate-relayed-session (informational)' : '', match: domMatch, exc: domInfo && domInfo.exc },
    finish, id,
  }, null, 1));
  process.exit(verdict === 'PASS' ? 0 : 2);
} catch (err) {
  console.log(JSON.stringify({ verdict: 'ERROR', detail: String((err && err.message) || err), probe }, null, 1));
  process.exit(3);
}
