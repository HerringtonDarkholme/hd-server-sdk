import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export const repository = fileURLToPath(new URL("../../", import.meta.url));
export const hd = process.env.HD_SDK_TEST_HD ?? resolve(repository, "target/debug/hd");
export function environment(cache) {
  const env = { PATH: process.env.PATH, HD_CACHE: cache };
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
  }
  return env;
}
export function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "hd-sdk-deployment-"));
  const installation = join(directory, "installed"),
    sdk = join(installation, "sdk"),
    app = join(installation, "app");
  const filter = (path) =>
    !["build", "cloudflare", ".vercel", "node_modules", ".git", "target"].includes(basename(path));
  cpSync(repository, sdk, { recursive: true, filter });
  cpSync(join(repository, "examples/server-api"), app, { recursive: true, filter });
  const manifest = join(app, "hd.toml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"../.."', '"../sdk"'));
  const cache = join(directory, "cache");
  const run = (args, cwd = app) =>
    execFileSync(hd, args, { cwd, env: environment(cache), stdio: "pipe", timeout: 30000 });
  run(["build", "--engine", "node"]);
  const build = join(app, "build/debug"),
    wasmPath = join(build, "server_api.wasm");
  return {
    directory,
    installation,
    app,
    sdk,
    cache,
    run,
    manifest,
    wasmPath,
    wasm: readFileSync(wasmPath),
  };
}
