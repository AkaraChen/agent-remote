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
  LocalServerConfig,
  NetworkInterfaceKind,
  NetworkInterfaceOption,
  PluginStateSnapshot,
  RemoteAuthMode,
  RemoteServerCard,
  RemoteServerInput,
  RemoteTransportMode,
  SuggestLocalPortsInput,
  SuggestedLocalPorts,
  ToolsLocation,
} from "../shared/types.ts";
import { getLocaleBundle, type LocaleBundle } from "./i18n.ts";

export interface AgentRemoteSettingsPageProps {
  api: AgentRemoteRpcApi;
  locale?: string;
}

const ACP_INSTALL_CMD = "dsh plugin add @zaimokuza/dsh-acp-adapter";
const CUSTOM_IP_VALUE = "__custom__";

function execCommandCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const prevActive = document.activeElement as HTMLElement | null;
  const mountParent =
    (prevActive?.closest?.('[role="dialog"]') as HTMLElement | null) ??
    document.body;
  if (!mountParent) return false;

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText =
    "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:none;outline:none;opacity:0;pointer-events:none;";

  mountParent.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return Boolean(document.execCommand?.("copy"));
  } catch {
    return false;
  } finally {
    textarea.remove();
    prevActive?.focus?.({ preventScroll: true });
  }
}

export function copyToClipboard(text: string): Promise<boolean> {
  const isInsecure =
    typeof window !== "undefined" && window.isSecureContext === false;
  if (
    isInsecure ||
    typeof navigator === "undefined" ||
    typeof navigator.clipboard?.writeText !== "function"
  ) {
    return Promise.resolve(execCommandCopy(text));
  }
  return navigator.clipboard
    .writeText(text)
    .then(() => true)
    .catch(() => execCommandCopy(text));
}

function canReadClipboard(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.readText === "function" &&
    (typeof window === "undefined" || window.isSecureContext !== false)
  );
}

const styles = {
  root: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "28px",
    color: "var(--dsw-alias-label-primary)",
    fontSize: "13px",
    lineHeight: 1.5,
  },
  section: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
  },
  flatRow: {
    borderTop: "0.5px solid var(--dsw-alias-border-l2)",
    padding: "12px 0",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
  },
  flatSubSection: {
    borderTop: "0.5px solid var(--dsw-alias-border-l2)",
    paddingTop: "12px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "10px",
  },
  flatDividerRow: {
    borderTop: "0.5px solid var(--dsw-alias-border-l2)",
    paddingTop: "10px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    flexWrap: "wrap" as const,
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
  const [p2pPasteValue, setP2pPasteValue] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const hostInputRef = React.useRef<HTMLInputElement | null>(null);
  const clipboardReadable = canReadClipboard();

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
    } catch (err) {
      const errName =
        typeof err === "object" && err !== null && "name" in err
          ? String((err as { name?: unknown }).name)
          : "";
      const errMsg = err instanceof Error ? err.message : String(err ?? "");
      const isPermissionError =
        errName === "NotAllowedError" ||
        errName === "SecurityError" ||
        /not\s*allowed|permission|denied/i.test(errMsg);
      if (isPermissionError) {
        const hostEl =
          hostInputRef.current ??
          (typeof document !== "undefined"
            ? (document.getElementById("ar-remote-host") as HTMLInputElement | null)
            : null);
        hostEl?.focus?.();
        setError(t.remote.modal.pastePermissionDenied);
      } else {
        setError(t.remote.modal.pasteInvalid);
      }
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

            {!clipboardReadable && (
              <div style={styles.field}>
                <Input
                  data-testid="remote-p2p-paste-input"
                  aria-label={t.remote.modal.pasteShareLink}
                  value={p2pPasteValue}
                  onPaste={(e) => {
                    const pasted = e.clipboardData?.getData("text") ?? "";
                    if (isAgentRemoteShareUri(pasted) && applyShareUri(pasted)) {
                      e.preventDefault();
                      setP2pPasteValue("");
                    }
                  }}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (isAgentRemoteShareUri(next) && applyShareUri(next)) {
                      setP2pPasteValue("");
                      return;
                    }
                    setP2pPasteValue(next);
                  }}
                  placeholder={t.remote.modal.p2pPastePlaceholder}
                />
              </div>
            )}

            <div style={styles.field}>
              <div style={styles.rowBetween}>
                <label style={styles.label} htmlFor="ar-remote-dsh-device">
                  {t.remote.modal.dshDevice}
                </label>
                <div style={styles.row}>
                  {clipboardReadable && (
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
                  )}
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
                {clipboardReadable && (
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
                )}
              </div>
              <Input
                ref={hostInputRef}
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
          <div style={styles.flatSubSection} data-testid="remote-advanced-panel">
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

