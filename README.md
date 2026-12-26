<p align="center"><img src="assets/hero-zh.png" alt="Agent Share — 一次开启，把闲置的 Agent 借给朋友" width="100%"></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-agent-share"><img src="https://img.shields.io/npm/v/dsh-agent-share?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="https://github.com/AkaraChen/agent-share/releases/latest"><img src="https://img.shields.io/github/v/release/AkaraChen/agent-share?logo=github" alt="Release"></a>
  <a href="dsh/README.md"><img src="https://img.shields.io/badge/%E6%8F%92%E4%BB%B6%E6%96%87%E6%A1%A3-blue?logo=googledocs&amp;logoColor=white" alt="插件文档"></a>
  <a href="https://github.com/AkaraChen/agent-share/blob/main/package.json"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
</p>

**Agent Share** 是面向 **DeepSeek Harness (DSH)** 的开源 Agent 共享工具——在 DeepSeek Harness 中[安装 `dsh-agent-share`](#安装)，就能把本机的 Claude Code、Codex、Antigravity、Grok Build、Kimi Code、Qwen Code、Pi、OpenCode 等借给朋友，或在自己的另一台设备上使用。

Agent 继续在你的电脑上运行。朋友在自己的项目里[接入共享的 Agent](#快速开始)，用原生菜单切换模型和思考强度。

## 安装

### 让你的 DeepSeek Harness 自己看环境帮你装（推荐）

不用自己记命令或排查版本，直接把下面这段话发给你的 DeepSeek Harness：

```text
帮我在当前 DeepSeek Harness 里安装并配置好 `dsh-agent-share` 插件（仓库：https://github.com/AkaraChen/agent-share ，插件说明见 `dsh/README.md`）：
1. 先检查我当前运行的是哪个 profile（desktop 还是 web）、DSH 版本（需 >= 0.3.0-rc.1）和 Node 版本（需 ^24.22.3 或 >= 26.13.1）；如果以前装过旧插件 `dsh-plugin-agent-remote`，先提醒我记录服务器地址/指纹并卸载旧包避免冲突。
2. 按我当前的 profile 从 npm 安装插件：`dsh plugin --profile <desktop|web> add dsh-agent-share`。
3. 如果我需要在 DSH 主会话中选择共享 Agent，检查并安装与当前 DSH 版本兼容的 `@zaimokuza/dsh-acp-adapter`（仅分享本机 Agent 或只用子 Agent 时可跳过）；同时检查是否已安装 `ds-harness-remote`，有的话说明如何配合免公网打洞。
4. 装完提示我重启/重载对应 DSH，并教我怎么打开「设置 → 插件 → Agent Share」（或调用内置 `/agent-remote` 技能）开启本机共享、复制 `agent-remote://` 连接串，或者粘贴朋友发来的连接串。
```

### 手动安装（Desktop / Web）

在 DeepSeek Harness Desktop 的 **扩展 / 插件管理** 中从 **npm** 搜索安装：

`dsh-agent-share`

也可以直接用命令行安装：

```sh
# 桌面端
dsh plugin --profile desktop add dsh-agent-share

# Web 端
dsh plugin --profile web add dsh-agent-share
```

> [DSH 插件使用指南](dsh/README.md)介绍连接方式和主会话所需的 ACP 适配器。[技术白皮书](docs/whitepaper/README.md)介绍模型推理、Agent 运行和任务执行如何分布在不同机器上。

## 快速开始

### 场景一：把你本机的 Agent 共享给朋友

1. 重启或重载 DSH，打开 **设置 → 插件 → Agent Share**。
2. 在 **本地共享** 区域打开开关：
   - **直连 / Tailscale**：首次开启时，在下方确认监听网卡（Tailscale 置顶、局域网/公网次之、`localhost` 置底）并自动扫描空闲端口。
   - **免公网穿透（推荐）**：若两端都装了支持 PluginStream 的 `ds-harness-remote`，网关只绑定 `127.0.0.1` 即可；在本机 Remote 设置的 **第三方插件授权** 中勾选 **`dsh-agent-share · stream dsh-agent-share/sshDevice`**，无需开放任何端口。
3. 插件会校验本机运行时并探测已安装的 Agent。
4. SSH 直连时，从 **共享成员** 复制专属连接串，通过安全渠道发给对方。连接串可能包含密码，请勿公开分享。跨账号分享时，在 **共享成员 → 添加成员 → DS Harness Remote** 中点击 **生成邀请码**，私下发送一次性邀请码。

跨账号邀请需要两端使用支持 Agent 分享的 Remote，并在同一台 Server 上分别登录自己的账号。分享者的有效授权上限为普通账号 5 个、会员 20 个。撤销请前往 Server 的 **账号安全** 页面。

### 场景二：使用朋友分享给你的 Agent

1. 打开 **设置 → 插件 → Agent Share**，在 **远程接入** 区域点击 **添加连接**。
2. SSH 直连可粘贴朋友发来的 `agent-remote://...` 连接串，或填写账号和密码（或 SSH 私钥）。使用 DS Harness Remote 时，选择 **DS Harness Remote → 使用邀请码**，确认自动填入或手动输入的一次性邀请码，点击 **接受邀请**，确认选中了 **共享给我的设备** 下的设备。同账号可直接选择 **我的设备**。保存并探测，核对 SSH 主机指纹即可。
3. **可选**，如需在主会话中使用共享 Agent，请先安装[兼容的 ACP 适配器](dsh/README.md)。回到自己的本地项目新建会话，直接在右下角 **模型选择器** 中切换到朋友共享的 Agent、挑选模型并调节思考强度。
4. 聊天时，文件读写和命令执行固定在当前 DSH 会话的本机工作区。

### 顺手能力：内置会话沙盒

当你用 DSH **内置模型**（如 DeepSeek、Anthropic、OpenAI 或自定义 OpenAI 兼容模型）对话时，输入框左下角会提供一个极简的 **沙盒** 按钮（仅在内置模型对话出现，不会干扰远端 Agent 会话）。临时跑实验脚本时点一下就能把文件读写与命令限制在当前工作区；不需要的话，在 **设置 → 插件 → Agent Share** 关掉 **会话沙盒** 总开关即可彻底隐藏。

## 主要特性

- **DeepSeek Harness 原生体验**：安装插件后，在 **设置 → 插件 → Agent Share** 中分别管理「本地共享」和「远程接入」，不用跳出 DSH。
- **一键复制连接串，粘贴即连**：本机开启共享时自动识别 **Tailscale（置顶）/ 局域网 / 公网** 网卡并扫描空闲端口，点击 **复制连接串**（`agent-remote://...`）发给朋友，朋友粘贴即可接入。
- **无公网 IP 也能共享（联动 `ds-harness-remote`）**：支持通过 `ds-harness-remote` 的 PluginStream 加密流穿透直连或中继，号主无需公网 IP、无需开放 Web 或 SSH 端口，在 Remote 设置里勾选精确授权即可。
- **远端大脑，本地干活**：朋友直接操作自己本机的项目目录，文件修改和命令执行遵循当前 DSH 会话的权限设置。
- **模型与思考强度完整透传**：通过标准 ACP 协议透传远端 Agent 的真实模型列表与 Thinking Effort 档位，切换如本地模型一样顺滑。
- **会话分叉**。在当前会话末尾创建独立分支。支持原生分叉时优先使用原生历史，否则新会话标题带有 `[文本分叉]`。文本分叉首次续聊时会将最近最多 100 条、合计约 24,000 字符的用户和助手文本发给模型，额外占用上下文，不带入思考记录、工具调用、附件或审批状态。分叉不会复制工作区文件。
- **零配置自动下载单二进制**：DSH 插件本身零运行时依赖，首次启用会自动从 GitHub Releases 下载并校验 SHA-256 对应的单二进制运行时，也可指定本地二进制路径。
- **放心借出的底层保障**：订阅登录态与静态 API Key 永远留在号主本机，默认屏蔽隐私目录与内网访问，无需操心凭证外泄。

## 支持的接入方式

| 方式 | 形态 | 状态 | 说明 |
| --- | --- | --- | --- |
| DeepSeek Harness 插件 | `dsh-agent-share` | 推荐 | Web / Desktop 原生设置、本机共享、连接串分享与内置会话沙盒 |
| DS Harness Remote 联动 | PluginStream 加密流 | 已支持 | 配合 [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) 免公网 IP、免开端口穿透直连或中继 |
| 独立网关 & Web 面板 | 单文件 `agent-remote serve` | 已支持 | 适合在固定主机或开发机上长期给多位朋友开号、按人授权 |
| 终端 / 第三方客户端 | [`acpc`](https://github.com/AkaraChen/acpc) / Lody | 已支持 | Web 面板一键生成安装、注册与续传命令 |

## 工作方式

```text
朋友的 DSH（项目工作区和工具链）
  ↔ SSH 直连 / Tailscale / ds-harness-remote 加密流
号主的 DSH（dsh-agent-share + agent-remote 单二进制）
  ↔ 号主本机已登录的 Claude Code / Codex / Antigravity / Grok / Kimi / Qwen / Pi …
```

- **凭证不出号主本机**：订阅态与静态 API Key 永远留在号主设备上，朋友只能调用 Agent 能力，拿不到任何 Token、Cookie 或登录态。
- **工作区与数据**：共享 Agent 在当前 DSH 工作区读写文件和执行命令。源码片段和命令输出可能传给共享端及模型服务。会话沙盒仅用于 DSH 内置模型。

## 独立服务端与 Web 面板（可选）

如果你想在一台长期在线的开发机或服务器上独立部署，直接用单文件 `agent-remote serve` 即可同时提供 SSH 网关和零配置 Web 面板，5 秒给朋友开号、按人授权开放的 Agent，并一键复制 DSH / `acpc` / Lody 的接入命令。

<p align="center">
  <img src="assets/ui-connect.png" alt="agent-share 连接面板" width="100%" />
</p>

<p align="center">
  <img src="assets/ui-admin-users.png" alt="成员与权限管理" width="100%" />
</p>

```sh
bun install
bun run compile

./agent-remote/dist/agent-remote serve \
  --web-host 127.0.0.1 --web-port 3000 \
  --ssh-host 0.0.0.0 --ssh-port 2222
```

首次启动会自动建库迁移，并在终端打印默认 `admin` 密码。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--web-host` / `--web-port` | `127.0.0.1` / `3000` | Web 面板监听地址与端口（远程访问建议经 Tailscale / Cloudflare Tunnel / HTTPS 反代） |
| `--ssh-host` / `--ssh-port` | `0.0.0.0` / `2222` | 远程连接监听地址与端口 |
| `--db` | `./agent-remote.db` | 本地 SQLite 数据库路径（启动时自动迁移） |
| `--data-dir` | `./data` | 会话与工作区数据目录 |

## 常见问题

**需要公网 IP 或路由器端口转发吗？**

不需要。两端在同一局域网或 Tailscale 网络下直接选对应网卡即可；跨外网推荐配合 `ds-harness-remote` 的 PluginStream 加密流，无需开放任何入站端口。

**朋友能看到我的订阅 Token、Cookie 或本机文件吗？**

不能。你的账号凭据永远留在自己电脑上，默认也屏蔽了隐私目录与内网访问；对方只能通过你授权的 Agent 进行对话。

**朋友的代码需要上传到我的电脑吗？**

不需要。DSH 插件直接在朋友自己的项目目录里读写文件、跑命令，每次改动都由朋友本地审批。

**不用 DeepSeek Harness 的朋友也能连吗？**

可以。打开 Web 面板即可一键复制 [`acpc`](https://github.com/AkaraChen/acpc) 或 Lody 的安装与启动命令，终端里一样丝滑使用。

## 联动推荐

- [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) — 跨设备端到端加密远程访问 DeepSeek Harness，Agent Share 支持直接复用其 PluginStream 免公网共享。
- [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter) — 将 ACP Agent 原生接入 DeepSeek Harness 主会话与模型选择器。
- [`acpc`](https://github.com/AkaraChen/acpc) — 轻量终端 ACP 客户端，适合非 DSH 用户一键接入。

## 仓库结构

```text
.
├── agent-remote/   # 单二进制服务端与客户端（SSH / ACP / Web 面板 / 隔离运行时）
├── dsh/            # DeepSeek Harness 插件 dsh-agent-share（0 运行时依赖）
└── docs/           # 架构说明
```

## Star History

<a href="https://www.star-history.com/?repos=AkaraChen%2Fagent-share&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&legend=top-left" />
 </picture>
</a>

## License

MIT
