<div align="center">

# agent-remote

**把你机器上的 Coding Agent 优雅地借给朋友用——不交账号、不碰密码、不离本地仓库。**

单文件开箱 · 15+ 主流 Agent · 零配置 Web 面板 · 原生接入 [`acpc`](https://github.com/AkaraChen/acpc)

</div>

<br />

<p align="center">
  <img src="assets/ui-connect.png" alt="agent-remote 连接 Agent 面板" width="100%" />
</p>

---

## 为什么做这个？

你手里可能同时养着 Claude Max、ChatGPT Pro、Antigravity、Grok、Kimi、Qwen……平时自己用不完，朋友临时想借用一下：

- 直接给账号密码？异地登录、风控封号、会话串台，谁都不安心。
- 开个远程桌面或系统 SSH？等于把整台电脑交出去，还得折腾代码同步。

**`agent-remote` 把这件事压缩到极致简单**：你在一台机器上跑起一个单文件服务，给朋友开个账号；朋友在**自己的电脑、自己的终端、自己的代码目录**里直接用上你的 Agent，写文件、跑测试、本地审批，体验和本机装了一模一样。

---

## 核心价值

- **共享能力，不共享账号**
  你的所有订阅与凭证永远留在自己的机器上，朋友连上来只能使用 Agent 能力，永远拿不到你的 Token、Cookie 或登录态，零异地登录风险。

- **远端大脑，本地干活（也可一键切沙盒）**
  朋友不需要把代码上传到你的服务器——Agent 直接操作他自己电脑上的项目目录，每次写文件或执行命令都在他本地弹出确认。如果想跑临时实验，也可以一键切到隔离沙盒，不碰本机文件。

- **多 Agent 统一入口**
  自动识别你机器上已安装的 Coding Agent（Claude Code、Codex、Antigravity、Grok Build、Pi、Kimi Code、Qwen Code、OpenCode、Devin 等），不用为每个工具单独折腾接入方式。

- **真正把人当“傻子”做的极简体验**
  服务端、客户端、Web 面板全部打包进**一个可执行文件**，不需要装数据库、不需要配环境变量。管理员开关权限只需点一下，朋友打开网页复制两行命令就能开写。

---

## 面板一览

### 一键连接：选好 Agent，复制两行命令就开写

渐进式披露设计，默认只给你最直接的 `acpc` 接入与续传命令；工作目录位置与运行模式收在高级选项里按需展开。

<p align="center">
  <img src="assets/ui-connect-drawer.png" alt="一键获取连接命令抽屉" width="100%" />
</p>

### 极简管控：全局启停 + 按人授权

自动探测本机已装 Agent，卡片网格一目了然；对外地址配一次，全员连接命令自动同步。

<p align="center">
  <img src="assets/ui-admin-agents.png" alt="Agent 设置卡片网格" width="100%" />
</p>

### 成员管理：5 秒给朋友开个号

只填用户名和初始密码即可创建账号，随时按成员细粒度禁用指定 Agent、代管 SSH 公钥或一键封禁。

<p align="center">
  <img src="assets/ui-admin-users.png" alt="用户管理表格" width="100%" />
</p>

---

## 三步上手

### 1. 构建并启动服务（号主机器）

```sh
bun install
bun run compile

./packages/agent-remote/dist/agent-remote serve \
  --web-host 127.0.0.1 --web-port 3000 \
  --ssh-host 0.0.0.0 --ssh-port 2222
```

首次启动会自动初始化数据库并在终端打印默认 `admin` 密码。打开 `http://<你的地址>:3000`，在 **Agent 设置** 填好对外 SSH 地址，在 **用户管理** 给朋友建个账号即可。

### 2. 登录并绑定本机（朋友机器，仅首次）

朋友登录 Web 面板，点击顶部「首次使用」展开指引，按提示安装 [`acpc`](https://github.com/AkaraChen/acpc) 并完成一次登录（或在「账号安全」绑定 SSH 公钥免密）：

```sh
# macOS / Linux 安装 acpc
curl -fsSL https://raw.githubusercontent.com/AkaraChen/acpc/main/install.sh | sh

# 登录远程网关（自动保存主机指纹与凭据）
agent-remote login --host <对外地址>:2222 --user <用户名>
```

### 3. 选一个 Agent，在本地仓库开写

在面板里点开任意可用 Agent，复制生成的命令到终端：

```sh
acpc add --slug remote-claude --name "Claude Code (Remote)" agent-remote --host <对外地址>:2222 --user <用户名> --agent claude
acpc -a remote-claude
```

下次想接着上次聊，直接 `acpc resume -a remote-claude`。

---

## 常用启动选项

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--web-host` / `--web-port` | `127.0.0.1` / `3000` | Web 面板监听地址与端口 |
| `--ssh-host` / `--ssh-port` | `0.0.0.0` / `2222` | 远程连接监听地址与端口（可配合 Tailscale / Cloudflare Tunnel 暴露） |
| `--db` | `./agent-remote.db` | 本地数据文件路径（自动建库迁移） |
| `--data-dir` | `./data` | 会话与沙盒工作区目录 |

---

## 安全提示

- **`outside` 订阅态信任边界**：使用宿主机订阅态运行 `outside` Agent 时，Agent 进程运行在宿主机用户环境下；仅向可信朋友开放，建议用独立低权限 Linux 用户或容器运行 `agent-remote serve`。
- **Web 面板勿裸露明文公网 HTTP**：`--web-host` 默认绑定 `127.0.0.1`，远程访问请通过 Tailscale、Cloudflare Tunnel 或 HTTPS 反向代理暴露。
- **客户端目录保护**：客户端信任所连接的服务端，默认禁止在 `$HOME` 或 `/` 目录启动本地工具模式（`--tools client`）以免暴露本机私钥或凭据；请进入具体项目目录运行，或显式传 `--allow-home` 覆盖。

---

## License

MIT
