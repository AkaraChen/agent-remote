import * as React from "react";
import {
  Button,
  SegmentedControl,
  StateDot,
  Switch,
  type StateDotState,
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

export interface SandboxSidebarPanelProps {
  api: AgentRemoteRpcApi;
  sessionId?: string;
  locale?: string;
}

const sidebarStyles = {
  root: {
    display: "flex",
    flexDirection: "column" as const,
    color: "var(--dsw-alias-label-primary)",
    fontSize: "13px",
    lineHeight: 1.5,
  },
  section: {
    padding: "12px 16px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "10px",
  },
  sectionDivider: {
    borderTop: "0.5px solid var(--dsw-alias-border-l3)",
  },
  rowBetween: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  field: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "6px",
  },
  enableLabel: {
    fontSize: "13px",
    fontWeight: 500,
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
  workspacePath: {
    fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
    fontSize: "12px",
    color: "var(--dsw-alias-label-secondary)",
    overflow: "hidden" as const,
    textOverflow: "ellipsis" as const,
    whiteSpace: "nowrap" as const,
  },
  eventList: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "4px",
  },
  eventRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    padding: "3px 0",
  },
  eventMain: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minWidth: 0,
    flex: 1,
  },
  eventTool: {
    fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
    fontSize: "12px",
    color: "var(--dsw-alias-label-secondary)",
    flexShrink: 0,
  },
  eventSummary: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-primary)",
    overflow: "hidden" as const,
    textOverflow: "ellipsis" as const,
    whiteSpace: "nowrap" as const,
  },
  eventDuration: {
    fontSize: "12px",
    color: "var(--dsw-alias-label-tertiary)",
    flexShrink: 0,
  },
};

function formatShortToolName(tool: string): string {
  return tool.replace(/^sandbox_/, "");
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
        <div style={sidebarStyles.section}>
          <span style={sidebarStyles.muted}>{t.sandbox.noSession}</span>
        </div>
      </div>
    );
  }

  const enabled = Boolean(state?.enabled);
  const effectiveMode: SandboxNetworkMode = state?.effectiveNetworkMode ?? "none";
  const canPublicOnly = Boolean(state?.canEnforcePublicOnlyNetwork);
  const auditEvents = state?.auditEvents ?? [];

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
      {/* 1. Enable Sandbox */}
      <section style={sidebarStyles.section}>
        <div style={sidebarStyles.rowBetween}>
          <span style={sidebarStyles.enableLabel}>{t.sandbox.panelEnableLabel}</span>
          <span data-testid="sandbox-sidebar-switch">
            <Switch
              checked={enabled}
              disabled={busy}
              label={t.sandbox.panelEnableLabel}
              onChange={(next) => void updateSandbox({ enabled: next })}
            />
          </span>
        </div>
      </section>

      {/* 2. Network Access & Workspace */}
      <section style={{ ...sidebarStyles.section, ...sidebarStyles.sectionDivider }}>
        <div style={sidebarStyles.field}>
          <span style={sidebarStyles.label}>{t.sandbox.networkPolicyLabel}</span>
          <SegmentedControl
            id="ar-session-sandbox-network"
            label={t.sandbox.networkPolicyLabel}
            value={effectiveMode}
            disabled={busy}
            options={[
              {
                value: "public-only",
                label: t.sandbox.segmentPublicOnly,
                disabled: !canPublicOnly,
                title: canPublicOnly
                  ? undefined
                  : t.sandbox.publicOnlyUnavailableNotice,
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
              {t.sandbox.publicOnlyUnavailableNotice}
            </span>
          )}
        </div>

        {state?.workspacePath && (
          <div style={sidebarStyles.field}>
            <span style={sidebarStyles.label}>{t.sandbox.workspaceLabel}</span>
            <span
              style={sidebarStyles.workspacePath}
              title={state.workspacePath}
              data-testid="sandbox-workspace-path"
            >
              {state.workspacePath}
            </span>
          </div>
        )}
      </section>

      {/* 3. Recent Activity */}
      <section
        style={{ ...sidebarStyles.section, ...sidebarStyles.sectionDivider }}
        data-testid="sandbox-activity-section"
      >
        <div style={sidebarStyles.rowBetween}>
          <span style={sidebarStyles.label}>{t.sandbox.activityTitle}</span>
          {auditEvents.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="sandbox-clear-audit-btn"
              disabled={busy}
              onClick={() => void clearAudit()}
            >
              {t.sandbox.clearActivity}
            </Button>
          )}
        </div>

        {auditEvents.length === 0 ? (
          <span style={sidebarStyles.tertiary} data-testid="sandbox-activity-empty">
            {t.sandbox.activityEmpty}
          </span>
        ) : (
          <div style={sidebarStyles.eventList} data-testid="sandbox-activity-list">
            {auditEvents.map((ev) => (
              <div
                key={ev.id}
                style={sidebarStyles.eventRow}
                data-testid={`sandbox-audit-item-${ev.tool}`}
              >
                <div style={sidebarStyles.eventMain}>
                  <StateDot state={getAuditDotState(ev.status)} size={6} />
                  <span style={sidebarStyles.eventTool}>
                    {formatShortToolName(ev.tool)}
                  </span>
                  <span style={sidebarStyles.eventSummary} title={ev.summary}>
                    {ev.summary}
                  </span>
                </div>
                <span style={sidebarStyles.eventDuration}>{ev.durationMs}ms</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
