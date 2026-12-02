'use strict';
/* runtime.js — 编排运行时（src/main.js 的 Node 移植版）
 * 与原 Electron main.js 的差异：
 *  - sendCmd 走 CDP Runtime.evaluate（engine.execCmd）
 *  - 去掉窗口/托盘/ipc，页面可见性用 CDP Page.bringToFront 表达
 *  - 其余：SSE 总线、会话键、追加模式、拟人节流队列、本地 OpenAI 兼容服务器全部原样保留
 * 加固（实测驱动）：
 *  - 不再依赖页面向上推送状态；每次需要状态都主动向页面要（Runtime.addBinding 的
 *    bindingCalled 事件在这个桥里收不到，ds-bridge.log 里无任何 [page] 行）
 *  - genEnd 补打日志、learn 补打日志，便于事后核对
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SerialQueue, sleep, rand } = require('./queue');
const { contentToText, openAIChunk, conversationKey, newChunkId, serializeConversation, lastUserText, systemText, appendPrompt, stripInjectedMessages } = require('./adapter');
const { makeServer } = require('./server');

const HOME = path.resolve(__dirname, '..');
const LOG_FILE = path.join(HOME, 'ds-bridge.log');

function log() {
  let line;
  try {
    const parts = Array.from(arguments).map((a) => {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return a.message;
      try {
        return JSON.stringify(a);
      } catch (e) {
        return String(a);
      }
    });
    line = new Date().toISOString() + ' ' + parts.join(' ') + '\n';
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) {}
  try {
    process.stdout.write(line || '');
  } catch (e) {}
}

function num(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const CFG = {
  url: process.env.DS_BRIDGE_URL || 'https://chat.deepseek.com/',
  port: num('DS_BRIDGE_PORT', 8757),
  token: process.env.DS_BRIDGE_TOKEN || crypto.randomBytes(18).toString('hex'),
  minDelay: num('DS_BRIDGE_MIN_DELAY', 2200),
  maxDelay: num('DS_BRIDGE_MAX_DELAY', 6500),
  firstByteTimeout: num('DS_BRIDGE_FIRST_BYTE', 120000),
  taskTimeout: num('DS_BRIDGE_TASK_TIMEOUT', 900000),
  newChatTimeout: num('DS_BRIDGE_NEWCHAT_TIMEOUT', 180000),
  loginTimeout: num('DS_BRIDGE_LOGIN_TIMEOUT', 300000),
  genStartTimeout: num('DS_BRIDGE_GENSTART_TIMEOUT', 30000),
  appendMode: (process.env.DS_BRIDGE_MODE || 'append') !== 'serialize',
  mode: process.env.DS_BRIDGE_MODE || 'append',
  /* 网页版单次输入上限（平台口径约 4 万字 ≈ 5.2 万 token，动态调整）。超限在本地拒绝：
   * 不进串行队列、不消耗网页会话，也不会出现页面输入框静默吞字后「空回答」。 */
  maxInputChars: num('DS_BRIDGE_MAX_INPUT_CHARS', 40000),
  maxInputTokens: num('DS_BRIDGE_MAX_INPUT_TOKENS', 52000),
  /* 排障用：把每个 gen 的 url/status/body/原始 SSE/累计文本落到 gens/<reqId>.txt */
  dumpRaw: process.env.DS_BRIDGE_DUMP_RAW === '1',
};

/* ---------------- 主进程状态 ---------------- */
const state = {
  startedAt: Date.now(),
  status: { url: '', loggedIn: false, busy: false, title: '' },
  lastSeenAt: 0,
  lastModel: process.env.DS_BRIDGE_MODEL || 'deepseek-chat',
  thinkingOn: null,
  currentKey: null,
  currentSys: '',
  captureArmed: false,
  captured: [],
  learned: [],
  pendingCmds: new Map(),
  gens: new Map(), // reqId -> {text, raw, done, ok, error, waiters:[]}
  genWaiters: [], // 期待下一次生成开始的回调
  reqCounter: 0,
  runtimeSendCmd: null, // bindEngine() 里挂上，供 /newchat 调试端点使用
};

