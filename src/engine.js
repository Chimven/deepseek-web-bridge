'use strict';
/* engine.js — 真实 Chrome 引擎 + CDP 驱动（零依赖）
 * 1. 定位本机 Chrome/Edge/Chromium，以独立 profile + 独立调试端口启动（headful，便于首次登录）
 * 2. 最小 RFC6455 WebSocket 客户端 + CDP 会话（flatten 模式，一条连接跑所有域）
 * 3. 给页面注入 src/inject.js（fetch tee / XHR 拦截 + DOM 驱动 + 状态上报）
 * 所有对 chat.deepseek.com 的请求都由页面自己发出（认证/PoW/TLS 全在真实浏览器内）——
 * 本地只编排，这是“不易封号”的核心。
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

function num(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const CFG = {
  url: process.env.DS_BRIDGE_URL || 'https://chat.deepseek.com/',
  cdpPort: num('DS_BRIDGE_CDP_PORT', 9229),
  profileDir: process.env.DS_BRIDGE_PROFILE || '',
  browser: process.env.DS_BRIDGE_BROWSER || '',
  startupTimeout: num('DS_BRIDGE_BROWSER_TIMEOUT', 30000),
  execTimeout: num('DS_BRIDGE_EXEC_TIMEOUT', 60000),
  /* 窗口模式：normal=前台可见 | minimized=启动即最小化（默认，headful 指纹不变）
   *           offscreen=窗口移到屏幕外 | headless=--headless=new（指纹不同，风险自担） */
  window: (process.env.DS_BRIDGE_WINDOW || 'minimized').toLowerCase(),
};

/* ---------------- 浏览器定位（跨平台自发现） ----------------
 * 顺序：显式 DS_BRIDGE_BROWSER > Windows 注册表 App Paths > 各平台常见安装位置 >
 *       PATH 命令名。都没命中返回 null，由调用方给出可读错误（提示设 DS_BRIDGE_BROWSER）。 */
const { execFileSync } = require('child_process');

function findBrowser() {
  const cands = [];
  if (CFG.browser) cands.push(String(CFG.browser));

  if (process.platform === 'win32') {
    // 注册表 App Paths：便携版 Chrome/Edge 也能命中
    for (const key of [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
    ]) {
      try {
        const out = execFileSync('reg', ['query', key, '/ve'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000,
        });
        const m = /REG_SZ\s+(.+?\.exe)\s*$/im.exec(out || '');
        if (m && m[1]) cands.push(m[1].trim());
      } catch (e) {}
    }
  }

  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local');
  cands.push(
    // Windows
    path.join(pf, 'Google/Chrome/Application/chrome.exe'),
    path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
    path.join(local, 'Google/Chrome/Application/chrome.exe'),
    path.join(local, 'Chromium/Application/chrome.exe'),
    path.join(pf, 'Chromium/Application/chrome.exe'),
    path.join(pf, 'Microsoft/Edge/Application/msedge.exe'),
    path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    // Linux 常见位置
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/local/bin/chrome'
  );

  for (const c of cands) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch (e) {}
  }

  // PATH 兜底：where/which 解析第一个
  const finder = process.platform === 'win32' ? 'where' : 'which';
  for (const cmd of ['chrome', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'msedge', 'microsoft-edge']) {
    try {
      const out = execFileSync(finder, [cmd], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000,
      });
      const first = String(out || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean);
      if (first) return first;
    } catch (e) {}
  }
  return null;
}

