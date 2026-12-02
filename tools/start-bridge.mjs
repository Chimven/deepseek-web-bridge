/* start-bridge.mjs — 用当前源码重启桥。
 * 关键点：旧桥可能由 bash 后台 job 持有（端口占有人 pid≠bridge.pid 里那个已退出的进程），
 * 这里直接按端口反查 pid 强杀，再 spawn，然后等 /health 并校验 uptime 很小。 */
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const pidFile = path.join(root, 'bridge.pid');
const logFile = path.join(root, 'bridge.log');

function portOwner(port) {
  try {
    const out = execSync('netstat -ano | findstr :' + port, { shell: 'cmd.exe', encoding: 'latin1' }).toString();
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      const m = new RegExp(':' + port + '\\s+\\S+\\s+LISTENING\\s+(\\d+)').exec(line);
      if (m) pids.add(Number(m[1]));
    }
    return [...pids];
  } catch {
    return [];
  }
}

function waitPortFree(port, ms = 8000) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    (function tick() {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); if (Date.now() - t0 > ms) resolve(false); else setTimeout(tick, 250); });
      s.on('error', () => resolve(true));
    })();
  });
}

const owners = portOwner(8757);
console.log('port owners', owners);
for (const p of owners) {
  try { process.kill(p); console.log('killed', p); } catch (e) { console.log('kill fail', p, e.message); }
}
if (fs.existsSync(pidFile)) {
  const old = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (old) { try { process.kill(old); console.log('killed pidfile', old); } catch {} }
}
await waitPortFree(8757);

const out = fs.openSync(logFile, 'a');
const env = {
  ...process.env,
  DS_BRIDGE_DUMP_RAW: '1',
  DS_BRIDGE_TOKEN: process.env.DS_BRIDGE_TOKEN || (fs.existsSync(path.join(root, '.data', 'bridge-info.json'))
    ? JSON.parse(fs.readFileSync(path.join(root, '.data', 'bridge-info.json'), 'utf8')).token
    : undefined),
};
const child = spawn(process.execPath, [path.join(root, 'src', 'app.js')], {
  cwd: root,
  env,
  detached: true,
  stdio: ['ignore', out, out],
});
child.unref();
fs.writeFileSync(pidFile, String(child.pid));
console.log('started pid', child.pid);

async function waitHealth() {
  try {
    const st = fs.statSync(logFile);
    fs.writeFileSync(logFile, '');
  } catch (ex) { console.log('log truncate skipped', ex.message); }
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await fetch('http://127.0.0.1:8757/health');
      if (r.ok) {
        const j = await r.json();
        console.log('health', JSON.stringify(j));
        if (j.uptimeSec < 60) { console.log('NEW-BRIDGE-CONFIRMED uptimeSec=' + j.uptimeSec); return true; }
        console.log('still old bridge (uptimeSec=' + j.uptimeSec + '), retry');
      }
    } catch {}
  }
  return false;
}
const ok = await waitHealth();
console.log(ok ? 'OK' : 'WARN: could not confirm new bridge');
process.exit(ok ? 0 : 1);