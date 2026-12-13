# DeepSeek 网页版反代桥（真实 Chrome + CDP 版）

> 目标：用**真实浏览器引擎**反代 `chat.deepseek.com`，让 DeepSeek Harness（DSH）
> 像调用普通 OpenAI 兼容 provider 一样调用网页版模型——
> **不封装成对外 API、不用 Node 直连、认证/token 轮转/PoW/TLS 指纹全部由页面自身完成**，
> 这是"最稳定且最不容易封号"的形态。
>
> 本文按"为什么 → 架构 → 怎么从零做出来 → 怎么打包发 GitHub → 别人拿去就能用"的顺序写，
> 每一步都可以在另一台干净电脑上照抄复现。
>
> 当前版本 **v0.3.0**（2026-12-03）。

---

## 1. 为什么这么做（设计动机与红线）

### 1.1 需求原话

> "我想通过 Chrome 核心反向代理 DeepSeek（chat.deepseek.com）的方式使用 DeepSeek 的模型，
> 不封装成 API、不用 Node 直连的方式。"
>
> 澄清后："不容易封号的方式"，"用最稳定且最不容易封号的方式"，消费方 = DeepSeek Harness 自己。

### 1.2 DeepSeek 网页端与"直连"的差别

| 能力 | 网页端页面 | Node/curl 直连 |
| --- | --- | --- |
| 登录态（cookie/token 轮转） | 页面自己持有、自动续期 | 要自己抓包复刻，过期即 403 |
| PoW / hashcash 挑战头 | 页面 JS 自动算 | 要逆向算法，每次更新即崩 |
| TLS/JA3 指纹、sec-ch-ua 等头 | 真实 Chrome 栈，天然一致 | tls_client 等库模仿，仍可能被识别 |
| 风控可见的行为序列（鼠标/时序/渲染） | 真实页面，完全一致 | 无 |
| 版本演进 | 无感（页面自己升级） | 端Url/字段一变就要跟着改 |

结论：**把"发请求"这件事永久留在真实浏览器引擎里**，本地只做编排。
防封的主因从来不是传输层，而是**行为**（速率、并发、IP、账号共享），
所以本地还要做：串行队列 + 随机间隔（见第 9 章）。

### 1.3 三条红线

1. **不在本地复刻协议**：不解析加密参数、不重放 token，只做"学习请求形状 + tee 中继响应"。
2. **不并发、不抢答**：同一时刻只有一个生成任务，请求间隔随机 2.2~6.5 秒。
3. **不共享账号细节**：调试端口只绑 `127.0.0.1`，profile 独立，对外零暴露。

---

## 2. 总体架构

```
┌──────────────────────── DSH（Electron 宿主）────────────────────────┐
│  模型选择器 → deepseek-web / deepseek-chat、deepseek-reasoner      │
│        │                                                        │
│        ▼                                                        │
│  dsh-plugin/index.js（DSH Host 插件，零 npm 依赖）                 │
│   · 按需拉起/复用桥 App（spawn node src/app.js）                   │
│   · GenerateOptions → 本地 127.0.0.1:8757 的 OpenAI 风格请求       │
│   · 桥的 SSE 增量 → StreamChunk（reasoning-delta / text-delta）    │
└──────────────┬───────────────────────────────────────────────────┘
               │ HTTP（127.0.0.1，Bearer token）
               ▼
┌──────────────── 桥 App（纯 Node，零依赖）───────────────────────────┐
│  src/app.js     入口：起/复用 Chrome → CDP 接管 → 起本地 HTTP 桥     │
│  src/engine.js  Chrome 定位（跨平台自发现）+ CDP 客户端 + 窗口控制    │
│  src/inject.js   注入页面的 patch：fetch/XHR tee、SSE 中继、学习请求   │
│  src/runtime.js 串行调度、SSE 重组、会话路由、登录态探测、输入上限     │
│  src/server.js  OpenAI 兼容 /v1/chat/completions + /health + /login │
│  src/queue.js   串行队列 + 随机间隔                                   │
│  src/adapter.js DeepSeek 私有 SSE 协议 → 统一 {deltas,done} 解析      │
└──────────────┬───────────────────────────────────────────────────┘
               │ CDP（WebSocket，只绑 127.0.0.1）
               ▼
┌──────────────── 真实 Chrome 独立 profile（最小化后台）──────────────┐
│  页面 = chat.deepseek.com（登录态/token 轮转/PoW/挑战头由页面完成）   │
│  桥只做：① 通过页面 fetch 发出请求；② tee 一份响应回本地             │
└────────────────────────────────────────────────────────────────────┘
```

### 2.1 关键不变量

- **唯一发请求者**：页面里的 `window.fetch` / `XMLHttpRequest`。
  桥从不用 Node 的 `http.request` 打 `chat.deepseek.com`（只有 `127.0.0.1` 的本地点对点请求）。
- **页面无感**：inject.js 只 patch 并 `resp.body.tee()`，页面分支拿走一份继续渲染，
  桥拿走一份只增不删地按游标拉取（避免背压卡死页面渲染）。
- **目录锚定**：profile（登录态）、token、日志、dump 全部按 `__dirname` 解析，
  不受启动 cwd 影响（DSH 插件 spawn 时 cwd 是 DSH profile 目录）。

---

## 3. 为什么不是这几种"看起来更简单"的做法

| 方案 | 做法 | 为什么不用 |
| --- | --- | --- |
| A. CDP 外挂 | puppeteer/playwright 连真 Chrome，`Runtime.evaluate` 里跑 fetch | 引入重依赖、CDP 可检测性更高、与本仓"零依赖"目标冲突 |
| B. MV3 扩展 + Native Messaging | 后台 SW 发请求，经 native host 转本地 | Service Worker 休眠/流式麻烦，host_permissions 也要处理 CORS |
| C. CEF / CEFSharp 桌面壳 | 把 Chromium 嵌进自己的 app | 最"纯"但要打包整浏览器，升级/体积都差 |
| D. DOM 镜像 | 照抄页面输入框、模拟打字 | 最保真也最脆：class 哈希化、虚拟列表在自动化环境恒空（实测过） |

实测证据：DSH SPA 的客户端 store 只认自己 UI 建/开的会话，
桥经 fetch 旁路创建的会话不 hydrate，消息虚拟列表在 CDP 自动化环境恒空——
所以**读回复只认 SSE 权威副本，不读 DOM**。

---

## 3.1 快速开始（三分钟）

```bash
git clone https://github.com/Chimven/deepseek-web-bridge.git && cd deepseek-web-bridge
node src/app.js            # 拉起真 Chrome + 起本地桥（零依赖，不需要 npm install）

> 仓库地址就是本页顶部 `repository.url` 指向的那个（两个 package.json 里也是它）。
> 不想 clone 也可以：解压 `dist/deepseek-web-bridge-0.3.0.zip` 得到同样目录，`node src/app.js` 一样能跑。
```

1. 在弹出的 Chrome 里登录一次 DeepSeek（登录态落在 `.data/profile`，之后无需再登录）。
2. 在 DSH 插件管理里安装本仓 `dsh-plugin/`（本地目录 bundle），打开 DSH 即自动拉起桥。
3. 在 DSH 模型选择器里选 `deepseek-chat` 或 `deepseek-reasoner`。

> 需要把 provider 手填进 DSH「设置 → 模型」而不是用插件？见第 12 章。
> 每一步的完整可照做流程、GUI 操作细节、三层自检与失败回退也在第 12 章。

**本文档的完整章节表**

| 章 | 内容 |
| --- | --- |
| 1 | 为什么这么做：设计动机、网页端 vs 直连对比、三条红线 |
| 2 | 总体架构与关键不变量 |
| 3 | 四个"看起来更简单"的做法为什么不用 · 3.1 快速开始 |
| 4 | 环境准备与依赖策略 |
| 5 | 从零搭建：十二步详录（可对照源码复刻） |
| 6 | 目录结构与文件职责 |
| 7 | 启动桥：四条启动方式与启动成功判据 |
| 8 | 运行、登录与验收（三种调法 / 三层自检 / 验收标准 / 兼容接口） |
| 9 | 防封策略清单（行为层，11 条） |
| 10 | 会话路由 · DSH 内置注入过滤 · 输入上限 · 系统指令预算 |
| 11 | 后台运行（窗口模式） |
| 12 | 接入 DSH：方式一插件 / 方式二手填 provider，含失败处理表 |
| 13 | 配置项全表（桥 + 系统指令预算 + DSH 侧） |
| 14 | 验收与调试：verify.mjs 三层证据、SSE 帧语法、常见问题 |
| 15 | 故障排查手册（症状 → 原因 → 处理） |
| 16 | 已知边界与风险声明 · 已知边界 |
| 17 | 注入过滤技术细节（0.2.3） |
| 18 | 安全策略 / 贡献指南 / 打包发布 / tools 工具表 |

发布相关文件：[LICENSE](LICENSE)(MIT) · CI(`.github/workflows/ci.yml`：ubuntu+windows × node 18/20/22 跑 `npm test`)。
安全策略见第 18.1 节，贡献守则见第 18.2 节。

## ⚠️ 使用提醒（务必先读）

1. **本桥只服务于 DeepSeek Harness（DSH）自己**：它只能把 DeepSeek 网页版反代给 DSH 消费，
   不是通用 API，也不对其它客户端、多人共享、程序化批量调用开放。封号风险主要来自"把它当 API 用"。
2. **尽量用「开启新对话」的方式开始聊天**：一个 DSH 对话 = 一个网页端会话，会话越滚越长，
   网页端自身上下文累积到一定程度就会把单次输入顶到 4 万字上限而报错。
