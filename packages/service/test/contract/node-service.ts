// The reference service of `contract/service-contract.json` as a program of Node.js. The suite `process-suite.ts` starts it
// with the rules of `contract/service-process.json`, as it starts a program in another language. Node strips the types of
// the source of the package, thus the program needs no build.

import { writeSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { valueIn } from "@mark1russell7/quantity";
import { backoffBand, backoffDelay, backoffProblems } from "../../src/backoff.ts";
import { handle, httpTransport, probeServer } from "../../src/http.ts";
import { cooperativeAbortAt, service, workerLoop } from "../../src/index.ts";
import type { TransportImpl } from "../../src/lifecycle.ts";
import { failSpan, recoverSpan } from "../../src/timing.ts";
import type { Scenario } from "./contract.ts";
import type { Break, VectorLine } from "./process-suite.ts";

const s = (value: number) => ({ value, unit: "s" });
const ms = (value: number) => ({ value, unit: "ms" });
/** This is the fault of a broken copy, or undefined. The suite must find a difference for each fault of `BREAKS`. */
const broken = process.env["SERVICE_BREAK"] as Break | undefined;
/** This function writes one line with no buffer, thus the last line before an exit is not lost. */
const line = (value: object): void => {
  writeSync(1, `${JSON.stringify(value)}\n`);
};
const portOf = (server: Server): number => (server.address() as AddressInfo).port;
const lines = () => createInterface({ input: process.stdin });

/** This function answers the vectors of the contract with the pure functions of the package. */
const answerOf = (given: VectorLine): object => {
  switch (given.kind) {
    case "delay": {
      const { low, high } = backoffBand(given.policy, given.attempt);
      return { delay: backoffDelay(given.policy, broken === "backoff" ? given.attempt + 1 : given.attempt, () => given.random), band: [low, high] };
    }
    case "refuse":
      return { refused: backoffProblems(given.policy).length > 0 };
    case "spans": {
      const seconds = ({ min, max }: ReturnType<typeof failSpan>) => [valueIn(min, "s"), valueIn(max, "s")];
      return { fail: seconds(failSpan(given.timing, given.poll, given.by)), recover: seconds(recoverSpan(given.timing, given.poll, given.by)) };
    }
    case "abort":
      return { atMs: cooperativeAbortAt(given.capMs, given.window, given.floor) };
  }
};

/** This function declares the reference service and starts it. */
const serve = async (): Promise<void> => {
  const given = JSON.parse(process.env["SERVICE_GIVEN"] ?? "{}") as NonNullable<Scenario["given"]>;
  const state: Record<string, string> = { db: "ok", cache: "ok" };
  const dependency = (name: "db" | "cache") => ({
    connect: () => {
      if (given.connectFails === name) throw new Error(`${name} refused the connection`);
      line({ part: `connect ${name}` });
    },
    close: () => line({ part: `close ${name}` }),
  });
  const check = (name: "db" | "cache") => async (signal: AbortSignal) => {
    if (state[name] === "ok") return;
    // a step that gets no answer waits for its abort
    if (state[name] === "timeout") await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    throw new Error(`${name} does not answer`);
  };

  const web = createServer();
  const transport = httpTransport(web, { server_idle_close: s(5), server_idle_sweep_interval: s(0.2), server_retry_after: s(1) }, {
    listen: { port: Number(process.env["PORT"] ?? 0), host: "127.0.0.1" },
  });
  // the work ignores its abort, thus only the cut at the end of the drain answers the request
  const held = (): Promise<never> => new Promise(() => {});
  for (const [controller, route] of [["api", "GET /things"], ["api", "POST /things"], ["api", "POST /charges"], ["stats", "GET /stats"]] as const)
    transport.mount(handle(controller, route, (req) => (req.headers["x-hold"] === undefined ? { route } : held())));
  const http: TransportImpl = {
    start: async (signal, life, part) => {
      await transport.start(signal, life, part);
      line({ part: "start http", port: portOf(web) });
    },
    stopIntake: () => {
      line({ part: "stop intake http" });
      return transport.stopIntake();
    },
    drain: (deadline, signal) => {
      line({ part: "drain http" });
      return transport.drain(deadline, signal);
    },
    inFlight: () => transport.inFlight(),
    close: () => {
      line({ part: "close http" });
      return transport.close();
    },
  };
  const probes = probeServer({ port: Number(process.env["HEALTH_PORT"] ?? 0), host: "127.0.0.1", server_retry_after: s(1) });

  const poll = { interval: s(1), jitter: 0.2, timeout: s(broken === "check timeout" ? 30 : 0.4) };
  const declared = service("svc");
  const db = () => declared.dependency("db", { system: null, knobs: {}, operations: { SELECT: { idempotent: true }, INSERT: { idempotent: false } } }, dependency("db"));
  const cache = () => declared.dependency("cache", { system: null, knobs: {}, operations: { GET: { idempotent: true } } }, dependency("cache"));
  for (const add of broken === "sequence" ? [cache, db] : [db, cache]) add();
  const svc = declared
    .server("http", transport.knobs, http)
    .healthServer({
      listen: async (health) => {
        await probes.listen(health);
        line({ part: "listen health", port: portOf(probes.server) });
      },
      close: () => {
        line({ part: "close health" });
        return probes.close();
      },
    })
    .check({ name: "db.round-trip", dependency: "db", step: "round-trip", ownConnection: true, gates: "readiness", poll }, check("db"))
    .check({ name: "cache.round-trip", dependency: "cache", step: "round-trip", ownConnection: true, gates: "readiness", poll }, check("cache"))
    .readiness({ type: "debounce", interval: s(1), failAfter: broken === "readiness" ? 1 : 3, recoverAfter: 1 })
    .liveness({ type: "window", failAfter: s(5) })
    .startup(s(10))
    .onRepeatSignal(broken === "repeat" ? "ignore" : (given.onRepeatSignal ?? "ignore"))
    .cooperativeWindow(s(1));
  svc
    .controller("api")
    .requires("db")
    .route("GET /things", { idempotent: true })
    .route("POST /things", { idempotent: broken === "cut" })
    .route("POST /charges", { idempotent: { key: "Idempotency-Key", window: s(1) } });
  svc.controller("stats").requires("cache").route("GET /stats", { idempotent: true });
  const caps = { "fail readiness": broken === "hold" ? 0.1 : 1, "stop intake": 1, drain: 4, "close transports": 1, "stop the poller": 1, "tear down dependencies": 1, "close the health server": 1 } as const;
  for (const [stage, cap] of Object.entries(caps)) svc.phase(stage as keyof typeof caps, s(cap));
  if (process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]) {
    // without this phase, the process exits before the last spans and metrics leave
    if (broken !== "flush") svc.phase("flush the output", s(1));
    // the loop is for the telemetry only, thus a life with no receiver does not have it
    let rounds = 0;
    const sweep = workerLoop(
      { worker_sleep: ms(50), unit_processing_time: ms(broken === "round timeout" ? 30_000 : 100), retry_base: ms(100), retry_cap: s(1), close_bound: s(1), concurrency: { value: 1, unit: "count" } },
      {
        iteration: async ({ signal }) => {
          rounds += 1;
          line({ round: rounds });
          // the second round has more work than its timeout permits
          if (rounds === 2) await sleep(1000, undefined, { signal });
        },
      },
    );
    svc.worker("sweep", sweep.knobs, sweep);
  }
  if (broken !== "exit code") for (const [trigger, code] of Object.entries(given.exitCodes ?? {})) svc.exitCode(trigger as "SIGINT", code);

  lines().on("line", (text) => {
    const change = JSON.parse(text) as { readonly check: string; readonly becomes: string };
    state[change.check] = change.becomes;
    line(change);
  });
  await svc.run({
    record: (event) => {
      if (event.machine === "drain" && event.from !== event.to && event.to !== "done") line({ phase: event.to });
    },
  });
};

if (process.argv[2] === "vectors") for await (const text of lines()) line(answerOf(JSON.parse(text) as VectorLine));
else await serve();
