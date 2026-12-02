import fs from 'node:fs';
const F = 'dsh-plugin/index.js';
let s = fs.readFileSync(F, 'utf8');
const o = "    const chars = (sys.join('\\n') + '\\n' + String((lastUser && lastUser.content) || '')).length;";
const n = "    const wire = (sys.length ? sys.join('\\n') + '\\n' : '') + String((lastUser && lastUser.content) || '');\n    const chars = wire.length;";
if (!s.includes(o)) throw new Error('anchor missing');
fs.writeFileSync(F, s.replace(o, n));
console.log('patched', F);
