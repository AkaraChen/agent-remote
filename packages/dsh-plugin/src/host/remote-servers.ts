import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AgentPlacement,
  DshCredentialsService,
  FingerprintMismatchInfo,
  ProbedAgentInfo,
  RemoteServerCard,
  RemoteServerInput,
} from "../shared/types.ts";
import { execBinaryJson } from "./local-server.ts";

export interface RemoteAgentsCliOutput {
  host: string;
  username: string;
  hostKeyFingerprint: string;
  agents: ProbedAgentInfo[];
}

export interface RemoteServersManagerOptions {
  dshHome: string;
  ensureBinary: () => Promise<string>;
  credentials?: DshCredentialsService;
  initialCards?: RemoteServerCard[];
  onChange?: (cards: RemoteServerCard[]) => void | Promise<void>;
}

const HOST_KEY_MISMATCH_RE =
  /SSH host key mismatch for [^\s!]+!\s*Expected\s+(SHA256:[A-Za-z0-9+/=_-]+),\s*got\s+(SHA256:[A-Za-z0-9+/=_-]+)/i;

export function sanitizeIdSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "server";
}

export function getRemotePasswordCredentialKey(serverId: string): string {
  const upper = serverId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `AGENT_REMOTE_PASSWORD_${upper || "SERVER"}`;
}

export function formatRemoteHostAddress(host: string, port?: number): string {
  const trimmed = host.trim();
  if (!trimmed) {
    throw new Error("Remote host must not be empty");
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx !== -1 && trimmed.slice(closeIdx + 1).startsWith(":")) {
      return trimmed;
    }
    return `${trimmed}:${port ?? 2222}`;
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1 && /^\d+$/.test(trimmed.slice(lastColon + 1))) {
    return trimmed;
  }
  return `${trimmed}:${port ?? 2222}`;
}

export function parseFingerprintMismatch(message: string): FingerprintMismatchInfo | null {
  const match = HOST_KEY_MISMATCH_RE.exec(message);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return {
    expected: match[1],
    observed: match[2],
  };
}

export function sanitizeCardForStorage(card: RemoteServerCard): RemoteServerCard {
  return {
    id: card.id,
    name: card.name,
    enabled: Boolean(card.enabled),
    host: card.host,
    ...(card.port !== undefined ? { port: card.port } : {}),
    username: card.username,
    authMode: card.authMode,
    ...(card.authMode === "identity" && card.identityPath
      ? { identityPath: card.identityPath }
      : {}),
    ...(card.fingerprint ? { fingerprint: card.fingerprint } : {}),
    tools: card.tools,
    placement: card.placement,
    agents: card.agents.map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.installed !== undefined ? { installed: a.installed } : {}),
      via: a.via,
      version: a.version,
      agentPlacement: [...a.agentPlacement],
    })),
    ...(card.lastProbedAt ? { lastProbedAt: card.lastProbedAt } : {}),
    ...(card.lastError !== undefined ? { lastError: card.lastError } : {}),
    ...(card.fingerprintMismatch !== undefined
      ? { fingerprintMismatch: card.fingerprintMismatch }
      : {}),
  };
}

export function resolveRemoteEffectivePlacement(
  card: Pick<RemoteServerCard, "placement">,
  agent: Pick<ProbedAgentInfo, "agentPlacement">,
): AgentPlacement {
  if (card.placement === "inside" && agent.agentPlacement.includes("inside")) {
    return "inside";
  }
  return "outside";
}

export async function resolveCredentialSecret(
  credentials: DshCredentialsService | undefined,
  ref: string,
): Promise<string | undefined> {
  if (!credentials) return undefined;
  if (typeof credentials.resolve === "function") {
    const resolved = await credentials.resolve(ref);
    return resolved?.value;
  }
  if (typeof credentials.get === "function") {
    const val = await credentials.get(ref);
    return val ?? undefined;
  }
  return undefined;
}

export async function unsetCredentialSecret(
  credentials: DshCredentialsService | undefined,
  ref: string,
): Promise<void> {
  if (!credentials) return;
  if (typeof credentials.unset === "function") {
    await credentials.unset(ref);
  } else if (typeof credentials.delete === "function") {
    await credentials.delete(ref);
  } else if (typeof credentials.remove === "function") {
    await credentials.remove(ref);
  }
}

