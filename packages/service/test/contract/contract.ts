// The service contract as data. `contract/service-contract.json` is the output of `serviceContract()`. An implementation
// in another language reads that file only, thus each rule that it needs is in the file.
//
// Two kinds of data are here. The names, the sequences and the machines come from the code of the package, thus the file
// changes with them. The vectors and the scenarios are written by hand, with their answers. The test
// `src/service-contract.test.ts` gives them to the Node.js implementation, which must give the same answers.

import type { Meter } from "@opentelemetry/api";
import type { Backoff } from "../../src/backoff.ts";
import type { CooperativeFloor, Gate, RepeatSignal, ServiceDescription, Step } from "../../src/description.ts";
import { FORMAT } from "../../src/description.ts";
import type { ProbeKind } from "../../src/health.ts";
import { PROBE_KINDS } from "../../src/http/probes.ts";
import type { LifecycleState } from "../../src/lifecycle.ts";
import { STAGES } from "../../src/lifecycle.ts";
import { loopInstruments } from "../../src/loop-metrics.ts";
import { drainMachine, LOOP_MACHINE, MACHINES } from "../../src/machines.ts";
import { DURATION_FRACTIONS, EPISODES_KEPT } from "../../src/metrics.ts";
import { SERVICE_METER, SERVICE_TRACER, tracedCallContext } from "../../src/otel.ts";
import type { ExitSignal, ExitTrigger } from "../../src/process.ts";
import { EXIT_SIGNALS, PARENT_POLL_MS, PROCESS_TRIGGERS } from "../../src/process.ts";
import { runnerInstruments } from "../../src/runner-metrics.ts";
import type { FailsBy, Poll, Timing } from "../../src/timing.ts";

/** This text is the name and the version of the format of the contract. */
export const CONTRACT_FORMAT = "mark1russell7.service-contract/1";

const s = (value: number) => ({ value, unit: "s" });

// a record of each member of a type: a new member that is not here is an error of the type check
const STATES = Object.keys({ starting: true, running: true, draining: true, exited: true } satisfies Record<LifecycleState, true>);
const STEPS = Object.keys({ dial: true, "local-state": true, "round-trip": true, checkout: true, progress: true, topology: true, latency: true } satisfies Record<Step, true>);
const GATES = Object.keys({ readiness: true, liveness: true } satisfies Record<Gate, true>);

/** A span is the least and the most time, in seconds. */
type Seconds = readonly [least: number, most: number];

/** A step of a scenario is an action on the service, or an observation of it. The steps go in their sequence. */
export type ScenarioStep =
  | { readonly wait: number }
  | { readonly check: "db" | "cache"; readonly becomes: "ok" | "error" | "timeout" }
  | { readonly signal: ExitSignal }
  | { readonly probe: ProbeKind; readonly controller?: string; readonly status: 200 | 503 }
  /** A request that holds does not end by itself, and it ignores its abort. Its answer is in `answers`, at the end. */
  | { readonly request: string; readonly route: string; readonly holds: boolean };

/** A scenario is one life of the reference service, with what an observer outside its code sees. */
export interface Scenario {
  readonly name: string;
  readonly given?: { readonly connectFails?: "db" | "cache"; readonly onRepeatSignal?: RepeatSignal; readonly exitCodes?: Partial<Record<ExitTrigger, number>> };
  readonly steps: readonly ScenarioStep[];
  /** These are the uses of the parts of the service, in their sequence. */
  readonly parts: readonly string[];
  /** These are the phases that the shutdown enters, in their sequence. */
  readonly phases: readonly string[];
  /** These are the answers of the requests, in the sequence of the requests: `done`, or the status that the caller gets. */
  readonly answers: readonly ("done" | 503 | 500)[];
  readonly exit: {
    readonly code: number;
    /** This span is the time from the first signal to the exit, in milliseconds. It is null for a life without a signal. */
    readonly afterMs: readonly [least: number, most: number] | null;
  };
}

const STARTED = ["listen health", "connect db", "connect cache", "start http"];
const STOPPED = ["stop intake http", "drain http", "close http", "close cache", "close db", "close health"];
const PHASES = STAGES.filter((stage) => stage !== "flush the output");

