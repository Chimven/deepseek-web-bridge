/* 用真实 dump（gens/14.txt 的 SSE 原文）离线验证：THINK 与 RESPONSE 分流、前缀不丢。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'runtime.js'), 'utf8');
/* 从 runtime.js 里取出 parseEvent / newParseState / fragmentIsThink 三个函数做离线求值：
 * runtime.js 是 CommonScript（无 module.exports），直接用 new Function 造一个沙盒。 */
const startIdx = src.indexOf('function newParseState()');
const endIdx = src.indexOf('function getGen(');
if (startIdx < 0 || endIdx < 0) throw new Error('cannot slice functions');
const fnSrc = src.slice(startIdx, endIdx);
const make = new Function(fnSrc + '\nreturn { parseEvent, newParseState };');
const { parseEvent, newParseState } = make();

const genFile = process.argv[2] || path.join(here, '..', 'gens', '14.txt');
const raw = fs.readFileSync(genFile, 'utf8');
const sse = raw.slice(raw.indexOf('---RAW---') + 10).replace(/\r\n/g, '\n');

const st = newParseState();
let text = '';
let think = '';
let done = false;
let doneEvent = '';
for (const ev of sse.split(/\n\n/)) {
  const parsed = parseEvent(ev, st);
  for (const d of parsed.deltas) {
    if (d.think) think += d.text;
    else text += d.text;
  }
  if (parsed.done && !done) {
    done = true;
    doneEvent = JSON.stringify(parsed);
  }
}
console.log('TEXT', JSON.stringify(text));
console.log('TEXT-CHARS', text.length, 'THINK-CHARS', think.length);
console.log('DONE', done, doneEvent);
console.log('VERDICT', text.startsWith('春天') && text.trim().endsWith('。') && think.length > 100 ? 'PASS' : 'FAIL');