#!/usr/bin/env bun
import { defineCommand, runMain } from "citty";
import { createAuth } from "../auth/index.ts";
import { ensureDefaultAdmin } from "../db/bootstrap.ts";
import { openDatabase } from "../db/index.ts";
import {
  ensureKoffiAddonExtracted,
  ensureNativeAssetsExtracted,
} from "../runtime/native-assets.ts";
import { createWebApp } from "../web/index.ts";

const serveCommand = defineCommand({
  meta: {
    name: "serve",
    description: "Start the agent-remote control plane server",
  },
  args: {
    db: {
      type: "string",
      description: "Path to the SQLite database file",
      default: process.env.AGENT_REMOTE_DB ?? "./agent-remote.db",
    },
    "web-host": {
      type: "string",
      description: "Host address for the HTTP control plane",
      default: process.env.AGENT_REMOTE_WEB_HOST ?? "127.0.0.1",
    },
    "web-port": {
      type: "string",
      description: "Port for the HTTP control plane",
      default: process.env.AGENT_REMOTE_WEB_PORT ?? "3000",
    },
  },
  async run({ args }) {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const port = Number(args["web-port"]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid --web-port value: "${args["web-port"]}"`);
    }
    const host = args["web-host"];
    const baseURL = process.env.AGENT_REMOTE_BASE_URL ?? `http://${host}:${port}`;

    const dbCtx = openDatabase(args.db);
    const auth = createAuth({
      db: dbCtx.db,
      baseURL,
    });

    await ensureDefaultAdmin(dbCtx.db, auth);

    const app = createWebApp({
      db: dbCtx.db,
      auth,
    });

    const server = Bun.serve({
      hostname: host,
      port,
      fetch: app.fetch,
    });

    console.info(
      `[agent-remote] Control plane listening on http://${server.hostname}:${server.port} (db: ${args.db})`,
    );

    const shutdown = () => {
      server.stop();
      dbCtx.close();
      process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  },
});

const probeCommand = defineCommand({
  meta: {
    name: "probe",
    description: "Probe host sandbox capabilities",
  },
  async run() {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const { probeSandboxCapabilities } = await import("../sandbox/index.ts");
    const capabilities = probeSandboxCapabilities();
    console.log(JSON.stringify(capabilities, null, 2));
  },
});

export const mainCommand = defineCommand({
  meta: {
    name: "agent-remote",
    version: "0.1.0",
    description: "Remote coding agent server & client over SSH + Machine-as-Tool MCP",
  },
  subCommands: {
    serve: serveCommand,
    probe: probeCommand,
  },
});

if (import.meta.main) {
  ensureNativeAssetsExtracted();
  await ensureKoffiAddonExtracted();
  await runMain(mainCommand);
}
