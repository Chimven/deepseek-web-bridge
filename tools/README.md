# tools/ — 长期保留的调试与验收工具

一次性探针 / 诊断 / 补丁脚本已全部移到 `tools/archive/`（证据链保留，不再维护）。
下面是仍在维护的 11 个：

| 文件 | 用途 | 用法 |
| --- | --- | --- |
| `verify.mjs` | **端到端验收器**（三层：A 桥侧 POST 出 OpenAI 流；B 页面侧 XHR 探针独立抓同一 completion 原文 + 自带 parsePageSse；C DOM 只报信息）。判定 `PASS(detail=exact)` = A/B 归一化后全等 + finish=stop | `PORT=8757 TOKEN=<token> OUT=D:/tmp/v.txt node tools/verify.mjs "<提示词>" --model=deepseek-reasoner` |
| `dbg-frames.mjs` | 打印网页端 completion SSE 的帧结构（`RM=1` 切 deepseek-reasoner），DeepSeek 改版时用来补 `parseEvent` | `node tools/dbg-frames.mjs` |
| `plugin-iter-test.mjs` | 把 `sse-capture.txt` 回放给 `dsh-plugin/index.js` 的 `iterChatEvents`，验证插件侧分流（reasoning/content/done/error） | `node tools/plugin-iter-test.mjs` |
| `rt-think-test.js` | deepseek-reasoner 非流式跑通验证（思维链 + 正文 + gens dump 落盘） | `node tools/rt-think-test.js` |
| `stream-test.mjs` | 流式跑通验证（分 chunk 计数、think chunk 先行、finish_reason、[DONE]） | `node tools/stream-test.mjs` |
| `e2e-check.mjs` | 校验 SSE 文件是否真的流式（时间戳/增量节奏） | `node tools/e2e-check.mjs [文件]` |
| `test-parse.mjs` | `parseEvent` 单测（固定帧样本 → deltas） | `node tools/test-parse.mjs` |
| `test-parse-state.mjs` | `parseState`（runtime.js 的 THINK↔RESPONSE 分流状态机）单测 | `node tools/test-parse-state.mjs` |
| `start-bridge.mjs` | 运维：按端口反查 pid 强杀旧桥再 spawn 新桥，等 `/health` 并校验 uptime 很小（避免 bash job_kill 树杀 Chrome） | `node tools/start-bridge.mjs` |
| `setthinking.mjs` | 运维：CDP 调页面内 `__dsExec` 开关「深度思考」 | `node tools/setthinking.mjs on|off` |
| `sse-capture.txt` | 一份真实桥输出样本（deepseek-reasoner），供 `plugin-iter-test.mjs` 回放 | — |

> 归档目录说明：`archive/` 里 `patch-*.js` 是当初改 `src/*` 用的锚点补丁脚本（每次都断言
> 命中次数），`probe-*/dbg-*/diag-*/xhr*probe*/dom*` 是 CDP 取证探针，`raw*`/`rawsse.txt`
> 是原始抓包。它们的结论都已写进仓库根 README 与各源码注释，这里只作复现路径。