function tokenLine() {
  return 'DS_BRIDGE_TOKEN=' + CFG.token;
}

/* ---------------- 命令通道（CDP，带超时） ---------------- */
function sendCmd(cmd, timeoutMs) {
  const cmdId = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  return runtime.engine
    .execCmd(Object.assign({}, cmd, { cmdId }), timeoutMs)
    .then((r) => {
      if (!r || !r.ok) return { ok: false, cmdId, error: (r && r.error) || 'engine-exec-failed' };
      const val = r.value || {};
      if (val.ok === false) return { ok: false, cmdId, error: val.error || 'cmd-failed', detail: val };
      return Object.assign({}, val, { ok: true, cmdId });
    })
    .catch((e) => {
      const err = String((e && e.message) || e);
      const m = /^cmd-timeout:(.*)$/.exec(err);
      if (m) return { ok: false, cmdId, error: 'cmd-timeout:' + m[1] };
      return { ok: false, cmdId, error: err };
    });
}

/* ---------------- 页面事件拉取（替代收不到的 bindingCalled） ---------------- */
let draining = false;
async function drainEvents() {
  if (draining) return 0;
  draining = true;
  try {
    const r = await sendCmd({ type: 'drain' }, 20000);
    if (!r.ok || !Array.isArray(r.events) || !r.events.length) return 0;
    let n = 0;
    for (const ev of r.events) {
      if (!Array.isArray(ev) || !ev[0]) continue;
      n++;
      const fn = runtime.handlers[ev[0]];
      if (fn) {
        try {
          fn(ev[1]);
        } catch (e) {}
      }
    }
    return n;
  } catch (e) {
    return 0;
  } finally {
    draining = false;
  }
}

/* ---------------- SSE 生成流总线 ---------------- */
/* 每个 gen 的解析态：DeepSeek 把 THINK(思维链) 和 RESPONSE(正文) 放进同一个 fragments
 * 数组，两条流都用 p=response/fragments/-1/content 做 APPEND，且 -1 恒指最后一个 fragment，
 * 无 p 的默认增量帧同样作用于最后一个 fragment。因此必须自己跟踪当前 -1 指向谁，
 * 否则思维链会混进 text，或正文首段（快照帧里的初值）被丢掉。
 *   - 初始全量 state 帧只含 THINK fragment          -> fragMode=THINK
 *   - p=response/fragments 快照帧出现非 THINK 片段    -> fragMode=RESPONSE，
 *     并把该片段已有 content 一次性作为正文首段吐出（否则丢前缀，例如丢掉「春天」）。
 *   - THINK 片段只在首个全量帧领一次初值，之后快照里的全量思维链不重复累加。 */
