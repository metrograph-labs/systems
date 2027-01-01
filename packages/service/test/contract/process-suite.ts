// The suite of the service contract for a real process. It starts any program that keeps the rules of
// `contract/service-process.json`, gives it the scenarios and the vectors of `contract/service-contract.json`, and tells each
// difference. The Node.js program `node-service.ts` is its first subject. A program in another language is the next one.
//
// A difference is a sentence, not an exception. Thus a test can also hold that a broken program gives a difference.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { startScriptedServer } from "@mark1russell7/rigor-testkit/http";
import type { CooperativeFloor } from "../../src/description.ts";
import type { Extent } from "@mark1russell7/quantity";
import type { Backoff } from "../../src/backoff.ts";
import type { FailsBy, Poll, Timing } from "../../src/timing.ts";
import type { Scenario, ScenarioStep, ServiceContract } from "./contract.ts";

/** A subject is a program that serves the reference declaration. */
export interface Subject {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  /** These variables go to the program with the variables of the suite. */
  readonly env?: Readonly<Record<string, string>>;
}

/** A vector line is one question to the pure functions of a program. */
export type VectorLine =
  | { readonly kind: "delay"; readonly policy: Backoff; readonly attempt: number; readonly random: number }
  | { readonly kind: "refuse"; readonly policy: Backoff }
  | { readonly kind: "spans"; readonly timing: Timing; readonly poll: Poll; readonly by: FailsBy }
  | { readonly kind: "abort"; readonly capMs: number; readonly window: Extent; readonly floor: CooperativeFloor };

/** A fault of a broken copy, with what the suite must find. */
export interface Fault {
  /** The part of the suite that finds it: the number of a scenario, or one of the other parts. */
  readonly part: number | "vectors" | "telemetry" | "export" | "start";
  /** One of the differences matches this text. Another difference does not show that the suite found the fault. */
  readonly shows: RegExp;
  /** The subject with this fault. Without it, each subject has the fault. */
  readonly only?: string;
}

/** These are the faults of a broken copy. A suite that passes each program shows nothing, thus each fault must give its difference. */
export const BREAKS = {
  sequence: { part: 0, shows: /^the parts: / },
  hold: { part: 0, shows: /^the time to the exit: / },
  readiness: { part: 2, shows: /^\/readiness after \d+ ms: 503, and the contract has 200$/ },
  cut: { part: 3, shows: /^the answers: / },
  repeat: { part: 5, shows: /^the exit code: 0, and the contract has 1$/ },
  "exit code": { part: 6, shows: /^the exit code: 0, and the contract has 130$/ },
  // a program that waits for its hung check does not fail. A program that counts each later poll as a failure does not recover
  "check timeout": { part: 7, shows: /^\/readiness after \d+ ms: (200, and the contract has 503|503, and the contract has 200)$/ },
  backoff: { part: "vectors", shows: /^\{"kind":"delay"/ },
  flush: { part: "telemetry", shows: /^no span GET \/things / },
  "round timeout": { part: "telemetry", shows: /^the metric loop\.failures: / },
  // the exporter of OpenTelemetry has no such fault to select
  resend: { part: "export", shows: /^after the status 400: the span GET \/things came again/, only: "Rust" },
  // the package of Node.js makes this span itself, thus a program cannot select the fault
  "start error": { part: "start", shows: /^the span of the startup, its attributes: /, only: "Rust" },
} as const satisfies Readonly<Record<string, Fault>>;
export type Break = keyof typeof BREAKS;

/** The time above an upper bound that the suite permits, in milliseconds: `tolerance.late` of the process rules. */
export const LATE_MS = 1000;
/** A program that does not reach a point of its life in this time is a difference. */
const PATIENCE_MS = 20_000;

/**
 * This function waits for the whole time on the clock of `performance.now()`. One timer of Node.js can end up to 2 ms early on
 * that clock, and then a signal of a scenario comes before its time.
 */
const sleep = async (ms: number): Promise<void> => {
  const end = performance.now() + ms;
  do await new Promise((resolve) => setTimeout(resolve, Math.ceil(Math.max(0, end - performance.now()))));
  while (performance.now() < end);
};

type Line = Readonly<Record<string, unknown>>;

/** A running subject: its lines, its ports and its end. */
export interface Running {
  readonly child: ChildProcess;
  readonly lines: readonly Line[];
  /** This time is the start of the process, on the clock of `performance.now()`. */
  readonly startedAt: number;
  /** This method waits for the first line that `matches` accepts. It gives undefined when the program ends first. */
  until(matches: (line: Line) => boolean): Promise<Line | undefined>;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly at: number }>;
}

