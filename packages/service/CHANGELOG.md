# @mark1russell7/service

## 0.15.13

### Patch Changes

- d54a451: The entry `/time` of quantity now has `valueIn`, `convert` and `factorOf` over its own table, and a test holds the size of its bundle. The two entries have the new function `limitIn`, which gives the number of an extent and `Infinity` for no limit. New scales: `DURATION_NS` from nanoseconds, `BITS_1000` for bits and `BITS_PER_SECOND_1000` for the rate of a link. `formatOnScale` and `formatOnScaleToParts` show an amount with no limit as `∞ s`. The service and the algebra use these functions and have no copy of them. PATCH: new exports, and each old call gives its old result.
- d54a451: The metrics `loop.failures` and `loop.round.duration` of a worker loop have the `error.type` `timeout` for a round past its `unit_processing_time`. Before, they had `DOMException`, and the span of the same round had `timeout` already. A call in the work that passes its own timeout is not such a round. Its error gives the name of its class, in the metrics and now also in the span. PATCH: a bug fix, and the service contract has the value `timeout`.
- Updated dependencies [d54a451]
- Updated dependencies [9251d33]
  - @mark1russell7/quantity@0.9.0
  - @mark1russell7/algebra@0.9.29

## 0.15.12

### Patch Changes

- Updated dependencies [bcaef7e]
  - @mark1russell7/quantity@0.8.0
  - @mark1russell7/algebra@0.9.27

## 0.15.11

### Patch Changes

- Updated dependencies [74e05e8]
  - @mark1russell7/quantity@0.7.0
  - @mark1russell7/algebra@0.9.26

## 0.15.10

### Patch Changes

- 4438667: An install on Linux in a shell with no login session finishes when the linger of the user is on.
  
  - `installService` reads the file of systemd-logind for the linger, and starts `loginctl enable-linger` only when the linger is off.
  - Each `systemctl --user` in such a shell gets `XDG_RUNTIME_DIR=/run/user/<uid>`. The new optional `uid` of `HostPorts` and `env` of `CommandOptions` give it.
  - The problem of a failed command on Linux names the command that repairs it.

## 0.15.9

### Patch Changes

- c5245a3: The host replaces a file with `@mark1russell7/files/atomic`. On Windows, a rename fails while another process reads the target, and the host now tries it again for 2 seconds. Before this change, the first refusal stopped a start. A file that exists keeps its mode, and the data is on the disk before the rename. PATCH: the public API does not change.
- Updated dependencies [c5245a3]
- Updated dependencies [c5245a3]
  - @mark1russell7/algebra@0.9.25
  - @mark1russell7/quantity@0.6.3

## 0.15.8

### Patch Changes

- 0165dfd: New entry `/day-log`: `DayLog` keeps the records of a program in a folder, with one file of JSON lines for each UTC day. It deletes the files that are older than its count of days, and `read` gives the records of a span of time. PATCH: a new feature before 1.0.0.

## 0.15.7

### Patch Changes

- a431b17: The README lists which entries a browser can load, which of them load a driver at the connect, and which need Node. A test holds the lists equal to a query over the imports. The README also tells the bytes that a page downloads, with a gate, and the event of each way to close a page. PATCH: the public API does not change.
- Updated dependencies [4803bf3]
  - @mark1russell7/quantity@0.6.2

## 0.15.6

### Patch Changes

- 301a804: New entry `/read-keep`: `readKeep` shares one read between the calls with the same key, and keeps a good answer for a short time. `readKeepTelemetry` of the entry `/otel` gives its span, its duration and the count of its calls. PATCH: a new feature before 1.0.0.

## 0.15.5

### Patch Changes

- 4ce80b6: The log of an elected arbiter can stay short. With the option `compactAfter` of the entry `/elected`, each voter puts a snapshot in the place of its old events. The snapshot keeps the events that still have an effect, each at its own position, and a voter that is far behind gets it from the writer. `VoterDisk` has the optional method `compact`, `AuthorityLog` has the optional method `base`, and the entry `/authority` has `liveEvents`. Update each host first, and set the option after that: an earlier version does not read the new message. The disk of the entry `/elected-sqlite` gets two more tables at its next open, and an earlier version does not open that file again.

## 0.15.4

### Patch Changes

