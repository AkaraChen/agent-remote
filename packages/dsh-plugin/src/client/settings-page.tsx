import * as React from "react";
import {
  Button,
  IconCopyOutlineRegular,
  IconLinkOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
  type StateDotState,
} from "@deepseek-ai/dsh-client-ui-primitives/client";
import {
  buildDirectShareUri,
  buildP2pShareUri,
  isAgentRemoteShareUri,
  parseAgentRemoteShareUri,
} from "../shared/share-uri.ts";
import type {
  AgentPlacement,
  AgentRemoteRpcApi,
  DshRemoteDeviceInfo,
  NetworkInterfaceOption,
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
const CUSTOM_IP_VALUE = "__custom__";

const styles = {
  root: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
    color: "var(--dsw-alias-label-primary)",
    fontSize: "13px",
    lineHeight: 1.5,
  },
  card: {
    background: "var(--dsw-alias-settings-card-fill)",
    border: "0.5px solid var(--dsw-alias-settings-card-stroke)",
    borderRadius: "var(--dsw-radius-xl, 12px)",
    padding: "16px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
  },
  compactCard: {
    background: "var(--dsw-alias-settings-card-fill)",
    border: "0.5px solid var(--dsw-alias-settings-card-stroke)",
    borderRadius: "var(--dsw-radius-xl, 12px)",
    padding: "12px 16px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "10px",
  },
  subPanel: {
    background: "var(--dsw-alias-bg-module-platform)",
    borderRadius: "8px",
    padding: "12px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "10px",
  },
  divider: {
    height: "0.5px",
    background: "var(--dsw-alias-border-l2)",
    width: "100%",
  },
  sectionHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    flexWrap: "wrap" as const,
  },
  title: {
    margin: 0,
    fontSize: "14px",
    fontWeight: 600,
    color: "var(--dsw-alias-label-primary)",
  },
  muted: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-secondary)",
  },
  tertiary: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-tertiary)",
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
    gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
    gap: "10px",
  },
  grid2: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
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
    color: "var(--dsw-alias-label-secondary)",
    whiteSpace: "nowrap" as const,
  },
  select: {
    padding: "6px 10px",
    borderRadius: "8px",
    border: "0.5px solid var(--dsw-alias-border-l3)",
    background: "var(--dsw-specific-input-major)",
    color: "var(--dsw-alias-label-primary)",
    colorScheme: "light dark" as const,
    fontSize: "13px",
    outline: "none",
    height: "36px",
  },
  code: {
    fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
    fontSize: "12px",
    background: "var(--dsw-alias-bg-module-platform)",
    color: "var(--dsw-alias-label-primary)",
    padding: "4px 8px",
    borderRadius: "6px",
    wordBreak: "break-all" as const,
  },
  monoAddress: {
    fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
    fontSize: "12px",
    color: "var(--dsw-alias-label-secondary)",
  },
  link: {
    color: "var(--dsw-alias-link)",
    fontSize: "12px",
    fontWeight: 500,
    textDecoration: "none",
  },
  progressTrack: {
    width: "100%",
    height: "4px",
    borderRadius: "999px",
    background: "var(--dsw-alias-bg-module-platform)",
    overflow: "hidden" as const,
  },
  warnBanner: {
    background: "var(--dsw-alias-settings-card-fill)",
    border: "0.5px solid var(--dsw-alias-state-warn-label)",
    borderRadius: "var(--dsw-radius-xl, 12px)",
    padding: "12px 16px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
  },
  warnText: {
    color: "var(--dsw-alias-state-warn-label)",
    fontSize: "12px",
    fontWeight: 500,
  },
  errorBanner: {
    background: "var(--dsw-alias-settings-card-fill)",
    border: "0.5px solid var(--dsw-alias-state-error-primary)",
    color: "var(--dsw-alias-state-error-primary)",
    borderRadius: "8px",
    padding: "10px 12px",
    fontSize: "12px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
  },
  errorText: {
    color: "var(--dsw-alias-state-error-primary)",
    fontSize: "12px",
  },
  remoteRow: {
    border: "0.5px solid var(--dsw-alias-border-l2)",
    borderRadius: "10px",
    padding: "12px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
  },
  modalForm: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
  },
};

