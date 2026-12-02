/* pack-release.mjs — 打包「任何电脑可用」的发布 zip
 * 清单白名单：只发运行/安装必需文件，排除一切机器相关产物与开发脚手架。
 * 用法： node tools/pack-release.mjs [version]   →  dist/deepseek-web-bridge-<ver>.zip
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = process.argv[2] || pkg.version || '0.1.0';
const stage = 'deepseek-web-bridge-' + ver;
const dist = path.join(root, 'dist');

/* 白名单：目录或单文件（相对 root）。scripts 里只保留运营必需三个。 */
const INCLUDE = [
  'README.md',
  'docs/GUIDE.md',
  'LICENSE',
  'package.json',
  'package-lock.json',
  'run-bridge.mjs',
  'src/app.js',
  'src/adapter.js',
  'src/engine.js',
  'src/inject.js',
  'src/icon.js',
  'src/preload.js',
  'src/main.js',
  'src/queue.js',
  'src/runtime.js',
  'src/server.js',
  'dsh-plugin/index.js',
  'dsh-plugin/package.json',
  'dsh-plugin/cordis.patch.yml',
  'dsh-plugin/icon.svg',
  'dsh-plugin/README.md',
  'dsh-plugin/locale',
  'dsh-plugin/docs',
  'tests/selftest.js',
  'tests/plugin-selftest.mjs',
  'tools/start-bridge.mjs',
  'tools/verify.mjs',
  'tools/e2e-check.mjs',
  'tools/test-input-limit.mjs',
  'tools/check-injection.mjs',
  'scripts/',
];

/* 黑名单兜底（即使是 INCLUDE 里的目录也按这个过滤） */
const EXCLUDE_SUB = [
  'node_modules', '.data', 'logs', 'gens', 'dist', '.git', '.npm-cache', '.electron-cache',
  'smoke.out', 'bridge.log', 'bridge.pid', 'ds-bridge.log',
];

function walk(rel, out) {
  const abs = path.join(root, rel);
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    return;
  }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(abs)) {
      if (EXCLUDE_SUB.includes(name)) continue;
      walk(rel + '/' + name, out);
    }
  } else if (st.isFile()) {
    out.push(rel);
  }
}

const files = [];
for (const item of INCLUDE) {
  if (item.endsWith('/')) walk(item.replace(/\/$/, ''), files);
  else {
    const abs = path.join(root, item);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push(item);
    else console.log('  (跳过不存在)', item);
  }
}

/* 脱敏扫描：不允许出现本机绝对路径 / 用户名（运行时构造，仓库里不写死任何本机信息） */
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MY_USER = (() => { try { return os.userInfo().username || ''; } catch (e) { return ''; } })();
const BAD = [
  { label: '盘符路径（如 D:\\）', re: new RegExp(escRe('D:\\')) },
  { label: '用户目录（如 C:\\Users\\...）', re: new RegExp(escRe('C:\\Users\\')) },
  ...(MY_USER ? [{ label: '本机用户名', re: new RegExp(escRe(MY_USER)) }] : []),
  { label: 'ASAR(大小写不敏感)', re: /ASAR/i },
  { label: 'app.asar', re: /app\.asar/ },
];
const hits = [];
for (const f of files) {
  let txt = '';
  try {
    txt = fs.readFileSync(path.join(root, f), 'utf8');
  } catch (e) {
    continue; // 二进制/非 utf8
  }
  /* 白名单：教程文档允许说明性提及这些路径，其余文件一命中即拒 */
  const allowMention = ['docs/GUIDE.md'];
  for (const { label, re } of BAD) {
    if (!re.test(txt)) continue;
    if (allowMention.includes(f)) continue;
    hits.push(f + ' :: ' + label);
  }
}
if (hits.length) {
  console.error(' 发现机器相关残留，拒绝打包：');
  hits.forEach((h) => console.error('   - ' + h));
  process.exit(3);
}

/* 组装 staging 目录 → 压缩 */
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
const staging = path.join(dist, stage);
for (const f of files) {
  const to = path.join(staging, f);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(root, f), to);
}
/* zip 走系统 PowerShell（无外部依赖） */
const outZip = path.join(dist, stage + '.zip');
execFileSync(
  'powershell',
  ['-NoProfile', '-Command',
    `Compress-Archive -Path '${staging}' -DestinationPath '${outZip}' -Force`],
  { stdio: 'inherit' }
);
fs.rmSync(staging, { recursive: true, force: true });
const kb = Math.round(fs.statSync(outZip).size / 1024);
console.log(`PACKED ${path.relative(root, outZip)}  files=${files.length}  size=${kb}KB`);
console.log('清单：');
files.sort().forEach((f) => console.log('  ' + f));
