import * as React from "react";
import {
  Button,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
  type StateDotState,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives/client";
import type {
  AgentRemoteRpcApi,
  SandboxNetworkMode,
  SessionSandboxAuditEvent,
  SessionSandboxState,
} from "../shared/types.ts";
import { getLocaleBundle } from "./i18n.ts";
import {
  emitSessionSandboxState,
  subscribeSessionSandboxState,
} from "./sandbox-bus.ts";
import { ShieldIcon } from "./sandbox-pill.tsx";

export interface SandboxSidebarPanelProps {
  api: AgentRemoteRpcApi;
  sessionId?: string;
  locale?: string;
}

const sidebarStyles = {
  root: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "12px",
    padding: "12px",
    color: "var(--dsw-alias-label-primary)",
    fontSize: "13px",
    lineHeight: 1.5,
  },
  card: {
    background: "var(--dsw-alias-settings-card-fill)",
    border: "0.5px solid var(--dsw-alias-settings-card-stroke)",
    borderRadius: "var(--dsw-radius-xl, 12px)",
    padding: "12px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "10px",
  },
  subPanel: {
    background: "var(--dsw-alias-bg-module-platform)",
    borderRadius: "8px",
    padding: "10px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "6px",
  },
  rowBetween: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    flexWrap: "wrap" as const,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexWrap: "wrap" as const,
  },
  title: {
    margin: 0,
    fontSize: "14px",
    fontWeight: 600,
    color: "var(--dsw-alias-label-primary)",
  },
  label: {
    fontSize: "12px",
    fontWeight: 500,
    color: "var(--dsw-alias-label-secondary)",
  },
  muted: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-secondary)",
  },
  tertiary: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-tertiary)",
  },
  code: {
    fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
    fontSize: "11px",
    background: "var(--dsw-alias-bg-module-platform)",
    color: "var(--dsw-alias-label-primary)",
    padding: "3px 6px",
    borderRadius: "6px",
    wordBreak: "break-all" as const,
  },
  eventRow: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "8px",
    padding: "6px 8px",
    borderRadius: "8px",
    border: "0.5px solid var(--dsw-alias-border-l2)",
    background: "var(--dsw-alias-bg-module-platform)",
  },
  eventMain: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minWidth: 0,
    flex: 1,
  },
  eventSummary: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-primary)",
    overflow: "hidden" as const,
    textOverflow: "ellipsis" as const,
    whiteSpace: "nowrap" as const,
  },
};

function formatBackendLabel(backend: string | null, fallback: string): string {
  if (!backend) return fallback;
  const lower = backend.toLowerCase();
  if (lower.includes("bubblewrap") || lower === "bwrap") return "Bubblewrap";
  if (lower.includes("seatbelt")) return "Seatbelt";
  return backend;
}

function getAuditDotState(status: SessionSandboxAuditEvent["status"]): StateDotState {
  switch (status) {
    case "ok":
      return "done";
    case "denied":
      return "warning";
    case "error":
      return "error";
  }
}