/* ---------------- 最小 WS 客户端 ---------------- */
class MiniWS extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.decoder = new StringDecoder('utf8');
    this.frameRaw = null; // 当前二进制帧缓冲
    this.alive = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(this.url);
      } catch (e) {
        return reject(new Error('bad-ws-url'));
      }
      const key = crypto.randomBytes(16).toString('base64');
      const port = Number(u.port || 80);
      this.sock = net.connect(port, u.hostname, () => {
        const req =
          `GET ${u.pathname || '/'}${u.search || ''} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n';
        this.sock.write(req);
      });
      let handshakeDone = false;
      const onData = (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (!handshakeDone) {
          const idx = this.buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = this.buf.slice(0, idx).toString('utf8');
          this.buf = this.buf.slice(idx + 4);
          if (!/101/.test(head)) {
            this.destroy();
            return reject(new Error('ws-handshake-failed: ' + head.split('\r\n')[0]));
          }
          handshakeDone = true;
          this.alive = true;
          this._drain();
          resolve();
        } else {
          this._drain();
        }
      };
      this.sock.on('data', onData);
      this.sock.on('error', (e) => {
        if (!handshakeDone) reject(e);
        this.emit('error', e);
        this.alive = false;
      });
      this.sock.on('close', () => {
        this.alive = false;
        this.emit('close');
      });
    });
  }

  _drain() {
    for (;;) {
      const parsed = this._parseFrame();
      if (!parsed) break;
    }
  }

  _parseFrame() {
    const b = this.buf;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < off + 2) return false;
      len = b.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      if (b.length < off + 8) return false;
      const hi = b.readUInt32BE(off);
      const lo = b.readUInt32BE(off + 4);
      len = hi * 4294967296 + lo;
      off += 8;
    }
    let maskKey = null;
    if (masked) {
      if (b.length < off + 4) return false;
      maskKey = b.slice(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return false;
    const payload = b.slice(off, off + len);
    if (maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
    }
    this.buf = b.slice(off + len);
    if (opcode === 0x1) {
      this.emit('message', this.decoder.write(payload));
    } else if (opcode === 0x2) {
      if (this.frameRaw) this.frameRaw = Buffer.concat([this.frameRaw, payload]);
      else this.frameRaw = payload;
      if (fin) {
        const raw = this.frameRaw;
        this.frameRaw = null;
        this.emit('message', raw.toString('utf8'));
      }
    } else if (opcode === 0x8) {
      this.destroy();
      return false;
    } else if (opcode === 0x9) {
      this._send(payload, 0xa);
    }
    return true;
  }

  _send(payload, opcode) {
    if (!this.sock || this.sock.destroyed) return;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (data.length < 126) {
      header = Buffer.from([(0x80 | opcode), 0x80 | data.length]);
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(data.length, 6);
    }
    const maskedBuf = Buffer.from(data);
    for (let i = 0; i < maskedBuf.length; i++) maskedBuf[i] ^= mask[i % 4];
    this.sock.write(Buffer.concat([header, mask, maskedBuf]));
  }

  sendText(s) {
    this._send(s, 0x1);
  }

  destroy() {
    try {
      if (this.sock && !this.sock.destroyed) {
        this.sock.destroy();
      }
    } catch (e) {}
  }
}

/* ---------------- CDP 客户端（flatten 会话） ---------------- */
class CDPClient {
  constructor(wsUrl, log) {
    this.ws = new MiniWS(wsUrl);
    this.log = log || (() => {});
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Set();
    this.handlers = new Map(); // method -> fn(params)
    this.targetHandlers = new Map(); // targetId -> fn(params, sessionId)
    this.attached = new Map(); // targetId -> sessionId
    this.pageTargets = new Map(); // sessionId -> { targetId }
  }

  connect() {
    this.ws.on('message', (raw) => this._onMessage(raw));
    return this.ws.connect();
  }

  on(method, fn) {
    this.handlers.set(method, fn);
  }

  send(method, params, sessionId, timeoutMs) {
    const id = this.nextId++;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('cdp-timeout:' + method));
      }, timeoutMs || 30000);
      this.pending.set(id, (res, err) => {
        clearTimeout(t);
        if (err) reject(Object.assign(new Error(err.message || 'cdp-error'), { data: err.data }));
        else resolve(res);
      });
      try {
        this.ws.sendText(JSON.stringify(msg));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(t);
        reject(e);
      }
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (msg.id != null) {
      const cb = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (cb) {
        if (msg.error) cb(null, msg.error);
        else cb(msg.result, null);
      }
      return;
    }
    if (!msg.method) return;
    const sid = msg.sessionId;
    if (sid && this.targetHandlers.has(sid)) {
      try {
        this.targetHandlers.get(sid)(msg.method, msg.params || {});
      } catch (e) {
        this.log('cdp target handler error', msg.method, String((e && e.message) || e));
      }
    }
    const h = this.handlers.get(msg.method);
    if (h) {
      try {
        h(msg.params || {}, msg.sessionId);
      } catch (e) {
        this.log('cdp handler error', msg.method, String((e && e.message) || e));
      }
    }
  }

  close() {
    this.ws.destroy();
  }
}

/* ---------------- 引擎：起浏览器 + 接管页面 ---------------- */
class BrowserEngine extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.log = opts.log || (() => {});
    this.cfg = Object.assign({}, CFG, opts.cfg || {});
    this.child = null;
    this.cdp = null;
    this.sessionId = null;
    this.targetId = null;
    this.stopping = false;
    this.execChain = Promise.resolve();
  }

  profileDir() {
    /* 必须按仓库根锚定，不能按 cwd：DSH 插件 spawn 桥时 cwd 是 DSH profile 目录，
     * 从仓库根手动起桥时 cwd 是仓库根 —— 两种 cwd 会得到两个 profile，登录态不共享。 */
    return this.cfg.profileDir || path.resolve(__dirname, '..', '.data', 'profile');
  }

  findBrowser() {
    return findBrowser();
  }

  _httpGetJson(urlStr, timeoutMs) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: Number(u.port),
          path: u.pathname + (u.search || ''),
          headers: { host: u.host },
          agent: false,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(body));
            } catch (e) {
              reject(new Error('bad-json'));
            }
          });
        }
      );
      req.setTimeout(timeoutMs || 2000, () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }

  async start() {
    const exe = this.findBrowser();
    if (!exe) {
      throw new Error('browser-not-found: 未找到 Chrome/Edge/Chromium（可用 DS_BRIDGE_BROWSER 指定）');
    }
    const profile = this.profileDir();
    fs.mkdirSync(profile, { recursive: true });
    const winMode = String(this.cfg.window || 'normal').toLowerCase();
    const args = [
      `--remote-debugging-port=${this.cfg.cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
    ];
    if (winMode === 'offscreen') {
      // 无任务栏图标、不触发最小化后的渲染节流
      args.push('--window-position=-32000,-32000', '--window-size=1280,860');
    } else if (winMode === 'headless') {
      args.push('--headless=new', '--disable-gpu');
    } else {
      args.push('--start-maximized');
    }
    args.push(this.cfg.url);
    this.log('launching browser', exe, 'cdp', this.cfg.cdpPort, 'window', winMode);
    this.child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: false });
    let out = '';
    this.child.stdout.on('data', (c) => {
      out += String(c);
      if (out.length > 4096) out = out.slice(-4096);
    });
    this.child.stderr.on('data', () => {});
    this.child.on('exit', (code) => {
      this.log('browser exited', code);
      this.emit('browser-exit', code);
    });
    let lastErr = 'timeout';
    const deadline = Date.now() + this.cfg.startupTimeout;
    while (Date.now() < deadline) {
      if (this.child.exitCode != null) {
        throw new Error('browser-exited-early code=' + this.child.exitCode + ' out=' + out.slice(-300));
      }
      try {
        const ver = await this._httpGetJson(`http://127.0.0.1:${this.cfg.cdpPort}/json/version`, 1500);
        if (ver && ver.webSocketDebuggerUrl) {
          await this._attach(ver.webSocketDebuggerUrl);
          await this.applyWindowMode();
          return;
        }
      } catch (e) {
        lastErr = String((e && e.message) || e);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('browser-cdp-not-ready ' + lastErr);
  }

  async _attach(browserWsUrl) {
    const cdp = new CDPClient(browserWsUrl, this.log);
    await cdp.connect();
    this.cdp = cdp;
    // 找到/建立一个 page target
    let targetId = null;
    const targets = await cdp.send('Target.getTargets', {});
    const page = (targets.targetInfos || []).find((t) => t.type === 'page');
    if (page) targetId = page.targetId;
    else {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      targetId = created.targetId;
    }
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.sessionId = attached.sessionId;
    this.targetId = targetId;
    cdp.targetHandlers.set(this.sessionId, (method, params) => {
      if (method === 'Runtime.bindingCalled') this._handleBindingCalled(params);
      this.emit('cdp-event', { method, params });
    });
    cdp.on('Runtime.bindingCalled', (p) => this._handleBindingCalled(p));
    await cdp.send('Page.enable', {}, this.sessionId);
    await cdp.send('Runtime.enable', {}, this.sessionId);
    // 注入桥接脚本：绑定 + 新文档自动注入 + 对当前文档立即执行一次
    await cdp.send('Runtime.addBinding', { name: '__dshUp' }, this.sessionId);
    const injectSource = injectBundleSource();
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: injectSource }, this.sessionId);
    try {
      await cdp.send(
        'Runtime.evaluate',
        { expression: injectSource, userGesture: true },
        this.sessionId,
        20000
      );
    } catch (e) {
      this.log('inject-now failed', String((e && e.message) || e));
    }
    // 导航到目标站点（若当前已在目标站点则不重复导航）
    const cur = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, this.sessionId);
    const href = cur && cur.result && cur.result.value;
    if (!href || href.indexOf(new URL(this.cfg.url).host) < 0) {
      await cdp.send('Page.navigate', { url: this.cfg.url }, this.sessionId, 30000);
    }
    this.emit('ready');
  }

  /* Runtime.bindingCalled：页面 __dshUp(channel,payload) → 事件 */
  _handleBindingCalled(params) {
    if (!params || params.name !== '__dshUp') return;
    let channel, payload;
    try {
      const arr = JSON.parse(params.payload);
      channel = arr[0];
      payload = arr[1];
    } catch (e) {
      return;
    }
    this.emit(channel, payload);
  }

  execCmd(cmd, timeoutMs) {
    const run = this.execChain.then(async () => {
      if (!this.cdp || !this.sessionId) throw new Error('engine-not-ready');
      const res = await this.cdp.send(
        'Runtime.evaluate',
        {
          expression: `window.__dsExec(${JSON.stringify(cmd)})`,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        },
        this.sessionId,
        timeoutMs || this.cfg.execTimeout
      );
      const v = res && res.result;
      if (!v || v.type === 'undefined') return { ok: false, error: 'no-result' };
      if (v.subtype === 'error') return { ok: false, error: 'page-throw:' + JSON.stringify(v.description || v.value) };
      return { ok: true, value: v.value };
    });
    this.execChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  /* 浏览器级 CDP 连接：this.cdp 连的是 /json/version 的 webSocketDebuggerUrl（浏览器级 ws），
   * Chrome 158 的 Target.getTargets 只列 browser_ui/page 两类，没有 'browser' target，
   * 所以 Browser.* 域命令直接在这条连接上发（不带 sessionId），不要 attach 子会话。 */
  async setWindowState(state) {
    if (!this.cdp || !this.targetId) return { ok: false, error: 'engine-not-ready' };
    try {
      const win = await this.cdp.send('Browser.getWindowForTarget', { targetId: this.targetId }, undefined, 8000);
      if (win == null || win.windowId == null) return { ok: false, error: 'no-window-id' };
      await this.cdp.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: state } }, undefined, 8000);
      return { ok: true, windowId: win.windowId, current: win.bounds && win.bounds.windowState };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /* 启动后把窗口置为后台形态（offscreen/headless/normal 已在启动参数里生效） */
  async applyWindowMode() {
    const mode = String(this.cfg.window || 'normal').toLowerCase();
    if (mode !== 'minimized') return { ok: true, skipped: mode };
    const r = await this.setWindowState('minimized');
    this.log('window mode', mode, r.ok ? 'applied' : 'failed: ' + r.error);
    return r;
  }

  /* 登录唤起/人工介入前调用：把最小化/屏外窗口恢复成可见 */
  async restoreWindow() {
    const mode = String(this.cfg.window || 'normal').toLowerCase();
    if (mode !== 'minimized' && mode !== 'offscreen') return { ok: true, skipped: mode };
    const r = await this.setWindowState('normal');
    this.log('window restored', r.ok ? 'ok' : 'failed: ' + r.error);
    return r;
  }

  async bringToFront() {
    if (!this.cdp) return;
    try {
      await this.restoreWindow();
      await this.cdp.send('Page.bringToFront', {}, this.sessionId, 8000);
    } catch (e) {}
  }

  async navigate(url) {
    if (!this.cdp) return { ok: false, error: 'engine-not-ready' };
    try {
      await this.cdp.send('Page.navigate', { url }, this.sessionId, 30000);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  async stop() {
    this.stopping = true;
    try {
      if (this.child) {
        this.child.kill();
      }
    } catch (e) {}
    if (this.cdp) this.cdp.close();
  }
}

/* inject.js 源码打包（运行时读盘，保证与磁盘文件一致） */
function injectBundleSource() {
  const p = path.join(__dirname, 'inject.js');
  return fs.readFileSync(p, 'utf8');
}

module.exports = { BrowserEngine, MiniWS, CDPClient, findBrowser, CFG: CFG, injectBundleSource };