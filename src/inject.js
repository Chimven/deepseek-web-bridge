'use strict';
/* inject.js — 注入 chat.deepseek.com 页面主世界的桥接脚本（CDP Runtime.addScriptToEvaluateOnNewDocument）
 * 这是 src/preload.js 的 CDP 移植版，职责完全一致：
 *  1. patch window.fetch / XMLHttpRequest：学习真实请求形状 + tee 中继 SSE 流（页面无感）
 *  2. DOM 驱动：写输入框、点发送、新开会话、切换深度思考
 *  3. 页面状态上报：登录态 / 忙碌 / URL / 路由变化
 * 所有对 chat.deepseek.com 的请求都由页面自己的代码发出（认证/PoW 全在页面内计算），
 * 本文件不做任何协议复刻 —— 这是“不易封号”的核心。
 *
 * 与 Electron preload 的唯一差别是传输层：
 *   - 上报：up(channel,payload) → window.__dshUp(channel,payload)（宿主经 Runtime.addBinding 提供）
 *   - 指令：window.__dsExec(cmd) 返回 Promise（宿主经 Runtime.evaluate awaitPromise 调用）
 * 调试台仍保留 window.__dsAgent。
 */
(function () {
  /* ⚠️ 每次改本文件都必须 +1，否则 window.__dsInjected === VER 会直接 return，
   * 页面继续跑旧逻辑（表现为“改了不生效”）。 */
  var DS_INJECT_VERSION = '16';
  if (window.__dsInjected === DS_INJECT_VERSION) return;
  /* 老版本（同源重注入）可能把 __dsInjected 定义成不可配置，直接重定义会抛错 */
  try {
    Object.defineProperty(window, '__dsInjected', { value: DS_INJECT_VERSION, configurable: true });
  } catch (e) {}

  var reqCounter = 0;
  var activeRelays = 0;
  var lastRelayEndAt = 0;
  var lastLearnAt = 0;
  var lastLearnUrl = '';
  var learned = [];
  /* v16：多实例共享同一缓冲——老实例的 trackXhr 也写这里，drain 才看得到 */
  var upBuf = window.__dsSharedUpBuf || (window.__dsSharedUpBuf = []);
  try { Object.defineProperty(window, '__dsUpBuf', { get: function () { return upBuf; }, configurable: true }); } catch (e) {}

  function up(channel, payload) {
    /* v16：__dshUp 仅作兜底。桥侧 bindEngine 已 engine.on(ch) 订阅同一事件，
     * 若这里也投递，gen-raw 等大帧会被双份消费（drain 一份 + emit 一份）。
     * 约定：只在 window.__dsDrainDisabled 为真时才走 binding。 */
    try {
      if (window.__dsDrainDisabled) {
        var fn = window.__dshUp;
        if (typeof fn === 'function') fn(channel, payload);
      }
    } catch (e) {}
    /* CDP Runtime.addBinding 的 bindingCalled 事件在桥侧收不到（见 runtime.js 头部注释），
     * 故同时写入本地环形缓冲，宿主用 __dsExec({type:'drain'}) 取走。 */
    try {
      upBuf.push([channel, payload == null ? null : payload, Date.now()]);
      if (upBuf.length > 10000) upBuf.splice(0, upBuf.length - 10000);
    } catch (e) {}
  }
  function log() {
    try {
      var parts = Array.prototype.slice.call(arguments).map(function (a) {
        return typeof a === 'string' ? a : JSON.stringify(a);
      });
      up('ds:log', parts.join(' '));
    } catch (e) {}
  }
  /* ⚠️ 关键：DeepSeek 的 XHR 用相对路径 open('/api/v0/chat/completion')，
   * 直接拿字符串判断主机名永远不匹配。所有 url 必须先 resolve 成绝对地址。 */
  function absUrl(u) {
    try { return new URL(String(u), location.href).href; } catch (e) { return String(u); }
  }
  function truncate(s, n) {
    s = String(s == null ? '' : s);
    return s.length > (n || 4000) ? s.slice(0, n || 4000) + s.slice(0, 0) + `…[+${s.length - (n || 4000)}chars]` : s;
  }

  function safeHeaders(h) {
    if (!h) return {};
    var entries;
    try {
      entries = h instanceof Headers ? Array.from(h.entries()) : Object.entries(h);
    } catch (e) {
      return {};
    }
    var out = {};
    for (const [k, v] of entries) {
      var kl = String(k).toLowerCase();
      if (kl === 'authorization' || kl === 'cookie' || kl.indexOf('token') >= 0 || kl.indexOf('pow') >= 0) {
        out[k] = '<redacted len=' + String(v).length + '>';
      } else if (typeof v === 'string') {
        out[k] = truncate(v, 300);
      }
    }
    return out;
  }

  function maybeLearn(meta) {
    var now = Date.now();
    if (now - lastLearnAt < 250 && lastLearnUrl === meta.url) return;
    lastLearnAt = now;
    lastLearnUrl = meta.url;
    learned.unshift(meta);
    if (learned.length > 16) learned.pop();
    up('ds:learn', meta);
  }

  /* ---------- fetch 拦截：学习 + tee 中继 ---------- */
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      var url, method, headers;
      try {
        url = input instanceof Request ? input.url : absUrl(input);
        method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        headers = (init && init.headers) || (input instanceof Request ? input.headers : undefined);
      } catch (e) {
        return origFetch.apply(this, arguments);
      }
      var bodyP = null;
      try {
        if (input instanceof Request) {
          var clone = input.clone();
          bodyP = clone.text().catch(function () { return ''; });
        } else {
          var b = init && init.body;
          if (typeof b === 'string') bodyP = Promise.resolve(b);
          else if (b && typeof b.text === 'function') bodyP = b.text().catch(function () { return ''; });
          else if (b instanceof Uint8Array) bodyP = Promise.resolve(new TextDecoder().decode(b));
        }
      } catch (e) {}
      var args = arguments;
      return origFetch.apply(this, args).then(
        async function (resp) {
          try {
            if (!/chat\.deepseek\.com/.test(url) || !/\/api\//i.test(url)) return resp;
            var ct = (resp.headers && resp.headers.get('content-type')) || '';
            if (!/json|text|stream/i.test(ct)) return resp;
            var ours = null;
            try {
              var pair = resp.body.tee();
              ours = new Response(pair[0], { status: resp.status, statusText: resp.statusText, headers: resp.headers });
              resp = new Response(pair[1], { status: resp.status, statusText: resp.statusText, headers: resp.headers });
            } catch (e) {
              ours = null;
            }
            var bodyText = bodyP ? String(await bodyP) : '';
            if (method === 'POST' || /event-stream/i.test(ct)) {
              maybeLearn({ url: url, method: method, headers: safeHeaders(headers), body: truncate(bodyText), at: Date.now() });
            }
            if (/text\/event-stream/i.test(ct) && ours) {
              relaySSE(ours, url, method, bodyText);
            } else if (ours) {
              if (resp.status !== 200) {
                var t = await ours.text().catch(function () { return ''; });
                up('ds:api-error', { url: url, status: resp.status, body: truncate(t), at: Date.now() });
              } else {
                ours.text().catch(function () {}); // 排空，避免背压卡住页面分支
              }
            }
          } catch (e) {
            log('observe error', e);
          }
          return resp;
        },
        function (err) {
          throw err;
        }
      );
    };
  }

  /* 原始 SSE 的权威副本：宿主用 rawPull 按游标增量拉取。
   * 为什么不再让原始数据走 up('ds:gen-raw')：
   *  1. __dsUpBuf 上限 10000 条，超出 splice 丢最旧 —— 高频流式下 raw 事件最容易被丢；
   *  2. 大 payload 走 Runtime.addBinding 的 bindingCalled 在桥侧根本收不到（见头部注释）；
   *  3. drain 一次性清空 __dsUpBuf，超大 events 数组整批丢失 = 整段 SSE 丢失。
   * rawStore 只增不删（按游标切片幂等返回），宿主拉完可 rawRelease。 */
  var rawStore = {};
  function storeRaw(reqId, text) {
    if (!text) return;
    var e = rawStore[reqId];
    if (!e) {
      e = { buf: '', at: Date.now() };
      rawStore[reqId] = e;
      rawPrune();
    }
    e.buf += text;
    e.at = Date.now();
  }
  function rawPrune() {
    try {
      var ids = Object.keys(rawStore);
      if (ids.length <= 24) return;
      ids.sort(function (a, b) { return (rawStore[b].at || 0) - (rawStore[a].at || 0); });
      for (var i = 24; i < ids.length; i++) delete rawStore[ids[i]];
    } catch (e) {}
  }

  /* 原始分片合并后按 60ms 批量发一个轻量 ping（不带 payload），告诉宿主“有新数据可拉” */
  var rawBuffers = new Map();
  var rawFlushTimer = null;
  function enqueueRaw(reqId, text) {
    if (!text) return;
    storeRaw(reqId, text);
    rawBuffers.set(reqId, (rawBuffers.get(reqId) || '') + text);
    if (!rawFlushTimer) rawFlushTimer = setTimeout(flushRaw, 60);
  }
  function flushRaw() {
    rawFlushTimer = null;
    if (!rawBuffers.size) return;
    for (var [reqId, txt] of rawBuffers) up('ds:gen-raw-ping', { reqId: reqId, bytes: txt.length });
    rawBuffers.clear();
  }

  async function relaySSE(resp, url, method, bodyText) {
    var reqId = ++reqCounter;
    activeRelays++;
    up('ds:gen-start', { reqId: reqId, url: url, method: method, status: resp.status, body: truncate(bodyText, 2000), at: Date.now() });
    try {
      if (resp.status !== 200) {
        var t = await new Response(resp.body).text().catch(function () { return ''; });
        up('ds:gen-error', { reqId: reqId, status: resp.status, body: truncate(t) });
        return;
      }
      var reader = resp.body.getReader();
      var dec = new TextDecoder();
      while (true) {
        var r = await reader.read();
        if (r.done) break;
        var text = dec.decode(r.value, { stream: true });
        enqueueRaw(reqId, text);
      }
      flushRaw();
      up('ds:gen-end', { reqId: reqId, ok: true });
    } catch (e) {
      flushRaw();
      up('ds:gen-end', { reqId: reqId, ok: false, error: String((e && e.message) || e) });
    } finally {
      activeRelays--;
    }
  }

  /* ---------- XHR 拦截（部分站点仍用 XHR 走 SSE） ---------- */
  /* ⚠️ DeepSeek 的 XHR 用的是 **相对路径**（xhr.open('POST','/api/v0/chat/completion')），
   * 直接拿原始参数做 /chat\.deepseek\.com/ 匹配永远为假 → 中继永远不武装。必须规范化。 */
  function absUrl(u) {
    var s = String(u == null ? '' : u);
    try { return new URL(s, location.href).href; } catch (e) { return s; }
  }
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    try {
      this.__dsMeta = { method: String(m || 'GET').toUpperCase(), url: absUrl(u), raw: String(u) };
    } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  /* XHR 回调用属性式注册（onprogress/onload/onloadend）而不是 addEventListener：
   * ① DeepSeek 会复用同一个 XHR 实例连发多次请求（回答流结束后紧接发标题生成流），
   *   addEventListener 会无限堆积监听器；② 复用实例若不清状态，第二次请求的 SSE
   *   会被 append 到第一次请求的 gen 上——这就是「回答尾部混入标题文本」的根因。
   * 属性式注册天然覆盖上一次的回调，且每次 send 都重置游标与 gen 归属。 */
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    try {
      var meta = this.__dsMeta;
      var tracked = !!(meta && /chat\.deepseek\.com/.test(meta.url) && /\/api\//i.test(meta.url));
      if (tracked) {
        /* 每次 send 都是全新一次请求：清掉上一次请求残留的状态 */
        this.__dsBody = typeof body === 'string' ? truncate(body, 2000) : '';
        this.__dsReqId = 0;
        this.__dsPending = false;
        this.__dsLastLen = 0;
        var self = this;
        this.onprogress = function () { trackXhr(self); };
        this.onload = function () { trackXhr(self, true); };
        this.onloadend = function () {
          var reqId = self.__dsReqId;
          self.__dsPending = false;
          if (reqId) {
            up('ds:gen-end', { reqId: reqId, ok: true });
            if (activeRelays > 0) activeRelays--;
            lastRelayEndAt = Date.now();
            flushRaw();
          }
        };
        if (typeof body === 'string') {
          maybeLearn({ url: meta.url, method: meta.method, headers: {}, body: truncate(body), at: Date.now() });
        }
      }
    } catch (e) {}
    return origSend.apply(this, arguments);
  };
  function trackXhr(xhr) {
    try {
      var t = xhr.responseText || '';
      if (!t) return;
      if (!xhr.__dsPending) {
        xhr.__dsPending = true;
        var reqId = ++reqCounter;
        xhr.__dsReqId = reqId;
        activeRelays++;
        up('ds:gen-start', { reqId: reqId, url: xhr.__dsMeta.url, method: xhr.__dsMeta.method, status: xhr.status, body: truncate(xhr.__dsBody || '', 1200), at: Date.now() });
      }
      var delta = t.substring(xhr.__dsLastLen);
      xhr.__dsLastLen = t.length;
      if (delta) enqueueRaw(xhr.__dsReqId, delta);
    } catch (e) {}
  }

  /* ---------- DOM 驱动 ---------- */
  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }
  function visible(el) {
    return !!(el.offsetParent || (el.getClientRects && el.getClientRects().length));
  }
  function findComposer() {
    var best = null;
    var bestArea = 0;
    var score = function (el) {
      var r = el.getBoundingClientRect();
      var a = r.width * r.height;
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
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      try {
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, text);
      } catch (e) {}
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function findSendButton(el) {
    var root = el.closest('form') || el.parentElement || document.body;
    var r = el.getBoundingClientRect();
    var best = null;
    var bestScore = -Infinity;
    var btns = root.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (!visible(b)) continue;
      var label = ((b.getAttribute && (b.getAttribute('aria-label') || b.getAttribute('title'))) || b.textContent || '').trim();
      var s = 0;
      if (/发送|send|提交/i.test(label)) s += 10;
      var br = b.getBoundingClientRect();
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
    var btn = findSendButton(el);
    if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
      btn.click();
      return { via: 'button', label: ((btn.getAttribute && (btn.getAttribute('aria-label') || btn.getAttribute('title'))) || btn.textContent || '').trim() };
    }
    for (var type of ['keydown', 'keypress']) {
      el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }
    return { via: 'enter' };
  }

  function findNewChatButton() {
    var pat = /(开启新对话|新对话|新建对话|新的对话|new chat|new conversation)/i;
    function txt(n) {
      return (((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '') + ' ' + (n.textContent || '')).replace(/\s+/g, ' ').trim();
    }
    /* 1. 首选：button/[role=button]/a（侧栏展开或无 aria 差异时命中） */
    var nodes = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(visible);
    var hit = nodes.find(function (n) { var t = txt(n); return t.length > 0 && t.length < 60 && pat.test(t); });
    if (hit) return hit;
    /* 2. 兜底：DeepSeek 新版是 <div tabindex=0><span>开启新对话</span></div>，
     *    侧栏折叠时 aria-label 为空，靠 tabindex + 文本命中 */
    var cands = Array.from(document.querySelectorAll('div[tabindex="0"], [role="button"], [class*="ds-button"]')).filter(visible);
    cands = cands.filter(function (n) {
      if (n.querySelector && n.querySelector('div[tabindex="0"][class*="ds-button"], [role="button"][class*="ds-button"]')) return false;
      var t = txt(n);
      if (!pat.test(t)) return false;
      var r = n.getBoundingClientRect();
      return r.x < 640 && r.width > 40 && r.height > 20 && r.top >= 0 && r.bottom <= (window.innerHeight || 800) + 40;
    });
    cands.sort(function (a, b) {
      var ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height); /* 越具体的元素优先 */
    });
    return cands[0] || null;
  }

  async function cmdNewChat() {
    var before = location.href;
    var btn = findNewChatButton();
    if (btn) {
      btn.click();
      /* DeepSeek 新版是 SPA：点“开启新对话”通常只清空当前会话、不改 URL。
       * 所以不能再用“URL 变了”判成功 —— 等 composer 就绪且输入框为空即可。 */
      for (var i = 0; i < 20; i++) {
        await sleep(120);
        var el = findComposer();
        if (el && !(el.value || el.textContent || '').trim()) {
          return { ok: true, url: location.href, found: true, manual: false, waited: i };
        }
      }
      return { ok: true, url: location.href, found: true, manual: true };
    }
    /* 没找到按钮：退化为直接导航到首页也能进干净会话 */
    if (!before) return { ok: false, url: before, found: false, manual: true };
    location.href = '/';
    for (var j = 0; j < 20; j++) {
      await sleep(120);
      if (findComposer()) return { ok: true, url: location.href, found: false, manual: 'nav' };
    }
    return { ok: false, url: location.href, found: false, manual: 'nav-failed' };
  }

  /* 读开关状态：真 UI 用 aria-pressed（老逻辑只认 aria-checked + className 启发式，会被 ds-toggle-button 之类类名误判成 on） */
  function readToggleState(el) {
    var v = el.getAttribute && (el.getAttribute('aria-pressed') || el.getAttribute('aria-checked') || el.getAttribute('aria-selected'));
    if (v != null && v !== '') return v !== 'false';
    var cls = typeof el.className === 'string' ? el.className : '';
    if (/(^|[\s_-])(on|active|checked|selected|pressed)([\s_-]|$)/i.test(cls)) return true;
    if (/(^|[\s_-])(off|inactive|unchecked)([\s_-]|$)/i.test(cls)) return false;
    var sw = el.querySelector && el.querySelector('[aria-pressed],[aria-checked]');
    if (sw) return (sw.getAttribute('aria-pressed') || sw.getAttribute('aria-checked')) !== 'false';
    return null;
  }

  /* 真开关 = 最近的（自身→祖先）带 aria-pressed/aria-checked 的元素：DeepSeek 现在用它标 ds-toggle-button */
  function resolveToggle(hit) {
    var el = hit;
    while (el && el.getAttribute && !(el.getAttribute('aria-pressed') || el.getAttribute('aria-checked'))) el = el.parentElement;
    if (el && el.getAttribute) return el;
    var d = hit.querySelector && hit.querySelector('[aria-pressed],[aria-checked]');
    return d || hit;
  }

  async function cmdSetThinking(on) {
    var nodes = Array.from(
      document.querySelectorAll('button, [role="button"], [role="switch"], [role="checkbox"], [role="option"], [role="menuitemradio"], label, div, span')
    ).filter(visible);
    var pat = /(深度思考|R1|reasoner|think)/i;
    var cands = nodes.filter(function (n) {
      var t = (((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '') + ' ' + (n.textContent || '')).trim();
      return t.length <= 40 && pat.test(t) && !/输入|回复|回答/.test(t);
    });
    if (!cands.length) return { ok: false, reason: 'not-found' };
    function score(n) {
      var cls = typeof n.className === 'string' ? n.className : '';
      var s = (n.textContent || '').length;
      if (/toggle/i.test(cls)) s -= 1000;
      if (n.tagName === 'BUTTON' || n.getAttribute('role') === 'switch' || n.getAttribute('role') === 'button') s -= 300;
      if (n.hasAttribute && (n.hasAttribute('aria-pressed') || n.hasAttribute('aria-checked'))) s -= 500;
      return s;
    }
    cands.sort(function (a, b) { return score(a) - score(b); });
    var hit = resolveToggle(cands[0]);
    var label = (cands[0].textContent || '').trim();
    var st = readToggleState(hit);
    if (st === on) return { ok: true, changed: false, on: on, label: label, sel: (hit.className || '').toString().slice(0, 60) };
    hit.click();
    await sleep(400);
    var now = readToggleState(hit);
    if (now === on || now === null) return { ok: true, changed: true, on: on, now: now, label: label };
    hit.click();
    await sleep(400);
    now = readToggleState(hit);
    return { ok: now === on || now === null, changed: true, on: on, now: now, label: label };
  }

  /* ---------- 状态上报 ---------- */
  function pageStatus() {
    var composer = findComposer();
    var url = location.href;
    var loginish = /passport|login|signin/i.test(url) || !!document.querySelector('input[type="password"]');
    return { url: url, loggedIn: !!composer && !loginish, busy: activeRelays > 0, hasComposer: !!composer, title: document.title };
  }
  setInterval(function () {
    try {
      up('ds:status', pageStatus());
    } catch (e) {}
  }, 2000);
  up('ds:status', pageStatus());
  window.addEventListener('DOMContentLoaded', function () { up('ds:status', pageStatus()); });
  window.addEventListener('load', function () {
    up('ds:page-load', { url: location.href });
    up('ds:status', pageStatus());
  });
  var _href = location.href;
  setInterval(function () {
    if (location.href !== _href) {
      _href = location.href;
      up('ds:nav', { url: _href });
      up('ds:status', pageStatus());
    }
  }, 800);

  /* ---------- 指令入口（宿主经 Runtime.evaluate 调用） ---------- */
  window.__dsExec = async function (cmd) {
    var res = { cmdId: cmd && cmd.cmdId, type: cmd && cmd.type };
    try {
      if (!cmd) throw new Error('empty-cmd');
      if (cmd.type === 'send') {
        var el = findComposer();
        if (!el) throw new Error('composer-not-found');
        /* 客户端为每次请求分配新会话：正文形如 "<uuid>\n<提示词>"。
         * 宿主侧已带上 session_id；这里把首行 UUID 原子剥掉，输入框只留纯正文，
         * 标题/回答都归属新会话，历史列表不会无限堆积。 */
        var txt = String(cmd.text == null ? '' : cmd.text);
        var uuidLine = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}[ \t]*\r?\n/.exec(txt);
        if (uuidLine) {
          window.__dsSessionId = uuidLine[0].trim();
          txt = txt.slice(uuidLine[0].length);
        }
        setText(el, txt);
        await sleep(120 + Math.random() * 280);
        var info = await trySend(el);
        res.ok = true;
        res.via = info.via;
      } else if (cmd.type === 'newChat') {
        var r = await cmdNewChat();
        res.ok = r.ok;
        res.manual = r.manual;
        res.url = r.url;
        res.found = r.found;
      } else if (cmd.type === 'drain') {
        /* ⚠️ window.__dsUpBuf 是 getter，返回的是**同一个数组引用**；
         * 直接赋值再 length=0 会把 res.events 一起清空 → 宿主导出一律空数组。
         * 必须先 slice() 拷贝再清空。 */
        var drained = window.__dsUpBuf.slice();
        upBuf.length = 0;
        res.ok = true;
        res.events = drained;
      } else if (cmd.type === 'rawPull') {
        /* 按游标增量取原始 SSE：宿主给 from，返回 buf[from, from+max)。
         * 不改游标、不删数据 —— 幂等可重试，丢一次只是晚一个周期再拉。 */
        var pullItems = [];
        var pullArr = Array.isArray(cmd.items) ? cmd.items : [];
        for (var pi = 0; pi < pullArr.length; pi++) {
          var pit = pullArr[pi] || {};
          var pentry = rawStore[pit.reqId];
          if (!pentry) {
            pullItems.push({ reqId: pit.reqId, len: 0, chunk: '' });
            continue;
          }
          var pfrom = (pit.from >>> 0) || 0;
          var pmax = pit.max > 0 ? pit.max : 24576;
          var pchunk = pfrom >= pentry.buf.length ? '' : pentry.buf.substr(pfrom, pmax);
          pullItems.push({ reqId: pit.reqId, len: pentry.buf.length, chunk: pchunk });
        }
        res.ok = true;
        res.items = pullItems;
      } else if (cmd.type === 'rawRelease') {
        var rel = Array.isArray(cmd.ids) ? cmd.ids : [];
        for (var rj = 0; rj < rel.length; rj++) delete rawStore[rel[rj]];
        res.ok = true;
        res.released = rel.length;
      } else if (cmd.type === 'setThinking') {
        var r2 = await cmdSetThinking(!!cmd.on);
        res.ok = r2.ok;
        res.detail = r2;
        if (!r2.ok) throw new Error(r2.reason || 'toggle-failed');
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
    return res;
  };

  /* ---------- 调试入口（控制台可用） ---------- */
  window.__dsAgent = {
    status: pageStatus,
    learned: learned,
    newChat: function () { return cmdNewChat(); },
    setThinking: function (on) { return cmdSetThinking(on); },
    sendText: async function (t) {
      var el = findComposer();
      if (!el) return { ok: false, error: 'composer-not-found' };
      setText(el, t);
      await sleep(200);
      return trySend(el);
    },
  };
})();