/** This function starts a subject, and keeps each line of its output. */
export const startSubject = (subject: Subject, env: Readonly<Record<string, string>> = {}, args: readonly string[] = []): Running => {
  // the telemetry of the suite itself must not go to the program
  const { OTEL_EXPORTER_OTLP_ENDPOINT: _endpoint, SERVICE_GIVEN: _given, ...own } = process.env;
  const startedAt = performance.now();
  const child = spawn(subject.command, [...subject.args, ...args], {
    env: { ...own, PORT: "0", HEALTH_PORT: "0", ...subject.env, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  child.stdin!.on("error", () => {}); // a program that ended reads no more input
  const lines: Line[] = [];
  const waiting = new Set<() => void>();
  const wake = (): void => waiting.forEach((each) => each());
  createInterface({ input: child.stdout! }).on("line", (text) => {
    lines.push(JSON.parse(text) as Line);
    wake();
  });
  let ended = false;
  const exited = (async () => {
    const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
    const at = performance.now();
    if (!child.stdout!.readableEnded) await once(child.stdout!, "close");
    ended = true;
    wake();
    return { code, signal, at };
  })();
  return {
    child,
    lines,
    startedAt,
    exited,
    until: (matches) =>
      new Promise((resolve, reject) => {
        const late = setTimeout(() => {
          waiting.delete(look);
          reject(new Error(`${subject.name} wrote no such line in ${PATIENCE_MS} ms: ${JSON.stringify(lines)}`));
        }, PATIENCE_MS);
        const look = (): void => {
          const line = lines.find(matches);
          if (line === undefined && !ended) return;
          clearTimeout(late);
          waiting.delete(look);
          resolve(line);
        };
        waiting.add(look);
        look();
      }),
  };
};

/** The answer to one request of the suite. */
export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: string;
}

/** This function sends one request on a connection of its own. It gives null for a refused connection. */
export const ask = (port: number, method: string, path: string, headers: Readonly<Record<string, string>> = {}): Promise<Answer | null> =>
  new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
      response.on("error", reject);
    });
    sent.on("error", (error: NodeJS.ErrnoException) => (error.code === "ECONNREFUSED" ? resolve(null) : reject(error)));
    sent.end();
  });

/** What an observer of a life saw. */
export interface Seen {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** This time is from the first signal to the exit, in milliseconds. It is null for a life without a signal. */
  readonly afterMs: number | null;
  readonly parts: readonly string[];
  readonly phases: readonly string[];
  readonly answers: readonly ("done" | number)[];
  /** These sentences are the probes that gave a wrong answer. */
  readonly probes: readonly string[];
}

