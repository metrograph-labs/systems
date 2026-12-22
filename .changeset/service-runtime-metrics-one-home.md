---
"@mark1russell7/service": minor
---

The runner starts the metrics of the Node runtime with `startRuntimeMetrics()` of `@mark1russell7/otel-ts/node/env`, and no longer has its own copy of that start. The function is in otel-ts 0.12.4 and later: with an older otel-ts, the service records no runtime metrics. The metrics start in the next ticks after `run()` starts the context, and the shutdown waits for that start. With `@mark1russell7/lag` installed, the service also records the blocks of the event loop.