function newParseState() {
  return { fragMode: 'RESPONSE', thinkSeen: false, respFragId: 0, respSeen: false };
}
function fragmentIsThink(f) {
  const t = String((f && f.type) || '');
  return t.toUpperCase() === 'THINK' || /think|reason/i.test(t);
}
function parseEvent(ev, st) {
  st = st || newParseState();
  const out = { deltas: [], done: false, messageId: null };
  const lines = ev.split(/\r?\n/);
  const dataLines = [];
  for (const l of lines) {
    if (/^data:/.test(l)) dataLines.push(l.replace(/^data:\s?/, ''));
  }
  if (!dataLines.length) return out;
  const raw = dataLines.join('\n').trim();
  if (raw === '[DONE]' || /^finish$/i.test(raw)) {
    out.done = true;
    return out;
  }
  let obj = null;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    return out;
  }
  if (obj == null) return out;
  /* event:title 帧只有 {content:"…"}：不是正文，绝不能进 node.content 兜底 */
  if (obj.p === undefined && obj.v === undefined && typeof obj.content === 'string' && Object.keys(obj).length === 1) {
    return out;
  }
  if (obj.message_id) out.messageId = obj.message_id;
  if (obj.msg_id) out.messageId = obj.msg_id;
  if (obj.request_message_id) out.messageId = obj.response_message_id || out.messageId;
  /* event: close 帧 → 流结束 */
  if (obj.click_behavior !== undefined) {
    out.done = true;
    return out;
  }
  /* 1) DeepSeek <op> 帧：{"p":"response/fragments/<id>/content","o":"APPEND","v":"增量文字"}
   *    chat.deepseek.com 的真实协议（用 tools/rawdiag.mjs 抓包实证，527 个事件）：
   *    - {"v":{"response":{...}}}                      → 全量 state 快照（含 fragments，THINK 初值）
   *    - {"p":"response/fragments/-1/content","o":"APPEND","v":"回答"} → 正文定界增量
   *    - {"v":"用户"}                                  → 默认值增量（逐字，无 p）
   *    - {"p":"response","o":"BATCH","v":[...]}         → 收尾统计（含 quasi_status:FINISHED）
   *    - {"p":"response/status","o":"SET","v":"FINISHED"}
   * 全部用 <op>/值通道，绝不递归 node.content（那会把整段历史一起吐出来）。 */
  if (obj.p && typeof obj.p === 'string') {
    const p = obj.p;
    if (/^response\/fragments\/-?\d+\/content$/.test(p)) {
      if (typeof obj.v === 'string' && obj.v) out.deltas.push({ text: obj.v, think: st.fragMode === 'THINK' });
      return out;
    }
    if ((p === 'response/status' || p === 'quasi_status') && obj.v === 'FINISHED') {
      out.done = true;
      return out;
    }
    if (p === 'response' && obj.o === 'BATCH' && Array.isArray(obj.v)) {
      for (const it of obj.v) {
        if (it && (it.p === 'quasi_status' || it.p === 'response/status') && it.v === 'FINISHED') out.done = true;
      }
      return out;
    }
    if (p === 'response/fragments' && Array.isArray(obj.v)) {
      for (const f of obj.v) {
        if (!f || typeof f.content !== 'string' || !f.content) continue;
        if (fragmentIsThink(f)) continue;
        if (!st.respSeen || f.id !== st.respFragId) {
          st.respSeen = true;
          st.respFragId = f.id;
          st.fragMode = 'RESPONSE';
          out.deltas.push({ text: f.content, think: false });
        }
      }
      return out;
    }
    /* 其余 p（usage_breakdown / accumulated_token_usage / elapsed_secs / response 本身）→ 忽略 */
    return out;
  }
  /* 2) 默认值增量帧 {"v":"<增量文字>"} */
  if (obj.p === undefined && typeof obj.v === 'string') {
    out.deltas.push({ text: obj.v, think: st.fragMode === 'THINK' });
    return out;
  }
  /* 3) 全量 state 帧 {"v":{"response":{...,"fragments":[{"type":"THINK","content":"..."}]}}} */
  if (obj.p === undefined && obj.v && typeof obj.v === 'object' && obj.v.response) {
    const r = obj.v.response;
    if (r.status === 'FINISHED') out.done = true;
    for (const f of (r.fragments || [])) {
      if (!f || typeof f.content !== 'string' || !f.content) continue;
      if (fragmentIsThink(f)) {
        if (!st.thinkSeen) {
          st.thinkSeen = true;
          st.fragMode = 'THINK';
          out.deltas.push({ text: f.content, think: true });
        }
        continue;
      }
      if (!st.respSeen || f.id !== st.respFragId) {
        st.respSeen = true;
        st.respFragId = f.id;
        st.fragMode = 'RESPONSE';
        out.deltas.push({ text: f.content, think: false });
      }
    }
    return out;
  }
  /* 4) 旧格式兜底：递归找 node.content（fetch 路径历史格式，DeepSeek 未再用） */
  const collect = (node, depth) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) {
      node.forEach((n) => collect(n, depth + 1));
      return;
    }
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

