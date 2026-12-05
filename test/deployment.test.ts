import assert from "node:assert/strict";
import { test, after } from "node:test";
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  renameSync,
  mkdirSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, environment, repository } from "./helpers/deployment-fixture.ts";
import { encode, withContract, withImportModule } from "./helpers/deployment-contract.ts";

const compiled = fixture();
after(() => rm(compiled.directory, { recursive: true, force: true }));
const { app, wasmPath, wasm, manifest, run } = compiled;
const bindingsPath = join(app, "build/debug/untrusted.host.mjs");
const originalManifest = readFileSync(manifest, "utf8").replaceAll("\r\n", "\n");
const output = join(app, "cloudflare"),
  selector = join(output, "wrangler.json");
const marker = join(compiled.directory, "UNTRUSTED-JAVASCRIPT-EXECUTED");
const malicious = () =>
  `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'untrusted companion body'); throw Error('must not execute');\n`;
const selected = () => JSON.parse(readFileSync(selector, "utf8"));
const base = () => dirname(join(output, selected().main));
function ordinaryTask(ok = true, cwd = app) {
  if (ok) {
    run(["run", "deploy-cloudflare", "--engine", "node"], cwd);
  } else {
    assert.throws(
      () => run(["run", "deploy-cloudflare", "--engine", "node"], cwd),
      (error) => {
        assert.match(error.stderr.toString(), /deployment|policy|schema|bindings|companion/i);
        return true;
      },
    );
  }
  assert.equal(existsSync(marker), false, "artifact JavaScript must never execute");
}
async function changed(operation, unchanged = true) {
  const before = existsSync(selector) ? readFileSync(selector) : null;
  try {
    await operation();
  } finally {
    writeFileSync(wasmPath, wasm);
    writeFileSync(manifest, originalManifest);
  }
  if (before && unchanged) {
    assert.deepEqual(readFileSync(selector), before, "refusal must preserve the active deployment");
  }
}

test("ordinary build and deploy task publishes complete output from a nested package directory", () => {
  writeFileSync(bindingsPath, malicious());
  try {
    ordinaryTask(true, join(app, "src"));
  } finally {
  }
  const config = selected();
  assert.equal(config.name, "server-api");
  assert.equal(config.compatibility_date, "2026-10-23");
  assert.match(config.main, /^generations\/[a-f0-9]{64}\/entry\.js$/);
  const directory = base(),
    receipt = JSON.parse(readFileSync(join(directory, "deployment.json"), "utf8"));
  for (const name of [
    "entry.js",
    "app.wasm",
    "grants.json",
    "sdk/application.js",
    "sdk/wire-server.js",
    "runtime/core.js",
    "runtime/package-providers.js",
  ]) {
    assert.ok(existsSync(join(directory, name)), name);
  }
  for (const name of ["runtimeFingerprint", "wasmSha256"]) {
    assert.match(receipt[name], /^[0-9a-f]{64}$/);
  }
  assert.equal(existsSync(join(directory, "bindings.js")), false);
  assert.ok(!existsSync(join(app, "build/debug/server_api.host.json")));
  assert.ok(!readdirSync(directory).some((name) => name.endsWith(".hd")));
});

test(
  "emitted std runtime runs the retained application through stop",
  { timeout: 10000 },
  async () => {
    const directory = base();
    const runtime = await import(pathToFileURL(join(directory, "runtime/core.js")).href);
    const { createApplication } = await import(
      pathToFileURL(join(directory, "sdk/application.js")).href
    );
    const out = [],
      err = [],
      counts = [];
    let stopped;
    const completion = new Promise((resolve) => {
      stopped = resolve;
    });
    const application = createApplication({
      module: new WebAssembly.Module(readFileSync(join(directory, "app.wasm"))),
      runtime,
      grants: JSON.parse(readFileSync(join(directory, "grants.json"), "utf8")),
      sink: { out: (text) => out.push(text), err: (text) => err.push(text) },
      onStopped: stopped,
    });
    try {
      for (const message of ["one", "two", "three"]) {
        const result = await application.dispatch({
          method: { tag: "Post", fields: {} },
          url: "https://installed.test/slow",
          headers: [],
          redirects: 10,
          body: new TextEncoder().encode(JSON.stringify({ message })),
        });
        assert.equal(result.response.status, 200);
        const reply = JSON.parse(new TextDecoder().decode(result.response.body));
        assert.equal(reply.message, message);
        counts.push(reply.count);
      }
      application.stop();
      await completion;
      assert.deepEqual(counts, [1, 2, 3]);
      assert.deepEqual(err, []);
      assert.equal(out.join(""), "total 3\n");
      await assert.rejects(application.dispatch({}), /admission is closed/);
    } finally {
      application.fail(new Error("test ended"));
    }
  },
);

test("production denial wins over development allowance at deploy time", () =>
  changed(() => {
    writeFileSync(
      manifest,
      originalManifest
        .replace("HttpServer = true", "HttpServer = false")
        .replace("[dev-capabilities]\n", "[dev-capabilities]\nHttpServer = true\n"),
    );
    ordinaryTask(false);
  }));

test("development denial does not replace explicit production allowance", () =>
  changed(() => {
    writeFileSync(
      manifest,
      originalManifest.replace("[dev-capabilities]\n", "[dev-capabilities]\nHttpServer = false\n"),
    );
    // Invoke the ordinary task: its deployment capability is still development consent.
    ordinaryTask();
    const grants = JSON.parse(readFileSync(join(base(), "grants.json"), "utf8"));
    assert.equal(grants.HttpServer, true);
    assert.equal(Object.hasOwn(grants, "dep.server_sdk.deployment.Deployment"), false);
  }, false));