- f4eea70: An elected arbiter can change its voters while it operates. `changeVoters` of the entry `/elected` adds one voter or removes one, and a new host opens with the option `joins`. The voter has the option `votersOf` and the methods `voters`, `votersProblem` and `teach`. The state of an arbiter has the field `voters`, and the log has the event `voters`.
- f4eea70: The entry `/channel` has `mapOrdered` and `turns`. The entry `/liveness` has `watchRounds`, which ends a program whose round passes its limit. The new entry `/file-log` writes a log file with a size limit.
- Updated dependencies [f4eea70]
  - @mark1russell7/algebra@0.9.24

## 0.15.3

### Patch Changes

- df15836: The new entry `/authority-sqlite` keeps the log of an arbiter in a file of `@mark1russell7/sqlite`, which is an optional peer. `sqliteAuthorityLog(db)` gives the log that `openAuthority` takes. The check of the epoch is in the write transaction, thus two processes on one file keep one writer in each epoch. A log with a prune or a redaction gives an `AuthorityLogError`.
- df15836: The new drain rule `O31` is for a pod behind a VIP that BGP announces, with the traffic policy `Local`. The hold of `fail readiness` must cover the readiness probe and the endpoint propagation, because the route goes only after the pod does not serve. The rule is not in `DRAIN_RULES`: give it to `lint()` for such a service. The BGP lab of kind has a new optional `hold` in `DrainPlan` and `holdMs` in `BgpRecord`. A failed request of `BgpRecord` has the time of its connect and of its answer, thus a lost packet and a dead path are apart.
- df15836: The new entry `/elected-sqlite` keeps the disk of a voter in a file of `@mark1russell7/sqlite`, which is an optional peer. `createVoterDisk` makes the first disk of a host, and `openVoterDisk` opens it at each later start. A lost file, a file of another process and a second program with the same voter give a `VoterDiskError`. A voter now changes its term and its vote only after its disk has them, thus a failed write sends no answer.
- df15836: A graph that runs can change. `GraphRun.change(graph)` stops the nodes that left, starts the nodes that came, and restarts each changed node with the nodes that need it. Each other node keeps its work. A graph with a problem gives a `GraphError` before a node stops. `GraphRun.graph` is the graph of today, and `graphDifference` gives the effect of a change as data. The telemetry has the span `service.graph.change` and the counter `service.graph.changes`.

## 0.15.2

### Patch Changes

- 6e8f32e: Each call of `grpcClient` now has a CLIENT span, thus the trace of a call shows its gRPC calls. Before, the client sent the trace of its caller, and no span named the call. The span has the RPC names of the semantic conventions of OpenTelemetry, and the `traceparent` of the call names it. One span holds each try of the call.
  
  The call context of the entry `/otel` makes the span in its new optional function `rpc`. It also records the histogram `rpc.client.call.duration`. A call context with no `rpc` operates as before. A method that the `operations` of the client do not name gives `_OTHER` in `rpc.method`.
  
  PATCH: a new feature before 1.0.0 that breaks no program.
- Updated dependencies [481f794]
- Updated dependencies [f173326]
- Updated dependencies [481f794]
- Updated dependencies [c5150bc]
  - @mark1russell7/algebra@0.9.23
  - @mark1russell7/quantity@0.6.1

## 0.15.1

### Patch Changes

- 702f823: The optional peer `@mark1russell7/otel-ts` accepts each version from 0.16.9 to 0.21. Before, it accepted only 0.16, so a program with a later otel-ts got an unmet peer. The package works with each of these versions, and no code changes. PATCH: a wider range of a peer breaks no program.

## 0.15.0

### Minor Changes

- 5382d53: The arbiter of a lease has the new kind `elected`. The new entry `/elected` operates three or more voters that keep the log together. A majority picks the writer, and each answer waits until a majority has the event. `claimHolder` stops the jobs of an owner that cannot renew its claims. `electedMetrics` and `tracedElected` of the entry `/otel` give its telemetry.
  
  The change is minor, because the types `Arbiter`, `AuthorityEvent`, `AuthorityRecord`, `EpochReason` and `Refusal` have new members. A program that reads each member of these types must read the new ones. An `Authority` also has the methods `claim` and `release`, and its state has `claims`.

### Patch Changes