export function formatLocalHostname(raw?: string | null): string {
  const cleaned = (raw ?? "").trim().replace(/\.local$/i, "");
  if (
    !cleaned ||
    cleaned.toLowerCase() === "localhost" ||
    /^[0-9a-f]{12,64}$/i.test(cleaned)
  ) {
    return "localhost";
  }
  return cleaned;
}

const IPV4_RE =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const INTERFACE_KIND_ORDER: Record<NetworkInterfaceKind, number> = {
  tailscale: 0,
  lan: 1,
  wan: 2,
  other: 3,
  any: 4,
  loopback: 5,
};

function resolveNetworkInterfaces(
  interfaces?: NetworkInterfaceOption[],
): NetworkInterfaceOption[] {
  const list: NetworkInterfaceOption[] =
    interfaces && interfaces.length > 0
      ? interfaces
      : [
          {
            address: "0.0.0.0",
            label: "All Interfaces · 0.0.0.0",
            interfaceName: "any",
            kind: "any",
          },
          {
            address: "127.0.0.1",
            label: "Localhost · 127.0.0.1",
            interfaceName: "lo",
            kind: "loopback",
          },
        ];

  return [...list].sort((a, b) => {
    const diff = INTERFACE_KIND_ORDER[a.kind] - INTERFACE_KIND_ORDER[b.kind];
    if (diff !== 0) return diff;
    return a.address.localeCompare(b.address);
  });
}

function formatInterfaceLabel(
  iface: NetworkInterfaceOption,
  t: LocaleBundle,
  allInterfaces: readonly NetworkInterfaceOption[],
): string {
  switch (iface.kind) {
    case "tailscale":
      return iface.dnsName
        ? `Tailscale · ${iface.address} (${iface.dnsName})`
        : `Tailscale · ${iface.address}`;
    case "lan": {
      const lanCount = allInterfaces.filter((item) => item.kind === "lan").length;
      return lanCount > 1 && iface.interfaceName
        ? `${t.local.interfaceLanPrefix} · ${iface.address} (${iface.interfaceName})`
        : `${t.local.interfaceLanPrefix} · ${iface.address}`;
    }
    case "wan":
      return `${t.local.interfaceWanPrefix} · ${iface.address}`;
    case "any":
      return t.local.interfaceAll;
    case "loopback":
      return t.local.interfaceLoopback;
    default:
      return iface.interfaceName
        ? `${iface.interfaceName} · ${iface.address}`
        : iface.address;
  }
}

function parseStrictPort(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    return null;
  }
  return parsed;
}

function resolveDefaultShareTarget(
  networkInterfaces: NetworkInterfaceOption[],
): string {
  const candidates = networkInterfaces.filter((i) => i.kind !== "any");
  return (
    candidates.find((i) => i.kind === "tailscale")?.address ??
    candidates.find((i) => i.kind === "lan")?.address ??
    candidates.find((i) => i.kind === "wan")?.address ??
    "127.0.0.1"
  );
}

