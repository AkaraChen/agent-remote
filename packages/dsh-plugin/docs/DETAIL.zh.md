# Agent Remote（DeepSeek Harness 插件）

`dsh-plugin-agent-remote` 为 DeepSeek Harness (DSH) 提供 `agent-remote` 单二进制自动托管、本机沙盒 Runtime、远端 SSH 网关卡片管理与 ACP 适配器热同步能力。

## 核心能力

- **纯 JS 零原生胶水**：零原生依赖、零 `postinstall` 脚本，自动从 GitHub Release 下载 `agent-remote` 单二进制并强制校验 `SHA256SUMS`。
- **本机 Server 与带沙盒 Local Runtime**：按需托管本机 `agent-remote serve` 网关，并通过 `agent-remote local` 自动暴露本机可用 Agent 与沙盒隔离能力。
- **远端 Server 卡片 CRUD**：支持密码（仅存 `ctx.credentials`，绝不落盘明文）与 SSH 私钥认证、首次探测 TOFU 指纹锁定及变更显式重信任。
- **热同步 ACP 适配器**：仅管理 `@zaimokuza/dsh-acp-adapter` 下 `ar-` 前缀条目，完整保留用户其他配置；当 `ctx.subagents` 可用时同步注册 fallback `SubagentProvider`。
