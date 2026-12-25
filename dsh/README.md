# DSH Agent Share

基于会话沙箱共享 DSH、Codex、Claude Code、Pi 等本地 Agent，也可通过 **SSH 直连** 或 **DS Harness Remote**（`ds-harness-remote`）连接并使用远程 Agent。

## 依赖

- DeepSeek Harness 0.3.0-rc.1 或更高版本。
- **通过 DS Harness Remote 连接**时，请在两端安装最新版 `ds-harness-remote` 并配对设备。SSH 直连无需安装。
- **在主会话中选择共享 Agent** 时，需安装与当前 DSH 版本兼容的 `@zaimokuza/dsh-acp-adapter`。仅共享本机或连接服务器时可跳过。

## 安装

在 DSH 的 **插件管理** 中搜索并安装 `dsh-agent-share`。重启 DSH 后，打开 **设置 → 插件 → DSH Agent Share**。

## 本地共享

1. 在 **本地共享** 中分别开启 **SSH 直连** 或 **DS Harness Remote**，也可以同时开启。
2. 点击对应行的 **编辑**，在该行下方查看或修改设置。
   - **SSH 直连**：选择对方能访问的网卡，在 **共享成员** 中为对方添加账号。
   - **DS Harness Remote**：在共享端的 **第三方插件授权** 中勾选 `dsh-agent-share · stream dsh-agent-share/sshDevice`。已授权设备可免密连接，无需开放端口。
3. 通过安全渠道发送连接串。SSH 直连的成员专属连接串可能包含密码，请勿公开分享。

## 远程接入

1. 在 **远程接入** 区域点击 **添加连接**。如果有 `agent-remote://` 连接串，可直接粘贴以自动填写连接信息。
2. 选择或确认连接方式。
   - **SSH 直连**：选择 **SSH 直连**，填写服务器地址、SSH 端口和用户名，使用密码或 SSH 私钥登录。
   - **DS Harness Remote**：选择已配对并获授权的设备，无需填写账号和密码。
3. 保存并启用连接后，插件会自动探测尚无 Agent 列表的主机。通过可信渠道与共享方核对 SSH 主机指纹。
4. 安装 ACP 适配器后，启用主机会将它的 Agent 加入 **模型选择器**，关闭主机会移除对应条目。远程 Agent 列表变化时，点击 **探测** 刷新。

## 工作位置与权限

本插件同步的 ACP 会话固定在当前 DSH 本机工作区读写文件、执行命令。历史远端沙盒会话请在 DSH 中新建会话继续，文件不会自动迁移。

输入栏的权限选择器沿用 DSH 当前会话的权限预设和确认流程。使用支持权限策略的 ACP 适配器时，选择「完全权限」后，工作区的 Bash、Write、Edit 可直接执行。切回标准权限后，后续调用恢复审批。仅在信任共享 Agent 时开启，本机目录中的 Bash 将以本机用户身份执行。