function getGen(reqId) {
  let g = state.gens.get(reqId);
  if (!g) {
    g = {
      reqId,
      url: '',
      status: 0,
      text: '',
      think: '',
      raw: [],
      rawCursor: 0,
      rawLen: -1,
      title: false,
      startedAt: Date.now(),
      done: false,
      ok: false,
      error: null,
      waiters: [],
      parseState: newParseState(),
    };
    state.gens.set(reqId, g);
  }
  return g;
}

/* 原始 SSE 一律从页面 rawStore 按游标拉取（inject.js v13），不再依赖 up('ds:gen-raw')：
 * up() 同时被 10000 条环形缓冲上限 + bindingCalled 收不到 + drain 整批丢失三重削弱。
 * 这里只做“拉-喂解析器”，游标推进可重入，丢一个周期只是晚 40-120ms。 */
const RAW_PULL_MAX = 24576;
function needsRawIds() {
  const now = Date.now();
  const ids = [];
  for (const [id, g] of state.gens) {
    const complete = g.rawLen >= 0 && g.done && g.rawCursor >= g.rawLen;
    const stale = now - g.startedAt > 300000;
    const unborn = !g.done && g.rawLen < 0 && now - g.startedAt > 90000;
    if (complete || stale || unborn) continue;
    ids.push(id);
    if (ids.length >= 8) break;
  }
  return ids;
}
let rawPullScheduled = false;
function scheduleRawPull(delayMs) {
  if (rawPullScheduled) return;
  rawPullScheduled = true;
  setTimeout(
    () => {
      rawPullScheduled = false;
      pullRawBatch().catch(() => {});
    },
    delayMs == null ? 60 : delayMs
  );
}
async function pullRawBatch() {
  const ids = needsRawIds();
  if (!ids.length) return;
  const items = ids.map((id) => ({
    reqId: id,
    from: state.gens.get(id).rawCursor,
    max: RAW_PULL_MAX,
  }));
  const r = await sendCmd({ type: 'rawPull', items }, 15000);
  let grew = false;
  if (r.ok && Array.isArray(r.items)) {
    for (const it of r.items) {
      const g = state.gens.get(it.reqId);
      if (!g) continue;
      if (typeof it.len === 'number') g.rawLen = it.len;
      if (it.chunk) {
        g.rawCursor += it.chunk.length;
        g.raw.push(it.chunk);
        g.buffer = (g.buffer || '') + it.chunk; // 解析器只吃 g.buffer，别只喂 g.raw
        await flushSseBuffer(it.reqId);
        grew = true;
      }
    }
  }
  if (needsRawIds().length) scheduleRawPull(grew ? 40 : 120);
}
/* gen-end 之后必须把尾部拉全再唤醒 waiter，否则最后几百字节被截断（finish:null 的成因之一） */
async function pullUntilComplete(reqId, maxLoops) {
  for (let i = 0; i < (maxLoops || 25); i++) {
    const g = state.gens.get(reqId);
    if (!g) return;
    let r;
    try {
      r = await sendCmd(
        { type: 'rawPull', items: [{ reqId: reqId, from: g.rawCursor, max: RAW_PULL_MAX }] },
        15000
      );
    } catch (e) {
      return;
    }
    const it = r.ok && Array.isArray(r.items) ? r.items[0] : null;
    if (!it) return;
    if (typeof it.len === 'number') g.rawLen = it.len;
    if (it.chunk) {
      g.rawCursor += it.chunk.length;
      g.raw.push(it.chunk);
      g.buffer = (g.buffer || '') + it.chunk; // 解析器只吃 g.buffer，别只喂 g.raw
      await flushSseBuffer(reqId);
    }
    if (g.rawLen >= 0 && g.rawCursor >= g.rawLen) return;
    if (g.rawLen < 0 && i >= 4) return;
    await sleep(25);
  }
}
async function flushSseBuffer(reqId) {
  const g = getGen(reqId);
  const buf = g.buffer || '';
  const parts = buf.split(/\r?\n\r?\n/);
  g.buffer = parts.pop() || '';
  for (const ev of parts) {
    const parsed = parseEvent(ev, g.parseState);
    if (parsed.messageId) g.messageId = parsed.messageId;
    if (parsed.deltas.length) {
      /* think 标记的增量（思维链）绝不能进 g.text：只收 !d.think 的部分 */
      const text = parsed.deltas.filter((d) => !d.think).map((d) => d.text || '').join('');
      const think = parsed.deltas.filter((d) => d.think).map((d) => d.text || '').join('');
      if (think) {
        g.think += think;
        for (const w of g.waiters.slice()) {
          try {
            w.onThink && w.onThink(think);
          } catch (e) {}
        }
      }
      if (text) {
        g.text += text;
        for (const w of g.waiters.slice()) {
          try {
            w.onDelta(text);
          } catch (e) {}
        }
      }
    }
    if (parsed.done) g.serverDone = true;
  }
}
function dumpGen(reqId) {
  if (!CFG.dumpRaw) return;
  try {
    const g = state.gens.get(reqId);
    if (!g) return;
    const dir = path.join(HOME, 'gens');
    fs.mkdirSync(dir, { recursive: true });
    const raw = (g.raw || []).join('');
    const head =
      'URL ' + g.url + '\n' +
      'STATUS ' + g.status + '\n' +
      'OK ' + g.ok + ' ERROR ' + (g.error || '') + '\n' +
      'REQBODY ' + JSON.stringify(g.requestBody || null) + '\n' +
      'TEXT-CHARS ' + (g.text || '').length + ' THINK-CHARS ' + (g.think || '').length + '\n' +
      'MESSAGE-ID ' + (g.messageId || '') + '\n' +
      'TEXT ' + JSON.stringify(g.text || '') + '\n' +
      'THINK ' + JSON.stringify(g.think || '') + '\n' +
      'RAW-BYTES ' + raw.length + '\n' +
      'TAIL-BUFFER ' + JSON.stringify(String(g.buffer || '').slice(0, 300)) + '\n';
    fs.writeFileSync(path.join(dir, String(reqId) + '.txt'), head + '---RAW---\n' + raw, 'utf8');
  } catch (e) {}
}
function genStart(info) {
  const g = getGen(info.reqId);
  g.url = info.url || g.url;
  g.status = info.status || 0;
  if (info.body) g.requestBody = info.body;
  /* 只让真正的 completion 流抢 waiter：chat_session/create 等其他 /api/v0/chat/* 请求
   * 也会触发 gen-start，先前不甄别 url 时 create_pow_challenge/create_session 会
   * 把 waiter 抢走，导致 completion 没人接 →「只回一个 role chunk」。 */
  if (/\/api\/v0\/chat\/completion/.test(g.url)) {
    /* 首条消息的 completion 请求 prompt 本身就是「用户：…\n\n助手：」，回答就在这条流里；
     * 会话标题是同一条流末尾的 event:title 帧。所以这里不做任何标题判别，
     * 只保证「首个 completion 流接 waiter，已有 waiter 的流不重复接」。 */
    const waiter = state.genWaiters.shift();
    if (waiter && !g.waiters.length) {
      g.waiters.push(waiter);
      waiter.onStart(g);
    } else if (waiter) {
      state.genWaiters.unshift(waiter); // 重复 start：还给下一条流
    }
    scheduleRawPull(30);
  }
  log('gen-start', info.reqId, g.url);
}
function genRaw(info) {
  const g = getGen(info.reqId);
  g.raw.push(info.raw);
  g.buffer = (g.buffer || '') + info.raw;
  if (state.captureArmed) {
    state.captured.push(info.raw);
    if (state.captured.length > 4) {
      state.captureArmed = false;
      log('capture complete, raw events=' + state.captured.length + ' chars=' + state.captured.join('').length);
    }
  }
  flushSseBuffer(info.reqId);
}
async function genEnd(info) {
  const g = getGen(info.reqId);
  if (state.captureArmed) {
    state.captured.push('<<STREAM-END ok=' + !!info.ok + '>>');
    state.captureArmed = false;
  }
  g.done = true;
  g.ok = !!info.ok;
  if (info.error) g.error = info.error;
  /* 先把这条流的原始数据拉全再解析+唤醒，否则尾部帧丢失（RAW-BYTES 664/732 截断）。 */
  try {
    await pullUntilComplete(info.reqId);
  } catch (e) {}
  flushSseBuffer(info.reqId);
  log(
    'gen-end',
    info.reqId,
    'chars=' + (g.text || '').length,
    'think=' + (g.think || '').length,
    'raw=' + (g.raw || []).join('').length,
    'cursor=' + g.rawCursor,
    'ok=' + g.ok
  );
  dumpGen(info.reqId);
  for (const w of g.waiters.slice()) {
    try {
      w.onEnd(g);
    } catch (e) {}
  }
  sendCmd({ type: 'rawRelease', ids: [info.reqId] }, 5000).catch(() => {});
  setTimeout(() => state.gens.delete(info.reqId), 60000).unref();
}
function genError(info) {
  const g = getGen(info.reqId);
  g.error = genErrorStr(info);
  log('gen-error', info.reqId, info.status, String(info.body || '').slice(0, 200));
  if (info.body) g.raw.push(String(info.body).slice(0, 2000));
  if (!g.text) {
    for (const w of g.waiters.slice()) {
      try {
        w.onEnd(Object.assign({}, g, { ok: false }));
      } catch (e) {}
    }
  }
}
function genErrorStr(info) {
  return 'upstream-' + (info && info.status ? info.status : 'error');
}
function expectGeneration(timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const i = state.genWaiters.indexOf(entry);
      if (i >= 0) state.genWaiters.splice(i, 1);
      reject(new Error('gen-start-timeout'));
    }, timeoutMs || CFG.genStartTimeout);
    const entry = {
      onStart: (g) => {
        clearTimeout(t);
        resolve(g);
      },
    };
    state.genWaiters.push(entry);
  });
}
function waitForGen(g, timeoutMs, onDelta, onThink) {
  return new Promise((resolve) => {
    let settled = false;
    const waiter = {
      onDelta: (t) => onDelta && onDelta(t),
      onThink: (t) => onThink && onThink(t),
      onEnd: (gg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: gg.ok && !gg.error, text: gg.text || '', think: gg.think || '', error: gg.error, raw: (gg.raw || []).join('') });
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, text: g.text || '', think: g.think || '', error: 'gen-timeout', raw: (g.raw || []).join('') });
    }, timeoutMs || CFG.taskTimeout);
    if (g.done) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: g.ok && !g.error, text: g.text || '', think: g.think || '', error: g.error, raw: (g.raw || []).join('') });
      return;
    }
    g.waiters.push(waiter);
  });
}

