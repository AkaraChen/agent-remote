import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_LOCAL_SERVER_CONFIG,
  sharingEnabled,
  type AgentPlacement,
  type DshCredentialsService,
  type LocalServerConfig,
  type LocalServerState,
  type ProbedAgentInfo,
  type SandboxCapabilitiesSummary,
} from "../shared/types.ts";
import {
  validateLocalServerConfig,
  type SelfHeldPorts,
} from "./port-scanner.ts";
import { resolveCredentialSecret } from "./remote-servers.ts";

export const LOCAL_ADMIN_PASSWORD_CREDENTIAL_KEY =
  "AGENT_REMOTE_LOCAL_ADMIN_PASSWORD";

export interface LocalServerManagerOptions {
  dshHome: string;
  ensureBinary: () => Promise<string>;
  resolveExistingBinaryPath?: () => string | null;
  credentials?: DshCredentialsService;
  config?: Partial<LocalServerConfig>;
  shutdownTimeoutMs?: number;
  startTimeoutMs?: number;
  onStateChange?: (state: LocalServerState) => void;
}

export interface LocalAgentsProbeOutput {
  agents: ProbedAgentInfo[];
  sandbox: SandboxCapabilitiesSummary;
}

const WEB_URL_RE = /Control plane listening on (https?:\/\/[^\s)]+)/;
const SSH_ADDR_RE = /SSH ACP gateway listening on ([^\s(]+)(?:\s+\(fingerprint:\s*([^)]+)\))?/;
const ADMIN_PASS_RE =
  /Created default admin account \(username="[^"]*",\s*password="([^"]+)"\)/;

export function execBinaryJson<T>(
  binaryPath: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    stdinData?: string;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...options.env,
      },
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
            reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${args.join(" ")}`));
          }, options.timeoutMs)
        : null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (err) => {
      finish(() => reject(err));
    });

    child.once("close", (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      finish(() => {
        if (code !== 0) {
          reject(
            new Error(
              stderr || stdout || `Command failed with ${signal || "exit code " + code}: ${args.join(" ")}`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch {
          const lastLine =
            stdout
              .split(/\r?\n/)
              .filter((l) => l.trim().length > 0)
              .at(-1) ?? "";
          try {
            resolve(JSON.parse(lastLine) as T);
          } catch {
            reject(new Error(`Invalid JSON from ${args.join(" ")}: ${stdout || stderr}`));
          }
        }
      });
    });

    if (options.stdinData !== undefined) {
      child.stdin.write(`${options.stdinData}\n`);
    }
    child.stdin.end();
  });
}

export class LocalServerManager {
  private readonly dshHome: string;
  private readonly ensureBinary: () => Promise<string>;
  private readonly resolveExistingBinaryPath?: () => string | null;
  private readonly credentials?: DshCredentialsService;
  private readonly shutdownTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly onStateChange?: (state: LocalServerState) => void;

  private config: LocalServerConfig;
  private child: ChildProcess | null = null;
  deviceGateway: { port: number; key: string } | null = null;
  private boundEndpoints: SelfHeldPorts | null = null;
  private controlToken: string | null = null;
  private adminPassword: string | null = null;
  private stopping = false;
  private sandboxProbed = false;
  private probeCapsInFlight: Promise<SandboxCapabilitiesSummary> | null = null;
  private sandboxCapabilities: SandboxCapabilitiesSummary = {
    canEnforceNoneNetwork: false,
    canEnforcePublicOnlyNetwork: false,
    backends: [],
    publicOnlyUnavailableReason: null,
  };
  private state: LocalServerState = {
    status: "stopped",
    pid: null,
    webUrl: null,
    sshAddress: null,
    sshFingerprint: null,
    initialAdminPassword: null,
    error: null,
    agents: [],
    sandboxAvailable: false,
  };

  constructor(options: LocalServerManagerOptions) {
    this.dshHome = options.dshHome;
    this.ensureBinary = options.ensureBinary;
    this.resolveExistingBinaryPath = options.resolveExistingBinaryPath;
    this.credentials = options.credentials;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 15_000;
    this.onStateChange = options.onStateChange;
    this.config = {
      ...DEFAULT_LOCAL_SERVER_CONFIG,
      ...options.config,
    };
  }

  getControlToken(): string | null {
    return this.controlToken;
  }

  async getAdminPassword(): Promise<string | null> {
    if (this.adminPassword) {
      return this.adminPassword;
    }
    const existing = await resolveCredentialSecret(
      this.credentials,
      LOCAL_ADMIN_PASSWORD_CREDENTIAL_KEY,
    );
    if (existing) {
      this.adminPassword = existing;
      return existing;
    }
    return this.state.initialAdminPassword;
  }

  private async ensureAdminPassword(): Promise<string> {
    const existing = await resolveCredentialSecret(
      this.credentials,
      LOCAL_ADMIN_PASSWORD_CREDENTIAL_KEY,
    );
    if (existing) {
      this.adminPassword = existing;
      return existing;
    }
    const generated = randomBytes(24).toString("base64url");
    this.adminPassword = generated;
    if (this.credentials) {
      try {
        await this.credentials.set(
          LOCAL_ADMIN_PASSWORD_CREDENTIAL_KEY,
          generated,
        );
      } catch {
        // Keep in-memory fallback if credentials store rejects
      }
    }
    return generated;
  }

  getConfig(): LocalServerConfig {
    return { ...this.config };
  }

  getBoundEndpoints(): SelfHeldPorts | null {
    if (!this.child || !this.boundEndpoints) {
      return null;
    }
    return { ...this.boundEndpoints };
  }

  getState(): LocalServerState {
    return {
      ...this.state,
      agents: this.state.agents.map((a) => ({
        ...a,
        agentPlacement: [...a.agentPlacement],
      })),
    };
  }

  getSandboxCapabilities(): SandboxCapabilitiesSummary {
    return {
      canEnforceNoneNetwork: this.sandboxCapabilities.canEnforceNoneNetwork,
      ...(this.sandboxCapabilities.canEnforcePublicOnlyNetwork !== undefined
        ? {
            canEnforcePublicOnlyNetwork:
              this.sandboxCapabilities.canEnforcePublicOnlyNetwork,
          }
        : {}),
      ...(this.sandboxCapabilities.backends
        ? { backends: this.sandboxCapabilities.backends.map((b) => ({ ...b })) }
        : {}),
      ...(this.sandboxCapabilities.publicOnlyUnavailableReason !== undefined
        ? {
            publicOnlyUnavailableReason:
              this.sandboxCapabilities.publicOnlyUnavailableReason,
          }
        : {}),
    };
  }

  getDataDir(): string {
    return path.join(this.dshHome, "agent-remote", "data");
  }

  getDbPath(): string {
    return path.join(this.dshHome, "agent-remote", "server.db");
  }

  private updateState(patch: Partial<LocalServerState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.onStateChange?.(this.getState());
  }

  async applyConfig(nextPatch: Partial<LocalServerConfig>): Promise<void> {
    const prev = this.config;
    const next: LocalServerConfig = {
      ...prev,
      ...nextPatch,
      baseIp: (nextPatch.baseIp ?? prev.baseIp).trim(),
    };

    const baseIpChanged = prev.baseIp !== next.baseIp;
    const serverParamsChanged =
      baseIpChanged ||
      prev.sshPort !== next.sshPort ||
      prev.webPort !== next.webPort;

    // Validate BEFORE mutating config or stopping a healthy running process.
    if (sharingEnabled(next) || serverParamsChanged) {
      await validateLocalServerConfig(next, this.getBoundEndpoints(), {
        checkBindable: next.enabled || baseIpChanged,
        checkPortsAvailable: sharingEnabled(next),
        skipSsh: !next.enabled,
      });
    }

    // Keep existing Remote streams alive when only the direct listener changes.
    if (this.child && sharingEnabled(next) && !serverParamsChanged && prev.enabled !== next.enabled) {
      const response = await fetch(`http://127.0.0.1:${prev.webPort}/internal/direct-ssh`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.controlToken}`,
          "X-Direct-SSH": next.enabled ? "on" : "off",
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (response.status !== 204) throw new Error(`SSH listener update failed (${response.status})`);
      if (this.boundEndpoints) this.boundEndpoints.sshPort = next.enabled ? next.sshPort : 0;
      this.updateState({ sshAddress: next.enabled ? `${next.baseIp}:${next.sshPort}` : null });
    }
    this.config = next;

    if (!sharingEnabled(next)) {
      if (this.child) {
        await this.stop();
      }
    } else if (!this.child || serverParamsChanged) {
      if (this.child) {
        await this.stop();
      }
      await this.start();
    }

    if (sharingEnabled(next)) {
      await this.probeLocalAgents().catch(() => {});
    } else if (next.exposeLocalRuntime) {
      const existingBin = this.resolveExistingBinaryPath?.();
      if (existingBin) {
        await this.probeLocalAgents(existingBin).catch(() => {});
      }
    }
  }

  async start(): Promise<void> {
    if (this.child) {
      return;
    }

    const binaryPath = await this.ensureBinary();
    const dbPath = this.getDbPath();
    const dataDir = this.getDataDir();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const controlToken = randomBytes(32).toString("base64url");
    const dshDeviceKey = randomBytes(32).toString("hex");
    const adminPassword = await this.ensureAdminPassword();

    this.stopping = false;
    this.controlToken = controlToken;
    this.deviceGateway = null;
    this.updateState({
      status: "starting",
      error: null,
      webUrl: null,
      sshAddress: null,
      sshFingerprint: null,
    });

    const args = [
      "serve",
      "--db",
      dbPath,
      "--data-dir",
      dataDir,
      "--web-host",
      "127.0.0.1",
      "--web-port",
      String(this.config.webPort),
      "--ssh-host",
      this.config.baseIp,
      "--ssh-port",
      this.config.enabled ? String(this.config.sshPort) : "off",
    ];

    const child = spawn(binaryPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        AGENT_REMOTE_CONTROL_TOKEN: controlToken,
        AGENT_REMOTE_DIRECT_PORT: String(this.config.sshPort),
        AGENT_REMOTE_ADMIN_PASSWORD: adminPassword,
        AGENT_REMOTE_DSH_KEY: dshDeviceKey,
      },
    });
    this.child = child;
    this.boundEndpoints = {
      baseIp: this.config.baseIp,
      sshPort: this.config.enabled ? this.config.sshPort : 0,
      webPort: this.config.webPort,
    };
    this.updateState({ pid: child.pid ?? null });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let webReady = false;
      let sshReady = false;
      let recentStderr = "";

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const msg = `Local agent-remote serve timed out after ${this.startTimeoutMs}ms${recentStderr ? `: ${recentStderr.trim()}` : ""}`;
        this.updateState({ status: "error", error: msg });
        void this.stop();
        reject(new Error(msg));
      }, this.startTimeoutMs);

      const handleLine = (line: string) => {
        const device = /^DSH device listener (\d+)$/.exec(line);
        if (device && this.child === child) {
          this.deviceGateway = { port: Number(device[1]), key: dshDeviceKey };
        }
        const adminMatch = ADMIN_PASS_RE.exec(line);
        if (adminMatch && adminMatch[1]) {
          // In-memory only: never persisted to YAML or settings
          this.updateState({ initialAdminPassword: adminMatch[1] });
        }

        const webMatch = WEB_URL_RE.exec(line);
        if (webMatch && webMatch[1]) {
          webReady = true;
          this.updateState({ webUrl: webMatch[1] });
        }

        const disabled = /^DSH direct SSH off \(([^)]+)\)$/.exec(line);
        if (disabled && !this.config.enabled) {
          sshReady = true;
          this.updateState({ sshFingerprint: disabled[1] });
        }
        const sshMatch = SSH_ADDR_RE.exec(line);
        if (sshMatch && sshMatch[1]) {
          sshReady = true;
          this.updateState({
            sshAddress: sshMatch[1],
            sshFingerprint: sshMatch[2]?.trim() ?? null,
          });
        }

        if (webReady && sshReady && !settled) {
          settled = true;
          clearTimeout(timer);
          this.updateState({ status: "running", error: null });
          resolve();
        }
      };

      let stdoutBuf = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      });

      let stderrBuf = "";
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        recentStderr = (recentStderr + text).slice(-1024);
        stderrBuf += text;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      });

      child.once("error", (err) => {
        if (this.child === child) {
          this.child = null;
          this.boundEndpoints = null;
          this.controlToken = null;
          this.deviceGateway = null;
        }
        this.updateState({
          status: "error",
          pid: null,
          error: err.message,
        });
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.once("exit", (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.boundEndpoints = null;
          this.controlToken = null;
          this.deviceGateway = null;
        }
        if (this.stopping) {
          this.updateState({
            status: "stopped",
            pid: null,
            webUrl: null,
            sshAddress: null,
          });
        } else {
          const msg = `Local server exited unexpectedly (code=${code}, signal=${signal})${recentStderr ? `: ${recentStderr.trim()}` : ""}`;
          this.updateState({
            status: "error",
            pid: null,
            error: msg,
          });
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(msg));
          }
        }
      });
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.updateState({
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
      });
      return;
    }

    this.stopping = true;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        if (this.child === child) {
          this.child = null;
          this.boundEndpoints = null;
          this.controlToken = null;
          this.deviceGateway = null;
        }
        this.updateState({
          status: "stopped",
          pid: null,
          webUrl: null,
          sshAddress: null,
        });
        resolve();
      };

      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
        finish();
      }, this.shutdownTimeoutMs);

      child.once("exit", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  }

  hasProbedSandboxCapabilities(): boolean {
    return this.sandboxProbed;
  }

  async probeSandboxCapabilities(
    binaryPathOverride?: string,
  ): Promise<SandboxCapabilitiesSummary> {
    if (this.probeCapsInFlight) {
      return await this.probeCapsInFlight;
    }

    const run = (async (): Promise<SandboxCapabilitiesSummary> => {
      const binaryPath = binaryPathOverride ?? (await this.ensureBinary());
      const result = await execBinaryJson<SandboxCapabilitiesSummary>(
        binaryPath,
        ["probe"],
        { timeoutMs: 8_000 },
      );
      const sandboxCaps: SandboxCapabilitiesSummary = {
        canEnforceNoneNetwork: Boolean(result?.canEnforceNoneNetwork),
        canEnforcePublicOnlyNetwork: Boolean(result?.canEnforcePublicOnlyNetwork),
        backends: (result?.backends ?? []).map((b) => ({ backend: b.backend })),
        publicOnlyUnavailableReason: result?.publicOnlyUnavailableReason ?? null,
      };
      this.sandboxCapabilities = sandboxCaps;
      this.sandboxProbed = true;
      this.updateState({ sandboxAvailable: sandboxCaps.canEnforceNoneNetwork });
      return this.getSandboxCapabilities();
    })();

    this.probeCapsInFlight = run;
    try {
      return await run;
    } finally {
      if (this.probeCapsInFlight === run) {
        this.probeCapsInFlight = null;
      }
    }
  }

  async probeLocalAgents(
    binaryPathOverride?: string,
  ): Promise<LocalAgentsProbeOutput> {
    const binaryPath = binaryPathOverride ?? (await this.ensureBinary());
    const result = await execBinaryJson<LocalAgentsProbeOutput>(binaryPath, ["agents", "--json"], {
      timeoutMs: 15_000,
    });
    const installedAgents: ProbedAgentInfo[] = (result.agents ?? [])
      .filter((a) => a.installed !== false && a.id !== "dsh")
      .map((a) => ({
        id: a.id,
        name: a.name,
        ...(a.installed !== undefined ? { installed: a.installed } : {}),
        via: a.via ?? null,
        version: a.version ?? null,
        agentPlacement: [...(a.agentPlacement ?? [])],
      }));
    const sandboxCaps: SandboxCapabilitiesSummary = {
      canEnforceNoneNetwork: Boolean(result.sandbox?.canEnforceNoneNetwork),
      canEnforcePublicOnlyNetwork: Boolean(result.sandbox?.canEnforcePublicOnlyNetwork),
      backends: (result.sandbox?.backends ?? []).map((b) => ({ backend: b.backend })),
      publicOnlyUnavailableReason: result.sandbox?.publicOnlyUnavailableReason ?? null,
    };
    this.sandboxCapabilities = sandboxCaps;
    this.sandboxProbed = true;
    const sandboxAvailable = sandboxCaps.canEnforceNoneNetwork;
    this.updateState({
      agents: installedAgents,
      sandboxAvailable,
    });
    return {
      agents: installedAgents,
      sandbox: sandboxCaps,
    };
  }

  resolveEffectivePlacement(agent: ProbedAgentInfo): AgentPlacement {
    const supportsInside =
      this.state.sandboxAvailable && agent.agentPlacement.includes("inside");
    return this.config.preferSandboxPlacement && supportsInside ? "inside" : "outside";
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}