/** This function tells each difference of a life and its scenario. An empty list means that the life keeps the contract. */
export const differencesOf = (scenario: Scenario, seen: Seen, late = LATE_MS): readonly string[] => {
  const found = [...seen.probes];
  const same = (what: string, expected: unknown, actual: unknown): void => {
    const [left, right] = [JSON.stringify(expected), JSON.stringify(actual)];
    if (left !== right) found.push(`${what}: ${right}, and the contract has ${left}`);
  };
  same("the parts", scenario.parts, seen.parts);
  same("the phases", scenario.phases, seen.phases);
  same("the answers", scenario.answers, seen.answers);
  same("the exit code", scenario.exit.code, seen.code);
  const span = scenario.exit.afterMs;
  if (span === null) same("the time to the exit", null, seen.afterMs);
  else if (seen.afterMs === null || seen.afterMs < span[0] || seen.afterMs > span[1] + late)
    found.push(`the time to the exit: ${seen.afterMs} ms, and the contract has ${span[0]} ms to ${span[1]} ms, and ${late} ms more for a late timer`);
  return found;
};

/** This function gives the scenario to a fresh process of the subject, and gives what an observer sees. */
export const live = async (subject: Subject, scenario: Scenario, contract: ServiceContract): Promise<Seen> => {
  const running = startSubject(subject, scenario.given === undefined ? {} : { SERVICE_GIVEN: JSON.stringify(scenario.given) });
  const probes: string[] = [];
  const answers: Promise<"done" | number>[] = [];
  let signalAt: number | null = null;
  try {
    const health = await running.until((line) => line["part"] === "listen health");
    // the startup ended when its gate is open. A startup that fails ends the process
    const open = async (): Promise<boolean> => {
      for (;;) {
        if (running.child.exitCode !== null || running.child.signalCode !== null) return false;
        const answer = await ask(health!["port"] as number, "GET", "/startup").catch(() => null);
        if (answer?.status === contract.checks.probes.pass) return true;
        if (performance.now() - running.startedAt > PATIENCE_MS) throw new Error(`${subject.name} did not end its startup`);
        await sleep(5);
      }
    };
    if (scenario.steps.length > 0 && health !== undefined && (await open())) {
      const http = (await running.until((line) => line["part"] === "start http"))!["port"] as number;
      // each wait counts from the planned end of the last wait, thus the time of a request does not move the later steps
      let planned = performance.now();
      const step = async (each: ScenarioStep): Promise<void> => {
        if ("wait" in each) {
          planned += each.wait;
          await sleep(Math.max(0, planned - performance.now()));
        } else if ("check" in each) {
          running.child.stdin!.write(`${JSON.stringify(each)}\n`);
          await running.until((line) => line["check"] === each.check && line["becomes"] === each.becomes);
          planned = performance.now();
        } else if ("signal" in each) {
          if (signalAt === null) planned = signalAt = performance.now();
          running.child.kill(each.signal);
        } else if ("probe" in each) {
          const path = `/${each.probe}${each.controller === undefined ? "" : `/${each.controller}`}`;
          const asked = performance.now();
          let answer = await ask(health["port"] as number, "GET", path);
          // a probe comes a short time after the upper bound of a span. Before the signal, a late timer of a poll gets the tolerance
          while (answer?.status !== each.status && signalAt === null && performance.now() - asked < LATE_MS) {
            await sleep(20);
            answer = await ask(health["port"] as number, "GET", path);
          }
          const type = String(answer?.headers["content-type"]);
          if (answer?.status !== each.status) probes.push(`${path} after ${Math.round(performance.now() - planned)} ms: ${answer?.status}, and the contract has ${each.status}`);
          else if (type !== contract.checks.probes.contentType) probes.push(`${path}: the type ${type}, and the contract has ${contract.checks.probes.contentType}`);
          else if (each.status === contract.checks.probes.fail && answer.headers["retry-after"] === undefined) probes.push(`${path}: a 503 with no Retry-After`);
          else {
            // the field controller is only for a probe of a controller, and the verdict is only for the report
            const only: Readonly<Record<string, boolean>> = { controller: each.controller !== undefined, verdict: each.probe === "report" };
            const body = JSON.parse(answer.body) as object;
            const missing = contract.checks.probes.body.filter((field) => only[field] !== false && !(field in body));
            if (missing.length > 0) probes.push(`${path}: the body has no ${missing.join(" and no ")}`);
          }
        } else {
          const [method, path] = each.route.split(" ") as [string, string];
          answers.push(ask(http, method, path, each.holds ? { "x-hold": "1" } : {}).then((answer) => (answer === null ? 503 : answer.status === 200 ? "done" : answer.status)));
          // the next step sees a request that the program has: the request goes before the signal
          await sleep(50);
        }
      };
      for (const each of scenario.steps) await step(each);
    }
    const late = setTimeout(() => running.child.kill("SIGKILL"), PATIENCE_MS);
    const end = await running.exited;
    clearTimeout(late);
    const valuesOfField = (name: string): string[] => running.lines.flatMap((line) => (typeof line[name] === "string" ? [line[name]] : []));
    return {
      code: end.code,
      signal: end.signal,
      afterMs: signalAt === null ? null : end.at - signalAt,
      parts: valuesOfField("part"),
      phases: valuesOfField("phase"),
      answers: await Promise.all(answers),
      probes,
    };
  } finally {
    running.child.kill("SIGKILL");
  }
};

