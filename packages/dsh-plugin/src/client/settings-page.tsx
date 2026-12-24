import * as React from "react";
import type {
  AgentPlacement,
  AgentRemoteRpcApi,
  DshRemoteDeviceInfo,
  PluginStateSnapshot,
  RemoteAuthMode,
  RemoteServerCard,
  RemoteServerInput,
  RemoteTransportMode,
  ToolsLocation,
} from "../shared/types.ts";
import { getLocaleBundle, type LocaleBundle } from "./i18n.ts";

export interface AgentRemoteSettingsPageProps {
  api: AgentRemoteRpcApi;
  locale?: string;
}

const ACP_INSTALL_CMD = "dsh plugin add @zaimokuza/dsh-acp-adapter";

const styles = {
  root: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "16px",
    color: "var(--dsw-alias-text-primary, #0f172a)",
    fontFamily: "var(--dsw-alias-font-sans, system-ui, -apple-system, sans-serif)",
    fontSize: "13px",
    lineHeight: 1.5,
  },
  card: {
    background: "var(--dsw-alias-bg-surface, #ffffff)",
    border: "1px solid var(--dsw-alias-border-default, #e2e8f0)",
    borderRadius: "10px",
    padding: "16px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
  },
  banner: {
    background: "var(--dsw-alias-bg-warning, #fffbeb)",
    border: "1px solid var(--dsw-alias-border-warning, #fde68a)",
    color: "var(--dsw-alias-text-warning, #92400e)",
    borderRadius: "10px",
    padding: "12px 14px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
  },
  sectionHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    flexWrap: "wrap" as const,
  },
  title: {
    margin: 0,
    fontSize: "14px",
    fontWeight: 600,
    color: "var(--dsw-alias-text-primary, #0f172a)",
  },
  muted: {
    color: "var(--dsw-alias-text-secondary, #64748b)",
    fontSize: "12px",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexWrap: "wrap" as const,
  },
  rowBetween: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    flexWrap: "wrap" as const,
  },
  grid3: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
    gap: "10px",
  },
  field: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "4px",
  },
  label: {
    fontSize: "12px",
    fontWeight: 500,
    color: "var(--dsw-alias-text-secondary, #475569)",
  },
  input: {
    padding: "6px 10px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-border-default, #cbd5e1)",
    background: "var(--dsw-alias-bg-input, #ffffff)",
    color: "var(--dsw-alias-text-primary, #0f172a)",
    fontSize: "13px",
    outline: "none",
  },
  button: {
    padding: "6px 12px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-border-default, #cbd5e1)",
    background: "var(--dsw-alias-bg-elevated, #f8fafc)",
    color: "var(--dsw-alias-text-primary, #0f172a)",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
  },
  primaryButton: {
    padding: "6px 12px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-brand-primary, #2563eb)",
    background: "var(--dsw-alias-brand-primary, #2563eb)",
    color: "var(--dsw-alias-text-on-brand, #ffffff)",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
  },
  dangerButton: {
    padding: "6px 10px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-status-danger, #dc2626)",
    background: "transparent",
    color: "var(--dsw-alias-status-danger, #dc2626)",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
  },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "2px 8px",
    borderRadius: "999px",
    fontSize: "11px",
    fontWeight: 500,
    background: "var(--dsw-alias-bg-muted, #f1f5f9)",
    color: "var(--dsw-alias-text-primary, #334155)",
    border: "1px solid var(--dsw-alias-border-subtle, #e2e8f0)",
  },
  code: {
    fontFamily: "var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, monospace)",
    fontSize: "12px",
    background: "var(--dsw-alias-bg-muted, #f1f5f9)",
    padding: "4px 8px",
    borderRadius: "6px",
    wordBreak: "break-all" as const,
  },
  progressTrack: {
    width: "100%",
    height: "6px",
    borderRadius: "999px",
    background: "var(--dsw-alias-bg-muted, #e2e8f0)",
    overflow: "hidden" as const,
  },
  modalBackdrop: {
    position: "fixed" as const,
    inset: 0,
    background: "var(--dsw-alias-bg-overlay, rgba(15, 23, 42, 0.45))",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "16px",
    zIndex: 1000,
  },
  modalPanel: {
    width: "100%",
    maxWidth: "460px",
    background: "var(--dsw-alias-bg-surface, #ffffff)",
    border: "1px solid var(--dsw-alias-border-default, #e2e8f0)",
    borderRadius: "12px",
    padding: "18px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
    boxShadow: "0 16px 40px rgba(0, 0, 0, 0.2)",
  },
  alertDanger: {
    background: "var(--dsw-alias-bg-danger, #fef2f2)",
    border: "1px solid var(--dsw-alias-border-danger, #fecaca)",
    color: "var(--dsw-alias-status-danger, #b91c1c)",
    borderRadius: "8px",
    padding: "10px 12px",
    fontSize: "12px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
  },
};