- 5382d53: The start sequence of a host group comes from the graph core of collections.
  
  Node types for a service graph: the entry `/graph-runner` has `defineType`, `typeRegistry` and `checkRecords`, which gives each problem of a graph with the path of the bad field. `checkGraph` also refuses a cycle with its path, and `planGraph` gives the layers, the caps and the restart rules of a graph as data. `runGraph` starts a graph layer by layer and stops it in the reverse sequence, with a cap for each step of each node. `graphRunnerTelemetry` of the entry `/otel` gives a span to each step. Each node has its own readiness and liveness from its checks and its dependencies, and `graph-health` gives them as probe routes. A node that fails starts again with the nodes that need it, with a backoff and a limit. `drain` and `restart` do the same for an operator. `serviceGraph` makes a graph in TypeScript, and its handlers read only the dependencies of their node. `shownConfig` hides each secret of a config for a view, and `touchedNodes` gives the nodes that a restart stops. The entry `/node-types` has a type for each client of the package, for the HTTP server, for a route and for a schedule.
  
  The RabbitMQ client has `consume`, a push consumer with a prefetch, a pause and one settle for each message. The node type `rabbitmq-consumer` starts a handler for each message, and it pauses while its node is not ready. A publish carries the trace of its caller in the headers of the message.
  
  The new entry `/rollout` puts a new version on one cell first, with the canary as the gate of each cell. The plan and the events are data, and `rolloutTelemetry` of the entry `/otel` gives a span to each step.
  
  The loop core has the overlap `queue`, the field `missed`, the field `calendar` and the option `gate`. The new entry `/schedule` gives a calendar from a cron expression in a time zone. `authorityLeaseType` makes a lease from an arbiter, thus only one replica starts the rounds of a schedule.
- Updated dependencies [5382d53]
  - @mark1russell7/algebra@0.9.21

## 0.14.4

### Patch Changes

- 2af89b8: The new entry `/thread` gives `JobThread` and `serveThread`: one worker thread with typed jobs, a time limit, a new start after a stop and a rest after three stops. `threadTelemetry()` of `/otel` gives its span, its duration, its stops and its fallbacks. The new entry `/liveness` gives `startLiveness`: a worker thread that ends a process whose event loop hangs, so its service manager starts it again.

## 0.14.3

### Patch Changes

- bce9c87: The new entry `@mark1russell7/service/graph-live` operates a graph of nodes and goes to another graph while the nodes operate. `liveGraph` stops the nodes that left, starts the nodes that came, and starts the changed nodes again with each node that holds them. `graphChange` gives the difference as data, and `graphProblems` refuses an unknown id and a cycle with its path. `graphTelemetry` of the entry `/otel` gives each change as metrics, a log entry and spans.
- Updated dependencies [bce9c87]
- Updated dependencies [bce9c87]
- Updated dependencies [bce9c87]
- Updated dependencies [bce9c87]
  - @mark1russell7/algebra@0.9.20

## 0.14.2

### Patch Changes

- eed169b: The new entry `/throttle` has `throttle(run, { gapMs, lanes, clock, onOutcome })`, a trailing throttle on a clock. It starts the function one time in each gap at most, and the newest value of each lane gets its turn. The entry imports only the clock, so a page can use it.

## 0.14.1

### Patch Changes

- c5cedb1: `httpTransport` has the option `admission`. Each request takes a lease of its cost before a handler gets it, and a request with no lease gets a 503 with `Retry-After`. Its body gives the reason. The new type `HttpAdmission` is in the entry `/http`.

## 0.14.0

### Minor Changes

- e28ef1d: The service as a graph of nodes: the format `mark1russell7.service/2` on the new entry `@mark1russell7/service/graph` (`graphOf`, `descriptionOf`, `edgesOf`), and `graph()` on the builder. `describe()` still gives the format v1.
- e28ef1d: The entry `/otel` makes spans for the HTTP calls and for the rounds of a loop.
- e28ef1d: The runner starts the metrics of the Node runtime with `startRuntimeMetrics()` of `@mark1russell7/otel-ts/node/env`, and no longer has its own copy of that start. The function is in otel-ts 0.12.4 and later: with an older otel-ts, the service records no runtime metrics. The metrics start in the next ticks after `run()` starts the context, and the shutdown waits for that start. With `@mark1russell7/lag` installed, the service also records the blocks of the event loop.

### Patch Changes