/* ---------------- 页面编排（被队列串行调用） ---------------- */
async function queryStatus(timeoutMs) {
  const r = await sendCmd({ type: 'status' }, timeoutMs || 15000);
  if (r.ok && r.status) {
    state.status = r.status;
    state.lastSeenAt = Date.now();
  }
  return r.status || state.status;
}

async function ensureReady() {
  /* 主动轮询页面状态，不等页面推送 */
  const deadline = Date.now() + CFG.loginTimeout;
  /* 不拉前台：Chrome 可能处于最小化/屏外（DS_BRIDGE_WINDOW），
   * 状态轮询不需要窗口可见；要唤起时走 openLogin/bringToFront。 */
  while (Date.now() < deadline) {
    let s = state.status;
    try {
      s = await queryStatus(15000);
    } catch (e) {}
    if (s && s.loggedIn && !s.busy) return true;
    await sleep(1500);
  }
  throw new Error('page-not-ready(未登录或仍忙:' + JSON.stringify(state.status) + ')');
}
async function setThinkingIfNeeded(on) {
  if (state.thinkingOn === on) return true;
  const r = await sendCmd({ type: 'setThinking', on }, 15000);
  if (r.ok) state.thinkingOn = on;
  else log('setThinking failed', on, r.error);
  return !!r.ok;
}
async function newChatSafe() {
  try {
    const r = await sendCmd({ type: 'newChat' }, CFG.newChatTimeout);
    if (!r.ok) throw new Error(r.error || 'unknown');
    if (r.manual) log('newChat: 未找到按钮或URL未变，可能已是新会话', r.url);
    state.currentKey = null;
    return true;
  } catch (e) {
    log('newChat failed', e && e.message);
    return false;
  }
}

