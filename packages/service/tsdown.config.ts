import { defineConfig } from "tsdown";

/**
 * This configuration builds the package for npm: ES modules and their declarations in `build/`.
 * The workspace uses the source. A declaration map points at `src/`, and the package does not
 * contain `src/`, thus the build makes no declaration maps.
 */
export default defineConfig({
  // the runtime, the seams for tests (a fake clock and a quiet server, which uses node:net), the
  // Redis, PostgreSQL, MongoDB and RabbitMQ clients, which load ioredis, pg, mongodb and amqplib only when they connect,
  // the HTTP client, which loads node:http only when it connects, the WebSocket client, which loads ws
  // only when it connects, the gRPC client, which loads @grpc/grpc-js only when it connects, the ports of a page (fetch, the WebSocket of the browser, the lifecycle of the page), the timers without node: or zod, the channels on the clock, which load only collections, the slices of long work, which load only the clock, the throttle, which loads only the clock,
  // the edge of a service in Node (node:http and node:net only), the files of a folder for that edge (node:fs, node:path and files), the keyed limiter, which loads only quantity,
  // the drain rules as data, which load no module, the host of a program in Node, which uses only node: built-ins, the trace ids, which load only @opentelemetry/api and the context entry of otel-ts, the scopes, which load only the clock, the loop core, which loads only quantity and the clock, the calendar of a cron expression, which loads only algebra, the diagnosis port and the fallback runner, which load the same two, the handover of ports, which loads only node:net and the clock,
  // the arbiter of a lease and the lease of a request, which load only the clock, the log of an arbiter and the disk of a voter in a file of SQLite, which load only sqlite and optional, the service as a graph, which loads no other package, the live graph, which adds collections and rigor-generators, the runner of a graph, which loads no node: module, the node types of the package, which load node:http,
  // the guard against a false removal, which loads only quantity and the clock, and the canary, which adds rigor-statistics,
  // the worker thread with typed jobs (node:worker_threads and the text of an error), the liveness check (three node: modules, the heartbeat and the loop core), the log file (node:fs and node:util only), and the day log (node:fs, node:path and the clock of the algebra)
  entry: [
    "src/index.ts",
    "src/testing.ts",
    "src/redis.ts",
    "src/pg.ts",
    "src/mongodb.ts",
    "src/rabbitmq.ts",
    "src/http-client.ts",
    "src/websocket.ts",
    "src/grpc.ts",
    "src/browser.ts",
    "src/clock.ts",
    "src/channel.ts",
    "src/slices.ts",
    "src/throttle.ts",
    "src/heartbeat.ts",
    "src/backoff.ts",
    "src/http.ts",
    "src/http-folder.ts",
    "src/limiter.ts",
    "src/rules.ts",
    "src/host.ts",
    "src/otel.ts",
    "src/scope.ts",
    "src/loop.ts",
    "src/schedule.ts",
    "src/diagnosis.ts",
    "src/fallback.ts",
    "src/handover.ts",
    "src/authority.ts",
    "src/authority-sqlite.ts",
    "src/elected.ts",
    "src/elected-sqlite.ts",
    "src/admission.ts",
    "src/graph.ts",
    "src/graph-runner.ts",
    "src/node-types.ts",
    "src/graph-live.ts",
    "src/removal.ts",
    "src/canary.ts",
    "src/rollout.ts",
    "src/thread.ts",
    "src/liveness.ts",
    // the liveness check starts these files as worker threads, thus no import names them
    "src/liveness/worker.ts",
    "src/liveness/round.ts",
    "src/file-log.ts",
    "src/day-log.ts",
    "src/read-keep.ts",
  ],
  // Each module of src/ is a file of build/. A bundle of a caller then drops each module that it
  // does not import. A shared chunk joins modules into one file, and the bundle keeps all of it.
  unbundle: true,
  outDir: "build",
  format: "esm",
  platform: "neutral",
  target: "es2022",
  dts: { sourcemap: false },
  sourcemap: true,
});
