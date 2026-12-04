/* pack-release.mjs — 打包「任何电脑可用」的发布 zip
 * 清单白名单：只发运行/安装必需文件，排除一切机器相关产物与开发脚手架。
 * 用法： node tools/pack-release.mjs [version]   →  dist/deepseek-web-bridge-<ver>.zip
 *
 * 2026-12-04：zip 写入器改为纯 Node 实现（zlib + 手写 zip 结构）。
 * 原因：原先走 `powershell -Command "Compress-Archive ..."`（Windows PowerShell 5.1），
 * 它生成条目的路径分隔符是反斜杠 `\`，Linux/macOS 的 unzip 会把它当成单个奇怪
 * 文件名而不是目录树；且该方案在 CI 的 ubuntu runner 上根本没有 powershell 可用。
 * 现在：跨平台零外部依赖，且条目一律用正斜杠 `/`（zip 规范要求的方向）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = process.argv[2] || pkg.version || '0.1.0';
const stage = 'deepseek-web-bridge-' + ver;
const dist = path.join(root, 'dist');

/* 白名单：目录或单文件（相对 root）。scripts 里只保留运营必需三个。 */
const INCLUDE = [
  'README.md',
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
  'dsh-plugin/locale',
  'tests/selftest.js',
  'tests/plugin-selftest.mjs',
  'tools/start-bridge.mjs',
  'tools/verify.mjs',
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
  /* 不再设白名单：唯一文档 README.md 已通过脱敏扫描，其余文件一命中即拒 */
  /* 例外：公开仓库地址（github.com/<用户名>/…）是故意随包分发的身份信息，不是本机痕迹；
     先把这类 URL 剥掉再扫本机用户名，其余规则原样生效 */
  if (MY_USER) txt = txt.replace(new RegExp('https?://github\\.com/' + escRe(MY_USER) + '/[^\\s"]*', 'g'), '');
  const allowMention = [];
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

/* ---------- zip 写入（零依赖，条目一律用正斜杠） ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0 ^ (-1);
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ (-1)) >>> 0;
}
function dosDateTime(d) {
  const time = (((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF) >>> 0;
  const year = d.getFullYear() < 1980 ? 1980 : d.getFullYear();
  const date = ((((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF) >>> 0;
  return { time, date };
}
const U16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v, 0); return b; };
const U32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
const outZip = path.join(dist, stage + '.zip');

const chunks = [];
const centrals = [];
let cdSize = 0;
let cdCount = 0;

for (const f of files) {
  const abs = path.join(root, f);
  const data = fs.readFileSync(abs);
  const crc = crc32(data);
  const { time, date } = dosDateTime(fs.statSync(abs).mtime);

  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const useDeflate = deflated.length < data.length;
  const payload = useDeflate ? deflated : data;
  const method = useDeflate ? 8 : 0;

  /* 条目名：相对 stage 根，统一正斜杠 */
  const name = Buffer.from(stage + '/' + f, 'utf8');
  const localOffset = chunks.reduce((s, c) => s + c.length, 0);
  const flags = 0x0800; // UTF-8 文件名

  const local = Buffer.concat([
    U32(0x04034b50), U16(20), U16(flags), U16(method),
    U16(time), U16(date), U32(crc), U32(payload.length), U32(data.length),
    U16(name.length), U16(0), name,
  ]);
  chunks.push(local, payload);
  centrals.push({
    U32: null, name, crc, payload, data, method, time, date, flags, localOffset, nameLength: name.length,
  });

  cdSize += 46 + name.length;
  cdCount += 1;
}

/* 关键：zip 规范要求所有 local file record 连续排完，central directory 才能开始。
 * 早先把 central 直接 push 进 chunks，导致 local/central 交错，unzip 无法定位 CD。 */
const cdOffset = chunks.reduce((s, c) => s + c.length, 0);
for (const c of centrals) {
  const central = Buffer.concat([
    U32(0x02014b50), U16(20), U16(20), U16(c.flags), U16(c.method),
    U16(c.time), U16(c.date), U32(c.crc), U32(c.payload.length), U32(c.data.length),
    U16(c.nameLength), U16(0), U16(0), // nlen, elen, clen
    U16(0), U16(0),
    U32(0x81A40000), // 外部属性：0o100644 << 16（unix 常规文件 rw-r--r--）
    U32(c.localOffset), c.name,
  ]);
  chunks.push(central);
}
chunks.push(Buffer.concat([
  U32(0x06054b50), U16(0), U16(0),
  U16(cdCount), U16(cdCount),
  U32(cdSize), U32(cdOffset), U16(0),
]));
fs.writeFileSync(outZip, Buffer.concat(chunks));

const kb = Math.round(fs.statSync(outZip).size / 1024);
console.log(`PACKED ${path.relative(root, outZip)}  files=${cdCount}  size=${kb}KB`);
console.log('清单：');
files.sort().forEach((f) => console.log('  ' + f));