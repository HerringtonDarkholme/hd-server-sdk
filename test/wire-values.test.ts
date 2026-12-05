import assert from "node:assert/strict";
import { test } from "node:test";
import { builtin } from "../adapters/wire-server.ts";

test("Wire DTO conversion visits each node once without an input-controlled stack", () => {
  for (const depth of [2000, 20000]) {
    let value = { tag: "Other", fields: { message: "end" } },
      reads = 0;
    for (let i = 0; i < depth; i++) {
      const next = value;
      value = Object.defineProperty({}, "next", {
        enumerable: true,
        get() {
          reads++;
          return next;
        },
      });
    }
    let out = builtin(value);
    assert.equal(reads, depth);
    for (let i = 0; i < depth; i++) out = out.next;
    assert.deepEqual(out, { tag: "Other", message: "end" });
  }
});

test("Wire DTO conversion counts shared work at width 1000 and depth 20", () => {
  for (const width of [100, 1000]) {
    let value = { tag: "Other", fields: { message: "end" } },
      reads = 0;
    for (let depth = 0; depth < 20; depth++) {
      const next = value,
        node = {};
      for (let i = 0; i < width; i++) {
        Object.defineProperty(node, "part" + i, {
          enumerable: true,
          get() {
            reads++;
            return next;
          },
        });
      }
      value = node;
    }
    let out = builtin(value);
    assert.equal(reads, width * 20);
    for (let i = 0; i < 20; i++) out = out.part0;
    assert.deepEqual(out, { tag: "Other", message: "end" });
  }
});

test("Wire DTO conversion retains byte payloads, shared nodes, cycles and data keys", () => {
  const bytes = new Uint8Array([0, 255]),
    shared = { tag: "Other", fields: { bytes } };
  const input = { left: shared, right: shared, sparse: new Array(3) };
  input.self = input;
  Object.defineProperty(input, "__proto__", { value: shared, enumerable: true });
  const out = builtin(input);
  assert.notEqual(out, input);
  assert.equal(out.left, out.right);
  assert.equal(out.left.bytes, bytes);
  assert.equal(out.self, out);
  assert.equal(out.sparse.length, 3);
  assert.deepEqual(Object.keys(out.sparse), []);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(out, "__proto__").value, out.left);
});