/* 单次输入上限校验：字符口径 + token 口径双判（网页经验值 1 字≈1/1.3 token）。
 * 返回 null 表示放行；否则返回可直接展示给用户的中文错误。 */
function checkInputSize(text) {
  const chars = String(text || '').length;
  if (chars <= CFG.maxInputChars) return null;
  const est = Math.round(chars / 1.3);
  return (
    'input-too-large: 网页版单次输入上限约 ' + CFG.maxInputChars + ' 字（约 ' + CFG.maxInputTokens +
    ' token，动态调整），本次 ' + chars + ' 字（约 ' + est + ' token）。请压缩或拆分后重试'
  );
}

const ERR_MARKERS = /(rate limit|too many requests|try again later|verify you are|captcha|not logged in|unauthorized|session expired|频繁|验证)/i;

async function handleChat(task) {
  if (task.signal && task.signal.aborted) {
    const err = new Error('aborted');
    err.aborted = true;
    throw err;
  }
  await ensureReady();
  /* DSH 内置注入（runtime-context/time-context/model-selection）不进网页端：
   * 键、发送文本、空校验都以「过滤注入后」的视图为准。 */
  const dropped = (task.messages || []).length - stripInjectedMessages(task.messages).length;
  if (dropped > 0) log('ctx injections dropped', dropped);
  const key = conversationKey(task.messages);
  const followUp = CFG.appendMode && state.currentKey === key;
  if (!lastUserText(task.messages) || !lastUserText(task.messages).trim()) throw new Error('empty-prompt');
  const wantThink = /reason|r1|think/i.test(String(task.model || state.lastModel));
  /* 发送内容：serialize 模式整段折叠（仅限小会话）；append 模式永不重发历史——
   * 冷启动发「系统指令+末条消息」，续接只发末条，系统指令有变才带增量。 */
  const sysNow = systemText(task.messages);
  const composeText = () => {
    if (!CFG.appendMode) return serializeConversation(task.messages);
    if (!followUp) return appendPrompt(task.messages);
    if (sysNow && sysNow !== state.currentSys) return '【系统指令更新】\n' + sysNow + '\n\n' + lastUserText(task.messages);
    return lastUserText(task.messages);
  };
  let lastErr = 'unknown';
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = composeText();
    const over = checkInputSize(text);
    if (over) {
      const err = new Error(over);
      err.tooLarge = true;
      throw err;
    }
    if (task.signal && task.signal.aborted) {
      const err = new Error('aborted');
      err.aborted = true;
      throw err;
    }
    if (!followUp || attempt > 0) {
      await newChatSafe();
      await sleep(rand(600, 1400));
    }
    state.currentKey = key;
    state.currentSys = sysNow;
    await setThinkingIfNeeded(wantThink);
    let gen;
    try {
      const genP = expectGeneration(CFG.genStartTimeout);
      const cmdRes = await sendCmd({ type: 'send', text }, 25000);
      if (!cmdRes.ok) throw new Error('send-failed:' + cmdRes.error);
      gen = await genP;
    } catch (e) {
      lastErr = e && e.message;
      log('no response started', lastErr);
      await sleep(rand(4000, 8000));
      continue;
    }
    const res = await waitForGen(gen, CFG.taskTimeout, (delta) => {
      if (!task.signal || !task.signal.aborted) task.onChunk && task.onChunk(delta);
    }, (delta) => {
      if (!task.signal || !task.signal.aborted) task.onThink && task.onThink(delta);
    });
    if (res.ok && res.text && res.text.trim()) {
      if (ERR_MARKERS.test(res.text)) {
        log('upstream returned error-ish text', res.text.slice(0, 200));
        if (attempt === 0) {
          await sleep(rand(8000, 15000));
          continue;
        }
        throw new Error('upstream-blocked');
      }
      return { ok: true, text: res.text.trim(), think: res.think || '', raw: res.raw || '' };
    }
    lastErr = res.error || 'empty-completion';
    log('generation failed', gen.reqId, lastErr);
    await sleep(rand(5000, 10000));
  }
  throw new Error(lastErr);
}

