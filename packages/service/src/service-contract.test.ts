// The Node.js implementation against the service contract as data. The file `contract/service-contract.json` is what an
// implementation in another language reads. The first test holds the file to the code. The others read the file only, and
// give its vectors and its scenarios to this implementation. A break of the implementation or of the file fails one of them.

import { readFileSync } from "node:fs";
import { machineProblems } from "@mark1russell7/algebra";
import { valueIn } from "@mark1russell7/quantity";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTRACT_FORMAT, type Scenario, type ScenarioStep, type ServiceContract, serviceContract } from "../test/contract/contract.ts";
import { backoffBand, backoffDelay, backoffProblems } from "./backoff.ts";
import { fakeClock } from "./fakes.ts";
import { probeResponse } from "./http/probes.ts";
import { cooperativeAbortAt } from "./lifecycle.ts";
import type { LoopRecord } from "./loop.ts";
import { loopInstruments } from "./loop-metrics.ts";
import { base, ms } from "./loop-rig.ts";
import { loop } from "./loop.ts";
import { tracedCallContext, tracedRound } from "./otel.ts";
import type { RequestEnd } from "./requests.ts";
import { exited, rig, run } from "./rig.ts";
import { runnerInstruments, watchPool } from "./runner-metrics.ts";
import { failSpan, recoverSpan } from "./timing.ts";

const FILE = "../contract/service-contract.json";
const contract = JSON.parse(readFileSync(new URL(FILE, import.meta.url), "utf8")) as ServiceContract;

describe("the file of the contract", () => {
  it("agrees with the code: the names, the sequences, the machines and the instruments", async () => {
    await expect(`${JSON.stringify(serviceContract(rig().svc.describe()), null, 2)}\n`).toMatchFileSnapshot(FILE);
  });

  it("has valid machines, and the names that a client of the platform depends on", () => {
    expect(contract.format).toBe(CONTRACT_FORMAT);
    for (const [name, machine] of Object.entries(contract.machines)) expect(machineProblems(machine), name).toEqual([]);
    // these names are literals here, thus a new name in the code and in the file together still fails
    expect(contract.lifecycle.stages).toEqual([
      "fail readiness",
      "stop intake",
      "drain",
      "close transports",
      "stop the poller",
      "tear down dependencies",
      "close the health server",
      "flush the output",
    ]);
    expect(contract.checks.probes.paths).toEqual(["/startup", "/readiness", "/liveness", "/report"]);
    expect(contract.telemetry.metrics.map((each) => `${each.name} ${each.kind} ${each.unit}`)).toEqual([
      "loop.rounds counter {round}",
      "loop.failures counter {round}",
      "loop.skipped counter {round}",
      "loop.deferred counter {round}",
      "loop.lateness histogram s",
      "loop.round.duration histogram s",
      "loop.inflight up-down counter {round}",
      "pool.wait.duration histogram s",
      "pool.job.duration histogram s",
      "service.part.restarts counter {restart}",
      "pool.queue.length gauge {job}",
      "pool.jobs.active gauge {job}",
      "pool.size gauge {job}",
      "http.server.request.duration histogram s",
      "http.client.request.duration histogram s",
    ]);
  });
});

describe("the vectors of the contract", () => {
  it.each(contract.backoff.vectors)("gives the delay $delay ms and its band for the try $attempt", ({ policy, attempt, random, delay, band }) => {
    expect(backoffProblems(policy)).toEqual([]);
    expect(backoffDelay(policy, attempt, () => random)).toBeCloseTo(delay, 6);
    const { low, high } = backoffBand(policy, attempt);
    expect([low, high]).toEqual(band);
  });

  it.each(contract.backoff.refused)("refuses the policy %j", (policy) => {
    expect(backoffProblems(policy)).toHaveLength(1);
  });

  it.each(contract.checks.spans.vectors)("gives the spans of a $timing.type that fails by $by", ({ timing, poll, by, fail, recover }) => {
    const seconds = ({ min, max }: ReturnType<typeof failSpan>) => [valueIn(min, "s"), valueIn(max, "s")];
    expect({ fail: seconds(failSpan(timing, poll, by)), recover: seconds(recoverSpan(timing, poll, by)) }).toEqual({ fail, recover });
  });

  it.each(contract.lifecycle.cooperativeAbort.vectors)("aborts at $atMs ms with the floor $floor", ({ capMs, window, floor, atMs }) => {
    expect(cooperativeAbortAt(capMs, window as Parameters<typeof cooperativeAbortAt>[1], floor)).toBe(atMs);
  });
});

