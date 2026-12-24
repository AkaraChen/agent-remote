import * as React from "react";
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconGlobeOutlineRegular,
  Menu,
  StateDot,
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
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M8 1.75L2.75 3.75V7.6C2.75 10.95 4.95 13.75 8 14.75C11.05 13.75 13.25 10.95 13.25 7.6V3.75L8 1.75Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const pillStyles = {
  container: (enabled: boolean): React.CSSProperties => ({
    display: "inline-flex",
    alignItems: "center",
    height: "28px",
    borderRadius: "999px",
    border: enabled
      ? "1px solid var(--dsw-alias-state-success-primary, var(--dsw-alias-border-l3))"
      : "0.5px solid var(--dsw-alias-border-l3)",
    background: enabled
      ? "var(--dsw-alias-bg-module-platform)"
      : "var(--dsw-alias-settings-card-fill)",
    color: enabled
      ? "var(--dsw-alias-label-primary)"
      : "var(--dsw-alias-label-secondary)",
    fontSize: "12px",
    lineHeight: 1,
    overflow: "hidden",
    userSelect: "none",
  }),
  mainBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    height: "100%",
    padding: "0 8px 0 10px",
    border: "none",
    background: "transparent",
    color: "inherit",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
    whiteSpace: "nowrap" as const,
  },
  divider: {
    width: "0.5px",
    height: "14px",
    background: "var(--dsw-alias-border-l2)",
    flexShrink: 0,
  },
  chevronBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "100%",
    padding: "0 7px 0 5px",
    border: "none",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
  },
  disabledHint: {
    display: "block",
    fontSize: "11px",
    color: "var(--dsw-alias-label-tertiary)",
    marginTop: "2px",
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

  const label = !enabled
    ? t.sandbox.pillLabel
    : effectiveMode === "public-only"
      ? t.sandbox.pillPublicOnly
      : t.sandbox.pillOffline;

  const publicOnlyDisabledReason =
    state?.publicOnlyUnavailableReason || t.sandbox.policyPublicOnlyDisabledHint;

  const selectedIds: string[] = enabled
    ? [effectiveMode === "public-only" ? "policy-public-only" : "policy-none"]
    : [];

  const menuItems: MenuEntry[] = [
    {
      id: "toggle-sandbox",
      label: enabled ? t.sandbox.menuToggleOff : t.sandbox.menuToggleOn,
      icon: <ShieldIcon size={14} />,
    },
    { type: "separator", id: "sep-policy" },
    {
      type: "label",
      id: "network-section",
      text: t.sandbox.menuNetworkSection,
    },
    {
      id: "policy-public-only",
      label: canPublicOnly ? (
        t.sandbox.policyPublicOnly
      ) : (
        <span>
          <span>{t.sandbox.policyPublicOnly}</span>
          <span style={pillStyles.disabledHint}>{publicOnlyDisabledReason}</span>
        </span>
      ),
      disabled: !canPublicOnly,
      icon:
        enabled && effectiveMode === "public-only" ? (
          <IconCheckOutlineRegular size={14} />
        ) : (
          <IconGlobeOutlineRegular size={14} />
        ),
    },
    {
      id: "policy-none",
      label: t.sandbox.policyOffline,
      icon:
        enabled && effectiveMode === "none" ? (
          <IconCheckOutlineRegular size={14} />
        ) : undefined,
    },
    { type: "separator", id: "sep-panel" },
    {
      id: "open-sandbox-panel",
      label: t.sandbox.menuOpenPanel,
    },
  ];

  const handleMenuSelect = (id: string) => {
    setMenuOpen(false);
    switch (id) {
      case "toggle-sandbox":
        void updateSandbox({ enabled: !enabled });
        break;
      case "policy-public-only":
        if (canPublicOnly) {
          void updateSandbox({ enabled: true, networkMode: "public-only" });
        }
        break;
      case "policy-none":
        void updateSandbox({ enabled: true, networkMode: "none" });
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
      style={pillStyles.container(enabled)}
      data-testid="sandbox-pill"
      data-enabled={enabled ? "true" : "false"}
      data-network-mode={effectiveMode}
    >
      <button
        type="button"
        style={pillStyles.mainBtn}
        data-testid="sandbox-pill-toggle"
        disabled={busy}
        aria-pressed={enabled}
        onClick={() => void updateSandbox({ enabled: !enabled })}
      >
        {enabled ? <StateDot state="done" size={7} /> : <ShieldIcon size={13} />}
        <span>{label}</span>
      </button>
      <span style={pillStyles.divider} aria-hidden="true" />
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
            aria-label={t.sandbox.menuNetworkSection}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={busy}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <IconChevronDownOutlineRegular size={12} />
          </button>
        }
      />
    </div>
  );
}
