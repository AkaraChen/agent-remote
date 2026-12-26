import { z } from "zod";
import { PLUGIN_ID, TYPERT_NAMESPACE } from "../shared/types.ts";

export const AgentPlacementSchema = z.enum(["outside", "inside"]);
export const ToolsLocationSchema = z.enum(["client", "sandbox"]);
export const RemoteAuthModeSchema = z.enum(["password", "identity", "device"]);
export const RemoteTransportModeSchema = z.enum(["direct", "dsh-remote-p2p"]);
export const SandboxNetworkModeSchema = z.enum(["public-only", "none"]);
export const NetworkInterfaceKindSchema = z.enum([
  "loopback",
  "any",
  "tailscale",
  "lan",
  "wan",
  "other",
]);

export const NetworkInterfaceOptionSchema = z.strictObject({
  address: z.string(),
  label: z.string(),
  interfaceName: z.string(),
  kind: NetworkInterfaceKindSchema,
  dnsName: z.string().optional(),
});

export const SandboxCapabilitiesSummarySchema = z.strictObject({
  canEnforceNoneNetwork: z.boolean(),
  canEnforcePublicOnlyNetwork: z.boolean().optional(),
  backends: z.array(z.strictObject({ backend: z.string() })).optional(),
  publicOnlyUnavailableReason: z.string().nullable().optional(),
});

export const SessionSandboxAuditEventSchema = z.strictObject({
  id: z.string(),
  timestamp: z.string(),
  tool: z.string(),
  summary: z.string(),
  durationMs: z.number(),
  status: z.enum(["ok", "error", "denied"]),
});

export const SessionSandboxStateSchema = z.strictObject({
  sessionId: z.string(),
  enabled: z.boolean(),
  binaryReady: z.boolean(),
  networkMode: SandboxNetworkModeSchema,
  effectiveNetworkMode: SandboxNetworkModeSchema,
  workspacePath: z.string().nullable(),
  workerStatus: z.enum(["idle", "starting", "running", "error"]),
  workerError: z.string().nullable(),
  backend: z.string().nullable(),
  canEnforceNoneNetwork: z.boolean(),
  canEnforcePublicOnlyNetwork: z.boolean(),
  publicOnlyUnavailableReason: z.string().nullable(),
  auditEvents: z.array(SessionSandboxAuditEventSchema),
  updatedAt: z.string(),
});

export const UpdateSessionSandboxInputSchema = z.strictObject({
  enabled: z.boolean().optional(),
  networkMode: SandboxNetworkModeSchema.optional(),
});

export const DshRemoteHostStatusSchema = z.strictObject({
  installed: z.boolean(),
  registered: z.boolean(),
  canInvite: z.boolean().optional(),
  deviceId: z.string().optional(),
});

export const DshRemoteClientStatusSchema = z.strictObject({
  installed: z.boolean().optional(),
  available: z.boolean(),
  canAcceptInvite: z.boolean().optional(),
});

export const DshRemoteDeviceInfoSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  online: z.boolean(),
  platform: z.string().optional(),
  authorization: z.literal("agent-share").optional(),
});

export const BinaryStatusSchema = z.strictObject({
  state: z.enum(["idle", "checking", "downloading", "verifying", "ready", "error"]),
  binaryPath: z.string().nullable(),
  version: z.string(),
  source: z.enum(["custom", "env", "cache", "download"]).nullable(),
  downloadedBytes: z.number(),
  totalBytes: z.number().nullable(),
  percent: z.number().nullable(),
  error: z.string().nullable(),
});

export const LocalServerConfigSchema = z.strictObject({
  enabled: z.boolean(),
  configured: z.boolean().optional(),
  remoteEnabled: z.boolean().optional(),
  baseIp: z.string(),
  sshPort: z.number(),
  webPort: z.number(),
  exposeLocalRuntime: z.boolean(),
  localTools: ToolsLocationSchema,
  preferSandboxPlacement: z.boolean(),
});

export const LocalServerConfigPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  configured: z.boolean().optional(),
  remoteEnabled: z.boolean().optional(),
  baseIp: z.string().optional(),
  sshPort: z.number().optional(),
  webPort: z.number().optional(),
  exposeLocalRuntime: z.boolean().optional(),
  localTools: ToolsLocationSchema.optional(),
  preferSandboxPlacement: z.boolean().optional(),
});

export const SuggestLocalPortsInputSchema = z.strictObject({
  baseIp: z.string(),
  preferredSshPort: z.number().optional(),
  preferredWebPort: z.number().optional(),
});

export const SuggestedLocalPortsSchema = z.strictObject({
  baseIp: z.string(),
  ipBindable: z.boolean(),
  sshPort: z.number(),
  webPort: z.number(),
  sshPortChanged: z.boolean(),
  webPortChanged: z.boolean(),
  error: z.string().optional(),
});

