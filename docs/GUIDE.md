# 从零构建「Chrome 内核反向代理 DeepSeek 网页版」完整指南

> 目标：用**真实浏览器引擎**反代 `chat.deepseek.com`，让 DeepSeek Harness（DSH）
> 像调用普通 OpenAI 兼容 provider 一样调用网页版模型——
> **不封装成对外 API、不用 Node 直连、认证/token 轮转/PoW/TLS 指纹全部由页面自身完成**，
> 这是"最稳定且最不容易封号"的形态。
>
> 本文按"为什么 → 架构 → 怎么从零做出来 → 怎么打包发 GitHub → 别人拿去就能用"的顺序写，
> 每一步都可以在另一台干净电脑上照抄复现。

---

## 目录

1. [为什么这么做（设计动机与红线）](#1-为什么这么做设计动机与红线)
2. [总体架构](#2-总体架构)
3. [为什么不是这几种"看起来更简单"的做法](#3-为什么不是这几种看起来更简单的做法)
4. [环境准备与依赖策略](#4-环境准备与依赖策略)
5. [从零搭建：十二步详录](#5-从零搭建十二步详录)
6. [运行、登录与验收](#6-运行登录与验收)
7. [防封策略清单](#7-防封策略清单)
8. [配置项全表](#8-配置项全表)
9. [DSH 插件接入](#9-dsh-插件接入)
10. [打包与发布到 GitHub](#10-打包与发布到-github)
11. [故障排查手册](#11-故障排查手册)
12. [已知边界与风险声明](#12-已知边界与风险声明)
13. [DSH 内置注入过滤（0.2.3）](#13-dsh-内置注入过滤023)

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
所以本地还要做：串行队列 + 随机间隔（见第 7 章）。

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

不要在代码里写死 `D:\\xxx\\chrome.exe`。`src/engine.js` 的 `findBrowser()` 顺序：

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
   （同版本重复注入无害；**改版本号后必须整起 Chrome**，原因见第 11 章）；
2. **patch window.fetch**：同源 + `/api/` 的响应 `resp.body.tee()`，页面一份、桥一份；
3. **patch XMLHttpRequest**：DeepSeek 复用同一 XHR 实例连发（回答流后紧接标题生成流），
   必须用**属性式** `onprogress/onload/onloadend` 并在每次 `send` 时重置
   `__dsReqId/__dsPending/__dsLastLen`，否则回答尾部会混入标题文本；
4. **SSE 中继**：`text/event-stream` 响应的原始帧按 `reqId` 存进只增不删的 `rawStore`，
   桥侧按游标增量拉取（`up('ds:gen-raw')` 直路不可靠，见第 11 章）。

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

DSH 内置三个插件的上下文注入（runtime-context 快照、time-context 时间戳、model-selection 换模型提示）
由 `src/adapter.js` 的 `stripInjectedMessages` 统一剔除——它们只对 DSH 有意义，网页会话不认，
且会把 `lastUserText`/`conversationKey` 带偏（0.2.3 起，详见本节末「注入过滤」）。

#### 注入过滤：DSH 内置上下文不上网页端（0.2.3）

DSH 有三个内置插件，每条请求都会往 `messages` 尾部**追加 user 消息**（解包 DSH 安装包后实证）：

| 插件 | 追加的消息形状 |
| --- | --- |
| `dsh-agent-loop`（runtime-context） | `<system-reminder>\nThe following information describes your current session…`（含「已清空」形态 `<system-reminder>\nCurrent runtime context: none.`） |
| `@deepseek-ai/dsh-time-context` | `Time sampled while preparing turn N, step M: …` + `Elapsed since the preceding step context:` |
| `dsh-agent`（model-selection） | `[model changed: assistant turns above this point were generated by X; the session continues with Y]` |

网页版会话不认这些快照；把它们发上去只会有三个坏处：

1. `lastUserText` 会把「注入提醒」当成用户最后的问题发去网页端；
2. `conversationKey` 若纳入它们，「续接」永远失效、每轮重发全量历史（v0.2.1 踩过的坑）；
3. 挤占 `maxInputChars` 口径（插件侧 fail-fast 会误判超长）。

于是 `src/adapter.js` 与 `dsh-plugin/index.js` 各自内置同一套 `isInjectedContext`/`stripInjectedMessages`
（自包含、不跨目录依赖）：先按 `message.source.kind` 命中（`runtime-context`/`time-context`/`model-selection`），
丢失 kind 时按文本特征兜底。`serializeConversation`/`lastUserText`/`conversationKey`/插件 `checkInputSize`
全部改用过滤后的视图；`handleChat` 会在日志打 `ctx injections dropped N`。
排障时可设 `DS_BRIDGE_DROP_CTX=0` 整体关掉过滤。

自检：`node tools/check-injection.mjs`（16 个形状样本 + key 稳定性 + 末条回退；`npm run check` 内含）。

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

## 6. 运行、登录与验收

### 6.1 手动跑桥（不装插件也能用）

```bash
npm start                 # = node src/app.js
```

等待日志出现 `window mode minimized applied` 与 `reusing/launching browser`。

### 6.2 三种调法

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

### 6.3 验收标准（本仓实测结论）

| 检查 | 期望 |
| --- | --- |
| `/health` | `loggedIn:true busy:false`，`limits.maxInputChars=40000` |
| deepseek-chat | 有正文、无思维链 |
| deepseek-reasoner | `reasoning_content` 思维链先行（chunk 数常多于正文）、正文随后 |
| 超限输入 | 非流式 413 `input_too_large`；流式 `error` 帧 + `[DONE]` |
| 窗口 | CDP 实测 `windowState:minimized`，日常请求不抢焦点 |
| 页面侧 | `.ds-virtual-list-items` 在自动化环境恒空属**已知事实**，判定以 SSE 为准 |

---

## 7. 防封策略清单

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

## 8. 配置项全表

按优先级从高到低排；全部可经 `.env`（`config()` 自动加载）或环境变量提供。

| 变量/键 | 默认 | 作用域 | 说明 |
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
| `DS_BRIDGE_STRICT_LOGOUTS` | `true` | 桥 | 更严的登出判定（更难误判为掉登录） |
| `DS_BRIDGE_DUMP_RAW` | `1` | 排障 | 落盘每个会话的 raw SSE（含 URL/STATUS/REQBODY 头）：`gens/<序号>.txt` |
| `DS_BRIDGE_DEBUG` | `0` | 排障 | 打印 SSE 帧解析过程 |
| `DS_BRIDGE_DROP_CTX` | `1` | 排障 | `0`=关闭 DSH 内置注入过滤（把 runtime-context/time-context/model-selection 也发去网页端，仅供排障对照） |

> 注：`DS_BRIDGE_DUMP_RAW` 生成的 `gens/` 是敏感材料（含你的会话原文），
> **默认进 `.gitignore`，不要提交、不要随仓库分发**。

---

## 9. DSH 插件接入

### 9.1 安装（最省事路径，零配置）

DSH 有一个"Host 插件"机制：把插件的**目录路径**写进
`<DSH-profile>/.dsh/cordis.patch.yml` 的 `insert` 段即可，无需 npm 安装：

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

（那是 DSH 内部配置的示意字段；本仓实际字段见 `dsh-plugin/cordis.patch.yml`。）

### 9.2 插件做什么（dsh-plugin/index.js，零依赖 ESM）

| 阶段 | 动作 |
| --- | --- |
| `apply(ctx, config)` | 保存配置；`autostart` 时启动时桥不在就跑 |
| 启动桥 | `spawn` 一个 **Node 运行时**跑 `bridgeCandidates`（DSH 自带 resources runtime/bin/node → 本机 node.exe），env 删 `ELECTRON_RUN_AS_NODE` |
| 注册 provider | 实现 `LlmAdapter` 契约：`name`/`providerInfo`/`listModels`/`providerRetryPolicy`/`resolveModel`/`prepareCall`/`iterChatEvents` |
| 鉴权 | 显式 token 优先；否则读桥落盘的 `.data/bridge-info.json` 兜底 |
| 出/入参 | `GenerateOptions` → OpenAI 风格请求；桥 SSE → `StreamChunk`（reasoning/text/usage/finish） |

**必须实现的 LlmAdapter 方法（缺一个，整组 provider 从模型目录消失）**：

```text
name, providerInfo, providerRetryPolicy, listModels,      # 基础
resolveModel(provider, model, signal), prepareCall(...),  # 关键！缺 = 目录构建器抛异常吞分组
stream / iterChatEvents                                    # 消费入口
```

真实教训（DSH 的模型目录构建器 `buildModelCatalog` 会逐个 try/catch：
只要 `resolveModelInfoFor` 第一步 `adapter.resolveModel(...)` 抛 TypeError，
**整组 provider 进 failures、GUI 只剩一条警告**——后台/CLI 却照常可用，极具误导性）。
另外 `normalizeModelInfo` 强校验 `resolved.id === model`，**不能拿表首模型兜底**；
给每个模型静态元数据（contextWindow: 128000 等）即可。

### 9.3 更新代码后

改 `dsh-plugin/index.js` 后 **DSH 必须重启**（或插件管理里关开一次）才加载新代码；
桥不需要动（token/端口已落盘）。这是排查"DSH 没反应"的第一嫌疑点。

---

### 9.4 现网验收实录（v0.2.0：四层全链路 PASS）

发布前在本机对着**活桥 + 已装插件**做了全链路实测，四层证据如下，别人复刻时可逐条对照：

1. **桥层**：`curl http://127.0.0.1:8757/health` 返回
   `{"ok":true,"port":8757,"loggedIn":true,"busy":false,"queueLength":0,"pendingRelays":0,"defaultModel":"deepseek-chat","limits":{"maxInputChars":40000,"maxInputTokens":52000}}`
   ——登录态有效、队列空、平台口径上限自动读取（4 万字≈5.2 万 token）。
2. **DSH 宿主层**：`plugin_manager` 插件清单里存在
   `include:deepseek-web-bridge | @local/deepseek-web-bridge | enabled=true | fiberPhase=active`
   ——插件已被运行时加载并激活。安装形态是 pnpm 的 `file:` 软链：
   `C:\Users\<你>\.dsh\profiles\desktop\node_modules\@local\deepseek-web-bridge` 是指向本仓 `dsh-plugin/` 的符号链接，所以**改源码 = 改运行态**（重启 DSH 生效）。
3. **真实补全层**（适配器 → 活桥 → DeepSeek 页面，一条命令）：
   `node tools/plugin-iter-test.mjs`，实测输出：
   `events=208 done=true`
   `reasoningChars=262 textChars=15`
   `TEXT "冬日的湖水清冽如镜，薄冰轻覆。"`
   `estimateTokens(400)= 100 models= deepseek-chat,deepseek-reasoner`
   `PLUGIN-ITER-PASS`
   ——思考链与正文都拿到了，两个模型都在目录里。
4. **干净克隆层**：`git archive v0.2.0` 解到空目录后 `npm test` ALL PASS（34 项断言）、`npm run check` 全过、`node scripts/doctor.mjs` 全 OK（含 Chrome 注册表自发现）。

**唯一需要你在 GUI 点的一下**：Settings → Models 里把 `deepseek-web` provider 的模型勾选启用。
不启用时会话级授权会直接拒绝，报错原文：`LLM provider "deepseek-web" is not allowed for this Session`。
这是整条链路上唯一无法由脚本代办的步骤——前三层本仓库已全部自动验收通过。

## 10. 打包与发布到 GitHub

### 10.1 打包前自检

```bash
npm run doctor       # Node>=18、浏览器可发现、端口空闲
npm test             # 12 项：插件契约 / SSE 解析 / adapter 边界
npm run release:pack # 产出 dist/deepseek-web-bridge-<version>.zip
```

`release:pack` 自带三道闸：

1. **白名单**：只把跑得起来的 27 个文件装进 zip（src 全量 + dsh-plugin 关键件 + README + LICENSE + utils + doctor + 测试/工具），
   `.data`/`logs`/`gens`/`node_modules`/`.git`/`.env`/`*.log`/`bridge.pid` 全部排除；
2. **机器残留扫描**：出现盘符绝对路径、`C:\\Users\\...`、本机用户名、`app.asar` 任一即拒绝打包——**别人拿去零本机路径**；
3. zip 清单二次核验。

### 10.2 发 GitHub（别人任何电脑都能用）

```bash
# 在仓库根目录
git init
git add -A
git commit -m "feat: Chrome 内核反向代理 DeepSeek 网页版 v0.2.0"
git branch -M main
git remote add origin https://github.com/<你的用户名>/deepseek-web-bridge.git
git push -u origin main

git tag v0.2.0 && git push origin v0.2.0   # 版本 tag 便于 DSH 侧锁定
```

`package.json` 里的 `repository.url` 已留占位 `git+https://github.com/<你的 GitHub 用户名>/deepseek-web-bridge.git`，
push 前记得换成真实地址（顺手替换 `LICENSE` 的版权行也行）。

### 10.3 别人拿到后的三步（README 已写同样内容）

```bash
git clone https://github.com/<用户名>/deepseek-web-bridge.git && cd deepseek-web-bridge
npm run doctor
npm start          # 窗口最小化起来、Chrome 独立 profile 已装
```

跨平台适配点全在自发现里：Chrome 走注册表/固定位置/PATH（Windows/macOS/Linux 全覆盖）；
Node 走 DSH 自带 runtime/系统安装/PATH；profile、token、日志按仓库根 `__dirname` 锚定，
没有一处硬编码机器路径。

### 10.4 建议的分发纪律

- **不要把 `.data/`、`gens/` 提交上去**（`.gitignore` 已默认拦）；
- release 页面除 zip 外，把 "三步上手" 直接贴进去；
- 以后每改一版 `inject.js`，记得递增版本号并知会使用者"需重新拉起 Chrome"（见 11 章）。

---

## 11. 故障排查手册

### 11.1 症状 → 原因 → 处理

| 症状 | 90% 原因 | 处理 |
| --- | --- | --- |
| DSH 模型选择器里没有 provider | 插件 resumeModel/prepareCall 抛异常（整组被吞） | 重启 DSH；失败时逐项查 LlmAdapter 契约 |
| HTTP 401 invalid bearer token | 桥随机 token 与插件静态 token 不一致；0.2.1 前插件只在加载时读一次，旧值缓存到 DSH 退出 | 0.2.1 起插件每次请求现读 `.data/bridge-info.json`，外部重启桥即可自愈；旧版插件需重启 DSH |
| 响应只有 "OK" | 用了 genStart 抢先返回 | 别在 /login 阶段用 genStart；看 /health |
| 思维链为空 | 站点没开思考，或 reasoning_content 键没识别 | 确认模型走 deepseek-reasoner（自动开 THINK） |
| 页面有回复但桥没收到 | 响应被别的 handler 消费 | 看 .data/output/raw；读 gens dump 按 mtime |
| 桥重启后又 403 | profile 没带过去 | 用 tools/start-bridge.mjs，只杀 node 不整起 Chrome |
| 虚拟列表查不到回复 | DSH SPA 只 hydrate 自己开的会话 | **已知事实**，判定以桥 SSE/dump 为准 |
| verify 报 probe-empty | 探针装晚了（页面在装之前已建连）或 IIFE 直写失败 | 用数组 join 分段安装；装完再发请求 |
| 超长输入报错 input-too-large | 网页版单次上限约 4 万字在拦；**守卫只计系统指令+末条消息**（0.2.2 起，久远历史不上传也不计数） | 大末条=拆分/摘要；历史长=正常，页面会话承载不计数；仍报错=末条本身就超，拆成多轮；serialize 模式才会整段顶爆，改回 append |

### 11.2 版本/生命周期三条硬规矩

1. **改 inject.js 里的版本号 ⇒ 必须整起 Chrome**：桥的重启复用判定就是比这个版本号；
2. **杀桥只杀 node 进程**（netstat 反查 8757 占用者，或 `tools/start-bridge.mjs`）——
   `job_kill`/后台 job 会连带树杀 Chrome，**登录态和当前会话全没**（踩过两次）；
3. **gens/ 按 mtime 读**：reqCounter 每次桥启动从 1 重排，同编号 dump 会被覆盖（踩过一次）。

### 11.3 定位三板斧

```bash
tail -50 logs/bridge-run-*.log
node tools/probe.mjs            # 9229 直连页面状态
```

> 排障产物统一放 `logs/`、dump 放 `gens/`，**复盘后清理**——里面有你账号的会话原文。

---

## 12. 已知边界与风险声明

- **服务端变更**：DeepSeek 网页端随时可改协议/字段；本方案只 patch 抓包，字段大变就得跟改
  `src/adapter.js`/`src/inject.js`（帧语法已在第 5 章 Step6 列全，未知帧按 data+v 跳过不炸）。
- **登录态过期**：cookie/localStorage 松紧由站点定；掉了就重新 POST /login（窗口会自动恢复）。
- **仍然是你的账号在发言**：不要在 DSH 里挂并发/无限重试刷额度；串行+随机间隔已是上限。
- **服务条款**：本方案是自用工具示例，不鼓励规避站点限制；任何滥用后果自负。
- **不要提交敏感物**：`.data/`、`gens/`、`.env`、日志、profile，默认已被 `.gitignore` 拦下。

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

## 附录 B：一图流（文字版）

```text
DSH(选 deepseek-chat) → dsh-plugin/index.js → http 127.0.0.1:8757
  → src/server.js 串行队列+随机间隔 → inject.js 的页面 fetch
    → chat.deepseek.com（PoW/token 全在页面完成）
  ← SSE: delta/reasoning_content → StreamChunk(reasoning-delta|text-delta)
  ← Chrome 全程 minimized，不抢焦点，你没感觉到它，但它的确是"本人"在浏览
```

> 祝用得稳。有问题带 `logs/` + `gens/` 同编号 dump 定位，比任何描述都快。

---

## 13. DSH 内置注入过滤（0.2.3）

### 13.1 为什么必须有这一步

DSH 的 provider 契约只透传 `role`+`content`（`dsh-plugin/index.js` 的 `normalizeMessage`），
但请求里其实夹带三个内置插件追加的 user 消息。它们的形状见 [Step 8](#step-8会话路由append-模式)。
若不拦，网页端会收到把「会话快照」当用户提问的 prompt；更糟的是 `conversationKey` 一旦把它们算进去，
append 模式的会话定位每轮都漂移——这正是 v0.2.1 那次 input-too-large 的同类根因。

### 13.2 判定规则（双通道）

1. **`source.kind` 命中**：`runtime-context`/`time-context`/`model-selection`（DSH 未透传 kind 时走下一条）；
2. **文本特征兜底**（仅 user 角色）：
   - 前缀 `<system-reminder>\nThe following information describes your current session`
   - 前缀 `<system-reminder>\nCurrent runtime context: none.`
   - 前缀匹配 `/^Time sampled while preparing turn \d+, step \d+: /` 且含 `Elapsed since the preceding `
   - 含 `[model changed: assistant turns above this point were generated by `

判定刻意收紧：`Time sampled…` 必须**同时**带 `Elapsed since the preceding` 才算，
避免误杀真的在讨论这句话的用户提问（自检里有对应反样本）。

### 13.3 落地位置

| 位置 | 作用 |
| --- | --- |
| `src/adapter.js` `serializeConversation` | 整段折叠路径先剔除注入 |
| `src/adapter.js` `lastUserText`/`appendPrompt` | 末条提问回退到上一条真实 user |
| `src/adapter.js` `conversationKey` | 键只看首条真实 user 消息，跨注入稳定 |
| `src/runtime.js` `handleChat` | 日志 `ctx injections dropped N`（>0 说明本拦到了） |
| `dsh-plugin/index.js` `checkInputSize` | 输入上限只算真实内容，注入不误触 413 |

### 13.4 开关与自检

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

### 13.5 溯源：三个注入器在 DSH 源码里的位置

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
> 换来的是「时间块整体消失」，不如发送侧过滤干净。
