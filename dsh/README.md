# dsh-agent-share

在 DeepSeek Harness 中共享本机 Agent、连接远端 Agent，并通过 `@zaimokuza/dsh-acp-adapter` 使用它们。独立网关和 Web 客户端的说明见 [Agent Share](https://github.com/AkaraChen/agent-share)。

## 安装

使用 DSH 0.3.0-rc.1 或更高版本，以及 Node.js 24.22.3+（24.x）或 26.13.1+。桌面端将以下命令中的 `web` 换成 `desktop`。从以下来源任选一种安装，不要与旧插件 `dsh-plugin-agent-remote` 同时加载。旧插件使用不同的设置命名空间，升级前请记录服务器配置和指纹。

```sh
# 从 npm 安装
dsh plugin --profile web add dsh-agent-share

# 或从源码仓库直接安装，仓库根目录包含插件入口
dsh plugin --profile web add github:AkaraChen/agent-share

# 本地开发时，也可以自行构建后挂载 dsh/ 目录
bun install --frozen-lockfile
bun run --cwd dsh build
dsh plugin --profile web add "link:$PWD/dsh"

# Apple Silicon Mac（含 M4）在下载并解压 Actions 工件后执行
dsh plugin --profile desktop add ./dsh-agent-share-*-darwin-arm64.tgz
```

本机共享、SSH 和 Remote 流无需 ACP adapter。要在主会话中使用同步的 Agent，请另行选择与当前 DSH 版本兼容的 `@zaimokuza/dsh-acp-adapter`。目前 npm 的 `0.2.2-rc.5.7` 声明仅兼容 DSH `0.2.2-rc.5`，请勿在 DSH 0.3 上强制安装该版本。

重启对应的 DSH 配置，在设置中打开 **Agent Share**。npm 安装会按系统和 CPU 选择同版本的原生包，请保留可选依赖。推送到 main、推送 v 开头的标签或手动运行打包工作流时，CI 会在五个平台分别编译并验证离线包。PR 只构建 Linux x64。离线安装可从 Actions 下载对应平台的 `dsh-agent-share-<平台>-offline` 工件，解压后安装其中的 `.tgz`。标签发布时也可从 GitHub Release 直接下载对应平台的 .tgz 和 SHA256SUMS，在 macOS 上执行 `shasum -a 256 -c SHA256SUMS --ignore-missing` 校验。两种安装都不依赖安装脚本，首次使用时插件会在本地解压、校验 SHA-256 并缓存。

手动指定的二进制路径及 `AGENT_REMOTE_BIN` 优先于随包版本，切换回随包版本请清空这些覆盖项。Git 安装不含平台包，仍沿用缓存或 GitHub Releases 下载。

## 连接远端服务器

- **SSH 直连**。填写 Host、SSH 端口、账号及密码或私钥。直连和本机共享均可独立使用，无需安装 Remote。
- **DSH Remote**。两端都需要带有 PluginStream 的 `ds-harness-remote`。该接口目前在 [Remote 源码](https://github.com/liguobao/ds-harness-remote) 中，安装前请确认所用版本包含 `registerPluginStream` 和 `openPluginStream`。

### 通过 Remote 共享

两端均需使用支持设备认证的 Agent Share 插件和 `agent-remote` 可执行文件。旧的 `stream dsh-agent-share/ssh` 授权不会自动升级。提供端授权新端点后，Remote 已验证的对端设备可使用共享 Agent。每个设备对应独立的普通用户，遵守禁用账号、Agent 可用范围和 SSH 主机指纹检查。终端权限保持独立。

源码测试时，若当前发布版尚未支持设备认证，可在仓库根目录用 Bun 和 Rust 执行 `bun install --frozen-lockfile`、`bun run compile`，在插件设置中指定本机的 `agent-remote/dist/agent-remote`（Windows 加 `.exe`），再重启共享。用 `agent-remote __dsh-device-auth` 检查二进制，支持时会输出 `{"version":1}`。

如果只在使用端测试免密连接，可以跳过 Rust 凭据组件和独立管理网页，直接在对应源码仓库中用 Bun 构建客户端。请在插件设置中指定输出文件的绝对路径。此构建不适合需要原生凭据读取的提供端。

```sh
bun install --frozen-lockfile
bun build agent-remote/src/cli/index.ts --compile --external cpu-features --outfile agent-remote/dist/agent-remote
```

1. 在提供端启用「共享本机」。仅通过 Remote 使用时，可将网关绑定到 `127.0.0.1`。
2. 在提供端本机的 Remote 设置中打开「第三方插件授权」，仅勾选 **`dsh-agent-share · stream dsh-agent-share/sshDevice`**。无需放行 Web 或 SSH 端口。撤销授权会断开已有流。
3. 在使用端添加远端服务器，选择「DSH Remote」及目标设备，无需输入账号、密码或私钥。通过可信渠道核对 SSH 指纹。指纹变化时请先核实原因。
4. 也可以在提供端的共享地址中选择 Remote，再复制链接。链接采用 `agent-remote://p2p/<本机Host设备ID>?fp=...`，不含密码和端口。使用端粘贴链接后请确认目标设备。

Remote 负责选择直连或中继。消费端为每张卡提供仅监听 `127.0.0.1` 的临时 SSH 桥，提供端仅连接本插件启动的 SSH 网关。接口缺失、目标不可用或授权失败时，连接关闭，不切换设备或改走 SSH 直连。原有独立 SSH 和 WebSocket 服务仍可单独使用。

### 从旧版端口连接迁移

旧卡保留设备 ID 和 SSH 指纹，重新保存前不会启动隧道。升级两端 Remote 并完成精确流授权后，编辑卡片、核对目标和指纹并保存。旧版含端口链接可在设置中粘贴，保存时移除端口。若之前仅为 Agent Share 开放过 Remote Web 端口，请在本机 Remote 设置中撤销该端口授权。

## 开发与打包

在仓库根目录运行 `bun install --frozen-lockfile` 和 `bun run --cwd dsh build`。Git 安装直接加载仓库内的 `dsh/dist`。修改插件后请同步提交构建产物。npm 发包时由 `prepack` 重新构建。完整测试需要先用 Rust 和 Bun 执行 `bun run compile`，再运行 `bun run --cwd dsh test`。PluginStream 集成测试使用模拟 Remote 和真实 Agent Share SSH 网关，不覆盖跨设备网络。

先在根目录执行 `bun run compile`，再到 `dsh/` 运行 `npm pack`，生成包含当前平台二进制的独立插件包。需要 Node.js 24.22.3+。本地打包前请确认 CLI 来自同一份源码。

发布工作流先构建 Linux x64/arm64、macOS x64/arm64 和 Windows x64，再生成同版本的独立安装包和 npm 平台包。主包通过 `optionalDependencies` 精确锁定版本，内含各平台二进制的大小与 SHA-256。若平台包缺失或校验失败，插件会报错，不会切换到其他版本。

首次发布前，维护者须为主包和 `dsh-agent-share-{linux-x64,linux-arm64,darwin-x64,darwin-arm64,win32-x64}` 五个平台包分别配置 npm Trusted Publishing，绑定 `dsh-agent-share.yml`。新包需先由有权限的维护者完成首次发布。推送新版 `v*` 标签或手动勾选 `publish_npm` 时，仅上游仓库会通过 OIDC 依次发布平台包，最后发布主包。手动构建不勾选发布选项即可只生成工件。
