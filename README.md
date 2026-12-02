# DeepSeek 网页版反代桥（真实 Chrome + CDP 版）

用一个**真实的 Chrome**（本机安装的 Chrome/Edge，走 CDP `--remote-debugging-port=9229`）
跑真实的 `chat.deepseek.com`。页面向 DeepSeek 发的每个请求都由**浏览器自身**完成——
登录态 Cookie、token 轮转、PoW（hashcash）计算、TLS 指纹全部保持原样。Node 侧只做三件事：

1. **串行队列 + 随机间隔**把 DSH 的调用翻译成“像人一样在页面上提问”；
2. 在页面上下文里劫持 `fetch`/`XHR`，`tee()` 一份 SSE 流回 Node，重新组装成 OpenAI 兼容流；
3. 在 `127.0.0.1:8757` 开一个 OpenAI 兼容接口给 DSH 用。

> 设计取向：**最不容易封号**。没有协议复刻、没有伪造指纹、没有并发冲刺、没有多账号轮询。
> 防封主因是行为（速率/并发/IP/账号共享），本方案把速率压到“一次只有一条请求在飞”，
> 并保留真人浏览器的一切特征。风险仍然存在——若连点大量长文生成，网页端一样可能限流，
> 所以请把它当“慢速通道”，别当 API 用。

发布相关文件：[LICENSE](LICENSE)(MIT) · [SECURITY.md](SECURITY.md)(漏洞报告) · [CONTRIBUTING.md](CONTRIBUTING.md)(贡献守则) · CI(`.github/workflows/ci.yml`：ubuntu+windows × node 18/20/22 跑 `npm test`)

---

## 发布与分发（给别人的版本）

完整构建/复刻教程见 [docs/GUIDE.md](docs/GUIDE.md)（12 章：动机 → 架构 → 从零十二步 → 验收 → 防封 → 配置 → 插件接入 → 发布 → 排障 → 边界）。

```bash
npm run doctor        # 新电脑先体检（Node/浏览器/端口/登录态）
npm test              # 12 项契约测试
npm run release:pack  # 产出 dist/deepseek-web-bridge-<version>.zip（自带机器路径残留扫描）
```

发布到 GitHub（零依赖、跨平台、零 npm install）：

```bash
git init && git add -A && git commit -m "feat: Chrome 内核反向代理 DeepSeek 网页版"
git branch -M main
git remote add origin https://github.com/<你的用户名>/deepseek-web-bridge.git   # ⚠️ 换真实地址
git push -u origin main
git tag v0.2.0 && git push origin v0.2.0
```

别人拿到后：`git clone` → `npm run doctor` → `npm start`，Chrome 位置/Node 位置/profile 全部自发现，无需改任何路径。

---

## 目录

```
src/app.js       入口：起桥（拉起/接管 Chrome、写 .data/bridge-info.json、跑 server）
src/engine.js    CDP 传输：launch/attach 真浏览器、Runtime.evaluate、分片回传
src/inject.js    注入页面：fetch/XHR 劫持(tee 中继) + DOM 驱动(输入/发送/新对话/深度思考)
src/server.js    本地 OpenAI 兼容桥（/health /v1/models /v1/chat/completions /newchat /capture）
src/runtime.js   页面侧编排：会话路由、waitForGen、SSE→think/text 分流、队列消费
src/adapter.js   协议适配（messages→单条 prompt、deepseek SSE 帧→增量）
src/queue.js     串行队列 + 随机间隔
src/main.js、src/preload.js、src/icon.js   ★ Electron 版遗留，已停用，勿再改
dsh-plugin/       ★ DSH Host 插件：打开 DSH 自动拉起本桥，直接把模型注册进 DSH
tools/           开发期工具：verify.mjs（端到端验收）、dbg-frames.mjs（帧取证）等
tools/archive/   一次性探针与补丁脚本的历史存档（证据保留，不再维护）
tests/            单测（node tests/selftest.js、tests/plugin-selftest.mjs）
```

## 启动

```bash
cd <克隆目录，例如 ~/code/deepseek-web-bridge>
node src/app.js
```

启动后会：

1. 以专用 profile 拉起（或接管已在跑的）真 Chrome，调试端口只绑 `127.0.0.1:9229`；
2. 把页面导航到 `https://chat.deepseek.com/`，注入 `inject.js`（**改 inject 后必须整起 Chrome**，
   页面里的旧注入不会热替换）；
3. 把 `{port, token, pid, updatedAt}` 写进 `.data/bridge-info.json`——插件和人都靠它发现令牌；
4. 监听 `127.0.0.1:8757`。

