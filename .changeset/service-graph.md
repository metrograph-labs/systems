---
"@mark1russell7/service": patch
---

The start sequence of a host group comes from the graph core of collections.

Node types for a service graph: the entry `/graph-runner` has `defineType`, `typeRegistry` and `checkRecords`, which gives each problem of a graph with the path of the bad field. `checkGraph` also refuses a cycle with its path, and `planGraph` gives the layers, the caps and the restart rules of a graph as data. `runGraph` starts a graph layer by layer and stops it in the reverse sequence, with a cap for each step of each node. `graphRunnerTelemetry` of the entry `/otel` gives a span to each step. Each node has its own readiness and liveness from its checks and its dependencies, and `graph-health` gives them as probe routes. A node that fails starts again with the nodes that need it, with a backoff and a limit. `drain` and `restart` do the same for an operator. `serviceGraph` makes a graph in TypeScript, and its handlers read only the dependencies of their node. `shownConfig` hides each secret of a config for a view, and `touchedNodes` gives the nodes that a restart stops. The entry `/node-types` has a type for each client of the package, for the HTTP server, for a route and for a schedule.

The RabbitMQ client has `consume`, a push consumer with a prefetch, a pause and one settle for each message. The node type `rabbitmq-consumer` starts a handler for each message, and it pauses while its node is not ready. A publish carries the trace of its caller in the headers of the message.

The new entry `/rollout` puts a new version on one cell first, with the canary as the gate of each cell. The plan and the events are data, and `rolloutTelemetry` of the entry `/otel` gives a span to each step.

The loop core has the overlap `queue`, the field `missed`, the field `calendar` and the option `gate`. The new entry `/schedule` gives a calendar from a cron expression in a time zone. `authorityLeaseType` makes a lease from an arbiter, thus only one replica starts the rounds of a schedule.
