<div align="center">

# agent-share

**把你闲置的 Coding Agent 借给朋友用——发个连接串就能开写，不交账号、不传代码。**

单二进制开箱 · 15+ 主流 Agent · DeepSeek Harness 原生插件 · 兼容 [`acpc`](https://github.com/AkaraChen/acpc) 与 Lody

</div>

<br />

<p align="center">
  <img src="assets/ui-connect.png" alt="agent-share 连接面板" width="100%" />
</p>

---

## 为什么做 `agent-share`？

你手上可能同时订阅了 Claude Code、Codex、Antigravity、Grok Build、Kimi Code、Qwen Code……平时自己用不完，或者想在另一台电脑、借给朋友临时用一下：

- 直接发账号密码，容易触发异地登录风控，会话还会混在一起。
- 开远程桌面或直接给 SSH，还得折腾代码同步、环境重配。

**`agent-share` 只做一件事：把「分享 Agent 能力」变得像发一条链接一样简单。** Agent 继续跑在号主自己的机器上，朋友连上后直接操作自己电脑里的代码仓库，挑模型、调思考强度（Thinking Effort）、审批每次改动，用起来和本机装了一模一样。

---

## 两种分享方式

### 1. DeepSeek Harness (`dsh`) 一键互享

最适合熟人之间直接共享、或跨设备自用：

- **号主**：安装插件后，在设置页打开「本机」（自动列出 Tailscale / 局域网 / 公网地址，也可以配合 `ds-harness-remote` 免公网打洞），点一下 **复制连接串**。
- **朋友**：点 **添加服务器**，粘贴 `agent-remote://...` 即可，远端可用的 Agent 会直接出现在模型选择器里，随时切换。

### 2. 单文件服务 + Web 面板（多人长期共享 / 终端用户）

适合在固定主机或开发机上跑一个轻量网关，随时给多位朋友开号：

- 单个可执行文件自带 SQLite 与 Web 面板，零配置启动。
- **5 秒开号、按人授权**：决定每人能看到和使用哪些 Agent，随时启停或绑定 SSH 公钥。
- **多端一键接入**：面板直接为 **DeepSeek Harness**、**[`acpc`](https://github.com/AkaraChen/acpc)** 和 **Lody** 生成可复制的安装与启动命令。

<p align="center">
  <img src="assets/ui-connect-drawer.png" alt="一键获取连接命令" width="100%" />
</p>

<p align="center">
  <img src="assets/ui-admin-agents.png" alt="Agent 启停设置" width="100%" />
</p>

<p align="center">
  <img src="assets/ui-admin-users.png" alt="成员与权限管理" width="100%" />
</p>

---

## 放心分享的底层保障

这些能力安静地工作在后台，只是为了让「借出去」没有后顾之忧：

- **凭证不出号主本机**：订阅态与静态 API Key 都留在号主机器上，对方只能调用 Agent 能力，拿不到任何 Token、Cookie 或登录态；默认也会挡住宿主机隐私目录与内网访问。
- **需要时顺手开隔离**：平时直接操作本地项目目录最顺手；想跑临时实验或不想动本地文件时，也可以在会话里随时切到隔离沙盒，不用额外折腾容器或虚拟机。

---

## 快速开始

### 在 DeepSeek Harness 中安装

```sh
dsh plugin --profile web add @zaimokuza/dsh-acp-adapter github:AkaraChen/agent-share
# 或桌面端：
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter github:AkaraChen/agent-share
```

插件的本地安装、npm 包和可选的 ds-harness-remote 连接方式见 [dsh-agent-share 使用说明](dsh/README.md)。

插件会自动从 [GitHub Releases](https://github.com/AkaraChen/agent-share/releases) 下载并校验对应的单二进制文件，开箱即用。

### 独立运行单二进制服务

```sh
bun install
bun run compile

./agent-remote/dist/agent-remote serve \
  --web-host 127.0.0.1 --web-port 3000 \
  --ssh-host 0.0.0.0 --ssh-port 2222
```

首次启动会自动建库迁移，并在终端打印默认 `admin` 密码。打开 `http://<你的地址>:3000`，填好对外 SSH 地址并给朋友建个账号即可开始分享。

### 常用启动参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--web-host` / `--web-port` | `127.0.0.1` / `3000` | Web 面板监听地址与端口（远程访问建议经 Tailscale / Cloudflare Tunnel / HTTPS 反代） |
| `--ssh-host` / `--ssh-port` | `0.0.0.0` / `2222` | 远程连接监听地址与端口 |
| `--db` | `./agent-remote.db` | 本地 SQLite 数据库路径（启动时自动迁移） |
| `--data-dir` | `./data` | 会话与工作区数据目录 |

---

## 仓库结构

```text
.
├── agent-remote/   # 单二进制服务端与客户端（SSH / ACP / Web 面板 / 隔离运行时）
├── dsh/            # DeepSeek Harness 插件（0 运行时依赖，自动下载校验单二进制）
└── docs/           # 架构说明
```

---

## License

MIT
