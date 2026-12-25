import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

interface PlatformEntry {
  sha256: string;
  size: number;
  package?: string;
}

export function packagedBinary(home: string, platform: NodeJS.Platform, arch: string,
  manifest = path.join(import.meta.dirname, "native", "manifest.json")) {
  if (!fs.existsSync(manifest)) return null; // Source checkout or Git install.
  const { version, platforms } = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const target = platform + "-" + arch;
  const entry: PlatformEntry = platforms[target];
  if (!entry || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    throw new Error("No valid packaged agent-remote for " + target);
  }
  const filename = platform === "win32" ? "agent-remote.exe" : "agent-remote";
  const dir = path.join(home, "cache", "agent-remote", "npm", entry.sha256);
  const executable = path.join(dir, filename);

  async function install() {
    if (fs.existsSync(executable)) {
      const hash = createHash("sha256");
      for await (const chunk of fs.createReadStream(executable)) hash.update(chunk);
      if (hash.digest("hex") !== entry.sha256) throw Error("Cached agent-remote checksum mismatch");
      return executable;
    }
    let archive = path.join(path.dirname(manifest), "agent-remote.zst");
    if (entry.package) {
      const name = "dsh-agent-share-" + target;
      if (entry.package !== name) throw Error("Unexpected native package");
      const require = createRequire(manifest);
      try {
        if (require(name + "/package.json").version !== version) throw Error("Version mismatch");
        archive = require.resolve(name);
      } catch {
        throw Error("Reinstall with optional dependencies enabled. Required: " + name + "@" + version);
      }
    }
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = executable + "." + randomUUID() + ".tmp";
    try {
      const hash = createHash("sha256");
      let count = 0;
      await pipeline(fs.createReadStream(archive), createZstdDecompress(),
        async function* (chunks) {
          for await (const chunk of chunks) {
            count += chunk.length;
            if (count > entry.size) throw Error("Packaged agent-remote exceeds expected size");
            hash.update(chunk);
            yield chunk;
          }
        }, fs.createWriteStream(tmp, { flags: "wx", mode: 0o600 }));
      if (count !== entry.size || hash.digest("hex") !== entry.sha256) {
        throw Error("Packaged agent-remote checksum mismatch");
      }
      if (platform !== "win32") await fs.promises.chmod(tmp, 0o700);
      await fs.promises.rename(tmp, executable);
      return executable;
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  }
  return { executable, version, install };
}
