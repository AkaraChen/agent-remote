import { expect, it } from "bun:test";
import { defaultRuntimes } from "@botiverse/oar";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("forks an on-disk Pi conversation with the embedded SDK without writing to its parent", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ar-pi-"));
  const previous = process.env.OAR_PI_AGENT_DIR;
  const home = join(cwd, "pi");
  process.env.OAR_PI_AGENT_DIR = home;
  try {
    const dir = join(home, "sessions", "--" + cwd.slice(1).replaceAll("/", "-") + "--");
    mkdirSync(dir, { recursive: true });
    const id = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const file = join(dir, timestamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
    const source = [
      { type: "session", version: 3, id, timestamp, cwd },
      { type: "message", id: "1234abcd", parentId: null, timestamp,
        message: { role: "user", content: "pi-history-marker", timestamp: Date.now() } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    writeFileSync(file, source);
    const runtime = defaultRuntimes.require("pi");
    const installation = { kind: "available", via: "bundled" } as const;
    const child = await runtime.session(installation, { cwd, resume: id, fork: {} });
    try {
      expect(child.id).not.toBe(id);
      const copy = readFileSync((await child.nativeSessionFile?.())!, "utf8");
      expect(copy).toContain("pi-history-marker");
      expect(JSON.parse(copy.split("\n")[0]!)).toMatchObject({ id: child.id, parentSession: file });
    } finally {
      await child.dispose();
    }
    expect(readFileSync(file, "utf8")).toBe(source);
  } finally {
    if (previous === undefined) delete process.env.OAR_PI_AGENT_DIR;
    else process.env.OAR_PI_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