3. **不要在 DSH 里启用上下文记忆类插件**：DSH 内置的 runtime-context / time-context /
   model-selection 三种注入已被两侧过滤；但第三方的"记忆 / 知识库 / 会话历史"类插件会往
   user 消息里注入大段上下文，桥识别不了，会被计入单次输入上限而超限。
4. **对话能力与 DS 网页版完全一致**：纯文本对话，不调用本地工具、不能读写文件、不能跑命令，
   没有 function calling / MCP / 图片输入。需要工具的活儿请换 provider。
5. **上下文没超限却运行失败，先想人机验证**：DeepSeek 的风控可能弹滑块 / 验证码。去桥拉起的那个
   Chrome 窗口人工过验即可（`POST /login` 可把窗口拉到前台），过完重试，不用改任何配置。
6. **存在封号风险，请自行评估**：用自动化浏览器驱动网页版本身踩在 DeepSeek 服务条款的灰区，
   速率再保守也仍是异常行为模式。建议：串行使用、拉大随机间隔
   （`DS_BRIDGE_MIN_DELAY` / `DS_BRIDGE_MAX_DELAY`）、不要多账号共用同一 profile / IP、
   尽量用非主力小号，并随时做好失去该账号的准备。

> 第 2、3 条是最常见的"莫名失败"来源，表现都是 **单次输入超过上限**；
> 照做（开新对话 + 关记忆类插件）后这类报错基本消失。

---


## 4. 环境准备与依赖策略

### 4.1 最低要求

| 项 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | >= 18 | 只用内置模块，**零 npm 依赖**（装都不用 `npm install`） |
| 浏览器 | Chrome / Edge / Chromium 任一 | 会被独立 profile + 独立调试端口启动 |
| 磁盘 | ~200MB | profile + 可选 raw dump |
| 网络 | 能访问 chat.deepseek.com | 需要一个已注册的 DeepSeek 账号 |

一键体检（装完先跑这个）：

```bash
npm run doctor
```

会检查：Node 版本 / 浏览器定位 / 8757 与 9229 端口空闲 / 桥是否在跑 / 登录态。

### 4.2 为什么坚持零依赖

桥要做"最不像自动化"的那一方：依赖越多 = 指纹与行为特征越多。
Node 内置模块足够写最小 WebSocket 客户端（`net` + 手写 WebSocket 帧）与 HTTP 服务
（本仓 `src/engine.js` 的 `MiniWS`/`CDPClient` 就是手写帧实现的，仅 ~200 行）。

---

## 5. 从零搭建：十二步详录

> 每一步都对应本仓真实代码，可对照阅读；每步后附"验收标准"。

### Step 1：定边界——本地 HTTP 桥不做任何协议复刻

先写死三条：本地只暴露 OpenAI 兼容端点；不解析加密参数；不缓存/伪造 token。

```text
POST http://127.0.0.1:8757/v1/chat/completions   Authorization: Bearer <本地随机 token>
GET  http://127.0.0.1:8757/health                （无鉴权，只读状态）
POST http://127.0.0.1:8757/login                 （唤起登录页）
```

验收：能用 `curl http://127.0.0.1:8757/health` 拿到 JSON 即进入下一步。

### Step 2：拉起一个"专用 Chrome"

启动参数（`src/engine.js` `start()`）：

```text
--remote-debugging-port=9229            # CDP 只绑 127.0.0.1
--remote-debugging-address=127.0.0.1
--remote-allow-origins=*
--user-data-dir=<仓库>/.data/profile    # 独立 profile，登录态长期有效
--no-first-run --no-default-browser-check
--disable-session-crashed-bubble --hide-crash-restore-bubble
--start-maximized                       # 或 offscreen/headless（见窗口模式）
https://chat.deepseek.com/
```

关键点：**用你日常 Chrome 装过的同一个浏览器文件，但独立 profile**。
既拿到真实 TLS/指纹，又不污染日常 profile。

验收：访问 `http://127.0.0.1:9229/json/version` 能返回 JSON 且含 `webSocketDebuggerUrl`。

### Step 3：跨平台定位浏览器

不要去猜一个固定安装路径，交给 `findBrowser` 逐级探测。`src/engine.js` 的 `findBrowser()` 顺序：

1. 环境变量 `DS_BRIDGE_BROWSER`（显式指定最优先）；
2. Windows 注册表 `App Paths\\chrome.exe`（便携版也能命中）；
3. Windows/macOS/Linux 固定安装位置清单；
4. PATH 里 `where/which chrome google-chrome chromium msedge...` 兜底。

验收：`node -e "require('./src/engine').findBrowser()"` 返回本机浏览器路径。

### Step 4：CDP 接管——手写最小 WebSocket 客户端

要点（都是踩过坑的）：

- 连接 `/json/version` 返回的 **浏览器级** `webSocketDebuggerUrl`（不是 page 的）；
- Chrome 158 起 `Target.getTargets` **只列 `browser_ui` 与 `page`，没有 `browser` 类型 target**——
  所以 `Browser.*` 域命令直接在这条连接上发（**不带 sessionId**），attach 会报
  `No target with given id found`；
- 用 `Target.attachToTarget{flatten:true}` 拿 page 会话，之后 `Page.*`/`Runtime.*`
  才带 `sessionId`；
- WebSocket 帧要自己处理掩码、分片、ping/pong（`src/engine.js` `MiniWS`）。

```text
Target.getTargets → 找 type==='page'（没有就 createTarget）
Target.attachToTarget{targetId, flatten:true} → sessionId
Page.enable / Runtime.enable（带 sessionId）
Runtime.addBinding{name:'__dshUp'} + Page.addScriptToEvaluateOnNewDocument{source}
```

### Step 5：注入页面 patch（本方案的核心）

`src/inject.js` 做四件事，**全部对页面无感**：

1. **版本守卫**：`window.__dsInjected === DS_INJECT_VERSION` 直接 return
   （同版本重复注入无害；**改版本号后必须整起 Chrome**，原因见第 15 章）；
2. **patch window.fetch**：同源 + `/api/` 的响应 `resp.body.tee()`，页面一份、桥一份；
3. **patch XMLHttpRequest**：DeepSeek 复用同一 XHR 实例连发（回答流后紧接标题生成流），
   必须用**属性式** `onprogress/onload/onloadend` 并在每次 `send` 时重置
   `__dsReqId/__dsPending/__dsLastLen`，否则回答尾部会混入标题文本；
4. **SSE 中继**：`text/event-stream` 响应的原始帧按 `reqId` 存进只增不删的 `rawStore`，
   桥侧按游标增量拉取（`up('ds:gen-raw')` 直路不可靠，见第 15 章）。

安全脱敏：进入学习通道的 headers 过滤 `authorization/cookie/token/pow`。

### Step 6：DeepSeek 私有 SSE 协议解析

`src/adapter.js` `parseEvent()` 处理实测帧语法：

```text
event: ready | update_session | update_chat_status | title | close
data: {"v":{...}}                                       # 初始帧，v 是对象
data: {"p":"response/fragments/-1/content","o":"APPEND","v":"一"}   # 显式增量
data: {"v":"吹"}                                          # 隐式增量（沿用上一个 p）
data: {"p":"response","o":"BATCH","v":[...]}               # 收尾统计
```

思维链：`reasoning_content/thinking/reasoning` 任一键出现即进 `think` 通道，
正文进 `text` 通道（`reasoning_content` 是 OpenAI 兼容字段名，DSH 直接分流渲染）。

### Step 7：串行调度 + 随机间隔（防封主战场）

`src/queue.js`：同一时刻只允许一个生成任务。`src/runtime.js`：
每次请求前 `await sleep(rand(minDelay,maxDelay))`，默认 2200~6500ms。

这不是"慢一点"，是**把并发特征彻底消掉**。网页端真人也不会连发两条。

### Step 8：会话路由（append 模式）

默认 `DS_BRIDGE_MODE=append`：**永不重发历史**——冷启动只发「系统指令+末条用户消息」，续接只发末条
（页面自己记忆上下文），而不是把整段历史序列化后重放（那会瞬间把输入顶到单次上限，也更容易被识别为脚本行为）。

```text
append   : followUp ? lastUserText(+【系统指令更新】增量) : appendPrompt(系统指令+末条)   # 默认，永不重发历史
serialize: 每次都全量序列化（排障用，仅限小会话）
```

配套：`chat_session_id` / `parent_message_id` 由页面返回，桥只透传维护。

实测证据（2026-12-02，真 Chrome + 真登录态两轮）：冷启动 wire = `【系统指令】\nbe nice\n\n记住这个数字：42…`；
续接 wire = `那个数字是多少？只回答数字。`（历史一条不带），回复 `42` ⇒ 页面会话连续。

单次输入上限的守卫口径随之改为**实际下发内容**（系统指令+末条消息）：久远历史不上传也不计数；
插件侧（fail-fast 省一次队列等待）与桥侧（413）现在同口径。

DSH 内置三个插件的上下文注入（runtime-context / time-context / model-selection）由 `src/adapter.js` 与
`dsh-plugin/index.js` 的 `stripInjectedMessages` 统一剔除——它们只对 DSH 有意义、网页会话不认，
且会把 `lastUserText`/`conversationKey` 带偏（0.2.3 起）。判定规则、落地位置、开关与 live 实测见第 17 章。

### Step 9：输入上限（对齐平台口径）

网页版单次输入约 4 万字 ≈ 5.2 万 token（动态调整）。双口径校验：

- 插件侧（DSH 发请求前）先算字符数，超限 fail-fast，不进队列；
- 桥侧再兜底，超限请求根本不进浏览器；
- 报错带**实测值**："本次 180228 字（约 138637 token），请压缩或拆分"。

超限不是失败，是**用多轮**——上下文由网页端记忆，不必一次塞满。

