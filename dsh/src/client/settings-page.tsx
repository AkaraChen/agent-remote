import * as React from "react";
import {
  Button,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconLinkOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  SegmentedTabs,
  StateDot,
  Switch,
  Tag,
  type SegmentedTab,
  type StateDotState,
} from "@deepseek-ai/dsh-client-ui-primitives/client";
import {
  buildDirectShareUri,
  isAgentRemoteShareUri,
  parseAgentRemoteShareUri,
} from "../shared/share-uri.ts";
import {
  ACP_ADAPTER_PACKAGE,
  sharingEnabled,
  type AgentRemoteRpcApi,
  type CreateSharedMemberInput,
  type DshRemoteDeviceInfo,
  type LocalServerConfig,
  type NetworkInterfaceKind,
  type NetworkInterfaceOption,
  type PluginStateSnapshot,
  type ProbedAgentInfo,
  type RemoteAuthMode,
  type RemoteServerCard,
  type RemoteServerInput,
  type RemoteTransportMode,
  type SharedMemberInfo,
  type SuggestLocalPortsInput,
  type SuggestedLocalPorts,
  type UpdateSharedMemberInput,
} from "../shared/types.ts";
import { getLocaleBundle, type LocaleBundle } from "./i18n.ts";
import {
  emitSandboxBinaryReady,
  emitSandboxFeatureEnabled,
} from "./sandbox-bus.ts";

export interface AgentRemoteSettingsPageProps {
  onOpenRemoteSettings?: () => void;
  api: AgentRemoteRpcApi;
  locale?: string;
}

type SettingsTab = "sharing" | "remote" | "general";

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
    gap: "0",
    minWidth: 0,
    overflowWrap: "anywhere" as const,
    color: "var(--dsw-alias-label-primary)",
    fontSize: "13px",
    lineHeight: 1.5,
  },
  tabBarWrap: {
    width: "fit-content",
    minWidth: "280px",
    maxWidth: "100%",
    marginBottom: "16px",
  },
  tabPanel: {
    display: "flex",
    flexDirection: "column" as const,
    minWidth: 0,
  },
  subSection: {
    marginTop: "24px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
    minWidth: 0,
  },
  flatRow: {
    padding: "12px 0",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
    minWidth: 0,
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
  helperBar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    flexWrap: "wrap" as const,
    padding: "8px 0",
    borderTop: "0.5px solid var(--dsw-alias-border-l2)",
  },
  rowTitle: {
    fontSize: "13px",
    fontWeight: 500,
    lineHeight: 1.45,
  },
  itemTitle: {
    margin: 0,
    fontSize: "13px",
    fontWeight: 500,
    lineHeight: 1.45,
  },
  title: {
    margin: 0,
    fontSize: "13px",
    lineHeight: "22px",
    fontWeight: 500,
    color: "var(--dsw-alias-label-primary)",
  },
  muted: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-secondary)",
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
  field: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "4px",
    minWidth: 0,
  },
  label: {
    fontSize: "12px",
    fontWeight: 500,
    color: "var(--dsw-alias-label-secondary)",
    overflowWrap: "anywhere" as const,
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
    marginBottom: "12px",
  },
  errorText: {
    color: "var(--dsw-alias-state-error-primary)",
    fontSize: "12px",
  },
  modalForm: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
    minWidth: 0,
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

