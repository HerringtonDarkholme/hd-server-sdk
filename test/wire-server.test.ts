import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runtime } from "./helpers/host.ts";
import { createApplication } from "../adapters/application.ts";
import { createFetchHandler } from "../adapters/fetch.ts";
import { createVercelNodeHandler } from "../adapters/vercel-node.ts";
import { createServer } from "node:http";
import { once } from "node:events";

let directory, module;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "hd-sdk-wire-"));
  const app = join(directory, "app");
  await cp(new URL("./fixtures/wire-server/", import.meta.url), app, {
    recursive: true,
    filter: (path) => !path.endsWith("/build"),
  });
  execFileSync(process.env.HD_SDK_TEST_HD ?? "hd", ["build", "--engine", "node"], {
    cwd: app,
    env: { ...process.env, HD_CACHE: join(directory, "cache") },
    stdio: "pipe",
    timeout: 30000,
  });
  module = new WebAssembly.Module(await readFile(join(app, "build/debug/wire_server_probe.wasm")));
});
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5 });
});
const request = (path, body = new Uint8Array()) => ({
  method: { tag: "Post", fields: {} },
  url: "https://wire.test" + path,
  headers: [],
  body,
  redirects: 0,
});
function application(hostRuntime = runtime) {
  return createApplication({
    module,
    runtime: hostRuntime,
    grants: { HttpServer: true, Clock: true, Console: true },
    sink: { out() {}, err() {} },
  });
}

test("std streams upload bytes past the negotiated buffer and reports buffered TooLarge", async () => {
  const app = application();
  try {
    const input = new Uint8Array([0, 255, 128, 65, 66]);
    const upload = await app.dispatch(request("/upload", input));
    assert.equal(upload.response.status, 200);
    assert.deepEqual(upload.response.body, input);
    const limited = await app.dispatch(request("/limit", input));
    assert.equal(limited.response.status, 413);
    const small = await app.dispatch(request("/limit", input.slice(0, 2)));
    assert.equal(small.response.status, 200);
    assert.deepEqual(small.response.body, input.slice(0, 2));
  } finally {
    app.stop();
  }
});

test("std response pipes cross WireServer writes and retain the lowered admission limit", async () => {
  const app = application();
  try {
    app.start();
    const first = app.dispatch(request("/stream"));
    const second = app.dispatch(request("/stream"));
    const busy = await app.dispatch(request("/stream"));
    assert.equal(busy.response.status, 503);
    assert.deepEqual(busy.response.headers, [["Retry-After", "1"]]);
    for (const answer of await Promise.all([first, second])) {
      assert.equal(answer.response.status, 200);
      assert.equal(new TextDecoder().decode(answer.response.body), "firstsecond");
      assert.equal(answer.abandoned, false);
    }
    assert.equal(app.active(), 0);
  } finally {
    app.stop();
  }
});

test("a failed std response pipe is a network error and does not poison later requests", async () => {
  const hostRuntime = {
    ...runtime,
    createCoreHost(sink, env, layer) {
      return runtime.createCoreHost(sink, env, {
        ...layer,
        providers(context) {
          const platform = layer.providers(context),
            server = platform.traits["hd:HttpServer"];
          const respond = server.respond,
            write = server.write;
          const sleep = server["Clock.sleep"],
            now = server["Clock.monotonic"];
          const failed = new Set(),
            blocked = new Set(),
            ticks = new Map();
          server.respond = (id, head, more) => {
            if (head.status === 209 && more) failed.add(id.sequence);
            return respond(id, head, more);
          };
          server.write = (id, chunk) => {
            if (!failed.has(id.sequence)) return write(id, chunk);
            blocked.add(server.clock(id));
            return runtime.pendingOperation(
              () => false,
              () => undefined,
            );
          };
          // An Instant crosses as { seconds, nanos }; a Duration as i64 nanoseconds.
          server["Clock.monotonic"] = (id) => {
            const at = now(id),
              total = at.seconds * 1_000_000_000n + BigInt(at.nanos) + (ticks.get(id) ?? 0n);
            return { seconds: total / 1_000_000_000n, nanos: Number(total % 1_000_000_000n) };
          };
          server["Clock.sleep"] = (id, duration) => {
            if (!blocked.has(id) || duration !== 20_000_000_000n) return sleep(id, duration);
            const wait = sleep(id, 0n);
            return runtime.pendingOperation(
              wait.poll,
              () => {
                const result = wait.done();
                ticks.set(id, (ticks.get(id) ?? 0n) + duration);
                return result;
              },
              wait.abort,
              wait.finish,
              wait.subscribe,
            );
          };
          return platform;
        },
      });
    },
  };
  const app = application(hostRuntime);
  const fetcher = createFetchHandler(app);
  const native = createServer(createVercelNodeHandler(fetcher));
  native.listen(0, "127.0.0.1");
  await once(native, "listening");
  try {
    const result = await fetcher.fetch(new Request("https://wire.test/failed-stream"));
    assert.equal(result.type, "error");
    const address = `http://127.0.0.1:${native.address().port}`;
    await assert.rejects(fetch(address + "/failed-stream", { signal: AbortSignal.timeout(10000) }));
    const healthy = await fetch(address + "/stream", { signal: AbortSignal.timeout(10000) });
    assert.equal(healthy.status, 200);
    assert.equal(await healthy.text(), "firstsecond");
    assert.equal(app.active(), 0);
  } finally {
    app.stop();
    native.closeAllConnections();
    await new Promise((resolve) => native.close(resolve));
  }
});

