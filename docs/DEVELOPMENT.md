# Developing The SDK

Notes for people working on the SDK itself. To use the SDK in an application,
start with the [README](../README.md).

## Implementation Overview

Local applications use `std.http.serve!(handler)` and the built-in
`HttpServer` capability. hd owns the worker loop, streaming, cancellation,
request cleanup and Node/Wasmtime listeners. Shared state belongs to the
application: capture a `box` in a handler closure or install a provider.
The SDK retains `Deployment`, packaging and the JavaScript deployment adapters.

The public JavaScript adapters supply retained synchronous turns,
lease-owned outgoing I/O, admission deadlines, request logs and Node worker
supervision. The SDK also prepares Cloudflare Worker output through an
ordinary deployment task. A second task prepares supervised Vercel Node
functions. Hosted deployment acceptance remains unproven.

## Building And Testing

This migration requires hd-lang v0.0.9 or newer and Node.js 26.13.1 for
`hd test` and the JavaScript test command below. Install `hd` from
[hd-lang](https://github.com/HerringtonDarkholme/hd-lang), then run
`hd run` from `examples/server-api`, granting `HttpServer` in the
application's manifest. The sample accepts a JSON object with a `message`
string; malformed JSON returns 400. `POST /slow` suspends for 150 ms and
demonstrates overlapping workers. `HD_SERVER_PORT` selects the loopback
port (8080 by default, 0 for an ephemeral test port). SIGTERM closes
admission and joins workers after their admitted requests finish.

Focused checks from the repository root, with scratch `HD_CACHE`:

```sh
hd check --all
hd test --engine node
hd test --engine wasmtime
```

The local integration test runs the sample on both Node and Wasmtime.
The library test uses std’s `ScriptedServer` with the same handler shape.
The live test runs the actual sample through the built-in server:

```sh
HD_SDK_TEST_HD=/path/to/hd node --test --test-concurrency=1 test/*.test.ts
```

`HD_SDK_TEST_HD` names an installed hd-lang v0.0.9 or newer compiler.
Set `HD_SDK_TEST_HD_LANG` to a checkout of the same compiler revision
(the v0.0.9 tag for that release) for the portable-runtime source-parity
maintenance check.
This repository has no tracked CI workflow to alter. No test needs a public
listener, external network service or deployment credentials.

SDK adapters, providers, packaging tools and tests are plain `.ts` sources.
Deployment packaging strips their erasable types and publishes runnable `.js` modules;
published bundles never contain TypeScript source.

## Repository

This package moved out of the hd-lang repository on 2026-11-21, with its git
history. hd's standard library keeps HTTP in both directions: `std.http`'s
client, the `std.http_wire` byte messages, and the `request_from_wire` and
`response_to_wire` conversions, specified in hd-lang's `spec/std/http.md`.
This repository holds what is specific to the SDK:

- the `server_sdk` package (the root `hd.toml`, `src`, `providers`,
  `adapters`, `runtime`, `packaging`);
- `examples/server-api`, an application with Cloudflare and Vercel deploy tasks;
- `spec/server-sdk.md`, the package's specification (its wire-message rules are
  now std's, in hd-lang's `spec/std/http.md`);
- `docs/SERVER_APPLICATIONS.md`, the design record;
- tests: `test/` (Node, run with `HD_SDK_TEST_HD` set to an `hd` binary),
  `tests/` (hd tests), and `tests/conformance/` (runtime cases that use the
  package).
