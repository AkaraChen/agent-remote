# Agent Remote for DeepSeek Harness

`dsh-plugin-agent-remote` connects DeepSeek Harness (DSH) to local and remote coding agents powered by `agent-remote`.

## Capabilities

- **Zero-native JS glue**: No native dependencies and no `postinstall` scripts. Automatically downloads and verifies the `agent-remote` single binary via `SHA256SUMS`.
- **Local Server & Sandboxed Runtime**: Optionally manages a local `agent-remote serve` gateway and exposes local agents over `agent-remote local` with sandbox isolation when available.
- **Remote Server Cards**: Add, edit, probe, and remove remote SSH gateways with TOFU host key fingerprint locking and credential-only password storage (`ctx.credentials`).
- **Hot-Synced ACP Adapter**: Automatically syncs `ar-*` entries into `@zaimokuza/dsh-acp-adapter` while preserving all non-`ar-` user entries, plus registers a fallback `SubagentProvider` when `ctx.subagents` is available.
