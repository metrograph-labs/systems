---
"@mark1russell7/service": patch
---

A service of `run()` makes a span for its start, for each iteration of a `workerLoop` and for each job of a `queueDrain`, with no code. Each one starts a new trace. A round has a link to the start of the service, and a job has a link to the trace that `entry(job)` gives. The scope of a job then has the trace of its span, and not the trace of the message. The option `callContext: false` of the worker or the consumer keeps the trace of the message in the scope. The feature adds options and no caller must change, thus the version raises PATCH before 1.0.0.