/* ---------------- 队列 + 本地桥 ---------------- */
const serial = new SerialQueue({ minDelayMs: CFG.minDelay, maxDelayMs: CFG.maxDelay });
const queueAdapter = {
  enqueue: (task) => serial.enqueue(() => handleChat(task)),
  length: () => serial.length,
  get pending() {
    return serial.length;
  },
};

/* ---------------- 运行时 ---------------- */
const runtime = {
  engine: null,
  state,
  CFG,
  log,
  sendCmd,
  queue: queueAdapter,
  httpServer: null,
  drainEvents,
  handlers: {
    'ds:status': (p) => {
      state.status = p || {};
      state.lastSeenAt = Date.now();
    },
    'ds:gen-raw': (p) => genRaw(p || {}),
    'ds:gen-raw-ping': (p) => {
      if (p && p.reqId != null) scheduleRawPull(15);
    },
    'ds:gen-start': (p) => genStart(p || {}),
    'ds:gen-end': (p) => genEnd(p || {}),
    'ds:gen-error': (p) => genError(p || {}),
    'ds:learn': (p) => {
      state.learned.unshift(p || {});
      if (state.learned.length > 16) state.learned.pop();
      log('learn', JSON.stringify(p || {}));
    },
    'ds:api-error': (p) => {
      log('api-error', p && p.status, String((p && p.body) || '').slice(0, 200));
    },
    'ds:nav': (p) => {
      if (p && p.url && /chat\.deepseek\.com/.test(p.url)) state.status.url = p.url;
    },
    'ds:page-load': (p) => log('page-load', p && p.url),
    'ds:log': (m) => log('[page]', String(m || '').slice(0, 2000)),
  },
};

