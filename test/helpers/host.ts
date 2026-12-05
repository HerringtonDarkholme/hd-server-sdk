// Tests use the same installed portable runtime that deployment emits.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after } from "node:test";
import { emitPortableRuntime } from "../../packaging/portable-runtime.ts";
const directory = await mkdtemp(join(tmpdir(), "hd-sdk-test-host-"));
const emitted = await emitPortableRuntime(join(directory, "host"));
after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
export const runtimeURL = emitted.coreURL;
export const packageRuntimeURL = emitted.packageProvidersURL;
export const runtime = await import(runtimeURL);
export const { createCoreHost, createGrant, isAsciiUrl, writtenHost, pendingOperation } = runtime;
export const { createPackageRuntime, readPackageContract } = await import(packageRuntimeURL);
export const { Enc, Dec } = await import(pathToFileURL(join(emitted.directory, "wire.js")).href);
