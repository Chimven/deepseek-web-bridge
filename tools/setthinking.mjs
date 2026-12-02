/* setthinking.mjs — 通过 CDP 调页面内 __dsExec 开关「深度思考」
 * 用法： node tools/setthinking.mjs on|off
 */
import { BrowserEngine } from '../src/engine.js';
import { CFG } from '../src/runtime.js';

const on = (process.argv[2] || 'on') === 'on';
const e = new BrowserEngine({ log: () => {}, cfg: { ...CFG, cdpPort: 9229 } });
try {
  const ver = await e._httpGetJson('http://127.0.0.1:9229/json/version', 3000);
  await e._attach(ver.webSocketDebuggerUrl);
  const sid = e.sessionId;
  const r = await e.cdp.send(
    'Runtime.evaluate',
    { expression: `window.__dsExec({type:'setThinking', on:${on ? 'true' : 'false'}})`, returnByValue: true, awaitPromise: true },
    sid,
    15000
  );
  const v = r && r.result && r.result.value;
  console.log('setThinking ' + on + ' =>', JSON.stringify(v));
  const st = await e.cdp.send('Runtime.evaluate', { expression: "window.__dsStatus ? window.__dsStatus() : 'no-status'", returnByValue: true }, sid, 5000);
  console.log('status =>', JSON.stringify(st && st.result && st.result.value));
  process.exit(0);
} catch (err) {
  console.log('ERR ' + String(err && err.message || err));
  process.exit(1);
}
