import * as React from "react";
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconShieldOutlineRegular,
  Menu,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives/client";
import type {
  AgentRemoteRpcApi,
  SandboxNetworkMode,
  SessionSandboxState,
} from "../shared/types.ts";
import { getLocaleBundle } from "./i18n.ts";
import {
  emitSessionSandboxState,
  getSandboxFeatureEnabled,
  subscribeSandboxBinaryReady,
  subscribeSandboxFeatureEnabled,
  subscribeSessionSandboxState,
} from "./sandbox-bus.ts";

export const SANDBOX_SIDEBAR_TAB_KIND = "agent-remote-sandbox";

export interface DshSidebarRightServiceLike {
  commandTarget?(): unknown;
  openTabFromTarget?(kind: string, target: unknown): void;
  openTab?(kind: string, options?: Record<string, unknown>): void;
}

export interface SandboxPillProps {
  api: AgentRemoteRpcApi;
  sessionId?: string;
  locale?: string;
  sidebarRight?: DshSidebarRightServiceLike;
}

export function ShieldIcon({ size = 14 }: { size?: number }): React.ReactElement {
  return (
    <IconShieldOutlineRegular
      size={size}
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    />
  );
}

const pillStyles = {
  container: (
    enabled: boolean,
    hovered: boolean,
    menuOpen: boolean,
    busy: boolean,
  ): React.CSSProperties => ({
    display: "inline-flex",
    alignItems: "center",
    height: "28px",
    border: "none",
    borderRadius: "var(--dsw-radius-sm, 6px)",
    background: enabled
      ? "var(--dsw-alias-state-business-tertiary)"
      : hovered || menuOpen
        ? "var(--dsw-alias-interactive-bg-hover)"
        : "transparent",
    color: enabled
      ? "var(--dsw-alias-state-business-primary)"
      : "var(--dsw-alias-label-secondary)",
    opacity: busy ? 0.55 : 1,
    fontSize: "13px",
    lineHeight: "20px",
    fontWeight: enabled ? 500 : 400,
    userSelect: "none",
  }),
  mainBtn: (enabled: boolean, busy: boolean): React.CSSProperties => ({
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    height: "100%",
    padding: enabled ? "0 4px 0 8px" : "0 8px",
    border: "none",
    background: "transparent",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    fontWeight: "inherit",
    cursor: busy ? "default" : "pointer",
    whiteSpace: "nowrap",
  }),
  chevronBtn: (busy: boolean): React.CSSProperties => ({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "100%",
    padding: "0 6px 0 2px",
    border: "none",
    background: "transparent",
    color: "inherit",
    cursor: busy ? "default" : "pointer",
  }),
};

function formatBackendDisplayName(backend: string | null | undefined): string {
  const trimmed = backend?.trim();
  if (!trimmed) return "Sandbox";
  const lower = trimmed.toLowerCase();
  if (lower === "bubblewrap") return "Bubblewrap";
  if (lower === "seatbelt") return "Seatbelt";
  if (lower === "processcontainer") return "ProcessContainer";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function abbreviateWorkspacePath(rawPath: string | null | undefined): string {
  const trimmed = rawPath?.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/\/+$/, "") || "/";
  const homeShort = normalized.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
  if (homeShort.length <= 32) {
    return homeShort;
  }
  const parts = homeShort.split("/").filter(Boolean);
  if (parts.length <= 2) {
    return homeShort;
  }
  return `…/${parts.slice(-2).join("/")}`;
}