### Step 10：后台运行（窗口模式）

`src/engine.js` `applyWindowMode()`：

```text
minimized（默认）  启动后 CDP Browser.setWindowBounds{windowState:minimized}，不抢焦点
offscreen         --window-position=-32000,-32000，任务栏都不留
headless          --headless=new（指纹有差异，风险自担）
normal            --start-maximized（调试/初次登录）
```

同时删掉就绪轮询里的 `bringToFront`——日常问答不会把窗口拉出来；
只有 `POST /login` 会先 `restoreWindow` 再拉前台。

### Step 11：本地 HTTP 桥（OpenAI 兼容）

`src/server.js`：

- `/v1/chat/completions` 流式：`choices[0].delta.{content,reasoning_content}` + `[DONE]`；
- 非流式：`message.{content,reasoning_content}`；
- 输入超限非流式回 `413 {error:{type:'input_too_large'}}`，
  流式因响应头已发，改为一条 `error` SSE 帧后正常 `[DONE]`；
- `/health` 无鉴权返回 `loggedIn/busy/defaultModel/limits`。

### Step 12：登录态管理与复用

- 首次：桥启动后页面未登录 → `/health` 报 `loggedIn:false`；
- 插件在 `assertReady()` 发现未登录会自动 `POST /login`（窗口先恢复再拉前台），
  你在那个 Chrome 窗口里登录一次即可；
- 登录态存 `.data/profile`（cookie/localStorage），**长期有效、无需每次重登**；
- 只杀 node 重启桥（`tools/start-bridge.mjs` 就是这么做的）会复用已跑的 Chrome，登录态零损失。

---

---

## 6. 目录结构与文件职责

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

---

## 7. 启动桥

### 7.1 前置确认

**必需**

1. 本机已装 Chrome（Chromium 内核即可）。桥会以**专用 profile** 拉起真实 Chrome，
   登录态、Cookie、指纹、PoW 全落在这套 profile 里。
2. Node ≥ 18（`node src/app.js` 直接跑，**不需要 Electron / electron-builder**）。
3. 一个 DeepSeek 网页版账号（就是 `chat.deepseek.com` 的登录账号）。

**建议先读**：本文开头的「⚠️ 使用提醒」6 条。
其中第 2、3 条（尽量开新对话开始聊天、不要启用上下文记忆类插件）是「莫名失败」最常见的来源。

**Chrome 的行为说明**：桥用 `--remote-debugging-port` 以调试模式拉起 Chrome，端口只绑 `127.0.0.1`；
profile 是仓库内一份独立目录，**不要拿日常主力 profile 去跑**。
窗口默认 `minimized`，第一次登录和过人机验证时需要可见窗口（改成 `normal`，见第 13 章）。

### 7.2 启动会做什么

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

前台运行可盯着日志：`Get-Content ds-bridge.log -Wait -Tail 40`；按下 `Ctrl+C` 会优雅退出。

### 7.3 启动成功的判据（三条同时满足）

1. 终端停留不退出，最后打印 `bridge app ready  http://127.0.0.1:8757`；
2. 中间打印 `browser attached`（或 `reusing running browser on 9229 window minimized`，说明复用在跑的浏览器）；
3. 仓库根写出 `.data/bridge-info.json`（内含 `port`、`token`、`pid`、`updatedAt`），并出现一个导航到 `chat.deepseek.com` 的 Chrome 窗口。

### 7.4 第一次人工登录与登录态复用

在那个 Chrome 窗口里像平时一样登录 DeepSeek 即可。登录态持久化在 profile 目录里，之后启动不必再登。
DSH 插件默认 `autostart+spawn`，打开 DSH 就会自动把桥拉起来；插件 spawn 时固定 `cwd=仓库根`，
与手动 `node src/app.js` 共用同一套路径（profile / `.data` / `ds-bridge.log` / `gens/` 全部按仓库根锚定，
`src/engine.js:315` 起注释有说明——历史上这里用 `process.cwd()` 推导，DSH 环境下会漂移，
导致 DSH 启动和手动启动各用一个 profile、登录态互不相通）。

**插件路径**：DSH 安装 `dsh-plugin/` 后，打开 DSH 即拉起桥，无需手敲 `node src/app.js`。

> 用了插件还要手动起桥吗？**不用**。`autostart: true` + `spawn: true` 时插件 `apply()` 会先 ping
> `127.0.0.1:8757`，已经有桥在跑就直接复用（记一条 `bridge reused` 日志），没有才 spawn 一个 Node 子进程。
> 手动起桥只在「不装插件、只配 provider」时才需要（见第 12.2 节）。

### 7.5 启动失败时的排查顺序

- `node --version` 是否 ≥ 18；
- 读仓库根 `ds-bridge.log` 的完整栈（终端的 `fatal` 行只是摘要）；
- 端口占用：改 `DS_BRIDGE_PORT=<端口>`，并同步第 12 章里的 `port` / `baseURL`；
- Chrome 一闪而过：把日志里 Chrome 命令行整段拿出来手动跑一次，看浏览器自身的报错。

---

## 8. 运行、登录与验收

### 8.1 三种调法

**a) curl 冒烟（非流式）**

```bash
TOK=$(node -e "console.log(require('./.data/bridge-info.json').token)")
curl -s http://127.0.0.1:8757/health
curl -s http://127.0.0.1:8757/v1/chat/completions \
  -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
  -d '{"model":"deepseek-chat","stream":false,"messages":[{"role":"user","content":"用一句中文描写冬天的湖水，20字以内"}]}'
```

**b) 流式（思维链会先行）**

```bash
curl -N http://127.0.0.1:8757/v1/chat/completions \
  -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
  -d '{"model":"deepseek-reasoner","stream":true,"messages":[{"role":"user","content":"一句中文写冬湖，20字内"}]}'
```

**c) 工具脚本**

```bash
node tools/e2e-check.mjs      # 端到端：两个模型 + 流式/非流式
node tools/verify.mjs         # 桥侧 vs 页面侧双重校验（PASS 判定最严）
node tools/test-input-limit.mjs
```

### 8.2 三层自检（配置 provider 之前必须全过）

从下往上验证，任何一层失败都不要进第 12 章。

**第 1 层：桥活着 / 登录态**

```bash
curl http://127.0.0.1:8757/health
```

期望字段：`ok:true`、`loggedIn:true`、`busy:false`、`queueLength:0`、`limits.maxInputChars:40000`。

| 现象 | 含义 | 处理 |
| --- | --- | --- |
| `loggedIn:false` | 未登录 | 回第 7 章去 Chrome 登录 |
| `busy:true` / `queueLength>0` | 上一条还没结束 | 桥是**串行单飞**，等它说完再试 |
| 连接被拒 | 桥没起来 | `node src/app.js` |

> `/health` 与 `/v1/health` 是唯一**免鉴权**的两个路径，其余全部要 Bearer token。

**第 2 层：鉴权通了**

```bash
TOK=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(".data/bridge-info.json","utf8")).token)')
curl http://127.0.0.1:8757/v1/models -H "Authorization: Bearer $TOK"
```

期望：`{"object":"list","data":[{"id":"deepseek-chat",…},{"id":"deepseek-reasoner",…}]}`。

`401 invalid bearer token` ⇒ 你拿的是旧 token。**桥每次启动都会重写 `.data/bridge-info.json`**，永远以最新一份为准。

**第 3 层：真实补全一次**

```bash
curl -N http://127.0.0.1:8757/v1/chat/completions \
  -H "Authorization: Bearer $TOK" -H 'content-type: application/json' \
  -d '{"model":"deepseek-chat","stream":true,"messages":[{"role":"user","content":"一个字：好"}]}'
```

期望：一串 SSE 帧，末帧 `data: [DONE]`。`deepseek-chat` 只出正文；`deepseek-reasoner` 先滚 `reasoning_content`（思维链）再出正文。

**进阶验收（带页面侧旁证）**：

```bash
node tools/verify.mjs "用中文写一句关于春天的话" --model=deepseek-reasoner
```

- 令牌解析顺序：环境变量 `DS_BRIDGE_TOKEN`（或 `TOK` / `T`）→ `.data/bridge-info.json`；
- 判定 `PASS(detail=exact)` = 桥侧答案与页面侧独立抓取的响应逐字一致；
- 报告里 `dom` 常为 0 字，这是 DeepSeek SPA 不 hydrate 本桥创建的会话导致的环境事实，**不据此判失败**。

三层都过，说明「桥 ↔ 网页端」链路通了，剩下纯粹是 DSH 侧配置。

### 8.3 验收标准（本仓实测结论）

| 检查 | 期望 |
| --- | --- |
| `/health` | `loggedIn:true busy:false`，`limits.maxInputChars=40000` |
| deepseek-chat | 有正文、无思维链 |
| deepseek-reasoner | `reasoning_content` 思维链先行（chunk 数常多于正文）、正文随后 |
| 超限输入 | 非流式 413 `input_too_large`；流式 `error` 帧 + `[DONE]` |
| 窗口 | CDP 实测 `windowState:minimized`，日常请求不抢焦点 |
| 页面侧 | `.ds-virtual-list-items` 在自动化环境恒空属**已知事实**，判定以 SSE 为准 |

### 8.4 本地 HTTP 桥兼容接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 状态/队列长度/页面 URL（无需鉴权） |
| GET | `/v1/models` | 模型列表 |
| POST | `/v1/chat/completions` | OpenAI 兼容，`stream` 可选；思维链走 `reasoning_content` |
| POST | `/newchat` | 强制新开会话 |
| POST | `/capture` | 抓下一次页面请求的 SSE 原文（调试用，结果在 `ds-bridge.log`） |
| POST | `/login` | 把桥持有的 Chrome 窗口前置并导航到 `chat.deepseek.com`（未登录时站点自带登录弹窗）。**插件在首次调用检测到 `loggedIn=false` 时会自动调用它**（60s 去重），无需人工翻窗口 |

