/* v0.2.2：append 模式永不重发历史——冷启动只发「系统指令+末条消息」，续接只发末条（系统有变才带增量）。
 * 根因：v0.2.1 实测 DSH 长会话首轮把 316555 字全量折叠成单条 prompt 触发 input-too-large；
 *       且 conversationKey 把 system 纳入键，runtime-context/time-context 每轮都变 → 续接永不生效 → 每轮全量重发。
 * 改动：adapter.js(systemText/appendPrompt/conversationKey 只取首条用户消息) + runtime.js(composeText) + 插件守卫口径 + 测试 + 文档。 */
import fs from 'node:fs';
const edits = [
  /* ---- adapter.js：systemText + appendPrompt + key 口径 ---- */
  { f: 'src/adapter.js', o: "/* 会话键：系统指令 + 首条用户消息 的哈希。\n * DSH 同对话多轮中 messages 递增但首条不变 → 键稳定 → 映射到同一个网页端会话。 */\nfunction conversationKey(messages) {\n  const first = messages.find((m) => m.role === 'user');\n  const sys = messages\n    .filter((m) => m.role === 'system')\n    .map((m) => contentToText(m.content))\n    .join('\\n');\n  const basis = sys + '\\u0000' + contentToText((first && first.content) || '');\n  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);\n}",
    n: "/* 系统指令拼接（与 serializeConversation 的【系统指令】段同源） */\nfunction systemText(messages) {\n  return messages\n    .filter((m) => m.role === 'system')\n    .map((m) => contentToText(m.content))\n    .filter(Boolean)\n    .join('\\n');\n}\n\n/* 追加模式冷启动 prompt：系统指令（若有）+ 末条用户消息。\n * 历史一律不上传——上下文由网页端会话承载（与真人开新聊天的行为一致）。 */\nfunction appendPrompt(messages) {\n  const sys = systemText(messages);\n  return (sys ? '【系统指令】\\n' + sys + '\\n\\n' : '') + lastUserText(messages);\n}\n\n/* 会话键：只取首条用户消息 的哈希。\n * DSH 同对话多轮中 messages 递增但首条不变 → 键稳定 → 映射到同一个网页端会话。\n * 系统指令刻意不计入：runtime-context/time-context 每轮都不同，纳入键会让「续接」\n * 永远失效、每轮都重发全量历史（v0.2.1 实测：316555 字折叠触发 input-too-large）。 */\nfunction conversationKey(messages) {\n  const first = messages.find((m) => m.role === 'user');\n  const basis = contentToText((first && first.content) || '');\n  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);\n}" },
  { f: 'src/adapter.js', o: "  contentToText,\n  serializeConversation,\n  lastUserText,\n  conversationKey,",
    n: "  contentToText,\n  serializeConversation,\n  lastUserText,\n  systemText,\n  appendPrompt,\n  conversationKey," },
  /* ---- runtime.js：composeText ---- */
  { f: 'src/runtime.js', o: "const { contentToText, openAIChunk, conversationKey, newChunkId, serializeConversation, lastUserText } = require('./adapter');",
    n: "const { contentToText, openAIChunk, conversationKey, newChunkId, serializeConversation, lastUserText, systemText, appendPrompt } = require('./adapter');" },
  { f: 'src/runtime.js', o: "  let lastErr = 'unknown';\n  for (let attempt = 0; attempt < 2; attempt++) {\n    const text = followUp && attempt === 0 ? lastUserText(task.messages) : serializeConversation(task.messages);",
    n: "  /* 发送内容：serialize 模式整段折叠（仅限小会话）；append 模式永不重发历史——\n   * 冷启动发「系统指令+末条消息」，续接只发末条，系统指令有变才带增量。 */\n  const sysNow = systemText(task.messages);\n  const composeText = () => {\n    if (!CFG.appendMode) return serializeConversation(task.messages);\n    if (!followUp) return appendPrompt(task.messages);\n    if (sysNow && sysNow !== state.currentSys) return '【系统指令更新】\\n' + sysNow + '\\n\\n' + lastUserText(task.messages);\n    return lastUserText(task.messages);\n  };\n  let lastErr = 'unknown';\n  for (let attempt = 0; attempt < 2; attempt++) {\n    const text = composeText();" },
  { f: 'src/runtime.js', o: "    state.currentKey = key;\n    await setThinkingIfNeeded(wantThink);",
    n: "    state.currentKey = key;\n    state.currentSys = sysNow;\n    await setThinkingIfNeeded(wantThink);" },
  { f: 'src/runtime.js', o: "  currentKey: null,",
    n: "  currentKey: null,\n  currentSys: ''," },
  /* ---- 插件：守卫口径改为实际上网内容 ---- */
  { f: 'dsh-plugin/index.js', o: "  /* 单次输入上限 fail-fast：网页版口径约 4 万字（动态）。桥侧同样会校验（413），\n   * 这里提前拦，省掉一次串行队列等待 + 网页会话消耗，错误信息也更直接。 */\n  checkInputSize(messages) {\n    const chars = messages.reduce((n, m) => n + String((m && m.content) || '').length, 0);",
    n: "  /* 单次输入上限 fail-fast：网页版口径约 4 万字（动态）。桥侧同样会校验（413），\n   * 这里提前拦，省掉一次串行队列等待 + 网页会话消耗，错误信息也更直接。\n   * 口径=实际上网页端的那条消息：系统指令 + 末条用户消息（append 模式，0.2.2 起）。\n   * 久远历史不再重发——由网页端会话承载，因此不计入本上限。 */\n  checkInputSize(messages) {\n    const sys = messages.filter((m) => m && m.role === 'system').map((m) => String((m && m.content) || ''));\n    const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');\n    const chars = (sys.join('\\n') + '\\n' + String((lastUser && lastUser.content) || '')).length;" },
  { f: 'dsh-plugin/index.js', o: "          ' token，动态调整），本次 ' + chars + ' 字（约 ' + est +\n          ' token）。请压缩或拆分后重试；如需放宽上限可改插件配置 maxInputChars'",
    n: "          ' token，动态调整），本次提交 ' + chars + ' 字（约 ' + est +\n          ' token，系统指令+末条消息口径，历史由网页端会话承载）。请压缩或拆分后重试；如需放宽上限可改插件配置 maxInputChars'" },
];
for (const e of edits) {
  let s = fs.readFileSync(e.f, 'utf8');
  if (!s.includes(e.o)) throw new Error('anchor missing in ' + e.f + ' :: ' + e.o.slice(0, 70));
  fs.writeFileSync(e.f, s.replace(e.o, e.n));
  console.log('patched', e.f, '(' + e.o.length + '->' + e.n.length + ')');
}
