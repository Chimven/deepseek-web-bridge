/* 输入上限离线契约测试：
 *  A. 插件侧 WebBridgeAdapter.checkInputSize：默认 40000 / 自定义上限 / 边界值
 *  B. 桥侧 runtime.checkInputSize：env 覆盖上限后同样双口径拒绝
 * 运行：node tools/test-input-limit.mjs
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginPath = path.resolve(here, '..', 'dsh-plugin', 'index.js');
const { WebBridgeAdapter } = await import('file:///' + pluginPath.replace(/\\/g, '/'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log('ok  - ' + name); } else { fail++; console.log('FAIL- ' + name + (extra ? ' :: ' + extra : '')); } };

/* ---- A. 插件侧 ---- */
const a = new WebBridgeAdapter({ port: 1, token: 'x' });
ok('A1 默认上限 40000', a.maxInputChars === 40000);
const mk = (n) => [{ role: 'user', content: 'x'.repeat(n) }];
// 40000 字整=不超
let threw = null; try { a.checkInputSize(mk(40000)); } catch (e) { threw = e; }
ok('A2 40000 字放行', threw === null, threw && threw.message);
// 40001 字=拒
threw = null; try { a.checkInputSize(mk(40001)); } catch (e) { threw = e; }
ok('A3 40001 字拒绝', !!threw && /输入超长/.test(threw.message), threw && threw.message.slice(0, 80));
ok('A3b 错误信息含上限与实测值', !!threw && threw.message.includes('40000') && threw.message.includes('40001'));
/* v0.2.2：口径=实际上网内容=system 拼接 + 末条用户消息；久远历史不上传、不计入 */
threw = null; try { a.checkInputSize([{ role: 'user', content: 'x'.repeat(30000) }, { role: 'user', content: 'x'.repeat(10001) }]); } catch (e) { threw = e; }
ok('A4 大历史+小末条 放行', threw === null, threw && threw.message.slice(0, 80));
threw = null; try { a.checkInputSize([{ role: 'system', content: 's'.repeat(45000) }, { role: 'user', content: 'hi' }]); } catch (e) { threw = e; }
ok('A4b 超大系统指令拒绝', !!threw && threw.message.includes('本次提交'), threw && threw.message.slice(0, 90));
ok('A4c 文案含口径说明', !!threw && threw.message.includes('历史由网页端会话承载'));
threw = null; try { a.checkInputSize(mk(50000)); } catch (e) { threw = e; }
ok('A4d 50000 字末条拒绝', !!threw && threw.message.includes('本次提交 50000'), threw && threw.message.slice(0, 90));
// 自定义上限
const b = new WebBridgeAdapter({ port: 1, token: 'x', maxInputChars: 10 });
threw = null; try { b.checkInputSize(mk(11)); } catch (e) { threw = e; }
ok('A5 自定义上限 10：11 字拒绝', !!threw && threw.message.includes('上限约 10'));
threw = null; try { b.checkInputSize(mk(10)); } catch (e) { threw = e; }
ok('A6 自定义上限 10：10 字放行', threw === null);
// 空 content 不计
threw = null; try { a.checkInputSize([{ role: 'user' }, { role: 'user', content: '' }, { role: 'user', content: 'hi' }]); } catch (e) { threw = e; }
ok('A7 空 content 不计数', threw === null);
// 非法配置回落默认
const c = new WebBridgeAdapter({ port: 1, token: 'x', maxInputChars: 'abc' });
ok('A8 非法 maxInputChars 回落 40000', c.maxInputChars === 40000, String(c.maxInputChars));

/* ---- B. 桥侧（env 覆盖后 require） ---- */
process.env.DS_BRIDGE_MAX_INPUT_CHARS = '20';
process.env.DS_BRIDGE_PORT = '8799'; // 占位，避免与真桥冲突（仅读 CFG，不起服务）
const runtimePath = path.resolve(here, '..', 'src', 'runtime.js');
const { checkInputSize, CFG } = await import('file:///' + runtimePath.replace(/\\/g, '/'));
ok('B1 env 上限生效', CFG.maxInputChars === 20, String(CFG.maxInputChars));
ok('B2 20 字放行', checkInputSize('x'.repeat(20)) === null);
const over = checkInputSize('x'.repeat(21));
ok('B3 21 字拒绝', typeof over === 'string' && over.startsWith('input-too-large:'), over && over.slice(0, 60));
ok('B4 信息含实测 21', typeof over === 'string' && over.includes('本次 21 字'));
ok('B5 空文本放行', checkInputSize('') === null);

console.log(`test-input-limit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
