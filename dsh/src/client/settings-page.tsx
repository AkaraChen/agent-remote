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
  section: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "10px",
  },
  flatRow: {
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
  rowTitle: { fontSize: "12px", fontWeight: 500, lineHeight: 1.45 },
  itemTitle: {
    margin: 0, fontSize: "13px", fontWeight: 500, lineHeight: 1.45,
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
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 160px), 1fr))",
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
    overflowWrap: "anywhere" as const,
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

type SettingsLayout = "inline" | "tabs";
type SettingsTab = "sharing" | "remote" | "general";
const layoutKey = "dsh-agent-share.settings.layout";

function readLayout(): SettingsLayout {
  try {
    return window.localStorage.getItem(layoutKey) === "tabs" ? "tabs" : "inline";
  } catch {
    return "inline";
  }
}

// Inline groups and tabbed dialogs share all settings and form state.
const TabbedLayout = React.createContext<{
  active: SettingsTab;
  closeLabel: string;
  error?: string;
} | null>(null);

function SettingsPanel({ tab, children }: {
  tab: SettingsTab;
  children: React.ReactNode;
}) {
  const layout = React.useContext(TabbedLayout);
  if (!layout) return <>{children}</>;
  return (
    <div
      className="ar-tab-panel"
      role="tabpanel"
      id={`ar-tab-${tab}-panel`}
      aria-labelledby={`ar-tab-${tab}`}
      aria-hidden={layout.active !== tab}
      inert={layout.active !== tab}
    >
      {children}
    </div>
  );
}

function SettingsGroup({ children, open, ...props }: {
  children: React.ReactNode;
  open?: boolean;
  "data-testid": string;
}) {
  const dialog = React.useContext(TabbedLayout);
  return dialog
    ? <section className="ar-settings-group" {...props}>{children}</section>
    : <details className="ar-settings-group" open={open} {...props}>{children}</details>;
}

function GroupSummary({ title, children, nested = false }: {
  title: string;
  children?: React.ReactNode;
  nested?: boolean;
}) {
  const Heading = nested ? "h3" : "h2";
  if (React.useContext(TabbedLayout)) {
    return (
      <div style={styles.rowBetween}>
        <Heading style={styles.title}>{title}</Heading>
        {children}
      </div>
    );
  }
  return (
    <summary>
      <Heading style={{ ...styles.title, flex: 1 }}>{title}</Heading>
      {children && (
        <span onClick={(event) => {
          event.preventDefault();
          const group = event.currentTarget.closest("details");
          if (group) group.open = true;
        }}>
          {children}
        </span>
      )}
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </summary>
  );
}

type EditorProps = {
  hideTitle?: boolean;
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  footer: React.ReactNode;
  onClose: () => void;
};

function SettingsEditor(props: EditorProps) {
  const layout = React.useContext(TabbedLayout);
  if (!layout) return <InlineEditor {...props} />;
  return (
    <Modal open title={props.title} closeLabel={layout.closeLabel} onClose={props.onClose} footer={props.footer}>
      <div style={styles.modalForm}>
        {props.actions}
        {props.children}
        {layout.error && <div role="alert" style={styles.errorBanner}>{layout.error}</div>}
      </div>
    </Modal>
  );
}

function InlineEditor({ title, hideTitle, actions, children, footer, onClose }: EditorProps) {
  const panel = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    const trigger = document.activeElement;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, []);
  React.useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented &&
          (event.target === window || panel.current?.contains(event.target as Node))) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [onClose]);
  return (
    <section ref={panel} tabIndex={-1} aria-label={title} className="ar-inline-editor">
      {(!hideTitle || actions) && (
        <div style={styles.rowBetween}>
          {!hideTitle && <h3 style={styles.itemTitle}>{title}</h3>}
          {actions}
        </div>
      )}
      {children}
      {footer}
    </section>
  );
}

function useShareInvite(api?: AgentRemoteRpcApi) {
  const [invite, setInvite] = React.useState<Awaited<ReturnType<AgentRemoteRpcApi["createAgentShareInvite"]>>>();
  const [pending, setPending] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!invite) return;
    const timer = setTimeout(() => setInvite(undefined), Math.max(0, invite.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invite]);

  const create = async () => {
    if (!api || pending) return;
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

  return { invite, pending, failed, copied, setCopied, create };
}