function ShareInvite({ api, t, enabled, children }: {
  api: AgentRemoteRpcApi;
  t: LocaleBundle;
  enabled: boolean;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const labels = t.remote.modal;
  const [invite, setInvite] = React.useState<Awaited<ReturnType<typeof api.createAgentShareInvite>>>();
  const [pending, setPending] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!invite) return;
    const timer = setTimeout(() => { setInvite(undefined); setExpanded(false); }, Math.max(0, invite.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invite]);

  const create = async () => {
    setPending(true);
    setFailed(false);
    setCopied(false);
    try {
      setInvite(await api.createAgentShareInvite());
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <div style={styles.row}>
        {children}
        {enabled && (
          <button type="button" className="ar-sharing-link" style={styles.link} data-testid="create-invite"
            aria-expanded={expanded} aria-controls="ar-share-invite"
            onClick={() => {
              setExpanded(!expanded);
              if (!expanded && !pending && !invite) void create();
            }}>{labels.inviteFriend}</button>
        )}
      </div>
      {enabled && expanded && (
        <div id="ar-share-invite" style={styles.field}>
          {pending && <span role="status" style={styles.muted}>{labels.creatingInvite}</span>}
          {failed && <span role="alert" style={styles.errorText}>{labels.createFailed}</span>}
          {invite && (
            <>
              <div style={styles.row}>
                <div style={{ flex: "1 1 160px", minWidth: 0 }}>
                  <Input style={{ width: "100%" }} aria-label={labels.inviteCode} readOnly value={invite.code} onFocus={e => e.target.select()} />
                </div>
                <Button type="button" size="sm" variant="outline" data-testid="copy-invite"
                  onClick={() => void copyToClipboard(invite.code).then(setCopied)}>
                  {copied ? t.banner.copied : labels.copyCode}
                </Button>
              </div>
              <span style={styles.muted}>{labels.expires} {new Date(invite.expiresAt).toLocaleTimeString()} · {labels.inviteHelp}</span>
            </>
          )}
        </div>
      )}
    </>
  );
}

function RemoteServerModal({
  initial,
  t,
  busy,
  dshRemoteClientAvailable,
  dshRemoteInstalled,
  onListDevices,
  onAcceptInvite,
  onClose,
  onSave,
}: {
  initial: RemoteServerCard | null;
  t: LocaleBundle;
  busy: boolean;
  dshRemoteClientAvailable: boolean;
  dshRemoteInstalled: boolean;
  onAcceptInvite?: AgentRemoteRpcApi["acceptAgentShareInvite"];
  onListDevices: () => Promise<DshRemoteDeviceInfo[]>;
  onClose: () => void;
  onSave: (input: RemoteServerInput) => Promise<boolean>;
}) {
  const [transport, setTransport] = React.useState<RemoteTransportMode>(
    initial?.transport ?? "direct",
  );
  const [name, setName] = React.useState(initial?.name ?? "");
  const [host, setHost] = React.useState(initial?.host ?? "");
  const [dshRemoteDeviceId, setDshRemoteDeviceId] = React.useState(
    initial?.dshRemoteDeviceId ?? "",
  );
  const [legacy, setLegacy] = React.useState(
    initial?.dshRemoteWebPort !== undefined,
  );
  const [devices, setDevices] = React.useState<DshRemoteDeviceInfo[]>([]);
  const [enteringInvite, setEnteringInvite] = React.useState(false);
  const [inviteCode, setInviteCode] = React.useState("");
  const [accepting, setAccepting] = React.useState(false);
  const [loadingDevices, setLoadingDevices] = React.useState(false);
  const [username, setUsername] = React.useState(initial?.username ?? "");
  const [authMode, setAuthMode] = React.useState<RemoteAuthMode>(
    initial?.authMode === "identity" ? "identity" : "password",
  );
  const [password, setPassword] = React.useState("");
  const [identityPath, setIdentityPath] = React.useState(
    initial?.identityPath ?? "",
  );
  const [fingerprint, setFingerprint] = React.useState(
    initial?.fingerprint ?? "",
  );
  const [pasteNotice, setPasteNotice] = React.useState<string | null>(null);
  const [p2pPasteValue, setP2pPasteValue] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const hostInputRef = React.useRef<HTMLInputElement | null>(null);
  const clipboardReadable = canReadClipboard();

  const editingRemote = initial?.transport === "dsh-remote-p2p";
  const showTransportToggle =
    dshRemoteInstalled ||
    dshRemoteClientAvailable ||
    transport === "dsh-remote-p2p";

  const applyShareUri = React.useCallback(
    (raw: string): boolean => {
      const parsed = parseAgentRemoteShareUri(raw);
      if (!parsed) return false;
      if (editingRemote && parsed.transport !== "dsh-remote-p2p") {
        setError(t.remote.modal.remoteLinkRequired);
        return true;
      }
      setTransport(parsed.transport);
      if (parsed.transport === "dsh-remote-p2p") {
        setDshRemoteDeviceId(parsed.dshRemoteDeviceId ?? "");
        setLegacy(Boolean(parsed.legacyP2p));
        setHost(parsed.host);
      } else {
        setHost(parsed.host);
      }
      setUsername(parsed.username);
      if (parsed.password) {
        setAuthMode("password");
        setPassword(parsed.password);
      }
      if (parsed.name) {
        setName(parsed.name);
      }
      setFingerprint(parsed.fingerprint ?? "");
      setPasteNotice(t.remote.modal.pasteApplied);
      setError(null);
      return true;
    },
    [
      editingRemote,
      t.remote.modal.pasteApplied,
      t.remote.modal.remoteLinkRequired,
    ],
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
            ? (document.getElementById(
                "ar-remote-host",
              ) as HTMLInputElement | null)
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
    if (transport === "dsh-remote-p2p" && dshRemoteClientAvailable) {
      void loadDevices();
    }
  }, [transport, dshRemoteClientAvailable, loadDevices]);

  const acceptInvite = async () => {
    if (!onAcceptInvite || !inviteCode.trim() || accepting || loadingDevices) return;
    setAccepting(true);
    setError(null);
    setPasteNotice(null);
    try {
      const { hostDeviceId, hostName } = await onAcceptInvite(inviteCode.trim());
      setInviteCode("");
      setEnteringInvite(false);
      setDshRemoteDeviceId(hostDeviceId);
      setP2pPasteValue("");
      setFingerprint("");
      setLegacy(false);
      setPasteNotice(t.remote.modal.accepted);
      // Redemption is single-use. Keep the accepted host even if discovery is delayed.
      const list = await onListDevices().catch(() => devices);
      setDevices(list.some(d => d.id === hostDeviceId) ? list : [...list, {
        id: hostDeviceId, name: hostName || hostDeviceId, authorization: "agent-share", online: false,
      }]);
    } catch {
      setError(t.remote.modal.acceptFailed);
    } finally {
      setAccepting(false);
    }
  };

  const selectedDevice = devices.find((d) => d.id === dshRemoteDeviceId);

  const canInvite = !initial && !!onAcceptInvite && dshRemoteClientAvailable;
  const inviteMode = canInvite && enteringInvite && transport === "dsh-remote-p2p";
  const switchInviteMode = () => {
    setEnteringInvite(!enteringInvite);
    setError(null);
    setPasteNotice(null);
  };

  const submitForm = async () => {
    if (busy || accepting) return;
    if (inviteMode) return acceptInvite();
    setError(null);
    const isP2p = transport === "dsh-remote-p2p";
    if (isP2p && !dshRemoteClientAvailable) {
      setError(t.remote.modal.dshClientUnavailable);
      return;
    }
    const effectiveHost = isP2p
      ? `dsh-remote://${dshRemoteDeviceId.trim()}`
      : host.trim();
    const effectiveName =
      name.trim() ||
      (isP2p ? selectedDevice?.name || dshRemoteDeviceId.trim() : host.trim());

    try {
      const saved = await onSave({
        ...(initial?.id ? { id: initial.id } : {}),
        name: effectiveName,
        enabled: initial?.enabled ?? true,
        transport,
        host: effectiveHost,
        ...(isP2p
          ? {
              dshRemoteDeviceId: dshRemoteDeviceId.trim(),
            }
          : {}),
        username: isP2p ? "dsh-device" : username.trim(),
        authMode: isP2p ? "device" : authMode,
        ...(!isP2p && authMode === "password" && password ? { password } : {}),
        ...(!isP2p && authMode === "identity" && identityPath.trim()
          ? { identityPath: identityPath.trim() }
          : {}),
        ...(fingerprint.trim() ? { fingerprint: fingerprint.trim() } : {}),
        tools: "client",
        placement: "inside",
      });
      if (saved) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitForm();
  };

  const deviceActions = (
    <div style={{ ...styles.row, gap: "2px" }}>
      {canInvite && (
        <Button type="button" variant="ghost" size="sm" data-testid="use-invite" onClick={switchInviteMode}>
          {t.remote.modal.useInvite}
        </Button>
      )}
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
        disabled={accepting || loadingDevices || !dshRemoteClientAvailable}
        onClick={() => void loadDevices()}
      >
        {loadingDevices
          ? t.remote.modal.loadingDevices
          : t.remote.modal.refreshDevices}
      </Button>
    </div>
  );

  const nameField = (
    <div style={styles.field}>
      <label style={styles.label} htmlFor="ar-remote-name">
        {t.remote.modal.alias}
      </label>
      <Input
        id="ar-remote-name"
        data-testid="remote-input-name"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
    </div>
  );

  return (
    <Modal
      open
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
            data-testid={inviteMode ? "accept-invite" : "remote-modal-save"}
            disabled={busy || accepting || (inviteMode ? loadingDevices || !inviteCode.trim() : transport === "dsh-remote-p2p"
              ? !dshRemoteClientAvailable || !dshRemoteDeviceId.trim()
              : !host.trim() || !username.trim())}
            onClick={() => void submitForm()}
          >
            {inviteMode ? t.remote.modal.acceptInvite : t.remote.modal.save}
          </Button>
        </div>
      }
    >
      <form
        className="ar-modal-form"
        style={styles.modalForm}
        data-testid="remote-server-modal"
        onSubmit={handleSubmit}
      >
        {!editingRemote && showTransportToggle && (
          <div style={styles.field} data-testid="remote-transport-section">
            <SegmentedControl
              id="ar-remote-transport"
              label={t.remote.modal.transport}
              value={transport}
              options={[
                { value: "direct", label: t.remote.modal.transportDirect },
                { value: "dsh-remote-p2p", label: t.remote.modal.transportP2p },
              ]}
              onChange={(next) => { if (!accepting) setTransport(next); }}
            />
          </div>
        )}

        {pasteNotice && (
          <div style={styles.muted} data-testid="remote-paste-notice">
            {pasteNotice}
          </div>
        )}

        {!editingRemote && !inviteMode && fingerprint && (
          <div style={styles.row} data-testid="remote-preset-fingerprint">
            <span style={styles.label}>
              {t.remote.modal.fingerprintPreset}:
            </span>
            <Tag tone="outline">{fingerprint}</Tag>
          </div>
        )}

        {transport === "dsh-remote-p2p" ? (
          <>
            {!dshRemoteClientAvailable && (
              <div
                style={styles.muted}
                data-testid="dsh-remote-client-unavailable"
              >
                {t.remote.modal.dshClientUnavailable}
              </div>
            )}

            {inviteMode ? (
              <div style={styles.field}>
                <div style={styles.rowBetween}>
                  <label style={styles.label} htmlFor="ar-friend-code">{t.remote.modal.friendCode}</label>
                  <Button type="button" variant="ghost" size="sm" data-testid="choose-device"
                    disabled={accepting} onClick={switchInviteMode}>{t.remote.modal.chooseDevice}</Button>
                </div>
                <Input id="ar-friend-code" data-testid="invite-code" autoFocus
                  placeholder={t.remote.modal.friendCodePlaceholder} autoComplete="off" spellCheck={false}
                  value={inviteCode} disabled={accepting} maxLength={1024}
                  onChange={e => setInviteCode(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitForm();
                    }
                  }} />
              </div>
            ) : (
              <>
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
                      {editingRemote ? t.remote.modal.deviceHost : t.remote.modal.dshDevice}
                    </label>
                    {deviceActions}
                  </div>
                  <select
                    id="ar-remote-dsh-device"
                    data-testid="remote-select-dsh-device"
                    className="ar-settings-select"
                    aria-describedby="ar-remote-device-help"
                    disabled={!dshRemoteClientAvailable || accepting}
                    required
                    value={dshRemoteDeviceId}
                    onChange={(e) => {
                      setDshRemoteDeviceId(e.target.value);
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
                    {[false, true].map(shared => {
                      const group = devices.filter(d => (d.authorization === "agent-share") === shared);
                      const label = shared ? t.remote.modal.sharedDevices : t.remote.modal.ownDevices;
                      return group.length > 0 && (
                        <optgroup key={label} label={label}>
                          {group.map(dev => (
                            <option key={dev.id} value={dev.id}>
                              {dev.name} ({dev.online ? t.remote.modal.deviceOnline : t.remote.modal.deviceOffline})
                            </option>
                          ))}
                        </optgroup>
                      );
                    })}
                  </select>
                </div>
                {nameField}
                {!editingRemote && selectedDevice && (
                  <span style={styles.monoAddress} data-testid="remote-device-id">
                    {selectedDevice.id}
                  </span>
                )}
                <div id="ar-remote-device-help" style={{ ...styles.muted, lineHeight: 1.5 }} data-testid="stream-auth-help">
                  {legacy ? t.remote.modal.migrate : t.remote.modal.streamAuth}
                </div>
              </>
            )}
          </>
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

            {nameField}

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
          </>
        )}

        {editingRemote && (dshRemoteDeviceId || fingerprint) && (
          <div
            style={{
              ...styles.field,
              borderTop: "0.5px solid var(--dsw-alias-border-l2)",
              paddingTop: "10px",
              gap: "6px",
            }}
            data-testid="remote-connection-details"
          >
            <span style={styles.label}>{t.remote.modal.connectionDetails}</span>
            {dshRemoteDeviceId && (
              <div style={styles.row}>
                <span style={styles.muted}>{t.remote.modal.deviceIdLabel}:</span>
                <span style={styles.monoAddress} data-testid="remote-device-id">
                  {dshRemoteDeviceId}
                </span>
              </div>
            )}
            {fingerprint && (
              <div style={styles.row}>
                <span style={styles.muted}>
                  {t.remote.modal.fingerprintPreset}:
                </span>
                <span
                  style={styles.monoAddress}
                  data-testid="remote-preset-fingerprint"
                >
                  {fingerprint}
                </span>
              </div>
            )}
          </div>
        )}

        {error && <div style={styles.errorBanner}>{error}</div>}
      </form>
    </Modal>
  );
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
      const lanCount = allInterfaces.filter(
        (item) => item.kind === "lan",
      ).length;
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

function resolveShareTarget(
  networkInterfaces: NetworkInterfaceOption[],
  selection: string,
  baseIp: string,
): string {
  if (baseIp !== "0.0.0.0") return baseIp;
  if (selection) return selection;
  const candidates = networkInterfaces.filter((i) => i.kind !== "any");
  return (
    candidates.find((i) => i.kind === "tailscale")?.address ??
    candidates.find((i) => i.kind === "lan")?.address ??
    candidates.find((i) => i.kind === "wan")?.address ??
    "127.0.0.1"
  );
}

function LocalServerModal({
  mode,
  snapshot,
  t,
  busy,
  shareTarget,
  onShareTargetChange,
  onSuggestPorts,
  onClose,
  onSave,
}: {
  mode: "edit" | "first-enable";
  snapshot: PluginStateSnapshot;
  t: LocaleBundle;
  busy: boolean;
  shareTarget: string;
  onShareTargetChange: (next: string) => void;
  onSuggestPorts: (
    input: SuggestLocalPortsInput,
  ) => Promise<SuggestedLocalPorts>;
  onClose: () => void;
  onSave: (patch: Partial<LocalServerConfig>) => Promise<boolean>;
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
      } catch (error) {
        if (seq === suggestSeqRef.current) setIpBindError(String(error));
      } finally {
        if (seq === suggestSeqRef.current) {
          setScanningPorts(false);
        }
      }
    },
    [onSuggestPorts, t.local.autoAssignedPortsHint, t.local.validationInvalidIp],
  );

  React.useEffect(() => {
    if (mode === "first-enable" || !localCfg.configured) {
      void runSuggestPorts(initialBaseIp, localCfg.sshPort, localCfg.webPort);
    }
    // Only auto-scan when opening the modal
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedIfaceValue =
    customIpMode || !networkInterfaces.some((i) => i.address === baseIpDraft)
      ? CUSTOM_IP_VALUE
      : baseIpDraft;

  const shareHostCandidates = networkInterfaces.filter((i) =>
    localCfg.baseIp === "0.0.0.0"
      ? i.kind !== "any"
      : i.address === localCfg.baseIp,
  );
  const effectiveShareTarget = resolveShareTarget(
    networkInterfaces,
    shareTarget,
    localCfg.baseIp,
  );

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

  const saveDisabled = busy || scanningPorts || Boolean(validationError);
  const handleSave = async () => {
    if (saveDisabled || parsedSshPort === null || parsedWebPort === null) {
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
      open
      onClose={onClose}
      title={
        mode === "first-enable" ? t.local.enableModalTitle : t.local.modalTitle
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
            disabled={saveDisabled}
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
        className="ar-modal-form"
        style={styles.modalForm}
        data-testid="local-server-modal"
        data-mode={mode}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <div style={styles.field}>
          <div style={styles.rowBetween}>
            <label style={styles.label} htmlFor="ar-local-ip-select">
              {t.local.baseIp}
            </label>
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
          <select
            id="ar-local-ip-select"
            data-testid="local-ip-select"
            className="ar-settings-select"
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

        {localCfg.enabled &&
          localServer.status === "running" &&
          localCfg.baseIp === "0.0.0.0" && (
            <div style={styles.field}>
              <label style={styles.label} htmlFor="ar-local-share-target">
                {t.local.shareTarget}
              </label>
              <select
                id="ar-local-share-target"
                aria-label={t.local.shareTarget}
                data-testid="share-target-select"
                className="ar-settings-select"
                value={effectiveShareTarget}
                onChange={(e) => onShareTargetChange(e.target.value)}
              >
                {shareHostCandidates.map((iface) => (
                  <option key={iface.address} value={iface.address}>
                    {formatInterfaceLabel(iface, t, networkInterfaces)}
                  </option>
                ))}
              </select>
            </div>
          )}
      </form>
    </Modal>
  );
}

function SharedMemberModal({
  initial,
  localAgents,
  t,
  busy,
  onClose,
  onCreate,
  onUpdate,
}: {
  initial: SharedMemberInfo | null;
  localAgents: ProbedAgentInfo[];
  t: LocaleBundle;
  busy: boolean;
  onClose: () => void;
  onCreate: (input: CreateSharedMemberInput) => Promise<boolean>;
  onUpdate: (input: UpdateSharedMemberInput) => Promise<boolean>;
}) {
  const [username, setUsername] = React.useState(initial?.username ?? "");
  const [disabledAgents, setDisabledAgents] = React.useState<Set<string>>(
    () => new Set(initial?.disabledAgents ?? []),
  );
  const [rotatedNotice, setRotatedNotice] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const toggleAgent = (agentId: string, allowed: boolean) => {
    setDisabledAgents((prev) => {
      const next = new Set(prev);
      if (allowed) {
        next.delete(agentId);
      } else {
        next.add(agentId);
      }
      return next;
    });
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setError(null);
    const nextDisabled = [...disabledAgents];
    if (initial) {
      const ok = await onUpdate({
        userId: initial.id,
        disabledAgents: nextDisabled,
      });
      if (ok) onClose();
    } else {
      const trimmed = username.trim();
      if (
        !/^[a-zA-Z0-9_-]{2,32}$/.test(trimmed) ||
        trimmed.toLowerCase() === "admin"
      ) {
        setError(t.members.modal.usernamePlaceholder);
        return;
      }
      const ok = await onCreate({
        username: trimmed,
        disabledAgents: nextDisabled,
      });
      if (ok) onClose();
    }
  };

  const handleRotateSecret = async () => {
    if (!initial) return;
    setError(null);
    const ok = await onUpdate({
      userId: initial.id,
      rotateSecret: true,
    });
    if (ok) {
      setRotatedNotice(true);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={initial ? t.members.modal.editTitle : t.members.modal.addTitle}
      closeLabel={t.remote.modal.close}
      footer={
        <div style={{ ...styles.row, justifyContent: "flex-end" }}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="member-modal-cancel"
            onClick={onClose}
          >
            {t.members.modal.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="member-modal-save"
            disabled={busy || (!initial && !username.trim())}
            onClick={() => void handleSubmit()}
          >
            {t.members.modal.save}
          </Button>
        </div>
      }
    >
      <form
        className="ar-modal-form"
        style={styles.modalForm}
        data-testid="shared-member-modal"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div style={styles.field}>
          <label style={styles.label} htmlFor="ar-member-username">
            {t.members.modal.username}
          </label>
          {initial ? (
            <strong data-testid="member-modal-username-readonly">
              {initial.deviceName ?? initial.username}
              {initial.deviceName && (
                <span style={styles.monoAddress}> · {initial.username}</span>
              )}
            </strong>
          ) : (
            <Input
              id="ar-member-username"
              data-testid="member-input-username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={t.members.modal.usernamePlaceholder}
            />
          )}
        </div>

        {localAgents.length > 0 && (
          <div style={styles.field} data-testid="member-agents-list">
            <span style={styles.label}>{t.members.modal.allowedAgents}</span>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {localAgents.map((agent) => {
                const allowed = !disabledAgents.has(agent.id);
                return (
                  <div
                    key={agent.id}
                    style={{
                      ...styles.rowBetween,
                      flexWrap: "nowrap",
                      maxWidth: "100%",
                    }}
                    data-testid={`member-agent-toggle-${agent.id}`}
                  >
                    <span style={{ ...styles.rowTitle, minWidth: 0 }}>
                      {agent.name}
                    </span>
                    <Switch
                      checked={allowed}
                      disabled={busy}
                      label={agent.name}
                      onChange={(next) => toggleAgent(agent.id, next)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {initial && !initial.isDevice && (
          <div style={styles.flatDividerRow}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="member-rotate-secret-btn"
              disabled={busy}
              onClick={() => void handleRotateSecret()}
            >
              {t.members.modal.rotateSecret}
            </Button>
            {rotatedNotice && (
              <span style={styles.muted} data-testid="member-rotate-notice">
                {t.members.modal.rotateSecretDone}
              </span>
            )}
          </div>
        )}

        {error && <div style={styles.errorBanner}>{error}</div>}
      </form>
    </Modal>
  );
}

type RowKey = "local" | "runtime" | "sandbox" | `remote:${string}`;
type RowAction = "probe" | "toggle" | "save" | "delete";

export function AgentRemoteSettingsPage({
  onOpenRemoteSettings,
  api,
  locale,
}: AgentRemoteSettingsPageProps): React.ReactElement {
  const t = React.useMemo(() => getLocaleBundle(locale), [locale]);
  const [activeTab, setActiveTab] = React.useState<SettingsTab>("sharing");
  const [snapshot, setSnapshot] = React.useState<PluginStateSnapshot | null>(
    null,
  );
  const [shareTarget, setShareTarget] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [pendingRows, setPendingRows] = React.useState<
    Partial<Record<RowKey, RowAction>>
  >({});
  const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [modal, setModal] = React.useState<
    | { kind: "local"; mode: "edit" | "first-enable" }
    | { kind: "remote"; card: RemoteServerCard | null }
    | { kind: "member"; member: SharedMemberInfo | null }
    | null
  >(null);
  const listDevices = React.useCallback(
    () => api.listDshRemoteDevices(),
    [api],
  );
  const [manualDownloadActive, setManualDownloadActive] = React.useState(false);
  const [installingAcp, setInstallingAcp] = React.useState(false);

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
    emitSandboxFeatureEnabled(Boolean(next.settings.sandboxFeatureEnabled));
    emitSandboxBinaryReady(next.binary.state === "ready");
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

  const binaryState = snapshot?.binary.state;
  const shouldPollBinary =
    manualDownloadActive ||
    binaryState === "checking" ||
    binaryState === "downloading" ||
    binaryState === "verifying";

  React.useEffect(() => {
    if (!shouldPollBinary) return;
    let active = true;
    const timer = setInterval(() => {
      void api
        .getState()
        .then((res) => {
          if (!active) return;
          // Download polling must not replace connection rows or unsaved form values.
          setSnapshot((prev) => (prev ? { ...prev, binary: res.binary } : res));
          emitSandboxBinaryReady(res.binary.state === "ready");
        })
        .catch(() => {
          // Ignore transient poll errors
        });
    }, 400);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [api, shouldPollBinary]);

  const runAction = async (
    fn: () => Promise<PluginStateSnapshot>,
  ): Promise<boolean> => {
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

  // A server action returns the whole settings snapshot. Other rows may have
  // changed while it was in flight, so only apply the targeted result.
  const runRowAction = async (
    key: RowKey,
    action: RowAction,
    request: () => Promise<PluginStateSnapshot>,
  ): Promise<boolean> => {
    setPendingRows((prev) => ({ ...prev, [key]: action }));
    setRowErrors((prev) => ({ ...prev, [key]: "" }));
    const merge = (next: PluginStateSnapshot) => {
      if (key === "sandbox") {
        emitSandboxFeatureEnabled(Boolean(next.settings.sandboxFeatureEnabled));
      }
      if (key === "runtime" || key === "sandbox" || key === "local") {
        emitSandboxBinaryReady(next.binary.state === "ready");
      }
      setSnapshot((prev) => {
        if (!prev) return next;
        if (key === "sandbox") {
          return {
            ...prev,
            binary: next.binary,
            settings: {
              ...prev.settings,
              sandboxFeatureEnabled: next.settings.sandboxFeatureEnabled,
            },
          };
        }
        if (key === "runtime") {
          return {
            ...prev,
            binary: next.binary,
            settings: {
              ...prev.settings,
              localServer: {
                ...prev.settings.localServer,
                exposeLocalRuntime: next.settings.localServer.exposeLocalRuntime,
              },
            },
          };
        }
        if (key === "local") {
          return {
            ...prev,
            binary: next.binary,
            localServer: next.localServer,
            sharedMembers: next.sharedMembers,
            dshRemoteHost: next.dshRemoteHost,
            settings: {
              ...prev.settings,
              localServer: {
                ...next.settings.localServer,
                exposeLocalRuntime: prev.settings.localServer.exposeLocalRuntime,
              },
            },
          };
        }
        const id = key.slice("remote:".length);
        const updated = next.settings.remoteServers.find(
          (row) => row.id === id,
        );
        const remoteServers = prev.settings.remoteServers.flatMap((row) =>
          row.id !== id ? [row] : updated ? [updated] : [],
        );
        return { ...prev, settings: { ...prev.settings, remoteServers } };
      });
    };
    try {
      merge(await request());
      return true;
    } catch (error) {
      setRowErrors((prev) => ({
        ...prev,
        [key]: error instanceof Error ? error.message : String(error),
      }));
      try {
        merge(await api.getState());
      } catch {
        /* Preserve the operation error. */
      }
      return false;
    } finally {
      setPendingRows((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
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

  const localBusy = Boolean(pendingRows.local);
  const { binary, localServer, settings, acpAdapterInstalled } = snapshot;
  const acpInstallSpec =
    snapshot.acpAdapterRecommendedSpec?.trim() || ACP_ADAPTER_PACKAGE;
  const packageCopied = copiedKey === "acp-package";
  const copyPackageLabel = packageCopied
    ? t.banner.copied
    : t.banner.copyPackage;
  const localCfg = settings.localServer;
  const canShare = !!(localCfg.remoteEnabled && snapshot.dshRemoteHost.registered && snapshot.dshRemoteHost.canInvite);
  const sharedMembers = snapshot.sharedMembers ?? [];
  const isBinaryDownloading =
    binary.state === "checking" ||
    binary.state === "downloading" ||
    binary.state === "verifying";

  const networkInterfaces = resolveNetworkInterfaces(snapshot.networkInterfaces);
  const effectiveShareTarget = resolveShareTarget(
    networkInterfaces,
    shareTarget,
    localCfg.baseIp,
  );

  const tabItems: readonly [
    SegmentedTab<SettingsTab>,
    ...SegmentedTab<SettingsTab>[],
  ] = [
    { value: "sharing", id: "ar-tab-sharing", label: t.tabs.sharing },
    { value: "remote", id: "ar-tab-remote", label: t.tabs.remote },
    { value: "general", id: "ar-tab-general", label: t.tabs.general },
  ];

  const computeMemberShareUri = (member: SharedMemberInfo): string => {
    const shared = {
      username: member.username,
      ...(member.shareSecret ? { password: member.shareSecret } : {}),
      fingerprint: localServer.sshFingerprint,
    };
    return buildDirectShareUri({
      ...shared,
      host: effectiveShareTarget,
      sshPort: localCfg.sshPort,
    });
  };

  const triggerManualBinaryDownload = () => {
    setManualDownloadActive(true);
    setErrorMsg(null);
    void api
      .ensureBinary()
      .then(syncDrafts)
      .catch((err) => {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setManualDownloadActive(false);
      });
  };

  const triggerInstallAcpAdapter = () => {
    setInstallingAcp(true);
    void runAction(() => api.installAcpAdapter()).finally(() => {
      setInstallingAcp(false);
    });
  };

  return (
    <div
      className="ar-settings"
      style={styles.root}
      data-testid="agent-remote-settings"
    >
      <style>{`
        .ar-settings { container-type: inline-size; }
        .ar-sharing-link {
          background: none;
          border: 0;
          padding: 0;
          cursor: pointer;
          font: inherit;
        }
        .ar-sharing-link:hover { text-decoration: underline; }
        .ar-settings-list [aria-busy="true"] { cursor: progress; }
        .ar-settings-list {
          min-width: 0;
          padding-inline: 0;
          border-top: 0.5px solid var(--dsw-alias-border-l2);
        }
        .ar-settings-list > * + * {
          border-top: 0.5px solid var(--dsw-alias-border-l2);
        }
        .ar-modal-form input {
          box-sizing: border-box;
          width: 100%;
          min-width: 0;
        }
        .ar-agent-tags {
          display: flex;
          flex-wrap: wrap;
          gap: 4px 6px;
          align-items: center;
        }
        .ar-agent-tags > *, .ar-transport-tag {
          max-width: 100%;
          white-space: normal;
        }
        .ar-transport-tag { display: inline-flex; }
        .ar-transport-tag > *, .ar-agent-tags > * {
          padding: 1px 6px;
          min-height: 0;
          height: auto;
          line-height: 15px;
        }
        .ar-transport-tag > * { font-size: 12px; }
        .ar-agent-tags > [class], .ar-agent-tags > [data-tone] {
          font-size: 11px;
          overflow-wrap: anywhere;
        }
        .ar-fallback-tabs {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          padding: 2px;
          border-radius: var(--dsw-radius-md, 8px);
          background: var(--dsw-alias-bg-module-platform);
          max-width: 100%;
        }
        .ar-fallback-tab {
          flex: 1 1 auto;
          border: 0;
          border-radius: var(--dsw-radius-sm, 6px);
          background: transparent;
          color: var(--dsw-alias-label-secondary);
          font: inherit;
          font-size: 12px;
          font-weight: 500;
          padding: 5px 12px;
          cursor: pointer;
          white-space: nowrap;
        }
        .ar-fallback-tab.is-active {
          background: var(--dsw-alias-bg-layer-1);
          color: var(--dsw-alias-label-primary);
        }
        select.ar-settings-select {
          box-sizing: border-box;
          width: 100%;
          min-width: 0;
          height: 34px;
          padding: 0 8px;
          border: 0.5px solid var(--dsw-alias-border-l4);
          border-radius: var(--dsw-radius-md);
          background: var(--dsw-alias-bg-layer-1);
          /* Match DSH ModelsSection .selectInput. */
          appearance: none;
          padding-right: 32px;
          background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none'%3E%3Cpath d='M3 4.5L6 7.5L9 4.5' stroke='%2381858C' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
          background-repeat: no-repeat;
          background-position: right 12px center;
          background-size: 12px 12px;
          color: var(--dsw-alias-label-primary);
          font: inherit;
          font-size: 14px;
          text-overflow: ellipsis;
        }
        select.ar-settings-select:focus {
          border-color: var(--dsw-alias-state-business-primary);
        }
        select.ar-settings-select:disabled {
          color: var(--dsw-alias-label-tertiary);
        }
        @media (pointer: coarse) {
          select.ar-settings-select { font-size: 16px; }
        }
      `}</style>

      {errorMsg && (
        <div
          style={styles.errorBanner}
          role="alert"
          data-testid="agent-remote-error"
        >
          {errorMsg}
        </div>
      )}

      {(isBinaryDownloading || binary.state === "error") && (
        <div
          style={{
            padding: "10px 0",
            marginBottom: "10px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
          data-testid="binary-alert-bar"
          aria-live="polite"
        >
          <div style={styles.rowBetween}>
            <div style={styles.row}>
              <StateDot state={getBinaryStateDot(binary.state)} />
              <span style={styles.rowTitle}>{t.binary.title}</span>
              <span style={styles.muted}>
                {binary.version && `v${binary.version} · `}
                {t.binary.status[binary.state]}
                {isBinaryDownloading &&
                  binary.percent != null &&
                  ` (${binary.percent}%)`}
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
          {isBinaryDownloading && (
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
        </div>
      )}

      <div style={styles.tabBarWrap} data-testid="settings-tabs">
        {typeof SegmentedTabs === "function" ? (
          <SegmentedTabs
            size="sm"
            label={t.tabs.label}
            value={activeTab}
            onChange={setActiveTab}
            items={tabItems}
          />
        ) : (
          <div
            role="tablist"
            aria-label={t.tabs.label}
            className="ar-fallback-tabs"
          >
            {tabItems.map((item) => {
              const selected = activeTab === item.value;
              return (
                <button
                  key={item.value}
                  id={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`ar-fallback-tab${selected ? " is-active" : ""}`}
                  onClick={() => setActiveTab(item.value)}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {activeTab === "sharing" && (
        <section
          role="tabpanel"
          aria-labelledby="ar-tab-sharing"
          style={styles.tabPanel}
          data-testid="local-sharing-section"
        >
          <div
            className="ar-settings-list"
            data-testid="local-server-row"
            aria-busy={localBusy}
          >
            <div data-testid="local-ssh-row" style={styles.flatRow}>
              <div style={styles.rowBetween}>
                <div style={styles.row}>
                  <StateDot
                    state={
                      localCfg.enabled
                        ? getLocalStatusDot(localServer.status)
                        : "idle"
                    }
                  />
                  <strong style={styles.rowTitle}>
                    {t.remote.modal.transportDirect}
                  </strong>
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
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="local-settings-btn"
                    disabled={localBusy}
                    aria-label={`${t.remote.edit} ${t.remote.modal.transportDirect}`}
                    onClick={() => setModal({ kind: "local", mode: "edit" })}
                  >
                    {t.remote.edit}
                  </Button>
                  <span data-testid="local-enabled-switch">
                    <Switch
                      checked={localCfg.enabled}
                      disabled={localBusy}
                      label={t.remote.modal.transportDirect}
                      onChange={(next) => {
                        if (next && !localCfg.configured) {
                          setModal({ kind: "local", mode: "first-enable" });
                          return;
                        }
                        void runRowAction("local", "toggle", () =>
                          api.updateLocalServer({ enabled: next }),
                        );
                      }}
                    />
                  </span>
                </div>
              </div>
            </div>

            <div data-testid="local-remote-row" style={styles.flatRow}>
              <div style={styles.rowBetween}>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  <ShareInvite
                    key={canShare ? snapshot.dshRemoteHost.deviceId ?? "enabled" : "disabled"}
                    enabled={canShare}
                    api={api}
                    t={t}
                  >
                    <StateDot
                      state={
                        localCfg.remoteEnabled &&
                        snapshot.dshRemoteHost.registered
                          ? getLocalStatusDot(localServer.status)
                          : "idle"
                      }
                    />
                    <strong style={styles.rowTitle}>
                      {t.remote.modal.transportP2p}
                    </strong>
                    {snapshot.dshRemoteHost.installed &&
                    onOpenRemoteSettings ? (
                      <button
                        type="button"
                        className="ar-sharing-link"
                        style={styles.link}
                        data-testid="open-remote-settings"
                        onClick={onOpenRemoteSettings}
                      >
                        {t.local.openRemoteSettings}
                      </button>
                    ) : !snapshot.dshRemoteHost.installed ? (
                      <span style={styles.muted}>
                        {t.local.remoteUnavailable}
                      </span>
                    ) : null}
                  </ShareInvite>
                  {snapshot.dshRemoteHost.installed && (
                    <span
                      style={styles.muted}
                      data-testid="stream-host-instructions"
                    >
                      {snapshot.dshRemoteHost.registered
                        ? t.remote.modal.localStreamAuth
                        : t.remote.modal.dshClientUnavailable}
                    </span>
                  )}
                </div>
                <span data-testid="local-remote-enabled-switch">
                  <Switch
                    checked={Boolean(localCfg.remoteEnabled)}
                    disabled={
                      localBusy ||
                      (!localCfg.remoteEnabled &&
                        !snapshot.dshRemoteHost.registered)
                    }
                    label={t.remote.modal.transportP2p}
                    onChange={(next) => {
                      void runRowAction("local", "toggle", () =>
                        api.updateLocalServer({ remoteEnabled: next }),
                      );
                    }}
                  />
                </span>
              </div>
            </div>

            {(sharingEnabled(localCfg) || localServer.agents.length > 0) && (
              <div style={styles.flatRow}>
                <div style={styles.rowBetween}>
                  <div
                    className="ar-agent-tags"
                    data-testid="local-agent-badges"
                  >
                    {localServer.agents.length > 0 ? (
                      localServer.agents.map((agent) => (
                        <Tag key={agent.id} tone="neutral">
                          {agent.name}
                        </Tag>
                      ))
                    ) : (
                      <span style={styles.muted}>{t.local.noAgents}</span>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="local-refresh-agents-btn"
                    disabled={localBusy || busy}
                    onClick={() =>
                      void runRowAction("local", "probe", () =>
                        api.probeLocalAgents(),
                      )
                    }
                  >
                    {pendingRows.local === "probe"
                      ? t.local.refreshingAgents
                      : t.local.refreshAgents}
                  </Button>
                </div>
              </div>
            )}

            {localServer.error && (
              <div style={styles.flatRow}>
                <div style={styles.errorText}>{localServer.error}</div>
              </div>
            )}
            {rowErrors.local && (
              <div style={styles.flatRow}>
                <div role="alert" style={styles.errorText}>
                  {rowErrors.local}
                </div>
              </div>
            )}
          </div>

          {sharingEnabled(localCfg) && localServer.status === "running" && (
            <div style={styles.subSection} data-testid="shared-members-section">
              <div style={styles.rowBetween}>
                <h3 style={styles.title}>{t.members.title}</h3>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="add-shared-member-btn"
                  disabled={busy}
                  onClick={() => setModal({ kind: "member", member: null })}
                >
                  {t.members.add}
                </Button>
              </div>

              {sharedMembers.length === 0 ? (
                <div
                  className="ar-settings-list"
                  data-testid="shared-members-empty"
                >
                  <div style={styles.flatRow}>
                    <span style={styles.muted}>{t.members.empty}</span>
                  </div>
                </div>
              ) : (
                <div className="ar-settings-list">
                  {sharedMembers.map((member) => {
                    const disabledSet = new Set(member.disabledAgents);
                    const allowedAgents = localServer.agents.filter(
                      (a) => !disabledSet.has(a.id),
                    );
                    const copyKey = `member-uri-${member.id}`;
                    return (
                      <div
                        key={member.id}
                        style={styles.flatRow}
                        data-testid={`shared-member-row-${member.id}`}
                      >
                        <div style={styles.rowBetween}>
                          <div
                            style={{
                              ...styles.row,
                              minWidth: 0,
                              flex: "1 1 180px",
                            }}
                          >
                            <StateDot state={member.banned ? "idle" : "done"} />
                            <strong
                              style={styles.rowTitle}
                              title={
                                member.deviceName ? member.username : undefined
                              }
                            >
                              {member.deviceName ?? member.username}
                            </strong>
                            {member.devicePlatform && (
                              <span style={styles.muted}>
                                {member.devicePlatform}
                              </span>
                            )}
                            {member.isDevice && (
                              <span className="ar-transport-tag">
                                <Tag tone="info">
                                  {t.remote.modal.transportP2p}
                                </Tag>
                              </span>
                            )}
                          </div>
                          <div style={{ ...styles.row, marginInlineStart: "auto" }}>
                            {member.isDevice || !localCfg.enabled ? null : member.shareSecret ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                icon={<IconCopyOutlineRegular size={13} />}
                                data-testid={`member-copy-uri-${member.id}`}
                                onClick={() =>
                                  copyText(
                                    copyKey,
                                    computeMemberShareUri(member),
                                  )
                                }
                              >
                                {copiedKey === copyKey
                                  ? t.members.shareLinkCopied
                                  : t.members.copyShareLink}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-testid={`member-reset-copy-${member.id}`}
                                disabled={busy}
                                onClick={() =>
                                  void runAction(() =>
                                    api.updateSharedMember({
                                      userId: member.id,
                                      rotateSecret: true,
                                    }),
                                  )
                                }
                              >
                                {t.members.resetAndGenerate}
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`member-edit-${member.id}`}
                              disabled={busy}
                              onClick={() =>
                                setModal({ kind: "member", member })
                              }
                            >
                              {t.members.edit}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              style={{
                                color: "var(--dsw-alias-state-error-primary)",
                              }}
                              data-testid={`member-delete-${member.id}`}
                              disabled={busy}
                              onClick={() =>
                                void runAction(() =>
                                  api.deleteSharedMember(member.id),
                                )
                              }
                            >
                              {t.members.delete}
                            </Button>
                            <span data-testid={`member-toggle-${member.id}`}>
                              <Switch
                                checked={!member.banned}
                                disabled={busy}
                                label={member.deviceName ?? member.username}
                                onChange={(next) =>
                                  void runAction(() =>
                                    api.updateSharedMember({
                                      userId: member.id,
                                      enabled: next,
                                    }),
                                  )
                                }
                              />
                            </span>
                          </div>
                        </div>

                        {localServer.agents.length > 0 && (
                          <div className="ar-agent-tags">
                            {allowedAgents.length > 0 ? (
                              allowedAgents.map((agent) => (
                                <Tag key={agent.id} tone="neutral">
                                  {agent.name}
                                </Tag>
                              ))
                            ) : (
                              <span style={styles.muted}>
                                {t.members.noAllowedAgents}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {activeTab === "remote" && (
        <section
          role="tabpanel"
          aria-labelledby="ar-tab-remote"
          style={{ ...styles.tabPanel, gap: "8px" }}
          data-testid="remote-servers-section"
        >
          <div style={styles.rowBetween}>
            <h2 style={styles.title}>{t.remote.title}</h2>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="add-remote-server-btn"
              onClick={() => setModal({ kind: "remote", card: null })}
            >
              {t.remote.add}
            </Button>
          </div>

          {!acpAdapterInstalled && settings.remoteServers.length > 0 && (
            <div style={styles.helperBar} data-testid="remote-acp-helper-bar">
              <span
                style={{ ...styles.muted, flex: "1 1 200px", minWidth: 0 }}
              >
                {t.banner.acpAdapterMissingBody}
              </span>
              <div style={styles.row}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="remote-install-acp-btn"
                  disabled={busy || installingAcp}
                  onClick={triggerInstallAcpAdapter}
                >
                  {installingAcp
                    ? t.banner.installing
                    : t.banner.installAcpAdapter}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="remote-goto-general-btn"
                  onClick={() => setActiveTab("general")}
                >
                  {t.remote.goToGeneral}
                </Button>
              </div>
            </div>
          )}

          <div className="ar-settings-list">
            {settings.remoteServers.length === 0 && (
              <div style={styles.flatRow} data-testid="remote-servers-empty">
                <span style={styles.muted}>{t.remote.empty}</span>
              </div>
            )}
            {settings.remoteServers.map((card) => {
              const key: RowKey = `remote:${card.id}`;
              const pending = pendingRows[key];
              return (
                <div
                  key={card.id}
                  aria-busy={Boolean(pending)}
                  data-testid={`remote-card-${card.id}`}
                  style={styles.flatRow}
                >
                  <div style={styles.rowBetween}>
                    <div
                      style={{ ...styles.row, minWidth: 0, flex: "1 1 200px" }}
                    >
                      <StateDot
                        state={pending ? "ongoing" : getRemoteCardDot(card)}
                      />
                      <strong style={styles.rowTitle}>
                        {card.transport === "dsh-remote-p2p" &&
                        card.name === card.dshRemoteDeviceId
                          ? `${card.name.slice(0, 8)}…`
                          : card.name}
                      </strong>
                      {card.transport !== "dsh-remote-p2p" && (
                        <span style={styles.monoAddress}>
                          {card.username}@{card.host}
                        </span>
                      )}
                      <span className="ar-transport-tag">
                        <Tag tone="info">
                          {card.transport === "dsh-remote-p2p"
                            ? t.remote.modal.transportP2p
                            : "SSH"}
                        </Tag>
                      </span>
                    </div>

                    <div style={{ ...styles.row, marginInlineStart: "auto" }}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`remote-probe-${card.id}`}
                        disabled={Boolean(pending)}
                        onClick={() =>
                          void runRowAction(key, "probe", () =>
                            api.probeRemoteServer(card.id),
                          )
                        }
                      >
                        {pending === "probe" ? t.remote.probing : t.remote.probe}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`remote-edit-${card.id}`}
                        disabled={Boolean(pending)}
                        onClick={() => setModal({ kind: "remote", card })}
                      >
                        {t.remote.edit}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        style={{ color: "var(--dsw-alias-state-error-primary)" }}
                        data-testid={`remote-delete-${card.id}`}
                        disabled={Boolean(pending)}
                        onClick={() =>
                          void runRowAction(key, "delete", () =>
                            api.deleteRemoteServer(card.id),
                          )
                        }
                      >
                        {t.remote.delete}
                      </Button>
                      <span data-testid={`remote-toggle-${card.id}`}>
                        <Switch
                          checked={card.enabled}
                          disabled={Boolean(pending)}
                          label={`${card.name} enabled`}
                          onChange={(next) =>
                            void runRowAction(key, "toggle", () =>
                              api.toggleRemoteServer(card.id, next),
                            )
                          }
                        />
                      </span>
                    </div>
                  </div>

                  {card.transport === "dsh-remote-p2p" &&
                    (card.dshRemoteWebPort !== undefined ||
                      !snapshot.dshRemoteClient.available ||
                      card.lastError) && (
                      <div style={styles.muted}>
                        {card.dshRemoteWebPort !== undefined
                          ? t.remote.modal.migrate
                          : !snapshot.dshRemoteClient.available
                            ? t.remote.modal.dshClientUnavailable
                            : t.remote.modal.streamAuth}
                      </div>
                    )}

                  {card.agents.length > 0 && (
                    <div className="ar-agent-tags">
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
                          disabled={Boolean(pending)}
                          onClick={() =>
                            void runRowAction(key, "probe", () =>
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
                  {rowErrors[key] && rowErrors[key] !== card.lastError && (
                    <div role="alert" style={styles.errorText}>
                      {rowErrors[key]}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {activeTab === "general" && (
        <section
          role="tabpanel"
          aria-labelledby="ar-tab-general"
          style={styles.tabPanel}
          data-testid="general-settings-section"
        >
          <div className="ar-settings-list">
            <div
              style={styles.flatRow}
              data-testid="sandbox-feature-section"
              aria-busy={Boolean(pendingRows.sandbox)}
            >
              <div style={styles.rowBetween}>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  <h3 style={styles.itemTitle}>
                    {t.sandbox.featureSectionTitle}
                  </h3>
                  <span style={styles.muted}>
                    {t.sandbox.featureSectionDescription}
                  </span>
                  {rowErrors.sandbox && (
                    <span role="alert" style={styles.errorText}>
                      {rowErrors.sandbox}
                    </span>
                  )}
                </div>
                <span data-testid="sandbox-feature-switch">
                  <Switch
                    checked={Boolean(settings.sandboxFeatureEnabled)}
                    disabled={Boolean(pendingRows.sandbox)}
                    label={t.sandbox.featureSectionTitle}
                    onChange={(next) =>
                      void runRowAction("sandbox", "toggle", () =>
                        api.setSandboxFeatureEnabled(next),
                      )
                    }
                  />
                </span>
              </div>
            </div>

            <div
              style={styles.flatRow}
              data-testid="local-expose-runtime-section"
              aria-busy={Boolean(pendingRows.runtime)}
            >
              <div style={styles.rowBetween}>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  <h3 style={styles.itemTitle}>
                    {t.local.exposeRuntimeTitle}
                  </h3>
                  <span style={styles.muted}>
                    {t.local.exposeRuntimeDescription}
                  </span>
                  {rowErrors.runtime && (
                    <span role="alert" style={styles.errorText}>
                      {rowErrors.runtime}
                    </span>
                  )}
                </div>
                <div style={styles.row}>
                  {localCfg.exposeLocalRuntime && binary.state !== "ready" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="local-runtime-download-btn"
                      disabled={
                        busy || manualDownloadActive || isBinaryDownloading
                      }
                      onClick={triggerManualBinaryDownload}
                    >
                      {t.local.downloadComponent}
                    </Button>
                  )}
                  <span data-testid="local-expose-switch">
                    <Switch
                      checked={localCfg.exposeLocalRuntime}
                      disabled={Boolean(pendingRows.runtime)}
                      label={t.local.exposeRuntimeTitle}
                      onChange={(next) =>
                        void runRowAction("runtime", "toggle", () =>
                          api.updateLocalServer({ exposeLocalRuntime: next }),
                        )
                      }
                    />
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div style={styles.subSection} data-testid="components-section">
            <h3 style={styles.title}>{t.components.title}</h3>
            <div className="ar-settings-list">
              {acpAdapterInstalled ? (
                <div style={styles.flatRow}>
                  <div style={styles.rowBetween}>
                    <h3 style={styles.itemTitle}>
                      {t.banner.acpAdapterMissingTitle}
                    </h3>
                    <span style={styles.muted}>{t.components.installed}</span>
                  </div>
                </div>
              ) : (
                <div
                  style={{ ...styles.flatRow, gap: "6px" }}
                  data-testid="optional-acp-adapter"
                >
                  <div style={styles.rowBetween}>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      <h3 style={styles.itemTitle}>
                        {t.banner.acpAdapterMissingTitle}
                      </h3>
                      <span style={styles.muted}>
                        {t.banner.acpAdapterMissingBody}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="install-acp-adapter-btn"
                      disabled={busy || installingAcp}
                      onClick={triggerInstallAcpAdapter}
                    >
                      {installingAcp
                        ? t.banner.installing
                        : t.banner.installAcpAdapter}
                    </Button>
                  </div>
                  <div style={{ ...styles.row, flexWrap: "nowrap", gap: "4px" }}>
                    <code
                      style={{ ...styles.code, minWidth: 0, userSelect: "all" }}
                      data-testid="acp-adapter-package"
                    >
                      {acpInstallSpec}
                    </code>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      style={{ flexShrink: 0, width: "28px", padding: 0 }}
                      data-testid="copy-acp-package"
                      aria-label={copyPackageLabel}
                      title={copyPackageLabel}
                      icon={
                        packageCopied ? (
                          <IconCheckOutlineRegular size={16} />
                        ) : (
                          <IconCopyOutlineRegular size={16} />
                        )
                      }
                      onClick={() => copyText("acp-package", acpInstallSpec)}
                    />
                  </div>
                </div>
              )}

              <div style={styles.flatRow} data-testid="binary-footer-section">
                <div style={styles.rowBetween}>
                  <div
                    style={styles.row}
                    data-testid="binary-status-summary"
                    aria-live="polite"
                  >
                    <h3 style={styles.itemTitle}>{t.binary.title}</h3>
                    <StateDot state={getBinaryStateDot(binary.state)} />
                    <span style={styles.muted}>
                      {binary.version && `v${binary.version} · `}
                      {t.binary.status[binary.state]}
                      {isBinaryDownloading &&
                        binary.percent != null &&
                        ` (${binary.percent}%)`}
                    </span>
                  </div>
                  {(binary.state === "error" || binary.state === "idle") && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={
                        binary.state === "error"
                          ? "binary-retry-btn"
                          : "binary-recheck-btn"
                      }
                      disabled={busy}
                      onClick={() => void runAction(() => api.ensureBinary())}
                    >
                      {binary.state === "error"
                        ? t.binary.retry
                        : t.local.downloadComponent}
                    </Button>
                  )}
                </div>
                {isBinaryDownloading && (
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
                {binary.error && (
                  <div style={styles.errorText}>{binary.error}</div>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {modal?.kind === "local" && (
        <LocalServerModal
          key={modal.mode}
          mode={modal.mode}
          snapshot={snapshot}
          t={t}
          busy={localBusy}
          shareTarget={shareTarget}
          onShareTargetChange={setShareTarget}
          onSuggestPorts={(input) => api.suggestLocalPorts(input)}
          onClose={() => setModal((current) => (current === modal ? null : current))}
          onSave={(patch) =>
            runRowAction("local", "save", () => api.updateLocalServer(patch))
          }
        />
      )}

      {modal?.kind === "remote" && (
        <RemoteServerModal
          key={modal.card?.id ?? "new"}
          initial={modal.card}
          t={t}
          busy={
            modal.card
              ? Boolean(pendingRows[`remote:${modal.card.id}`])
              : busy
          }
          dshRemoteInstalled={Boolean(snapshot.dshRemoteClient?.installed)}
          dshRemoteClientAvailable={Boolean(
            snapshot.dshRemoteClient?.available,
          )}
          onListDevices={listDevices}
          onAcceptInvite={snapshot.dshRemoteClient?.canAcceptInvite ? api.acceptAgentShareInvite : undefined}
          onClose={() => setModal((current) => (current === modal ? null : current))}
          onSave={(input) =>
            input.id
              ? runRowAction(`remote:${input.id}`, "save", () =>
                  api.saveRemoteServer(input),
                )
              : runAction(() => api.saveRemoteServer(input))
          }
        />
      )}

      {modal?.kind === "member" && (
        <SharedMemberModal
          key={modal.member?.id ?? "new"}
          initial={modal.member}
          localAgents={localServer.agents}
          t={t}
          busy={busy}
          onClose={() => setModal((current) => (current === modal ? null : current))}
          onCreate={(input) => runAction(() => api.createSharedMember(input))}
          onUpdate={(input) => runAction(() => api.updateSharedMember(input))}
        />
      )}
    </div>
  );
}