---

## 9. 防封策略清单

按"重要性"排序，每条都是**行为**而非传输层：

| # | 策略 | 落点 |
| --- | --- | --- |
| 1 | 串行队列，同一时刻只有一个生成任务 | `src/queue.js` |
| 2 | 请求间隔随机化 2.2~6.5s | `src/runtime.js` `CFG.minDelay/maxDelay` |
| 3 | 真实 Chrome 栈 + 真实 profile（TLS/JA3 指纹天然一致） | `src/engine.js` 启动参数 |
| 4 | 登录态/token 轮转/PoW 全部由页面自己完成 | `src/inject.js` 不碰协议 |
| 5 | CDP 只绑 `127.0.0.1`、专用调试端口（不要复用日常 9222） | 启动参数 |
| 6 | 独立 profile 目录，不污染日常浏览器 | `.data/profile` |
| 7 | `append` 会话模式：只发最后一条用户消息，历史留在页面侧 | `DS_BRIDGE_MODE` |
| 8 | 单次输入守平台上限，宁多轮不硬塞 | 双口径校验 |
| 9 | 学习通道的请求头脱敏（authorization/cookie/token/pow 不入库） | `src/inject.js` |
| 10 | 后台最小化（不抢焦点、不打断真人使用习惯） | `DS_BRIDGE_WINDOW` |
| 11 | 账号不共享：一个 profile 一个号；频率高时主动加 `maxDelay` | 运维纪律 |

**明确做不到的**：本方案不能对抗"账号已被标记"或"IP 已被风控"的情况——
那种只能换号/换网。桥只保证"看起来就是真人"。

---

## 10. 会话路由与输入上限

### 10.1 会话路由（默认 append 模式）

`conversationKey = sha256(首条用户消息)`：同一个 DSH 对话多轮下来 key 不变 → **永不重发历史**：

| 场景 | 实际下发（v0.2.2 起） |
| --- | --- |
| 冷启动（key 变/新桥） | 先点“开启新对话”，发 **【系统指令】（若有）+ 末条用户消息** |
| 续接（key 不变） | 只发 **末条用户消息**；系统指令变了才追加 `【系统指令更新】` 增量 |

上下文由网页端会话承载（与真人开新聊天的行为一致）；`chat_session_id` / `parent_message_id` 由页面返回，桥只透传维护。
键只取**首条真实用户消息**：DSH 内置注入消息一律先剔除再哈希（0.2.3），否则每轮快照都会把会话键顶漂。
系统指令刻意不进 key：DSH 的 runtime-context/time-context 每轮都变，进键会让“续接”失效、每轮全量重发
（v0.2.1 实测：16 万字历史折叠把输入顶到单次上限 4 万字，报 input-too-large）。

> 落到日常：**会话别无限滚长**，需要长聊就开新对话——这是最容易踩的「单次输入超限」来源，
> 详见上方「⚠️ 使用提醒」第 2 条。

兜底：`DS_BRIDGE_MODE=serialize` 改成“每次整段历史折叠成一条 prompt”（仅限小会话/排障）。

> DSH 内置的三个插件（runtime-context 会话快照 / time-context 时间戳 / model-selection 换模型提示）
> 会在每条请求尾部追加 user 消息，它们由桥与插件两侧的同名过滤函数统一剔除，**不上网页端**。
> 判定规则、落地位置与自检方法见第 17 章。

### 10.2 输入上限（网页版单次输入限制）

网页端**单次输入**约 4 万字 ≈ 5.2 万 token（官方口径，随负载动态浮动），远超部分入口的"整段上下文"窗口。
桥做双口径校验（`DS_BRIDGE_MAX_INPUT_CHARS`=40000 字 / `DS_BRIDGE_MAX_INPUT_TOKENS`=52000，按 1 字 ≈ 1/1.3 token 折算）：

- 插件侧（dsh-plugin）**先本地算长度**，超限直接抛错，不占队列、不唤醒网页会话；
- 桥侧（runtime）再兜底一遍，超限不进浏览器；
- 返回：非流式 `413` + `{"error":{"type":"input_too_large",...}}`；流式（响应头已发出）
  发一条 `{"error":{"type":"input_too_large",...}}` SSE 帧后正常收 `[DONE]`；
- 错误信息带**实测值**（本次 X 字 ≈ Y token），便于决定压缩还是拆分。

超限时的正确处理是压缩 prompt 或拆成多轮发——多轮上下文由网页端自己记忆，不必一次塞满。

**系统指令预算（0.2.4 起，超限的头号来源）**

DSH 会把一大坨系统指令塞进 `messages[0]`（含运行环境快照、工具清单——本机实测 **239,601 字**，
其中约 23 万字是 `run_code` 工具清单，而网页版模型**根本用不了本地工具**）。它和末条用户消息**一起**
计入上面的 4 万字口径，所以「什么都没干就超限」几乎都是它造成的。

桥对系统指令单独设预算，默认 **16,000 字**，超了就**保留头部 70% + 尾部 30%**（中间截断并留一行可读标记，
说明原文多少字、为什么截断），而不是整条丢弃或整条顶爆：

- 环境变量 `DS_BRIDGE_SYS_MAX_CHARS`（默认 `16000`）：调预算；
- `DS_BRIDGE_SYS_HEAD_RATIO`（默认 `0.7`）：头/尾分配比例；
- `DS_BRIDGE_SYS=0`：完全不带系统指令（极端省字数的兜底，一般不推荐）。

因为守卫只计「系统指令 + 末条用户消息」，**久远历史不计入口径**（由网页端会话承载），
所以日常长聊只受末条长度约束；真正会一次顶爆的是末条本身就超 4 万字——拆成多轮即可。

> 高发原因见上方「⚠️ 使用提醒」第 2、3 条：长会话不开新对话、DSH 里挂了记忆类插件——
> 两者都表现为「单次输入超过上限」。

---

## 11. 后台运行（Chrome 转后台）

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

---

## 12. 接入 DeepSeek Harness（DSH）

DSH 只是**消费方**：它要的从来只是一个 OpenAI 兼容端点，而"发请求的那一方"必须留在真实浏览器引擎里——
登录态、Cookie、token 轮转、PoW/hashcash 挑战、TLS 指纹全部由页面自身完成。接入分两条路线。

### 12.0 两条路线怎么选

| | 方式一：DSH Host 插件 | 方式二：DSH 通用 Provider 手填 |
| --- | --- | --- |
| provider id | `deepseek-web` | `deepseek-web`（**两条路线同一个 id，别同时开**） |
| 谁拉起桥 | 插件 `autostart+spawn`，打开 DSH 即就绪 | 你自己 `node src/app.js` 并保持活着 |
| 注册方式 | `ctx.llm.registerAdapter(['deepseek-web'], adapter)` | DSH 自己的 `openai-completions` 客户端打桥 |
| 配置存放位置 | 插件的 `cordis.patch.yml` → `config` 段 | DSH profile 的 `cordis.patch.yml` providers 段 |
| 链路形态 | 桥 SSE → 插件转成 `StreamChunk`（reasoning/text/usage/finish） | 桥 SSE → OpenAI Chat Completions 流 |
| 适合谁 | 想打开 DSH 就用、不想碰配置文件 | 不想让插件改 profile、想多套 DSH 共用一份 provider 定义、或桥跨机部署 |
| 卸载/回收 | 卸载插件即回收桥 | 退出时自己 `taskkill` 收尾 |

**防封能力两条路线没有差别**——差别只在工程边界：谁管进程、谁管 profile、配置存在哪里。
防封的主因是行为（速率、并发、IP、账号共享），不是传输层，所以第 9 章的红线对两条路线同样适用。

---

### 12.1 方式一：DSH Host 插件（推荐，零配置即用）

#### 它是什么

一个零 npm 依赖的 DSH 插件。开启后它会：

1. 检查 `127.0.0.1:8757` 是否已有桥在跑；没有就用 **Node 运行时**自动拉起本仓库的
   Node 桥（`node src/app.js`，进程树里没有 Electron）。
2. 通过 `ctx.llm.registerAdapter(['deepseek-web'], adapter)` 注册两个模型，DSH 侧用 `reasoning-delta` 分流渲染：

| 模型 | 行为 |
| --- | --- |
| `deepseek-chat` | 普通对话 |
| `deepseek-reasoner` | 自动打开页面上的「深度思考」，思维链经 `reasoning_content` 透出 |

3. DSH 每次调用都被翻译成 OpenAI 风格请求 POST 到本地桥，桥把页面 SSE 增量转回
   DSH 的 `StreamChunk`（reasoning-delta → text-delta → finish）。

> 真正向 deepseek.com 发请求的始终是真实浏览器引擎里的页面代码：
> 登录态、token 轮转、PoW/hashcash 挑战、TLS 指纹都由页面自身完成。
> 本插件与桥都不复刻协议——这是"不易封号"的核心。

#### 安装（在 DSH 的插件管理里操作）

1. 安装来源选**本地目录 bundle**，路径填 `<克隆目录>/dsh-plugin`（也可以填软链后的绝对路径）。
2. 安装会要求你在 GUI 侧确认——这一步写 profile 的 `cordis.patch.yml`，属于写操作，**GUI 确认不是可选项**。
3. 装完在插件列表里看到 `@local/deepseek-web-bridge`（`include:deepseek-web-bridge` / `enabled=true`）。
4. `cordis.patch.yml` 里随之多出一条 `insert`，`config` 段就是本插件的全部可配置项：