describe("the scenarios of the contract", () => {
  /** This function lives one scenario on the fake clock, and gives what an observer sees. */
  const live = async (scenario: Scenario) => {
    const { connectFails, onRepeatSignal, exitCodes = {} } = scenario.given ?? {};
    const rigged = rig({ failConnect: connectFails });
    if (onRepeatSignal !== undefined) rigged.svc.onRepeatSignal(onRepeatSignal);
    for (const [trigger, code] of Object.entries(exitCodes)) rigged.svc.exitCode(trigger as keyof typeof exitCodes, code);
    const life = await run(rigged);
    const ends: Promise<{ readonly end: RequestEnd }>[] = [];
    let signalAt: number | null = null;
    const step = async (each: ScenarioStep): Promise<void> => {
      if ("wait" in each) await rigged.clock.advance(each.wait);
      else if ("check" in each) rigged.checks[each.check].behavior = each.becomes;
      else if ("signal" in each) {
        signalAt ??= rigged.clock.now();
        rigged.process.signal(each.signal);
        await rigged.clock.advance(0);
      } else if ("probe" in each) {
        const path = `/${each.probe}${each.controller === undefined ? "" : `/${each.controller}`}`;
        const answer = probeResponse(life.health, "GET", path);
        expect([path, rigged.clock.now(), answer?.status]).toEqual([path, rigged.clock.now(), each.status]);
        expect(answer?.headers["content-type"]).toBe(contract.checks.probes.contentType);
      } else ends.push(life.request(each.request, each.route, () => (each.holds ? new Promise<string>(() => {}) : "answer")).collect());
    };
    for (const each of scenario.steps) await step(each);
    const code = await exited(rigged, life);
    const end = rigged.events.find((event) => event.machine === "exit" && event.to === "exited");
    return {
      code,
      exits: rigged.process.exits,
      after: signalAt === null ? null : end!.at - signalAt,
      parts: rigged.log.map((line) => line.slice(line.indexOf(" ") + 1)),
      phases: rigged.events.filter((event) => event.machine === "drain" && event.from !== event.to && event.to !== "done").map((event) => event.to),
      answers: (await Promise.all(ends)).map(({ end: answer }) => (answer.kind === "refused" || answer.kind === "cut" ? answer.status : answer.kind)),
    };
  };

  it.each(contract.scenarios as readonly Scenario[])("$name", async (scenario) => {
    const seen = await live(scenario);
    expect({ code: seen.code, exits: seen.exits, parts: seen.parts, phases: seen.phases, answers: seen.answers }).toEqual({
      code: scenario.exit.code,
      exits: [scenario.exit.code],
      parts: scenario.parts,
      phases: scenario.phases,
      answers: scenario.answers,
    });
    if (scenario.exit.afterMs === null) expect(seen.after).toBeNull();
    else {
      expect(seen.after).toBeGreaterThanOrEqual(scenario.exit.afterMs[0]);
      expect(seen.after).toBeLessThanOrEqual(scenario.exit.afterMs[1]);
    }
  });
});

describe("the telemetry of the contract", () => {
  const capture = captureTelemetry();
  const meter = capture.meterProvider.getMeter("contract");
  const tracer = capture.tracerProvider.getTracer("contract");

  beforeEach(async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    await capture.reset();
  });
  afterEach(() => context.disable());

  it("gives each metric with the attributes of the contract, and no other", async () => {
    const loops = loopInstruments(meter);
    const at = { loop: "feed", lane: 0, planned: 0 };
    const end = { ...at, kind: "end", round: 1, start: 0, end: 5, timedOut: false, blocked: false, error: undefined } as const;
    const records: readonly LoopRecord[] = [
      { ...at, kind: "start", round: 1, start: 1 },
      { ...end, outcome: "pass" },
      { ...end, outcome: "fail", error: new Error("no") },
      { ...at, kind: "skip", at: 0, count: 1, because: "closed" },
      { ...at, kind: "defer", at: 0, until: 5 },
    ];
    for (const record of records) loops.record(record);
    const runner = runnerInstruments(meter);
    const pool = watchPool("pool", () => ({ waiting: 1, active: 1, size: 2 }));
    runner.job("pool", { waited: 1, took: 1, outcome: "failed", errorType: "Error" });
    runner.restart({ group: "group", part: "part", cause: "exit" });
    const calls = tracedCallContext({ tracer, meter });
    calls.serve!(undefined, { method: "GET", path: "/items/7", protocol: "1.1" }).end(500, "/items/:id");
    calls.call!(undefined, { method: "GET", path: "/items/7", host: "host", port: 80 }).end({ status: 503, attempts: 1 });
    const { resourceMetrics } = await capture.metricReader.collect();
    pool.leave();
    runner.stop();
    const seen = new Map<string, Set<string>>();
    for (const metric of resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics)) {
      const names = new Set(metric.dataPoints.flatMap((point) => Object.keys(point.attributes)));
      seen.set(metric.descriptor.name, names);
    }
    const sorted = (entries: Iterable<readonly [string, Iterable<string>]>) => Object.fromEntries([...entries].map(([name, names]) => [name, [...names].sort()]));
    expect(sorted(seen)).toEqual(sorted(contract.telemetry.metrics.map((each) => [each.name, each.attributes] as const)));
  });

  it("gives the span of a request and the span of a round, with the names of the contract", async () => {
    const calls = tracedCallContext({ tracer, meter: false });
    calls.serve!(undefined, { method: "GET", path: "/items/7", protocol: "1.1" }).end(500, "/items/:id");
    const clock = fakeClock();
    const failing = tracedRound("feed", () => Promise.reject(new Error("no")), { tracer });
    const running = loop(base({ period: ms(100) }), failing, { name: "feed", clock, random: () => 0.5 });
    running.start();
    await clock.advance(150);
    running.stop();
    const spans = await capture.spans();
    const [ofRequest, ofRound] = contract.telemetry.spans;
    const request = spans.find((span) => span.name === "GET /items/:id");
    expect(Object.keys(request?.attributes ?? {}).sort()).toEqual([...ofRequest!.attributes].sort());
    const round = spans.find((span) => span.name === ofRound!.name.replace("<loop>", "feed"));
    expect(Object.keys(round?.attributes ?? {}).sort()).toEqual([...ofRound!.attributes].sort());
  });
});
