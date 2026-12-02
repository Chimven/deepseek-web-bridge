import fs from 'node:fs';
const E = [
  { f: 'README.md',
    o: "`conversationKey = sha256(系统指令 + 首条用户消息)`：同一个 DSH 对话多轮下来 key 不变 →\n只把**最后一条用户消息**发给网页端（网页端自带历史，多轮上下文由页面自己记住）；\n换了对话（key 变）→ 先点“开启新对话”再发，避免上下文串台。系统指令只在**首条**随 prompt 下发\n（web 端没有独立 system 通道）。\n\n兜底：`DS_BRIDGE_MODE=serialize` 改成“每次整段历史折叠成一条 prompt”。",
    n: "`conversationKey = sha256(首条用户消息)`：同一个 DSH 对话多轮下来 key 不变 → **永不重发历史**：\n\n| 场景 | 实际下发（v0.2.2 起） |\n| --- | --- |\n| 冷启动（key 变/新桥） | 先点“开启新对话”，发 **【系统指令】（若有）+ 末条用户消息** |\n| 续接（key 不变） | 只发 **末条用户消息**；系统指令变了才追加 `【系统指令更新】` 增量 |\n\n上下文由网页端会话承载（与真人开新聊天的行为一致）；`chat_session_id` / `parent_message_id` 由页面返回，桥只透传维护。\n系统指令刻意不进 key：DSH 的 runtime-context/time-context 每轮都变，进键会让“续接”失效、每轮全量重发\n（v0.2.1 实测：16 万字历史折叠把输入顶到单次上限 4 万字，报 input-too-large）。\n\n兜底：`DS_BRIDGE_MODE=serialize` 改成“每次整段历史折叠成一条 prompt”（仅限小会话/排障）。" },
  { f: 'docs/GUIDE.md',
    o: "默认 `DS_BRIDGE_MODE=append`：只发送**最后一条用户消息**（页面自己记忆上下文），\n而不是把整段历史序列化后重放（那会瞬间把输入顶到单次上限，也更容易被识别为脚本行为）。\n\n```text\nappend   : followUp ? lastUserText : serializeConversation(...)   # 默认\nserialize: 每次都全量序列化（排障用）\n```\n\n配套：`chat_session_id` / `parent_message_id` 由页面返回，桥只透传维护。",
    n: "默认 `DS_BRIDGE_MODE=append`：**永不重发历史**——冷启动只发「系统指令+末条用户消息」，续接只发末条\n（页面自己记忆上下文），而不是把整段历史序列化后重放（那会瞬间把输入顶到单次上限，也更容易被识别为脚本行为）。\n\n```text\nappend   : followUp ? lastUserText(+【系统指令更新】增量) : appendPrompt(系统指令+末条)   # 默认，永不重发历史\nserialize: 每次都全量序列化（排障用，仅限小会话）\n```\n\n配套：`chat_session_id` / `parent_message_id` 由页面返回，桥只透传维护。\n\n实测证据（2026-12-02，真 Chrome + 真登录态两轮）：冷启动 wire = `【系统指令】\\nbe nice\\n\\n记住这个数字：42…`；\n续接 wire = `那个数字是多少？只回答数字。`（历史一条不带），回复 `42` ⇒ 页面会话连续。\n\n单次输入上限的守卫口径随之改为**实际下发内容**（系统指令+末条消息）：久远历史不上传也不计数；\n插件侧（fail-fast 省一次队列等待）与桥侧（413）现在同口径。" },
  { f: 'docs/GUIDE.md',
    o: "| `DS_BRIDGE_MODE` | `append` | 桥 | 会话路由：`append`（只发末条，推荐）/ `serialize` |",
    n: "| `DS_BRIDGE_MODE` | `append` | 桥 | 会话路由：`append`（永不重发历史：冷启动=系统指令+末条，续接=末条，推荐）/ `serialize`（整段折叠，仅限小会话） |" },
  { f: 'docs/GUIDE.md',
    o: "| 超长输入报错 | 就是平台上限在拦 | 拆多轮；maxInputChars 不是越大越好 |",
    n: "| 超长输入报错 input-too-large | 网页版单次上限约 4 万字在拦；**守卫只计系统指令+末条消息**（0.2.2 起，久远历史不上传也不计数） | 大末条=拆分/摘要；历史长=正常，页面会话承载不计数；仍报错=末条本身就超，拆成多轮；serialize 模式才会整段顶爆，改回 append |" },
  { f: 'dsh-plugin/README.md',
    o: "| `maxInputChars` | `40000` | 单次输入上限（字）：DeepSeek 网页版单次约 4 万字 ≈ 5.2 万 token（动态调整）。超限直接可读报错，不消耗网页会话 |",
    n: "| `maxInputChars` | `40000` | 单次输入上限（字）：DeepSeek 网页版单次约 4 万字 ≈ 5.2 万 token（动态调整）。超限直接可读报错，不消耗网页会话。口径=**实际下发内容**：系统指令+末条用户消息（久远历史由网页端会话承载，不计入，0.2.2 起） |" },
];
for (const e of E) {
  let s = fs.readFileSync(e.f, 'utf8');
  if (!s.includes(e.o)) throw new Error('anchor missing in ' + e.f);
  fs.writeFileSync(e.f, s.replace(e.o, e.n));
  console.log('patched', e.f);
}
const pj = JSON.parse(fs.readFileSync('package.json', 'utf8'));
pj.version = '0.2.2';
fs.writeFileSync('package.json', JSON.stringify(pj, null, 2) + '\n');
const dj = JSON.parse(fs.readFileSync('dsh-plugin/package.json', 'utf8'));
dj.version = '0.2.2';
fs.writeFileSync('dsh-plugin/package.json', JSON.stringify(dj, null, 2) + '\n');
console.log('version -> 0.2.2');
