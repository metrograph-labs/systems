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

/**
 * These are the faults of a broken copy of the Node.js program, each with the part of the contract that finds it: the number of
 * a scenario, the vectors or the telemetry. A suite that passes each program shows nothing, thus each fault must give a difference.
 */
export const BREAKS = {
  sequence: 0,
  hold: 0,
  readiness: 2,
  cut: 3,
  repeat: 5,
  "exit code": 6,
  backoff: "vectors",
  flush: "telemetry",
} as const;
export type Break = keyof typeof BREAKS;

/** The time above an upper bound that the suite permits, in milliseconds: `tolerance.late` of the process rules. */
export const LATE_MS = 1000;
/** A program that does not reach a point of its life in this time is a difference. */
const PATIENCE_MS = 20_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  readonly parentSpanId?: string;
  readonly attributes?: readonly OtlpAttribute[];
}
interface OtlpMetric {
  readonly name: string;
  readonly unit?: string;
  readonly histogram?: { readonly dataPoints: readonly { readonly count: number | string; readonly explicitBounds?: readonly number[]; readonly attributes?: readonly OtlpAttribute[] }[] };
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

/**
 * This function sends one request with a trace to the subject, stops the subject, and reads the OTLP records that it
 * exported. It tells each difference of the server span and of the metric of the request.
 */
export const telemetryDifferences = async (subject: Subject, contract: ServiceContract): Promise<readonly string[]> => {
  const accepted = { status: 200, fields: { "content-type": "application/json" }, body: "{}" };
  const receiver = await startScriptedServer({
    routes: ["/v1/traces", "/v1/metrics", "/v1/logs"].map((path) => ({ method: "POST", path, replies: [accepted] })),
  });
  const running = startSubject(subject, { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" });
  try {
    const http = await running.until((line) => line["part"] === "start http");
    if (http === undefined) return ["the program ended before its transport started"];
    await ask(http["port"] as number, "GET", "/things", { traceparent: `00-${TRACE}-${PARENT}-01` });
    // the semantic conventions do not have this method. A client can send each text here, thus a metric does not keep it
    await ask(http["port"] as number, UNKNOWN_METHOD, "/things");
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
    const metric = metrics.flatMap((each) => each.metrics).find(({ name }) => name === rule.name);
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
    const known = new Set(contract.telemetry.metrics.map(({ name }) => name));
    for (const { name } of metrics.flatMap((each) => each.metrics)) if (!known.has(name)) found.push(`the metric ${name} is not in the contract`);
    return found;
  } finally {
    running.child.kill("SIGKILL");
    await receiver.close();
  }
};
