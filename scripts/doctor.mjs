#!/usr/bin/env node
/* scripts/doctor.mjs — 新电脑一键体检：Node/Chrome/PATH/端口/桥状态
 * 用法： node scripts/doctor.mjs
 * 只读不改；任一项 FAIL 都会给出可直接照抄的修复命令。 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ok = (v, msg) => console.log((v ? 'OK  ' : 'FAIL') + ' ' + msg);
const info = (msg) => console.log('     ' + msg);

async function portFree(port) {
  return new Promise((res) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => { s.destroy(); res(false); });
    s.on('error', () => res(true));
  });
}

console.log('== 1. Node 运行时 ==');
info('node ' + process.version + ' @ ' + process.execPath);
const nodeMajor = Number(String(process.versions.node).split('.')[0]);
ok(nodeMajor >= 18, 'Node >= 18（桥只用内置模块，零 npm 依赖）');

console.log('== 2. 浏览器定位 ==');
const { findBrowser } = await import(pathToFileURL(path.join(root, 'src', 'engine.js')).href);
const browser = findBrowser();
ok(!!browser, browser ? '已找到浏览器：' + browser : '未找到 Chrome/Edge/Chromium');
if (!browser) {
  info('修复：安装 Chrome，或设置 DS_BRIDGE_BROWSER=/你的/chrome 路径');
}

console.log('== 3. 端口占用 ==');
/* 先探桥是否在跑：在跑就不算"占用异常" */
let bridgeUp = false;
try {
  const r = await fetch('http://127.0.0.1:8757/health', { signal: AbortSignal.timeout(2000) });
  bridgeUp = r.ok;
} catch (e) {}
ok(await portFree(8757) || bridgeUp, bridgeUp ? '127.0.0.1:8757 由本仓桥占用（正常，插件/桥自身在用）' : '127.0.0.1:8757 可绑定');
const cdpFree = await portFree(9229);
ok(cdpFree || bridgeUp, cdpFree ? '127.0.0.1:9229 可绑定（CDP 端口，别和别的调试 Chrome 撞）' : '127.0.0.1:9229 被 Chrome/桥占用（桥在跑属正常）');
if (!cdpFree && !bridgeUp) info('排查：netstat -ano | findstr :9229 找占用者；可能是别的调试 Chrome，改 DS_BRIDGE_CDP_PORT 避开');

console.log('== 4. 桥状态 ==');
try {
  const r = await fetch('http://127.0.0.1:8757/health', { signal: AbortSignal.timeout(2000) });
  if (r.ok) {
    const j = await r.json();
    ok(true, '桥在跑：loggedIn=' + !!j.loggedIn + ' busy=' + !!j.busy + ' model=' + j.defaultModel + ' limits=' + (j.limits ? j.limits.maxInputChars + '字' : 'n/a'));
    if (!j.loggedIn) info('未登录：等 Chrome 窗口出来后在页面里登录 chat.deepseek.com（window=minimized 时 POST /login 会自动恢复窗口）');
  } else {
    ok(false, '桥 /health 非 200');
  }
} catch (e) {
  ok(false, '桥未启动');
  info('启动：npm start   （插件用户由 DSH 自动拉起，无需手动）');
}

console.log('== 5. 安装产物 ==');
info('package.json 目录：' + root);
ok(fs.existsSync(path.join(root, 'src', 'app.js')), 'src/app.js 存在');
ok(fs.existsSync(path.join(root, 'dsh-plugin', 'index.js')), 'dsh-plugin/index.js 存在');

console.log('doctor done');