function bindEngine(engine) {
  runtime.engine = engine;
  state.runtimeSendCmd = sendCmd;
  /* 唤起登录：前置当前 Chrome 窗口并导航到目标站点（未登录时站点自带登录弹窗）。
   * 供 POST /login 使用——插件在 assertReady 发现未登录时自动调用。 */
  state.openLogin = async () => {
    try {
      await engine.bringToFront();
      const r = await engine.navigate(CFG.url);
      try { await engine.bringToFront(); } catch (e) {}
      if (r && r.ok) return { ok: true, url: CFG.url };
      return { ok: false, error: (r && r.error) || 'navigate-failed' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };
  runtime.openLogin = state.openLogin;
  for (const [ch, fn] of Object.entries(runtime.handlers)) {
    engine.on(ch, fn);
  }
  engine.on('browser-exit', () => {
    log('browser process exited; bridge serving 503');
  });
}

function startServer() {
  runtime.httpServer = makeServer({
    queue: queueAdapter,
    state,
    log: log,
    token: CFG.token,
    port: CFG.port,
    limits: { maxInputChars: CFG.maxInputChars, maxInputTokens: CFG.maxInputTokens },
  });
  runtime.httpServer.listen(CFG.port, '127.0.0.1', () => {
    log('bridge listening', 'http://127.0.0.1:' + CFG.port, tokenLine(), 'mode=' + CFG.mode);
  });
}

module.exports = { runtime, CFG, log, bindEngine, startServer, state, checkInputSize, runtime_ERR: null };