import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2]);
const read = file => readFileSync(resolve(root, file), "utf8");
const pkg = JSON.parse(read("package.json"));
assert.equal(pkg.name, "dsh-agent-share");
assert.equal(pkg.main, pkg.exports["."]);
assert.match(read(pkg.dsh.bundle.patch), /name: 'dsh-agent-share'/);
assert.match(read(pkg.exports["./client"]), /id: "dsh-agent-share"/);
for (const entry of [".", "./remote", "./typert"]) {
  const mod = await import(pathToFileURL(resolve(root, pkg.exports[entry])));
  if (entry === ".") assert.equal(typeof mod.apply, "function");
}
for (const lang of ["en", "zh"]) {
  JSON.parse(read(pkg.exports["./locale/*.json"].replace("*", lang)));
}
read(pkg.icon);
read(resolve(root, pkg.main, "../../docs/SKILL.md"));
