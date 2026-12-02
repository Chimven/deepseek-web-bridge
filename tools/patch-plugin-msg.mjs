import fs from 'node:fs';
const F = 'dsh-plugin/index.js';
let s = fs.readFileSync(F, 'utf8');
const o = "          Math.round(this.maxInputChars * 1.3) + ' token，动态调整），本次 ' + chars + ' 字（约 ' + est +\n          ' token）。请压缩或拆分后重试；如需放宽上限可改插件配置 maxInputChars'";
const n = "          Math.round(this.maxInputChars * 1.3) + ' token，动态调整），本次提交 ' + chars + ' 字（约 ' + est +\n          ' token，系统指令+末条消息口径，历史由网页端会话承载）。请压缩或拆分后重试；如需放宽上限可改插件配置 maxInputChars'";
if (!s.includes(o)) throw new Error('anchor missing');
fs.writeFileSync(F, s.replace(o, n));
console.log('patched', F);