// Pause actual accept delivery without a wall-clock wait. In held mode the
// inner poll has selected a lease, but done has not handed it to std yet.
function pausedAccept(held = false) {
  let released = false;
  const wake = new Set(),
    delivered = [];
  const wrapped = {
    ...runtime,
    createCoreHost(sink, env, layer) {
      return runtime.createCoreHost(sink, env, {
        ...layer,
        providers(context) {
          const platform = layer.providers(context),
            server = platform.traits["hd:HttpServer"];
          const accept = server.accept;
          server.accept = () => {
            let inner = held ? accept() : null;
            return runtime.pendingOperation(
              () => {
                if (!inner && released) inner = accept();
                return inner ? inner.poll() && released : false;
              },
              () => {
                const result = inner.done();
                if (result.ok && result.value) delivered.push(result.value.request.body[0]);
                return result;
              },
              () => inner?.abort?.(),
              () => inner?.finish?.(),
              (notify) => {
                wake.add(notify);
                const unsubscribe = inner?.subscribe?.(notify);
                return () => {
                  wake.delete(notify);
                  unsubscribe?.();
                };
              },
            );
          };
          return platform;
        },
      });
    },
  };
  return {
    runtime: wrapped,
    delivered,
    release() {
      released = true;
      for (const notify of wake) notify();
    },
  };
}

test(
  "requests below concurrency park before accept and are delivered FIFO",
  { timeout: 10000 },
  async () => {
    const gate = pausedAccept(),
      app = application(gate.runtime);
    try {
      app.start();
      const first = app.dispatch(request("/upload", new Uint8Array([1])));
      const second = app.dispatch(request("/upload", new Uint8Array([2])));
      const full = await app.dispatch(request("/upload"));
      assert.equal(full.response.status, 503);
      assert.equal(app.active(), 2);
      gate.release();
      app.start();
      const results = await Promise.all([first, second]);
      assert.deepEqual(
        results.map((r) => [...r.response.body]),
        [[1], [2]],
      );
      assert.deepEqual(gate.delivered, [1, 2]);
      assert.ok(results.every((r) => r.response.status === 200));
      assert.equal(app.active(), 0);
    } finally {
      gate.release();
      app.stop();
    }
  },
);

for (const held of [false, true]) {
  test(
    `stop answers a ${held ? "polled but undelivered" : "queued"} request with 503`,
    { timeout: 10000 },
    async () => {
      const gate = pausedAccept(held),
        app = application(gate.runtime);
      try {
        app.start();
        const result = app.dispatch(request("/upload", new Uint8Array([1])));
        assert.equal(app.active(), 1);
        app.stop();
        gate.release();
        app.start();
        const answer = await result;
        assert.equal(answer.response.status, 503);
        assert.deepEqual(answer.response.headers, [["Retry-After", "1"]]);
        assert.equal(app.active(), 0);
      } finally {
        gate.release();
        app.stop();
      }
    },
  );
}
