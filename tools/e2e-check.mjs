/* e2e-check.mjs — 校验 /v1/chat/completions 的 SSE 输出是否真的流式
 * 用法：node tools/e2e-check.mjs [文件路径]  默认 D:/tmp/e2e-out.txt
 */
import fs from 'node:fs';

const file = process.argv[2] || 'D:/tmp/e2e-out.txt';
const raw = fs.readFileSync(file, 'utf8');
const lines = raw.split(/\r?\n/).filter((l) => /^data:\s/.test(l));

const chunks = [];
let text = '';
let finish = null;
for (const l of lines) {
  const j = l.replace(/^data:\s?/, '').trim();
  if (j === '[DONE]') continue;
  try {
    const o = JSON.parse(j);
    chunks.push(o);
    const d = (o.choices && o.choices[0] && o.choices[0].delta) || {};
    if (d.content) text += d.content;
    if (o.choices && o.choices[0] && o.choices[0].finish_reason) finish = o.choices[0].finish_reason;
  } catch (e) {
    /* 非 JSON 行（比如 curl 进度）忽略 */
  }
}
console.log(
  JSON.stringify(
    {
      lines: lines.length,
      chunks: chunks.length,
      textChars: text.length,
      finish,
      first3: chunks.slice(0, 3).map((c) => JSON.stringify(c).slice(0, 140)),
      last: chunks.slice(-1).map((c) => JSON.stringify(c).slice(0, 200)),
      text,
    },
    null,
    1
  )
);