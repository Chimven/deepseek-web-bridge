/* 修复 dsh-plugin/index.js 的 bearer 令牌优先级：静态 cfg.token 优先 → 桥已换随机 token 时 401 invalid bearer token
   新策略：每次请求现读 .data/bridge-info.json 随机 token，读不到才回退静态配置值 */
import fs from 'node:fs';
const FILE = 'dsh-plugin/index.js';
const edits = [
  { old: [
      '/** 桥自己随机生成 token 并落盘到 .data/bridge-info.json；插件未显式配置时读它。 */',
      'function readBridgeToken() {',
    ].join('\n'),
    new: [
      '/** 读桥落盘的随机 token（.data/bridge-info.json）。',
      ' *  优先级：随机 token（每次请求现读，桥重启换了也不需重启 DSH） > 插件静态配置 token > 默认字面量。 */',
      'function readBridgeToken() {',
    ].join('\n') },
  { old: ['    this.port = opts.port;', '    this.token = opts.token;'].join('\n'),
    new: ['    this.port = opts.port;', '    this.staticToken = opts.token || \'\';'].join('\n') },
  { old: ['    this._lastLoginOpen = 0; // 登录唤起去重：60s 内不重复弹登录页', '  }'].join('\n'),
    new: ['    this._lastLoginOpen = 0; // 登录唤起去重：60s 内不重复弹登录页', '  }', '',
      '  /** 每次请求现读桥的随机 token：外部重启桥换了 token 也不会 401；读不到时才用静态配置值兜底。 */',
      '  currentToken() {', '    return readBridgeToken() || this.staticToken || \'deepseek-web-bridge-local\';', '  }'].join('\n') },
  { old: "        headers: { authorization: 'Bearer ' + this.token },",
    new: "        headers: { authorization: 'Bearer ' + this.currentToken() }," },
  { old: "          authorization: 'Bearer ' + this.token,",
    new: "          authorization: 'Bearer ' + this.currentToken()," },
  { old: "  const token = (cfg.token && String(cfg.token)) || readBridgeToken() || 'deepseek-web-bridge-local';",
    new: "  const token = readBridgeToken() || (cfg.token && String(cfg.token)) || 'deepseek-web-bridge-local';" },
];
const src = fs.readFileSync(FILE, 'utf8');
let bad = edits.filter(e => !src.includes(e.old));
if (bad.length) throw new Error('anchor missing: ' + JSON.stringify(bad[0].old).slice(0, 80));
let out = src;
for (const e of edits) out = out.replace(e.old, e.new);
fs.writeFileSync(FILE, out);
console.log('patched ' + edits.length + ' edits -> ' + FILE);
