/* index.js — DSH Host 插件：DeepSeek 网页版反向代理桥
 *
 * 设计原则（与本仓库独立 App 完全一致）：
 *  - 真正向 chat.deepseek.com 发请求的，永远是真实浏览器引擎里的页面代码
 *    （登录态、token 轮转、PoW/hashcash 挑战、TLS 指纹全部由页面自身完成）。
 *  - 本插件只做三件事：①按需拉起/复用桥 App；②把 DSH 的 GenerateOptions 翻成
 *    OpenAI 风格请求打到 127.0.0.1 的本地桥；③把桥的 SSE 增量翻成 StreamChunk。
 *  - 因此 DSH 进程内没有任何协议复刻，天然走在"最不易封号"的一侧。
 *
 * 依赖策略：零 npm 依赖。只用 Node 内置模块 + ctx.llm 服务。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = '@local/deepseek-web-bridge';
export const inject = ['llm'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');

/** 桥 App 暴露给插件使用的两个模型（与 src/server.js 的 /v1/models 对齐）。 */
export const MODELS = [
  {
    id: 'deepseek-chat',
    name: 'DeepSeek 网页版 · 通用',
    description: 'chat.deepseek.com 网页会话直连（DeepSeek-V3 系列，随网页端版本演进）',
    contextWindow: 128000,
    defaultMaxTokens: 8192,
  },
  {
    id: 'deepseek-reasoner',
    name: 'DeepSeek 网页版 · 深度思考',
    description: '网页端开启“深度思考”的会话（R1 系列）',
    contextWindow: 128000,
    defaultMaxTokens: 65536,
  },
];

const PROVIDER = 'deepseek-web';

/* ---------------- 小工具 ---------------- */

function logger(ctx, level, ...args) {
  // 落盘一份，方便在 DSH 宿主里排查"桥怎么没起来"（ctx.logger 在宿主侧不易读取）
  try {
    const line = `[${new Date().toISOString()}] ${level} ${args.map((a) => String(a)).join(' ')}\n`;
    fs.appendFileSync(path.join(PROJECT_ROOT, 'logs', 'dsh-plugin.log'), line);
  } catch (e) {}
  try {
    const log = ctx.logger(name);
    log[level](...args);
    return;
  } catch (e) {}
  try {
    console[level === 'warn' ? 'warn' : 'log'](`[${name}]`, ...args);
  } catch (e) {}
}

/** 读桥落盘的随机 token（.data/bridge-info.json）。
 *  优先级：随机 token（每次请求现读，桥重启换了也不需重启 DSH） > 插件静态配置 token > 默认字面量。 */
function readBridgeToken() {
  try {
    const p = path.join(PROJECT_ROOT, '.data', 'bridge-info.json');
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && j.token) return String(j.token);
    }
  } catch (e) {}
  return '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 把 RequestMessage 规整成 OpenAI messages 元素（桥端 contentToText 已做宽匹配，这里只保角色）。 */
export function normalizeMessage(m) {
  return { role: String((m && m.role) || 'user'), content: m && m.content };
}

/** 粗估 token 数：网页端不回报 usage，只能按 4 字符/token 估算（仅供界面显示）。 */
export function estimateTokens(chars) {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

/**
 * 把一个 text/event-stream body 迭代成 {content, reasoning, error} 事件。
 * 桥端发出的是 OpenAI 风格 chunk；`data: [DONE]` 或流结束即止。
 */
export async function* iterChatEvents(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const parsed = parseEventBlock(ev);
      if (parsed) yield parsed;
      if (parsed && parsed.done) return;
    }
  }
  const tail = parseEventBlock(buf);
  if (tail && !tail.done) yield tail;
}

function parseEventBlock(block) {
  for (const rawLine of String(block || '').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') return { done: true };
    let obj = null;
    try {
      obj = JSON.parse(data);
    } catch (e) {
      continue;
    }
    if (obj && obj.error) return { error: String((obj.error && obj.error.message) || 'bridge-error') };
    const delta = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
    if (!delta) continue;
    const out = {};
    if (typeof delta.content === 'string' && delta.content) out.content = delta.content;
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) out.reasoning = delta.reasoning_content;
    if (out.content || out.reasoning) return out;
  }
  return null;
}

/* ---------------- 桥 App 生命周期 ---------------- */

function bridgeMain() {
  return path.join(PROJECT_ROOT, 'src', 'app.js');
}

/**
 * Node 运行时候选（桥 App 是纯 Node：起真实 Chrome + CDP 驱动，零依赖）：
 *  1) DSH 安装自带的 Node（resources/runtime/bin/node）；
 *  2) 宿主进程 itself（若宿主是 node 或以 node 模式运行）；
 *  3) 系统 node（PATH 查找由 spawn 自身完成，这里只给显式路径）。
 */
