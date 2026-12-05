import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const hd = process.env.HD_SDK_TEST_HD ?? "hd";

async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

for (const engine of ["node", "wasmtime"]) {
  test(`the std server serves JSON and concurrent requests on ${engine}`, { timeout: 45000 }, async () => {
    const cache = await mkdtemp(join(tmpdir(), "hd-sdk-local-"));
    const port = await freePort();
    const child = spawn(hd, ["run", "--engine", engine, "--time-limit", "30s"], {
      cwd: join(root, "examples/server-api"),
      env: { ...process.env, HD_CACHE: cache, HD_SERVER_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => stdout += text);
    child.stderr.setEncoding("utf8").on("data", (text) => stderr += text);
    const deadline = AbortSignal.timeout(25000);
    const request = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", body, signal: deadline,
      headers: { "content-type": "application/json", connection: "close" },
    });
    try {
      // The built-in listener does not emit SDK-private lifecycle logs.
      // Probe invalid JSON: readiness checks never change the shared counter.
      for (;;) {
        assert.equal(child.exitCode, null, `server ended: ${stderr}`);
        try {
          const ready = await request("/", "{");
          assert.equal(ready.status, 400);
          await ready.text();
          break;
        } catch (error) {
          if (error.cause?.code !== "ECONNREFUSED") throw error;
          await delay(50, undefined, { signal: deadline });
        }
      }
      for (const [index, message] of ["one", "two", "🦉 three"].entries()) {
        const response = await request("/", JSON.stringify({ message }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { count: index + 1, message });
      }
      const slow = await Promise.all([0, 1, 2].map(async (index) => {
        const response = await request("/slow", JSON.stringify({ message: `slow ${index}` }));
        assert.equal(response.status, 200);
        return response.json();
      }));
      assert.deepEqual(slow.map((reply) => reply.count).sort(), [4, 5, 6]);
      child.kill("SIGTERM");
      const [code, signal] = await closed;
      assert.equal(code, 0, stderr);
      assert.equal(signal, null);
      assert.equal(stderr, "");
      assert.equal(stdout, "total 6\n");
    } catch (error) {
      console.error({ engine, stdout, stderr });
      throw error;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGINT");
        await closed;
      }
      await rm(cache, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}
