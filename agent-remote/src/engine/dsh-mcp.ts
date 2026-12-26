import { createHash } from "node:crypto";

export interface DshRoute {
  name: string;
  port: number;
  path: string;
  route: string;
}

// dsh-acp-adapter issues a loopback HTTP capability per session. Never
// execute ACP stdio commands or let the SSH peer select a network target.
export function dshRoutes(servers: unknown): DshRoute[] {
  if (!Array.isArray(servers)) return [];
  const routes = new Map<string, DshRoute>();
  for (const server of servers) {
    if (server?.type !== "http" || typeof server.name !== "string" ||
        !/^dshteam_[a-f0-9]{16}$/.test(server.name) || typeof server.url !== "string" ||
        !Array.isArray(server.headers) || server.headers.length !== 0) continue;
    const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(\/[a-f0-9]{64})$/.exec(server.url);
    if (!match || Number(match[1]) > 65535) continue;
    const route = "/dsh/" + createHash("sha256").update(server.url).digest("hex");
    routes.set(server.name, { name: server.name, port: Number(match[1]), path: match[2]!, route });
  }
  return [...routes.values()];
}
