# hd writing feedback

| What was written | Compiler message (verbatim) | Led to fix? | Fix | Model |
| --- | --- | --- | --- | --- |
| Retained the old sample’s `use std.serde.{Deserialize, Serialize}` | no module named `std.serde` | Yes | Import `Deserialize` and `Serialize` from `std.encoding`. | GPT-6.2 |
| Retained `use dep.server_sdk.deployment.{...}` in the sample’s tasks | `dep.server_sdk.deployment` is a child module of `dep.server_sdk`, which does not re-export it, so only `dep.server_sdk` and the modules below it may use it | Yes, fix-it gave the public root | Import the re-exported deployment names from `dep.server_sdk`. | GPT-6.2 |
