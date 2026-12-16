import { workerData } from "node:worker_threads";
import { createApplication as actualApplication } from "../../adapters/application.ts";

const observation = new Int32Array(workerData.program.testCleanupClock);
const hold = new URL(import.meta.url).searchParams.has("hold");

// Accelerate only the std cleanup timer, retaining its requested duration.
// This keeps the independent 200ms supervisor watchdog a wall-clock bound.
export function createApplication(options) {
  const runtime = options.runtime;
  return actualApplication({
    ...options,
    runtime: {
      ...runtime,
      createCoreHost(sink, env, layer) {
        return runtime.createCoreHost(sink, env, {
          ...layer,
          providers(context) {
            const platform = layer.providers(context),
              wire = platform.traits["hd:HttpServer"];
            const actualNow = wire["Clock.monotonic"],
              actualSleep = wire["Clock.sleep"];
            const ticks = new Map();
            // std.time crosses an Instant as { seconds, nanos } and a sleep's
            // Duration as i64 nanoseconds.
            wire["Clock.monotonic"] = (id) => {
              actualNow(id);
              const total = ticks.get(id) ?? 0n;
              return { seconds: total / 1_000_000_000n, nanos: Number(total % 1_000_000_000n) };
            };
            wire["Clock.sleep"] = (id, duration) => {
              const amount = BigInt(duration);
              if (amount !== 100_000_000n) return actualSleep(id, duration);
              Atomics.store(observation, 1, Number(amount / 1_000_000n));
              Atomics.add(observation, 0, 1);
              Atomics.notify(observation, 0);
              if (hold)
                return runtime.pendingOperation(
                  () => false,
                  () => undefined,
                );
              const wait = actualSleep(id, 0n);
              return runtime.pendingOperation(
                wait.poll,
                () => {
                  const value = wait.done();
                  ticks.set(id, (ticks.get(id) ?? 0n) + amount);
                  Atomics.add(observation, 2, 1);
                  return value;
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
    },
  });
}
