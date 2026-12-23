---
"@mark1russell7/service": patch
---

The new entry `/thread` gives `JobThread` and `serveThread`: one worker thread with typed jobs, a time limit, a new start after a stop and a rest after three stops. `threadTelemetry()` of `/otel` gives its span, its duration, its stops and its fallbacks. The new entry `/liveness` gives `startLiveness`: a worker thread that ends a process whose event loop hangs, so its service manager starts it again.
