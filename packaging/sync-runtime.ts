// Repository maintenance only. Installed deploy tasks consume the snapshot.
import { readFile, mkdir, open, rename, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readTypeScriptJavaScript } from "./typescript-emission.ts";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { digest, graphFingerprint, runtimeSources } from "./runtime-model.ts";

if (!process.argv[2]) throw new Error("usage: sync-runtime.ts HD-LANG-CHECKOUT");
const root = pathToFileURL(resolve(process.argv[2]) + "/");
const target = new URL("../runtime/runtime-sources.json", import.meta.url);
const sources = {};
// cost: one read and type erasure per explicitly maintained runtime source.
// Installed deployment never consults the compiler checkout.
for (const [name, source] of Object.entries(runtimeSources)) {
  sources[name] = source.endsWith(".ts")
    ? String(await readTypeScriptJavaScript(new URL(source, root), source))
    : await readFile(new URL(source, root), "utf8");
}
const files = {};
for (const [name, text] of Object.entries(sources)) {
  files[name] = { source: text, sha256: digest(text) };
}
const schema = await readFile(new URL("crates/hd_host_abi/src/schema.rs", root), "utf8");
const version = schema.match(/^pub const VERSION: u32 = (\d+);$/m);
if (!version) {
  throw new Error("cannot find the package-host ABI version");
}
const baseRevision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: fileURLToPath(root),
  encoding: "utf8",
  timeout: 10000,
}).trim();
const packageHostABI = Number(version[1]);
const snapshot = {
  format: 1,
  baseRevision,
  packageHostABI,
  fingerprint: graphFingerprint(sources, packageHostABI, baseRevision),
  files,
};
await mkdir(new URL("../runtime/", import.meta.url), { recursive: true });
const temporary = new URL(`runtime-sources.${process.pid}.tmp`, target);
const handle = await open(temporary, "wx");
try {
  await handle.writeFile(JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  await handle.close();
  await rename(temporary, target);
} finally {
  await handle.close();
  await rm(temporary, { force: true });
}
console.log(`SDK portable runtime: ${Object.keys(files).length} files, ${snapshot.fingerprint}`);
