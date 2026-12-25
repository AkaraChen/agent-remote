// Prepare either a self-contained current-platform tarball (npm pack), or
// the small registry package with integrity-pinned optional native packages.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile, copyFile, cp, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, constants } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const version = process.env.TAG_VERSION?.replace(/^v/, "") || pkg.version;
const target = process.platform + "-" + process.arch;
const supported = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"];
const dir = join(root, "dist/native");
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n");
const pack = (cwd, dest) => execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", dest],
  { cwd, stdio: "inherit", shell: process.platform === "win32" });

async function compress() {
  if (!supported.includes(target)) throw Error("Unsupported native target " + target);
  const exe = resolve(root, "../agent-remote/dist", process.platform === "win32" ? "agent-remote.exe" : "agent-remote");
  // Bun can silently omit optional native imports during a cross-build.
  const addon = resolve(root, "../agent-remote/node_modules/@koromix",
    "koffi-" + target, target.replace("-", "_"), "koffi.node");
  const koffi = await readFile(addon);
  if (!koffi.length || !(await readFile(exe)).includes(koffi)) {
    throw Error("Compiled agent-remote is missing the Koffi addon for " + target);
  }
  const capability = JSON.parse(execFileSync(exe, ["__dsh-device-auth"], { encoding: "utf8", timeout: 10000 }));
  if (capability.version !== 1) throw Error("Build the matching agent-remote CLI first");
  await mkdir(dir, { recursive: true });
  const hash = createHash("sha256");
  const input = createReadStream(exe);
  input.on("data", chunk => hash.update(chunk));
  await pipeline(input, createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 17 } }),
    createWriteStream(join(dir, "agent-remote.zst")));
  const entry = { sha256: hash.digest("hex"), size: input.bytesRead };
  await json(join(dir, "manifest.json"), { version, platforms: { [target]: entry } });
  return entry;
}

const [mode, output, inputs] = process.argv.slice(2);
if (!mode) {
  await compress();
} else {
  const out = resolve(output);
  await mkdir(out, { recursive: true });
  if (mode === "platform") {
    const entry = await compress();
    const name = pkg.name + "-" + target;
    const native = join(out, "native");
    await mkdir(native, { recursive: true });
    await json(join(native, "package.json"), {
      name, version, license: pkg.license, repository: pkg.repository,
      os: [process.platform], cpu: [process.arch], main: "agent-remote.zst",
    });
    await copyFile(join(dir, "agent-remote.zst"), join(native, "agent-remote.zst"));
    await json(join(out, target + ".json"), entry);
    pack(native, out);
    // A single-file installation option, even with optional dependencies disabled.
    await json(join(root, "package.json"), { ...pkg, version, os: [process.platform], cpu: [process.arch] });
    try { pack(root, out); } finally { await json(join(root, "package.json"), pkg); }
  } else if (mode === "registry") {
    const platforms = {};
    const optionalDependencies = {};
    const files = await readdir(inputs);
    for (const key of supported) {
      const name = pkg.name + "-" + key;
      if (!files.includes(name + "-" + version + ".tgz")) throw Error("Missing " + name);
      const entry = JSON.parse(await readFile(join(inputs, key + ".json"), "utf8"));
      platforms[key] = { ...entry, package: name };
      optionalDependencies[name] = version;
    }
    const stage = join(out, "plugin");
    await mkdir(stage, { recursive: true });
    for (const f of pkg.files) await cp(join(root, f), join(stage, f), { recursive: true });
    const native = join(stage, "dist/native");
    await mkdir(native, { recursive: true });
    if ((await readdir(native)).length) throw Error("Build a clean plugin before registry packaging");
    await json(join(native, "manifest.json"), { version, platforms });
    await json(join(stage, "package.json"), { ...pkg, version, optionalDependencies });
    pack(stage, out);
  } else throw Error("Unknown packaging mode");
}