const near = (left: unknown, right: unknown): boolean =>
  typeof left === "number" && typeof right === "number"
    ? Math.abs(left - right) < 1e-6
    : Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((each, at) => near(each, right[at]));

/** This function gives each vector of the contract with its answer. */
export const vectorsOf = (contract: ServiceContract): readonly { readonly given: VectorLine; readonly answer: Line }[] => [
  ...contract.backoff.vectors.map(({ policy, attempt, random, delay, band }) => ({ given: { kind: "delay", policy, attempt, random } as const, answer: { delay, band } })),
  ...contract.backoff.refused.map((policy) => ({ given: { kind: "refuse", policy } as const, answer: { refused: true } })),
  ...contract.backoff.vectors.map(({ policy }) => ({ given: { kind: "refuse", policy } as const, answer: { refused: false } })),
  ...contract.checks.spans.vectors.map(({ timing, poll, by, fail, recover }) => ({ given: { kind: "spans", timing, poll, by } as const, answer: { fail, recover } })),
  ...contract.lifecycle.cooperativeAbort.vectors.map(({ atMs, ...given }) => ({ given: { kind: "abort", ...given } as VectorLine, answer: { atMs } })),
];

/** This function gives the vectors of the contract to the subject, and tells each answer that is different. */
export const vectorDifferences = async (subject: Subject, contract: ServiceContract): Promise<readonly string[]> => {
  const vectors = vectorsOf(contract);
  const running = startSubject(subject, {}, ["vectors"]);
  running.child.stdin!.end(vectors.map(({ given }) => `${JSON.stringify(given)}\n`).join(""));
  const late = setTimeout(() => running.child.kill("SIGKILL"), PATIENCE_MS);
  const { code } = await running.exited;
  clearTimeout(late);
  const found = vectors.flatMap(({ given, answer }, at) => {
    const seen = running.lines[at] ?? {};
    return Object.entries(answer).every(([field, value]) => (typeof value === "boolean" ? seen[field] === value : near(value, seen[field])))
      ? []
      : [`${JSON.stringify(given)}: ${JSON.stringify(seen)}, and the contract has ${JSON.stringify(answer)}`];
  });
  return code === 0 ? found : [...found, `the exit code of the vectors: ${code}`];
};