```yaml
insert:
  - id: deepseek-web-bridge
    name: '@local/deepseek-web-bridge'
    inject: [llm]
    config:
      port: 8757
      token: deepseek-web-bridge-local
      autostart: true
      spawn: true
      window: minimized
      maxInputChars: 40000
```

> 那是 DSH 内部配置的示意字段；本仓实际字段见 `dsh-plugin/cordis.patch.yml`。
> 依赖：本仓库根目录需已执行 `npm install`（提供 `node_modules/electron`）。

#### 配置项

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `port` | `8757` | 桥监听端口，必须与桥自身 `DS_BRIDGE_PORT` 一致 |
| `token` | `deepseek-web-bridge-local` | 调用桥的 Bearer token；与桥不一致会 401 |
| `autostart` | `true` | DSH 启动时确认/拉起桥 |
| `spawn` | `true` | 桥不在时由插件拉起 |
| `window` | `minimized` | Chrome 窗口形态：`normal` / `minimized` / `offscreen` / `headless` |
| `maxInputChars` | `40000` | 单次输入上限（字，网页版口径约 4 万字） |

> 第一次登录、过人机验证需要可见窗口，用 `normal` 或 `minimized`；`headless` 适合无桌面环境。
> 插件读 token 的口径是「现读 `.data/bridge-info.json`，读不到才用静态配置值兜底」
> （`dsh-plugin/index.js:363-364`），所以外部重启桥换了 token 也不会 401。

#### 运行

打开 DSH 即可。插件 `apply()` 时 ping `127.0.0.1:8757`，没桥就按**仓库根**拉起——profile 路径按仓库根锚定，
从别的 cwd 启动会漂移成两套 profile、登录态互不相通（`src/engine.js` 的注释写明过这个坑）。

- 日志：根目录 `ds-bridge.log`；
- 改 `dsh-plugin/index.js`：**重启 DSH**，或在插件管理里关一次再开（等价重新 `apply`，桥与 Chrome 不会被杀）；
- 改 `src/inject.js`：**必须整起 Chrome**，或改 `src/inject.js:18` 的 `DS_INJECT_VERSION` 强制重注。

托盘与快捷键：启动 DSH → 托盘出现桥图标 → `Ctrl+Shift+D` 唤出窗口登录网页版 DeepSeek。
速率被人为压到拟人节奏（串行 + 2.2–6.5s 随机间隔），长回答首字节可能要等几秒，**这是刻意为之**。

#### 验收（三条）

```bash
# ① 桥活着且已登录
curl http://127.0.0.1:8757/health            # loggedIn:true busy:false

# ② 插件契约没瘸
node tests/plugin-selftest.mjs                 # 纯函数单测：不启桥、不联网
node tools/plugin-iter-test.mjs                # 离线重放 tools/sse-capture.txt 走 iterChatEvents

# ③ 在 DSH 会话里发一句「你好」
```

② 两个都是**离线**自测：它们证明插件的消息规整化、token 估算、SSE 解析正确，
不证明桥通；桥通由①和 `tools/verify.mjs` 证明。

**GUI 模型选择器里没有 provider** 的诊断顺序：

1. 先看 `/health`；桥没起就别谈 GUI。
2. 桥正常但列表空 ⇒ 插件某契约方法抛异常，`buildModelCatalog` 会把**整组** provider 扔进 `failures`，
   GUI 只显示一条警告（最具有误导性）。逐项对照 `LlmAdapter` 契约：
   `name` / `providerInfo` / `listModels` / `providerRetryPolicy` / `resolveModel` / `prepareCall` / `stream` / `iterChatEvents`。
   缺 `resolveModel` / `prepareCall` 是 TypeError 进 failures 的典型。
3. `normalizeModelInfo` 强校验 `resolved.id === model`，不能用表首模型兜底；每个模型要有静态元数据（`contextWindow: 128000`）。
4. 都查完还是不行：看 `logs/dsh-plugin.log` 里的 `apply() begin: dir=…` 那一行，确认 DSH 实际加载的是哪份插件目录（软链指向的是不是你以为的那份）。

---

### 12.2 方式二：DSH 通用 Provider 手填

**前提：桥必须你自己先拉起并保持活着（第 7 章），DSH 不会替你养它。**

#### GUI 步骤（照做）

1. 打开 **设置 → 模型**。
2. 找到「**添加模型提供商**」入口。卡片默认停在「**第三方模型提供商**」标签（那是 DSH 自带目录里的服务商，
   如 `anthropic`、`openai`、`moonshotai`、`zai`）——自建端点要切到「**自定义模型 API**」标签。
3. 填表：

| 字段 | 填什么 |
| --- | --- |
| Provider ID | `deepseek-web`（**小写**；永久，请求/会话/凭据都引用它，改名＝删了重建） |
| 显示名称 | 随意，如 `DeepSeek 网页版` |
| 基础 URL | `http://127.0.0.1:8757/v1` |
| API 协议 | **OpenAI Chat Completions**（落盘 `openai-completions`） |
| 凭据 | 桥的 token：`deepseek-web-bridge-local`（或 `.data/bridge-info.json` 里的当前值） |
| 模型 | `deepseek-chat`、`deepseek-reasoner` 各一条 |

4. 模型可以在「**模型目录**」里点「**获取可用模型**」让 DSH 自己去打 `GET /v1/models` 拉列表勾选；
   拉不到就**手填上面两个 ID**，效果完全一样（DSH 只把 ID 记下来，列表没有服务端权威）。
5. 保存。**不需要重启 DSH**——模型变更下次请求生效。
6. **设为默认模型**：模型页选中 `deepseek-web` → `deepseek-reasoner`（或 `deepseek-chat`）。
   「选择模型」这个动作同时把它设为**新会话的默认值**；不设，新会话仍走你原来的模型。

> Base URL 末尾的 `/v1` 不能省：桥的路径挂在 `/v1/models`、`v1/chat/completions`，
> 而 OpenAI 兼容客户端会把 `baseURL` 当根去拼 `chat/completions`。
> **一个 provider 只能用一种协议**；网页版桥是 Chat Completions 格式，所以选它。
> 想同时挂 Responses 协议要另建一个 provider。

#### 等价配置写法（`cordis.patch.yml`）

GUI 保存的实质就是往 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 里写这么一段。手写同样有效，
改完同样**下次请求生效、无需重启**：

```yaml
- insert:
    - id: llm-pi-ai
      config:
        providers:
          deepseek-web:
            apiKeyEnv: DS_BRIDGE_TOKEN            # 留空走环境变量；要固定就把 token 写进 apiKey
            api: openai-completions
            baseURL: http://127.0.0.1:8757/v1
            models:
              - id: deepseek-chat
                name: DeepSeek 网页版 · 通用
              - id: deepseek-reasoner
                name: DeepSeek 网页版 · 深度思考
```

要点：

- `$DSH_HOME` 通常是 `<用户主目录>/.dsh`；**DSH Web GUI 与 Desktop 用的 profile 不是同一个**——
  `dsh web` 起来的是 `profiles/web`，桌面端是 `profiles/desktop`。在哪端用就改哪端的 `cordis.patch.yml`。
- 不确定当前 profile：点设置页顶部的「**打开配置文件**」，它打开的就是正在生效的那一份。
- `apiKeyEnv` 指向一个环境变量名；也可以直接写 `apiKey: <token>`（DSH 会把凭据收进 `$DSH_HOME/.credentials.yaml`，设置里只留引用）。
- Cordis 配置覆盖是**替换整条 `config`**，不是深合并：改这段时把同一 provider 的其他字段一起带上，别只改一个键。
- 可用 `defaultInput: [text]`、`input: [text, image]` 描述模型输入模态；本桥**只支持文本**，别开 image。

#### 验收

GUI 层：开会话 → 模型选择器选 `deepseek-reasoner` → 发一句 `你好`。
期望：状态先进「思考中」（思维链在独立折叠区，不进正文），再出正文。

CLI 层（桥侧，独立于 GUI）：第 8.2 节的三层自检。

两层都过 = 跑通了。若 CLI 过、GUI 不过，问题 100% 在 DSH 侧配置（见下面的失败处理表）。

#### 常见失败与处理

| 现象 | 真实原因 | 处理 |
| --- | --- | --- |
| 401 / invalid bearer token | GUI 里填的 token 与桥当前 `.data/bridge-info.json` 不一致（桥重启会重写） | 两边对齐；或改用 `apiKeyEnv` + 固定 `DS_BRIDGE_TOKEN` |
| 连接拒绝 / 超时 | 桥没起来；**方式二不会自动拉起桥** | 先 `node src/app.js` |
| 模型选择器里没有这个 provider | `cordis.patch.yml` 缩进/结构被改坏，或 provider id 填错 | 用「打开配置文件」对照；id 必须小写 |
| 一请求就 `input_too_large` / 413 | DSH 把系统指令+历史都送进 `messages`，网页版单次约 4 万字在拦 | 用新对话开始、别装记忆类插件、超大末条拆开发；若错误里写着「系统指令超长已截断」而仍然超限，调 `DS_BRIDGE_SYS_MAX_CHARS`（默认 16000）或直接 `DS_BRIDGE_SYS=0`（详见 10.2 节） |
| 流式下收到一个 `error` 帧后 `[DONE]` | 同上，流式路径用 error 帧代替 413 | 同上 |
| 一切正常但网页端弹人机验证 | DeepSeek 风控 | 去桥的 Chrome 窗口人工过；`POST /login` 可把窗口拉前台 |
| 思维链和正文混一起 | 模型选错（`deepseek-chat` 没有思维链）或协议选错 | 用 `deepseek-reasoner` + `openai-completions` |
| 会话卡住不动 | 桥 busy，上一条没结束 | 串行单飞，等；必要时按第 15 章重启桥 |