export const ProbedAgentInfoSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  installed: z.boolean().optional(),
  via: z.enum(["executable", "bundled"]).nullable(),
  version: z.string().nullable(),
  agentPlacement: z.array(AgentPlacementSchema),
});

export const LocalServerStateSchema = z.strictObject({
  status: z.enum(["stopped", "starting", "running", "error"]),
  pid: z.number().nullable(),
  webUrl: z.string().nullable(),
  sshAddress: z.string().nullable(),
  sshFingerprint: z.string().nullable(),
  initialAdminPassword: z.string().nullable(),
  error: z.string().nullable(),
  agents: z.array(ProbedAgentInfoSchema),
  sandboxAvailable: z.boolean(),
});

export const FingerprintMismatchSchema = z.strictObject({
  expected: z.string(),
  observed: z.string(),
});

export const RemoteServerCardSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  transport: RemoteTransportModeSchema.optional(),
  host: z.string(),
  port: z.number().optional(),
  dshRemoteDeviceId: z.string().optional(),
  dshRemoteWebPort: z.number().optional(),
  username: z.string(),
  authMode: RemoteAuthModeSchema,
  identityPath: z.string().optional(),
  fingerprint: z.string().optional(),
  tools: ToolsLocationSchema,
  placement: AgentPlacementSchema,
  agents: z.array(ProbedAgentInfoSchema),
  lastProbedAt: z.string().optional(),
  lastError: z.string().nullable().optional(),
  fingerprintMismatch: FingerprintMismatchSchema.nullable().optional(),
});

export const RemoteServerInputSchema = z.strictObject({
  id: z.string().optional(),
  name: z.string(),
  enabled: z.boolean(),
  transport: RemoteTransportModeSchema.optional(),
  host: z.string(),
  port: z.number().optional(),
  dshRemoteDeviceId: z.string().optional(),
  username: z.string().optional(),
  authMode: RemoteAuthModeSchema.optional(),
  password: z.string().optional(),
  identityPath: z.string().optional(),
  fingerprint: z.string().optional(),
  tools: ToolsLocationSchema,
  placement: AgentPlacementSchema,
});

export const PluginSettingsStateSchema = z.strictObject({
  binaryPath: z.string().optional(),
  binaryVersion: z.string().optional(),
  releaseBaseUrl: z.string().optional(),
  sandboxFeatureEnabled: z.boolean().optional(),
  localServer: LocalServerConfigSchema,
  remoteServers: z.array(RemoteServerCardSchema),
});

export const SharedMemberInfoSchema = z.strictObject({
  id: z.string(),
  username: z.string(),
  isDevice: z.boolean().optional(),
  deviceName: z.string().optional(),
  devicePlatform: z.string().optional(),
  banned: z.boolean(),
  disabledAgents: z.array(z.string()),
  shareSecret: z.string().nullable(),
});

export const CreateSharedMemberInputSchema = z.strictObject({
  username: z.string(),
  disabledAgents: z.array(z.string()).optional(),
});

export const UpdateSharedMemberInputSchema = z.strictObject({
  userId: z.string(),
  disabledAgents: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
});

export const PluginStateSnapshotSchema = z.strictObject({
  hostname: z.string().optional(),
  settings: PluginSettingsStateSchema,
  binary: BinaryStatusSchema,
  localServer: LocalServerStateSchema,
  acpAdapterInstalled: z.boolean(),
  acpAdapterRecommendedSpec: z.string(),
  syncedEntryIds: z.array(z.string()),
  dshRemoteHost: DshRemoteHostStatusSchema,
  dshRemoteClient: DshRemoteClientStatusSchema,
  networkInterfaces: z.array(NetworkInterfaceOptionSchema),
  sandboxCapabilities: SandboxCapabilitiesSummarySchema,
  sharedMembers: z.array(SharedMemberInfoSchema),
});

export const ProbeRemoteOptionsSchema = z
  .strictObject({
    trustNewFingerprint: z.boolean().optional(),
  })
  .optional();

export interface TypertStrictCodec {
  mode: "strict";
  typeSymbol: string;
  create: () => z.ZodType;
  jsonSchema: Record<string, unknown>;
  schema: z.ZodType;
}

export interface TypertParamDescriptor {
  name: string;
  wire: string;
  source: "json";
  acceptsUndefined?: true;
  codec: TypertStrictCodec;
  strictCodec: TypertStrictCodec;
}

export interface TypertInvocationDescriptor {
  id: string;
  service: string;
  namespace: string;
  method: string;
  invocation: { kind: "direct" };
  parameters: readonly TypertParamDescriptor[];
  result: TypertStrictCodec;
}

function buildStrictCodec(typeSymbol: string, schema: z.ZodType): TypertStrictCodec {
  return Object.freeze({
    mode: "strict" as const,
    typeSymbol,
    create: () => schema,
    jsonSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    schema,
  });
}

