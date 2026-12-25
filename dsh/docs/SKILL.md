---
name: agent-remote
description: Diagnose and manage local/remote agent-remote gateways, Tailscale/NIC addresses, passwordless agent-remote:// share links, P2P loopback ports, and session MXC sandboxes.
---

# Agent Remote (`/agent-remote`)

Use the `agent_remote_manage` tool to inspect and manage `dsh-plugin-agent-remote` safely without ever handling or exposing plaintext passwords.

## Available Actions (`agent_remote_manage`)

- **`status`**: Inspect binary status, local shared gateway state, detected local agents, remote server cards (redacted, zero passwords), ACP adapter sync status, ds-harness-remote P2P status, sandbox capabilities, and network interfaces.
- **`list_interfaces`**: List local IPv4 network interfaces, including Tailscale (`100.64.0.0/10`) IPs & MagicDNS hostnames, LAN IPs, loopback (`127.0.0.1`), and wildcard (`0.0.0.0`).
- **`share_uri`**: Generate a passwordless `agent-remote://` share link for the running local gateway:
  - Direct: `agent-remote://admin@<host>:<sshPort>?fp=SHA256:...`
  - P2P (`transport: "dsh-remote-p2p"`): `agent-remote://p2p/<deviceId>:<webPort>?user=admin`
- **`probe_local`**: Probe locally installed coding agents and MXC sandbox capabilities (`canEnforceNoneNetwork`, `canEnforcePublicOnlyNetwork`).
- **`probe_remote`**: Probe a configured remote server card by `serverId` (optionally `trustNewFingerprint: true` only after explicit user confirmation).
- **`toggle_gateway`**: Start or stop the local shared gateway (optionally updating `baseIp`, `sshPort`, `webPort`).
- **`allow_p2p_port`**: Add the local gateway's Web port to `ds-harness-remote` loopback allowed ports.
- **`import_uri`**: Import a passwordless `agent-remote://...` share URI (direct or P2P) as a remote server card. Never pass plaintext passwords through this tool; users enter passwords directly in the DSH Settings modal or credentials vault.

## Session Sandbox Commands

- `/sandbox`: Toggle MXC sandbox isolation for the current session.
- `/sandbox on` / `/sandbox off`: Enable or disable session sandbox.
- `/sandbox public-only`: Enable sandbox with public internet allowed and LAN/private networks blocked (requires `slirp4netns` on Linux; falls back to offline if unavailable).
- `/sandbox none`: Enable sandbox with complete network isolation.