function AccessibleSwitch({
  checked,
  disabled,
  label,
  testId,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  testId?: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        width: "36px",
        height: "20px",
        borderRadius: "999px",
        border: "none",
        padding: "2px",
        cursor: disabled ? "not-allowed" : "pointer",
        background: checked
          ? "var(--dsw-alias-brand-primary, #2563eb)"
          : "var(--dsw-alias-border-strong, #cbd5e1)",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: checked ? "flex-end" : "flex-start",
        transition: "background 120ms ease",
      }}
    >
      <span
        style={{
          width: "16px",
          height: "16px",
          borderRadius: "999px",
          background: "var(--dsw-alias-bg-surface, #ffffff)",
          display: "block",
        }}
      />
    </button>
  );
}

function StatusDot({ status }: { status: "stopped" | "starting" | "running" | "error" }) {
  const color =
    status === "running"
      ? "var(--dsw-alias-status-success, #16a34a)"
      : status === "starting"
        ? "var(--dsw-alias-status-warning, #d97706)"
        : status === "error"
          ? "var(--dsw-alias-status-danger, #dc2626)"
          : "var(--dsw-alias-text-secondary, #94a3b8)";
  return (
    <span
      aria-hidden="true"
      style={{
        width: "8px",
        height: "8px",
        borderRadius: "999px",
        background: color,
        display: "inline-block",
      }}
    />
  );
}

