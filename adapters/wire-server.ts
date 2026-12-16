import { ACTIVE_LIMIT, BODY_LIMIT, HEADER_LIMIT, DEADLINE_MS } from "./fetch.ts";

// std owns serving and cancellation. This maps its WireServer calls onto
// the existing lease dispatcher; native effects remain in each lease owner.
const ok = (value) => ({ ok: true, value });
const other = (message) => ({ ok: false, error: { tag: "Other", message } });
const bytes = (chunks, size) => {
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
};
// std.time crosses the host ABI in nanoseconds: `Duration { nanos: i64 }`,
// and `Timestamp`/`Instant` as Rust's normalized Timespec `{ seconds: i64,
// nanos: u32 }`. These follow hd-lang host/time.ts, which the built-in clock
// and server use. cost: fixed-width IEEE-754/BigInt arithmetic per call.
const BILLION = 1_000_000_000n;
const MILLION = 1_000_000n;
const floatBits = new DataView(new ArrayBuffer(8));
// Scale the exact IEEE value of a millisecond reading, then floor once in
// integer arithmetic; `ms * 1e6` would round a second time.
function millisecondsNanos(value) {
  if (!Number.isFinite(value)) throw new RangeError("clock milliseconds must be finite");
  floatBits.setFloat64(0, value);
  const raw = floatBits.getBigUint64(0);
  const exponent = Number((raw >> 52n) & 2047n);
  const fraction = raw & ((1n << 52n) - 1n);
  const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n);
  const shift = exponent === 0 ? -1074 : exponent - 1075;
  const scaled = (raw >> 63n ? -mantissa : mantissa) * MILLION;
  return shift >= 0 ? scaled << BigInt(shift) : scaled >> BigInt(-shift);
}
function timePoint(total) {
  const remainder = total % BILLION;
  const seconds = total / BILLION - (remainder < 0n ? 1n : 0n);
  return { seconds, nanos: Number(remainder < 0n ? remainder + BILLION : remainder) };
}
// Host timers count whole milliseconds. Round a positive duration up, so a
// nonzero sleep never becomes a zero timeout.
const timerMilliseconds = (nanos) => Number(nanos <= 0n ? 0n : (nanos + MILLION - 1n) / MILLION);