登录只需一次：在**真实 Chrome 的那个调试 profile** 里像平时一样登录 DeepSeek，
登录态持久化在 profile 目录里，之后无需再登录。DSH 插件默认 `autostart+spawn`，
打开 DSH 就会自动把桥拉起来；插件 spawn 时固定 `cwd=仓库根`，与手动 `node src/app.js`
共用同一套路径（profile / `.data` / `ds-bridge.log` / `gens/` 全部按仓库根锚定，
`src/engine.js:315` 起注释有说明——历史上这里用 `process.cwd()` 推导，DSH 环境下会漂移，
导致 DSH 启动和手动启动各用一个 profile、登录态互不相通）。

## 两种用法

### 方式一：DSH 插件（推荐，零配置即用）

安装本仓库自带的 DSH Host 插件 `@local/deepseek-web-bridge`（目录 [dsh-plugin/](dsh-plugin)）：
打开 DSH 即自动拉起桥 App，模型直接出现在 DSH 的模型选择器里：

| 模型 | 行为 |
| --- | --- |
| `deepseek-chat` | 普通对话 |
| `deepseek-reasoner` | 自动打开页面上的「深度思考」，思维链经 `reasoning_content` 透出 |

思维链已透出：桥会把 THINK 片段聚成 `reasoning_content`（OpenAI 兼容字段）随流返回，
DSH 侧用 `reasoning-delta` 分流渲染。详见 [dsh-plugin/README.md](dsh-plugin/README.md)。

插件可选配置（`dsh-plugin/cordis.patch.yml` 的 `config` 段，不给就用默认）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `window` | `minimized` | Chrome 窗口形态：`normal`/`minimized`/`offscreen`/`headless` |
| `maxInputChars` | `40000` | 单次输入上限（字）；网页端约 4 万字 ≈ 5.2 万 token，且随负载动态浮动 |

### 方式二：给 DSH 配 provider（手填）

```
Base URL : http://127.0.0.1:8757
API Key  : .data/bridge-info.json 里的 token（固定可用 DS_BRIDGE_TOKEN）
模型     : deepseek-chat        （普通对话）
           deepseek-reasoner    （会自动打开页面上的「深度思考」）
```

兼容接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 状态/队列长度/页面 URL（无需鉴权） |
| GET | `/v1/models` | 模型列表 |
| POST | `/v1/chat/completions` | OpenAI 兼容，`stream` 可选；思维链走 `reasoning_content` |
| POST | `/newchat` | 强制新开会话 |
| POST | `/capture` | 抓下一次页面请求的 SSE 原文（调试用，结果在 `ds-bridge.log`） |
| POST | `/login` | 把桥持有的 Chrome 窗口前置并导航到 `chat.deepseek.com`（未登录时站点自带登录弹窗）。**插件在首次调用检测到 `loggedIn=false` 时会自动调用它**（60s 去重），无需人工翻窗口 |

## 会话路由（默认 append 模式）

`conversationKey = sha256(首条用户消息)`：同一个 DSH 对话多轮下来 key 不变 → **永不重发历史**：

| 场景 | 实际下发（v0.2.2 起） |
| --- | --- |
| 冷启动（key 变/新桥） | 先点“开启新对话”，发 **【系统指令】（若有）+ 末条用户消息** |
| 续接（key 不变） | 只发 **末条用户消息**；系统指令变了才追加 `【系统指令更新】` 增量 |

上下文由网页端会话承载（与真人开新聊天的行为一致）；`chat_session_id` / `parent_message_id` 由页面返回，桥只透传维护。
键只取**首条真实用户消息**：DSH 内置注入消息一律先剔除再哈希（0.2.3），否则每轮快照都会把会话键顶漂。
系统指令刻意不进 key：DSH 的 runtime-context/time-context 每轮都变，进键会让“续接”失效、每轮全量重发
（v0.2.1 实测：16 万字历史折叠把输入顶到单次上限 4 万字，报 input-too-large）。

兜底：`DS_BRIDGE_MODE=serialize` 改成“每次整段历史折叠成一条 prompt”（仅限小会话/排障）。

### DSH 内置注入不上网页端（0.2.3）

DSH 有三个内置插件会往每条请求的 `messages` 尾部追加 user 消息（runtime-context 会话快照 /
time-context 时间戳 / model-selection 换模型提示）。网页版会话不认这些快照，发了只会把
`lastUserText` 带偏、让 `conversationKey` 每轮漂移、并挤占输入上限口径。

桥与插件两侧各有一套自包含的 `isInjectedContext`/`stripInjectedMessages`：先按 `source.kind`
命中，丢失 kind 时按文本特征兜底。`serializeConversation`/`lastUserText`/`conversationKey`/
插件 `checkInputSize` 全部改用过滤后的视图；桥日志会打 `ctx injections dropped N`。
自检 `node tools/check-injection.mjs`；关过滤设 `DS_BRIDGE_DROP_CTX=0`。详见 [docs/GUIDE.md](docs/GUIDE.md) 第 13 章。

