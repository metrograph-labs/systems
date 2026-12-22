---
"@mark1russell7/service": patch
---

A service of `run()` records the requests, the calls, the pools and the restarts with no code. The feature is compatible with the callers of today, thus the version raises PATCH before 1.0.0.

- Each `httpTransport`, `httpClient` and `grpcClient` of the service gets a call context from `run()`. `callContext: false` removes it.
- `run({ telemetry: { propagateTo } })` is the allow-list of the hosts that get `traceparent`, the baggage and `timeout-ms` from that call context. Without it, no host gets them.
- A call of these clients in the scope of a request ends at the deadline of that scope, when that time is earlier than its own bound.
- The HTTP server histogram and the server span have `http.route`: the route or the pattern that the controller declares.
- `workerPool` and `queueDrain` record the queue, the active jobs, the wait and the time of each job. `Channel` has `waiting`.
- The supervisor of a group counts each start again with its cause.
- `runnerInstruments()` and `POOL_BOUNDS` of `/otel` give the instruments for a meter of your own.
- A host that `propagateTo` of `tracedCallContext()` refuses gets no `timeout-ms` too.
