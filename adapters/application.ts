import { ACTIVE_LIMIT } from "./fetch.ts";
import { createLeaseDispatcher } from "./dispatcher.ts";
import { createHttpClient } from "./http.ts";
import { createRequestConsole } from "./console.ts";
import { createWireServer } from "./wire-server.ts";

const ok = (value) => ({ ok: true, value });
// An incoming server message shares std's host DTO with outgoing HTTP, but
// carries no outbound transport policy. Complete that DTO at the one
// application admission boundary before package-host encoding.
const unavailable = () => ({
  status: 503,
  headers: [["Retry-After", "1"]],
  body: new Uint8Array(),
  url: "",
});
const incomingRequest = (request) => ({
  ...request,
  dns_servers: null,
  tls_roots: [],
  tls_identity: null,
  connect_timeout: null,
  tls_handshake_timeout: null,
  response_header_timeout: null,
  body_read_timeout: null,
});

// The installed portable runtime is an explicit input. Packaging supplies
// its public module; the SDK never reads compiler cache internals.
// This boundary consumes/returns plain HD values, not platform Request/Response.
export function createApplication({
  module,
  runtime,
  grants,
  sink,
  log = (record) => sink?.[record.stream]?.(record.text),
  onReady = () => {},
  onStopped = () => {},
}) {
  const emitLog = (record) => {
    try {
      log(record);
    } catch {
      // Private observers do not own application lifetime.
    }
  };
  const unassociated = (stream, text, bytes) =>
    emitLog(
      Object.freeze({
        version: 1,
        lease: null,
        stream,
        text,
        ...(bytes ? { bytes: new Uint8Array(bytes) } : {}),
      }),
    );
  if (!runtime || typeof runtime.pendingOperation !== "function") {
    throw new Error("the application needs the installed portable runtime");
  }
  if (
    grants?.HttpServer !== true &&
    !(Array.isArray(grants?.HttpServer) && grants.HttpServer.length)
  )
    throw new Error("the application must grant built-in HttpServer");
  const leases = new Map();
  const incoming = [];
  const acceptNotifications = new Set();
  const notifyAccept = () => {
    for (const notify of acceptNotifications) {
      notify();
    }
  };
  let host,
    driver,
    driving = false,
    stopping = false,
    ended = false,
    accepting = false,
    announcedReady = false;
  const dispatcher = createLeaseDispatcher({
    drive,
    failed: () => {
      try {
        host?.close();
      } finally {
        incoming.length = 0;
        leases.clear();
      }
    },
  });
  const lookup = (id) => {
    const lease = leases.get(id.sequence);
    if (!lease || lease.id.generation !== id.generation) {
      throw new Error("expired request lease");
    }
    lease.assertLive();
    return lease;
  };
  let wire;
  const accept = (context, incomingValue) => {
    accepting = true;
    let held;
    return context.pending(
      () => {
        if (held && !leases.has(held.id.sequence)) held = undefined;
        if (stopping) return true;
        while (!held && incoming.length) {
          const candidate = incoming.shift();
          if (leases.has(candidate.id.sequence)) held = candidate;
        }
        return Boolean(held) || stopping;
      },
      () => {
        if (stopping || !held || !leases.has(held.id.sequence)) return ok(null);
        held.accepted = true;
        return ok(incomingValue(held));
      },
      () => {
        if (held && !stopping && !held.accepted && leases.has(held.id.sequence)) {
          incoming.unshift(held);
          notifyAccept();
        }
      },
      undefined,
      (notify) => {
        acceptNotifications.add(notify);
        if (incoming.length || stopping) notify();
        return () => acceptNotifications.delete(notify);
      },
    );
  };
  function announceReady() {
    if (!accepting || ended || announcedReady) {
      return;
    }
    announcedReady = true;
    try {
      onReady();
    } catch {}
  }
  function drive() {
    if (ended) {
      return;
    }
    if (driving) {
      throw new Error("reentrant application turn");
    }
    driving = true;
    try {
      if (!driver) {
        host = runtime.createCoreHost(
          {
            out: (text) => unassociated("out", text),
            err: (text) => unassociated("err", text),
            write_bytes(number, data) {
              if (data.length)
                unassociated(number === 1 ? "out" : "err", new TextDecoder().decode(data), data);
              return ok(undefined);
            },
          },
          {
            module,
            synchronous: true,
            grants,
            readPackageContract: () => {
              throw new Error("deployed applications cannot require package host traits");
            },
          },
          {
            providers: (context) => {
              const { grant } = context;
              wire = createWireServer({
                runtime: { ...runtime, createHttpClient, createRequestConsole },
                lookup,
                accept,
                grant,
                log: emitLog,
              });
              return {
                close: wire.close,
                traits: {
                  "hd:HttpServer": wire.provider,
                  "hd:Console": wire.console(runtime.consoleProvider(context)),
                  "hd:Http": {
                    send() {
                      throw new Error("server HTTP sends require a request lease");
                    },
                  },
                  "hd:Clock": {
                    sleep() {
                      throw new Error("server sleeps require a request lease");
                    },
                  },
                },
              };
            },
          },
        );
        driver = host.createDriver(new WebAssembly.Instance(module, host.imports));
      }
      // A bounded number of ready turns catches a broken host wake loop.
      // CPU-bound Wasm still needs the platform/supervisor's hard limit.
      for (let budget = 0; budget < 1000; budget++) {
        const turn = driver.step();
        if (turn.status !== -1) {
          if (turn.status !== 0) {
            throw new Error("server main failed with status " + turn.status);
          }
          if (!stopping || leases.size) {
            throw new Error("server main ended before its leases");
          }
          ended = true;
          host.close();
          try {
            onStopped();
          } catch {}
          return;
        }
        if (!turn.wakes) {
          announceReady();
          return;
        }
      }
      throw new Error("server exceeded its ready-turn budget");
    } finally {
      driving = false;
    }
  }
  const start = () => {
    try {
      drive();
      announceReady();
    } catch (error) {
      dispatcher.fail(error);
      throw error;
    }
  };
  return Object.freeze({
    start,
    async dispatch(request, signal) {
      if (stopping) {
        throw new Error("server admission is closed");
      }
      if (leases.size >= (wire?.limits()?.concurrency ?? ACTIVE_LIMIT)) {
        return {
          response: unavailable(),
          cancelled: null,
          abandoned: false,
        };
      }
      const source = dispatcher.open(incomingRequest(request));
      const lease = {
        ...source,
        admitted: performance.now(),
        accepted: false,
        clientAddress: request.client_address ?? "",
        release: () => leases.delete(source.id.sequence),
      };
      leases.set(lease.id.sequence, lease);
      incoming.push(lease);
      notifyAccept();
      const abort = () =>
        lease.cancel(
          signal?.reason === "Deadline" || signal?.reason === "Stopping"
            ? signal.reason
            : "Disconnected",
        );
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
      }
      try {
        const result = await lease.run();
        return lease.failed ? { ...result, failed: true } : result;
      } finally {
        signal?.removeEventListener("abort", abort);
        leases.delete(lease.id.sequence);
      }
    },
    stop() {
      stopping = true;
      // cost: at most the negotiated concurrency (platform maximum ACTIVE_LIMIT).
      // A polled accept may hold a lease without having delivered it yet.
      for (const lease of leases.values()) {
        if (!lease.accepted) {
          lease.respond(unavailable());
          lease.finish(false);
          lease.release();
        }
      }
      incoming.length = 0;
      notifyAccept();
      try {
        drive();
      } catch (error) {
        dispatcher.fail(error);
      }
    },
    fail: dispatcher.fail,
    active: dispatcher.active,
  });
}