- e28ef1d: The entry `/removal` takes a service from its callers only when its inside report and its outside checks both see the failure. The entry `/canary` compares a new version with its baseline, and gives `ok`, `failed` or `indeterminate`. The entry `/otel` gives the metrics, the log entries and the span of the two.
- a7fa5fe: The new entry `/admission` gives each request a lease of its cost before the request operates.
  
  - `openAdmission` holds the size of a service, for example memory, event-loop time and connections. A request that does not fit waits in a queue with a bound, or gets a refusal with its reason and its resource.
  - `runAdmitted` takes the lease, starts the work and gives the lease back. `wholeCost` rounds a cost up to whole amounts.
  - The entry `/otel` has `admissionMetrics` and `tracedAdmission`: the answers, the waits, the length of the queue, the used amounts and a span for each request for a lease.
- e28ef1d: The new entry `/authority` is the arbiter of a lease as data.
- f789645: The new entry `./browser` gives the ports of a service in a page. They are an HTTP client over `fetch`, a WebSocket client over the WebSocket of the browser, and the process port of a page. `ProcessPort` has the optional field `immediate`, for a process that gets no time after its trigger. The entries of the clients load `node:net` only at a dial.
- 250ce04: A service of `run()` records the requests, the calls, the pools and the restarts with no code. The feature is compatible with the callers of today, thus the version raises PATCH before 1.0.0.
  
  - Each `httpTransport`, `httpClient` and `grpcClient` of the service gets a call context from `run()`. `callContext: false` removes it.
  - `run({ telemetry: { propagateTo } })` is the allow-list of the hosts that get `traceparent`, the baggage and `timeout-ms` from that call context. Without it, no host gets them.
  - A call of these clients in the scope of a request ends at the deadline of that scope, when that time is earlier than its own bound.
  - The HTTP server histogram and the server span have `http.route`: the route or the pattern that the controller declares.
  - `workerPool` and `queueDrain` record the queue, the active jobs, the wait and the time of each job. `Channel` has `waiting`.
  - The supervisor of a group counts each start again with its cause.
  - `runnerInstruments()` and `POOL_BOUNDS` of `/otel` give the instruments for a meter of your own.
  - A host that `propagateTo` of `tracedCallContext()` refuses gets no `timeout-ms` too.
- f789645: The new entry `./diagnosis` is a port for the cause of a failure and its action. `diagnosis(port, options)` shares one diagnosis for each key, applies the floors and holds the budget of the probes. `diagnosed(runner, source)` gives the new options `onFailure` and `onRecovery` of `loop()`. A loop takes `retry`, `back-off`, `wait-network` and `stop`. The last two move a lane to the new state `parked`, always up to a bound. One loop of probes for each key ends a wait on the network. The HTTP and WebSocket clients have a `transport` that takes `change-path`: the next connection dials the next address of the DNS answer. The WebSocket client has the new option `diagnosis`, and its runner moves the next connect. The new start option `diagnosis` puts the causes in the health report. `portCases` gives the conformance cases of a port, and `diagnosisTelemetry()` of `./otel` gives the metrics and the span.
- f789645: The new entry `./fallback` sends one message over some paths, one after another, until a path confirms it. The caller gives the next path at each step. `fallbackTelemetry` of the entry `./otel` gives the messages and the tries as metrics and spans.
- e28ef1d: The new entry `/handover` keeps the ports open across a restart of the worker.
- 250ce04: The host entry has four new options. `keepsChildren` of a service spec keeps the children of the program at a stop (`KillMode=process`). `on: "failure"` of a restart policy starts the program again only after a failure (`Restart=on-failure`). `writeDiscovery` with `{ private: true }` writes a file that only the user of the host can read. `cleanStop` asks an instance to stop before the host stops it by force.
- e28ef1d: The entry `/otel` gives request, call and worker metrics with no setup.
- 250ce04: A service of `run()` makes a span for its start, for each iteration of a `workerLoop` and for each job of a `queueDrain`, with no code. Each one starts a new trace. A round has a link to the start of the service, and a job has a link to the trace that `entry(job)` gives. The scope of a job then has the trace of its span, and not the trace of the message. The option `callContext: false` of the worker or the consumer keeps the trace of the message in the scope. The feature adds options and no caller must change, thus the version raises PATCH before 1.0.0.
- 250ce04: Each field of a result has a doc comment. A tool that reads the types can show this text. The values and the types do not
  change.
- Updated dependencies [e28ef1d]
- Updated dependencies [1945091]
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [5852519]
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
  - @mark1russell7/algebra@0.9.19
  - @mark1russell7/quantity@0.6.0
