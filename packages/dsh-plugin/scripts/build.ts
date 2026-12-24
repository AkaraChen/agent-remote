import * as fs from "node:fs";
import * as path from "node:path";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const DIST_DIR = path.join(PKG_DIR, "dist");
const PLUGIN_ID = "dsh-plugin-agent-remote";

async function main(): Promise<void> {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  // 1. Build Node/ESM host entry, remote contract, and typert host manifest
  const hostResult = await Bun.build({
    entrypoints: [
      path.join(PKG_DIR, "src/index.ts"),
      path.join(PKG_DIR, "src/remote.ts"),
      path.join(PKG_DIR, "src/typert.host.ts"),
    ],
    outdir: DIST_DIR,
    target: "node",
    format: "esm",
    splitting: false,
    minify: false,
  });

  if (!hostResult.success) {
    for (const log of hostResult.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  // 2. Build browser client bundle as CJS body, then wrap with window.__ModuleLoader__.load
  //    Pure-JS `zod` is bundled inline; ONLY `react` and `@deepseek-ai/dsh-client-ui-primitives/client` remain external.
  const ALLOWED_CLIENT_EXTERNALS = new Set([
    "react",
    "@deepseek-ai/dsh-client-ui-primitives/client",
  ]);
  const clientResult = await Bun.build({
    entrypoints: [path.join(PKG_DIR, "src/client/index.tsx")],
    target: "browser",
    format: "cjs",
    external: [...ALLOWED_CLIENT_EXTERNALS],
    minify: false,
  });

  if (!clientResult.success || clientResult.outputs.length === 0) {
    for (const log of clientResult.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  const rawClientCjs = await clientResult.outputs[0]!.text();

  // Verify ONLY require("react") and require("@deepseek-ai/dsh-client-ui-primitives/client") are used
  const requireMatches = [...rawClientCjs.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)];
  const disallowed = requireMatches
    .map((m) => m[1]!)
    .filter((specifier) => !ALLOWED_CLIENT_EXTERNALS.has(specifier));

  if (disallowed.length > 0) {
    throw new Error(
      `Disallowed require() specifiers in dist/client.js: ${[...new Set(disallowed)].join(", ")}. Only ${[...ALLOWED_CLIENT_EXTERNALS].join(", ")} are allowed.`,
    );
  }

  const wrappedClient = [
    `window.__ModuleLoader__.load({`,
    `  id: ${JSON.stringify(PLUGIN_ID)},`,
    `  factory(require) {`,
    `    const module = { exports: {} };`,
    `    const exports = module.exports;`,
    rawClientCjs,
    `    return module.exports;`,
    `  }`,
    `});`,
    "",
  ].join("\n");

  fs.writeFileSync(path.join(DIST_DIR, "client.js"), wrappedClient, "utf8");
  console.log(
    `[dsh-plugin] Built dist/index.js, dist/remote.js, dist/typert.host.js, dist/client.js (requires: ${[
      ...new Set(requireMatches.map((m) => m[1]!)),
    ].join(", ") || "none"})`,
  );
}

await main();