function writePrivateClientConfigFile(
  configPath: string,
  entry: {
    host: string;
    username: string;
    hostKeyFingerprint?: string;
    password?: string;
    identityPath?: string;
  },
): void {
  const canonical = entry.host.trim().toLowerCase();
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort
    }
  }

  const payload = {
    version: 1,
    hosts: {
      [canonical]: {
        host: canonical,
        username: entry.username,
        hostKeyFingerprint: entry.hostKeyFingerprint ?? "",
        ...(entry.password ? { password: entry.password } : {}),
        ...(entry.identityPath ? { identityPath: entry.identityPath } : {}),
        updatedAt: new Date().toISOString(),
      },
    },
  };

  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, configPath);
}

export class RemoteServersManager {
  private readonly dshHome: string;
  private readonly ensureBinary: () => Promise<string>;
  private readonly credentials?: DshCredentialsService;
  private readonly onChange?: (cards: RemoteServerCard[]) => void | Promise<void>;
  private cards: RemoteServerCard[];

  constructor(options: RemoteServersManagerOptions) {
    this.dshHome = options.dshHome;
    this.ensureBinary = options.ensureBinary;
    this.credentials = options.credentials;
    this.onChange = options.onChange;
    this.cards = (options.initialCards ?? []).map(sanitizeCardForStorage);
  }

  getClientsDir(): string {
    return path.join(this.dshHome, "agent-remote", "clients");
  }

  getCardClientConfigPath(serverId: string): string {
    const safeId = sanitizeIdSlug(serverId);
    return path.join(this.getClientsDir(), `${safeId}.json`);
  }

  listCards(): RemoteServerCard[] {
    return this.cards.map(sanitizeCardForStorage);
  }

  getCard(id: string): RemoteServerCard | undefined {
    const card = this.cards.find((c) => c.id === id);
    return card ? sanitizeCardForStorage(card) : undefined;
  }

  /**
   * Materializes a per-card `0600` runtime client config file under
   * `$DSH_HOME/agent-remote/clients/<card.id>.json` so `agent-remote connect`
   * spawned directly by `@zaimokuza/dsh-acp-adapter` can authenticate and verify
   * the locked TOFU fingerprint without putting plaintext passwords in YAML/settings/argv.
   */
  async materializeCardClientConfig(card: RemoteServerCard): Promise<string> {
    const configPath = this.getCardClientConfigPath(card.id);
    const hostAddr = formatRemoteHostAddress(card.host, card.port);
    let password: string | undefined;
    if (card.authMode === "password") {
      const credKey = getRemotePasswordCredentialKey(card.id);
      password = await resolveCredentialSecret(this.credentials, credKey);
    }
    writePrivateClientConfigFile(configPath, {
      host: hostAddr,
      username: card.username,
      hostKeyFingerprint: card.fingerprint,
      ...(card.authMode === "password" && password ? { password } : {}),
      ...(card.authMode === "identity" && card.identityPath
        ? { identityPath: card.identityPath }
        : {}),
    });
    return configPath;
  }

  async materializeAllCardClientConfigs(): Promise<void> {
    for (const card of this.cards) {
      await this.materializeCardClientConfig(card);
    }
  }

  private removeCardClientConfig(serverId: string): void {
    const configPath = this.getCardClientConfigPath(serverId);
    try {
      if (fs.existsSync(configPath)) {
        fs.unlinkSync(configPath);
      }
    } catch {
      // Best-effort cleanup
    }
  }

  private generateUniqueId(seed: string): string {
    const base = sanitizeIdSlug(seed);
    if (!this.cards.some((c) => c.id === base)) {
      return base;
    }
    let idx = 2;
    while (this.cards.some((c) => c.id === `${base}-${idx}`)) {
      idx += 1;
    }
    return `${base}-${idx}`;
  }

