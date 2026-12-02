'use strict';
/* main.js — Electron 主进程
 * 一个隐藏窗口跑真实网页版 DeepSeek（登录/认证/PoW 全部由页面自身完成），
 * 主进程只做：串行编排 + SSE 重组 + 本地 OpenAI 兼容桥 + 托盘。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, clipboard, shell } = require('electron');
const { SerialQueue, sleep, rand } = require('./queue');
const { makeServer } = require('./server');
const { ensureIcons } = require('./icon');
const { parseEvent, conversationKey, lastUserText, serializeConversation } = require('./adapter');

const HOME = path.resolve(__dirname, '..');
const LOG_FILE = path.join(HOME, 'ds-bridge.log');

function log() {
  const line =
    '[' + new Date().toISOString() + '] ' +
    Array.from(arguments)
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ') +
    '\n';
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) {}
  try {
    process.stdout.write(line);
  } catch (e) {}
}

/* ---------------- 配置 ---------------- */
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
};
// Chrome  UA（去掉 Electron 痕迹， sec-ch-ua 头在 onBeforeSendHeaders 里删掉让 Chromium 自填）
const CHROME_UA =
  process.env.DS_BRIDGE_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

/* ---------------- 主进程状态 ---------------- */
const state = {
  startedAt: Date.now(),
  status: { url: '', loggedIn: false, busy: false, title: '' },
  lastModel: process.env.DS_BRIDGE_MODEL || 'deepseek-chat',
  thinkingOn: null,
  currentKey: null,
  captureArmed: false,
  captured: [],
  learned: [],
  pendingCmds: new Map(),
  gens: new Map(), // reqId -> {text, raw, done, ok, error, waiters:[]}
  genWaiters: [], // 期待下一次生成开始的回调
};
let mainWindow = null;
let tray = null;
let quitting = false;

function tokenLine() {
  return 'DS_BRIDGE_TOKEN=' + CFG.token;
}

/* ---------------- 命令通道（带超时） ---------------- */
function sendCmd(cmd, timeoutMs) {
  const wc = mainWindow && mainWindow.webContents;
  if (!wc || wc.isDestroyed()) return Promise.resolve({ ok: false, error: 'no-webcontents' });
  const cmdId = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pendingCmds.delete(cmdId);
      resolve({ ok: false, cmdId, error: 'cmd-timeout:' + cmd.type });
    }, timeoutMs || 30000);
    state.pendingCmds.set(cmdId, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    try {
      wc.send('ds:cmd', Object.assign({ cmdId }, cmd));
    } catch (e) {
      clearTimeout(timer);
      state.pendingCmds.delete(cmdId);
      resolve({ ok: false, cmdId, error: 'send-failed:' + String(e && e.message) });
    }
  });
}

/* ---------------- SSE 生成流总线 ---------------- */
function getGen(reqId) {
  let g = state.gens.get(reqId);
  if (!g) {
    g = { reqId, url: '', status: 0, text: '', raw: [], done: false, ok: false, error: null, waiters: [] };
    state.gens.set(reqId, g);
  }
  return g;
}
async function flushSseBuffer(reqId) {
  const g = getGen(reqId);
  const buf = g.buffer || '';
  const parts = buf.split(/\r?\n\r?\n/);
  g.buffer = parts.pop() || '';
  for (const ev of parts) {
    const parsed = parseEvent(ev);
    if (parsed.messageId) g.messageId = parsed.messageId;
    if (parsed.deltas.length) {
      const text = parsed.deltas.map((d) => d.text || '').join('');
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
function genStart(info) {
  const g = getGen(info.reqId);
  g.url = info.url || g.url;
  g.status = info.status || 0;
  if (info.body) g.requestBody = info.body;
  const waiter = state.genWaiters.shift();
  if (waiter) {
    g.waiters.push(waiter);
    waiter.onStart(g);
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
function genEnd(info) {
  const g = getGen(info.reqId);
  if (state.captureArmed) {
    state.captured.push('<<STREAM-END ok=' + !!info.ok + '>>');
    state.captureArmed = false;
  }
  flushSseBuffer(info.reqId);
  g.done = true;
  g.ok = !!info.ok;
  if (info.error) g.error = info.error;
  for (const w of g.waiters.slice()) {
    try {
      w.onEnd(g);
    } catch (e) {}
  }
  setTimeout(() => state.gens.delete(info.reqId), 60000).unref();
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
function waitForGen(g, timeoutMs, onDelta) {
  return new Promise((resolve) => {
    let settled = false;
    const waiter = {
      onDelta: (t) => onDelta && onDelta(t),
      onEnd: (gg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: gg.ok && !gg.error, text: gg.text || '', error: gg.error, raw: gg.raw.join('') });
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, text: g.text || '', error: 'gen-timeout', raw: (g.raw || []).join('') });
    }, timeoutMs || CFG.taskTimeout);
    if (g.done) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: g.ok && !g.error, text: g.text || '', error: g.error, raw: (g.raw || []).join('') });
      return;
    }
    g.waiters.push(waiter);
  });
}