function RemoteServerModal({
  initial,
  t,
  busy,
  dshRemoteClientAvailable,
  onListDevices,
  onClose,
  onSave,
}: {
  initial: RemoteServerCard | null;
  t: LocaleBundle;
  busy: boolean;
  dshRemoteClientAvailable: boolean;
  onListDevices: () => Promise<DshRemoteDeviceInfo[]>;
  onClose: () => void;
  onSave: (input: RemoteServerInput) => Promise<void>;
}) {
  const [transport, setTransport] = React.useState<RemoteTransportMode>(
    initial?.transport ?? "direct",
  );
  const [name, setName] = React.useState(initial?.name ?? "");
  const [host, setHost] = React.useState(initial?.host ?? "");
  const [dshRemoteDeviceId, setDshRemoteDeviceId] = React.useState(
    initial?.dshRemoteDeviceId ?? "",
  );
  const [dshRemoteWebPort, setDshRemoteWebPort] = React.useState(
    String(initial?.dshRemoteWebPort ?? 3000),
  );
  const [devices, setDevices] = React.useState<DshRemoteDeviceInfo[]>([]);
  const [loadingDevices, setLoadingDevices] = React.useState(false);
  const [username, setUsername] = React.useState(initial?.username ?? "");
  const [authMode, setAuthMode] = React.useState<RemoteAuthMode>(
    initial?.authMode ?? "password",
  );
  const [password, setPassword] = React.useState("");
  const [identityPath, setIdentityPath] = React.useState(initial?.identityPath ?? "");
  const [tools, setTools] = React.useState<ToolsLocation>(initial?.tools ?? "client");
  const [placement, setPlacement] = React.useState<AgentPlacement>(
    initial?.placement ?? "outside",
  );
  const [error, setError] = React.useState<string | null>(null);

  const loadDevices = React.useCallback(async () => {
    if (!dshRemoteClientAvailable) return;
    setLoadingDevices(true);
    try {
      const list = await onListDevices();
      setDevices(list);
      setDshRemoteDeviceId((prev) => {
        if (prev) return prev;
        const firstOnline = list.find((d) => d.online) ?? list[0];
        return firstOnline ? firstOnline.id : "";
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDevices(false);
    }
  }, [dshRemoteClientAvailable, onListDevices]);

  React.useEffect(() => {
    if (transport === "dsh-remote-p2p" && dshRemoteClientAvailable) {
      void loadDevices();
    }
  }, [transport, dshRemoteClientAvailable, loadDevices]);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const selectedDevice = devices.find((d) => d.id === dshRemoteDeviceId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsedWebPort = Number(dshRemoteWebPort) || 3000;
    const isP2p = transport === "dsh-remote-p2p";
    const effectiveHost = isP2p
      ? `dsh-remote://${dshRemoteDeviceId.trim()}:${parsedWebPort}`
      : host.trim();
    const effectiveName =
      name.trim() ||
      (isP2p ? selectedDevice?.name || dshRemoteDeviceId.trim() : host.trim());

    try {
      await onSave({
        ...(initial?.id ? { id: initial.id } : {}),
        name: effectiveName,
        enabled: initial?.enabled ?? true,
        transport,
        host: effectiveHost,
        ...(isP2p
          ? {
              dshRemoteDeviceId: dshRemoteDeviceId.trim(),
              dshRemoteWebPort: parsedWebPort,
            }
          : {}),
        username: username.trim(),
        authMode,
        ...(authMode === "password" && password ? { password } : {}),
        ...(authMode === "identity" && identityPath.trim()
          ? { identityPath: identityPath.trim() }
          : {}),
        tools,
        placement,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      style={styles.modalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={initial ? t.remote.modal.editTitle : t.remote.modal.addTitle}
      data-testid="remote-server-modal"
    >
      <form style={styles.modalPanel} onSubmit={handleSubmit}>
        <h3 style={styles.title}>
          {initial ? t.remote.modal.editTitle : t.remote.modal.addTitle}
        </h3>

        <div style={styles.field}>
          <span style={styles.label}>{t.remote.modal.transport}</span>
          <div style={styles.row}>
            <button
              type="button"
              data-testid="remote-transport-direct"
              aria-pressed={transport === "direct"}
              style={transport === "direct" ? styles.primaryButton : styles.button}
              onClick={() => setTransport("direct")}
            >
              {t.remote.modal.transportDirect}
            </button>
            <button
              type="button"
              data-testid="remote-transport-p2p"
              aria-pressed={transport === "dsh-remote-p2p"}
              style={
                transport === "dsh-remote-p2p" ? styles.primaryButton : styles.button
              }
              onClick={() => setTransport("dsh-remote-p2p")}
            >
              {t.remote.modal.transportP2p}
            </button>
          </div>
        </div>

        <div style={styles.field}>
          <label style={styles.label} htmlFor="ar-remote-name">
            {t.remote.modal.name}
          </label>
          <input
            id="ar-remote-name"
            data-testid="remote-input-name"
            style={styles.input}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="prod-gpu"
          />
        </div>

        {transport === "dsh-remote-p2p" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {!dshRemoteClientAvailable && (
              <div style={styles.muted} data-testid="dsh-remote-client-unavailable">
                {t.remote.modal.dshClientUnavailable}
              </div>
            )}

            <div style={styles.field}>
              <div style={styles.rowBetween}>
                <label style={styles.label} htmlFor="ar-remote-dsh-device">
                  {t.remote.modal.dshDevice}
                </label>
                <button
                  type="button"
                  style={styles.button}
                  data-testid="remote-refresh-devices-btn"
                  disabled={loadingDevices || !dshRemoteClientAvailable}
                  onClick={() => void loadDevices()}
                >
                  {loadingDevices
                    ? t.remote.modal.loadingDevices
                    : t.remote.modal.refreshDevices}
                </button>
              </div>
              <select
                id="ar-remote-dsh-device"
                data-testid="remote-select-dsh-device"
                style={styles.input}
                required
                value={dshRemoteDeviceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setDshRemoteDeviceId(nextId);
                  const dev = devices.find((d) => d.id === nextId);
                  if (dev?.allowedPorts && dev.allowedPorts.length > 0) {
                    setDshRemoteWebPort(String(dev.allowedPorts[0]));
                  }
                }}
              >
                <option value="">
                  {devices.length === 0
                    ? t.remote.modal.noDevices
                    : t.remote.modal.dshDevicePlaceholder}
                </option>
                {dshRemoteDeviceId &&
                  !devices.some((d) => d.id === dshRemoteDeviceId) && (
                    <option value={dshRemoteDeviceId}>{dshRemoteDeviceId}</option>
                  )}
                {devices.map((dev) => (
                  <option key={dev.id} value={dev.id}>
                    {dev.name} ({dev.online ? t.remote.modal.deviceOnline : t.remote.modal.deviceOffline})
                  </option>
                ))}
              </select>
            </div>

            <div style={styles.grid3}>
              <div style={styles.field}>
                <label style={styles.label} htmlFor="ar-remote-dsh-port">
                  {t.remote.modal.dshWebPort}
                </label>
                <input
                  id="ar-remote-dsh-port"
                  data-testid="remote-input-dsh-web-port"
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  style={styles.input}
                  value={dshRemoteWebPort}
                  onChange={(e) => setDshRemoteWebPort(e.target.value)}
                />
              </div>
              <div style={styles.field}>
                <label style={styles.label} htmlFor="ar-remote-user">
                  {t.remote.modal.username}
                </label>
                <input
                  id="ar-remote-user"
                  data-testid="remote-input-username"
                  style={styles.input}
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="alice"
                />
              </div>
            </div>

            {selectedDevice?.allowedPorts && selectedDevice.allowedPorts.length > 0 && (
              <div style={styles.field}>
                <span style={styles.label}>{t.remote.modal.allowedPorts}</span>
                <div style={styles.row}>
                  {selectedDevice.allowedPorts.map((port) => (
                    <button
                      key={port}
                      type="button"
                      data-testid={`remote-port-chip-${port}`}
                      style={
                        Number(dshRemoteWebPort) === port
                          ? styles.primaryButton
                          : styles.button
                      }
                      onClick={() => setDshRemoteWebPort(String(port))}
                    >
                      :{port}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div style={styles.grid3}>
            <div style={styles.field}>
              <label style={styles.label} htmlFor="ar-remote-host">
                {t.remote.modal.host}
              </label>
              <input
                id="ar-remote-host"
                data-testid="remote-input-host"
                style={styles.input}
                required
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="127.0.0.1:2222"
              />
            </div>
            <div style={styles.field}>
              <label style={styles.label} htmlFor="ar-remote-user">
                {t.remote.modal.username}
              </label>
              <input
                id="ar-remote-user"
                data-testid="remote-input-username"
                style={styles.input}
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="alice"
              />
            </div>
          </div>
        )}

        <div style={styles.field}>
          <label style={styles.label} htmlFor="ar-remote-auth">
            {t.remote.modal.authMode}
          </label>
          <select
            id="ar-remote-auth"
            data-testid="remote-select-auth"
            style={styles.input}
            value={authMode}
            onChange={(e) => setAuthMode(e.target.value as RemoteAuthMode)}
          >
            <option value="password">{t.remote.modal.authPassword}</option>
            <option value="identity">{t.remote.modal.authIdentity}</option>
          </select>
        </div>

        {authMode === "password" ? (
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-remote-password">
              {t.remote.modal.password}
            </label>
            <input
              id="ar-remote-password"
              data-testid="remote-input-password"
              type="password"
              style={styles.input}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={initial ? t.remote.modal.passwordPlaceholder : ""}
            />
          </div>
        ) : (
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-remote-identity">
              {t.remote.modal.identityPath}
            </label>
            <input
              id="ar-remote-identity"
              data-testid="remote-input-identity"
              style={styles.input}
              value={identityPath}
              onChange={(e) => setIdentityPath(e.target.value)}
              placeholder="~/.ssh/id_ed25519"
            />
          </div>
        )}

        <div style={styles.grid3}>
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-remote-tools">
              {t.remote.modal.tools}
            </label>
            <select
              id="ar-remote-tools"
              data-testid="remote-select-tools"
              style={styles.input}
              value={tools}
              onChange={(e) => setTools(e.target.value as ToolsLocation)}
            >
              <option value="client">{t.local.toolsClient}</option>
              <option value="sandbox">{t.local.toolsSandbox}</option>
            </select>
          </div>
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-remote-placement">
              {t.remote.modal.placement}
            </label>
            <select
              id="ar-remote-placement"
              data-testid="remote-select-placement"
              style={styles.input}
              value={placement}
              onChange={(e) => setPlacement(e.target.value as AgentPlacement)}
            >
              <option value="outside">{t.remote.modal.placementOutside}</option>
              <option value="inside">{t.remote.modal.placementInside}</option>
            </select>
          </div>
        </div>

        {error && <div style={styles.alertDanger}>{error}</div>}

        <div style={{ ...styles.row, justifyContent: "flex-end" }}>
          <button
            type="button"
            style={styles.button}
            data-testid="remote-modal-cancel"
            onClick={onClose}
          >
            {t.remote.modal.cancel}
          </button>
          <button
            type="submit"
            style={styles.primaryButton}
            data-testid="remote-modal-save"
            disabled={busy}
          >
            {t.remote.modal.save}
          </button>
        </div>
      </form>
    </div>
  );
}

export function AgentRemoteSettingsPage({
  api,
  locale,
}: AgentRemoteSettingsPageProps): React.ReactElement {
  const t = React.useMemo(() => getLocaleBundle(locale), [locale]);
  const [snapshot, setSnapshot] = React.useState<PluginStateSnapshot | null>(null);
  const [binaryPathDraft, setBinaryPathDraft] = React.useState("");
  const [baseIpDraft, setBaseIpDraft] = React.useState("127.0.0.1");
  const [sshPortDraft, setSshPortDraft] = React.useState("2222");
  const [webPortDraft, setWebPortDraft] = React.useState("3000");
  const [busy, setBusy] = React.useState(false);
  const [probingId, setProbingId] = React.useState<string | null>(null);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const [modalOpen, setModalOpen] = React.useState(false);
  const [editingCard, setEditingCard] = React.useState<RemoteServerCard | null>(null);

  const syncDrafts = React.useCallback((next: PluginStateSnapshot) => {
    setSnapshot(next);
    setBinaryPathDraft(next.settings.binaryPath ?? "");
    setBaseIpDraft(next.settings.localServer.baseIp);
    setSshPortDraft(String(next.settings.localServer.sshPort));
    setWebPortDraft(String(next.settings.localServer.webPort));
  }, []);

  React.useEffect(() => {
    let active = true;
    void api
      .getState()
      .then((res) => {
        if (active) syncDrafts(res);
      })
      .catch((err) => {
        if (active) setErrorMsg(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [api, syncDrafts]);

  const runAction = async (fn: () => Promise<PluginStateSnapshot>) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await fn();
      syncDrafts(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      try {
        const refreshed = await api.getState();
        syncDrafts(refreshed);
      } catch {
        // Ignore refresh error
      }
    } finally {
      setBusy(false);
    }
  };

  const copyText = (key: string, text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1500);
  };

  if (!snapshot) {
    return (
      <div style={styles.root} data-testid="agent-remote-loading">
        <span style={styles.muted}>Loading…</span>
      </div>
    );
  }

  const { binary, localServer, settings, acpAdapterInstalled } = snapshot;
  const localCfg = settings.localServer;

  return (
    <div style={styles.root} data-testid="agent-remote-settings">
      {!acpAdapterInstalled && (
        <div style={styles.banner} data-testid="acp-adapter-missing-banner">
          <strong>{t.banner.acpAdapterMissingTitle}</strong>
          <span>{t.banner.acpAdapterMissingBody}</span>
          <div style={styles.row}>
            <code style={styles.code}>{ACP_INSTALL_CMD}</code>
            <button
              type="button"
              style={styles.button}
              onClick={() => copyText("acp-cmd", ACP_INSTALL_CMD)}
            >
              {copiedKey === "acp-cmd" ? t.banner.copied : t.banner.copyCommand}
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div style={styles.alertDanger} role="alert" data-testid="agent-remote-error">
          {errorMsg}
        </div>
      )}

      {/* 1. Binary status bar */}
      <section style={styles.card} data-testid="binary-status-section">
        <div style={styles.sectionHeader}>
          <h2 style={styles.title}>{t.binary.title}</h2>
          <div style={styles.row}>
            <span style={styles.badge} data-testid="binary-status-badge">
              {t.binary.status[binary.state]}
            </span>
            <span style={styles.muted}>
              {t.binary.version}: {binary.version}
              {binary.source ? ` · ${t.binary.source}: ${binary.source}` : ""}
            </span>
          </div>
        </div>

        {(binary.state === "downloading" ||
          binary.state === "verifying" ||
          binary.percent !== null) && (
          <div
            style={styles.progressTrack}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={binary.percent ?? 0}
            data-testid="binary-progress-bar"
          >
            <div
              style={{
                width: `${binary.percent ?? 0}%`,
                height: "100%",
                background: "var(--dsw-alias-brand-primary, #2563eb)",
                transition: "width 150ms ease",
              }}
            />
          </div>
        )}

        {binary.binaryPath && <code style={styles.code}>{binary.binaryPath}</code>}
        {binary.error && <div style={styles.alertDanger}>{binary.error}</div>}

        <div style={styles.row}>
          <input
            aria-label={t.binary.customPathLabel}
            data-testid="binary-path-input"
            style={{ ...styles.input, flex: 1, minWidth: "200px" }}
            value={binaryPathDraft}
            onChange={(e) => setBinaryPathDraft(e.target.value)}
            placeholder={t.binary.customPathPlaceholder}
          />
          <button
            type="button"
            style={styles.button}
            data-testid="binary-path-save"
            disabled={busy}
            onClick={() => void runAction(() => api.setBinaryPath(binaryPathDraft))}
          >
            {t.binary.savePath}
          </button>
          <button
            type="button"
            style={styles.primaryButton}
            data-testid="binary-ensure-btn"
            disabled={busy}
            onClick={() => void runAction(() => api.ensureBinary())}
          >
            {t.binary.ensure}
          </button>
        </div>
      </section>

      {/* 2. Local Server & Sandboxed Runtime */}
      <section style={styles.card} data-testid="local-server-section">
        <div style={styles.sectionHeader}>
          <div style={styles.row}>
            <StatusDot status={localServer.status} />
            <h2 style={styles.title}>{t.local.title}</h2>
            <span style={styles.badge} data-testid="local-server-status">
              {t.local.status[localServer.status]}
            </span>
          </div>
          {localServer.webUrl && (
            <a
              href={localServer.webUrl}
              target="_blank"
              rel="noreferrer"
              data-testid="local-web-url"
              style={{
                color: "var(--dsw-alias-brand-primary, #2563eb)",
                fontSize: "12px",
                fontWeight: 500,
              }}
            >
              {t.local.openDashboard} ({localServer.webUrl})
            </a>
          )}
        </div>

        <div style={styles.rowBetween}>
          <span>{t.local.enabled}</span>
          <AccessibleSwitch
            checked={localCfg.enabled}
            disabled={busy}
            label={t.local.enabled}
            testId="local-enabled-switch"
            onChange={(next) =>
              void runAction(() => api.updateLocalServer({ enabled: next }))
            }
          />
        </div>

        <div style={styles.grid3}>
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-local-ip">
              {t.local.baseIp}
            </label>
            <input
              id="ar-local-ip"
              data-testid="local-ip-input"
              style={styles.input}
              value={baseIpDraft}
              onChange={(e) => setBaseIpDraft(e.target.value)}
            />
          </div>
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-local-ssh-port">
              {t.local.sshPort}
            </label>
            <input
              id="ar-local-ssh-port"
              data-testid="local-ssh-port-input"
              type="number"
              style={styles.input}
              value={sshPortDraft}
              onChange={(e) => setSshPortDraft(e.target.value)}
            />
          </div>
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-local-web-port">
              {t.local.webPort}
            </label>
            <input
              id="ar-local-web-port"
              data-testid="local-web-port-input"
              type="number"
              style={styles.input}
              value={webPortDraft}
              onChange={(e) => setWebPortDraft(e.target.value)}
            />
          </div>
        </div>

        <div style={styles.rowBetween}>
          <span>{t.local.exposeLocalRuntime}</span>
          <AccessibleSwitch
            checked={localCfg.exposeLocalRuntime}
            disabled={busy}
            label={t.local.exposeLocalRuntime}
            testId="local-expose-switch"
            onChange={(next) =>
              void runAction(() => api.updateLocalServer({ exposeLocalRuntime: next }))
            }
          />
        </div>

        <div style={styles.rowBetween}>
          <span>{t.local.preferSandboxPlacement}</span>
          <AccessibleSwitch
            checked={localCfg.preferSandboxPlacement}
            disabled={busy}
            label={t.local.preferSandboxPlacement}
            testId="local-sandbox-switch"
            onChange={(next) =>
              void runAction(() =>
                api.updateLocalServer({ preferSandboxPlacement: next }),
              )
            }
          />
        </div>

        <div style={styles.rowBetween}>
          <label style={styles.label} htmlFor="ar-local-tools">
            {t.local.localTools}
          </label>
          <select
            id="ar-local-tools"
            data-testid="local-tools-select"
            style={styles.input}
            value={localCfg.localTools}
            disabled={busy}
            onChange={(e) =>
              void runAction(() =>
                api.updateLocalServer({ localTools: e.target.value as ToolsLocation }),
              )
            }
          >
            <option value="client">{t.local.toolsClient}</option>
            <option value="sandbox">{t.local.toolsSandbox}</option>
          </select>
        </div>

        <div style={styles.row}>
          <button
            type="button"
            style={styles.primaryButton}
            data-testid="local-apply-btn"
            disabled={busy}
            onClick={() =>
              void runAction(() =>
                api.updateLocalServer({
                  baseIp: baseIpDraft.trim() || "127.0.0.1",
                  sshPort: Number(sshPortDraft) || 2222,
                  webPort: Number(webPortDraft) || 3000,
                }),
              )
            }
          >
            {t.local.save}
          </button>
          <button
            type="button"
            style={styles.button}
            data-testid="local-refresh-agents-btn"
            disabled={busy}
            onClick={() => void runAction(() => api.probeLocalAgents())}
          >
            {t.local.refreshAgents}
          </button>
        </div>

        {snapshot.dshRemoteHost?.installed && (
          <div style={styles.rowBetween} data-testid="dsh-remote-host-bar">
            <span style={styles.label}>{t.local.dshRemoteTitle}</span>
            {snapshot.dshRemoteHost.loopbackPortAllowed ? (
              <span style={styles.badge} data-testid="dsh-remote-port-allowed-badge">
                {t.local.dshRemotePortAllowed} (:{localCfg.webPort})
              </span>
            ) : (
              <button
                type="button"
                style={styles.button}
                data-testid="dsh-remote-allow-port-btn"
                disabled={busy}
                onClick={() =>
                  void runAction(() => api.allowLocalPortInDshRemote())
                }
              >
                {t.local.dshRemoteAllowPort} (:{localCfg.webPort})
              </button>
            )}
          </div>
        )}

        {localServer.initialAdminPassword && (
          <div style={styles.rowBetween} data-testid="local-initial-password-box">
            <span style={styles.muted}>{t.local.initialPasswordLabel}</span>
            <div style={styles.row}>
              <code style={styles.code}>{localServer.initialAdminPassword}</code>
              <button
                type="button"
                style={styles.button}
                data-testid="copy-initial-password-btn"
                onClick={() =>
                  copyText("admin-pw", localServer.initialAdminPassword ?? "")
                }
              >
                {copiedKey === "admin-pw" ? t.banner.copied : t.local.copyPassword}
              </button>
            </div>
          </div>
        )}

        <div style={styles.field}>
          <span style={styles.label}>{t.local.detectedAgents}</span>
          {localServer.agents.length === 0 ? (
            <span style={styles.muted}>{t.local.noAgents}</span>
          ) : (
            <div style={styles.row} data-testid="local-agent-badges">
              {localServer.agents.map((agent) => (
                <span key={agent.id} style={styles.badge}>
                  {agent.name} ({agent.id})
                </span>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 3. Remote Server Cards CRUD */}
      <section style={styles.card} data-testid="remote-servers-section">
        <div style={styles.sectionHeader}>
          <h2 style={styles.title}>{t.remote.title}</h2>
          <button
            type="button"
            style={styles.primaryButton}
            data-testid="add-remote-server-btn"
            onClick={() => {
              setEditingCard(null);
              setModalOpen(true);
            }}
          >
            {t.remote.add}
          </button>
        </div>

        {settings.remoteServers.length === 0 ? (
          <span style={styles.muted} data-testid="remote-servers-empty">
            {t.remote.empty}
          </span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {settings.remoteServers.map((card) => (
              <div
                key={card.id}
                data-testid={`remote-card-${card.id}`}
                style={{
                  border: "1px solid var(--dsw-alias-border-default, #e2e8f0)",
                  borderRadius: "8px",
                  padding: "12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                <div style={styles.rowBetween}>
                  <div style={styles.row}>
                    <strong>{card.name}</strong>
                    <span style={styles.muted}>
                      {card.transport === "dsh-remote-p2p"
                        ? `${card.username}@${card.dshRemoteDeviceId ?? card.host}:${card.dshRemoteWebPort ?? 3000}`
                        : `${card.username}@${card.host}`}
                    </span>
                    {card.transport === "dsh-remote-p2p" && (
                      <span style={styles.badge}>P2P</span>
                    )}
                    <span style={styles.badge}>{card.authMode}</span>
                  </div>
                  <AccessibleSwitch
                    checked={card.enabled}
                    disabled={busy}
                    label={`${card.name} enabled`}
                    testId={`remote-toggle-${card.id}`}
                    onChange={(next) =>
                      void runAction(() => api.toggleRemoteServer(card.id, next))
                    }
                  />
                </div>

                {card.fingerprint && (
                  <span style={styles.muted}>SSH: {card.fingerprint}</span>
                )}

                {card.agents.length > 0 && (
                  <div style={styles.row}>
                    {card.agents.map((a) => (
                      <span key={a.id} style={styles.badge}>
                        {a.name}
                      </span>
                    ))}
                  </div>
                )}

                {card.fingerprintMismatch && (
                  <div
                    style={styles.alertDanger}
                    data-testid={`remote-mismatch-${card.id}`}
                  >
                    <strong>{t.remote.fingerprintMismatch}</strong>
                    <span>
                      Expected: {card.fingerprintMismatch.expected} / Got:{" "}
                      {card.fingerprintMismatch.observed}
                    </span>
                    <div>
                      <button
                        type="button"
                        style={styles.dangerButton}
                        data-testid={`remote-trust-btn-${card.id}`}
                        disabled={busy}
                        onClick={() =>
                          void runAction(() =>
                            api.probeRemoteServer(card.id, {
                              trustNewFingerprint: true,
                            }),
                          )
                        }
                      >
                        {t.remote.trustNewFingerprint}
                      </button>
                    </div>
                  </div>
                )}

                {card.lastError && !card.fingerprintMismatch && (
                  <div style={styles.alertDanger}>{card.lastError}</div>
                )}

                <div style={styles.row}>
                  <button
                    type="button"
                    style={styles.button}
                    data-testid={`remote-probe-${card.id}`}
                    disabled={busy || probingId === card.id}
                    onClick={() => {
                      setProbingId(card.id);
                      void runAction(() => api.probeRemoteServer(card.id)).finally(() =>
                        setProbingId(null),
                      );
                    }}
                  >
                    {probingId === card.id ? t.remote.probing : t.remote.probe}
                  </button>
                  <button
                    type="button"
                    style={styles.button}
                    data-testid={`remote-edit-${card.id}`}
                    disabled={busy}
                    onClick={() => {
                      setEditingCard(card);
                      setModalOpen(true);
                    }}
                  >
                    {t.remote.edit}
                  </button>
                  <button
                    type="button"
                    style={styles.dangerButton}
                    data-testid={`remote-delete-${card.id}`}
                    disabled={busy}
                    onClick={() =>
                      void runAction(() => api.deleteRemoteServer(card.id))
                    }
                  >
                    {t.remote.delete}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {modalOpen && (
        <RemoteServerModal
          initial={editingCard}
          t={t}
          busy={busy}
          dshRemoteClientAvailable={Boolean(snapshot.dshRemoteClient?.available)}
          onListDevices={() => api.listDshRemoteDevices()}
          onClose={() => setModalOpen(false)}
          onSave={async (input) => {
            await runAction(() => api.saveRemoteServer(input));
          }}
        />
      )}
    </div>
  );
}
