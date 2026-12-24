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
  container: (enabled: boolean, hovered: boolean, menuOpen: boolean): React.CSSProperties => ({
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
    fontSize: "13px",
    lineHeight: "20px",
    fontWeight: enabled ? 500 : 400,
    userSelect: "none",
  }),
  mainBtn: (enabled: boolean): React.CSSProperties => ({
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
    cursor: "pointer",
    whiteSpace: "nowrap",
  }),
  chevronBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "100%",
    padding: "0 6px 0 2px",
    border: "none",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
  },
};

export function SandboxPill({
  api,
  sessionId,
  locale,
  sidebarRight,
}: SandboxPillProps): React.ReactElement | null {
  const t = React.useMemo(() => getLocaleBundle(locale), [locale]);
  const [state, setState] = React.useState<SessionSandboxState | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [hovered, setHovered] = React.useState(false);

  const effectiveSessionId = sessionId?.trim() || "";

  React.useEffect(() => {
    if (!effectiveSessionId) {
      setState(null);
      return;
    }
    let active = true;
    void api
      .getSessionSandbox(effectiveSessionId)
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => {
        // Ignore transient fetch errors
      });

    const unsub = subscribeSessionSandboxState((next) => {
      if (active && next.sessionId === effectiveSessionId) {
        setState(next);
      }
    });

    return () => {
      active = false;
      unsub();
    };
  }, [api, effectiveSessionId]);

  if (!effectiveSessionId) {
    return null;
  }

  const enabled = Boolean(state?.enabled);
  const effectiveMode: SandboxNetworkMode = state?.effectiveNetworkMode ?? "none";
  const canPublicOnly = Boolean(state?.canEnforcePublicOnlyNetwork);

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
      default:
        break;
    }
  };

  return (
    <div
      style={pillStyles.container(enabled, hovered, menuOpen)}
      data-testid="sandbox-pill"
      data-enabled={enabled ? "true" : "false"}
      data-network-mode={effectiveMode}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        style={pillStyles.mainBtn(enabled)}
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
              style={pillStyles.chevronBtn}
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
    </div>
  );
}