export function SandboxPill({
  api,
  sessionId,
  locale,
  sidebarRight,
}: SandboxPillProps): React.ReactElement | null {
  const t = React.useMemo(() => getLocaleBundle(locale), [locale]);
  const [featureEnabled, setFeatureEnabled] = React.useState<boolean>(() =>
    getSandboxFeatureEnabled(),
  );
  const [state, setState] = React.useState<SessionSandboxState | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [hovered, setHovered] = React.useState(false);

  const effectiveSessionId = sessionId?.trim() || "";

  React.useEffect(() => {
    setFeatureEnabled(getSandboxFeatureEnabled());
    return subscribeSandboxFeatureEnabled((next) => {
      setFeatureEnabled(next);
      if (!next) {
        setMenuOpen(false);
      }
    });
  }, []);

  React.useEffect(() => {
    if (!effectiveSessionId || !featureEnabled) {
      setState(null);
      return;
    }
    let active = true;
    const refresh = () => {
      void api
        .getSessionSandbox(effectiveSessionId)
        .then((next) => {
          if (active) setState(next);
        })
        .catch(() => {
          // Ignore transient fetch errors
        });
    };
    refresh();

    const unsub = subscribeSessionSandboxState((next) => {
      if (active && next.sessionId === effectiveSessionId) {
        setState(next);
      }
    });

    const unsubBinary = subscribeSandboxBinaryReady((ready) => {
      if (active && ready) {
        refresh();
      }
    });

    return () => {
      active = false;
      unsub();
      unsubBinary();
    };
  }, [api, effectiveSessionId, featureEnabled]);

  if (!effectiveSessionId || !featureEnabled) {
    return null;
  }

  const enabled = Boolean(state?.enabled);
  const binaryReady = state ? state.binaryReady !== false : true;
  const effectiveMode: SandboxNetworkMode = state?.effectiveNetworkMode ?? "none";
  const canPublicOnly = Boolean(state?.canEnforcePublicOnlyNetwork);
  const engineName = formatBackendDisplayName(state?.backend);
  const networkLabel =
    effectiveMode === "public-only"
      ? t.sandbox.networkPublicOnly
      : t.sandbox.networkNone;
  const shortWorkspace = abbreviateWorkspacePath(state?.workspacePath);
  const statusSummary = `${engineName} · ${networkLabel}${shortWorkspace ? ` · ${shortWorkspace}` : ""}`;

  const updateSandbox = async (patch: {
    enabled?: boolean;
    networkMode?: SandboxNetworkMode;
  }) => {
    setBusy(true);
    try {
      const next = await api.setSessionSandbox(effectiveSessionId, patch);
      setState(next);
      emitSessionSandboxState(next);
      if (!next.enabled) {
        setMenuOpen(false);
      }
    } catch {
      // Ignore transient RPC errors; state remains unchanged
    } finally {
      setBusy(false);
    }
  };

  const handleNotReadyClick = async () => {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    setBusy(true);
    try {
      const fresh = await api.getSessionSandbox(effectiveSessionId);
      setState(fresh);
      if (fresh.binaryReady !== false) {
        const next = await api.setSessionSandbox(effectiveSessionId, {
          enabled: true,
        });
        setState(next);
        emitSessionSandboxState(next);
        setMenuOpen(false);
      } else {
        setMenuOpen(true);
      }
    } catch {
      setMenuOpen(true);
    } finally {
      setBusy(false);
    }
  };

  const openSandboxSidebar = () => {
    const target = sidebarRight?.commandTarget?.();
    if (target && typeof sidebarRight?.openTabFromTarget === "function") {
      sidebarRight.openTabFromTarget(SANDBOX_SIDEBAR_TAB_KIND, target);
    } else {
      sidebarRight?.openTab?.(SANDBOX_SIDEBAR_TAB_KIND);
    }
  };

  const selectedIds: string[] =
    canPublicOnly && effectiveMode === "public-only" ? ["toggle-network"] : [];

  const menuItems: MenuEntry[] = [
    {
      type: "label",
      id: "sandbox-purpose",
      text: t.sandbox.purposeShort,
    },
    {
      type: "label",
      id: "sandbox-status",
      text: statusSummary,
    },
    {
      type: "separator",
      id: "sandbox-sep",
    },
    ...(canPublicOnly
      ? [
          {
            id: "toggle-network",
            label: t.sandbox.allowNetwork,
            icon:
              effectiveMode === "public-only" ? (
                <IconCheckOutlineRegular size={14} />
              ) : undefined,
          },
        ]
      : []),
    {
      id: "open-sandbox-panel",
      label: t.sandbox.menuOpenPanel,
    },
    {
      id: "turn-off-sandbox",
      label: t.sandbox.menuTurnOff,
    },
  ];

  const handleMenuSelect = (id: string) => {
    setMenuOpen(false);
    switch (id) {
      case "toggle-network":
        if (canPublicOnly) {
          void updateSandbox({
            enabled: true,
            networkMode: effectiveMode === "public-only" ? "none" : "public-only",
          });
        }
        break;
      case "open-sandbox-panel":
        openSandboxSidebar();
        break;
      case "turn-off-sandbox":
        void updateSandbox({ enabled: false });
        break;
      default:
        break;
    }
  };

  const binaryNotReadyMenuItems: MenuEntry[] = [
    {
      type: "label",
      id: "sandbox-binary-not-ready",
      text: t.sandbox.binaryNotReadyHint,
    },
  ];

  return (
    <div
      style={pillStyles.container(enabled, hovered, menuOpen, busy)}
      data-testid="sandbox-pill"
      data-enabled={enabled ? "true" : "false"}
      data-binary-ready={binaryReady ? "true" : "false"}
      data-network-mode={effectiveMode}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {!binaryReady ? (
        <Menu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          portal
          side="top"
          align="start"
          items={binaryNotReadyMenuItems}
          anchor={
            <button
              type="button"
              style={pillStyles.mainBtn(false, busy)}
              data-testid="sandbox-pill-toggle"
              disabled={busy}
              aria-pressed={false}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => void handleNotReadyClick()}
            >
              <IconShieldOutlineRegular
                size={15}
                aria-hidden="true"
                style={{ flexShrink: 0 }}
              />
              <span>{t.sandbox.pillLabel}</span>
            </button>
          }
        />
      ) : (
        <>
          <button
            type="button"
            style={pillStyles.mainBtn(enabled, busy)}
            data-testid="sandbox-pill-toggle"
            disabled={busy}
            aria-pressed={enabled}
            onClick={() => void updateSandbox({ enabled: !enabled })}
          >
            <IconShieldOutlineRegular
              size={15}
              aria-hidden="true"
              style={{ flexShrink: 0 }}
            />
            <span>{t.sandbox.pillLabel}</span>
          </button>
          {enabled && (
            <Menu
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              onSelect={handleMenuSelect}
              selectedIds={selectedIds}
              portal
              side="top"
              align="start"
              items={menuItems}
              anchor={
                <button
                  type="button"
                  style={pillStyles.chevronBtn(busy)}
                  data-testid="sandbox-pill-menu-trigger"
                  aria-label={t.sandbox.pillLabel}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  disabled={busy}
                  onClick={() => setMenuOpen((prev) => !prev)}
                >
                  <IconChevronDownOutlineRegular size={12} />
                </button>
              }
            />
          )}
        </>
      )}
    </div>
  );
}