const SCENARIOS: readonly Scenario[] = [
  {
    name: "a clean life: SIGTERM stops each part in the reverse sequence, and the exit code is 0",
    steps: [
      { probe: "startup", status: 200 },
      { probe: "readiness", status: 200 },
      { probe: "liveness", status: 200 },
      { signal: "SIGTERM" },
      { wait: 500 },
      { probe: "readiness", status: 503 },
      { probe: "liveness", status: 200 },
      { probe: "report", status: 200 },
    ],
    parts: [...STARTED, ...STOPPED],
    phases: PHASES,
    answers: [],
    // the phase "fail readiness" holds for its cap of 1 s, and the caps of the seven phases have the sum 10 s
    exit: { code: 0, afterMs: [1000, 10_000] },
  },
  {
    name: "a dependency that refuses its connection: only the parts that started stop, and the exit code is 1",
    given: { connectFails: "cache" },
    steps: [],
    parts: ["listen health", "connect db", "close db", "close health"],
    phases: PHASES,
    answers: [],
    exit: { code: 1, afterMs: null },
  },
  {
    name: "a dependency that fails and recovers: its controller only, in the spans of the checks, and the service stays alive",
    steps: [
      { check: "db", becomes: "error" },
      // 3 polls of 1 s with a jitter of 20 % fail in 1.6 s to 3.6 s
      { wait: 1500 },
      { probe: "readiness", status: 200 },
      { wait: 2200 },
      { probe: "readiness", status: 503 },
      { probe: "readiness", controller: "api", status: 503 },
      { probe: "readiness", controller: "stats", status: 200 },
      { probe: "liveness", status: 200 },
      { check: "db", becomes: "ok" },
      // one pass recovers in 1.2 s at the most
      { wait: 1300 },
      { probe: "readiness", status: 200 },
      { probe: "readiness", controller: "api", status: 200 },
      { signal: "SIGTERM" },
    ],
    parts: [...STARTED, ...STOPPED],
    phases: PHASES,
    answers: [],
    exit: { code: 0, afterMs: [1000, 10_000] },
  },
  {
    name: "requests at the shutdown: served before the intake stops, refused after it, and cut at the end of the drain",
    steps: [
      { request: "api", route: "GET /things", holds: true },
      { request: "api", route: "POST /things", holds: true },
      { signal: "SIGTERM" },
      { wait: 500 },
      { request: "api", route: "GET /things", holds: false },
      { wait: 1000 },
      { request: "api", route: "GET /things", holds: false },
    ],
    parts: [...STARTED, ...STOPPED],
    phases: PHASES,
    // an idempotent route that the shutdown cuts answers 503, which a caller can send again. Another route answers 500
    answers: [503, 500, "done", 503],
    // the hold of 1 s, and then the whole drain of 4 s
    exit: { code: 0, afterMs: [5000, 10_000] },
  },
  {
    name: "a second signal with the policy ignore: the shutdown continues, and the exit code is 0",
    steps: [{ signal: "SIGTERM" }, { wait: 500 }, { signal: "SIGINT" }],
    parts: [...STARTED, ...STOPPED],
    phases: PHASES,
    answers: [],
    exit: { code: 0, afterMs: [1000, 10_000] },
  },
  {
    name: "a second signal with the policy exit: the process ends at once, and the exit code is 1",
    given: { onRepeatSignal: "exit" },
    steps: [{ signal: "SIGTERM" }, { wait: 500 }, { signal: "SIGTERM" }],
    parts: STARTED,
    phases: ["fail readiness"],
    answers: [],
    exit: { code: 1, afterMs: [500, 1000] },
  },
  {
    name: "a declared exit code of a trigger: the first trigger gives the code",
    given: { exitCodes: { SIGINT: 130 } },
    steps: [{ signal: "SIGINT" }, { wait: 500 }, { signal: "SIGTERM" }],
    parts: [...STARTED, ...STOPPED],
    phases: PHASES,
    answers: [],
    exit: { code: 130, afterMs: [1000, 10_000] },
  },
  {
    name: "a dependency that gives no answer: each check ends at its timeout, and the readiness fails in the span of the timeouts",
    steps: [
      { check: "db", becomes: "timeout" },
      // 3 polls of 1 s with a jitter of 20 % and a timeout of 0.4 s fail in 2 s to 4 s
      { wait: 1900 },
      { probe: "readiness", status: 200 },
      { wait: 2200 },
      { probe: "readiness", status: 503 },
      { probe: "readiness", controller: "stats", status: 200 },
      { probe: "liveness", status: 200 },
      { check: "db", becomes: "ok" },
      { wait: 1300 },
      { probe: "readiness", status: 200 },
      { signal: "SIGTERM" },
    ],
    parts: [...STARTED, ...STOPPED],
    phases: PHASES,
    answers: [],
    exit: { code: 0, afterMs: [1000, 10_000] },
  },
];

