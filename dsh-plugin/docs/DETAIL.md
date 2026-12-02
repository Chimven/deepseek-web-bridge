# Detail — DeepSeek 网页版反代桥插件

## 功能

- 在 DSH 中注册 provider 路由 `deepseek-web`，提供模型：
  - `deepseek-chat`：chat.deepseek.com 网页会话直连（DeepSeek-V3 系列）
  - `deepseek-reasoner`：网页端"深度思考"会话（R1 系列）
- DSH 侧调用 → OpenAI 风格请求 → 本地桥（127.0.0.1:8757）→ 页面 DOM 驱动发送
  → 页面 fetch 被 patch 后 tee 一份 SSE 回主进程 → 重组 → 回传 DSH 的 StreamChunk。
- 桥 App 生命周期由插件托管：DSH 启动即就绪、卸载即回收。

## 安装

1. 在 DSH 插件管理安装本 bundle（目录 `dsh-plugin/`，含 `cordis.patch.yml`）。
2. 安装即写入 discovered yaml 并启用；无需手动改配置文件。
3. 依赖：本仓库根目录需已执行 `npm install`（提供 `node_modules/electron`）。

## 使用

- 启动 DSH → 托盘出现桥图标 → `Ctrl+Shift+D` 唤出窗口登录网页版 DeepSeek。
- Models 页选择 "DeepSeek 网页版" 分组下的模型即可对话；速率被人为压到拟人节奏
  （串行 + 2.2–6.5s 随机间隔），长回答首字节可能要等几秒，这是刻意为之。

## 已知限制 / 后续计划

- 网页端 usage 不回传 → 插件给出估算 token 数（约 4 字符/token）。
- 桥当前不把 R1 思考链透出到 DSH（正文已透出）；`reasoning_content` 通道已预留。
- 不支持 tools/function calling、图片输入（网页版无对应能力）。
- 若 DSH 的模型选择器未列出该 provider，需要在后续版本补
  `ctx.llm.registerConfigurableProviders` 的 settings 页字段（当前调用已做 try/catch 兜底）。

## 卸载

DSH 插件管理中禁用/移除本插件，或直接关闭 DSH：桥子进程随插件 dispose 一起结束。