import { z } from "zod";
import { PLUGIN_ID, TYPERT_NAMESPACE } from "../shared/types.ts";

export const AgentPlacementSchema = z.enum(["outside", "inside"]);
export const ToolsLocationSchema = z.enum(["client", "sandbox"]);
export const RemoteAuthModeSchema = z.enum(["password", "identity"]);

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
  baseIp: z.string(),
  sshPort: z.number(),
  webPort: z.number(),
  exposeLocalRuntime: z.boolean(),
  localTools: ToolsLocationSchema,
  preferSandboxPlacement: z.boolean(),
});

export const LocalServerConfigPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  baseIp: z.string().optional(),
  sshPort: z.number().optional(),
  webPort: z.number().optional(),
  exposeLocalRuntime: z.boolean().optional(),
  localTools: ToolsLocationSchema.optional(),
  preferSandboxPlacement: z.boolean().optional(),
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
  host: z.string(),
  port: z.number().optional(),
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
  host: z.string(),
  port: z.number().optional(),
  username: z.string(),
  authMode: RemoteAuthModeSchema,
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
  localServer: LocalServerConfigSchema,
  remoteServers: z.array(RemoteServerCardSchema),
});

export const PluginStateSnapshotSchema = z.strictObject({
  settings: PluginSettingsStateSchema,
  binary: BinaryStatusSchema,
  localServer: LocalServerStateSchema,
  acpAdapterInstalled: z.boolean(),
  syncedEntryIds: z.array(z.string()),
});

export const ProbeRemoteOptionsSchema = z
  .strictObject({
    trustNewFingerprint: z.boolean().optional(),
  })
  .optional();

export interface TypertParamDescriptor {
  name: string;
  schema: z.ZodType;
  acceptsUndefined?: boolean;
}

export interface TypertInvocationDescriptor {
  name: string;
  namespace: string;
  serviceKey: string;
  method: string;
  params: readonly TypertParamDescriptor[];
  returns: z.ZodType;
}

export const TYPERT_INVOCATIONS: readonly TypertInvocationDescriptor[] = Object.freeze([
  {
    name: `${TYPERT_NAMESPACE}.getState`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "getState",
    params: [],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.setBinaryPath`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "setBinaryPath",
    params: [{ name: "binaryPath", schema: z.string() }],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.ensureBinary`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "ensureBinary",
    params: [],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.updateLocalServer`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "updateLocalServer",
    params: [{ name: "patch", schema: LocalServerConfigPatchSchema }],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.probeLocalAgents`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "probeLocalAgents",
    params: [],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.saveRemoteServer`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "saveRemoteServer",
    params: [{ name: "input", schema: RemoteServerInputSchema }],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.deleteRemoteServer`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "deleteRemoteServer",
    params: [{ name: "id", schema: z.string() }],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.toggleRemoteServer`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "toggleRemoteServer",
    params: [
      { name: "id", schema: z.string() },
      { name: "enabled", schema: z.boolean() },
    ],
    returns: PluginStateSnapshotSchema,
  },
  {
    name: `${TYPERT_NAMESPACE}.probeRemoteServer`,
    namespace: TYPERT_NAMESPACE,
    serviceKey: TYPERT_NAMESPACE,
    method: "probeRemoteServer",
    params: [
      { name: "id", schema: z.string() },
      {
        name: "options",
        schema: ProbeRemoteOptionsSchema,
        acceptsUndefined: true,
      },
    ],
    returns: PluginStateSnapshotSchema,
  },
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
  if (raw && typeof raw === "object" && "ok" in raw && typeof (raw as { ok: unknown }).ok === "boolean") {
    const res = raw as RemoteResult<T>;
    if (res.ok) {
      return res.value;
    }
    throw new Error(res.error?.message || "Remote RPC call failed");
  }
  return raw as T;
}
