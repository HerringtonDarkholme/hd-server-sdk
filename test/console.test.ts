import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { createWireServer } from "../adapters/wire-server.ts";
import { createRequestConsole } from "../adapters/console.ts";
import { createLeaseDispatcher } from "../adapters/dispatcher.ts";

test("Console captures immutable identity and delivers in its owner after another poll", async () => {
  const owner = new AsyncLocalStorage();
  const dispatcher = createLeaseDispatcher({ drive() {} });
  const lease = dispatcher.open("A"),
    records = [],
    id = { generation: 91n, sequence: 42n };
  const console = createRequestConsole(lease, {
    id,
    policy: { allows: () => true },
    write(record) {
      records.push([owner.getStore(), record]);
    },
  });
  id.sequence = 999n;
  owner.run("B's guest turn", () => {
    assert.equal(console.write_sync("first\n").ok, true);
    assert.equal(console.write_error_sync("λ\n").ok, true);
  });
  assert.deepEqual(records, [], "capture itself performs no native logging effect");
  lease.cancel("Disconnected");
  assert.equal(console.write_sync("cleanup\n").ok, true);
  lease.finish(false);
  await owner.run("A", () => lease.run());
  assert.deepEqual(
    records.map(([at, record]) => [at, record.lease, record.stream, record.text]),
    [
      ["A", { generation: "91", sequence: "42" }, "out", "first\n"],
      ["A", { generation: "91", sequence: "42" }, "err", "λ\n"],
      ["A", { generation: "91", sequence: "42" }, "out", "cleanup\n"],
    ],
  );
  assert.ok(records.every(([, record]) => record.version === 1 && Object.isFrozen(record)));
  assert.ok(records.every(([, record]) => Object.isFrozen(record.lease)));
  assert.throws(() => console.write_sync("late"), /expired request lease/);
  assert.throws(() => console.write_error_sync("late"), /expired request lease/);
  assert.equal(dispatcher.active(), 0);
});

test("denied Console captures no record and returns each stream's NotGranted", async () => {
  const dispatcher = createLeaseDispatcher({ drive() {} });
  const lease = dispatcher.open("denied"),
    records = [];
  const console = createRequestConsole(lease, {
    policy: { allows: () => false },
    write: (record) => records.push(record),
  });
  for (const [method, stream] of [
    ["write_sync", "Stdout"],
    ["write_error_sync", "Stderr"],
  ]) {
    assert.deepEqual(console[method]("private"), {
      ok: false,
      error: { tag: "NotGranted", fields: { stream: { tag: stream, fields: {} } } },
    });
  }
  lease.finish(false);
  await lease.run();
  assert.deepEqual(records, []);
});

test("a throwing log observer does not prevent later delivery or lease completion", async () => {
  const dispatcher = createLeaseDispatcher({ drive() {} });
  const lease = dispatcher.open("observer"),
    delivered = [];
  const console = createRequestConsole(lease, {
    policy: { allows: () => true },
    write(record) {
      delivered.push(record.text);
      if (record.stream === "err") {
        throw new Error("observer failed");
      }
    },
  });
  assert.throws(() => lease.effect(null), /must be a function/);
  assert.throws(() => console.write_sync({ secret: "not text" }), /needs text/);
  console.write_error_sync("first");
  console.write_sync("second");
  lease.finish(true);
  assert.equal((await lease.run()).abandoned, true);
  assert.deepEqual(delivered, ["first", "second"]);
});

test("raw Console records own invalid UTF-8 bytes and retain the lossy text", async () => {
  const dispatcher = createLeaseDispatcher({ drive() {} });
  const lease = dispatcher.open("bytes"),
    records = [];
  const console = createRequestConsole(lease, {
    policy: { allows: () => true },
    write: (record) => records.push(record),
  });
  const input = new Uint8Array([0, 255, 195, 40]);
  console.write_bytes(input);
  console.write_error_bytes(input);
  input.fill(65);
  lease.finish(false);
  await lease.run();
  for (const record of records) {
    assert.equal(record.version, 1);
    assert.ok(record.bytes instanceof Uint8Array);
    assert.deepEqual(record.bytes, new Uint8Array([0, 255, 195, 40]));
    assert.equal(record.text, new TextDecoder().decode(new Uint8Array([0, 255, 195, 40])));
  }
  assert.notEqual(records[0].bytes, records[1].bytes);
});

test("request byte-writer flush joins queued logging in the lease owner", async () => {
  const owner = new AsyncLocalStorage(),
    records = [];
  const dispatcher = createLeaseDispatcher({ drive() {} });
  const lease = { ...dispatcher.open("flush") };
  const wire = createWireServer({
    runtime: {
      createRequestConsole,
      pendingOperation: (poll, done, abort, finish, subscribe) => ({
        poll,
        done,
        abort,
        finish,
        subscribe,
      }),
    },
    lookup: () => lease,
    grant: { allows: () => true },
    log: (record) => records.push({ owner: owner.getStore(), record }),
  });
  const console = wire.console({});
  const handle = wire.provider.console(lease.id);
  const writer = wire.provider["Console.stdout"](handle);
  console["Write.write"](writer, new Uint8Array([255, 0]));
  const flushed = console["Write.flush"](writer);
  assert.equal(flushed.poll(), false);
  assert.equal(records.length, 0);
  const running = owner.run("request owner", () => lease.run());
  assert.equal(flushed.poll(), true);
  assert.equal(records.length, 1);
  assert.equal(records[0].owner, "request owner");
  assert.deepEqual(records[0].record.bytes, new Uint8Array([255, 0]));
  assert.deepEqual(flushed.done(), { ok: true, value: undefined });
  flushed.finish();
  lease.finish(false);
  await running;
  assert.equal(dispatcher.active(), 0);
});