interface OtlpAttribute {
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;
}
interface OtlpSpan {
  readonly name: string;
  readonly kind: number | string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly links?: readonly { readonly traceId: string; readonly spanId: string }[];
  readonly attributes?: readonly OtlpAttribute[];
  readonly status?: { readonly code?: number | string };
}
interface OtlpPoint {
  readonly attributes?: readonly OtlpAttribute[];
  readonly count?: number | string;
  readonly sum?: number;
  readonly explicitBounds?: readonly number[];
  readonly asInt?: number | string;
  readonly asDouble?: number;
}
interface OtlpMetric {
  readonly name: string;
  readonly unit?: string;
  readonly histogram?: { readonly dataPoints: readonly OtlpPoint[] };
  readonly sum?: { readonly isMonotonic?: boolean; readonly dataPoints: readonly OtlpPoint[] };
}
interface OtlpBody {
  readonly resourceSpans?: readonly { readonly resource: { readonly attributes: readonly OtlpAttribute[] }; readonly scopeSpans: readonly { readonly scope: { readonly name: string }; readonly spans: readonly OtlpSpan[] }[] }[];
  readonly resourceMetrics?: readonly { readonly scopeMetrics: readonly { readonly scope: { readonly name: string }; readonly metrics: readonly OtlpMetric[] }[] }[];
}

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PARENT = "b7ad6b7169203331";
const UNKNOWN_METHOD = "PURGE";
/** This value is `http.request.method` of a metric for a method that is not known: `telemetry.otherMethod` of the process rules. */
export const OTHER_METHOD = "_OTHER";
/** These values are fields of `loop` of the process rules: the loop that a program runs when it exports its telemetry. */
export const LOOP = { name: "sweep", timeoutMs: 100, slowRound: 2, backoffMs: 100 };
/** The suite stops the program after this round: a round that passed, the slow round and a round after its backoff. */
const LAST_ROUND = LOOP.slowRound + 1;

const attributesOf = (attributes: readonly OtlpAttribute[] = []): Readonly<Record<string, unknown>> =>
  Object.fromEntries(attributes.map(({ key, value }) => [key, value["stringValue"] ?? Number(value["intValue"] ?? value["doubleValue"])]));
const jsonText = (value: unknown): string => JSON.stringify(value) ?? "nothing";