function bridgeCandidates() {
  const main = bridgeMain();
  const list = [];
  const host = process.execPath || '';
  const home = process.env.USERPROFILE || process.env.HOME || '';
  try {
    const base = host ? path.dirname(host) : "";
    if (base) {
      for (const p of [path.join(base, 'resources', 'runtime', 'bin', 'node.exe'), path.join(base, 'resources', 'runtime', 'bin', 'node')]) {
        if (fs.existsSync(p)) list.push(p);
      }
    }
  } catch (e) {}
  if (host && fs.existsSync(host)) list.push(host);
  /* Windows / macOS / Linux 常见 Node 安装位置 + PATH 兜底（'node' 走 PATH 解析） */
  for (const p of [
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
    '/usr/local/bin/node',
    '/usr/bin/node',
    '/opt/node/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/nodejs/bin/node',
    path.join(home || '.', '.nvm', 'versions', 'node', 'current', 'bin', 'node'),
    'node',
  ]) {
    if (p === 'node' || fs.existsSync(p)) list.push(p);
  }
  const candidates = list.filter((v, i, a) => a.indexOf(v) === i);
  return { main, candidates };
}

async function healthOk(port) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (e) {
    return null;
  }
}

function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 90000);
  return (async () => {
    while (Date.now() < deadline) {
      const st = await healthOk(port);
      if (st && st.ok) return st;
      await sleep(700);
    }
    return null;
  })();
}

