# DSH Agent Share

共享本机的 Codex、Claude Code 等 Agent，或在自己的项目里使用远程 Agent。文件读写和命令执行都在当前 DSH 工作区完成。

[Agent Share 技术白皮书](https://github.com/AkaraChen/agent-share/blob/main/docs/whitepaper/README.md)

在 DSH **插件管理** 中安装 `dsh-agent-share`，重载后打开 **设置 → 插件 → Agent Share**。

在页面顶部可选择默认的 **平铺**（在当前页编辑），或 **组合**（按本地共享、远程接入、本机设置分页）。两种布局共用同一套配置，布局偏好保存在当前客户端。

## 本地共享

- **SSH 直连**：打开开关，选择对方能访问的网卡。服务启动后，展开 **共享成员 → 添加成员**，选择允许使用的 Agent 并保存。点击 **复制连接串**，私下发给对方。
- **DS Harness Remote**：两端安装 `ds-harness-remote`，分别登录同一 Server。开启共享后，点击该行的 **插件设置**，在 **第三方插件授权** 中允许 `dsh-agent-share` 的 `sshDevice` 流。跨账号分享时，在 **共享成员 → 添加成员 → DS Harness Remote** 中点击 **生成邀请码**，私下发送一次性邀请码。撤销请前往 Server 的 **账号安全** 页面。

## 远程接入

点击 **添加连接**，选择连接方式。

- **SSH 直连**：粘贴 `agent-remote://` 连接串，或填写地址、用户名和密码。
- **DS Harness Remote**：选择 **DS Harness Remote → 使用邀请码**，确认自动填入或手动输入的邀请码并点击 **接受邀请**，确认选中了 **共享给我的设备** 下的设备。也可直接选择 **我的设备**。

保存并启用连接，核对主机指纹。要在主会话中使用远程 Agent，请先在 **组件管理** 中复制 ACP 适配器的包名并安装，再到项目会话的模型选择器中选择 Agent。

## 本机功能

- **在 DSH 中使用本机 Agent**：查看和刷新本机 Agent，按需开启同步。
- **会话沙盒**：在内置模型的对话输入框显示沙盒开关，限制文件和网络访问。

## 组件管理

查看 ACP 适配器（`@zaimokuza/dsh-acp-adapter`）和 Agent 运行时（`agent-remote`）的状态。点击复制图标可复制适配器的完整包名，如有推荐版本会一并复制。安装后重载 DSH。

> 共享 Agent 的操作遵循当前会话权限。代码片段和命令输出可能传给共享端及模型服务。
