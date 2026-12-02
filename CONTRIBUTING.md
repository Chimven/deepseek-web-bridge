# 贡献指南

## 行为准则

友善、具体、可复现。分歧以原文引用为准，不凭记忆复述。

## 环境

- Node.js >= 18（**零 npm 依赖**，桥只用内置模块）；
- 一台装了 Chrome / Edge / Chromium 的电脑（不限系统，浏览器自动发现）；
- `npm test` 先跑绿（34 项断言，全部离线）。

## 提交

1. 改 `src/inject.js` **必须递增 `DS_INJECT_VERSION`**——桥的重启复用判定就是比这个版本号，
   不改号会导致加载旧补丁。
2. 改完跑 `npm test` 与 `npm run doctor`。
3. 提交信息用 `type(scope): 摘要`（`feat` / `fix` / `docs` / `chore`）。
4. 不要把 `.data/`、`gens/`、`logs/`、`dist/`、`tools/archive/` 提交进来
   （`.gitignore` 已默认拦截）。

## 协议变动

DeepSeek 网页端改帧语法时，同步更新：
`src/adapter.js`（帧解析）、`src/inject.js`（补丁）、
`docs/GUIDE.md` 第 5 章 Step6（帧语法表）。未知帧必须静默跳过而不是抛错。
