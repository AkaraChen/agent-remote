# dsh-agent-share

在 DeepSeek Harness 中共享本机 Agent、连接远端 Agent，并通过 `@zaimokuza/dsh-acp-adapter` 使用它们。独立网关和 Web 客户端的说明见 [Agent Share](https://github.com/AkaraChen/agent-share)。

## 安装

使用 DSH 0.3.0-rc.1 或更高版本，以及 Node.js 24.22.3+（24.x）或 26.13.1+。桌面端将以下命令中的 `web` 换成 `desktop`。从以下来源任选一种安装，不要与旧插件 `dsh-plugin-agent-remote` 同时加载。旧插件使用不同的设置命名空间，升级前请记录服务器配置和指纹。

```sh
# GitHub 仓库根目录，包含预构建入口
dsh plugin --profile web add @zaimokuza/dsh-acp-adapter github:AkaraChen/agent-share

# 或在本地仓库根目录
dsh plugin --profile web add @zaimokuza/dsh-acp-adapter "link:$PWD"

# 或解压 GitHub Actions 的 dsh-agent-share 工件后，在 tgz 所在目录
dsh plugin --profile web add @zaimokuza/dsh-acp-adapter ./dsh-agent-share-*.tgz
```

重启对应的 DSH 配置，在设置中打开 **Agent Share**。首次使用时插件会下载并校验对应平台的 agent-remote，也可指定本地二进制路径。

## 连接远端服务器

- **SSH 直连**。填写 Host、SSH 端口、账号及密码或私钥。直连和本机共享均可独立使用，无需安装 Remote。
- **P2P 隧道**。两端安装并配置 `ds-harness-remote`。在提供 Agent 的设备启用本机共享，在该设备的 Remote 本地设置中手动授权网关的 **Web 端口**。在使用端添加远端服务器，选择 P2P、目标设备及该端口，再填写 Agent Share 账号凭据。通过可信渠道核对 SSH 主机指纹，指纹变化时请先核实原因。

隧道仅监听 127.0.0.1，通过 Remote 的 loopback 服务访问目标的 `/api/ws-ssh`。设备发现使用 Remote 的公开接口，连接依赖 0.6.x 运行时的内部方法 `withToolRemote`。若接口缺失、授权失败或设备身份不匹配，连接将关闭。不会改用当前设备或 SSH 直连，也不会自动开放端口。

## 开发与打包

在仓库根目录运行 `bun install --frozen-lockfile` 和 `bun run --cwd dsh build`。提交源码时同步更新 `dsh/dist`，以便 DSH 无需执行安装脚本就能加载仓库。完整测试需要先用 Rust 和 Bun 执行 `bun run compile`，再运行 `bun run --cwd dsh test`。P2P 集成测试使用模拟 Remote 和真实 Agent Share SSH 网关，不覆盖跨设备网络。

在 `dsh/` 下运行 `npm pack` 生成插件压缩包。GitHub Actions 仅上传压缩包，不发布到 npm。