for (const kind of ["empty", "foreign SDK", "malformed"]) {
  test(`retired package-host contract is refused: ${kind}`, () =>
    changed(() => {
      const root = {
        identity: { package: "foreign", version: "1", trait_path: "server.HttpServer" },
        module: "hd:pkg:foreign",
        selectors: ["dep.alias.server.HttpServer"],
        handle: false,
        methods: [],
      };
      const bytes =
        kind === "malformed" ? new Uint8Array([255]) : encode(kind === "empty" ? [] : [root]);
      writeFileSync(wasmPath, withContract(wasm, bytes));
      ordinaryTask(false);
    }));
}

test("an old SDK selector cannot grant the built-in server", () =>
  changed(() => {
    writeFileSync(
      manifest,
      originalManifest.replace("HttpServer = true", '\"dep.server_sdk.server.HttpServer\" = true'),
    );
    ordinaryTask(false);
  }));

test("unknown physical builtin import is rejected before publication", () =>
  changed(() => {
    const bytes = Buffer.from(wasm),
      at = bytes.indexOf(Buffer.from("accept.finish"));
    assert.ok(at >= 0);
    Buffer.from("xccept.finish").copy(bytes, at);
    new WebAssembly.Module(bytes);
    writeFileSync(wasmPath, bytes);
    ordinaryTask(false);
  }));

for (const kind of ["unsupported builtin", "denied Clock", "denied Random"]) {
  test(`deployment preflight refuses ${kind} before publishing`, () =>
    changed(() => {
      let target = "hd:Clock";
      if (kind === "unsupported builtin") {
        target = "hd:Store";
      } else if (kind === "denied Random") {
        target = "hd:Random";
      }
      writeFileSync(wasmPath, withImportModule(wasm, "hd:Clock", target));
      if (kind === "denied Clock") {
        writeFileSync(manifest, originalManifest.replace("Clock = true", "Clock = false"));
      }
      if (kind === "denied Random") {
        writeFileSync(
          manifest,
          originalManifest.replace("Clock = true", "Clock = true\nRandom = false"),
        );
      }
      ordinaryTask(false);
    }));
}

test(
  "installed packaging survives relocation with no source, compiler cache or checkout graph",
  { timeout: 10000 },
  async () => {
    const moved = join(compiled.directory, "relocated");
    renameSync(compiled.installation, moved);
    // Source trees are kept outside the installed distribution used by this child.
    for (const [path, name] of [
      ["app/src", "app-source"],
      ["app/tasks", "app-tasks"],
      ["sdk/src", "sdk-source"],
      ["sdk/providers", "sdk-providers"],
    ]) {
      renameSync(join(moved, path), join(compiled.directory, name));
    }
    renameSync(compiled.cache, join(compiled.directory, "old-compiler-cache"));
    const cwd = join(compiled.directory, "unrelated/nested");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(compiled.directory, "unrelated/hd.toml"), "[capabilities]\nClock=false\n");
    const script = join(compiled.directory, "isolated-package.mjs");
    const url = (path) => JSON.stringify(pathToFileURL(join(moved, path)).href);
    writeFileSync(
      script,
      `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const forbidden = ${JSON.stringify([join(repository, "host"), join(repository, "lib"), join(repository, "crates"), compiled.cache, join(compiled.directory, "old-compiler-cache")])};
const lookups = [];
function guard(path) {
  const text = resolve(path instanceof URL ? fileURLToPath(path) : String(path));
  if (text.endsWith(".hd") || forbidden.some((base) => text === base || text.startsWith(base + sep))) {
    lookups.push(text);
    throw Error("deployment attempted a compiler/source lookup");
  }
}
for (const [api, names] of [[fs, ["readFileSync", "statSync", "lstatSync", "accessSync", "existsSync", "readdirSync", "openSync"]], [promises, ["readFile", "stat", "lstat", "access", "readdir", "open"]]])
  for (const name of names) {
    const original = api[name];
    api[name] = function(path, ...args) { guard(path); return original.call(api, path, ...args); };
  }
syncBuiltinESMExports();
const { packageCloudflare } = await import(${url("sdk/packaging/cloudflare.ts")});
const options = ${JSON.stringify({ rootDirectory: join(moved, "app"), wasmPath: join(moved, "app/build/debug/server_api.wasm"), outputDirectory: join(moved, "app/relocated-cloudflare"), name: "relocated", compatibilityDate: "2026-10-23" })};
for (const patch of [{name:"Uppercase"},{name:""},{name:"x".repeat(64)},{compatibilityDate:"2026-02-30"},{outputDirectory:options.rootDirectory}])
  await assert.rejects(packageCloudflare({...options,...patch}));
const receipt = await packageCloudflare(options);
const config = JSON.parse(await readFile(options.outputDirectory + "/wrangler.json", "utf8"));
assert.equal(config.name,"relocated");
assert.ok((await readFile(options.outputDirectory + "/" + config.main,"utf8")).includes("createApplication"));
assert.equal((await packageCloudflare(options)).generation,receipt.generation);
assert.deepEqual(lookups,[]);
console.log("relocated installed SDK passed");
`,
    );
    assert.equal(
      execFileSync(process.execPath, [script], {
        cwd,
        env: environment(join(compiled.directory, "empty-cache")),
        encoding: "utf8",
        timeout: 10000,
      }).trim(),
      "relocated installed SDK passed",
    );
  },
);
