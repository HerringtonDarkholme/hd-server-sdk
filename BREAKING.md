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
  Deployment adapter migration follows in the second PR; use the combined
  migration before preparing Cloudflare or Vercel output.
