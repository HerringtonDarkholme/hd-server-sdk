import assert from "node:assert/strict";
import { test } from "node:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("changing Fetch policy also changes WireServer caps and early admission", {
  timeout: 10000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hd-sdk-limits-"));
  try {
    await cp(new URL("../adapters/", import.meta.url), directory, { recursive: true });
    const path = join(directory, "fetch.ts");
    let source = await readFile(path, "utf8");
    const policy = {
      ACTIVE_LIMIT: 11,
      BODY_LIMIT: 2097168,
      HEADER_LIMIT: 65552,
      DEADLINE_MS: 30000,
    };
    for (const [name, value] of Object.entries(policy)) {
      const definition = new RegExp(`(const ${name} = )[^;]+;`, "g");
      assert.equal([...source.matchAll(definition)].length, 1);
      source = source.replace(definition, `$1${value};`);
    }
    await writeFile(path, source);
    const load = (name) => import(pathToFileURL(join(directory, name)).href);
    const { createWireServer } = await load("wire-server.ts");
    const lease = {};
    const wire = createWireServer({
      runtime: {},
      lookup: () => lease,
      grant: { allows: () => true },
    });
    const requested = {
      concurrency: 100,
      body: 1e7,
      headers: 1e6,
      deadline: { nanos: 100_000_000_000n },
    };
    assert.deepEqual(wire.provider.start(requested), {
      ok: true,
      value: { concurrency: 11, body: 2097168, headers: 65552, deadline: { nanos: 30_000_000_000n } },
    });
    const lower = { concurrency: 2, body: 3, headers: 4, deadline: { nanos: 5n } };
    assert.deepEqual(wire.provider.start(lower), { ok: true, value: lower });
    wire.provider.respond({}, { body: new Uint8Array(policy.BODY_LIMIT), headers: [] }, true);
    assert.equal(lease.oversized, false);
    wire.provider.write({}, new Uint8Array([1]));
    assert.equal(lease.oversized, true);
    assert.equal(lease.responseSize, policy.BODY_LIMIT + 1);
    assert.deepEqual(lease.responseChunks, []);

    const { createApplication } = await load("application.ts");
    // Park an empty guest before it negotiates a WireServer limit. This
    // exercises admission's fallback without clocks or unresolved host I/O.
    const app = createApplication({
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      grants: { HttpServer: true },
      runtime: {
        pendingOperation() {},
        createCoreHost: () => ({
          imports: {},
          createDriver: () => ({ step: () => ({ status: -1, wakes: 0 }) }),
          close() {},
        }),
      },
    });
    const requests = [];
    try {
      for (let i = 0; i < policy.ACTIVE_LIMIT; i++) requests.push(app.dispatch({}));
      assert.equal(app.active(), policy.ACTIVE_LIMIT);
      assert.equal((await app.dispatch({})).response.status, 503);
    } finally {
      app.stop();
      await Promise.all(requests);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
