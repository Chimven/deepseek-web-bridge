'use strict';
/* selftest.js — 无需 Electron 的纯逻辑冒烟：node tests/selftest.js */
const assert = require('assert');
const http = require('http');
const A = require('../src/adapter');
const { SerialQueue } = require('../src/queue');
const { makeServer } = require('../src/server');

let passed = 0;
function ok(name, cond, extra) {
  assert.ok(cond, name + (extra ? ' :: ' + extra : ''));
  passed++;
  console.log('ok -', name);
}
function eq(name, a, b) {
  assert.deepStrictEqual(a, b, name + ' got ' + JSON.stringify(a) + ' want ' + JSON.stringify(b));
  passed++;
  console.log('ok -', name);
}

(async function main() {
  /* ---------- adapter ---------- */
  eq('contentToText string', A.contentToText('hi'), 'hi');
  eq('contentToText parts', A.contentToText([{ type: 'text', text: 'a' }, 'b']), 'ab');

  const msgs = [
    { role: 'system', content: 'be nice' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
  ];
  eq('lastUserText', A.lastUserText(msgs), '第二问');
  const s = A.serializeConversation(msgs);
  ok('serialize has sys+users', /【系统指令】\nbe nice/.test(s) && /用户：第一问/.test(s) && /助手：第一答/.test(s), s);
  ok('serialize ends with 助手：', s.trimEnd().endsWith('助手：'), s.slice(-40));
  ok('conversationKey stable', A.conversationKey(msgs) === A.conversationKey(msgs.concat([{ role: 'user', content: '第三问' }])));
  ok('conversationKey differs', A.conversationKey(msgs) !== A.conversationKey([
    { role: 'user', content: '别的对话' },
  ]));
  /* v0.2.2：system 漂移不进键（runtime-context/time-context 每轮都变，进键=续接失效+全量重发） */
  ok('conversationKey ignores system drift', A.conversationKey(msgs) === A.conversationKey([
    { role: 'system', content: '每轮都变的 runtime-context 2026-12-02T18:00+0800' },
    ...msgs,
  ]));
  /* v0.2.2：append 模式永不重发历史——冷启动只发系统指令+末条 */
  const ap = A.appendPrompt(msgs);
  ok('appendPrompt=sys+末条', ap === '【系统指令】\nbe nice\n\n第二问', JSON.stringify(ap));
  ok('appendPrompt 冷启动不带历史', !ap.includes('第一答') && !ap.includes('第一问'), JSON.stringify(ap));
  ok('appendPrompt 无系统指令', A.appendPrompt([{ role: 'user', content: 'q' }]) === 'q');
  ok('systemText 拼接', A.systemText(msgs) === 'be nice', A.systemText(msgs));

  /* v0.2.4：超长系统指令按头尾截断（本机实测 DSH system 239601 字 → 网页版单条上限约 4 万字） */
  const giant = 'H'.repeat(239601) + 'TAILMARK';
  const gmsgs = [{ role: 'system', content: [{ type: 'text', text: giant }] }, { role: 'user', content: '继续' }];
  const gap = A.appendPrompt(gmsgs);
  ok('appendPrompt 截断超长系统指令', gap.length <= A.sysMaxChars() + 400 && gap.includes('系统指令超长已截断'), 'len=' + gap.length);
  ok('appendPrompt 截断保留用户消息', gap.endsWith('继续'), JSON.stringify(gap.slice(-20)));
  ok('系统指令头部保留', gap.slice(7, 7 + 64) === giant.slice(0, 64));
  ok('系统指令尾部保留', gap.includes('TAILMARK'));
  ok('短系统指令不受影响', A.appendPrompt([{ role: 'system', content: 'be nice' }, { role: 'user', content: 'q' }]) === '【系统指令】\nbe nicer\n\nq'.replace('be nicer','be nice'));
  ok('conversationKey 忽略注入消息',
    A.conversationKey([{ role: 'user', content: 'q' }, { source: { kind: 'runtime-context' }, role: 'user', content: '<system-reminder>\nThe following information describes your current session.' }])
    === A.conversationKey([{ role: 'user', content: 'q' }]));
  const savedSys = process.env.DS_BRIDGE_SYS;
  process.env.DS_BRIDGE_SYS = '0';
  ok('DS_BRIDGE_SYS=0 完全不带系统指令', A.appendPrompt(gmsgs) === '继续', JSON.stringify(A.appendPrompt(gmsgs)));
  if (savedSys == null) delete process.env.DS_BRIDGE_SYS; else process.env.DS_BRIDGE_SYS = savedSys;

  /* DeepSeek 风格 SSE（openai 形状） */
  const sse1 =
    'data: {"id":"x","choices":[{"delta":{"role":"assistant"}}]}\n\n' +
    'data: {"id":"x","choices":[{"delta":{"content":"你好"}}]}\n\n' +
    'data: {"id":"x","choices":[{"delta":{"content":"，世界"}}]}\n\n' +
    'data: {"id":"x","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n';
  let p1 = A.parseEvent(sse1);
  eq('sse deltas', p1.deltas.map((d) => d.text).join(''), '你好，世界');
  ok('sse done', p1.done === true);

  /* 也兼容 {v:{o:'MESSAGE_PART',v:{content}}} 网站形状 */
  const sse2 = 'data: {"v":{"o":"MESSAGE_PART","v":{"content":"段一"}}}\n\n';
  const p2 = A.parseEvent(sse2);
  eq('site-shape deltas', p2.deltas.map((d) => d.text).join(''), '段一');
  ok('site-shape not done', p2.done === false);

  const chunk = A.openAIChunk('cid', 'deepseek-chat', 1700000000, { content: 'x' });
  eq('openai chunk shape', chunk.object, 'chat.completion.chunk');
  eq('openai chunk delta', chunk.choices[0].delta, { content: 'x' });

  /* ---------- queue ---------- */
  {
    const q = new SerialQueue({ minDelayMs: 8, maxDelayMs: 12 });
    const t0 = Date.now();
    const order = [];
    const ps = [
      q.enqueue(() => (order.push(1), Promise.resolve(1))),
      q.enqueue(() => {
        order.push(2);
        throw new Error('boom');
      }),
      q.enqueue(() => (order.push(3), Promise.resolve(3))),
    ];
    const settled = await Promise.allSettled(ps);
    eq('queue order', order, [1, 2, 3]);
    ok('queue chain survives failure', settled[0].status === 'fulfilled' && settled[2].status === 'fulfilled');
    ok('queue failure rejects only its own', settled[1].status === 'rejected');
    ok('queue serial spacing', Date.now() - t0 >= 24, 'elapsed=' + (Date.now() - t0));
    eq('queue drains', q.length, 0);
  }

  /* ---------- server ---------- */
  {
    let taskCalls = 0;
    const fakeState = { status: { loggedIn: true, busy: false, url: 'https://chat.deepseek.com/' } };
    const queue = {
      enqueue: async (task) => {
        taskCalls++;
        task.onChunk('你好');
        task.onChunk('世界');
        return { ok: true, text: '你好世界' };
      },
      length: () => 0,
    };
    const logs = [];
    const port = 38757;
    const server = makeServer({ queue, state: fakeState, log: (...a) => logs.push(a.join(' ')), token: 'tok', port });
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    const get = (path, method, body, token) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path,
            method,
            headers: Object.assign(
              { 'content-type': 'application/json' },
              body ? { 'content-length': Buffer.byteLength(body) } : {},
              token ? { authorization: 'Bearer ' + token } : {}
            ),
          },
          (res) => {
            let d = '';
            res.on('data', (c) => (d += c));
            res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
          }
        );
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });

    let r = await get('/health', 'GET');
    eq('health no-auth ok', r.status, 200);
    ok('health body', JSON.parse(r.body).ok === true);
    r = await get('/v1/models', 'GET');
    eq('models unauth 401', r.status, 401);
    r = await get('/v1/models', 'GET', null, 'tok');
    eq('models auth ok', r.status, 200);
    ok('models list', JSON.parse(r.body).data.length === 2);
    r = await get('/v1/chat/completions', 'POST', JSON.stringify({ model: 'deepseek-chat', messages: msgs }), 'tok');
    eq('non-stream 200', r.status, 200);
    const j = JSON.parse(r.body);
    eq('non-stream content', j.choices[0].message.content, '你好世界');
    ok('non-stream key', typeof j.conversation_key === 'string');
    r = await get(
      '/v1/chat/completions',
      'POST',
      JSON.stringify({ model: 'deepseek-chat', stream: true, messages: msgs }),
      'tok'
    );
    eq('stream 200', r.status, 200);
    ok('stream is sse', /^data: /.test(r.body) && /data: \[DONE\]/.test(r.body), r.body.slice(0, 120));
    ok('stream has role chunk', /"role":"assistant"/.test(r.body));
    ok('stream has content chunks', /你好/.test(r.body) && /世界/.test(r.body));
    ok('stream has stop', /"finish_reason":"stop"/.test(r.body));
    eq('queue called twice', taskCalls, 2);
    r = await get('/capture', 'POST', '{}', 'tok');
    eq('capture ok', r.status, 200);
    r = await get('/nope', 'GET', null, 'tok');
    eq('404', r.status, 404);
    await new Promise((res) => server.close(res));
  }

  console.log('\nALL PASS (' + passed + ' assertions)');
})().catch((e) => {
  console.error('SELFTEST FAIL:', e && e.message);
  process.exit(1);
});