function defineDirectInvocation(
  method: string,
  params: ReadonlyArray<{
    name: string;
    schema: z.ZodType;
    acceptsUndefined?: true;
  }>,
  resultSchema: z.ZodType,
): TypertInvocationDescriptor {
  const baseId = `${PLUGIN_ID}#${TYPERT_NAMESPACE}/${method}`;
  return Object.freeze({
    id: baseId,
    service: TYPERT_NAMESPACE,
    namespace: TYPERT_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: "direct" as const }),
    parameters: Object.freeze(
      params.map((p) => {
        const codec = buildStrictCodec(`${baseId}:${p.name}`, p.schema);
        return Object.freeze({
          name: p.name,
          wire: p.name,
          source: "json" as const,
          ...(p.acceptsUndefined ? { acceptsUndefined: true as const } : {}),
          codec,
          strictCodec: codec,
        });
      }),
    ),
    result: buildStrictCodec(`${baseId}:result`, resultSchema),
  });
}

export const TYPERT_INVOCATIONS: readonly TypertInvocationDescriptor[] = Object.freeze([
  defineDirectInvocation("getState", [], PluginStateSnapshotSchema),
  defineDirectInvocation(
    "setBinaryPath",
    [{ name: "binaryPath", schema: z.string() }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation("ensureBinary", [], PluginStateSnapshotSchema),
  defineDirectInvocation(
    "updateLocalServer",
    [{ name: "patch", schema: LocalServerConfigPatchSchema }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "suggestLocalPorts",
    [{ name: "input", schema: SuggestLocalPortsInputSchema }],
    SuggestedLocalPortsSchema,
  ),
  defineDirectInvocation("probeLocalAgents", [], PluginStateSnapshotSchema),
  defineDirectInvocation(
    "saveRemoteServer",
    [{ name: "input", schema: RemoteServerInputSchema }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "deleteRemoteServer",
    [{ name: "id", schema: z.string() }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "toggleRemoteServer",
    [
      { name: "id", schema: z.string() },
      { name: "enabled", schema: z.boolean() },
    ],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "probeRemoteServer",
    [
      { name: "id", schema: z.string() },
      {
        name: "options",
        schema: ProbeRemoteOptionsSchema,
        acceptsUndefined: true,
      },
    ],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "listDshRemoteDevices",
    [],
    z.array(DshRemoteDeviceInfoSchema),
  ),
  defineDirectInvocation("createAgentShareInvite", [], z.strictObject({
    code: z.string().min(1), expiresAt: z.number(),
  })),
  defineDirectInvocation("acceptAgentShareInvite", [
    { name: "code", schema: z.string().trim().min(1).max(1024) },
  ], z.strictObject({ hostDeviceId: z.string().min(1), hostName: z.string() })),
  defineDirectInvocation("installAcpAdapter", [], PluginStateSnapshotSchema),
  defineDirectInvocation(
    "setSandboxFeatureEnabled",
    [{ name: "enabled", schema: z.boolean() }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "getSessionSandbox",
    [{ name: "sessionId", schema: z.string() }],
    SessionSandboxStateSchema,
  ),
  defineDirectInvocation(
    "setSessionSandbox",
    [
      { name: "sessionId", schema: z.string() },
      { name: "patch", schema: UpdateSessionSandboxInputSchema },
    ],
    SessionSandboxStateSchema,
  ),
  defineDirectInvocation(
    "clearSessionSandboxAudit",
    [{ name: "sessionId", schema: z.string() }],
    SessionSandboxStateSchema,
  ),
  defineDirectInvocation(
    "createSharedMember",
    [{ name: "input", schema: CreateSharedMemberInputSchema }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "updateSharedMember",
    [{ name: "input", schema: UpdateSharedMemberInputSchema }],
    PluginStateSnapshotSchema,
  ),
  defineDirectInvocation(
    "deleteSharedMember",
    [{ name: "userId", schema: z.string() }],
    PluginStateSnapshotSchema,
  ),
]);

export const TYPERT = Object.freeze({
  package: PLUGIN_ID,
  face: "host" as const,
  schemas: Object.freeze([] as const),
  invocations: TYPERT_INVOCATIONS,
  model: Object.freeze({
    services: Object.freeze([] as const),
    events: Object.freeze([] as const),
    objects: Object.freeze([] as const),
  }),
});

export const TYPERT_REMOTE = Object.freeze({
  package: PLUGIN_ID,
  descriptors: TYPERT_INVOCATIONS,
});

export type RemoteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code?: string; message: string; details?: unknown } };

export function unwrapRemoteResult<T>(raw: T | RemoteResult<T>): T {
  if (
    raw &&
    typeof raw === "object" &&
    "ok" in raw &&
    typeof (raw as { ok: unknown }).ok === "boolean"
  ) {
    const res = raw as RemoteResult<T>;
    if (res.ok) {
      return res.value;
    }
    throw new Error(res.error?.message || "Remote RPC call failed");
  }
  return raw as T;
}
