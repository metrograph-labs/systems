---
"@mark1russell7/service": patch
---

The new entry `@mark1russell7/service/graph-live` operates a graph of nodes and goes to another graph while the nodes operate. `liveGraph` stops the nodes that left, starts the nodes that came, and starts the changed nodes again with each node that holds them. `graphChange` gives the difference as data, and `graphProblems` refuses an unknown id and a cycle with its path. `graphTelemetry` of the entry `/otel` gives each change as metrics, a log entry and spans.