export function SandboxSidebarPanel({
  api,
  sessionId,
  locale,
}: SandboxSidebarPanelProps): React.ReactElement {
  const t = React.useMemo(() => getLocaleBundle(locale), [locale]);
  const [state, setState] = React.useState<SessionSandboxState | null>(null);
  const [busy, setBusy] = React.useState(false);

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
      .catch(() => {});

    const unsub = subscribeSessionSandboxState((next) => {
      if (active && next.sessionId === effectiveSessionId) {
        setState(next);
      }
    });

    const timer = setInterval(() => {
      void api
        .getSessionSandbox(effectiveSessionId)
        .then((next) => {
          if (active) setState(next);
        })
        .catch(() => {});
    }, 3_000);

    return () => {
      active = false;
      unsub();
      clearInterval(timer);
    };
  }, [api, effectiveSessionId]);

  if (!effectiveSessionId) {
    return (
      <div style={sidebarStyles.root} data-testid="sandbox-sidebar-no-session">
        <span style={sidebarStyles.muted}>{t.sandbox.noSession}</span>
      </div>
    );
  }

  const enabled = Boolean(state?.enabled);
  const effectiveMode: SandboxNetworkMode = state?.effectiveNetworkMode ?? "none";
  const canPublicOnly = Boolean(state?.canEnforcePublicOnlyNetwork);
  const backendLabel = formatBackendLabel(
    state?.backend ?? null,
    t.sandbox.backendUnavailable,
  );
  const backendTone: TagTone = state?.backend ? "info" : "neutral";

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

  const clearAudit = async () => {
    setBusy(true);
    try {
      const next = await api.clearSessionSandboxAudit(effectiveSessionId);
      setState(next);
      emitSessionSandboxState(next);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={sidebarStyles.root} data-testid="sandbox-sidebar-panel">
      {/* Header & Master Switch */}
      <section style={sidebarStyles.card}>
        <div style={sidebarStyles.rowBetween}>
          <div style={sidebarStyles.row}>
            <ShieldIcon size={15} />
            <h3 style={sidebarStyles.title}>{t.sandbox.panelTitle}</h3>
            <Tag tone={backendTone} data-testid="sandbox-backend-tag">
              {backendLabel}
            </Tag>
          </div>
          <span data-testid="sandbox-sidebar-switch">
            <Switch
              checked={enabled}
              disabled={busy}
              label={t.sandbox.panelEnableLabel}
              onChange={(next) => void updateSandbox({ enabled: next })}
            />
          </span>
        </div>

        {state?.workspacePath && (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <span style={sidebarStyles.label}>{t.sandbox.workspaceLabel}</span>
            <code style={sidebarStyles.code} data-testid="sandbox-workspace-path">
              {state.workspacePath}
            </code>
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <span style={sidebarStyles.label}>{t.sandbox.networkPolicyLabel}</span>
          <SegmentedControl
            id="ar-session-sandbox-network"
            label={t.sandbox.networkPolicyLabel}
            value={effectiveMode}
            disabled={busy}
            options={[
              {
                value: "public-only",
                label: t.sandbox.policyPublicOnly,
                disabled: !canPublicOnly,
                title: canPublicOnly
                  ? undefined
                  : state?.publicOnlyUnavailableReason ||
                    t.sandbox.policyPublicOnlyDisabledHint,
              },
              {
                value: "none",
                label: t.sandbox.policyOffline,
              },
            ]}
            onChange={(next) =>
              void updateSandbox({ enabled: true, networkMode: next })
            }
          />
          {!canPublicOnly && (
            <span style={sidebarStyles.tertiary} data-testid="sandbox-public-only-hint">
              {state?.publicOnlyUnavailableReason ||
                t.sandbox.policyPublicOnlyDisabledHint}
            </span>
          )}
        </div>

        <div style={sidebarStyles.subPanel} data-testid="sandbox-protection-summary">
          <span style={sidebarStyles.label}>{t.sandbox.protectionSummaryTitle}</span>
          <span style={sidebarStyles.muted}>{t.sandbox.protectionSummaryBody}</span>
        </div>
      </section>

      {/* Live Activity Feed */}
      <section style={sidebarStyles.card} data-testid="sandbox-activity-section">
        <div style={sidebarStyles.rowBetween}>
          <span style={sidebarStyles.label}>{t.sandbox.activityTitle}</span>
          <div style={sidebarStyles.row}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="sandbox-clear-audit-btn"
              disabled={busy || !state || state.auditEvents.length === 0}
              onClick={() => void clearAudit()}
            >
              {t.sandbox.clearActivity}
            </Button>
          </div>
        </div>

        {!state || state.auditEvents.length === 0 ? (
          <span style={sidebarStyles.tertiary} data-testid="sandbox-activity-empty">
            {t.sandbox.activityEmpty}
          </span>
        ) : (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            data-testid="sandbox-activity-list"
          >
            {state.auditEvents.map((ev) => (
              <div
                key={ev.id}
                style={sidebarStyles.eventRow}
                data-testid={`sandbox-audit-item-${ev.tool}`}
              >
                <div style={sidebarStyles.eventMain}>
                  <StateDot state={getAuditDotState(ev.status)} size={7} />
                  <Tag tone="outline">{ev.tool}</Tag>
                  <span style={sidebarStyles.eventSummary} title={ev.summary}>
                    {ev.summary}
                  </span>
                </div>
                <span style={sidebarStyles.tertiary}>{ev.durationMs}ms</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