/** A backoff vector gives a policy, a try and a random number, with the delay and its band in milliseconds. */
export interface BackoffVector {
  readonly policy: Backoff;
  readonly attempt: number;
  readonly random: number;
  readonly delay: number;
  readonly band: readonly [low: number, high: number];
}

const DOUBLES: Backoff = { base: 100, factor: 2, cap: 1000 };
const HALF: Backoff = { base: 200, factor: 2, cap: 5000, jitter: { kind: "subtract", fraction: 0.5 } };
const FULL: Backoff = { base: 100, factor: 2, jitter: { kind: "subtract", fraction: 1 } };
const ADDS: Backoff = { base: 100, factor: 2, cap: 2000, jitter: { kind: "add", amount: 100 } };

const BACKOFF_VECTORS: readonly BackoffVector[] = [
  { policy: DOUBLES, attempt: 1, random: 0.5, delay: 100, band: [100, 100] },
  { policy: DOUBLES, attempt: 4, random: 0.5, delay: 800, band: [800, 800] },
  { policy: DOUBLES, attempt: 5, random: 0.5, delay: 1000, band: [1000, 1000] },
  { policy: { base: 500, factor: 1 }, attempt: 7, random: 0, delay: 500, band: [500, 500] },
  { policy: { base: 50 }, attempt: 3, random: 0, delay: 200, band: [200, 200] },
  { policy: { base: 0 }, attempt: 9, random: 0.5, delay: 0, band: [0, 0] },
  { policy: HALF, attempt: 3, random: 0, delay: 800, band: [400, 800] },
  { policy: HALF, attempt: 3, random: 0.5, delay: 600, band: [400, 800] },
  { policy: HALF, attempt: 6, random: 0.5, delay: 3750, band: [2500, 5000] },
  { policy: FULL, attempt: 2, random: 0.25, delay: 150, band: [0, 200] },
  { policy: ADDS, attempt: 1, random: 0.5, delay: 150, band: [100, 200] },
  // the cap limits the backoff, and the jitter comes after it
  { policy: ADDS, attempt: 6, random: 0.25, delay: 2025, band: [2000, 2100] },
];

/** Each of these policies has a value that the delays cannot use, thus an implementation refuses it before the start. */
const BACKOFF_REFUSED: readonly Backoff[] = [
  { base: -1 },
  { base: 100, factor: 0.5 },
  { base: 100, cap: 50 },
  { base: 100, jitter: { kind: "subtract", fraction: 1.5 } },
  { base: 100, jitter: { kind: "add", amount: -1 } },
];

/** A span vector gives a policy, a poll and the way that the step fails, with the two spans in seconds. */
export interface SpanVector {
  readonly timing: Timing;
  readonly poll: Poll;
  readonly by: FailsBy;
  readonly fail: Seconds;
  readonly recover: Seconds;
}

const POLL_5: Poll = { interval: s(5), jitter: 0.2, timeout: s(4) };
const DEBOUNCE_3: Timing = { type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 };
const DEBOUNCE_1: Timing = { type: "debounce", interval: s(5), failAfter: 1, recoverAfter: 2 };
const POLL_10: Poll = { interval: s(10), jitter: 0.5, timeout: s(2) };
const WINDOW_30: Timing = { type: "window", failAfter: s(30) };
const WINDOW_30_20: Timing = { type: "window", failAfter: s(30), recoverAfter: s(20) };

const SPAN_VECTORS: readonly SpanVector[] = [
  { timing: DEBOUNCE_3, poll: POLL_5, by: "error", fail: [8, 18], recover: [0, 6] },
  { timing: DEBOUNCE_3, poll: POLL_5, by: "timeout", fail: [12, 22], recover: [0, 6] },
  // the first poll of a hang fails at its timeout, and each later poll fails at once
  { timing: DEBOUNCE_3, poll: POLL_5, by: "hang", fail: [8, 18], recover: [0, 6] },
  { timing: DEBOUNCE_1, poll: POLL_5, by: "error", fail: [0, 6], recover: [4, 12] },
  { timing: DEBOUNCE_1, poll: POLL_5, by: "hang", fail: [4, 10], recover: [4, 12] },
  { timing: WINDOW_30, poll: POLL_10, by: "error", fail: [30, 45], recover: [0, 15] },
  { timing: WINDOW_30, poll: POLL_10, by: "hang", fail: [32, 47], recover: [0, 15] },
  { timing: WINDOW_30_20, poll: POLL_10, by: "timeout", fail: [32, 47], recover: [20, 35] },
];