  async saveCard(input: RemoteServerInput): Promise<RemoteServerCard> {
    const existingIdx = input.id ? this.cards.findIndex((c) => c.id === input.id) : -1;
    const existing = existingIdx >= 0 ? this.cards[existingIdx]! : undefined;
    const id = existing
      ? existing.id
      : input.id?.trim()
        ? sanitizeIdSlug(input.id)
        : this.generateUniqueId(input.name || input.host);

    const host = input.host.trim();
    const username = input.username.trim();
    if (!host) {
      throw new Error("Remote server host is required");
    }
    if (!username) {
      throw new Error("Remote server username is required");
    }

    const credKey = getRemotePasswordCredentialKey(id);

    // Security iron rule: passwords ONLY live in ctx.credentials (and 0600 runtime client file),
    // never on card metadata, YAML, settings, or argv.
    if (input.authMode === "password") {
      if (input.password && input.password.length > 0) {
        if (!this.credentials) {
          throw new Error("ctx.credentials service is unavailable; cannot store remote password");
        }
        await this.credentials.set(credKey, input.password);
      }
    } else if (existing?.authMode === "password" || input.authMode === "identity") {
      await unsetCredentialSecret(this.credentials, credKey);
    }

    const hostChanged = existing && (existing.host !== host || existing.port !== input.port);

    const card: RemoteServerCard = sanitizeCardForStorage({
      id,
      name: input.name.trim() || host,
      enabled: Boolean(input.enabled),
      host,
      ...(input.port !== undefined ? { port: input.port } : {}),
      username,
      authMode: input.authMode,
      ...(input.authMode === "identity" && input.identityPath?.trim()
        ? { identityPath: input.identityPath.trim() }
        : {}),
      ...(input.fingerprint?.trim()
        ? { fingerprint: input.fingerprint.trim() }
        : !hostChanged && existing?.fingerprint
          ? { fingerprint: existing.fingerprint }
          : {}),
      tools: input.tools,
      placement: input.placement,
      agents: existing?.agents ?? [],
      lastProbedAt: existing?.lastProbedAt,
      lastError: hostChanged ? null : existing?.lastError,
      fingerprintMismatch: hostChanged ? null : existing?.fingerprintMismatch,
    });

    if (existingIdx >= 0) {
      this.cards[existingIdx] = card;
    } else {
      this.cards.push(card);
    }

    await this.materializeCardClientConfig(card);
    await this.onChange?.(this.listCards());
    return card;
  }

  async toggleCard(id: string, enabled: boolean): Promise<RemoteServerCard> {
    const idx = this.cards.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error(`Remote server "${id}" not found`);
    }
    const updated = sanitizeCardForStorage({
      ...this.cards[idx]!,
      enabled: Boolean(enabled),
    });
    this.cards[idx] = updated;
    await this.onChange?.(this.listCards());
    return updated;
  }

  async deleteCard(id: string): Promise<boolean> {
    const idx = this.cards.findIndex((c) => c.id === id);
    if (idx === -1) {
      return false;
    }
    this.cards.splice(idx, 1);
    const credKey = getRemotePasswordCredentialKey(id);
    await unsetCredentialSecret(this.credentials, credKey);
    this.removeCardClientConfig(id);
    await this.onChange?.(this.listCards());
    return true;
  }

  async probeCard(
    id: string,
    options: { trustNewFingerprint?: boolean } = {},
  ): Promise<RemoteServerCard> {
    const idx = this.cards.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error(`Remote server "${id}" not found`);
    }
    const card = this.cards[idx]!;
    const binaryPath = await this.ensureBinary();
    const hostAddr = formatRemoteHostAddress(card.host, card.port);
    const clientConfigPath = this.getCardClientConfigPath(card.id);

    const args = [
      "remote-agents",
      "--host",
      hostAddr,
      "--user",
      card.username,
      "--json",
    ];

    let stdinData: string | undefined;
    if (card.authMode === "password") {
      const credKey = getRemotePasswordCredentialKey(card.id);
      const pw = await resolveCredentialSecret(this.credentials, credKey);
      if (!pw) {
        const msg = `Missing stored password credential (${credKey}) for remote server "${card.name}"`;
        this.cards[idx] = sanitizeCardForStorage({ ...card, lastError: msg });
        await this.onChange?.(this.listCards());
        throw new Error(msg);
      }
      args.push("--password-stdin");
      stdinData = pw;
    } else if (card.identityPath) {
      args.push("--identity", card.identityPath);
    }

    if (options.trustNewFingerprint) {
      args.push("--trust-new-host-key");
    } else if (card.fingerprint) {
      args.push("--fingerprint", card.fingerprint);
    } else {
      args.push("--accept-tofu");
    }

    try {
      const result = await execBinaryJson<RemoteAgentsCliOutput>(binaryPath, args, {
        env: {
          AGENT_REMOTE_CONFIG: clientConfigPath,
        },
        stdinData,
        timeoutMs: 20_000,
      });

      const updated = sanitizeCardForStorage({
        ...card,
        fingerprint: result.hostKeyFingerprint || card.fingerprint,
        agents: result.agents ?? [],
        lastProbedAt: new Date().toISOString(),
        lastError: null,
        fingerprintMismatch: null,
      });
      this.cards[idx] = updated;
      await this.materializeCardClientConfig(updated);
      await this.onChange?.(this.listCards());
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const mismatch = parseFingerprintMismatch(message);
      this.cards[idx] = sanitizeCardForStorage({
        ...card,
        lastError: message,
        fingerprintMismatch: mismatch,
      });
      await this.onChange?.(this.listCards());
      throw err;
    }
  }
}
