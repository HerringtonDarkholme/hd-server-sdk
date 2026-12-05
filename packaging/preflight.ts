import { readFile, mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readProductionGrants } from "./grants.ts";
import { readPortableRuntime } from "./portable-runtime.ts";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bad = (message) => new Error("SDK deployment: " + message);
const portable = new Set([
  "hd:rt",
  "hd:prim",
  "hd:Console",
  "hd:Clock",
  "hd:Random",
  "hd:Env",
  "hd:Http",
  "hd:HttpServer",
]);

// Only the installed SDK's checked source archive is loaded as JavaScript.
// Deployment never evaluates application JavaScript or instantiates its Wasm.
async function runtimeReader(snapshot) {
  const directory = await mkdtemp(join(tmpdir(), "hd-sdk-preflight-"));
  try {
    await mkdir(join(directory, "gen"));
    for (const [name, source] of Object.entries(snapshot.files)) {
      await writeFile(join(directory, name), source, { encoding: "utf8", flag: "wx" });
    }
    const [core, abi] = await Promise.all([
      import(pathToFileURL(join(directory, "core.js")).href),
      import(pathToFileURL(join(directory, "gen/abi.js")).href),
    ]);
    return { core, methods: abi.METHODS };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function validateModule(module, grants) {
  const exports = new Map(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]));
  if (
    !["hd.init", "hd.poll", "hd.wake"].every((name) => exports.get(name) === "function") ||
    exports.get("hd.x") !== "memory"
  ) {
    throw bad("module lacks the SDK's synchronous driver exports");
  }
  if (WebAssembly.Module.customSections(module, "hd.capabilities").length) {
    throw bad("deployed applications use built-in HttpServer, not package host contracts");
  }
  const imports = WebAssembly.Module.imports(module);
  if (!imports.some((item) => item.module === "hd:HttpServer"))
    throw bad("application must use built-in HttpServer");
  for (const item of imports) {
    if (!portable.has(item.module))
      throw bad("unsupported deployed capability module " + item.module);
    if (["hd:Clock", "hd:Random"].includes(item.module) && grants[item.module.slice(3)] === false) {
      throw bad("required primitive capability is explicitly denied: " + item.module.slice(3));
    }
  }
}

export async function deploymentInputs({ rootDirectory, wasmPath, signal }) {
  signal?.throwIfAborted();
  const grants = await readProductionGrants(rootDirectory);
  if (
    grants.HttpServer !== true &&
    !(Array.isArray(grants.HttpServer) && grants.HttpServer.length)
  ) {
    throw bad("root production policy refuses built-in HttpServer");
  }
  const [wasmInput, runtime] = await Promise.all([readFile(wasmPath), readPortableRuntime()]);
  const wasm = Uint8Array.from(wasmInput);
  let module;
  try {
    module = new WebAssembly.Module(wasm);
  } catch {
    throw bad("input is not a valid Wasm module");
  }
  validateModule(module, grants);
  const { core, methods } = await runtimeReader(runtime);
  const refuse = () => {
    throw bad("preflight must not invoke an application provider");
  };
  const host = core.createCoreHost(
    { out() {}, err() {} },
    { module, grants },
    {
      providers: () => ({
        traits: {
          "hd:HttpServer": Object.fromEntries(
            Object.keys(methods["hd:HttpServer"]).map((name) => [name, refuse]),
          ),
          "hd:Http": { send: refuse },
          "hd:Env": { get: () => null, names: () => [], vars: () => [] },
        },
      }),
    },
  );
  try {
    // cost: one visit per physical import; no guest code or provider executes.
    for (const item of WebAssembly.Module.imports(module)) {
      const namespace = host.imports[item.module];
      if (
        item.kind !== "function" ||
        !namespace ||
        !Object.hasOwn(namespace, item.name) ||
        typeof namespace[item.name] !== "function"
      ) {
        throw bad("unsupported deployed import member " + item.module + "." + item.name);
      }
    }
  } finally {
    host.close();
  }
  signal?.throwIfAborted();
  return { grants, wasm, runtime, wasmSha256: sha256(wasm) };
}
