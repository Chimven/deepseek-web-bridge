/* plugin-selftest.mjs — 插件纯函数单测（不启动桥 App、不联网）
 * 运行：node tests/plugin-selftest.mjs
 */
import assert from 'node:assert/strict';
import { MODELS, normalizeMessage, estimateTokens, iterChatEvents } from '../dsh-plugin/index.js';

function streamOf(chunks) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[i++]));
      else controller.close();
    },
  });
}

async function collect(stream) {
  const out = [];
  for await (const ev of iterChatEvents(stream)) out.push(ev);
  return out;
}

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log('ok -', name);
}

/* 1. 模型目录 */
ok('MODELS 含两个模型', MODELS.length === 2 && MODELS[0].id === 'deepseek-chat' && MODELS[1].id === 'deepseek-reasoner');

/* 2. 消息规整 */
ok('normalizeMessage 保角色', normalizeMessage({ role: 'system', content: 'x' }).role === 'system');
ok('normalizeMessage 缺省 user', normalizeMessage({ content: 'x' }).role === 'user');
ok('normalizeMessage 数组 content 原样', Array.isArray(normalizeMessage({ role: 'user', content: [{ type: 'text', text: 'a' }] }).content));

/* 3. token 估算 */
ok('estimateTokens 4字符=1', estimateTokens(8) === 2);
ok('estimateTokens 非法输入归零', estimateTokens(-1) === 0 && estimateTokens(NaN) === 0);

/* 4. SSE：正常 OpenAI 流（含 role 首片 + content 增量 + 收尾） */
{
  const sse =
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' } }] }) + '\n\n' +
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '你好' } }] }) + '\n\n' +
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '世界' } }] }) + '\n\n' +
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n' +
    'data: [DONE]\n\n';
  const evs = await collect(streamOf([sse]));
  ok('SSE 提取两个 content 增量', evs.filter((e) => e.content).length === 2);
  ok('SSE 遇 [DONE] 停止', evs.some((e) => e.done));
  ok('SSE 无 error 事件', !evs.some((e) => e.error));
}

/* 5. SSE：跨 chunk 边界（半个 \n\n 被拆开） */
{
  const a = 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'AB' } }] }) + '\n';
  const b = '\ndata: [DONE]\n\n';
  const evs = await collect(streamOf([a, b]));
  ok('跨 chunk 合并事件', evs.filter((e) => e.content).length === 1 && evs.some((e) => e.done));
}

/* 6. SSE： reasoning_content 通道（预留） */
{
  const sse =
    'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想' } }] }) + '\n\n' +
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '答' } }] }) + '\n\n' +
    'data: [DONE]\n\n';
  const evs = await collect(streamOf([sse]));
  ok('reasoning/content 分流', evs.some((e) => e.reasoning === '想') && evs.some((e) => e.content === '答'));
}

/* 7. SSE： 桥端 error 形状 */
{
  const sse = 'data: ' + JSON.stringify({ error: { message: 'upstream-blocked' } }) + '\n\ndata: [DONE]\n\n';
  const evs = await collect(streamOf([sse]));
  ok('error 事件被识别', evs.some((e) => e.error === 'upstream-blocked'));
}

console.log(`\nplugin-selftest: ${passed} passed`);