#### 收尾

方式二下 DSH 不会替你收桥。退出时先结束 DSH 会话，再 `taskkill /F <桥 PID>`
（`netstat -ano | findstr 127.0.0.1:8757` 反查 PID）——**只杀 node 桥进程，别 kill 整个任务树**，
那会连带杀掉 Chrome，登录态要重来。

---

### 12.3 两个报错的真实含义（别再归错因）

**`LLM provider "deepseek-web" is not allowed for this Session`**
不是「模型没在 GUI 勾选启用」。这句话只由 `@deepseek-ai/dsh-tool-subagent` 抛出
（`src/model-selection.ts:146` / `src/list-models.ts:90`），是**给子代理指定 provider/model 时的授权检查**：
policy 为空时只允许「父 agent 当前生效的 provider/model」。
要放开就在 Host 的 model-selection 设置里放行该路由；主对话选模型不经过这道检查。

**`page-not-ready`**
是桥的口径：未登录，或上一条请求还没结束。去 `/health` 看 `loggedIn` / `busy` 两个字段就能分辨。

---

### 12.4 两条路线共用的运维红线

- **串行 + 随机间隔**：桥单实例、单飞。不要多请求源并发打。
- **端口只绑本机**：`8757` / `9229` 都不要暴露到局域网。
- **profile 即身份**：删一次就得重新登录、指纹也变；换 `DS_BRIDGE_UA` 同理，改完重新登录。
- **DSH 内置注入不透传**：`runtime-context` / `time-context` / `model-selection` 三段由桥与插件同口径剔除
  （`INJECTED_KINDS`，`DS_BRIDGE_DROP_CTX=0` 可整体关闭，一般不要关）。
- **能力边界**：纯文本、无 function calling / MCP / 图片输入、不能读写本地文件——与 DS 网页版完全一致。
- **封号风险自负**：优先非主力小号，别多账号共用同一 profile / IP。

---

## 13. 配置项全表

按优先级从高到低排；全部可经 `.env`（`config()` 自动加载）或环境变量提供。

### 13.1 桥侧环境变量

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `DS_BRIDGE_WINDOW` | `minimized` | 引擎 | Chrome 窗口形态：`normal/minimized/offscreen/headless` |
| `DS_BRIDGE_PROFILE` | `<仓库>/.data/profile` | 引擎 | Chrome 调试 profile 目录；**留空即按仓库根锚定** |
| `DS_BRIDGE_CDP_PORT` | `9229` | 引擎 | CDP 端口，只绑回环 |
| `DS_BRIDGE_BROWSER` | 自动发现 | 引擎 | 显式指定浏览器可执行文件（路径含空格无需引号，直接写完整路径） |
| `DS_BRIDGE_PORT` | `8757` | 桥 | 本地 HTTP 桥端口 |
| `DS_BRIDGE_TOKEN` | 随机 18 字节 | 桥 | 本地 Bearer；写死便于插件复用；落盘 `.data/bridge-info.json`。**插件每次请求现读落盘值（0.2.1 起），随机 token 下也能自动跟随** |
| `DS_BRIDGE_URL` | `https://chat.deepseek.com/` | 桥 | 目标站点 |
| `DS_BRIDGE_MODE` | `append` | 桥 | 会话路由：`append`（永不重发历史：冷启动=系统指令+末条，续接=末条，推荐）/ `serialize`（整段折叠，仅限小会话） |
| `DS_BRIDGE_MAX_INPUT_CHARS` | `40000` | 桥 | 单次输入上限（字） |
| `DS_BRIDGE_MAX_INPUT_TOKENS` | `52000` | 桥 | 单次输入上限（token，按 1 字≈1/1.3 token 折算） |
| `DS_BRIDGE_MIN_DELAY` | `2200` | 桥 | 请求前随机间隔下限（ms） |
| `DS_BRIDGE_MAX_DELAY` | `6500` | 桥 | 请求前随机间隔上限（ms） |
| `DS_BRIDGE_MAX_QUEUE` | `200` | 桥 | 串行队列上限 |
| `DS_BRIDGE_FIRST_BYTE` | `120000` | 桥 | 首字节超时 |
| `DS_BRIDGE_TASK_TIMEOUT` | `900000` | 桥 | 单任务超时 |
| `DS_BRIDGE_MODEL` | `deepseek-chat` | 桥 | 未显式指定模型时的默认值 |
| `DS_BRIDGE_STRICT_LOGOUTS` | `true` | 桥 | 更严的登出判定（更难误判为掉登录） |
| `DS_BRIDGE_DUMP_RAW` | 关 | 排障 | 落盘每个会话的 raw SSE（含 URL/STATUS/REQBODY 头）：`gens/<序号>.txt` |
| `DS_BRIDGE_DEBUG` | `0` | 排障 | 打印 SSE 帧解析过程 |
| `DS_BRIDGE_DROP_CTX` | `1` | 排障 | `0`=关闭 DSH 内置注入过滤（把 runtime-context/time-context/model-selection 也发去网页端，仅供排障对照） |

> 注：`DS_BRIDGE_DUMP_RAW` 生成的 `gens/` 是敏感材料（含你的会话原文），
> **默认进 `.gitignore`，不要提交、不要随仓库分发**。

### 13.2 系统指令预算

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DS_BRIDGE_SYS_MAX_CHARS` | `16000` | 系统指令预算（字）：超出则头 70% + 尾 30% 截断并留可读标记 |
| `DS_BRIDGE_SYS_HEAD_RATIO` | `0.7` | 头/尾分配比例；须在 (0,1) 内，否则回落 0.7 |
| `DS_BRIDGE_SYS` | `1` | 置 `0` 则完全不带系统指令（极端省字数的兜底） |

### 13.3 DSH 侧配置

| 键 | 位置 | 默认 | 说明 |
| --- | --- | --- | --- |
| `port` | 插件 `config` | `8757` | 桥监听端口，须与 `DS_BRIDGE_PORT` 一致 |
| `token` | 插件 `config` | `deepseek-web-bridge-local` | Bearer 令牌；**优先现读 `.data/bridge-info.json`**，读不到才用此静态值 |
| `autostart` | 插件 `config` | `true` | DSH 启动时确认/拉起桥 |
| `spawn` | 插件 `config` | `true` | 桥不在时由插件拉起 |
| `window` | 插件 `config` | `minimized` | Chrome 窗口形态 |
| `maxInputChars` | 插件 `config` | `40000` | 单次输入上限（字） |
| `baseURL` | DSH provider | `http://127.0.0.1:8757/v1` | 方式二；末尾 `/v1` 不能省 |
| `api` | DSH provider | `openai-completions` | 方式二；一个 provider 只能一种协议 |

---

## 14. 验收与调试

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

---

## 15. 故障排查手册

### 15.1 症状 → 原因 → 处理

| 症状 | 90% 原因 | 处理 |
| --- | --- | --- |
| DSH 模型选择器里没有 provider | 插件 `resolveModel`/`prepareCall` 抛异常（整组被吞） | 重启 DSH；失败时逐项查 `LlmAdapter` 契约（见 12.1 节） |
| HTTP 401 invalid bearer token | 桥随机 token 与插件静态 token 不一致；0.2.1 前插件只在加载时读一次，旧值缓存到 DSH 退出 | 0.2.1 起插件每次请求现读 `.data/bridge-info.json`，外部重启桥即可自愈；旧版插件需重启 DSH |
| 响应只有 "OK" | 用了 genStart 抢先返回 | 别在 `/login` 阶段用 genStart；看 `/health` |
| 思维链为空 | 站点没开思考，或 `reasoning_content` 键没识别 | 确认模型走 `deepseek-reasoner`（自动开 THINK） |
| 页面有回复但桥没收到 | 响应被别的 handler 消费 | 看 `.data/output/raw`；读 gens dump 按 mtime |
| 桥重启后又 403 | profile 没带过去 | 用 `tools/start-bridge.mjs`，只杀 node 不整起 Chrome |
| 虚拟列表查不到回复 | DSH SPA 只 hydrate 自己开的会话 | **已知事实**，判定以桥 SSE/dump 为准 |
| verify 报 probe-empty | 探针装晚了（页面在装之前已建连）或 IIFE 直写失败 | 用数组 join 分段安装；装完再发请求 |
| 超长输入报错 input-too-large | 网页版单次上限约 4 万字在拦；**守卫只计系统指令+末条消息**（0.2.2 起，久远历史不上传也不计数） | 大末条=拆分/摘要；历史长=正常，页面会话承载不计数；仍报错=末条本身就超，拆成多轮；`serialize` 模式才会整段顶爆，改回 `append` |
| 报错“桥未运行” | 方式二手填 provider 时桥没起；或插件 `spawn:false` | 到仓库根手动 `node src/app.js`；Node ≥ 18 即可，不需要 electron |
| 改了插件代码不生效 | DSH 内存里还是旧插件逻辑 | 重启 DSH，或插件管理里关一次再开（等价重新 apply） |
| 端口占用 | 8757/9229 被别的进程占 | 改插件 `port` 并同步桥的 `DS_BRIDGE_PORT` |

### 15.2 版本/生命周期三条硬规矩

1. **改 `inject.js` 里的版本号 ⇒ 必须整起 Chrome**：桥的重启复用判定就是比这个版本号；
2. **杀桥只杀 node 进程**（netstat 反查 8757 占用者，或 `tools/start-bridge.mjs`）——
   `job_kill`/后台 job 会连带树杀 Chrome，**登录态和当前会话全没**（踩过两次）；
3. **`gens/` 按 mtime 读**：reqCounter 每次桥启动从 1 重排，同编号 dump 会被覆盖（踩过一次）。

