import fs from 'node:fs';
const E = [
  { f: 'tests/selftest.js',
    o: "  ok('conversationKey differs', A.conversationKey(msgs) !== A.conversationKey([\n    { role: 'user', content: '别的对话' },\n  ]));",
    n: "  ok('conversationKey differs', A.conversationKey(msgs) !== A.conversationKey([\n    { role: 'user', content: '别的对话' },\n  ]));\n  /* v0.2.2：system 漂移不进键（runtime-context/time-context 每轮都变，进键=续接失效+全量重发） */\n  ok('conversationKey ignores system drift', A.conversationKey(msgs) === A.conversationKey([\n    { role: 'system', content: '每轮都变的 runtime-context 2026-12-02T18:00+0800' },\n    ...msgs,\n  ]));\n  /* v0.2.2：append 模式永不重发历史——冷启动只发系统指令+末条 */\n  const ap = A.appendPrompt(msgs);\n  ok('appendPrompt=sys+末条', ap === '【系统指令】\\nbe nice\\n\\n第二问', JSON.stringify(ap));\n  ok('appendPrompt 冷启动不带历史', !ap.includes('第一答') && !ap.includes('第一问'), JSON.stringify(ap));\n  ok('appendPrompt 无系统指令', A.appendPrompt([{ role: 'user', content: 'q' }]) === 'q');\n  ok('systemText 拼接', A.systemText(msgs) === 'be nice', A.systemText(msgs));" },
  { f: 'tools/test-input-limit.mjs',
    o: "// 多消息累加\nthrew = null; try { a.checkInputSize([{ role: 'user', content: 'x'.repeat(30000) }, { role: 'user', content: 'x'.repeat(10001) }]); } catch (e) { threw = e; }\nok('A4 多消息累加后拒绝', !!threw);",
    n: "/* v0.2.2：口径=实际上网内容=system 拼接 + 末条用户消息；久远历史不上传、不计入 */\nthrew = null; try { a.checkInputSize([{ role: 'user', content: 'x'.repeat(30000) }, { role: 'user', content: 'x'.repeat(10001) }]); } catch (e) { threw = e; }\nok('A4 大历史+小末条 放行', threw === null, threw && threw.message.slice(0, 80));\nthrew = null; try { a.checkInputSize([{ role: 'system', content: 's'.repeat(45000) }, { role: 'user', content: 'hi' }]); } catch (e) { threw = e; }\nok('A4b 超大系统指令拒绝', !!threw && threw.message.includes('本次提交'), threw && threw.message.slice(0, 90));\nok('A4c 文案含口径说明', !!threw && threw.message.includes('历史由网页端会话承载'));\nthrew = null; try { a.checkInputSize(mk(50000)); } catch (e) { threw = e; }\nok('A4d 50000 字末条拒绝', !!threw && threw.message.includes('本次提交 50000'), threw && threw.message.slice(0, 90));" },
];
for (const e of E) {
  let s = fs.readFileSync(e.f, 'utf8');
  if (!s.includes(e.o)) throw new Error('anchor missing in ' + e.f);
  fs.writeFileSync(e.f, s.replace(e.o, e.n));
  console.log('patched', e.f);
}
