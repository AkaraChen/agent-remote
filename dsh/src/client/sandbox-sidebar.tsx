import * as React from "react";
import {
  Button,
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
  subscribeSandboxBinaryReady,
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
  switchLabel: {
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
  factsBlock: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px",
    paddingTop: "4px",
  },
  factRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    minWidth: 0,
  },
  workspaceCode: {
    fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
    fontSize: "12px",
    color: "var(--dsw-alias-label-primary)",
    background: "var(--dsw-alias-bg-module-platform)",
    padding: "2px 6px",
    borderRadius: "4px",
    overflow: "hidden" as const,
    textOverflow: "ellipsis" as const,
    whiteSpace: "nowrap" as const,
    maxWidth: "70%",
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
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  const effectiveSessionId = sessionId?.trim() || "";

  React.useEffect(() => {
    if (!effectiveSessionId) {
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
        .catch(() => {});
    };
    refresh();

    const unsub = subscribeSessionSandboxState((next) => {
      if (active && next.sessionId === effectiveSessionId) {
        setState(next);
      }
    });

    const unsubBinary = subscribeSandboxBinaryReady(() => {
      if (active) refresh();
    });

    const timer = setInterval(refresh, 3_000);

    return () => {
      active = false;
      unsub();
      unsubBinary();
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
  const binaryReady = state ? state.binaryReady !== false : true;
  const effectiveMode: SandboxNetworkMode = state?.effectiveNetworkMode ?? "none";
  const canPublicOnly = Boolean(state?.canEnforcePublicOnlyNetwork);
  const auditEvents = state?.auditEvents ?? [];
  const showActivity = enabled || auditEvents.length > 0;

  const updateSandbox = async (patch: {
    enabled?: boolean;
    networkMode?: SandboxNetworkMode;
  }) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await api.setSessionSandbox(effectiveSessionId, patch);
      setState(next);
      emitSessionSandboxState(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const clearAudit = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await api.clearSessionSandboxAudit(effectiveSessionId);
      setState(next);
      emitSessionSandboxState(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={sidebarStyles.root} data-testid="sandbox-sidebar-panel">
      <section style={sidebarStyles.section}>
        <div style={sidebarStyles.rowBetween}>
          <span style={sidebarStyles.switchLabel}>{t.sandbox.panelTitle}</span>
          <span data-testid="sandbox-sidebar-switch">
            <Switch
              checked={enabled}
              disabled={busy || !binaryReady}
              label={t.sandbox.panelTitle}
              onChange={(next) => void updateSandbox({ enabled: next })}
            />
          </span>
        </div>

        <span style={sidebarStyles.muted} data-testid="sandbox-purpose-text">
          {t.sandbox.purposeDescription}
        </span>

        {!binaryReady && (
          <span
            style={{
              ...sidebarStyles.muted,
              color: "var(--dsw-alias-state-warn-label)",
            }}
            data-testid="sandbox-sidebar-binary-hint"
          >
            {t.sandbox.binaryNotReadyHint}
          </span>
        )}

        {errorMsg && (
          <span
            style={{
              ...sidebarStyles.muted,
              color: "var(--dsw-alias-state-error-primary)",
            }}
            role="alert"
            data-testid="sandbox-sidebar-error"
          >
            {errorMsg}
          </span>
        )}

        {enabled && (
          <div style={sidebarStyles.factsBlock} data-testid="sandbox-basic-facts">
            {state?.workspacePath && (
              <div style={sidebarStyles.factRow} data-testid="sandbox-workspace-row">
                <span style={sidebarStyles.label}>{t.sandbox.workspaceLabel}</span>
                <code
                  style={sidebarStyles.workspaceCode}
                  title={state.workspacePath}
                  data-testid="sandbox-workspace-path"
                >
                  {state.workspacePath}
                </code>
              </div>
            )}

            {canPublicOnly ? (
              <div style={sidebarStyles.rowBetween} data-testid="sandbox-network-row">
                <span style={sidebarStyles.switchLabel}>{t.sandbox.allowNetwork}</span>
                <span data-testid="sandbox-network-switch">
                  <Switch
                    checked={effectiveMode === "public-only"}
                    disabled={busy}
                    label={t.sandbox.allowNetwork}
                    onChange={(next) =>
                      void updateSandbox({
                        enabled: true,
                        networkMode: next ? "public-only" : "none",
                      })
                    }
                  />
                </span>
              </div>
            ) : (
              <div style={sidebarStyles.rowBetween} data-testid="sandbox-network-row">
                <span style={sidebarStyles.label}>{t.sandbox.networkPolicyLabel}</span>
                <span style={sidebarStyles.muted} data-testid="sandbox-network-static">
                  {t.sandbox.networkNone}
                </span>
              </div>
            )}
          </div>
        )}
      </section>

      {showActivity && (
        <section
          style={{ ...sidebarStyles.section, ...sidebarStyles.sectionDivider }}
          data-testid="sandbox-activity-section"
        >
          {auditEvents.length === 0 ? (
            <span style={sidebarStyles.tertiary} data-testid="sandbox-activity-empty">
              {t.sandbox.activityEmpty}
            </span>
          ) : (
            <>
              <div style={sidebarStyles.rowBetween}>
                <span style={sidebarStyles.label}>{t.sandbox.activityTitle}</span>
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
              </div>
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
            </>
          )}
        </section>
      )}
    </div>
  );
}