## 后台运行（Chrome 转后台）

`DS_BRIDGE_WINDOW`（插件配置键同名 `window`）控制 Chrome 窗口形态：

| 值 | 行为 | 适用 |
| --- | --- | --- |
| `minimized`（默认） | 启动/复用后立刻用 CDP `Browser.setWindowBounds` 最小化，不抢焦点 | **推荐**：真渲染、真实指纹，最稳 |
| `offscreen` | 启动参数把窗口放到屏幕外坐标（-32000,-32000），屏幕上看不见 | 彻底不想看到窗口时 |
| `headless` | `--headless=new`，无窗口 | canvas/WebGL/指纹与 headful 有差异，**有检测风险的场景不建议** |
| `normal` | 保持最大化（旧行为） | 初次登录/调试 |

要点：
- 桥的就绪轮询（ensureReady）已不再 `bringToFront`——**日常问答不会把最小化的窗口拉出来**；
- 需要人工登录/过验证码时 `POST /login`（插件未登录时自动调）：会先把窗口恢复正常再拉前台；
- 只杀 node 重启桥会复用已跑的 Chrome；window 参数对新拉起/复用的窗口都会（重）设一次。

## 输入上限（网页版单次输入限制）

网页端**单次输入**约 4 万字 ≈ 5.2 万 token（官方口径，随负载动态浮动），远超部分入口的"整段上下文"窗口。
桥做双口径校验（`DS_BRIDGE_MAX_INPUT_CHARS`=40000 字 / `DS_BRIDGE_MAX_INPUT_TOKENS`=52000，按 1 字 ≈ 1/1.3 token 折算）：

- 插件侧（dsh-plugin）**先本地算长度**，超限直接抛错，不占队列、不唤醒网页会话；
- 桥侧（runtime）再兜底一遍，超限不进浏览器；
- 返回：非流式 `413` + `{"error":{"type":"input_too_large",...}}`；流式（响应头已发出）
  发一条 `{"error":{"type":"input_too_large",...}}` SSE 帧后正常收 `[DONE]`；
- 错误信息带**实测值**（本次 X 字 ≈ Y token），便于决定压缩还是拆分。

超限时的正确处理是压缩 prompt 或拆成多轮发——多轮上下文由网页端自己记忆，不必一次塞满。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DS_BRIDGE_PORT` | `8757` | 本地桥端口 |
| `DS_BRIDGE_TOKEN` | 随机 | 固定本地令牌；不设则每次启动随机，并写入 `.data/bridge-info.json` |
| `DS_BRIDGE_CDP_PORT` | `9229` | Chrome 远程调试端口（只绑 127.0.0.1） |
| `DS_BRIDGE_URL` | `https://chat.deepseek.com/` | 页面地址 |
| `DS_BRIDGE_MIN_DELAY` / `DS_BRIDGE_MAX_DELAY` | `2200` / `6500` | 每条请求前的随机间隔(ms)，**越大越不像机器人** |
| `DS_BRIDGE_FIRST_BYTE` | `120000` | 首字节超时 |
| `DS_BRIDGE_TASK_TIMEOUT` | `900000` | 单任务超时 |
| `DS_BRIDGE_MODE` | `append` | `append`/`serialize` |
| `DS_BRIDGE_MODEL` | `deepseek-chat` | 未显式指定模型时的默认值 |
| `DS_BRIDGE_DUMP_RAW` | 关 | 抓原始 SSE 到 `gens/`（调试用，文件名=reqId） |
| `DS_BRIDGE_PROFILE` | `<仓库>/.data/profile` | Chrome 调试 profile 目录；**留空即按仓库根锚定**（DSH 启动/手动启动一致）；想搬到别处才显式设置 |
| `DS_BRIDGE_WINDOW` | `minimized` | Chrome 窗口形态：`normal`/`minimized`/`offscreen`/`headless`（见上文「后台运行」） |
| `DS_BRIDGE_MAX_INPUT_CHARS` / `DS_BRIDGE_MAX_INPUT_TOKENS` | `40000` / `52000` | 单次输入上限（字/token），双口径任一超限即拒（见上文「输入上限」） |

## 验收与调试

`tools/verify.mjs` 是端到端验收器，三层互相印证：

```bash
PORT=8757 T=<token> node tools/verify.mjs "写一句关于春天湖水的话，20字以内" --model=deepseek-reasoner
# 注意令牌用环境变量 T（不是 TOKEN），token 可在 .data/bridge-info.json 里查
```

- **A 桥侧**：POST `/v1/chat/completions`，拿 OpenAI 流；
- **B 页面侧**：装 XHR/fetch 探针独立抓同一个 `/api/v0/chat/completion` 的原文，
  用**自带 `parsePageSse`**（不复用 `src/adapter.js`）解析成第二份答案；
