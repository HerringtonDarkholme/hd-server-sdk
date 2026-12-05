# Breaking changes

## Unreleased

- Local serving moves to `std.http`: import `HttpServer` and `serve` from
  std, grant `HttpServer = true`, and call `serve!(handler)`. The SDK’s
  `server` module, host trait, worker loop and Node provider are removed.
  Capture shared state with `box` or bind an application provider. Configure
  concurrency through `HttpServer.with_limits(ServerLimits { ... })`.
- `finish` takes std’s `RequestEnd`, rather than an abandonment boolean.
  Buffered reads of large bodies return `BodyError.TooLarge` to the handler.
  The built-in listener does not emit the old SDK’s lifecycle JSON logs.
- Requires the next hd-lang release; v0.0.8 does not contain `serve!`.
  Use both migration PRs before preparing Cloudflare or Vercel output.
- `Artifacts` now takes only `wasm` and `output`. Std-only builds emit no
  package-host binding companion. Remove `bindings` from deployment tasks.
  `DeploymentReceipt` keeps the directory, runtime fingerprint and Wasm hash;
  its obsolete binding hash is removed.
- JavaScript `createApplication` now receives the installed `runtime` module
  rather than generated bindings and separate core/package factories.
  Supervisor programs need runtime and Application URLs, without bindings.
  Retired SDK package-host contracts are refused by deployment preflight.
