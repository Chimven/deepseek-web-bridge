'use strict';
/* app.js — 桥主入口（纯 Node，配合真实 Chrome）
 * 用法： node src/app.js
 * 环境变量：DS_BRIDGE_PORT(默认8757) / DS_BRIDGE_CDP_PORT(默认9229) / DS_BRIDGE_TOKEN
 *           DS_BRIDGE_URL / DS_BRIDGE_BROWSER / DS_BRIDGE_PROFILE / DS_BRIDGE_MODE(append|serialize)
 * 启动流程：起 Chrome（独立 profile，便于首次登录）→ CDP 接管 → 注入 bridge → 开本地 HTTP 桥
 * 附：后台轻量轮询页面状态，使 /health 的 loggedIn/pageUrl 保持最新（不参与生成时序）。
 */
const { BrowserEngine } = require('./engine');
const { runtime, CFG, log, bindEngine, startServer } = require('./runtime');

async function main() {
  log('================ bridge (chrome+cdp) starting ================');
  const engine = new BrowserEngine({
    log: (a, b, c, d) => log(String(a), String(b), c == null ? '' : String(c), d == null ? '' : String(d)),
  });
  bindEngine(engine);

  process.on('SIGINT', async () => {
    log('SIGINT → stopping');
    await engine.stop();
    setTimeout(() => process.exit(0), 800);
  });
  process.on('SIGTERM', async () => {
    await engine.stop();
    setTimeout(() => process.exit(0), 800);
  });
  process.on('uncaughtException', (e) => log('uncaughtException', String((e && e.message) || e)));
  process.on('unhandledRejection', (e) => log('unhandledRejection', String(e && e.message ? e.message : e)));

  startServer(); // 先起本地桥，保证 /health 立即可探
  // token/port 落盘：DSH 插件复用已在跑的桥时自行发现（/health 不鉴权，但不回传 token）
  try {
    const fsx = require('fs');
    const pathx = require('path');
    const dir = pathx.resolve(__dirname, '..', '.data');
    fsx.mkdirSync(dir, { recursive: true });
    fsx.writeFileSync(
      pathx.join(dir, 'bridge-info.json'),
      JSON.stringify({ port: CFG.port, token: CFG.token, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch (e) {
    log('bridge-info write failed', String((e && e.message) || e));
  }

  // 一个已被 Bridge 复用的调试端口：不重复启动浏览器
  let already = false;
  try {
    const ver = await engine._httpGetJson(`http://127.0.0.1:${engine.cfg.cdpPort}/json/version`, 800);
    if (ver && ver.Browser) {
      already = true;
      log('reusing running browser on', engine.cfg.cdpPort, 'window', engine.cfg.window);
      await engine._attach(ver.webSocketDebuggerUrl);
      await engine.applyWindowMode();
    }
  } catch (e) {}

  if (!already) {
    try {
      await engine.start();
      log('browser attached');
    } catch (e) {
      log('browser start failed', String((e && e.message) || e));
      log('（未登录页：/health 仍可用，DeepSeek 桥不可用。可手动以调试端口启动 Chrome 后重试）');
    }
  }

  // 后台轻量轮询：主动 drain 页面事件（SSE 中转 / gen-start / gen-end 全靠它）+ 页面状态。
  // CDP Runtime.addBinding 的 bindingCalled 事件在这个桥里收不到，改用「宿主主动取」。
  setInterval(() => {
    if (!runtime.engine) return;
    runtime
      .drainEvents()
      .then(() => runtime.sendCmd({ type: 'status' }, 15000))
      .then((r) => {
        if (r.ok && r.status) {
          runtime.state.status = r.status;
          runtime.state.lastSeenAt = Date.now();
        }
      })
      .catch(() => {});
    const now = Date.now();
    if (now - (runtime.state.lastLogAt || 0) > 600000) {
      runtime.state.lastLogAt = now;
      log(
        'drain-stats',
        'gens=' + runtime.state.gens.size,
        'learned=' + runtime.state.learned.length,
        'statusUrl=' + ((runtime.state.status && runtime.state.status.url) || '')
      );
    }
  }, 350).unref();

  log('bridge app ready', 'http://127.0.0.1:' + CFG.port);
}

main().catch((e) => {
  log('fatal', String((e && e.stack) || e));
  try {
    startServer();
  } catch (e2) {}
  setTimeout(() => process.exit(1), 2000);
});