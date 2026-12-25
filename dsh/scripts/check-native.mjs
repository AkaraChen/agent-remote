import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2]);
const { BinaryManager } = await import(pathToFileURL(join(root, "dist/index.js")));
const dshHome = mkdtempSync(join(tmpdir(), "agent-share-package-"));
try {
  const manager = new BinaryManager({
    dshHome, env: {},
    fetchImpl: () => { throw Error("Unexpected binary download"); },
  });
  const file = await manager.ensureBinary();
  assert.equal(manager.getStatus().source, "package");
  assert.equal(manager.resolveExistingBinaryPath(), file);
  const result = execFileSync(file, ["__dsh-device-auth"], { encoding: "utf8", timeout: 15000 });
  assert.equal(JSON.parse(result).version, 1);
} finally {
  rmSync(dshHome, { recursive: true, force: true });
}