function RemoteServerEditor({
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
  const [legacy, setLegacy] = React.useState(initial?.dshRemoteWebPort !== undefined);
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
  const [identityPath, setIdentityPath] = React.useState(initial?.identityPath ?? "");
  const [fingerprint, setFingerprint] = React.useState(initial?.fingerprint ?? "");
  const [pasteNotice, setPasteNotice] = React.useState<string | null>(null);
  const [p2pPasteValue, setP2pPasteValue] = React.useState("");
  const clipboardRequest = React.useRef(0);
  const [error, setError] = React.useState<string | null>(null);
  const hostInputRef = React.useRef<HTMLInputElement | null>(null);
  const clipboardReadable = canReadClipboard();

  const editingRemote = initial?.transport === "dsh-remote-p2p";
  const showTransportToggle =
    dshRemoteInstalled || dshRemoteClientAvailable || transport === "dsh-remote-p2p";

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
        setLegacy(!!parsed.legacyP2p);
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
    [editingRemote, t.remote.modal.pasteApplied, t.remote.modal.remoteLinkRequired],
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
  const switchInviteMode = async () => {
    setEnteringInvite(!enteringInvite);
    setError(null);
    setPasteNotice(null);
    const request = ++clipboardRequest.current;
    if (enteringInvite || !clipboardReadable) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (request === clipboardRequest.current && text && text.length <= 1024) {
        setInviteCode(text);
      }
    } catch {
      // Manual entry remains available when clipboard access is denied.
    }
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
      {editingRemote && clipboardReadable && (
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
    <div className="ar-connection-field">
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
    <SettingsEditor
      onClose={onClose}
      actions={editingRemote ? deviceActions : undefined}
      title={initial ? t.remote.modal.editTitle : t.remote.modal.addTitle}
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
              onChange={(next) => {
                if (accepting) return;
                clipboardRequest.current++;
                setTransport(next);
              }}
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
                  onChange={e => {
                    clipboardRequest.current++;
                    setInviteCode(e.target.value);
                  }}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitForm();
                    }
                  }} />
              </div>
            ) : (
              <>
                {editingRemote && !clipboardReadable && (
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

                <div className="ar-host-alias">
                  <div className="ar-connection-field">
                    <div style={styles.rowBetween}>
                      <label style={styles.label} htmlFor="ar-remote-dsh-device">
                        {editingRemote ? t.remote.modal.deviceHost : t.remote.modal.dshDevice}
                      </label>
                      {!editingRemote && deviceActions}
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
                </div>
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
          </div>
        ) : (
          <div className="ar-host-alias">
            <div className="ar-connection-field">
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
            <div className="ar-connection-field">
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
              <div className="ar-connection-field">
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
              <div className="ar-connection-field">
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
          </div>
        )}

        {editingRemote && (dshRemoteDeviceId || fingerprint) && (
          <details style={{ ...styles.muted, overflowWrap: "anywhere" }}>
            <summary style={{ ...styles.label, cursor: "pointer" }}>
              {t.remote.modal.connectionDetails}
            </summary>
            <dl style={{ ...styles.field, margin: "8px 0 0" }}>
              {dshRemoteDeviceId && (
                <>
                  <dt>{t.remote.modal.deviceIdLabel}</dt>
                  <dd style={{ ...styles.monoAddress, margin: 0 }} data-testid="remote-device-id">
                    {dshRemoteDeviceId}
                  </dd>
                </>
              )}
              {fingerprint && (
                <>
                  <dt>{t.remote.modal.fingerprintPreset}</dt>
                  <dd style={{ ...styles.monoAddress, margin: 0 }} data-testid="remote-preset-fingerprint">
                    {fingerprint}
                  </dd>
                </>
              )}
            </dl>
          </details>
        )}

        {error && <div style={styles.errorBanner}>{error}</div>}
      </form>
    </SettingsEditor>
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

function LocalServerEditor({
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
  onSuggestPorts: (input: SuggestLocalPortsInput) => Promise<SuggestedLocalPorts>;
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
    // Only auto-scan when opening the editor
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedIfaceValue =
    customIpMode || !networkInterfaces.some((i) => i.address === baseIpDraft)
      ? CUSTOM_IP_VALUE
      : baseIpDraft;

  const shareHostCandidates = networkInterfaces.filter((i) =>
    localCfg.baseIp === "0.0.0.0" ? i.kind !== "any" : i.address === localCfg.baseIp);
  const effectiveShareTarget = resolveShareTarget(
    networkInterfaces, shareTarget, localCfg.baseIp,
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
    <SettingsEditor
      hideTitle={mode === "edit"}
      onClose={onClose}
      title={
        mode === "first-enable"
          ? t.local.enableModalTitle
          : t.local.modalTitle
      }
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
            <div style={styles.flatDividerRow}>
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
    </SettingsEditor>
  );
}

function SharedMemberEditor({
  inviteApi,
  initial,
  localAgents,
  t,
  busy,
  onClose,
  onCreate,
  onUpdate,
}: {
  inviteApi?: AgentRemoteRpcApi;
  initial: SharedMemberInfo | null;
  localAgents: ProbedAgentInfo[];
  t: LocaleBundle;
  busy: boolean;
  onClose: () => void;
  onCreate: (input: CreateSharedMemberInput) => Promise<boolean>;
  onUpdate: (input: UpdateSharedMemberInput) => Promise<boolean>;
}) {
  const [transport, setTransport] = React.useState<"direct" | "dsh-remote-p2p">("direct");
  const inviting = !initial && !!inviteApi && transport === "dsh-remote-p2p";
  const invitation = useShareInvite(inviteApi);
  const labels = t.remote.modal;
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
      if (!/^[a-zA-Z0-9_-]{2,32}$/.test(trimmed) || trimmed.toLowerCase() === "admin") {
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
    <SettingsEditor
      onClose={onClose}
      title={initial ? t.members.modal.editTitle : t.members.modal.addTitle}
      footer={
        <div style={{ ...styles.row, justifyContent: "flex-end" }}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="member-modal-cancel"
            onClick={onClose}
          >
            {inviting ? t.remote.modal.close : t.members.modal.cancel}
          </Button>
          {inviting ? (
            <Button type="button" size="sm" variant="primary"
              data-testid={invitation.invite ? "member-copy-invite" : "member-create-invite"}
              disabled={busy || invitation.pending}
              onClick={() => {
                if (invitation.invite) void copyToClipboard(invitation.invite.code).then(invitation.setCopied);
                else void invitation.create();
              }}>
              {invitation.invite ? (invitation.copied ? t.banner.copied : labels.copyCode)
                : invitation.pending ? labels.creatingInvite : invitation.failed ? t.binary.retry : labels.generateInvite}
            </Button>
          ) : <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="member-modal-save"
            disabled={busy || (!initial && !username.trim())}
            onClick={() => void handleSubmit()}
          >
            {t.members.modal.save}
          </Button>}
        </div>
      }
    >
      {!initial && inviteApi && (
        <div style={styles.modalForm}>
          <SegmentedControl
            id="ar-member-transport"
            label={t.remote.modal.transport}
            value={transport}
            options={[
              { value: "direct", label: t.remote.modal.transportDirect },
              { value: "dsh-remote-p2p", label: t.remote.modal.transportP2p },
            ]}
            onChange={setTransport}
            disabled={busy}
          />
          {inviting && (
            <div style={{ ...styles.field, gap: "8px" }}>
              <span style={styles.muted}>{labels.inviteHelp}</span>
              {invitation.failed && <span role="alert" style={styles.errorText}>{labels.createFailed}</span>}
              {invitation.invite && (
                <>
                  <Input style={{ width: "100%" }} aria-label={labels.inviteCode} readOnly
                    value={invitation.invite.code} onFocus={e => e.target.select()} />
                  <span style={styles.muted}>{labels.expires} {new Date(invitation.invite.expiresAt).toLocaleTimeString()}</span>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {!inviting && <form
        style={styles.modalForm}
        data-testid="shared-member-modal"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="ar-member-fields">
          <div style={styles.field}>
            <label style={styles.label} htmlFor="ar-member-username">
              {t.members.modal.username}
            </label>
            {initial ? (
              <strong data-testid="member-modal-username-readonly">
                {initial.deviceName ?? initial.username}
                {initial.deviceName && <span style={styles.monoAddress}> · {initial.username}</span>}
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
              <div style={{ ...styles.row, gap: "10px 24px", minHeight: "34px" }}>
                {localAgents.map((agent) => {
                  const allowed = !disabledAgents.has(agent.id);
                  return (
                    <div
                      key={agent.id}
                      style={{ ...styles.row, flexWrap: "nowrap", maxWidth: "100%" }}
                      data-testid={`member-agent-toggle-${agent.id}`}
                    >
                      <span style={{ ...styles.rowTitle, minWidth: 0 }}>{agent.name}</span>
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
        </div>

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
      </form>}
    </SettingsEditor>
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
  const [layout, setLayout] = React.useState<SettingsLayout>(readLayout);
  const [activeTab, setActiveTab] = React.useState<SettingsTab>("sharing");
  const tabbed = layout === "tabs";
  const tabs = [
    { value: "sharing", id: "ar-tab-sharing", panelId: "ar-tab-sharing-panel", label: t.tabs.sharing },
    { value: "remote", id: "ar-tab-remote", panelId: "ar-tab-remote-panel", label: t.tabs.remote },
    { value: "general", id: "ar-tab-general", panelId: "ar-tab-general-panel", label: t.tabs.general },
  ] as const;
  const [snapshot, setSnapshot] = React.useState<PluginStateSnapshot | null>(null);
  const [shareTarget, setShareTarget] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [pendingRows, setPendingRows] = React.useState<Partial<Record<RowKey, RowAction>>>({});
  const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [editor, setEditor] = React.useState<
    | { kind: "local-remote" }
    | { kind: "local"; mode: "edit" | "first-enable" }
    | { kind: "remote"; card: RemoteServerCard | null }
    | { kind: "member"; member: SharedMemberInfo | null }
    | null
  >(null);
  const [dialogFailure, setDialogFailure] = React.useState<{ editor: typeof editor; message: string }>();
  const listDevices = React.useCallback(() => api.listDshRemoteDevices(), [api]);
  const [manualDownloadActive, setManualDownloadActive] = React.useState(false);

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
          setSnapshot(prev => prev ? { ...prev, binary: res.binary } : res);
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

  const runAction = async (fn: () => Promise<PluginStateSnapshot>): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    setDialogFailure(undefined);
    try {
      const next = await fn();
      syncDrafts(next);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (tabbed && editor) setDialogFailure({ editor, message });
      else setErrorMsg(message);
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
    if (action === "save") setDialogFailure(undefined);
    setPendingRows(prev => ({ ...prev, [key]: action }));
    setRowErrors(prev => ({ ...prev, [key]: "" }));
    const merge = (next: PluginStateSnapshot) => {
      if (key === "sandbox") emitSandboxFeatureEnabled(Boolean(next.settings.sandboxFeatureEnabled));
      if (key === "runtime" || key === "sandbox" || key === "local") {
        emitSandboxBinaryReady(next.binary.state === "ready");
      }
      setSnapshot(prev => {
        if (!prev) return next;
        if (key === "sandbox") {
          return {
            ...prev,
            binary: next.binary,
            settings: { ...prev.settings, sandboxFeatureEnabled: next.settings.sandboxFeatureEnabled },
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
        const updated = next.settings.remoteServers.find(row => row.id === id);
        const remoteServers = prev.settings.remoteServers.flatMap(row =>
          row.id !== id ? [row] : updated ? [updated] : [],
        );
        return { ...prev, settings: { ...prev.settings, remoteServers } };
      });
    };
    try {
      merge(await request());
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (tabbed && editor && action === "save") setDialogFailure({ editor, message });
      else setRowErrors(prev => ({ ...prev, [key]: message }));
      try { merge(await api.getState()); } catch { /* Preserve the operation error. */ }
      return false;
    } finally {
      setPendingRows(prev => {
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
  const acpInstallSpec = snapshot.acpAdapterRecommendedSpec?.trim() || ACP_ADAPTER_PACKAGE;
  const packageCopied = copiedKey === "acp-package";
  const copyPackageLabel = packageCopied ? t.banner.copied : t.banner.copyPackage;
  const localCfg = settings.localServer;
  const canShare = !!(localCfg.remoteEnabled && snapshot.dshRemoteHost.registered && snapshot.dshRemoteHost.canInvite);
  const sharedMembers = snapshot.sharedMembers ?? [];
  const isBinaryDownloading =
    binary.state === "checking" ||
    binary.state === "downloading" ||
    binary.state === "verifying";

  const networkInterfaces = resolveNetworkInterfaces(snapshot.networkInterfaces);
  const effectiveShareTarget = resolveShareTarget(
    networkInterfaces, shareTarget, localCfg.baseIp,
  );

  const remoteEditor = editor?.kind === "remote" && (
    <RemoteServerEditor
      key={editor.card?.id ?? "new"}
      initial={editor.card}
      t={t}
      busy={editor.card ? Boolean(pendingRows[`remote:${editor.card.id}`]) : busy}
      dshRemoteInstalled={Boolean(snapshot.dshRemoteClient?.installed)}
      dshRemoteClientAvailable={Boolean(snapshot.dshRemoteClient?.available)}
      onListDevices={listDevices}
      onAcceptInvite={snapshot.dshRemoteClient?.canAcceptInvite ? api.acceptAgentShareInvite : undefined}
      onClose={() => setEditor(current => current === editor ? null : current)}
      onSave={(input) => input.id
        ? runRowAction(`remote:${input.id}`, "save", () => api.saveRemoteServer(input))
        : runAction(() => api.saveRemoteServer(input))}
    />
  );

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

  return (
    <div className="ar-settings" style={styles.root} data-testid="agent-remote-settings">
      <style>{`
        .ar-settings { container-type: inline-size; }
        .ar-layout-bar { display: flex; justify-content: flex-end; margin-bottom: 14px; }
        .ar-settings-tabs { margin-bottom: 14px; }
        .ar-settings-tabs > [role="tablist"] { width: 100%; box-sizing: border-box; }
        /* Stack the panels in one grid cell so the tallest tab sets the shared height. */
        .ar-tab-panels { display: grid; grid-template-columns: minmax(0, 1fr); }
        .ar-tab-panel {
          grid-area: 1 / 1;
          min-height: 0;
          max-height: clamp(260px, 60dvh, 680px);
          overflow: auto;
          scrollbar-gutter: stable;
        }
        .ar-tab-panel[aria-hidden="true"] { visibility: hidden; }
        .ar-settings section.ar-settings-group { border-top: none; padding-top: 0; }
        .ar-settings section.ar-settings-group + section.ar-settings-group { margin-top: 8px; }
        .ar-settings-list:empty { display: none; }
        .ar-sharing-row, .ar-component-row {
          display: grid;
          grid-template-columns: 13em minmax(0, 1fr) auto;
          align-items: center;
          gap: 4px 12px;
        }
        .ar-component-row { min-height: 28px; }
        .ar-component-package {
          display: flex;
          align-items: center;
          gap: 4px;
          min-width: 0;
        }
        .ar-component-package code { min-width: 0; overflow-wrap: anywhere; user-select: all; }
        .ar-component-status {
          display: flex;
          align-items: center;
          min-width: 4.5em;
          gap: 6px;
          color: var(--dsw-alias-label-secondary);
          font-size: 12px;
        }
        .ar-sharing-row + .ar-sharing-row, .ar-inline-editor + .ar-sharing-row {
          border-top: 0.5px solid var(--dsw-alias-border-l2);
          padding-top: 10px;
        }
        .ar-sharing-detail { overflow-wrap: anywhere; }
        .ar-sharing-link {
          background: none;
          border: 0;
          padding: 0;
          cursor: pointer;
          font: inherit;
        }
        .ar-sharing-row > .ar-sharing-actions { grid-area: 1 / -2; }
        .ar-sharing-link:enabled:hover { text-decoration: underline; }
        @container (max-width: 520px) {
          .ar-sharing-row, .ar-component-row { grid-template-columns: minmax(0, 1fr) auto; }
          .ar-sharing-detail, .ar-component-package { grid-column: 1 / -1; }
          .ar-component-status { grid-area: 1 / 2; }
          .ar-sharing-actions { grid-area: 1 / 2; }
        }
        .ar-inline-editor {
          display: flex;
          flex-direction: column;
          gap: 14px;
          padding: 16px 0;
          min-width: 0;
          scroll-margin: 16px;
        }
        .ar-inline-editor:focus { outline: none; }
        .ar-inline-editor:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 3px; }
        .ar-settings-group {
          min-width: 0;
          padding: 14px 0;
          border-top: 1px solid var(--dsw-alias-border-l2);
        }
        .ar-settings-group > summary {
          display: flex;
          align-items: center;
          gap: 10px;
          cursor: pointer;
          list-style: none;
        }
        .ar-settings-group > summary::-webkit-details-marker { display: none; }
        .ar-settings-group > summary > svg { color: var(--dsw-alias-label-secondary); flex: none; }
        .ar-settings-group[open] > summary > svg { transform: rotate(180deg); }
        .ar-settings-group > .ar-settings-group { margin-top: 14px; padding-bottom: 0; }
        .ar-settings-list [aria-busy="true"] { cursor: progress; }
        .ar-settings-list {
          min-width: 0;
          margin-top: 10px;
          padding-inline: 12px;
          border: 1px solid var(--dsw-alias-border-l2);
          border-radius: 10px;
        }
        .ar-settings-list > * + * { border-top: 1px solid var(--dsw-alias-border-l2); }
        .ar-settings-list > div > .ar-inline-editor {
          padding: 8px 0 0;
          gap: 10px;
        }
        .ar-access-list {
          display: grid;
          grid-template-columns: minmax(0, 1fr) minmax(max-content, 0.7fr) max-content;
          column-gap: 16px;
        }
        .ar-access-list > :not(.ar-access-row),
        .ar-access-row > .ar-access-actions ~ * { grid-column: 1 / -1; min-width: 0; }
        .ar-access-row {
          display: grid;
          grid-column: 1 / -1;
          grid-template-columns: subgrid;
          align-items: center;
          padding: 12px 0;
          row-gap: 8px;
        }
        .ar-access-name { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 4px 8px; }
        .ar-access-actions {
          grid-column: -2;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: flex-end;
          gap: 8px;
        }
        .ar-access-agents { grid-column: 2; }
        @container (max-width: 600px) {
          .ar-access-list { grid-template-columns: minmax(0, 1fr); }
          .ar-access-row { grid-template-columns: minmax(0, 1fr) auto; }
          .ar-access-address { flex-basis: 100%; }
          .ar-access-name:has(.ar-access-address) { align-items: start; }
          .ar-access-name:has(.ar-access-address) > :first-child { margin-top: 5px; }
          .ar-access-row > .ar-transport-tag { justify-self: end; align-self: start; }
          .ar-access-actions { grid-column: 1 / -1; }
        }
        .ar-member-fields { display: flex; flex-direction: column; gap: 12px; }
        .ar-member-fields input { width: 100%; }
        .ar-agent-tags { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; }
        .ar-agent-tags > *, .ar-transport-tag { max-width: 100%; white-space: normal; }
        .ar-transport-tag { display: inline-flex; }
        .ar-transport-tag > *, .ar-agent-tags > * {
          padding: 1px 6px;
          min-height: 0;
          height: auto;
          line-height: 15px;
        }
        .ar-transport-tag > * { font-size: 12px; }
        .ar-agent-tags > [class], .ar-agent-tags > [data-tone] { font-size: 11px; overflow-wrap: anywhere; }
        .ar-host-alias {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(min(100%, max(220px, 45%)), 1fr));
          gap: 12px;
        }
        .ar-connection-field {
          display: grid;
          grid-row: span 2;
          grid-template-rows: subgrid;
          row-gap: 4px;
          min-width: 0;
        }
        .ar-connection-field > :first-child { align-self: center; }
        .ar-connection-field > :last-child { min-width: 0; }
        .ar-host-alias input { box-sizing: border-box; width: 100%; min-width: 0; }
        .ar-settings-list .ar-inline-editor input { box-sizing: border-box; min-width: 0; max-width: 100%; }
        .ar-settings-features {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
        .ar-settings-features > section {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 16px;
          padding: 14px 0;
          min-width: 0;
        }
        @container (min-width: 521px) {
          .ar-settings-features > section:first-child { padding-inline-end: 16px; }
          .ar-settings-features > section + section {
            border-top: none;
            padding-inline-start: 16px;
            border-inline-start: 0.5px solid var(--dsw-alias-border-l2);
          }
        }
        @container (max-width: 520px) {
          .ar-settings-features { grid-template-columns: minmax(0, 1fr); }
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
      <div className="ar-layout-bar" data-testid="settings-layout">
        <SegmentedControl<SettingsLayout>
          id="ar-layout"
          label={t.layout.label}
          value={layout}
          options={[
            { value: "inline", label: t.layout.inline },
            { value: "tabs", label: t.layout.tabs },
          ]}
          disabled={!!editor}
          onChange={next => {
            setLayout(next);
            try {
              window.localStorage.setItem(layoutKey, next);
            } catch {
              // Keep the selection for this page when storage is unavailable.
            }
          }}
        />
      </div>
      <div role="tabpanel" id={`ar-layout-${layout}-panel`} aria-labelledby={`ar-layout-${layout}`}>
        {tabbed && (
          <div className="ar-settings-tabs" data-testid="settings-tabs">
            {typeof SegmentedTabs === "function" ? (
              <SegmentedTabs size="sm" label={t.tabs.label} value={activeTab} onChange={setActiveTab} items={tabs} />
            ) : (
              <SegmentedControl id="ar-tab" label={t.tabs.label} value={activeTab} onChange={setActiveTab} options={tabs} />
            )}
          </div>
        )}
      {errorMsg && (
        <div style={styles.errorBanner} role="alert" data-testid="agent-remote-error">
          {errorMsg}
        </div>
      )}

      <TabbedLayout.Provider value={tabbed ? {
        active: activeTab,
        closeLabel: t.remote.modal.close,
        error: dialogFailure?.editor === editor ? dialogFailure.message : undefined,
      } : null}>
      <div className={tabbed ? "ar-tab-panels" : undefined}>
      <SettingsPanel tab="sharing">
      <SettingsGroup open data-testid="local-sharing-section">
        <GroupSummary title={t.local.gatewayTitle} />
        <div className="ar-settings-list">
          <div data-testid="local-server-row" aria-busy={localBusy} style={styles.flatRow}>
            <div data-testid="local-ssh-row" className="ar-sharing-row">
              <div style={styles.row}>
                {t.remote.modal.transportDirect}
                <StateDot state={localCfg.enabled ? getLocalStatusDot(localServer.status) : "idle"} />
              </div>
              <div className="ar-sharing-detail">
                {localCfg.enabled && (
                  <span style={styles.monoAddress} data-testid="local-address-summary">
                    {localCfg.baseIp}:{localCfg.sshPort}
                  </span>
                )}
              </div>
              <div className="ar-sharing-actions" style={styles.row}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="local-settings-btn"
                  disabled={localBusy}
                  aria-label={`${t.remote.edit} ${t.remote.modal.transportDirect}`}
                  aria-expanded={editor?.kind === "local"}
                  onClick={() => setEditor(editor?.kind === "local" ? null : { kind: "local", mode: "edit" })}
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
                        setEditor({ kind: "local", mode: "first-enable" });
                        return;
                      }
                      void runRowAction("local", "toggle", () => api.updateLocalServer({ enabled: next }));
                    }}
                  />
                </span>
              </div>
            </div>
            {editor?.kind === "local" && (
              <LocalServerEditor
                key={editor.mode}
                mode={editor.mode}
                snapshot={snapshot}
                t={t}
                busy={localBusy}
                shareTarget={shareTarget}
                onShareTargetChange={setShareTarget}
                onSuggestPorts={(input) => api.suggestLocalPorts(input)}
                onClose={() => setEditor(current => current === editor ? null : current)}
                onSave={(patch) => runRowAction("local", "save", () => api.updateLocalServer(patch))}
              />
            )}
            <div data-testid="local-remote-row" className="ar-sharing-row">
              <div style={styles.row}>
                {t.remote.modal.transportP2p}
                <StateDot state={localCfg.remoteEnabled && snapshot.dshRemoteHost.registered
                  ? getLocalStatusDot(localServer.status) : "idle"} />
              </div>
              <div className="ar-sharing-detail" style={styles.row}>
                {onOpenRemoteSettings && snapshot.dshRemoteHost.installed ? (
                  <button
                    type="button"
                    className="ar-sharing-link"
                    style={styles.link}
                    data-testid="open-remote-settings"
                    onClick={onOpenRemoteSettings}
                  >
                    {t.local.openRemoteSettings}
                  </button>
                ) : (
                  <span style={styles.muted}>{t.local.remoteUnavailable}</span>
                )}
              </div>
              <div className="ar-sharing-actions" style={styles.row}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="local-remote-settings-btn"
                  disabled={localBusy}
                  aria-label={`${t.remote.edit} ${t.remote.modal.transportP2p}`}
                  aria-expanded={editor?.kind === "local-remote"}
                  onClick={() => setEditor(editor?.kind === "local-remote" ? null : { kind: "local-remote" })}
                >
                  {t.remote.edit}
                </Button>
                <span data-testid="local-remote-enabled-switch">
                  <Switch
                    checked={Boolean(localCfg.remoteEnabled)}
                    disabled={localBusy || (!localCfg.remoteEnabled && !snapshot.dshRemoteHost.registered)}
                    label={t.remote.modal.transportP2p}
                    onChange={(next) => {
                      void runRowAction("local", "toggle", () => api.updateLocalServer({ remoteEnabled: next }));
                    }}
                  />
                </span>
              </div>
            </div>
            {editor?.kind === "local-remote" && (
              <SettingsEditor
                hideTitle
                title={t.remote.modal.transportP2p}
                onClose={() => setEditor(null)}
                footer={<Button type="button" variant="outline" size="sm" onClick={() => setEditor(null)}>{t.remote.modal.close}</Button>}
              >
                {snapshot.dshRemoteHost.deviceId && (
                  <div style={styles.row}>
                    <span style={styles.muted}>{t.remote.modal.deviceIdLabel}</span>
                    <span style={styles.monoAddress}>{snapshot.dshRemoteHost.deviceId}</span>
                  </div>
                )}
                <div style={styles.section} data-testid="dsh-remote-host-bar">
                  <span style={styles.muted} data-testid="stream-host-instructions">
                    {snapshot.dshRemoteHost.registered
                      ? t.remote.modal.localStreamAuth
                      : t.remote.modal.dshClientUnavailable}
                  </span>
                </div>
              </SettingsEditor>
            )}

            {localServer.error && (
              <div style={styles.errorText}>{localServer.error}</div>
            )}
          </div>
          {rowErrors.local && <div role="alert" style={styles.errorText}>{rowErrors.local}</div>}
        </div>

        {sharingEnabled(localCfg) && localServer.status === "running" && (
          <SettingsGroup data-testid="shared-members-section">
            <GroupSummary title={t.members.title} nested>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="add-shared-member-btn"
                disabled={busy}
                onClick={() => {
                  setEditor({ kind: "member", member: null });
                }}
              >
                {t.members.add}
              </Button>
            </GroupSummary>

            {editor?.kind === "member" && (
              <div className="ar-settings-list">
                <SharedMemberEditor
                  key={editor.member?.id ?? (canShare ? `invite-${snapshot.dshRemoteHost.deviceId}` : "new")}
                  inviteApi={canShare ? api : undefined}
                  initial={editor.member}
                  localAgents={localServer.agents}
                  t={t}
                  busy={busy}
                  onClose={() => setEditor(current => current === editor ? null : current)}
                  onCreate={(input) => runAction(() => api.createSharedMember(input))}
                  onUpdate={(input) => runAction(() => api.updateSharedMember(input))}
                />
              </div>
            )}
            {sharedMembers.length === 0 ? (
              <div style={{ ...styles.muted, marginTop: "10px" }} data-testid="shared-members-empty">
                <span style={styles.muted}>{t.members.empty}</span>
              </div>
            ) : (
              <div className="ar-settings-list ar-access-list">
                {sharedMembers.map((member) => {
                  const disabledSet = new Set(member.disabledAgents);
                  const allowedAgents = localServer.agents.filter(
                    (a) => !disabledSet.has(a.id),
                  );
                  const copyKey = `member-uri-${member.id}`;
                  return (
                    <div
                      key={member.id}
                      className="ar-access-row"
                      data-testid={`shared-member-row-${member.id}`}
                    >
                      <div className="ar-access-name">
                        <StateDot state={member.banned ? "idle" : "done"} />
                        <div style={styles.row}>
                          <strong style={styles.rowTitle} title={member.deviceName ? member.username : undefined}>
                            {member.deviceName ?? member.username}
                          </strong>
                          {member.devicePlatform && <span style={styles.muted}>{member.devicePlatform}</span>}
                        </div>
                        {localServer.agents.length > 0 && (
                          <div className="ar-agent-tags ar-access-agents">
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
                      <span className="ar-transport-tag">
                        <Tag tone={member.isDevice ? "info" : "neutral"}>
                          {member.isDevice ? t.remote.modal.transportP2p : t.remote.modal.transportDirect}
                        </Tag>
                      </span>
                      <div className="ar-access-actions">
                        {member.isDevice || !localCfg.enabled ? null : member.shareSecret ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            icon={<IconCopyOutlineRegular size={13} />}
                            data-testid={`member-copy-uri-${member.id}`}
                            onClick={() =>
                              copyText(copyKey, computeMemberShareUri(member))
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
                          onClick={() => {
                            setEditor({ kind: "member", member });
                          }}
                        >
                          {t.members.edit}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          style={{ color: "var(--dsw-alias-state-error-primary)" }}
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
                  );
                })}
              </div>
            )}
          </SettingsGroup>
        )}
      </SettingsGroup>
      </SettingsPanel>
      <SettingsPanel tab="remote">
      <SettingsGroup open data-testid="remote-servers-section">
        <GroupSummary title={t.remote.title}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="add-remote-server-btn"
            aria-expanded={editor?.kind === "remote" && !editor.card}
            onClick={() => {
              setEditor(editor?.kind === "remote" && !editor.card ? null : { kind: "remote", card: null });
            }}
          >
            {t.remote.add}
          </Button>
        </GroupSummary>

        <div className="ar-settings-list ar-access-list">
          {editor?.kind === "remote" && !editor.card && remoteEditor}
          {settings.remoteServers.length === 0 && editor?.kind !== "remote" && (
            <div style={styles.flatRow} data-testid="remote-servers-empty">
              <span style={styles.muted}>{t.remote.empty}</span>
            </div>
          )}
          {settings.remoteServers.map((card) => {
            const key: RowKey = `remote:${card.id}`;
            const pending = pendingRows[key];
            const editing = editor?.kind === "remote" && editor.card?.id === card.id;
            return (
              <div
                key={card.id}
                aria-busy={Boolean(pending)}
                data-testid={`remote-card-${card.id}`}
                className="ar-access-row"
              >
                <div className="ar-access-name">
                  <StateDot state={pending ? "ongoing" : getRemoteCardDot(card)} />
                  <div style={styles.row}>
                    <strong style={styles.rowTitle}>
                      {card.transport === "dsh-remote-p2p" && card.name === card.dshRemoteDeviceId
                        ? card.name.slice(0, 8) + "…"
                        : card.name}
                    </strong>
                    {card.transport !== "dsh-remote-p2p" && (
                      <span className="ar-access-address" style={styles.monoAddress}>{card.username}@{card.host}</span>
                    )}
                  </div>
                  {card.agents.length > 0 && (
                    <div className="ar-agent-tags ar-access-agents">
                      {card.agents.map((agent) => (
                        <Tag key={agent.id} tone="neutral">{agent.name}</Tag>
                      ))}
                    </div>
                  )}
                </div>
                <span className="ar-transport-tag">
                  <Tag tone={card.transport === "dsh-remote-p2p" ? "info" : "neutral"}>
                    {card.transport === "dsh-remote-p2p" ? t.remote.modal.transportP2p : t.remote.modal.transportDirect}
                  </Tag>
                </span>
                <div className="ar-access-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`remote-probe-${card.id}`}
                    disabled={Boolean(pending)}
                    onClick={() => void runRowAction(key, "probe", () => api.probeRemoteServer(card.id))}
                  >
                    {pending === "probe" ? t.remote.probing : t.remote.probe}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`remote-edit-${card.id}`}
                    aria-expanded={editing}
                    disabled={Boolean(pending)}
                    onClick={() => {
                      setEditor(editing ? null : { kind: "remote", card });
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
                    disabled={Boolean(pending)}
                    onClick={() =>
                      void runRowAction(key, "delete", () => api.deleteRemoteServer(card.id))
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
                        void runRowAction(key, "toggle", () => api.toggleRemoteServer(card.id, next))
                      }
                    />
                  </span>
                </div>

                {card.transport === "dsh-remote-p2p" &&
                  (card.dshRemoteWebPort !== undefined || !snapshot.dshRemoteClient.available || card.lastError) && (
                  <div style={styles.muted}>
                    {card.dshRemoteWebPort !== undefined ? t.remote.modal.migrate :
                      !snapshot.dshRemoteClient.available ? t.remote.modal.dshClientUnavailable :
                      t.remote.modal.streamAuth}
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
                  <div role="alert" style={styles.errorText}>{rowErrors[key]}</div>
                )}
                {editing && remoteEditor}
              </div>
            );
          })}
        </div>
      </SettingsGroup>
      </SettingsPanel>
      <SettingsPanel tab="general">
      <SettingsGroup data-testid="local-features-section">
        <GroupSummary title={t.local.featuresTitle} />
        <div className="ar-settings-list ar-settings-features">
          <section data-testid="local-expose-runtime-section" aria-busy={Boolean(pendingRows.runtime)}>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: 1 }}>
              <h3 style={styles.itemTitle}>{t.local.exposeRuntimeTitle}</h3>
              <span style={styles.muted}>{t.local.exposeRuntimeDescription}</span>
              {(sharingEnabled(localCfg) || localServer.agents.length > 0) && (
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
              )}
              {localCfg.exposeLocalRuntime && binary.state !== "ready" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="local-runtime-download-btn"
                  disabled={busy || manualDownloadActive || isBinaryDownloading}
                  onClick={triggerManualBinaryDownload}
                >
                  {t.local.downloadComponent}
                </Button>
              )}
              {rowErrors.runtime && <span role="alert" style={styles.errorText}>{rowErrors.runtime}</span>}
            </div>
            <div style={styles.row}>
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
          </section>

          <section data-testid="sandbox-feature-section" aria-busy={Boolean(pendingRows.sandbox)}>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: 1 }}>
              <h3 style={styles.itemTitle}>{t.sandbox.featureSectionTitle}</h3>
              <span style={styles.muted}>{t.sandbox.featureSectionDescription}</span>
              {rowErrors.sandbox && <span role="alert" style={styles.errorText}>{rowErrors.sandbox}</span>}
            </div>
            <span data-testid="sandbox-feature-switch">
              <Switch
                checked={Boolean(settings.sandboxFeatureEnabled)}
                disabled={Boolean(pendingRows.sandbox)}
                label={t.sandbox.featureSectionTitle}
                onChange={(next) =>
                  void runRowAction("sandbox", "toggle", () => api.setSandboxFeatureEnabled(next))
                }
              />
            </span>
          </section>
        </div>
      </SettingsGroup>

      <SettingsGroup data-testid="components-section">
        <GroupSummary title={t.components.title} />
        <div className="ar-settings-list">
          <section style={styles.flatRow} data-testid="optional-acp-adapter">
            <div className="ar-component-row">
              <h3 style={styles.itemTitle} title={t.banner.acpAdapterMissingBody}>
                {t.banner.acpAdapterMissingTitle}
              </h3>
              <div className="ar-component-package">
                <code style={styles.monoAddress} data-testid="acp-adapter-package" title={acpInstallSpec}>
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
                  icon={packageCopied ? <IconCheckOutlineRegular size={16} /> : <IconCopyOutlineRegular size={16} />}
                  onClick={() => copyText("acp-package", acpInstallSpec)}
                />
              </div>
              <div className="ar-component-status" data-testid="acp-adapter-status">
                <StateDot state={acpAdapterInstalled ? "done" : "idle"} />
                {acpAdapterInstalled ? t.components.installed : t.components.notInstalled}
              </div>
            </div>
          </section>
          <section style={styles.flatRow} data-testid="binary-footer-section">
            <div className="ar-component-row">
              <h3 style={styles.itemTitle}>{t.binary.title}</h3>
              <div className="ar-component-package">
                <code style={styles.monoAddress} data-testid="binary-package" title={binary.version}>
                  agent-remote
                </code>
              </div>
              <div className="ar-component-status" data-testid="binary-status-summary" aria-live="polite">
                <StateDot state={getBinaryStateDot(binary.state)} />
                <span>
                  {t.binary.status[binary.state]}
                  {isBinaryDownloading && binary.percent != null && ` (${binary.percent}%)`}
                </span>
                {(binary.state === "error" || binary.state === "idle") && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={binary.state === "error" ? "binary-retry-btn" : "binary-recheck-btn"}
                    disabled={busy}
                    onClick={() => void runAction(() => api.ensureBinary())}
                  >
                    {binary.state === "error" ? t.binary.retry : t.binary.recheck}
                  </Button>
                )}
              </div>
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
          </section>
        </div>
      </SettingsGroup>
      </SettingsPanel>
      </div>
      </TabbedLayout.Provider>
      </div>
    </div>
  );
}
