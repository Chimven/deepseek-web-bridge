# @local/deepseek-web-bridge

DeepSeek Harness（DSH）Host 插件：把 `deepseek-web` 这个 provider 接入 DSH 的模型路由，
让 DSH 直接选用 **chat.deepseek.com 网页版模型**，无需任何 API Key。

## 它是什么

一个零 npm 依赖的 DSH 插件。开启后它会：

1. 检查 `127.0.0.1:8757` 是否已有桥在跑；没有就用 **Node 运行时**自动拉起本仓库的
   Node 桥（`node src/app.js`，进程树里没有 Electron）。
2. 通过 `ctx.llm.registerAdapter(['deepseek-web'], adapter)` 注册两个模型：
   - `deepseek-chat` — 网页版通用模型
   - `deepseek-reasoner` — 网页版“深度思考”（R1）
3. DSH 每次调用都被翻译成 OpenAI 风格请求 POST 到本地桥，桥把页面 SSE 增量转回
   DSH 的 `StreamChunk`（reasoning-delta → text-delta → finish）。

> 真正向 deepseek.com 发请求的始终是真实浏览器引擎里的页面代码：
> 登录态、token 轮转、PoW/hashcash 挑战、TLS 指纹都由页面自身完成。
> 本插件与桥都不复刻协议——这是“不易封号”的核心。

## 安装（在 DSH 的插件管理里操作）

插件安装是写操作，会改 DSH profile 的 `package.json`（`dsh.profile.bundles`）并激活补丁，
所以需要你在 GUI 侧确认。安装来源选**本地目录 bundle**，路径填：

```
<克隆目录>/dsh-plugin
```

安装后 profile 的 `dsh.profile.bundles` 会加入 `@local/deepseek-web-bridge`，
`cordis.patch.yml` 把下面这条 insert 进插件发现列表并启用它（DSH 装载时执行）：

```yaml
- id: '@local/deepseek-web-bridge'
  name: '@local/deepseek-web-bridge'
  inject: [llm]
  config:
    port: 8757
    token: deepseek-web-bridge-local
    autostart: true
    spawn: true
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `port` | `8757` | 本地桥监听端口（只绑 127.0.0.1） |
| `token` | `deepseek-web-bridge-local` | 桥的 Bearer 令牌。**优先取桥每次落盘的随机 token**（每次请求现读 `<仓库>/.data/bridge-info.json`，桥外部换了 token 也自动跟随）；只有读不到落盘文件时才回退到本静态值，所以和随机 token 的独立桥也能配。0.2.1 起修复了“静态 token 优先导致 401 invalid bearer token”的问题 |
| `autostart` | `true` | 桥未运行时自动拉起 |
| `spawn` | `true` | 是否允许本插件 spawn 桥进程；置 `false` 则只复用已在跑的桥 |
| `window` | `minimized` | Chrome 窗口形态：`normal\|minimized\|offscreen\|headless`。`minimized` 下桥把窗口最小化，**不抢焦点**；headless 无窗口但更容易被站点风控识别，不建议 |
| `maxInputChars` | `40000` | 单次输入上限（字）：DeepSeek 网页版单次约 4 万字 ≈ 5.2 万 token（动态调整）。超限直接可读报错，不消耗网页会话。口径=**实际下发内容**：系统指令+末条用户消息（久远历史由网页端会话承载，不计入，0.2.2 起；DSH 内置注入 runtime-context/time-context/model-selection 同样不计入，0.2.3 起） |

## 首次使用

1. 安装插件后 DSH 会自动用 Node 拉起桥；桥会打开/接管一个专用调试 profile 的
   真 Chrome，并注入页面。
2. 第一次要登录网页版 DeepSeek：在那个 Chrome 窗口里像平时一样登录
   （登录态持久化在调试 profile 目录里，之后无需再登录）。
3. 在 DSH 的模型选择器里选 `deepseek-chat`（网页版通用）或 `deepseek-reasoner`（深度思考）。

## 登录态（记住登录）

- **profile 固定在仓库根 `.data/profile`**（`src/engine.js` 按仓库根锚定，
  插件 spawn 桥时也固定 `cwd=仓库根`）。无论桥是 DSH 拉起还是手动 `node src/app.js` 起，
  用的都是同一个 Chrome profile，**登录只需一次**，Cookie 随 Chrome 退出写回磁盘。
- **选错 provider 也不会丢登录**：历史上 profile 按 `process.cwd()` 推导，DSH 环境下
  （cwd=DSH profile 目录）和仓库根手动启动会各用一个 profile，登录态互不相通——
  已于 2026-12-02 修复，旧 profile 里的登录态需人工迁移（关掉桥的 Chrome 后把旧目录
  整份覆盖到 `.data/profile`）。
- **想换台机器/搬 profile**：复制整个 `.data/profile` 目录即可（`DS_BRIDGE_PROFILE`
  可指向别处）。

## 选中 provider 自动跳登录

- 插件在每次调用前 `assertReady` 会读桥的 `/health`；若 `loggedIn=false`，
  **自动 POST 桥的 `/login`**（把桥的 Chrome 窗口前置并导航到 `chat.deepseek.com/`，
  60s 内去重不重复弹），随后抛出带指引的错误。看到报错后去 Chrome 窗口登录，重试即可。
- 手动触发同理：`curl -X POST -H "Authorization: Bearer <token>" http://127.0.0.1:8757/login`。