async function startBridge(ctx, opts) {
  const { port, token } = opts;
  const { main, candidates } = bridgeCandidates();
  if (!candidates.length || !fs.existsSync(main)) {
    throw new Error(
      `未找到桥应用（${main}; 运行时候选=${candidates.join(', ') || '空'}）。请先在 ${PROJECT_ROOT} 目录执行 npm install，或单独运行桥 App 后重启 DSH。`
    );
  }
  const env = Object.assign({}, process.env, {
    DS_BRIDGE_PORT: String(port),
    DS_BRIDGE_TOKEN: token,
    DS_BRIDGE_WINDOW: windowMode,
    DS_BRIDGE_MAX_INPUT_CHARS: String(maxInputChars),
  });
  // 关掉 ELECTRON_RUN_AS_NODE：DSH 自身/其子进程普遍带着这个变量（值为 '1'），
  // 不删掉会让 electron.exe 退化成纯 Node，导致 require('electron').app 为空、
  // 桥 App 起不来（src/main.js:442 requestSingleInstanceLock 崩溃）。
  delete env.ELECTRON_RUN_AS_NODE;
  const pipe = (stream, level) => {
    stream.setEncoding('utf8');
    let buf = '';
    stream.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        logger(ctx, level, buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
  };
  let lastErr = '';
  for (const exe of candidates) {
    const child = spawn(exe, [main], {
      env,
      /* 固定 cwd=仓库根：桥内日志/gens/bridge-info 已按 __dirname 锚定，这里再兜一层，
       * 避免任何 cwd 推导路径在 DSH 环境下漂移。 */
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let exited = null;
    child.on('error', (e) => logger(ctx, 'warn', '桥进程错误', exe, String((e && e.message) || e)));
    child.on('exit', (code, sig) => {
      exited = { code, sig };
      logger(ctx, 'warn', '桥进程退出 code=', code, 'exe=', exe);
    });
    pipe(child.stdout, 'info');
    pipe(child.stderr, 'warn');
    logger(ctx, 'info', '尝试启动桥 App：' + exe);
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const st = await healthOk(port);
      if (st && st.ok) {
        logger(ctx, 'info', '桥 App 就绪：' + exe);
        return child;
      }
      if (exited) break;
      await sleep(400);
    }
    lastErr = exe + ' 未在健康检查中响应（' + (exited ? '退出码 ' + exited.code : '超时') + '）';
    if (!child.killed) {
      try {
        child.kill();
      } catch (e) {}
    }
  }
  throw new Error(
    '所有 Node 运行时都没能把桥 App 拉起来：' + lastErr +
      '；请手动在本目录执行 npm start 后重启 DSH（插件会自动复用已运行的桥）。'
  );
}

/* ---------------- LlmAdapter ---------------- */

export class WebBridgeAdapter {
  constructor(opts) {
    this.port = opts.port;
    this.staticToken = opts.token || '';
    this.maxInputChars = Number(opts.maxInputChars) > 0 ? Number(opts.maxInputChars) : 40000;
    this.ready = false;
    this._lastLoginOpen = 0; // 登录唤起去重：60s 内不重复弹登录页
  }

  /** 每次请求现读桥的随机 token：外部重启桥换了 token 也不会 401；读不到时才用静态配置值兜底。 */
  currentToken() {
    return readBridgeToken() || this.staticToken || 'deepseek-web-bridge-local';
  }

  providerInfo(provider) {
    return { id: provider, name: 'DeepSeek 网页版', description: '通过真实浏览器引擎反代 chat.deepseek.com' };
  }

  /** 与 LlmAdapter 基类契约对齐：不覆盖，走 runtime 默认重试策略。
   *  registerAdapter() 的 prepareRoutes 会调用它（dsh-llm lib/index.js:1982），
   *  缺实现 = TypeError: adapter.providerRetryPolicy is not a function。 */
  providerRetryPolicy() {}

  /** LlmAdapter.resolveModel 契约（基类默认 { provider, id, name } —— 这里给中文名）。
   *  resolveModelInfo()/prepareCall() 都经由它取模型元数据；缺实现 = TypeError 进 failures。 */
  async resolveModel(provider, model) {
    const m = MODELS.find((x) => x.id === model) || MODELS[0];
    return {
      provider,
      id: model,
      name: m.name,
      description: m.description,
      context: { contextWindow: m.contextWindow || 128000 },
      defaultMaxTokens: m.defaultMaxTokens || 8192,
      inputModalities: ['text'],
    };
  }

  /** LlmAdapter.prepareCall 契约：把“模型信息 + stream 入口”绑成一世代。
   *  实现对齐基类默认（dsh-llm index.ts:305-310），显式写出以便 prepareCall 路径稳定。 */
  async prepareCall(provider, model, signal) {
    const info = await this.resolveModel(provider, model, signal);
    return { model: info, stream: (options) => this.stream(options) };
  }

  async listModels(provider) {
    return MODELS.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      description: m.description,
      inputModalities: ['text'],
    }));
  }

  /** 选中该 provider 后第一次调用即检测登录态：未登录时自动把登录页带到前台。 */
  async openLoginOnce() {
    const now = Date.now();
    if (now - (this._lastLoginOpen || 0) < 60000) return; // 60s 去重
    this._lastLoginOpen = now;
    try {
      await fetch(`http://127.0.0.1:${this.port}/login`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + this.currentToken() },
      });
    } catch (e) {}
  }

  /** 页面未登录/未就绪时给出可读错误，由 LlmRuntime 归一成终止 error finish。 */
  async assertReady() {
    const st = await healthOk(this.port);
    if (!st) throw new Error('deepseek-web-bridge 未运行：请确认桥 App 已启动且 127.0.0.1:' + this.port + ' 可访问');
    if (!st.loggedIn) {
      await this.openLoginOnce();
      throw new Error(
        '网页端未登录：已自动为你打开 chat.deepseek.com 登录页（在桥启动的那个 Chrome 窗口里），' +
        '登录完成后直接重试即可；登录态保存在 .data/profile，长期有效、无需每次重登'
      );
    }
    return st;
  }

  /* 单次输入上限 fail-fast：网页版口径约 4 万字（动态）。桥侧同样会校验（413），
   * 这里提前拦，省掉一次串行队列等待 + 网页会话消耗，错误信息也更直接。
   * 口径=实际上网页端的那条消息：系统指令 + 末条用户消息（append 模式，0.2.2 起）。
   * 久远历史不再重发——由网页端会话承载，因此不计入本上限。 */
  checkInputSize(messages) {
    const sys = messages.filter((m) => m && m.role === 'system').map((m) => String((m && m.content) || ''));
    const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');
    const wire = (sys.length ? sys.join('\n') + '\n' : '') + String((lastUser && lastUser.content) || '');
    const chars = wire.length;
    if (this.maxInputChars > 0 && chars > this.maxInputChars) {
      const est = Math.round(chars / 1.3);
      throw new Error(
        'deepseek-web 输入超长：网页版单次输入上限约 ' + this.maxInputChars + ' 字（约 ' +
          Math.round(this.maxInputChars * 1.3) + ' token，动态调整），本次提交 ' + chars + ' 字（约 ' + est +
          ' token，系统指令+末条消息口径，历史由网页端会话承载）。请压缩或拆分后重试；如需放宽上限可改插件配置 maxInputChars'
      );
    }
  }

  async *stream(options) {
    await this.assertReady();
    const messages = (options.messages || []).map(normalizeMessage);
    this.checkInputSize(messages);
    const body = {
      model: String(options.model || 'deepseek-chat'),
      messages,
      stream: true,
    };
    if (options.temperature != null) body.temperature = options.temperature;
    if (options.maxTokens != null) body.max_tokens = options.maxTokens;
    if (Array.isArray(options.stop) && options.stop.length) body.stop = options.stop;

    const inChars = JSON.stringify(messages).length;
    let resp;
    try {
      resp = await fetch(`http://127.0.0.1:${this.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + this.currentToken(),
        },
        body: JSON.stringify(body),
        signal: options.signal,
      });
    } catch (e) {
      if (options.signal && options.signal.aborted) return;
      throw new Error('deepseek-web-bridge 连接失败: ' + String((e && e.message) || e));
    }
    if (!resp.ok || !resp.body) {
      const t = await resp.text().catch(() => '');
      if (options.signal && options.signal.aborted) return;
      throw new Error('deepseek-web-bridge HTTP ' + resp.status + ': ' + t.slice(0, 300));
    }

    let outChars = 0;
    for await (const ev of iterChatEvents(resp.body)) {
      if (options.signal && options.signal.aborted) return;
      if (ev.error) throw new Error('deepseek-web-bridge 上游错误: ' + ev.error);
      // 索引约定：reasoning=0、text=1（BlockAssembler 用 index 分块，同 index 会合并）
      if (ev.reasoning) {
        outChars += ev.reasoning.length;
        yield { type: 'reasoning-delta', index: 0, text: ev.reasoning };
      }
      if (ev.content) {
        outChars += ev.content.length;
        yield { type: 'text-delta', index: 1, text: ev.content };
      }
    }
    yield {
      type: 'usage',
      usage: {
        inputTokens: estimateTokens(inChars),
        outputTokens: estimateTokens(outChars),
        totalTokens: estimateTokens(inChars + outChars),
      },
    };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

/* ---------------- 插件入口 ---------------- */

/**
 * @param ctx Cordis 上下文（本插件声明 inject: ['llm']，只依赖 ctx.llm / ctx.logger / ctx.on）。
 * @param config cordis.patch.yml 里声明的配置对象；缺省走内置默认值。
 * @returns 插件 disposer：DSH 关闭/卸载插件时杀掉桥 App 子进程。
 */
export function apply(ctx, config) {
  const cfg = config || {};
  const port = Number(cfg.port) || 8757;
  const token = readBridgeToken() || (cfg.token && String(cfg.token)) || 'deepseek-web-bridge-local';
  const autostart = cfg.autostart !== false;
  const spawnIfMissing = cfg.spawn !== false;
  const maxInputChars = Number(cfg.maxInputChars) > 0 ? Number(cfg.maxInputChars) : 40000;
  const windowMode = String(cfg.window || 'minimized'); // normal|minimized|offscreen|headless

  const adapter = new WebBridgeAdapter({ port, token, maxInputChars });
  const disposeAdapter = ctx.llm.registerAdapter([PROVIDER], adapter);

  // 让模型在 GUI 供应商列表出现（失败不影响主链路：registerAdapter 已足够让核心路由选中它）
  try {
    const ns = (ctx.fiber && ctx.fiber.entry && ctx.fiber.entry.options && ctx.fiber.entry.options.id) || name;
    ctx.llm.registerConfigurableProviders([
      { provider: PROVIDER, displayName: 'DeepSeek 网页版', settingsNs: ns, settingsPath: [] },
    ]);
  } catch (e) {
    logger(ctx, 'warn', 'registerConfigurableProviders 失败（可忽略）', String((e && e.message) || e));
  }

  let child = null;
  let stopped = false;

  const start = (async () => {
    try {
      logger(ctx, 'info', 'apply() begin: dir=' + HERE.replace(/\\/g, '/') + ' candidates=' + bridgeCandidates().candidates.join(', ') + ' mainExists=' + fs.existsSync(bridgeMain()) + ' execPath=' + process.execPath);
      const existing = await healthOk(port);
      if (existing && existing.ok) {
        adapter.ready = true;
        logger(ctx, 'info', '复用已运行的桥 App port=' + port + ' loggedIn=' + !!existing.loggedIn);
        return;
      }
      if (!autostart) {
        logger(ctx, 'warn', '桥 App 未运行且 autostart=false，适配器保持待命');
        return;
      }
      if (!spawnIfMissing) {
        logger(ctx, 'warn', 'spawn=false，适配器保持待命（请自行启动桥 App）');
        return;
      }
      child = await startBridge(ctx, { port, token });
      const st = await waitHealth(port, 120000);
      if (!st) throw new Error('桥 App 启动超时（120s 无 /health 响应）');
      adapter.ready = true;
      logger(ctx, 'info', '桥 App 已就绪 port=' + port + ' loggedIn=' + !!st.loggedIn);
    } catch (e) {
      logger(ctx, 'warn', '桥 App 启动失败：' + String((e && e.message) || e));
    }
  })();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch (e) {}
    }
    child = null;
    adapter.ready = false;
  };

  ctx.on('dispose', () => {
    stop();
    try {
      disposeAdapter();
    } catch (e) {}
  });

  return stop;
}

export default apply;