- **C DOM**：只读不判负（见“已知边界”）。

判定 `PASS(detail=exact)` = A 非空 + `finish_reason=stop` + B 非空 +
`normalize(A) === normalize(B)`。当前两个模型均已 PASS（思维链字数两侧一致）。
`tools/dbg-frames.mjs` 打印 completion SSE 的帧结构（`RM=1` 切 reasoner），
帧语法：`event: ready|update_session|update_chat_status|title|close` + `data: {...}`；
数据帧五种：初始全量（`v` 是对象，末片段含首段文本）、`p=response/fragments/-1/content o=APPEND`、
无 `p` 字符串增量、`p=response/fragments` 的全量快照数组、以及 `quasi_status/elapsed_secs` 等
非内容帧（必须跳过，否则会把 `FINISHED` 拼进正文）。

## 常见问题（运维红线）

- **重启桥：只杀 node 进程，不要 job_kill 整个任务**。`job_kill` 会连 Chrome 一起树杀，
  登录态还在但会话/注入全丢，而且要重新人工打开页面。
  正确做法：`netstat -ano | findstr 127.0.0.1:8757 | findstr LISTENING` 取 PID，只 kill node。
- **改了 `src/inject.js`：必须整起 Chrome**（旧注入不会热替换）；改 `inject.js` 里的
  `INJECT_VER` 并重启桥会强制重新注入。
- **`gens/` dump 会被跨运行覆盖**：文件名是 reqId，桥每次运行计数从 1 重排。
  想看某次 completion 原文，按 **mtime** 找最新文件，别按名字。
- **返回 `page-not-ready`**：没登录，或上一次生成还没结束（队列只允许一条在飞）。
- **想彻底重建指纹**：删掉调试 profile 目录重来，或换 `DS_BRIDGE_UA`。
- **插件侧 401**：DSH 填的 token 和桥当前 token 不一致。插件默认读 `.data/bridge-info.json`，
  固定 token 用 `DS_BRIDGE_TOKEN` 锁定。
- **登录态记忆**：profile 固定为 `<仓库>/.data/profile`（`DS_BRIDGE_PROFILE` 可覆盖）。
  Chrome 退出（含优雅关闭）会把 Cookie 写回该目录，重起桥/重起 DSH 都在原 profile 里找登录态。
  想迁移旧登录态：先关掉桥对应的 Chrome，再把旧 profile 目录整份覆盖到 `.data/profile`。
  注意 **node 进程要 `taskkill /F`**（node 不吃 WM_CLOSE，graceful taskkill 会报
  "can only be terminated forcefully"）；Chrome 则可以优雅关闭。
- **改了 `dsh-plugin/index.js`：要重启 DSH 才生效**（或到插件管理里把
  `@local/deepseek-web-bridge` 关一次再开，等价于重新 apply）。未重启前 DSH 里跑的还是旧插件逻辑。
- **GUI 模型下拉里没有“DeepSeek 网页版”**：先看桥 /health（桥没起来时列表必然空）；
  桥正常但列表空 = adapter 没实现 LlmAdapter 契约方法（`resolveModel`/`prepareCall` 缺失时，
  `dsh-llm` 的 `buildModelCatalog` 会把它整组扔进 `failures`，GUI 只显示警告不显示分组）。
  自测：`node tests/plugin-selftest.mjs` 与 `node tools/plugin-iter-test.mjs` 全绿后再重启 DSH。
- **"网页端未登录"报错时页面会自动弹**：这是插件的 `assertReady` 调了桥的 `POST /login`，
  60s 内不重复弹。看到报错后去 Chrome 窗口登录，重试即可。

## 已知边界

- **DOM 不是可靠的验收 oracle**：DeepSeek 的 SPA store 只 hydrate 自己 UI 新建/打开的会话，
  本桥经页面 fetch 旁路创建的会话，消息虚拟列表恒空（`.ds-virtual-list-visible-items`
  内 kids=0、textLen=0），即便 URL 已在会话页、visibilityState 已 override。因此 verify.mjs
  的 DOM 层只记录信息，判负一律以“桥侧 vs 页面侧原文”为准。
- 网页端 SSE 的字段形状是按“宽匹配”解析的（`parseEvent` 会遍历 JSON 找 content/reasoning），
  如果 DeepSeek 改版导致取不到文本，用 `/capture` 抓一次原文，按实际字段在
  `src/adapter.js` 的 `TEXT_KEYS/WALK_KEYS` 里补一个键即可。
- “深度思考”开关靠 DOM 文案匹配（`深度思考` / `R1`），改版时同理在
  `src/inject.js` 的对应正则里加词。