## 行为与限制

- **串行 + 随机间隔**：桥内队列保证一次只有一个请求在飞，请求间隔 2.2–6.5s 随机，
  连续失败自动重试并新开会话。防封主因是行为（速率/并发/账号共享），不是传输层。
- **会话映射**：同一 DSH 对话的首条消息+系统指令哈希决定网页端会话键；
  键相同=追加模式只发最后一条（走页面自带历史），键不同=新开会话整段重发。
- **usage 为估算值**：网页端不回报 token 计数，插件按 ~4 字符/token 估算，仅供界面显示。
- **思考链已透出**：桥把网页端 THINK 片段聚成 OpenAI `reasoning_content` 字段随流返回，
  插件转成 DSH 的 `reasoning-delta`（index=0），正文走 `text-delta`（index=1）。
- **工具调用不支持**：网页版没有 tools 概念，插件不声明 tool-call 能力。
- **DSH 内置注入不透传**（0.2.3）：runtime-context/time-context/model-selection 三个内置插件追加的
  user 消息在这里就被 `stripInjectedMessages` 剔除，不计入输入上限、也不会出现在发往桥的请求里
  （桥侧同口径再过滤一次）。
- 卸载/禁用插件或关闭 DSH 时，桥进程会被优雅 kill；若你手动跑过独立桥，
  它会因单实例锁被复用而非双开。**重启桥只杀 node 进程，别把整个任务树 kill 掉**
  （会连带杀掉 Chrome，登录态会话要重来）。杀 node 要用 `taskkill /F <pid>`——
  node 不吃优雅关闭信号，不带 `/F` 会 TerminationError。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 报错“桥未运行” | 到仓库根目录手动 `node src/app.js`；Node ≥ 18 即可，不需要 electron |
| 报错“网页端未登录” | 此时 Chrome 窗口应已被自动唤起；在里面登录 chat.deepseek.com 后重试 |
| 改了插件代码不生效 | 重启 DSH，或在插件管理里把 `@local/deepseek-web-bridge` 关一次再开（等价重新 apply） |
| 401 invalid bearer token | 独立桥与本插件 token 不一致：统一填 `.data/bridge-info.json` 的 token（该文件由桥每次启动写入） |
| 端口占用 | 改本插件配置 `port`，并同步桥的 `DS_BRIDGE_PORT` |
| 想看真实请求/日志 | 根目录 `ds-bridge.log`；页面 DevTools 在桥的 Chrome 窗口里直接开 |
| 想端到端验收 | 根目录 `PORT=8757 T=<token> node tools/verify.mjs "<提示词>" --model=deepseek-reasoner`，判定 `PASS(detail=exact)` 即“桥侧答案 == 页面侧原文”（令牌环境变量名是 `T`，不是 `TOKEN`） |