### 15.3 定位三板斧

```bash
tail -50 logs/bridge-run-*.log   # 桥自己说了什么
node tools/start-bridge.mjs       # 反查 8757 占用，只该有 node
ls -t gens | head -5             # 最近一次失败请求的现场 dump
```

> 排障产物统一放 `logs/`、dump 放 `gens/`，**复盘后清理**——里面有你账号的会话原文。

### 15.4 常见问题（运维红线）

- **重启桥：只杀 node 进程，不要 `job_kill` 整个任务**。`job_kill` 会连 Chrome 一起树杀，
  登录态还在但会话/注入全丢，而且要重新人工打开页面。
  正确做法：`netstat -ano | findstr 127.0.0.1:8757 | findstr LISTENING` 取 PID，只 kill node。
- **改了 `src/inject.js`：必须整起 Chrome**（旧注入不会热替换）；改 `src/inject.js:18` 的
  `DS_INJECT_VERSION` 并重启桥会强制重新注入（版本守卫 `window.__dsInjected === DS_INJECT_VERSION`，见 `src/inject.js:19`）。
- **`gens/` dump 会被跨运行覆盖**：文件名是 reqId，桥每次运行计数从 1 重排。
  想看某次 completion 原文，按 **mtime** 找最新文件，别按名字。
- **返回 `page-not-ready`**：没登录，或上一次生成还没结束（队列只允许一条在飞）。
- **上下文没超限却失败 / 生成中断**：先怀疑 DeepSeek 的人机验证（滑块 / 验证码）。去桥拉起的那个
  Chrome 窗口人工过验即可（未登录或待验证时插件会自动调 `POST /login` 把窗口拉到前台），
  过完重试，不用改任何配置。详见上方「⚠️ 使用提醒」第 5 条。
- **想彻底重建指纹**：删掉调试 profile 目录重来，或换 `DS_BRIDGE_UA`。
- **登录态记忆**：profile 固定为 `<仓库>/.data/profile`（`DS_BRIDGE_PROFILE` 可覆盖）。
  Chrome 退出（含优雅关闭）会把 Cookie 写回该目录，重起桥/重起 DSH 都在原 profile 里找登录态。
  想迁移旧登录态：先关掉桥对应的 Chrome，再把旧 profile 目录整份覆盖到 `.data/profile`。
  注意 **node 进程要 `taskkill /F`**（node 不吃 WM_CLOSE，graceful taskkill 会报
  "can only be terminated forcefully"）；Chrome 则可以优雅关闭。
- **"网页端未登录"报错时页面会自动弹**：这是插件的 `assertReady` 调了桥的 `POST /login`，
  60s 内不重复弹。看到报错后去 Chrome 窗口登录，重试即可。
- **想看真实请求/日志**：根目录 `ds-bridge.log`；页面 DevTools 在桥的 Chrome 窗口里直接开。

---

## 16. 已知边界与风险声明

- **DOM 不是可靠的验收 oracle**：DeepSeek 的 SPA store 只 hydrate 自己 UI 新建/打开的会话，
  本桥经页面 fetch 旁路创建的会话，消息虚拟列表恒空（`.ds-virtual-list-visible-items`
  内 kids=0、textLen=0），即便 URL 已在会话页、visibilityState 已 override。因此 `verify.mjs`
  的 DOM 层只记录信息，判负一律以"桥侧 vs 页面侧原文"为准。
- 网页端 SSE 的字段形状是按“宽匹配”解析的（`parseEvent` 会遍历 JSON 找 content/reasoning），
  如果 DeepSeek 改版导致取不到文本，用 `/capture` 抓一次原文，按实际字段在
  `src/adapter.js` 的 `TEXT_KEYS/WALK_KEYS` 里补一个键即可。
- “深度思考”开关靠 DOM 文案匹配（`深度思考` / `R1`），改版时同理在
  `src/inject.js` 的对应正则里加词。
- **服务端变更**：DeepSeek 网页端随时可改协议/字段；本方案只 patch 抓包，字段大变就得跟改
  `src/adapter.js`/`src/inject.js`（帧语法已在第 5 章 Step6 列全，未知帧按 data+v 跳过不炸）。
- **登录态过期**：cookie/localStorage 松紧由站点定；掉了就重新 `POST /login`（窗口会自动恢复）。
- **仍然是你的账号在发言**：不要在 DSH 里挂并发/无限重试刷额度；串行+随机间隔已是上限。
- **服务条款**：本方案是自用工具示例，不鼓励规避站点限制；任何滥用后果自负。
- **不要提交敏感物**：`.data/`、`gens/`、`.env`、日志、profile，默认已被 `.gitignore` 拦下。
- **插件侧估算 usage**：网页端不回报 token 计数，插件按 ~4 字符/token 估算，仅供界面显示。

---

## 17. DSH 内置注入过滤（0.2.3 起）

> 本节是纯技术细节，日常使用不需要读。它解释桥为什么要把 DSH 自己追加的三种消息挡在门外。

