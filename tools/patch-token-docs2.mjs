import fs from 'node:fs';
const edits = [
  { f: 'dsh-plugin/README.md', o: "| `token` | `deepseek-web-bridge-local` | 桥的 Bearer 令牌。**未填时插件会读仓库根 `.data/bridge-info.json` 里的 token 兜底**，所以和随机 token 的独立桥也能配 |",
    n: "| `token` | `deepseek-web-bridge-local` | 桥的 Bearer 令牌。**优先取桥每次落盘的随机 token**（每次请求现读 `<仓库>/.data/bridge-info.json`，桥外部换了 token 也自动跟随）；只有读不到落盘文件时才回退到本静态值，所以和随机 token 的独立桥也能配。0.2.1 起修复了“静态 token 优先导致 401 invalid bearer token”的问题 |" },
  { f: 'dsh-plugin/README.md', o: "| `spawn` | `true` | 是否允许本插件 spawn 桥进程；置 `false` 则只复用已在跑的桥 |",
    n: "| `spawn` | `true` | 是否允许本插件 spawn 桥进程；置 `false` 则只复用已在跑的桥 |\n| `window` | `minimized` | Chrome 窗口形态：`normal\\|minimized\\|offscreen\\|headless`。`minimized` 下桥把窗口最小化，**不抢焦点**；headless 无窗口但更容易被站点风控识别，不建议 |\n| `maxInputChars` | `40000` | 单次输入上限（字）：DeepSeek 网页版单次约 4 万字 ≈ 5.2 万 token（动态调整）。超限直接可读报错，不消耗网页会话 |" },
];
for (const e of edits) {
  let s = fs.readFileSync(e.f, 'utf8');
  if (!s.includes(e.o)) throw new Error('anchor missing in ' + e.f + ': ' + e.o.slice(0, 60));
  fs.writeFileSync(e.f, s.replace(e.o, e.n));
  console.log('patched', e.f);
}
const pj = JSON.parse(fs.readFileSync('package.json', 'utf8'));
pj.version = '0.2.1';
fs.writeFileSync('package.json', JSON.stringify(pj, null, 2) + '\n');
const dj = JSON.parse(fs.readFileSync('dsh-plugin/package.json', 'utf8'));
dj.version = '0.2.1';
fs.writeFileSync('dsh-plugin/package.json', JSON.stringify(dj, null, 2) + '\n');
console.log('version -> 0.2.1');
