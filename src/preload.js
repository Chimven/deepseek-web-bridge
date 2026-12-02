'use strict';
/* preload.js — 注入 chat.deepseek.com 页面主世界（contextIsolation:false）
 * 职责：
 *  1. patch window.fetch / XMLHttpRequest：学习真实请求形状 + tee 中继 SSE 流（页面无感）
 *  2. DOM 驱动：写输入框、点发送、新开会话、切换深度思考
 *  3. 页面状态上报：登录态 / 忙碌 / URL / 路由变化
 * 所有对 chat.deepseek.com 的请求都由页面自己的代码发出（认证/PoW 全在页面内计算），
 * 本文件不做任何协议复刻 —— 这是"不易封号"的核心。
 */
const { ipcRenderer } = require('electron');

let reqCounter = 0;
let activeRelays = 0;
let lastLearnAt = 0;
let lastLearnUrl = '';
const learned = [];

/* ---------- 上报 ---------- */
function up(channel, payload) {
  try {
    ipcRenderer.send(channel, payload);
  } catch (e) {}
}
function log() {
  try {
    up('ds:log', Array.from(arguments).map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  } catch (e) {}
}
function truncate(s, n) {
  s = String(s == null ? '' : s);
  return s.length > (n || 4000) ? s.slice(0, n || 4000) + `…[+${s.length - (n || 4000)}chars]` : s;
}

function safeHeaders(h) {
  if (!h) return {};
  let entries;
  try {
    entries = h instanceof Headers ? Array.from(h.entries()) : Object.entries(h);
  } catch (e) {
    return {};
  }
  const out = {};
  for (const [k, v] of entries) {
    const kl = String(k).toLowerCase();
    if (kl === 'authorization' || kl === 'cookie' || kl.indexOf('token') >= 0 || kl.indexOf('pow') >= 0) {
      out[k] = '<redacted len=' + String(v).length + '>';
    } else if (typeof v === 'string') {
      out[k] = truncate(v, 300);
    }
  }
  return out;
}

function maybeLearn(meta) {
  const now = Date.now();
  if (now - lastLearnAt < 250 && lastLearnUrl === meta.url) return;
  lastLearnAt = now;
  lastLearnUrl = meta.url;
  learned.unshift(meta);
  if (learned.length > 16) learned.pop();
  up('ds:learn', meta);
}

/* ---------- fetch 拦截：学习 + tee 中继 ---------- */
const origFetch = window.fetch;
if (typeof origFetch === 'function') {
  window.fetch = function (input, init) {
    let url, method, headers;
    try {
      url = input instanceof Request ? input.url : String(input);
      method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      headers = (init && init.headers) || (input instanceof Request ? input.headers : undefined);
    } catch (e) {
      return origFetch.apply(this, arguments);
    }
    let bodyP = null;
    try {
      if (input instanceof Request) {
        const clone = input.clone();
        bodyP = clone.text().catch(() => '');
      } else {
        const b = init && init.body;
        if (typeof b === 'string') bodyP = Promise.resolve(b);
        else if (b && typeof b.text === 'function') bodyP = b.text().catch(() => '');
        else if (b instanceof Uint8Array) bodyP = Promise.resolve(new TextDecoder().decode(b));
      }
    } catch (e) {}
    const args = arguments;
    return origFetch.apply(this, args).then(
      async (resp) => {
        try {
          if (!/chat\.deepseek\.com/.test(url) || !/\/api\//i.test(url)) return resp;
          const ct = (resp.headers && resp.headers.get('content-type')) || '';
          if (!/json|text|stream/i.test(ct)) return resp;
          let ours = null;
          try {
            const [a, b] = resp.body.tee();
            ours = new Response(a, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
            resp = new Response(b, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
          } catch (e) {
            ours = null;
          }
          const bodyText = bodyP ? String(await bodyP) : '';
          if (method === 'POST' || /event-stream/i.test(ct)) {
            maybeLearn({ url, method, headers: safeHeaders(headers), body: truncate(bodyText), at: Date.now() });
          }
          if (/text\/event-stream/i.test(ct) && ours) {
            relaySSE(ours, url, method, bodyText);
          } else if (ours) {
            if (resp.status !== 200) {
              const t = await ours.text().catch(() => '');
              up('ds:api-error', { url, status: resp.status, body: truncate(t), at: Date.now() });
            } else {
              ours.text().catch(() => {}); // 排空，避免背压卡住页面分支
            }
          }
        } catch (e) {
          log('observe error', e);
        }
        return resp;
      },
      (err) => {
        throw err;
      }
    );
  };
}

/* 原始分片合并后按 60ms 批量回传，减少 IPC 次数 */
const rawBuffers = new Map();
let rawFlushTimer = null;
function enqueueRaw(reqId, text) {
  if (!text) return;
  rawBuffers.set(reqId, (rawBuffers.get(reqId) || '') + text);
  if (!rawFlushTimer) rawFlushTimer = setTimeout(flushRaw, 60);
}
function flushRaw() {
  rawFlushTimer = null;
  if (!rawBuffers.size) return;
  for (const [reqId, txt] of rawBuffers) up('ds:gen-raw', { reqId, raw: txt });
  rawBuffers.clear();
}

async function relaySSE(resp, url, method, bodyText) {
  const reqId = ++reqCounter;
  activeRelays++;
  up('ds:gen-start', { reqId, url, method, status: resp.status, body: truncate(bodyText, 2000), at: Date.now() });
  try {
    if (resp.status !== 200) {
      const t = await new Response(resp.body).text().catch(() => '');
      up('ds:gen-error', { reqId, status: resp.status, body: truncate(t) });
      return;
    }
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = dec.decode(value, { stream: true });
      enqueueRaw(reqId, text);
    }
    flushRaw();
    up('ds:gen-end', { reqId, ok: true });
  } catch (e) {
    flushRaw();
    up('ds:gen-end', { reqId, ok: false, error: String((e && e.message) || e) });
  } finally {
    activeRelays--;
  }
}

/* ---------- XHR 拦截（部分站点仍用 XHR 走 SSE） ---------- */
const origOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (m, u) {
  try {
    this.__dsMeta = { method: String(m || 'GET').toUpperCase(), url: String(u) };
  } catch (e) {}
  return origOpen.apply(this, arguments);
};
const origSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function (body) {
  try {
    const meta = this.__dsMeta;
    if (meta && /chat\.deepseek\.com/.test(meta.url) && /\/api\//i.test(meta.url) && typeof body === 'string') {
      maybeLearn({ url: meta.url, method: meta.method, headers: {}, body: truncate(body), at: Date.now() });
    }
    if (meta && /chat\.deepseek\.com/.test(meta.url) && /\/api\//i.test(meta.url)) {
      this.__dsLastLen = 0;
      this.addEventListener('progress', () => trackXhr(this));
      this.addEventListener('load', () => trackXhr(this, true));
      this.addEventListener('loadend', () => {
        if (this.__dsPending) {
          up('ds:gen-end', { reqId: this.__dsReqId, ok: true });
          this.__dsPending = false;
        }
      });
    }
  } catch (e) {}
  return origSend.apply(this, arguments);
};
function trackXhr(xhr) {
  try {
    const t = xhr.responseText || '';
    if (!t) return;
    if (!xhr.__dsPending) {
      xhr.__dsPending = true;
      const reqId = ++reqCounter;
      xhr.__dsReqId = reqId;
      activeRelays++;
      up('ds:gen-start', { reqId, url: xhr.__dsMeta.url, method: xhr.__dsMeta.method, status: xhr.status, at: Date.now() });
    }
    const delta = t.substring(xhr.__dsLastLen);
    xhr.__dsLastLen = t.length;
    if (delta) enqueueRaw(xhr.__dsReqId, delta);
  } catch (e) {}
}

/* ---------- DOM 驱动 ---------- */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function visible(el) {
  return !!(el.offsetParent || (el.getClientRects && el.getClientRects().length));
}
function findComposer() {
  let best = null;
  let bestArea = 0;
  const score = (el) => {
    const r = el.getBoundingClientRect();
    const a = r.width * r.height;
    if (a > bestArea && visible(el)) {
      best = el;
      bestArea = a;
    }
  };
  document.querySelectorAll('textarea').forEach(score);
  if (best) return best;
  document.querySelectorAll('[contenteditable="true"], [role="textbox"]').forEach(score);
  return best;
}

function setText(el, text) {
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
    } catch (e) {}
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function findSendButton(el) {
  const root = el.closest('form') || el.parentElement || document.body;
  const r = el.getBoundingClientRect();
  let best = null;
  let bestScore = -Infinity;
  for (const b of root.querySelectorAll('button, [role="button"]')) {
    if (!visible(b)) continue;
    const label = ((b.getAttribute && (b.getAttribute('aria-label') || b.getAttribute('title'))) || b.textContent || '').trim();
    let s = 0;
    if (/发送|send|提交/i.test(label)) s += 10;
    const br = b.getBoundingClientRect();
    s -= Math.min(Math.abs(br.top - r.bottom), 800) / 200;
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') s -= 6;
    if (s > bestScore) {
      bestScore = s;
      best = b;
    }
  }
  return best;
}

async function trySend(el) {
  const btn = findSendButton(el);
  if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
    btn.click();
    return { via: 'button', label: ((btn.getAttribute && (btn.getAttribute('aria-label') || btn.getAttribute('title'))) || btn.textContent || '').trim() };
  }
  for (const type of ['keydown', 'keypress']) {
    el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  }
  return { via: 'enter' };
}

function findNewChatButton() {
  const nodes = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(visible);
  const pat = /(开启新对话|新对话|新建对话|新的对话|new chat|new conversation)/i;
  return (
    nodes.find((n) => {
      const t = ((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '') + ' ' + (n.textContent || '');
      return t.length < 60 && pat.test(t);
    }) || null
  );
}

async function cmdNewChat() {
  const before = location.href;
  const btn = findNewChatButton();
  if (btn) {
    btn.click();
    await sleep(700);
  }
  const after = location.href;
  return { ok: after !== before, url: after, found: !!btn, manual: after === before };
}

function readToggleState(el) {
  if (el.getAttribute && el.getAttribute('aria-checked')) return el.getAttribute('aria-checked') !== 'false';
  const cls = typeof el.className === 'string' ? el.className : '';
  if (/checked|active|selected|on-|-on\b/i.test(cls)) return true;
  const sw = el.querySelector && el.querySelector('[aria-checked]');
  if (sw) return sw.getAttribute('aria-checked') !== 'false';
  return null;
}

async function cmdSetThinking(on) {
  const nodes = Array.from(
    document.querySelectorAll('button, [role="button"], [role="switch"], [role="checkbox"], label, div, span')
  ).filter(visible);
  const pat = /(深度思考|R1|reasoner|think)/i;
  const hit = nodes
    .filter((n) => {
      const t = (((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '') + ' ' + (n.textContent || '')).trim();
      return t.length <= 40 && pat.test(t) && !/输入|回复|回答/.test(t);
    })
    .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
  if (!hit) return { ok: false, reason: 'not-found' };
  const state = readToggleState(hit);
  if (state === on) return { ok: true, changed: false, on, label: (hit.textContent || '').trim() };
  hit.click();
  await sleep(300);
  return { ok: true, changed: true, on, now: readToggleState(hit), label: (hit.textContent || '').trim() };
}

/* ---------- 状态上报 ---------- */
function pageStatus() {
  const composer = findComposer();
  const url = location.href;
  const loginish = /passport|login|signin/i.test(url) || !!document.querySelector('input[type="password"]');
  return { url, loggedIn: !!composer && !loginish, busy: activeRelays > 0, hasComposer: !!composer, title: document.title };
}
setInterval(() => {
  try {
    up('ds:status', pageStatus());
  } catch (e) {}
}, 2000);
up('ds:status', pageStatus());
window.addEventListener('DOMContentLoaded', () => up('ds:status', pageStatus()));
window.addEventListener('load', () => {
  up('ds:page-load', { url: location.href });
  up('ds:status', pageStatus());
});
let _href = location.href;
setInterval(() => {
  if (location.href !== _href) {
    _href = location.href;
    up('ds:nav', { url: _href });
    up('ds:status', pageStatus());
  }
}, 800);

/* ---------- 指令入口 ---------- */
ipcRenderer.on('ds:cmd', (ev, cmd) => {
  (async () => {
    const res = { cmdId: cmd && cmd.cmdId, type: cmd && cmd.type };
    try {
      if (!cmd) throw new Error('empty-cmd');
      if (cmd.type === 'send') {
        const el = findComposer();
        if (!el) throw new Error('composer-not-found');
        setText(el, cmd.text);
        await sleep(120 + Math.random() * 280);
        const info = await trySend(el);
        res.ok = true;
        res.via = info.via;
      } else if (cmd.type === 'newChat') {
        const r = await cmdNewChat();
        res.ok = r.ok;
        res.manual = r.manual;
        res.url = r.url;
        res.found = r.found;
      } else if (cmd.type === 'setThinking') {
        const r = await cmdSetThinking(!!cmd.on);
        res.ok = r.ok;
        res.detail = r;
        if (!r.ok) throw new Error(r.reason || 'toggle-failed');
      } else if (cmd.type === 'status') {
        res.ok = true;
        res.status = pageStatus();
      } else {
        throw new Error('unknown-cmd:' + cmd.type);
      }
    } catch (e) {
      res.ok = false;
      res.error = String((e && e.message) || e);
    }
    up('ds:cmd-result', res);
  })();
});

/* ---------- 调试入口（控制台可用） ---------- */
window.__dsAgent = {
  status: pageStatus,
  learned,
  newChat: () => cmdNewChat(),
  setThinking: (on) => cmdSetThinking(on),
  sendText: async (t) => {
    const el = findComposer();
    if (!el) return { ok: false, error: 'composer-not-found' };
    setText(el, t);
    await sleep(200);
    return trySend(el);
  },
};
log('ds-bridge preload ready on', location.host);