DSH 的 provider 契约只透传 `role`+`content`（`dsh-plugin/index.js` 的 `normalizeMessage`），
但请求里其实夹带三个内置插件追加的 user 消息。它们的形状见 [会话路由](#10-会话路由)。
若不拦，网页端会收到把「会话快照」当用户提问的 prompt；更糟的是 `conversationKey` 一旦把它们算进去，
append 模式的会话定位每轮都漂移——这正是 v0.2.1 那次 input-too-large 的同类根因。

### 17.1 判定规则（双通道）

1. **`source.kind` 命中**：`runtime-context`/`time-context`/`model-selection`（DSH 未透传 kind 时走下一条）；
2. **文本特征兜底**（仅 user 角色）：
   - 前缀 `<system-reminder>\nThe following information describes your current session`
   - 前缀 `<system-reminder>\nCurrent runtime context: none.`
   - 前缀匹配 `/^Time sampled while preparing turn \d+, step \d+: /` 且含 `Elapsed since the preceding `
   - 含 `[model changed: assistant turns above this point were generated by `

判定刻意收紧：`Time sampled…` 必须**同时**带 `Elapsed since the preceding` 才算，
避免误杀真的在讨论这句话的用户提问（自检里有对应反样本）。

### 17.2 落地位置

| 位置 | 作用 |
| --- | --- |
| `src/adapter.js` `serializeConversation` | 整段折叠路径先剔除注入 |
| `src/adapter.js` `lastUserText`/`appendPrompt` | 末条提问回退到上一条真实 user |
| `src/adapter.js` `conversationKey` | 键只看首条真实 user 消息，跨注入稳定 |
| `src/runtime.js` `handleChat` | 日志 `ctx injections dropped N`（>0 说明本拦到了） |
| `dsh-plugin/index.js` `checkInputSize` | 输入上限只算真实内容，注入不误触 413 |

### 17.3 开关与自检

- 关过滤（排障对照）：`DS_BRIDGE_DROP_CTX=0`，桥与插件两侧同时生效；
- 自检：`node tools/check-injection.mjs`，`npm run check` 已内含。

#### live 实测（2026-12-02，v0.2.3 桥在线）

构造一个「带全套三类注入」的请求打真桥（真实登录态 Chrome，非流式）：

```text
messages = system(本系统指令测试串：ZQ-SYS-MARK-2026)
         + user(请原样输出你刚才收到的那段文字里的最后一句……)
         + user(Time sampled while preparing turn 22, step 213: …)      ← time-context 注入
         + user(<system-reminder>\nCurrent runtime context: none.…</system-reminder>) ← runtime-context 注入
         + user([model changed: … continues with deepseek-reasoner])     ← model-selection 注入
```

三条证据互相咬合：

1. **桥日志**：`2026-12-02T12:37:11.010Z ctx injections dropped 3` —— 三条注入在 `handleChat` 入口即被剔除；
2. **真实出站请求体**（`gens/18.txt` 的 REQBODY，`DS_BRIDGE_DUMP_RAW` 抓到的就是这一段）：

   ```json
   {"chat_session_id":"7868ecaa-…","parent_message_id":null,"model_type":"default",
    "prompt":"【系统指令】\n本系统指令测试串：ZQ-SYS-MARK-2026\n\n请原样输出你刚才收到的那段文字里的最后一句（不要评论、不要解释、不要加引号）。"}
   ```

   系统指令在、真实提问在且是**最后一段**；三个注入关键字（`<system-reminder>`/`Time sampled`/`Elapsed since the preceding`/`[model changed:`）在整个 dump 里**一个都搜不到**；
3. **网页端回复**：原样复述了那句真实提问（它确实只收到了这段文本）。

于是「DSH 上下文注入不会住进网页版会话」由**日志计数 + 出站报文 + 模型复述**三重闭环证实。

### 17.4 溯源：三个注入器在 DSH 源码里的位置

（相对 DSH 安装包解包后的 `dsh/` 根；调研结论归档于此，升级 DSH 时按路径复核）

| 注入器 | 定义 | 落点 | 有配置开关吗 |
| --- | --- | --- | --- |
| runtime-context | `node_modules/@deepseek-ai/dsh-agent-loop/src/runtime-context.ts`（`SOURCE='runtime-context'`） | `dsh-agent-loop/src/agent.ts:455` re-project → `agent.ts:468-482` 首 attempt 写 session | **无**（loop 内置，非插件行） |
| time-context | `node_modules/@deepseek-ai/dsh-time-context/src/index.ts`（`export const name='time-context'`） | `agent/pre-step` `{prepend:true}`，append 后写 session；节流 `refreshIntervalMs` 默认 600000 | 仅 preset 行 `disabled: true`（整 preset 生效，不按 provider 区分） |
| model-selection | `node_modules/@deepseek-ai/dsh-agent/src/model-selection.ts`（`installModelSelection`） | `agent/pre-step` `{prepend:true}`；仅路由真变化时注入一次 | **无**（`dsh-api-session-controller/src/agent.ts:264/270` 硬编码安装） |

三点关键结论（决定了本方案的形态）：

1. **DSH 没有「provider id == X 就跳过注入」的机制**：`EntryOptions` 只有 `id/name/config/group/disabled/inject`，
   没有 onlyIf/条件字段；配置层 disable 一律全局/按 preset。所以「只用网页版时别注入」只能**在发送侧过滤**。
2. **provider 收到的 messages 是 session 历史重放**（`agent.ts:733` `session.deriveMessages()` 整体 deepFreeze），
   不是当轮 preStep 的新注入——**过滤必须每个请求都做**，一次性的 hook 拦不住后续轮次。
   消息被 freeze，只能构造副本、不能原地改（本桥的 `stripInjectedMessages` 返回新数组）。
3. `source.kind` 是稳的判定锚点（`runtime-context`/`time-context`/`model-selection`，form 为 `snapshot`/`notice`）；
   系统提示是 `role:'system'`/`kind==='system-prompt'`、工具表变更是 `kind==='tool-registry'`——
   **按 kind 精确区分，别误伤**。文本兜底只用于兼容更老的 session 历史（kind 丢失时）。

> 另一条路（未采用）：改 profile 的 `cordis.patch.yml` 重写 preset 的 `config.plugins`、
> 给 time-context 行加 `disabled: true`——但 `config` 是整体替换（漏行丢功能）、
> 且对所有用该 preset 的会话生效、也管不了 runtime-context/model-selection。

---

## 18. 安全、贡献、打包发布与工具

### 18.1 安全说明

本仓库是「自用示例工具」，不是对外提供的服务。已知风险与注意点：

1. **全程是你的账号在发言**：所有请求都以你已登录 DeepSeek 网页版的 Cookie 身份发出，
   DSH 里的每一次对话都会作为你自己的提问出现在网页版历史里。
   不要在上面讨论你认为会被封号的内容；不要多开并发/无限重试。
2. **本地端口绑定回环**：`8757` 与 `9229` 都只绑 `127.0.0.1`。
   不要把它改成 `0.0.0.0`、不要写到公网，也不要给端口加代理转发；
   否则等于把「无需二次认证就能用你 DeepSeek 账号提问」的能力暴露给局域网。
3. **落盘物敏感**：`.data/`（profile）、`gens/`（raw SSE，含完整你与模型的对话）、
   `.env`、`*.log`、以及打包目录 `dist/` 都可能含 token / 会话原文 / 账号信息，
   不要进 git、不要随插件包分发、不要贴到 issue。
4. **token 泄漏面**：`DS_BRIDGE_TOKEN` 是唯一的本地使用权凭证；
   写死时（插件默认方式）它只在本机，但也不要把 `.data/bridge-info.json` 或 `.env` 贴出来。

**漏洞上报**：如果发现本仓库代码的安全问题，请**私下**通过注册邮箱联系，而不要提 public issue：

- 邮件地址：见 GitHub 个人主页（[github.com/lsgxeva](https://github.com/lsgxeva)）；
- 回应时限：正常情况下 **7 天内**回信；
- 涉及版本与修复：会尽量给一份修复版（patch 或新 tag）并在此致谢。
  请注意：**会话/账号相关的问题归 DeepSeek 官方管**，请直接找官方，本仓库无能为力。

### 18.2 行为准则

请在提交 issue / PR / 讨论前读一遍 [Contributor Covenant](https://www.contributor-covenant.org/) v2.1 的中文版。
一句话版：**对新手友善，对观点不对人**。本仓库体量很小，靠的是彼此省时间。

### 18.3 贡献流程

环境与测试（全程离线）：

```bash
npm install          # 生产仓库无外部依赖，仅用来装 devDependencies?
npm test             # 34 个断言：帧解析 / adapter / conversationKey / 插件 Adapter 等
npm run check        # inject.js 自检（16 个样本，见第 17 章）
node src/app.js      # 手动起桥
```

（注：仓库零运行时依赖，`npm install` 主要装 devDependencies；`npm run doctor` 是纯本地体检，不发请求。）

提交几个硬约束：

- 提交信息统一 Conventional Commits：`type(scope): 摘要`，例：`fix(bridge): 修正换行聚合把空格吃掉的问题`；
- **改了 `src/inject.js` 的版本 ⇒ 必须整起 Chrome 再复核**（见生命周期三条硬规矩，15.2 节）；
- 改协议层（帧解析/字段）⇒ 跑 `npm test` + `npm run check`，并在 PR 里贴一份输出；
- **不要提交** `.data/`、`gens/`、`logs/`、`dist/`、`.env` 或 `tools/archive/`（已在 `.gitignore`）；
- 协议结构若有变动，同步更新**两处**：本 README 的附录 A 与第 5 章 Step6 的帧语法表。

### 18.4 发布与分发

发布产物只经 `npm run release:pack` 生成（打 `dist/deepseek-web-bridge-<版本>.zip`），
流程见下方工具表里的 `pack-release.mjs`；三道闸一条都别省：

1. **白名单**：只有 `INCLUDE` 列出的 26 项（目录会展开）会进包，实测 25 个文件，多一个都不行；
2. **机器残留扫描**：打包前把过渡补丁/临时产物（`.merge/`、`history/`、`.tmp*`、`*.bak*`、`*.orig*`、`*.rej*`）筛掉；
3. **机器路径脱敏**：扫描打包文件里是否出现 `你`、用户名目录、反斜杠绝对路径等机器专属痕迹。

**给别人用 / 装到别的机器**：三步——

```bash
unzip dist/deepseek-web-bridge-<版本>.zip
cd deepseek-web-bridge-<版本>
node src/app.js      # Node ≥ 18，依赖已内置，无需 npm install
```

然后把插件目录软链到你自己的 DSH：`~/.dsh/profiles/web/node_modules/@local/` 下。
注意 `node_modules` 是**按 profile（web/desktop）复用**的，装错了改回来即可——
不像 `dsh-agent-loop` 那种全局包，桥与浏览器关联的是当前 profile。

**分发纪律**：给别人用只发 `dist/` 那个 zip；不要发整个工作副本
（会把 `.data/profile`、`.env`、`gens/` 一起送出去）。给别人同时给三句：

1. **JWT token 会过期**，过期后要重新登录网页版；
2. 会话的记忆一直保留，需要清就删 profile 目录；
3. `--remote-debugging-port=9229` 只在本机回环，不要在公用机上裸奔。

### 18.5 随仓库分发的维护工具

打包工具本身有 `INCLUDE`/`EXCLUDE` 白名单，产物只含下列文件。**排障与分析脚本不进包**，随仓库原样分发：

| 脚本 | 作用 | 还在维护吗 |
| --- | --- | --- |
| `tools/pack-release.mjs` | 打 zip：白名单过滤 + 自写 zip 写入器（deflate + 中央目录，条目一律正斜杠）+ 机器路径巡检 | 是 |
| `tools/verify.mjs` | 端到端校验：桥侧 SSE + 页面侧 wire = scroll-hot spot | 是 |
| `tools/check-injection.mjs` | `DS_BRIDGE_DROP_CTX` 过滤的 16 个正/反样本 | 是 |
| `tools/dbg-frames.mjs` | completion SSE 帧结构转储 + SSE 历史回放（`FILE=<file>`） | 是 |
| `tools/start-bridge.mjs` | 起桥**只杀占用 8757 的 node 进程**（连带杀 Chrome 会掉登录态） | 是 |
| `scripts/*` | 诊断与导入脚本集合 | 杂项 |

`tools/archive/` 只存过程产物，**不维护、不入 npm 包**；想看某个版本怎么改出来的，去 git log 翻。

### 18.6 版本升级守则

每次发版必返工三处，漏一处必出包事故（踩过）：

1. 本 README 里所有提示当前版本号的地方（徽章、版本表、脚注）；
2. `tools/pack-release.mjs` 的 `INCLUDE`（新增文件必须手动进白名单，否则静默漏发）；
3. `npm run release:pack` 会自动清空 `dist/` 再重建，不用手动删旧包。

---

## 附录 A：一次真实流式会话的 SSE 帧样本（gens/99.txt，节选）

```text
event: ready
data: {"notification":{}}

event: update_session
data: {"v":{"chat_session_id":"38b06a29-...","parent_message_id":null}}

event: update_chat_status
data: {"v":true}

data: {"p":"response/fragments/-1/content","o":"APPEND","v":"一"}
data: {"v":"吹"}                       # 隐式增量，沿用上面的 p
event: title
data: {"v":"冬天的湖水"}
event: close
```

解析要点：第一帧 `v` 是**整包对象**（拿 `chat_session_id`/`message_id`）；
后续增量必须**合并到 `p` 指向的槽位**上，直接拼 `v` 会把标题和系统提示也拼进正文。
`tools/dbg-frames.mjs` 打印的就是上面这套帧结构。

## 附录 B：一图流（文字版）

```text
DSH(选 deepseek-chat) → dsh-plugin/index.js → http 127.0.0.1:8757
  → src/server.js 串行队列+随机间隔 → inject.js 的页面 fetch
    → chat.deepseek.com（PoW/token 全在页面完成）
  ← SSE: delta/reasoning_content → StreamChunk(reasoning-delta|text-delta)
  ← Chrome 全程 minimized，不抢焦点，你没感觉到它，但它的确是"本人"在浏览
```

> 祝用得稳。有问题带 `logs/` + `gens/` 同编号 dump 定位，比任何描述都快。

