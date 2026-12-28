# @systems/reference

The reference service is the subject of the cells of SYS-93. It is a small service of documents
for many tenants. It operates on the parts that the program measures:

- one service of `@mark1russell7/service`, with its profile, its probes and its lifecycle.
- the procedure host of `@procedures/peer`, with HTTP and WebSocket on one listener.
- the Mongo client of `@mark1russell7/service/mongodb`, on a replica set.

## The procedures

| Procedure | Input | Output | Effects |
| --- | --- | --- | --- |
| `doc.put` | `{ id, body }` | `{ version }` | It writes `docs` and publishes `doc.<tenant>`. It is not idempotent. |
| `doc.get` | `{ id }` | `{ doc }`, or `{ doc: null }` | It reads `docs`. It is idempotent. |
| `doc.list` | `{ after, limit }` | `{ docs }`, in the order of their ids | It reads `docs`. It is idempotent. |

The tenant of a call comes from its token, not from its input. A call with no token, or with a
token that the service does not know, gets `UNAUTHORIZED`. A WebSocket client subscribes only to
the topic `doc.<tenant>` of its own tenant. Another topic gives `FORBIDDEN`.

## The procedures of a service graph

`graphProcedures({ types, handlers, running, mayOperate, mayChange, carriers })` of `src/graph-procedures.ts` gives the procedures of a
graph of `@mark1russell7/service/graph-runner`. `doc.*` does not use them: a program adds them to its registry.

| Procedure | Input | Output | Effects |
| --- | --- | --- | --- |
| `service.types.list` | `{ role }`, or `{}` | `{ types }`, each with the JSON Schema of its config | None. |
| `service.graph.check` | `{ graph }` | `{ ok, problems }`, each with the path of the bad field | None. |
| `service.graph.plan` | `{ graph }` | `{ plan, problems }` | None. |
| `service.graph.difference` | `{ graph }` | `{ difference, problems }`: the nodes that a change stops, starts and keeps | It reads `service.graph`. |
| `service.graph.change` | `{ graph }` | `{ outcome, difference, down, problems }` | It writes `service.graph`. It is idempotent. |
| `service.graph.describe` | `{}` | The graph that runs, with each secret hidden | It reads `service.graph`. |
| `service.nodes.list` | `{}` | The phase and the health of each node | It reads `service.graph`. |
| `service.nodes.health` | `{ node }` | The report of one node, with each cause | It reads `service.graph`. |
| `service.node.restart` | `{ node }` | `{ report, touched }` | It writes `service.graph`. |
| `service.node.drain` | `{ node }` | `{ report, touched }` | It writes `service.graph`. It is idempotent. |

A check and a plan start nothing, and they need no graph that runs. A restart and a drain need the rule `mayOperate`. Without
the rule, each caller gets `FORBIDDEN`. A change of the graph and its difference need the rule `mayChange`, because the difference tells if a config is equal. `carriers` names the nodes that carry the calls, for example the HTTP server. A change
that stops one of them gets `CONFLICT`, because it waits for its own call.

`callTelemetry()` of `src/call-telemetry.ts` is an interceptor for `hostPolicy`. It gives each call one server span and one
point of the histogram `rpc.server.call.duration`. The policy of the reference service has it.

## The procedures of a rollout

`rolloutProcedures()` of `src/rollout-procedures.ts` gives `service.rollout.check` and `service.rollout.state`. The first gives the
problems of a plan of `@mark1russell7/service/rollout`. The second gives the version of each cell and the next step, from the plan and its events. The
two start nothing. The program that has the credentials of the cells does the rollout with `runRollout`.

## The settings

`src/main.ts` reads these variables of the environment:

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT`, `HOST` | The listener of HTTP and WebSocket. | `8080`, `0.0.0.0` |
| `TENANTS` | The path of a JSON file that maps each token to its tenant. | None: the start fails. |
| `MONGO_HOST`, `MONGO_PORT` | The seed of the replica set. Without `MONGO_HOST`, the documents stay in memory. | None, `27017` |
| `MONGO_REPLICA_SET`, `MONGO_DATABASE` | The name of the replica set and of the database. | None, `reference` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The collector of the spans and the metrics. `run()` of `@mark1russell7/service` starts the exporters. | None: nothing leaves the process. |

The image of `image/` pins `@mark1russell7/service` 0.6.5, which starts no telemetry. Thus the service sends no telemetry from that image. An
update of its packages changes the subject of the cells of the ladder, thus it needs a new run of these cells.

## The store

Each document is one record of the collection `docs`, with the key `<tenant>/<id>`. A put is one
`findAndModify` with an upsert, which adds 1 to the version. A list reads the keys between
`<tenant>/<after>` and `<tenant>0`, in the order of the keys. A command that does not give `ok`
gives a `StoreError` with its outcome. The outcome `indeterminate` tells that a put can be in the store or not.

## The tests

`pnpm test` starts the service on a free port of `127.0.0.1`, with the store in memory. The tests
examine the data and the events of two tenants, and the refusals. A fake client examines the
commands of the Mongo store. The propagation gate sends a context id through the process, HTTP and WebSocket to a procedure. The cells examine the service on a real replica set.