function getBinaryStateDot(
  state: PluginStateSnapshot["binary"]["state"],
): StateDotState {
  switch (state) {
    case "ready":
      return "done";
    case "downloading":
    case "verifying":
    case "checking":
      return "ongoing";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

function getLocalStatusDot(
  status: PluginStateSnapshot["localServer"]["status"],
): StateDotState {
  switch (status) {
    case "running":
      return "done";
    case "starting":
      return "ongoing";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

function getRemoteCardDot(card: RemoteServerCard): StateDotState {
  if (card.fingerprintMismatch) return "warning";
  if (card.lastError) return "error";
  if (!card.enabled) return "idle";
  if (card.agents.length > 0 || card.fingerprint) return "done";
  return "idle";
}

function RemoteServerModal({
  open,
  initial,
  t,
  busy,
  dshRemoteClientAvailable,
  onListDevices,
  onClose,
  onSave,
}: {
  open: boolean;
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
  const [fingerprint, setFingerprint] = React.useState(initial?.fingerprint ?? "");
  const [tools, setTools] = React.useState<ToolsLocation>(initial?.tools ?? "client");
  const [placement, setPlacement] = React.useState<AgentPlacement>(
    initial?.placement ?? "outside",
  );
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [pasteNotice, setPasteNotice] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const showTransportToggle =
    dshRemoteClientAvailable || transport === "dsh-remote-p2p";

  const applyShareUri = React.useCallback(
    (raw: string): boolean => {
      const parsed = parseAgentRemoteShareUri(raw);
      if (!parsed) return false;
      setTransport(parsed.transport);
      if (parsed.transport === "dsh-remote-p2p") {
        setDshRemoteDeviceId(parsed.dshRemoteDeviceId ?? "");
        setDshRemoteWebPort(String(parsed.dshRemoteWebPort ?? 3000));
        setHost(parsed.host);
      } else {
        setHost(parsed.host);
      }
      setUsername(parsed.username);
      if (parsed.name) {
        setName(parsed.name);
      } else if (!name.trim()) {
        setName(parsed.dshRemoteDeviceId ?? parsed.host);
      }
      if (parsed.fingerprint) {
        setFingerprint(parsed.fingerprint);
      }
      if (parsed.tools) {
        setTools(parsed.tools);
      }
      if (parsed.placement) {
        setPlacement(parsed.placement);
      }
      setPasteNotice(t.remote.modal.pasteApplied);
      setError(null);
      return true;
    },
    [name, t.remote.modal.pasteApplied],
  );

  const handlePasteShareLink = async () => {
    setError(null);
    setPasteNotice(null);
    try {
      const text =
        typeof navigator !== "undefined" && navigator.clipboard?.readText
          ? await navigator.clipboard.readText()
          : "";
      if (!text || !applyShareUri(text)) {
        setError(t.remote.modal.pasteInvalid);
      }
    } catch {
      setError(t.remote.modal.pasteInvalid);
    }
  };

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
    if (open && transport === "dsh-remote-p2p" && dshRemoteClientAvailable) {
      void loadDevices();
    }
  }, [open, transport, dshRemoteClientAvailable, loadDevices]);

  const selectedDevice = devices.find((d) => d.id === dshRemoteDeviceId);

  const submitForm = async () => {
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
        ...(fingerprint.trim() ? { fingerprint: fingerprint.trim() } : {}),
        tools,
        placement,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitForm();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={initial ? t.remote.modal.editTitle : t.remote.modal.addTitle}
      closeLabel={t.remote.modal.close}
      footer={
        <div style={{ ...styles.row, justifyContent: "flex-end" }}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="remote-modal-cancel"
            onClick={onClose}
          >
            {t.remote.modal.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="remote-modal-save"
            disabled={busy}
            onClick={() => void submitForm()}
          >
            {t.remote.modal.save}
          </Button>
        </div>
      }
    >
      <form
        style={styles.modalForm}
        data-testid="remote-server-modal"
        onSubmit={handleSubmit}
      >
        {showTransportToggle && (
          <div style={styles.field} data-testid="remote-transport-section">
            <SegmentedControl
              id="ar-remote-transport"
              label={t.remote.modal.transport}
              value={transport}
              options={[
                { value: "direct", label: t.remote.modal.transportDirect },
                { value: "dsh-remote-p2p", label: t.remote.modal.transportP2p },
              ]}
              onChange={(next) => setTransport(next)}
            />
          </div>
        )}

        {pasteNotice && (
          <div style={styles.muted} data-testid="remote-paste-notice">
            {pasteNotice}
          </div>
        )}

        {fingerprint && (
          <div style={styles.row} data-testid="remote-preset-fingerprint">
            <span style={styles.label}>{t.remote.modal.fingerprintPreset}:</span>
            <Tag tone="outline">{fingerprint}</Tag>
          </div>
        )}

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
                <div style={styles.row}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    icon={<IconLinkOutlineRegular size={13} />}
                    data-testid="remote-paste-uri-btn"
                    onClick={() => void handlePasteShareLink()}
                  >
                    {t.remote.modal.pasteShareLink}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="remote-refresh-devices-btn"
                    disabled={loadingDevices || !dshRemoteClientAvailable}
                    onClick={() => void loadDevices()}
                  >
                    {loadingDevices
                      ? t.remote.modal.loadingDevices
                      : t.remote.modal.refreshDevices}
                  </Button>
                </div>
              </div>
              <select
                id="ar-remote-dsh-device"
                data-testid="remote-select-dsh-device"
                style={styles.select}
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
                    {dev.name} (
                    {dev.online
                      ? t.remote.modal.deviceOnline
                      : t.remote.modal.deviceOffline}
                    )
                  </option>
                ))}
              </select>
            </div>

            <div style={styles.grid2}>
              <div style={styles.field}>
                <label style={styles.label} htmlFor="ar-remote-dsh-port">
                  {t.remote.modal.dshWebPort}
                </label>
                <Input
                  id="ar-remote-dsh-port"
                  data-testid="remote-input-dsh-web-port"
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  value={dshRemoteWebPort}
                  onChange={(e) => setDshRemoteWebPort(e.target.value)}
                />
              </div>
              <div style={styles.field}>
                <label style={styles.label} htmlFor="ar-remote-user">
                  {t.remote.modal.username}
                </label>
                <Input
                  id="ar-remote-user"
                  data-testid="remote-input-username"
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
                    <Button
                      key={port}
                      type="button"
                      variant={
                        Number(dshRemoteWebPort) === port ? "primary" : "outline"
                      }
                      size="sm"
                      data-testid={`remote-port-chip-${port}`}
                      onClick={() => setDshRemoteWebPort(String(port))}
                    >
                      :{port}
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            <div style={styles.field}>
              <div style={styles.rowBetween}>
                <label style={styles.label} htmlFor="ar-remote-host">
                  {t.remote.modal.host}
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  icon={<IconLinkOutlineRegular size={13} />}
                  data-testid="remote-paste-uri-btn"
                  onClick={() => void handlePasteShareLink()}
                >
                  {t.remote.modal.pasteShareLink}
                </Button>
              </div>
              <Input
                id="ar-remote-host"
                data-testid="remote-input-host"
                required
                value={host}
                onPaste={(e) => {
                  const pasted = e.clipboardData?.getData("text") ?? "";
                  if (isAgentRemoteShareUri(pasted) && applyShareUri(pasted)) {
                    e.preventDefault();
                  }
                }}
                onChange={(e) => {
                  const next = e.target.value;
                  if (isAgentRemoteShareUri(next) && applyShareUri(next)) {
                    return;
                  }
                  setHost(next);
                }}
                placeholder={t.remote.modal.hostPlaceholder}
              />
            </div>

            <div style={styles.field}>
              <label style={styles.label} htmlFor="ar-remote-user">
                {t.remote.modal.username}
              </label>
              <Input
                id="ar-remote-user"
                data-testid="remote-input-username"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="alice"
              />
            </div>
          </>
        )}

        {authMode === "password" ? (
          <div style={styles.field}>
            <div style={styles.rowBetween}>
              <label style={styles.label} htmlFor="ar-remote-password">
                {t.remote.modal.password}
              </label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="remote-auth-mode-toggle"
                onClick={() => setAuthMode("identity")}
              >
                {t.remote.modal.switchToIdentity}
              </Button>
            </div>
            <Input
              id="ar-remote-password"
              data-testid="remote-input-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={initial ? t.remote.modal.passwordPlaceholder : ""}
            />
          </div>
        ) : (
          <div style={styles.field}>
            <div style={styles.rowBetween}>
              <label style={styles.label} htmlFor="ar-remote-identity">
                {t.remote.modal.identityPath}
              </label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="remote-auth-mode-toggle"
                onClick={() => setAuthMode("password")}
              >
                {t.remote.modal.switchToPassword}
              </Button>
            </div>
            <Input
              id="ar-remote-identity"
              data-testid="remote-input-identity"
              value={identityPath}
              onChange={(e) => setIdentityPath(e.target.value)}
              placeholder="~/.ssh/id_ed25519"
            />
          </div>
        )}

        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="remote-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            {advancedOpen ? "▾" : "▸"} {t.remote.modal.advancedOptions}
          </Button>
        </div>

        {advancedOpen && (
          <div style={styles.subPanel} data-testid="remote-advanced-panel">
            <div style={styles.field}>
              <label style={styles.label} htmlFor="ar-remote-name">
                {t.remote.modal.name}
              </label>
              <Input
                id="ar-remote-name"
                data-testid="remote-input-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="prod-gpu"
              />
            </div>
            <div style={styles.field}>
              <span style={styles.label}>{t.remote.modal.tools}</span>
              <SegmentedControl
                id="ar-remote-tools"
                label={t.remote.modal.tools}
                value={tools}
                options={[
                  { value: "client", label: t.local.toolsClient },
                  { value: "sandbox", label: t.local.toolsSandbox },
                ]}
                onChange={(next) => setTools(next)}
              />
            </div>
            <div style={styles.field}>
              <span style={styles.label}>{t.remote.modal.placement}</span>
              <SegmentedControl
                id="ar-remote-placement"
                label={t.remote.modal.placement}
                value={placement}
                options={[
                  { value: "outside", label: t.remote.modal.placementOutside },
                  { value: "inside", label: t.remote.modal.placementInside },
                ]}
                onChange={(next) => setPlacement(next)}
              />
            </div>
          </div>
        )}

        {error && <div style={styles.errorBanner}>{error}</div>}
      </form>
    </Modal>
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
  const [customIpMode, setCustomIpMode] = React.useState(false);
  const [sshPortDraft, setSshPortDraft] = React.useState("2222");
  const [webPortDraft, setWebPortDraft] = React.useState("3000");
  const [editingPorts, setEditingPorts] = React.useState(false);
  const [shareTarget, setShareTarget] = React.useState("");
  const [p2pDevices, setP2pDevices] = React.useState<DshRemoteDeviceInfo[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [installingAcp, setInstallingAcp] = React.useState(false);
  const [probingId, setProbingId] = React.useState<string | null>(null);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [modalOpen, setModalOpen] = React.useState(false);
  const [editingCard, setEditingCard] = React.useState<RemoteServerCard | null>(null);
  const [binaryExpanded, setBinaryExpanded] = React.useState(false);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const syncDrafts = React.useCallback((next: PluginStateSnapshot) => {
    setSnapshot(next);
    setBinaryPathDraft(next.settings.binaryPath ?? "");
    const nextIp = next.settings.localServer.baseIp;
    setBaseIpDraft(nextIp);
    const knownIps = new Set(
      (next.networkInterfaces ?? []).map((iface) => iface.address),
    );
    setCustomIpMode(knownIps.size > 0 && !knownIps.has(nextIp));
    setSshPortDraft(String(next.settings.localServer.sshPort));
    setWebPortDraft(String(next.settings.localServer.webPort));
  }, []);

  React.useEffect(() => {
    if (
      snapshot?.settings.localServer.enabled &&
      snapshot.localServer.status === "running" &&
      snapshot.settings.localServer.baseIp === "0.0.0.0" &&
      snapshot.dshRemoteClient?.available
    ) {
      void api
        .listDshRemoteDevices()
        .then((list) => setP2pDevices(list))
        .catch(() => {});
    }
  }, [
    api,
    snapshot?.settings.localServer.enabled,
    snapshot?.localServer.status,
    snapshot?.settings.localServer.baseIp,
    snapshot?.dshRemoteClient?.available,
  ]);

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

  const runAction = async (fn: () => Promise<PluginStateSnapshot>): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await fn();
      syncDrafts(next);
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      try {
        const refreshed = await api.getState();
        syncDrafts(refreshed);
      } catch {
        // Ignore refresh error
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const copyText = (key: string, text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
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

  const showTopBinaryAlert =
    binary.state === "downloading" ||
    binary.state === "verifying" ||
    binary.state === "error";

  const showBinaryFooter =
    showTopBinaryAlert || Boolean(settings.binaryPath?.trim());

  const showPortsEditor = editingPorts || localServer.status === "error";

  return (
    <div style={styles.root} data-testid="agent-remote-settings">
      {!acpAdapterInstalled && (
        <div style={styles.warnBanner} data-testid="acp-adapter-missing-banner">
          <div style={styles.warnText}>{t.banner.acpAdapterMissingTitle}</div>
          <div style={styles.row}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="install-acp-adapter-btn"
              disabled={busy || installingAcp}
              onClick={() => {
                setInstallingAcp(true);
                void runAction(() => api.installAcpAdapter()).finally(() =>
                  setInstallingAcp(false),
                );
              }}
            >
              {installingAcp ? t.banner.installing : t.banner.installAcpAdapter}
            </Button>
            <code style={styles.code}>{ACP_INSTALL_CMD}</code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => copyText("acp-cmd", ACP_INSTALL_CMD)}
            >
              {copiedKey === "acp-cmd" ? t.banner.copied : t.banner.copyCommand}
            </Button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div style={styles.errorBanner} role="alert" data-testid="agent-remote-error">
          {errorMsg}
        </div>
      )}

      {showTopBinaryAlert && (
        <section style={styles.compactCard} data-testid="binary-alert-bar">
          <div style={styles.rowBetween}>
            <div style={styles.row}>
              <StateDot state={getBinaryStateDot(binary.state)} />
              <span style={{ fontWeight: 500 }}>
                {t.binary.title} · {t.binary.status[binary.state]}
                {binary.percent !== null && binary.state !== "error"
                  ? ` (${binary.percent}%)`
                  : ""}
              </span>
            </div>
            {binary.state === "error" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="binary-retry-btn"
                disabled={busy}
                onClick={() => void runAction(() => api.ensureBinary())}
              >
                {t.binary.retry}
              </Button>
            )}
          </div>
          {(binary.state === "downloading" || binary.state === "verifying") && (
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
                  background: "var(--dsw-alias-link)",
                  transition: "width 150ms ease",
                }}
              />
            </div>
          )}
          {binary.error && <div style={styles.errorText}>{binary.error}</div>}
        </section>
      )}

      {/* 1. Remote Servers */}
      <section style={styles.card} data-testid="remote-servers-section">
        <div style={styles.sectionHeader}>
          <h2 style={styles.title}>{t.remote.title}</h2>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="add-remote-server-btn"
            onClick={() => {
              setEditingCard(null);
              setModalOpen(true);
            }}
          >
            {t.remote.add}
          </Button>
        </div>

        {settings.remoteServers.length === 0 ? (
          <span style={styles.tertiary} data-testid="remote-servers-empty">
            {t.remote.empty}
          </span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {settings.remoteServers.map((card) => (
              <div
                key={card.id}
                data-testid={`remote-card-${card.id}`}
                style={styles.remoteRow}
              >
                <div style={styles.rowBetween}>
                  <div style={{ ...styles.row, minWidth: 0, flex: "1 1 200px" }}>
                    <StateDot state={getRemoteCardDot(card)} />
                    <strong style={{ fontWeight: 600 }}>{card.name}</strong>
                    <span style={styles.monoAddress}>
                      {card.transport === "dsh-remote-p2p"
                        ? `${card.username}@${card.dshRemoteDeviceId ?? card.host}:${card.dshRemoteWebPort ?? 3000}`
                        : `${card.username}@${card.host}`}
                    </span>
                    {card.transport === "dsh-remote-p2p" && (
                      <Tag tone="info">P2P</Tag>
                    )}
                  </div>

                  <div style={styles.row}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid={`remote-probe-${card.id}`}
                      disabled={busy || probingId === card.id}
                      onClick={() => {
                        setProbingId(card.id);
                        void runAction(() => api.probeRemoteServer(card.id)).finally(
                          () => setProbingId(null),
                        );
                      }}
                    >
                      {probingId === card.id ? t.remote.probing : t.remote.probe}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid={`remote-edit-${card.id}`}
                      disabled={busy}
                      onClick={() => {
                        setEditingCard(card);
                        setModalOpen(true);
                      }}
                    >
                      {t.remote.edit}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      style={{ color: "var(--dsw-alias-state-error-primary)" }}
                      data-testid={`remote-delete-${card.id}`}
                      disabled={busy}
                      onClick={() =>
                        void runAction(() => api.deleteRemoteServer(card.id))
                      }
                    >
                      {t.remote.delete}
                    </Button>
                    <span data-testid={`remote-toggle-${card.id}`}>
                      <Switch
                        checked={card.enabled}
                        disabled={busy}
                        label={`${card.name} enabled`}
                        onChange={(next) =>
                          void runAction(() => api.toggleRemoteServer(card.id, next))
                        }
                      />
                    </span>
                  </div>
                </div>

                {card.agents.length > 0 && (
                  <div style={styles.row}>
                    {card.agents.map((a) => (
                      <Tag key={a.id} tone="neutral">
                        {a.name}
                      </Tag>
                    ))}
                  </div>
                )}

                {card.fingerprintMismatch && (
                  <div
                    style={styles.errorBanner}
                    data-testid={`remote-mismatch-${card.id}`}
                  >
                    <strong>{t.remote.fingerprintMismatch}</strong>
                    <span style={styles.monoAddress}>
                      Expected: {card.fingerprintMismatch.expected} / Got:{" "}
                      {card.fingerprintMismatch.observed}
                    </span>
                    <div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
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
                      </Button>
                    </div>
                  </div>
                )}

                {card.lastError && !card.fingerprintMismatch && (
                  <div style={styles.errorText}>{card.lastError}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2A. Share This Device */}
      <section style={styles.card} data-testid="local-gateway-card">
        <div style={styles.rowBetween}>
          <h2 style={styles.title}>{t.local.gatewayTitle}</h2>
          <span data-testid="local-enabled-switch">
            <Switch
              checked={localCfg.enabled}
              disabled={busy}
              label={t.local.enabled}
              onChange={(next) => {
                if (!next) setEditingPorts(false);
                void runAction(() => api.updateLocalServer({ enabled: next }));
              }}
            />
          </span>
        </div>

        {localCfg.enabled && (() => {
          const networkInterfaces: NetworkInterfaceOption[] =
            snapshot.networkInterfaces && snapshot.networkInterfaces.length > 0
              ? snapshot.networkInterfaces
              : [
                  {
                    address: "127.0.0.1",
                    label: "127.0.0.1",
                    interfaceName: "lo",
                    kind: "loopback",
                  },
                  {
                    address: "0.0.0.0",
                    label: "0.0.0.0",
                    interfaceName: "any",
                    kind: "any",
                  },
                ];

          const formatInterfaceLabel = (iface: NetworkInterfaceOption): string => {
            if (iface.kind === "loopback") return t.local.interfaceLoopback;
            if (iface.kind === "any") return t.local.interfaceAll;
            return iface.label;
          };

          const selectedIfaceValue =
            customIpMode ||
            !networkInterfaces.some((i) => i.address === baseIpDraft)
              ? CUSTOM_IP_VALUE
              : baseIpDraft;

          const shareHostCandidates = networkInterfaces.filter(
            (i) => i.kind !== "any",
          );
          const defaultShareOption =
            shareHostCandidates.find((i) => i.kind === "tailscale")?.address ??
            shareHostCandidates.find((i) => i.kind === "lan")?.address ??
            shareHostCandidates.find((i) => i.kind === "wan")?.address ??
            "127.0.0.1";
          const effectiveShareTarget = shareTarget || defaultShareOption;

          const computeShareUri = (): string => {
            if (localCfg.baseIp === "0.0.0.0") {
              if (effectiveShareTarget.startsWith("p2p:")) {
                const deviceId = effectiveShareTarget.slice("p2p:".length);
                return buildP2pShareUri({
                  deviceId,
                  webPort: localCfg.webPort,
                  username: "admin",
                  fingerprint: localServer.sshFingerprint,
                });
              }
              return buildDirectShareUri({
                host: effectiveShareTarget,
                sshPort: localCfg.sshPort,
                username: "admin",
                fingerprint: localServer.sshFingerprint,
              });
            }
            return buildDirectShareUri({
              host: localCfg.baseIp,
              sshPort: localCfg.sshPort,
              username: "admin",
              fingerprint: localServer.sshFingerprint,
            });
          };

          return (
            <div style={styles.subPanel} data-testid="local-gateway-details">
              <div style={styles.rowBetween}>
                <div style={styles.row}>
                  <StateDot state={getLocalStatusDot(localServer.status)} />
                  <span style={styles.monoAddress} data-testid="local-ports-summary">
                    {localCfg.baseIp} · SSH {localCfg.sshPort} · Web {localCfg.webPort}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="local-edit-ports-toggle"
                    onClick={() => setEditingPorts((prev) => !prev)}
                  >
                    {t.local.editPorts}
                  </Button>
                </div>

                {localServer.status === "running" && (
                  <div style={styles.row} data-testid="local-share-link-bar">
                    {localCfg.baseIp === "0.0.0.0" && (
                      <select
                        aria-label={t.local.shareTarget}
                        data-testid="share-target-select"
                        style={styles.select}
                        value={effectiveShareTarget}
                        onChange={(e) => setShareTarget(e.target.value)}
                      >
                        {shareHostCandidates.map((iface) => (
                          <option key={iface.address} value={iface.address}>
                            {formatInterfaceLabel(iface)}
                          </option>
                        ))}
                        {p2pDevices.map((dev) => (
                          <option key={`p2p:${dev.id}`} value={`p2p:${dev.id}`}>
                            P2P: {dev.name} ({dev.id})
                          </option>
                        ))}
                      </select>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      icon={<IconCopyOutlineRegular size={13} />}
                      data-testid="copy-share-link-btn"
                      onClick={() => copyText("share-uri", computeShareUri())}
                    >
                      {copiedKey === "share-uri"
                        ? t.local.shareLinkCopied
                        : t.local.copyShareLink}
                    </Button>
                    {localServer.webUrl && (
                      <a
                        href={localServer.webUrl}
                        target="_blank"
                        rel="noreferrer"
                        data-testid="local-web-url"
                        style={styles.link}
                      >
                        {t.local.openDashboard}
                      </a>
                    )}
                  </div>
                )}
              </div>

              {showPortsEditor && (
                <>
                  <div style={styles.divider} />
                  <div
                    style={{ display: "flex", flexDirection: "column", gap: "10px" }}
                    data-testid="local-ports-editor"
                  >
                    <div style={styles.grid3}>
                      <div style={styles.field}>
                        <label style={styles.label} htmlFor="ar-local-ip-select">
                          {t.local.baseIp}
                        </label>
                        <select
                          id="ar-local-ip-select"
                          data-testid="local-ip-select"
                          style={styles.select}
                          value={selectedIfaceValue}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === CUSTOM_IP_VALUE) {
                              setCustomIpMode(true);
                            } else {
                              setCustomIpMode(false);
                              setBaseIpDraft(val);
                            }
                          }}
                        >
                          {networkInterfaces.map((iface) => (
                            <option key={iface.address} value={iface.address}>
                              {formatInterfaceLabel(iface)}
                            </option>
                          ))}
                          <option value={CUSTOM_IP_VALUE}>
                            {t.local.interfaceCustom}
                          </option>
                        </select>
                        {selectedIfaceValue === CUSTOM_IP_VALUE && (
                          <Input
                            id="ar-local-ip"
                            data-testid="local-ip-input"
                            value={baseIpDraft}
                            onChange={(e) => setBaseIpDraft(e.target.value)}
                            placeholder={t.local.customIpPlaceholder}
                          />
                        )}
                      </div>
                      <div style={styles.field}>
                        <label style={styles.label} htmlFor="ar-local-ssh-port">
                          {t.local.sshPort}
                        </label>
                        <Input
                          id="ar-local-ssh-port"
                          data-testid="local-ssh-port-input"
                          type="number"
                          value={sshPortDraft}
                          onChange={(e) => setSshPortDraft(e.target.value)}
                        />
                      </div>
                      <div style={styles.field}>
                        <label style={styles.label} htmlFor="ar-local-web-port">
                          {t.local.webPort}
                        </label>
                        <Input
                          id="ar-local-web-port"
                          data-testid="local-web-port-input"
                          type="number"
                          value={webPortDraft}
                          onChange={(e) => setWebPortDraft(e.target.value)}
                        />
                      </div>
                    </div>

                    <div style={styles.row}>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        data-testid="local-apply-ports-btn"
                        disabled={busy}
                        onClick={() => {
                          void runAction(() =>
                            api.updateLocalServer({
                              baseIp: baseIpDraft.trim() || "127.0.0.1",
                              sshPort: Number(sshPortDraft) || 2222,
                              webPort: Number(webPortDraft) || 3000,
                            }),
                          ).then((ok) => {
                            if (ok) setEditingPorts(false);
                          });
                        }}
                      >
                        {t.local.applyPorts}
                      </Button>
                    </div>
                  </div>
                </>
              )}

              {localServer.error && (
                <div style={styles.errorText}>{localServer.error}</div>
              )}

              {localServer.initialAdminPassword && (
                <>
                  <div style={styles.divider} />
                  <div
                    style={styles.rowBetween}
                    data-testid="local-initial-password-box"
                  >
                    <span style={styles.muted}>{t.local.initialPasswordLabel}</span>
                    <div style={styles.row}>
                      <code style={styles.code}>
                        {localServer.initialAdminPassword}
                      </code>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="copy-initial-password-btn"
                        onClick={() =>
                          copyText("admin-pw", localServer.initialAdminPassword ?? "")
                        }
                      >
                        {copiedKey === "admin-pw"
                          ? t.banner.copied
                          : t.local.copyPassword}
                      </Button>
                    </div>
                  </div>
                </>
              )}

              {snapshot.dshRemoteHost?.installed && (
                <>
                  <div style={styles.divider} />
                  <div style={styles.rowBetween} data-testid="dsh-remote-host-bar">
                    <span style={styles.label}>{t.local.dshRemoteTitle}</span>
                    {snapshot.dshRemoteHost.loopbackPortAllowed ? (
                      <span data-testid="dsh-remote-port-allowed-badge">
                        <Tag tone="success">
                          {t.local.dshRemotePortAllowed} (:{localCfg.webPort})
                        </Tag>
                      </span>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="dsh-remote-allow-port-btn"
                        disabled={busy}
                        onClick={() =>
                          void runAction(() => api.allowLocalPortInDshRemote())
                        }
                      >
                        {t.local.dshRemoteAllowPort} (:{localCfg.webPort})
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })()}
      </section>

      {/* 2B. Local Agents */}
      <section style={styles.card} data-testid="local-runtime-card">
        <div style={styles.rowBetween}>
          <h2 style={styles.title}>{t.local.runtimeTitle}</h2>
          <span data-testid="local-expose-switch">
            <Switch
              checked={localCfg.exposeLocalRuntime}
              disabled={busy}
              label={t.local.exposeLocalRuntime}
              onChange={(next) =>
                void runAction(() =>
                  api.updateLocalServer({ exposeLocalRuntime: next }),
                )
              }
            />
          </span>
        </div>

        {localCfg.exposeLocalRuntime && (
          <div style={styles.subPanel} data-testid="local-runtime-details">
            <div style={styles.rowBetween}>
              {localServer.agents.length === 0 ? (
                <span style={styles.tertiary}>{t.local.noAgents}</span>
              ) : (
                <div style={styles.row} data-testid="local-agent-badges">
                  {localServer.agents.map((agent) => (
                    <Tag key={agent.id} tone="outline">
                      {agent.name}
                    </Tag>
                  ))}
                </div>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="local-refresh-agents-btn"
                disabled={busy}
                onClick={() => void runAction(() => api.probeLocalAgents())}
              >
                {t.local.refreshAgents}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* 3. Binary Runtime footer ONLY when non-ready/error or custom binaryPath set */}
      {showBinaryFooter && (
        <section style={styles.compactCard} data-testid="binary-footer-section">
          <div style={styles.rowBetween}>
            <div style={styles.row} data-testid="binary-status-summary">
              <StateDot state={getBinaryStateDot(binary.state)} />
              <span style={styles.muted}>
                {t.binary.title} · v{binary.version} {t.binary.status[binary.state]}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="binary-expand-btn"
              aria-expanded={binaryExpanded}
              onClick={() => setBinaryExpanded((prev) => !prev)}
            >
              {binaryExpanded ? t.binary.collapse : t.binary.expand}
            </Button>
          </div>

          {binaryExpanded && (
            <div style={styles.subPanel} data-testid="binary-details">
              {binary.binaryPath && (
                <div style={styles.rowBetween}>
                  <span style={styles.label}>{t.binary.resolvedPathLabel}</span>
                  <code style={styles.code} data-testid="binary-resolved-path">
                    {binary.binaryPath}
                  </code>
                </div>
              )}
              <div style={styles.row}>
                <Input
                  aria-label={t.binary.customPathLabel}
                  data-testid="binary-path-input"
                  style={{ flex: 1, minWidth: "180px" }}
                  value={binaryPathDraft}
                  onChange={(e) => setBinaryPathDraft(e.target.value)}
                  placeholder={t.binary.customPathPlaceholder}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="binary-path-save"
                  disabled={busy}
                  onClick={() =>
                    void runAction(() => api.setBinaryPath(binaryPathDraft))
                  }
                >
                  {t.binary.savePath}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="binary-recheck-btn"
                  disabled={busy}
                  onClick={() => void runAction(() => api.ensureBinary())}
                >
                  {t.binary.recheck}
                </Button>
              </div>
            </div>
          )}
        </section>
      )}

      {modalOpen && (
        <RemoteServerModal
          open={modalOpen}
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