// Package-host providers use named enum fields; built-in codecs use flat fields.
// Follow SpiderMonkey StructuredClone.cpp: a work stack and remembered nodes,
// so metadata never consumes the JS stack.
export function builtin(value) {
  const seen = new WeakMap(),
    work = [];
  const copy = (item) => {
    if (item === null || typeof item !== "object" || item instanceof Uint8Array) return item;
    if (seen.has(item)) return seen.get(item);
    const out = Array.isArray(item) ? new Array(item.length) : {};
    seen.set(item, out);
    work.push([item, out]);
    return out;
  };
  const root = copy(value);
  // cost: visit each distinct object and enumerable entry once. Shared
  // objects/cycles use the same copied node; payload bytes stay opaque.
  while (work.length) {
    const [source, out] = work.pop();
    const fields =
      !Array.isArray(source) && typeof source.tag === "string" && source.fields
        ? { tag: source.tag, ...source.fields }
        : source;
    for (const [name, item] of Object.entries(fields)) {
      // Define a data property, retaining Object.fromEntries' __proto__ behavior.
      Object.defineProperty(out, name, {
        value: copy(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return root;
}

export function createWireServer({ runtime, lookup, accept, grant, log }) {
  const pending = new WeakSet();
  const context = {
    pending: (poll, done, abort, finish, subscribe) => {
      const value = runtime.pendingOperation(
        poll,
        () => builtin(done()),
        abort,
        finish ? () => builtin(finish()) : null,
        subscribe,
      );
      pending.add(value);
      return value;
    },
  };
  const crossed = (value) => (pending.has(value) ? value : builtin(value));
  const handles = new Map();
  const writers = new Map();
  let nextHandle = 2;
  let limits;
  const allocate = () => {
    if (nextHandle === 0xffffffff) throw new Error("server host handle namespace exhausted");
    return ++nextHandle;
  };
  const writer = (lease, stream) => {
    lease.writers ??= new Map();
    if (!lease.writers.has(stream)) {
      const id = allocate();
      lease.writers.set(stream, id);
      writers.set(id, { lease, stream });
    }
    return lease.writers.get(stream);
  };
  const handle = (id) => {
    const lease = lookup(id);
    if (!lease.handle) {
      // The standard host handle is an unsigned 32-bit word. Never alias a
      // retained handle to a new request when that namespace is exhausted.
      lease.handle = allocate();
      handles.set(lease.handle, lease);
    }
    return lease.handle;
  };
  const scoped = (id) => {
    const lease = handles.get(id >>> 0);
    if (!lease) throw new Error("expired request lease");
    lease.assertLive();
    return lease;
  };
  const client = (lease) =>
    (lease.client ??= runtime.createHttpClient(lease, {
      grant,
      isAsciiUrl: runtime.isAsciiUrl,
      writtenHost: runtime.writtenHost,
    }));
  const output = (lease) =>
    (lease.console ??= runtime.createRequestConsole(lease, {
      policy: { allows: () => grant.allows("Console") },
      write: log,
    }));
  const provider = {
    start(requested) {
      if (!grant.allows("HttpServer"))
        return { ok: false, error: { tag: "NotGranted", address: "platform" } };
      const deadline = BigInt(DEADLINE_MS) * MILLION;
      limits = {
        ...requested,
        concurrency: Math.min(requested.concurrency, ACTIVE_LIMIT),
        body: Math.min(requested.body, BODY_LIMIT),
        headers: Math.min(requested.headers, HEADER_LIMIT),
        deadline: {
          nanos: requested.deadline.nanos < deadline ? requested.deadline.nanos : deadline,
        },
      };
      return ok(limits);
    },
    accept() {
      return accept(context, (lease) => {
        const body = lease.request.body;
        lease.readAt = Math.min(body.length, limits.body);
        const left =
          limits.deadline.nanos -
          (millisecondsNanos(performance.now()) - millisecondsNanos(lease.admitted));
        return {
          id: lease.id,
          request: builtin({ ...lease.request, body: body.slice(0, lease.readAt) }),
          more: lease.readAt < body.length,
          scoped: true,
          client_address: lease.clientAddress ?? "",
          budget: { nanos: left > 0n ? left : 0n },
        };
      });
    },
    read(id, max) {
      const lease = lookup(id);
      const end = Math.min(lease.request.body.length, lease.readAt + (max >>> 0));
      const value = lease.request.body.slice(lease.readAt, end);
      lease.readAt = end;
      return ok(value);
    },
    respond(id, head, more) {
      const lease = lookup(id);
      if (lease.responseHead) throw new Error("duplicate response");
      lease.oversized = head.body.length > BODY_LIMIT;
      lease.responseHead = { ...head, headers: head.headers.map(([name, value]) => [name, value]) };
      lease.responseChunks = lease.oversized ? [] : [new Uint8Array(head.body)];
      lease.responseSize = lease.oversized ? BODY_LIMIT + 1 : head.body.length;
      lease.streaming = more;
      return ok(undefined);
    },
    write(id, chunk) {
      const lease = lookup(id);
      if (!lease.responseHead || !lease.streaming) return other("response is not streaming");
      // The Fetch profile rejects oversized responses after lease cleanup,
      // as before the migration. A transport limit is not a server failure.
      // cost: copy at most BODY_LIMIT bytes, then retain no chunks.
      if (lease.oversized || lease.responseSize + chunk.length > BODY_LIMIT) {
        lease.oversized = true;
        lease.responseSize = BODY_LIMIT + 1;
        lease.responseChunks.length = 0;
      } else {
        lease.responseChunks.push(new Uint8Array(chunk));
        lease.responseSize += chunk.length;
      }
      return ok(undefined);
    },
    cancelled: (id) => lookup(id).cancelled(context),
    client: handle,
    clock: handle,
    console: handle,
    finish(id, end) {
      const lease = lookup(id);
      try {
        lease.failed = end.tag === "Failed" && lease.streaming === true;
        if (end.tag !== "Failed" && lease.responseHead && !lease.oversized) {
          lease.respond({
            ...lease.responseHead,
            body: bytes(lease.responseChunks, lease.responseSize),
          });
        }
        lease.finish(end.tag === "Abandoned");
      } finally {
        if (lease.handle) handles.delete(lease.handle);
        for (const id of lease.writers?.values() ?? []) writers.delete(id);
        lease.release();
      }
    },
    "Clock.now": (id) => {
      scoped(id);
      return timePoint(BigInt(Date.now()) * MILLION);
    },
    "Clock.monotonic": (id) => {
      scoped(id);
      return timePoint(millisecondsNanos(performance.now()));
    },
    "Clock.sleep": (id, nanos) =>
      scoped(id).operation(context, (resolve) => {
        const due = performance.now() + timerMilliseconds(nanos);
        let timer;
        const arm = () => {
          const left = due - performance.now();
          if (left <= 0) resolve(undefined);
          else timer = setTimeout(arm, Math.min(left, 2147483647));
        };
        arm();
        return () => clearTimeout(timer);
      }),
    "Http.send": (id, request) =>
      crossed(
        client(scoped(id)).send(
          {
            ...request,
            method: {
              tag: request.method.tag,
              fields: request.method.tag === "Other" ? { name: request.method.name } : {},
            },
          },
          context,
        ),
      ),
    "Console.write_sync": (id, text) => builtin(output(scoped(id)).write_sync(text)),
    "Console.write_error_sync": (id, text) => builtin(output(scoped(id)).write_error_sync(text)),
    "Console.stdout": (id) => writer(scoped(id), "out"),
    "Console.stderr": (id) => writer(scoped(id), "err"),
    "Console.is_terminal": (id) => {
      scoped(id);
      return false;
    },
    "Console.terminal_size": (id, stream) => {
      scoped(id);
      return grant.allows("Console")
        ? ok(null)
        : { ok: false, error: { tag: "NotGranted", stream } };
    },
  };
  // The Write returned by a Console crosses the ordinary std.io namespace.
  // Keep its request association, and leave startup writers 1/2 with core.
  const console = (base) => ({
    ...base,
    "Write.write": (id, data) => {
      if (id >>> 0 <= 2) return base["Write.write"](id, data);
      const entry = writers.get(id >>> 0);
      if (!entry) throw new Error("expired request lease");
      entry.lease.assertLive();
      if (!grant.allows("Console"))
        return {
          ok: false,
          error: { tag: "NotGranted", subject: entry.stream === "out" ? "stdout" : "stderr" },
        };
      return builtin(
        output(entry.lease)[entry.stream === "out" ? "write_bytes" : "write_error_bytes"](data),
      );
    },
    "Write.flush": (id) => {
      if (id >>> 0 <= 2) return base["Write.flush"](id);
      const entry = writers.get(id >>> 0);
      if (!entry) throw new Error("expired request lease");
      entry.lease.assertLive();
      if (!grant.allows("Console"))
        return {
          ok: false,
          error: { tag: "NotGranted", subject: entry.stream === "out" ? "stdout" : "stderr" },
        };
      // The owner runs this after previously captured writes in its FIFO.
      return entry.lease.operation(context, (resolve) => resolve(ok(undefined)));
    },
  });
  return {
    provider,
    console,
    limits: () => limits,
    close() {
      handles.clear();
      writers.clear();
    },
  };
}