/* ---------------- 页面编排（被队列串行调用） ---------------- */
async function ensureReady() {
  const deadline = Date.now() + CFG.loginTimeout;
  while (Date.now() < deadline) {
    const s = state.status;
    if (s.loggedIn && !s.busy) return true;
    showWindow('等待登录/空闲');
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

const ERR_MARKERS = /(rate limit|too many requests|try again later|verify you are|captcha|not logged in|unauthorized|session expired|频繁|验证)/i;

async function handleChat(task) {
  if (task.signal && task.signal.aborted) {
    const err = new Error('aborted');
    err.aborted = true;
    throw err;
  }
  await ensureReady();
  const key = conversationKey(task.messages);
  const followUp = CFG.appendMode && state.currentKey === key;
  if (!lastUserText(task.messages) || !lastUserText(task.messages).trim()) throw new Error('empty-prompt');
  const wantThink = /reason|r1|think/i.test(String(task.model || state.lastModel));
  let lastErr = 'unknown';
  for (let attempt = 0; attempt < 2; attempt++) {
    // 追加模式只在「同键且首次尝试」时只发最后一条；重试必然换了新会话 → 必须整段重发
    const text = followUp && attempt === 0 ? lastUserText(task.messages) : serializeConversation(task.messages);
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
      return { ok: true, text: res.text.trim(), raw: res.raw || '' };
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
const httpServer = makeServer({ queue: queueAdapter, state, log, token: CFG.token, port: CFG.port });

/* ---------------- 窗口 / 托盘 ---------------- */
function showWindow(reason) {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.setSkipTaskbar(false);
  if (reason) log('window shown:', reason);
}
function hideWindow() {
  if (!mainWindow) return;
  mainWindow.setSkipTaskbar(true);
  mainWindow.hide();
}
function toggleWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) hideWindow();
  else showWindow('toggle');
}
function buildMenu() {
  return Menu.buildFromTemplate([
    { label: 'DeepSeek 反代桥  —  ' + (state.status.loggedIn ? '已登录' : '未登录'), enabled: false },
    { type: 'separator' },
    {
      label: '显示/隐藏窗口',
      click: () => toggleWindow(),
    },
    {
      label: '打开 DeepSeek 页面',
      click: () => {
        showWindow('menu');
        if (mainWindow) mainWindow.loadURL(CFG.url);
      },
    },
    { label: '新开会话', click: async () => hideWindow && newChatSafe() },
    {
      label: '复制本地令牌',
      click: () => {
        clipboard.writeText(CFG.token);
      },
    },
    { label: '打开日志', click: () => shell.openPath(LOG_FILE) },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    skipTaskbar: true,
    backgroundColor: '#ffffff',
    title: 'DeepSeek 反代桥',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      partition: 'persist:deepseek-web',
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  mainWindow.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    hideWindow();
  });
  mainWindow.on('unresponsive', () => log('window unresponsive'));
  mainWindow.webContents.on('renderprocessgone', (e, d) => log('render process gone', JSON.stringify(d)));
  mainWindow.webContents.on('did-fail-load', (e, code, desc, url) => log('did-fail-load', code, desc, url));
  mainWindow.webContents.on('did-finish-load', () => log('page loaded', mainWindow.webContents.getURL()));
  mainWindow.setMenuBarVisibility(false);

  const ses = mainWindow.webContents.session;
  if (ses && ses.webRequest) {
    ses.webRequest.onBeforeSendHeaders({ urls: ['*://*.deepseek.com/*', '*://deepseek.com/*'] }, (details, cb) => {
      for (const k of Object.keys(details.requestHeaders)) {
        if (/^sec-ch-ua/i.test(k)) delete details.requestHeaders[k];
      }
      cb({ requestHeaders: details.requestHeaders });
    });
  }
  mainWindow.loadURL(CFG.url, { userAgent: CHROME_UA }).catch((e) => log('loadURL error', e && e.message));
}

/* ---------------- IPC ---------------- */
function registerIpc() {
  ipcMain.on('ds:log', (e, msg) => log('page:', msg));
  ipcMain.on('ds:status', (e, st) => {
    state.status = st || state.status;
  });
  ipcMain.on('ds:nav', (e, d) => log('page nav', d && d.url));
  ipcMain.on('ds:page-load', (e, d) => log('page load event', d && d.url));
  ipcMain.on('ds:learn', (e, m) => {
    state.learned.unshift(m);
    if (state.learned.length > 16) state.learned.pop();
  });
  ipcMain.on('ds:api-error', (e, d) => log('page api error', d && d.status, d && d.url, (d && d.body || '').slice(0, 300)));
  ipcMain.on('ds:gen-start', (e, d) => genStart(d));
  ipcMain.on('ds:gen-raw', (e, d) => genRaw(d));
  ipcMain.on('ds:gen-end', (e, d) => genEnd(d));
  ipcMain.on('ds:cmd-result', (e, res) => {
    const cb = state.pendingCmds.get(res && res.cmdId);
    if (cb) {
      state.pendingCmds.delete(res.cmdId);
      cb(res);
    }
  });
}

/* ---------------- 启动 ---------------- */
/* userData 必须独立：桥可能跑在宿主 App（如 DSH）同款的 Electron 二进制上，
   而单实例锁是绑 userData 目录的 —— 共用默认路径会被宿主的实例挡掉，
   表现为主进程静默 exit 0。 */
try {
  app.setPath('userData', path.join(HOME, '.data', 'userdata'));
  app.setAppPath(path.join(__dirname));
} catch (e) {
  log('userData set fail', e && e.message);
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow('second-instance');
  });
  app.whenReady().then(() => {
    try {
      ensureIcons(path.join(HOME, 'assets'));
    } catch (e) {
      log('icon error', e && e.message);
    }
    registerIpc();
    createMainWindow();
    tray = new Tray(path.join(HOME, 'assets', 'tray.png'));
    tray.setToolTip('DeepSeek 反代桥 :' + CFG.port);
    tray.on('click', () => toggleWindow());
    tray.on('double-click', () => showWindow('tray-double'));
    tray.setContextMenu(buildMenu());
    setInterval(() => tray && tray.setContextMenu(buildMenu()), 4000).unref();
    globalShortcut.register('CommandOrControl+Shift+D', () => toggleWindow());
    httpServer.listen(CFG.port, '127.0.0.1', () => {
      log('bridge listening', 'http://127.0.0.1:' + CFG.port, tokenLine(), 'mode=' + CFG.mode);
    });
    app.on('activate', () => showWindow('activate'));
    log('app ready', app.getVersion && app.getVersion());
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('window-all-closed', () => {
    /* 托盘常驻，不退出 */
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}

module.exports = {};