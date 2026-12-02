# 安全策略（Security Policy）

## 这个项目是什么

`deepseek-web-bridge` 是一个**自用示例工具**：用真实 Chrome 内核反向代理
`chat.deepseek.com` 网页版，把网页端能力以 OpenAI 兼容端点暴露给
DeepSeek Harness（DSH）本地消费。它不对外提供服务、不封装成公开 API。

## 已知风险（请先读）

- **仍是你本人的账号在发言。** 桥只是让浏览器以页面自身身份发请求；
  并发、无限重试、刷额度等滥用行为带来的后果（限流/封号）由使用者承担。
- **本地令牌是随机的，但端口是回环的。** 桥只监听 `127.0.0.1:<8757>`，
  CDP 只绑 `127.0.0.1:<9229>`。不要把它们暴露到局域网或公网。
- **敏感产物默认不入库。** `.data/`（profile、令牌、登录态）、`gens/`
  （会话原文 dump）、`logs/` 均被 `.gitignore` 排除；分享排障材料前请先检查。

## 报告漏洞

如果你发现本项目本身的安全问题（例如令牌泄漏到日志、CORS 放开、
监听地址非回环等），请通过 GitHub 的 **private vulnerability reporting**
提交，不要开 public issue。

- 中文或英文均可；
- 附最小复现步骤与受影响版本（`package.json` 的 `version`）；
- 我们会在 7 天内回应。

## 上游（DeepSeek 网页端）问题

不要在本仓库报告 DeepSeek 服务端的问题——请直接联系 DeepSeek 官方。
本仓库不复刻、不绕过其加密协议，只做抓包学习与响应中继。
