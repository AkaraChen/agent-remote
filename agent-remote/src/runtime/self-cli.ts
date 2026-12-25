import * as path from "node:path";
import { isBundledRuntime } from "./native-assets.ts";

/**
 * Resolves how to invoke an internal hidden subcommand of `agent-remote`
 * (`__sandbox-exec`, `__mcp-remote`, etc.) in both:
 * - compiled single-file `$bunfs` binaries (`process.execPath <subcommand> ...`)
 * - development / test runs (`bun <repo>/src/cli/index.ts <subcommand> ...`)
 */
export function buildSelfCliInvocation(
  subcommand: string,
  args: readonly string[],
): { command: string; args: string[] } {
  if (isBundledRuntime()) {
    return {
      command: process.execPath,
      args: [subcommand, ...args],
    };
  }
  const cliEntry = path.resolve(import.meta.dir, "../cli/index.ts");
  return {
    command: process.execPath,
    args: [cliEntry, subcommand, ...args],
  };
}
