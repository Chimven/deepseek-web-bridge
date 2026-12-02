/* run-bridge.mjs — 前台启动桥（DSH 插件侧调试入口）
 * 用法： node run-bridge.mjs
 * 可选： DS_BRIDGE_PORT / DS_BRIDGE_CDP_PORT / DS_BRIDGE_URL / DS_BRIDGE_BROWSER
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOGDIR = path.join(HERE, 'logs');
fs.mkdirSync(LOGDIR, { recursive: true });
const LOG = path.join(LOGDIR, 'bridge-run-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
const out = fs.createWriteStream(LOG, { flags: 'a' });

const node = process.execPath;
const app = path.join(HERE, 'src', 'app.js');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // 桥是纯 Node，不需要 Electron 前缀
if (!env.DS_BRIDGE_CDP_PORT) env.DS_BRIDGE_CDP_PORT = '9229';

const child = spawn(node, [app], {
  cwd: HERE,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

child.stdout.pipe(out);
child.stderr.pipe(out);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

const stop = async (sig) => {
  console.log(`[runner] caught ${sig}, stopping bridge...`);
  child.kill('SIGINT');
  setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch (e) {}
    setTimeout(() => process.exit(0), 1200);
  }, 1500);
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
child.on('exit', (code, sig) => {
  console.log(`[runner] bridge exited code=${code} sig=${sig}; log=${LOG}`);
  process.exit(code == null ? 1 : code);
});
console.log(`[runner] bridge pid=${child.pid}; log=${LOG}; port=${env.DS_BRIDGE_PORT || 8757}; cdp=${env.DS_BRIDGE_CDP_PORT}`);