/** This function tells each difference of the span of the startup. A startup that failed has the status ERROR and `error.type`. */
const startDifferences = (spans: readonly OtlpSpan[], failed: boolean): readonly string[] => {
  const starts = spans.filter(({ name }) => name === "svc start");
  const [span] = starts;
  if (span === undefined || starts.length > 1) return [`the spans of the startup: ${starts.length}, and the contract has 1`];
  const found: string[] = [];
  const same = (what: string, expected: unknown, actual: unknown): void => {
    if (jsonText(expected) !== jsonText(actual)) found.push(`the span of the startup, its ${what}: ${jsonText(actual)}, and the contract has ${jsonText(expected)}`);
  };
  same("kind", true, span.kind === 1 || span.kind === "SPAN_KIND_INTERNAL");
  same("parent", "", span.parentSpanId ?? "");
  // the class of the error is a name of the language, thus the suite compares the names of the attributes only
  same("attributes", failed ? ["error.type"] : [], (span.attributes ?? []).map(({ key }) => key));
  same("status ERROR", failed, span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR");
  return found;
};

/** This function tells each difference of the spans and of the metrics of the loop. */
const loopDifferences = (contract: ServiceContract, spans: readonly OtlpSpan[], metrics: readonly OtlpMetric[]): readonly string[] => {
  const found: string[] = [];
  const same = (what: string, expected: unknown, actual: unknown): void => {
    if (jsonText(expected) !== jsonText(actual)) found.push(`${what}: ${jsonText(actual)}, and the contract has ${jsonText(expected)}`);
  };
  const on = { "loop.name": LOOP.name, "loop.lane": 0 };
  const rounds = spans.filter(({ name }) => name === `${LOOP.name} round`).sort((left, right) => Number(BigInt(left.startTimeUnixNano) - BigInt(right.startTimeUnixNano)));
  if (rounds.length < LAST_ROUND) return [`the spans of the loop: ${rounds.length}, and the suite saw ${LAST_ROUND} rounds or more`];
  const starts = spans.filter(({ name }) => name === "svc start");
  found.push(...startDifferences(spans, false));
  for (const [at, span] of rounds.entries()) {
    const round = at + 1;
    const name = `the span of the round ${round}`;
    same(`${name}, its attributes`, { ...on, "loop.round": round, ...(round === LOOP.slowRound ? { "error.type": "timeout" } : {}) }, attributesOf(span.attributes));
    same(`${name}, its kind`, true, span.kind === 1 || span.kind === "SPAN_KIND_INTERNAL");
    // an empty parent is no parent: the JSON of protobuf can have each of the two
    same(`${name}, its parent`, "", span.parentSpanId ?? "");
    same(`${name}, its link`, starts.map(({ traceId, spanId }) => [traceId, spanId]), (span.links ?? []).map(({ traceId, spanId }) => [traceId, spanId]));
  }
  same("the traces of the rounds", rounds.length, new Set(rounds.map(({ traceId }) => traceId)).size);
  const [slow, next] = [rounds[LOOP.slowRound - 1]!, rounds[LOOP.slowRound]!];
  const waited = Number(BigInt(next.startTimeUnixNano) - BigInt(slow.endTimeUnixNano)) / 1e6;
  // the start of a span has the precision of 1 ms
  if (waited < LOOP.backoffMs - 1) found.push(`the backoff after the slow round: ${waited} ms, and the contract has ${LOOP.backoffMs} ms or more`);

  /** This function compares one metric of the loop, and each of its points with its value. */
  const metric = (name: string, values: readonly { readonly failed?: boolean; readonly value: number }[]): readonly OtlpPoint[] => {
    const rule = contract.telemetry.metrics.find((each) => each.name === name)!;
    const sent = metrics.findLast((each) => each.name === name);
    const points = (rule.kind === "histogram" ? sent?.histogram : sent?.sum)?.dataPoints ?? [];
    const valueOf = (point: OtlpPoint): number => Number(rule.kind === "histogram" ? point.count : (point.asInt ?? point.asDouble));
    const sorted = (all: readonly { readonly on: object; readonly value: number }[]): readonly string[] => all.map((each) => jsonText(each)).sort();
    same(
      `the metric ${name}`,
      sorted(values.map(({ failed, value }) => ({ on: { ...on, ...(failed === true ? { "error.type": "timeout" } : {}) }, value }))),
      sorted(points.map((point) => ({ on: attributesOf(point.attributes), value: valueOf(point) }))),
    );
    if (sent === undefined) return points;
    same(`the unit of ${name}`, rule.unit, sent.unit);
    if (rule.kind === "histogram") for (const point of points) same(`the buckets of ${name}`, rule.bounds, point.explicitBounds);
    // the JSON of protobuf can leave out a false value
    else same(`the sum of ${name} only grows`, rule.kind === "counter", sent.sum?.isMonotonic ?? false);
    return points;
  };
  metric("loop.rounds", [{ value: rounds.length }]);
  metric("loop.failures", [{ failed: true, value: 1 }]);
  const late = metric("loop.lateness", [{ value: rounds.length }]);
  if (late.some(({ sum }) => sum === undefined || sum < 0)) found.push(`the lateness is below 0: ${jsonText(late.map(({ sum }) => sum))}`);
  const took = metric("loop.round.duration", [{ value: rounds.length - 1 }, { failed: true, value: 1 }]);
  const slowest = took.find(({ attributes }) => "error.type" in attributesOf(attributes))?.sum ?? 0;
  // a timer of Node.js can come up to 1 ms early on the clock of its process
  if (slowest * 1000 < LOOP.timeoutMs - 1) found.push(`the duration of the slow round: ${slowest} s, and its timeout is ${LOOP.timeoutMs} ms`);
  metric("loop.inflight", [{ value: 0 }]);
  return found;
};

const ACCEPTED = { status: 200, fields: { "content-type": "application/json" }, body: "{}" };
/** This function starts a receiver of OTLP that accepts each request, after the first replies of `traces`. */
const startReceiver = (traces: readonly { readonly status: number }[] = []) =>
  startScriptedServer({
    routes: ["/v1/traces", "/v1/metrics", "/v1/logs"].map((path) => ({
      method: "POST",
      path,
      replies: path === "/v1/traces" ? [...traces.map(({ status }) => ({ ...ACCEPTED, status })), ACCEPTED] : [ACCEPTED],
    })),
  });
const exportsTo = (url: string): Readonly<Record<string, string>> => ({ OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" });

/**
 * This function sends one request with a trace to the subject, waits for three rounds of its loop, and stops it. It then reads
 * the OTLP records that the subject exported. It tells each difference of the spans and of the metrics of the request and of the loop.
 */
export const telemetryDifferences = async (subject: Subject, contract: ServiceContract): Promise<readonly string[]> => {
  const receiver = await startReceiver();
  const running = startSubject(subject, exportsTo(receiver.url));
  try {
    const http = await running.until((line) => line["part"] === "start http");
    if (http === undefined) return ["the program ended before its transport started"];
    await ask(http["port"] as number, "GET", "/things", { traceparent: `00-${TRACE}-${PARENT}-01` });
    // the semantic conventions do not have this method. A client can send each text here, thus a metric does not keep it
    await ask(http["port"] as number, UNKNOWN_METHOD, "/things");
    await running.until((line) => Number(line["round"]) >= LAST_ROUND);
    running.child.kill("SIGTERM");
    await running.exited;
    const bodies = receiver.requests.map((each) => JSON.parse(each.body) as OtlpBody);
    const found: string[] = [];
    const same = (what: string, expected: unknown, actual: unknown): void => {
      if (JSON.stringify(expected) !== JSON.stringify(actual)) found.push(`${what}: ${JSON.stringify(actual)}, and the contract has ${JSON.stringify(expected)}`);
    };
    const namesOf = (attributes: readonly OtlpAttribute[] = []): string[] => attributes.map(({ key }) => key).sort();
    // a request with no error has no attribute error.type
    const named = (attributes: readonly string[]): string[] => attributes.filter((name) => name !== "error.type").sort();

    const resources = bodies.flatMap((body) => body.resourceSpans ?? []);
    const spans = resources.flatMap((each) => each.scopeSpans.flatMap(({ scope, spans: inner }) => inner.map((span) => ({ scope: scope.name, span, resource: each.resource }))));
    const server = spans.find(({ span }) => span.name === "GET /things");
    if (server === undefined) found.push(`no span GET /things in ${JSON.stringify(spans.map(({ span }) => span.name))}`);
    else {
      same("the scope of the span", contract.telemetry.scope.tracer, server.scope);
      same("the trace of the span", [TRACE, PARENT], [server.span.traceId, server.span.parentSpanId]);
      same("the kind of the span", true, server.span.kind === 2 || server.span.kind === "SPAN_KIND_SERVER");
      same("the attributes of the span", named(contract.telemetry.spans[0]!.attributes), namesOf(server.span.attributes));
      same("the name of the service", "svc", server.resource.attributes.find(({ key }) => key === "service.name")?.value["stringValue"]);
    }
    const metrics = bodies.flatMap((body) => (body.resourceMetrics ?? []).flatMap((each) => each.scopeMetrics)).filter(({ scope }) => scope.name === contract.telemetry.scope.meter);
    const rule = contract.telemetry.metrics.find(({ name }) => name === "http.server.request.duration")!;
    // each export has the whole count, thus the last one has each request
    const metric = metrics.flatMap((each) => each.metrics).findLast(({ name }) => name === rule.name);
    const points = metric?.histogram?.dataPoints ?? [];
    const methodOf = (each: (typeof points)[number]): unknown => each.attributes?.find(({ key }) => key === "http.request.method")?.value["stringValue"];
    const point = points.find((each) => methodOf(each) === "GET");
    if (metric === undefined || point === undefined) found.push(`no histogram ${rule.name}`);
    else {
      same("the unit of the metric", rule.unit, metric.unit);
      same("the buckets of the metric", "bounds" in rule ? rule.bounds : undefined, point.explicitBounds);
      same("the attributes of the metric", named(rule.attributes), namesOf(point.attributes));
      same("the count of the metric", 1, Number(point.count));
      same("the methods of the metric", ["GET", OTHER_METHOD], points.map(methodOf).sort());
    }
    found.push(...loopDifferences(contract, spans.map(({ span }) => span), metrics.flatMap((each) => each.metrics)));
    const known = new Set(contract.telemetry.metrics.map(({ name }) => name));
    for (const { name } of metrics.flatMap((each) => each.metrics)) if (!known.has(name)) found.push(`the metric ${name} is not in the contract`);
    return found;
  } finally {
    running.child.kill("SIGKILL");
    await receiver.close();
  }
};

/** This function tells each difference of the span of a startup that failed: a dependency of the subject refuses its connection. */
export const failedStartDifferences = async (subject: Subject): Promise<readonly string[]> => {
  const receiver = await startReceiver();
  const running = startSubject(subject, { ...exportsTo(receiver.url), SERVICE_GIVEN: JSON.stringify({ connectFails: "cache" }) });
  try {
    // no line matches, thus the wait ends with the program
    await running.until(() => false);
    const spans = receiver.requests.flatMap(({ body }) => (JSON.parse(body) as OtlpBody).resourceSpans ?? []).flatMap((each) => each.scopeSpans.flatMap((scope) => scope.spans));
    return startDifferences(spans, true);
  } finally {
    running.child.kill("SIGKILL");
    await receiver.close();
  }
};

/** The trace of the request after the first export. */
const LATER_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

/**
 * This function gives one status to the first export of the spans, and accepts each later one. It tells a difference when the
 * subject loses a later span, sends the refused spans again, or does not send again the spans that the receiver asks for.
 */
export const exportDifferences = async (subject: Subject, contract: ServiceContract, status: number): Promise<readonly string[]> => {
  const receiver = await startReceiver([{ status }]);
  const running = startSubject(subject, exportsTo(receiver.url));
  const sent = (): readonly string[] => receiver.requests.filter(({ target }) => target === "/v1/traces").map(({ body }) => body);
  const exports = async (count: number): Promise<boolean> => {
    for (const until = performance.now() + PATIENCE_MS; sent().length < count; await sleep(20)) if (performance.now() > until) return false;
    return true;
  };
  try {
    const http = await running.until((line) => line["part"] === "start http");
    if (http === undefined) return ["the program ended before its transport started"];
    const port = http["port"] as number;
    const again = contract.telemetry.export.retried.includes(status);
    const what = `after the status ${status}`;
    await ask(port, "GET", "/things", { traceparent: `00-${TRACE}-${PARENT}-01` });
    if (!(await exports(1))) return [`no export of the spans in ${PATIENCE_MS} ms`];
    if (!sent()[0]!.includes(TRACE)) return ["the first export has no span GET /things"];
    await ask(port, "GET", "/things", { traceparent: `00-${LATER_TRACE}-${PARENT}-01` });
    // the stop must not cut the wait for the next try
    if (again && !(await exports(2))) return [`${what}: no second export in ${PATIENCE_MS} ms`];
    running.child.kill("SIGTERM");
    await running.exited;
    const later = sent().slice(1).join("\n");
    const found: string[] = [];
    if (!later.includes(LATER_TRACE)) found.push(`${what}: the later span GET /things did not come`);
    if (again && !later.includes(TRACE)) found.push(`${what}: the span GET /things did not come again`);
    if (!again && later.includes(TRACE)) found.push(`${what}: the span GET /things came again`);
    return found;
  } finally {
    running.child.kill("SIGKILL");
    await receiver.close();
  }
};
