---
"@mark1russell7/service": patch
---

Each call of `grpcClient` now has a CLIENT span, thus the trace of a call shows its gRPC calls. Before, the client sent the trace of its caller, and no span named the call. The span has the RPC names of the semantic conventions of OpenTelemetry, and the `traceparent` of the call names it. One span holds each try of the call.

The call context of the entry `/otel` makes the span in its new optional function `rpc`. It also records the histogram `rpc.client.call.duration`. A call context with no `rpc` operates as before. A method that the `operations` of the client do not name gives `_OTHER` in `rpc.method`.

PATCH: a new feature before 1.0.0 that breaks no program.