function LocalServerModal({
  open,
  mode,
  snapshot,
  t,
  busy,
  copiedKey,
  shareTarget,
  p2pDevices,
  onShareTargetChange,
  onCopyText,
  onSuggestPorts,
  onClose,
  onSave,
  onRefreshAgents,
  onAllowP2pPort,
}: {
  open: boolean;
  mode: "edit" | "first-enable";
  snapshot: PluginStateSnapshot;
  t: LocaleBundle;
  busy: boolean;
  copiedKey: string | null;
  shareTarget: string;
  p2pDevices: DshRemoteDeviceInfo[];
  onShareTargetChange: (next: string) => void;
  onCopyText: (key: string, text: string) => void;
  onSuggestPorts: (input: SuggestLocalPortsInput) => Promise<SuggestedLocalPorts>;
  onClose: () => void;
  onSave: (patch: Partial<LocalServerConfig>) => Promise<boolean>;
  onRefreshAgents: () => Promise<boolean>;
  onAllowP2pPort: () => Promise<boolean>;
}) {
  const localCfg = snapshot.settings.localServer;
  const localServer = snapshot.localServer;
  const networkInterfaces = React.useMemo(
    () => resolveNetworkInterfaces(snapshot.networkInterfaces),
    [snapshot.networkInterfaces],
  );

  const initialBaseIp =
    mode === "first-enable"
      ? (networkInterfaces[0]?.address ?? localCfg.baseIp)
      : localCfg.baseIp;

  const [baseIpDraft, setBaseIpDraft] = React.useState(initialBaseIp);
  const [customIpMode, setCustomIpMode] = React.useState(() => {
    if (mode === "first-enable") return false;
    const knownIps = new Set(networkInterfaces.map((iface) => iface.address));
    return knownIps.size > 0 && !knownIps.has(localCfg.baseIp);
  });
  const [sshPortDraft, setSshPortDraft] = React.useState(
    String(localCfg.sshPort),
  );
  const [webPortDraft, setWebPortDraft] = React.useState(
    String(localCfg.webPort),
  );
  const [scanningPorts, setScanningPorts] = React.useState(false);
  const [autoPortHint, setAutoPortHint] = React.useState<string | null>(null);
  const [ipBindError, setIpBindError] = React.useState<string | null>(null);
  const suggestSeqRef = React.useRef(0);

  const runSuggestPorts = React.useCallback(
    async (
      targetIp: string,
      preferredSshPort?: number,
      preferredWebPort?: number,
    ) => {
      const trimmed = targetIp.trim();
      if (!IPV4_RE.test(trimmed)) return;
      const seq = ++suggestSeqRef.current;
      setScanningPorts(true);
      setIpBindError(null);
      try {
        const res = await onSuggestPorts({
          baseIp: trimmed,
          ...(preferredSshPort !== undefined ? { preferredSshPort } : {}),
          ...(preferredWebPort !== undefined ? { preferredWebPort } : {}),
        });
        if (seq !== suggestSeqRef.current) return;
        if (!res.ipBindable) {
          setIpBindError(res.error ?? t.local.validationInvalidIp);
          setAutoPortHint(null);
          return;
        }
        setSshPortDraft(String(res.sshPort));
        setWebPortDraft(String(res.webPort));
        setAutoPortHint(
          res.sshPortChanged || res.webPortChanged
            ? t.local.autoAssignedPortsHint
            : null,
        );
      } catch {
        // Best effort: keep current drafts
      } finally {
        if (seq === suggestSeqRef.current) {
          setScanningPorts(false);
        }
      }
    },
    [onSuggestPorts, t.local.autoAssignedPortsHint, t.local.validationInvalidIp],
  );

  React.useEffect(() => {
    if (!open) return;
    if (mode === "first-enable" || !localCfg.configured) {
      void runSuggestPorts(initialBaseIp, localCfg.sshPort, localCfg.webPort);
    }
    // Only auto-scan on modal open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const selectedIfaceValue =
    customIpMode || !networkInterfaces.some((i) => i.address === baseIpDraft)
      ? CUSTOM_IP_VALUE
      : baseIpDraft;

  const shareHostCandidates = networkInterfaces.filter((i) => i.kind !== "any");
  const effectiveShareTarget =
    shareTarget || resolveDefaultShareTarget(networkInterfaces);

  const parsedSshPort = parseStrictPort(sshPortDraft);
  const parsedWebPort = parseStrictPort(webPortDraft);
  const trimmedBaseIp = baseIpDraft.trim();

  let validationError: string | null = null;
  if (!IPV4_RE.test(trimmedBaseIp)) {
    validationError = t.local.validationInvalidIp;
  } else if (parsedSshPort === null || parsedWebPort === null) {
    validationError = t.local.validationPortRange;
  } else if (parsedSshPort === parsedWebPort) {
    validationError = t.local.validationPortsEqual;
  } else if (ipBindError) {
    validationError = ipBindError;
  }

  const handleSave = async () => {
    if (validationError || parsedSshPort === null || parsedWebPort === null) {
      return;
    }
    const ok = await onSave({
      configured: true,
      ...(mode === "first-enable" ? { enabled: true } : {}),
      baseIp: trimmedBaseIp,
      sshPort: parsedSshPort,
      webPort: parsedWebPort,
    });
    if (ok) {
      onClose();
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        mode === "first-enable"
          ? t.local.enableModalTitle
          : t.local.modalTitle
      }
      closeLabel={t.remote.modal.close}
      footer={
        <div style={{ ...styles.row, justifyContent: "flex-end" }}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="local-modal-cancel"
            onClick={onClose}
          >
            {t.remote.modal.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="local-apply-ports-btn"
            disabled={busy || scanningPorts || Boolean(validationError)}
            onClick={() => void handleSave()}
          >
            {mode === "first-enable"
              ? t.local.enableConfirm
              : t.local.applyPorts}
          </Button>
        </div>
      }
    >
      <form
        style={styles.modalForm}
        data-testid="local-server-modal"
        data-mode={mode}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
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
              setIpBindError(null);
              if (val === CUSTOM_IP_VALUE) {
                setCustomIpMode(true);
              } else {
                setCustomIpMode(false);
                setBaseIpDraft(val);
                if (mode === "first-enable") {
                  void runSuggestPorts(
                    val,
                    parseStrictPort(sshPortDraft) ?? localCfg.sshPort,
                    parseStrictPort(webPortDraft) ?? localCfg.webPort,
                  );
                }
              }
            }}
          >
            {networkInterfaces.map((iface) => (
              <option key={iface.address} value={iface.address}>
                {formatInterfaceLabel(iface, t, networkInterfaces)}
              </option>
            ))}
            <option value={CUSTOM_IP_VALUE}>{t.local.interfaceCustom}</option>
          </select>
          {selectedIfaceValue === CUSTOM_IP_VALUE && (
            <Input
              id="ar-local-ip"
              data-testid="local-ip-input"
              value={baseIpDraft}
              onChange={(e) => {
                setIpBindError(null);
                setBaseIpDraft(e.target.value);
              }}
              placeholder={t.local.customIpPlaceholder}
            />
          )}
        </div>

        <div style={styles.grid2}>
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-local-ssh-port">
              {t.local.sshPort}
            </label>
            <Input
              id="ar-local-ssh-port"
              data-testid="local-ssh-port-input"
              type="number"
              min={1024}
              max={65535}
              value={sshPortDraft}
              onChange={(e) => {
                setAutoPortHint(null);
                setSshPortDraft(e.target.value);
              }}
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
              min={1024}
              max={65535}
              value={webPortDraft}
              onChange={(e) => {
                setAutoPortHint(null);
                setWebPortDraft(e.target.value);
              }}
            />
          </div>
        </div>

        <div style={styles.rowBetween}>
          <div>
            {validationError ? (
              <span
                style={styles.errorText}
                data-testid="local-modal-validation-error"
              >
                {validationError}
              </span>
            ) : autoPortHint ? (
              <span style={styles.muted} data-testid="local-ports-auto-hint">
                {autoPortHint}
              </span>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="local-auto-ports-btn"
            disabled={busy || scanningPorts || !IPV4_RE.test(trimmedBaseIp)}
            onClick={() =>
              void runSuggestPorts(
                trimmedBaseIp,
                parseStrictPort(sshPortDraft) ?? 2222,
                parseStrictPort(webPortDraft) ?? 3000,
              )
            }
          >
            {scanningPorts ? t.local.scanningPorts : t.local.autoAssignPorts}
          </Button>
        </div>

        {localCfg.enabled &&
          localServer.status === "running" &&
          localCfg.baseIp === "0.0.0.0" && (
            <div style={styles.flatDividerRow}>
              <label style={styles.label} htmlFor="ar-local-share-target">
                {t.local.shareTarget}
              </label>
              <select
                id="ar-local-share-target"
                aria-label={t.local.shareTarget}
                data-testid="share-target-select"
                style={styles.select}
                value={effectiveShareTarget}
                onChange={(e) => onShareTargetChange(e.target.value)}
              >
                {shareHostCandidates.map((iface) => (
                  <option key={iface.address} value={iface.address}>
                    {formatInterfaceLabel(iface, t, networkInterfaces)}
                  </option>
                ))}
                {p2pDevices.map((dev) => (
                  <option key={`p2p:${dev.id}`} value={`p2p:${dev.id}`}>
                    P2P: {dev.name} ({dev.id})
                  </option>
                ))}
              </select>
            </div>
          )}

        {localServer.initialAdminPassword && (
          <div
            style={styles.flatDividerRow}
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
                  onCopyText("admin-pw", localServer.initialAdminPassword ?? "")
                }
              >
                {copiedKey === "admin-pw"
                  ? t.banner.copied
                  : t.local.copyPassword}
              </Button>
            </div>
          </div>
        )}

        {snapshot.dshRemoteHost?.installed && (
          <div style={styles.flatDividerRow} data-testid="dsh-remote-host-bar">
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
                onClick={() => void onAllowP2pPort()}
              >
                {t.local.dshRemoteAllowPort} (:{localCfg.webPort})
              </Button>
            )}
          </div>
        )}

        <div style={styles.flatDividerRow}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="local-refresh-agents-btn"
            disabled={busy}
            onClick={() => void onRefreshAgents()}
          >
            {t.local.refreshAgents}
          </Button>
          {localCfg.enabled &&
            localServer.status === "running" &&
            localServer.webUrl && (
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
  const [shareTarget, setShareTarget] = React.useState("");
  const [p2pDevices, setP2pDevices] = React.useState<DshRemoteDeviceInfo[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [installingAcp, setInstallingAcp] = React.useState(false);
  const [probingId, setProbingId] = React.useState<string | null>(null);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [modalOpen, setModalOpen] = React.useState(false);
  const [localModalMode, setLocalModalMode] = React.useState<
    "edit" | "first-enable" | null
  >(null);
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
    void copyToClipboard(text).then((ok) => {
      if (ok) {
        setCopiedKey(key);
        setErrorMsg((prev) =>
          prev?.startsWith(t.banner.copyFailedPrefix) ? null : prev,
        );
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKey((prev) => (prev === key ? null : prev));
        }, 1500);
      } else {
        setCopiedKey((prev) => (prev === key ? null : prev));
        setErrorMsg(`${t.banner.copyFailedPrefix}${text}`);
      }
    });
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

  const networkInterfaces = resolveNetworkInterfaces(snapshot.networkInterfaces);
  const effectiveShareTarget =
    shareTarget || resolveDefaultShareTarget(networkInterfaces);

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
        <section style={styles.section} data-testid="binary-alert-bar">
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

      {/* 1. Unified Servers list (local pinned at row 1, followed by remote servers) */}
      <section style={styles.section} data-testid="servers-section">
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

        <div style={{ display: "flex", flexDirection: "column" }}>
          <div data-testid="local-server-row" style={styles.flatRow}>
            <div style={styles.rowBetween}>
              <div style={{ ...styles.row, minWidth: 0, flex: "1 1 200px" }}>
                <StateDot
                  state={
                    localCfg.enabled
                      ? getLocalStatusDot(localServer.status)
                      : "idle"
                  }
                />
                <strong style={{ fontWeight: 600 }} data-testid="local-host-name">
                  {formatLocalHostname(snapshot.hostname)}
                </strong>
                <Tag tone="info">{t.local.badge}</Tag>
                {localCfg.enabled && (
                  <span
                    style={styles.monoAddress}
                    data-testid="local-address-summary"
                  >
                    {localCfg.baseIp}:{localCfg.sshPort}
                  </span>
                )}
              </div>

              <div style={styles.row}>
                {localCfg.enabled && localServer.status === "running" && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    icon={<IconCopyOutlineRegular size={13} />}
                    data-testid="copy-share-link-btn"
                    onClick={() => copyText("share-uri", computeShareUri())}
                  >
                    {copiedKey === "share-uri"
                      ? t.local.shareLinkCopied
                      : t.local.copyShareLink}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="local-settings-btn"
                  disabled={busy}
                  onClick={() => setLocalModalMode("edit")}
                >
                  {t.local.settings}
                </Button>
                <span data-testid="local-enabled-switch">
                  <Switch
                    checked={localCfg.enabled}
                    disabled={busy}
                    label={t.local.enabled}
                    onChange={(next) => {
                      if (next && !localCfg.configured && !localCfg.enabled) {
                        setLocalModalMode("first-enable");
                        return;
                      }
                      void runAction(() =>
                        api.updateLocalServer({ enabled: next }),
                      );
                    }}
                  />
                </span>
              </div>
            </div>

            {localServer.agents.length > 0 && (
              <div style={styles.row} data-testid="local-agent-badges">
                {localServer.agents.map((agent) => (
                  <Tag key={agent.id} tone="neutral">
                    {agent.name}
                  </Tag>
                ))}
              </div>
            )}

            {localServer.error && (
              <div style={styles.errorText}>{localServer.error}</div>
            )}
          </div>

          {settings.remoteServers.map((card) => (
            <div
              key={card.id}
              data-testid={`remote-card-${card.id}`}
              style={styles.flatRow}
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
      </section>

      {/* 3. Binary Runtime footer ONLY when non-ready/error or custom binaryPath set */}
      {showBinaryFooter && (
        <section style={styles.section} data-testid="binary-footer-section">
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
            <div style={styles.flatSubSection} data-testid="binary-details">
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

      {localModalMode !== null && (
        <LocalServerModal
          open={localModalMode !== null}
          mode={localModalMode}
          snapshot={snapshot}
          t={t}
          busy={busy}
          copiedKey={copiedKey}
          shareTarget={shareTarget}
          p2pDevices={p2pDevices}
          onShareTargetChange={setShareTarget}
          onCopyText={copyText}
          onSuggestPorts={(input) => api.suggestLocalPorts(input)}
          onClose={() => setLocalModalMode(null)}
          onSave={(patch) => runAction(() => api.updateLocalServer(patch))}
          onRefreshAgents={() => runAction(() => api.probeLocalAgents())}
          onAllowP2pPort={() => runAction(() => api.allowLocalPortInDshRemote())}
        />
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