/** An abort vector gives the cap of the drain and the cooperative window, with the time of the abort after the drain starts. */
export interface AbortVector {
  readonly capMs: number;
  readonly window: { readonly value: number | "infinite"; readonly unit: string };
  readonly floor: CooperativeFloor;
  readonly atMs: number;
}

const ABORT_VECTORS: readonly AbortVector[] = [
  { capMs: 4000, window: s(1), floor: "half", atMs: 3000 },
  { capMs: 4000, window: s(3), floor: "half", atMs: 2000 },
  { capMs: 4000, window: s(3), floor: "none", atMs: 1000 },
  { capMs: 4000, window: { value: "infinite", unit: "s" }, floor: "half", atMs: 2000 },
  { capMs: 4000, window: { value: "infinite", unit: "s" }, floor: "none", atMs: 0 },
];

/** These statuses of a receiver ask for the same records again. They are the list of the OTLP specification. */
const RETRIED = [429, 502, 503, 504];

/** An instrument is one metric: its kind, its unit, the bounds of its buckets and the attributes that its points can have. */
export interface Instrument {
  readonly name: string;
  readonly kind: "counter" | "up-down counter" | "gauge" | "histogram";
  readonly unit: string;
  readonly bounds?: readonly number[];
  readonly attributes: readonly string[];
}

const LOOP = ["loop.name", "loop.lane"];
const HTTP = ["http.request.method", "http.response.status_code", "url.scheme", "error.type"];

/** The attributes of the points of each metric. The instruments themselves do not name them, thus this record does. */
const ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  "loop.rounds": LOOP,
  "loop.failures": [...LOOP, "error.type"],
  "loop.skipped": [...LOOP, "loop.skip.cause"],
  "loop.deferred": LOOP,
  "loop.lateness": LOOP,
  "loop.round.duration": [...LOOP, "error.type"],
  "loop.inflight": LOOP,
  "pool.wait.duration": ["pool.name"],
  "pool.job.duration": ["pool.name", "pool.job.outcome", "error.type"],
  "pool.queue.length": ["pool.name"],
  "pool.jobs.active": ["pool.name"],
  "pool.size": ["pool.name"],
  "service.part.restarts": ["service.part.group", "service.part.name", "service.part.restart.cause"],
  "http.server.request.duration": [...HTTP, "http.route", "network.protocol.version"],
  "http.client.request.duration": [...HTTP, "server.address", "server.port"],
};

/** This function gives each instrument that the runner makes, from a meter that only keeps the names. */
const instruments = (): Instrument[] => {
  const made: Instrument[] = [];
  const maker =
    (kind: Instrument["kind"]) =>
    (name: string, options: { readonly unit?: string; readonly advice?: { readonly explicitBucketBoundaries?: readonly number[] } } = {}) => {
      const bounds = options.advice?.explicitBucketBoundaries;
      made.push({ name, kind, unit: options.unit ?? "", ...(bounds === undefined ? {} : { bounds: [...bounds] }), attributes: ATTRIBUTES[name] ?? [] });
      return { addCallback: () => {}, removeCallback: () => {}, add: () => {}, record: () => {} };
    };
  const meter = {
    createCounter: maker("counter"),
    createUpDownCounter: maker("up-down counter"),
    createObservableGauge: maker("gauge"),
    createHistogram: maker("histogram"),
  } as unknown as Meter;
  loopInstruments(meter);
  runnerInstruments(meter);
  tracedCallContext({ meter });
  // the gRPC client is a part of the Node.js package, and a service in another language does not need it
  return made.filter((each) => !each.name.startsWith("rpc."));
};

