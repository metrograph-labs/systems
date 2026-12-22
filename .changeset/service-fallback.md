---
"@mark1russell7/service": patch
---

The new entry `./fallback` sends one message over some paths, one after another, until a path confirms it. The caller gives the next path at each step. `fallbackTelemetry` of the entry `./otel` gives the messages and the tries as metrics and spans.
