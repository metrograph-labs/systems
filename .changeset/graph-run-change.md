---
"@mark1russell7/service": patch
---

A graph that runs can change. `GraphRun.change(graph)` stops the nodes that left, starts the nodes that came, and restarts each changed node with the nodes that need it. Each other node keeps its work. A graph with a problem gives a `GraphError` before a node stops. `GraphRun.graph` is the graph of today, and `graphDifference` gives the effect of a change as data. The telemetry has the span `service.graph.change` and the counter `service.graph.changes`.