/** This function gives the whole contract. `reference` is the declaration of the service that the scenarios use. */
export const serviceContract = (reference: ServiceDescription) => ({
  format: CONTRACT_FORMAT,
  about:
    "The contract of a service, for an implementation in any language. The machines give the states, the vectors give inputs with their answers, and the scenarios give whole lives of the reference service. docs/SERVICE-CONTRACT.md tells how to read this file.",
  declaration: { format: FORMAT, reference },
  lifecycle: {
    states: STATES,
    startup: ["the health server", "each dependency, in its sequence", "each transport, in its sequence", "one warm-up sweep of each check", "the startup gate opens"],
    stages: STAGES,
    holds: ["fail readiness"],
    needs: [
      { part: "a transport or a controller", stages: ["stop intake", "drain"] },
      { part: "a transport", stages: ["close transports"] },
      { part: "a check", stages: ["stop the poller"] },
      { part: "a dependency with a connection", stages: ["tear down dependencies"] },
      { part: "a health server", stages: ["close the health server"] },
    ],
    dependenciesClose: "in the reverse sequence of their connection",
    serviceSignalAbortsAfter: "stop the poller",
    cooperativeAbort: { rule: "max(cap - window, floor), with floor = cap / 2 for half and 0 for none", vectors: ABORT_VECTORS },
    triggers: { signals: EXIT_SIGNALS, optIn: PROCESS_TRIGGERS, parentPollMs: PARENT_POLL_MS },
    triggerInStartup: "the shutdown starts after the startup ends",
    repeatSignal: { ignore: "no effect", exit: "the process exits at once with the code 1" },
    exitCode: ["the code of the first exit request that gives one, when it is not 0", "1 after an error, a failed startup or a phase that did not end in its cap", "0"],
    requests: {
      starting: { refused: 503, retryable: true },
      intakeStopped: { refused: 503, retryable: true },
      cutBeforeTheFirstItem: { idempotent: 503, other: 500 },
      cutAfterTheFirstItem: "in-band, as the last item of the stream",
    },
  },
  checks: {
    steps: STEPS,
    gates: GATES,
    latchStarts: { readiness: "tripped", liveness: "released" },
    probes: {
      kinds: PROBE_KINDS,
      paths: PROBE_KINDS.map((kind) => `/${kind}`),
      controllerPath: "/readiness/<controller>",
      contentType: "application/health+json",
      pass: 200,
      fail: 503,
      reportIsAlways: 200,
      body: ["status", "service", "probe", "controller", "verdict"],
      startsNoCheck: true,
    },
    spans: { unit: "s", vectors: SPAN_VECTORS },
    durations: { fractionsOfTheTimeout: DURATION_FRACTIONS, episodesKept: EPISODES_KEPT },
  },
  loops: { lateness: "the real start of a round minus its planned start, and not less than 0", oneMachineFor: "each lane of a loop" },
  backoff: {
    unit: "ms",
    firstAttempt: 1,
    rule: "backoff = min(base * factor^(attempt - 1), cap)",
    defaults: { factor: 2, cap: "infinite", jitter: "none" },
    jitter: { none: "backoff", subtract: "backoff * (1 - fraction * random)", add: "backoff + amount * random" },
    random: "a number from 0 up to 1, and 1 is not in the range",
    vectors: BACKOFF_VECTORS,
    refused: BACKOFF_REFUSED,
  },
  telemetry: {
    scope: { tracer: SERVICE_TRACER, meter: SERVICE_METER },
    metrics: instruments(),
    spans: [
      {
        of: "a request that the server answers",
        name: "<method> <route>, or <method> without a route",
        kind: "SERVER",
        parent: "the trace of the caller",
        attributes: ["http.request.method", "url.path", "url.scheme", "network.protocol.version", "http.route", "http.response.status_code", "error.type"],
      },
      { of: "a round of a loop", name: "<loop> round", kind: "INTERNAL", parent: "none: a new trace with a link to its cause", attributes: ["loop.name", "loop.lane", "loop.round", "error.type"] },
      { of: "the startup, which is the cause of each loop", name: "<service> start", kind: "INTERNAL", parent: "none: a new trace", attributes: ["error.type"] },
    ],
    errorType: { timeout: "a round past its timeout", blocked: "a round that did not start, because its lane was busy", unproved: "a round with no proof", _OTHER: "a failure with no class of its own" },
    export: { protocol: "OTLP", variable: "OTEL_EXPORTER_OTLP_ENDPOINT", without: "nothing leaves the process", retried: RETRIED, refused: "each other status that is not 2xx drops the records of its request, because the receiver refuses them again. The later records go in a new request" },
  },
  machines: { ...MACHINES, loop: LOOP_MACHINE, drain: drainMachine(reference) },
  scenarios: SCENARIOS,
});

/** The contract as an implementation reads it. */
export type ServiceContract = ReturnType<typeof serviceContract>;
