// The parks of the diagnosis port (SYS-139 part 3): the wait on the network, the stop, the bound of each park, the state of
// each source, the causes in the health report and the telemetry. Each loop operates on the fake clock.

import { replay } from "@mark1russell7/automata/replay";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Action, DiagnosisEvent, DiagnosisPort, DiagnosisRecord, Verdict } from "./diagnosis.ts";
import { diagnosed, diagnosis } from "./diagnosis.ts";
import { failureOf, loopWith, OPTIONS, scriptOf, traceOf, verdictOf } from "./diagnosis-rig.ts";
import { service } from "./index.ts";
import { loop } from "./loop.ts";
import { base, caseOf, fail, ms, NO_JITTER, pass, s } from "./loop-rig.ts";
import { LOOP_MACHINE } from "./machines.ts";
import { diagnosisTelemetry, tracedRound } from "./otel.ts";
import { fakeClock, seeded } from "./testing.ts";

const RUNS = Number(process.env["DIAGNOSIS_LAW_RUNS"] ?? 100);
const LONG = 1e6;
const WAIT: Action = { kind: "wait-network", key: "network" };
const STOP: Action = { kind: "stop", until: null };
const schedule = base({ from: "end", backoff: NO_JITTER });

/** A port with one action for each failure. `back` gives the answer of each probe of a wait. */
const parks = (action: Action, back: DiagnosisPort["recovered"] = () => Promise.resolve(false), patch: Partial<Verdict> = {}): DiagnosisPort & { asked: number } => {
  const port = {
    asked: 0,
    key: () => "k",
    diagnose: () => {
      port.asked += 1;
      return Promise.resolve(verdictOf(action, { until: LONG, ...patch }));
    },
    recovered: back,
  };
  return port;
};

const kinds = (events: readonly DiagnosisEvent[]): string[] => events.map((event) => (event.kind === "unparked" ? `unparked ${event.by}` : event.kind === "probed" ? `probed ${event.back}` : event.kind));

describe("law 7: the bound of a park", () => {
  it("ends a park at the first of three times, then the loop backs off and asks the port again", async () => {
    const cases: readonly (readonly [string, Action, Partial<Verdict>, number])[] = [
      ["the until of the verdict", STOP, { until: 210 }, 210],
      ["the until of the stop", { kind: "stop", until: ms(300) }, {}, 310],
      ["the park of the options", STOP, {}, 510],
      ["the park of the options, for a wait", WAIT, {}, 510],
    ];
    for (const [name, action, patch, bound] of cases) {
      const port = parks(action, undefined, patch);
      const { rig: made, records, events } = loopWith({ schedule, script: () => fail(10) }, port, {}, { park: ms(500) });
      made.handle.start();
      await made.fake.advance(bound - 1);
      expect(made.starts(), name).toEqual([0]);
      expect(made.handle.states(), name).toEqual(["parked"]);
      expect(made.handle.wake(), name).toBe(false);
      await made.fake.advance(1);
      expect(made.handle.states(), name).toEqual(["backoff"]);
      await made.fake.advance(25);
      // the first failure is at 10, its park ends at the bound, and the backoff after it is the 10 ms of one failure
      expect(made.starts(), name).toEqual([0, bound + 10]);
      expect(records.map((record) => record.shared), name).toEqual([false, false]);
      expect(port.asked, name).toBe(2);
      expect(events.find((event) => event.kind === "unparked"), name).toMatchObject({ by: "bound", took: bound - 10 });
      expect(replay(LOOP_MACHINE, made.transitions), name).toEqual([]);
      await made.handle.stop();
    }
  });

  it("holds on each schedule with a backoff: no park is longer than its bound, and each trace replays on the machine", async () => {
    let parked = 0;
    const actions = fc.oneof(fc.constant(WAIT), fc.integer({ min: 1, max: 200 }).map((until): Action => ({ kind: "stop", until: ms(until) })), fc.constant(STOP));
    await fc.assert(
      fc.asyncProperty(caseOf({ backoff: "some" }), actions, fc.integer({ min: 20, max: 150 }), fc.integer({ min: 0, max: 4 }), async (one, action, park, backAt) => {
        let probe = 0;
        const port = parks(action, () => Promise.resolve((probe += 1) === backAt));
        const { rig: made, events } = loopWith({ schedule: one.schedule, script: scriptOf(one), seed: one.seed }, port, {}, { park: ms(park), probe: { every: ms(15), spread: ms(5) }, random: seeded(one.seed) });
        await traceOf(made, one.stopAt);
        expect(replay(LOOP_MACHINE, made.transitions)).toEqual([]);
        const starts = events.filter((event) => event.kind === "parked");
        const ends = events.filter((event) => event.kind === "unparked");
        // each park ends, also at the stop of the loop
        expect(ends).toHaveLength(starts.length);
        for (const end of ends) expect(end.took).toBeLessThanOrEqual(park + 1e-6);
        // no timer of the parks or of the probes stays after the stop
        expect(made.timers.filter((timer) => timer.live)).toEqual([]);
        parked += starts.length;
      }),
      { numRuns: RUNS },
    );
    expect(parked).toBeGreaterThan(0);
  });

  it("takes no park for old facts: the record tells late, and the loop keeps its backoff", async () => {
    const { rig: made, records, events } = loopWith({ schedule, script: () => fail(10) }, parks(STOP, undefined, { until: 5 }));
    made.handle.start();
    await made.fake.advance(25);
    expect(made.starts()).toEqual([0, 20]);
    expect(records[0]).toMatchObject({ taken: "none", reason: "late" });
    expect(events).toEqual([]);
    await made.handle.stop();
  });

  it("keeps a lane hung while its round past the timeout is in flight, and then parked", async () => {
    const slow = { ...base({ from: "start", period: ms(1000), timeout: ms(20) }), backoff: NO_JITTER };
    const { rig: made } = loopWith({ schedule: slow, script: () => ({ ...fail(100), ignores: true }) }, parks(STOP), {}, { park: ms(500) });
    made.handle.start();
    await made.fake.advance(50);
    expect(made.handle.states()).toEqual(["hung"]);
    await made.fake.advance(60);
    expect(made.handle.states()).toEqual(["parked"]);
    // the timeout is at 20, thus the park ends at 520, before the backoff of 10 ms
    await made.fake.advance(415);
    expect(made.handle.states()).toEqual(["backoff"]);
    expect(replay(LOOP_MACHINE, made.transitions)).toEqual([]);
    await made.handle.stop();
  });
});

describe("the wait on the network", () => {
  /** Some loops on one runner and one clock. */
  const fleet = (count: number, port: DiagnosisPort, patch: Partial<Parameters<typeof diagnosis>[1]> = {}) => {
    const clock = fakeClock();
    const events: DiagnosisEvent[] = [];
    const records: DiagnosisRecord[] = [];
    const starts: number[][] = [];
    const runner = diagnosis(port, { ...OPTIONS, clock, event: (event) => events.push(event), record: (record) => records.push(record), ...patch });
    let down = true;
    const loops = Array.from({ length: count }, (_, index) => {
      const own: number[] = [];
      starts.push(own);
      const one = loop(
        schedule,
        () => {
          own.push(clock.now());
          return down ? Promise.reject(new Error("no route")) : Promise.resolve();
        },
        { name: `l${index}`, clock, ...diagnosed(runner, { kind: "connection", name: `l${index}` }) },
      );
      one.start();
      return one;
    });
    return { clock, events, records, starts, runner, loops, heal: () => (down = false) };
  };

  it("asks for each key on one loop of probes, and each loop starts again after a random delay", async () => {
    let back = false;
    let probes = 0;
    const port = parks(WAIT, () => {
      probes += 1;
      return Promise.resolve(back);
    });
    const made = fleet(20, port, { probe: { every: ms(100), spread: ms(50) }, random: seeded(3) });
    await made.clock.advance(350);
    expect(port.asked).toBe(1);
    expect(probes).toBe(3);
    expect(made.loops.map((one) => one.states()[0])).toEqual(Array.from({ length: 20 }, () => "parked"));
    expect(made.runner.sources()).toHaveLength(20);
    expect(made.runner.sources()[0]).toMatchObject({ source: { kind: "connection", name: "l0" }, cause: "tcp.refused", taken: "wait-network", since: 0, parkedUntil: 60_000 });
    back = true;
    made.heal();
    // the next probe is at 400, and each loop starts before 450
    await made.clock.advance(101);
    const again = made.starts.map((own) => own[1]!);
    for (const at of again) expect(at).toBeGreaterThanOrEqual(400);
    for (const at of again) expect(at).toBeLessThan(450);
    expect(new Set(again).size).toBeGreaterThan(10);
    // the network is back, thus the probes stop and no source has a cause
    await made.clock.advance(1000);
    expect(probes).toBe(4);
    expect(made.runner.sources()).toEqual([]);
    await Promise.all(made.loops.map((one) => one.stop()));
  });

  it("asks the port again for a failure after the wait: the verdict of the wait is old", async () => {
    let answers = 0;
    const port = parks(WAIT, () => Promise.resolve((answers += 1) === 1));
    const made = fleet(1, port);
    await made.clock.advance(150);
    expect(port.asked).toBe(2);
    expect(kinds(made.events)).toEqual(["parked", "probed true", "unparked resume", "parked"]);
    await made.loops[0]!.stop();
    expect(kinds(made.events).at(-1)).toBe("unparked stop");
    // the last loop of the key is gone, thus no probe follows
    await made.clock.advance(1000);
    expect(answers).toBe(1);
  });

  it("law 3: bounds each probe by a new budget, and reads a fault, a late answer and a bad answer as not back", async () => {
    const spent: boolean[][] = [];
    const answers: readonly (() => Promise<boolean>)[] = [
      () => Promise.reject(new Error("no socket")),
      () => Promise.resolve("yes" as unknown as boolean),
      () => new Promise((resolve) => made.clock.after(80, () => resolve(true))),
    ];
    const port = parks(WAIT, (_, budget) => {
      spent.push([400, 700, 400, 100, 100].map((size) => budget.spend(size)));
      return answers[spent.length - 1]?.() ?? Promise.resolve(true);
    });
    const made = fleet(1, port);
    await made.clock.advance(600);
    for (const one of spent) expect(one).toEqual([true, false, true, true, false]);
    expect(made.events.flatMap((event) => (event.kind === "probed" ? [[event.back, event.probes, event.fault]] : [])).slice(0, 4)).toEqual([
      [false, 3, "the port threw: no socket"],
      [false, 3, "recovered gave a value that is not true or false"],
      [false, 3, "the port gave no answer in its time"],
      [true, 3, null],
    ]);
    await made.loops[0]!.stop();
  });

  it("stops the probes at the close of the runner, and the bound still ends each park", async () => {
    let probes = 0;
    const made = fleet(2, parks(WAIT, () => Promise.resolve((probes += 1) > 99)), { park: ms(500) });
    await made.clock.advance(150);
    made.runner.close();
    await made.clock.advance(300);
    expect(probes).toBe(1);
    expect(made.loops[0]!.states()).toEqual(["parked"]);
    await made.clock.advance(70);
    expect(made.starts[0]!.length).toBeGreaterThan(1);
    expect(made.records.at(-1)).toMatchObject({ taken: "none", reason: "fault", fault: "the runner closed" });
    await Promise.all(made.loops.map((one) => one.stop()));
  });
});

describe("the stop", () => {
  it("gives one event for a stopped source, and a new one only after a pass", async () => {
    // the rounds 1 to 3 fail, the round 4 passes, and the round 5 fails
    const { rig: made, events } = loopWith({ schedule, script: (round) => (round === 4 ? pass(10) : fail(10)) }, parks({ kind: "stop", until: ms(50) }));
    made.handle.start();
    await made.fake.advance(190);
    expect(kinds(events)).toEqual(["parked", "stopped", "unparked bound", "parked", "unparked bound", "parked"]);
    expect(events[1]).toMatchObject({ failure: { source: { kind: "call", name: "api" } }, verdict: { cause: "tcp.refused" }, at: 10, until: 60 });
    await made.fake.advance(400);
    expect(events.filter((event) => event.kind === "stopped")).toHaveLength(2);
    await made.handle.stop();
  });

  it("does not write the cause of a verdict that comes after the pass of its source", async () => {
    const clock = fakeClock();
    const runner = diagnosis({ ...parks(STOP), diagnose: () => new Promise((resolve) => clock.after(20, () => resolve(verdictOf({ kind: "none" })))) }, { ...OPTIONS, clock });
    const done = runner.recover(failureOf(), { actions: [], take: () => false });
    await clock.advance(5);
    runner.passed({ kind: "call", name: "api" });
    await clock.advance(20);
    expect((await done).verdict.cause).toBe("tcp.refused");
    expect(runner.sources()).toEqual([]);
  });

  it("reads a source that throws at its park as a fault, and a source with no park as one that cannot take it", async () => {
    const runner = diagnosis(parks(STOP), { ...OPTIONS, clock: fakeClock() });
    const park = (): never => {
      throw new Error("no timer");
    };
    expect(await runner.recover(failureOf(), { actions: ["stop"], take: () => true, park })).toMatchObject({ taken: "none", reason: "fault", fault: "the recovery threw: no timer" });
    expect(await runner.recover(failureOf(), { actions: ["stop"], take: () => true })).toMatchObject({ taken: "none", reason: "cannot-take" });
  });
});

describe("the causes in the health report", () => {
  const app = (run: () => Promise<void>) =>
    service("app")
      .dependency("db", { system: null, knobs: {}, operations: {} })
      .check({ name: "db.ping", dependency: "db", step: "round-trip", ownConnection: true, gates: "readiness", poll: { interval: s(5), jitter: 0, timeout: s(4) } }, run)
      .readiness({ type: "debounce", interval: s(5), failAfter: 1, recoverAfter: 1 })
      .liveness({ type: "window", failAfter: s(45) })
      .startup(s(60))
      .phase("drain", s(15))
      .onRepeatSignal("ignore")
      .cooperativeWindow(s(5));

  it("has the cause of a failed check until its next pass, and the check keeps its interval", async () => {
    const clock = fakeClock();
    let down = true;
    let polls = 0;
    const records: DiagnosisRecord[] = [];
    const runner = diagnosis(parks(STOP), { ...OPTIONS, clock, record: (record) => records.push(record) });
    const health = await app(() => {
      polls += 1;
      return down ? Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND db"), { code: "ENOTFOUND" })) : Promise.resolve();
    }).start({ clock, random: seeded(1), diagnosis: runner });
    const seen: number[] = [];
    health.subscribe((verdict) => seen.push(verdict.diagnoses?.length ?? -1));
    await clock.advance(5000);
    expect(records[0]).toMatchObject({ taken: "none", reason: "cannot-take", failure: { source: { kind: "check", name: "db.ping" }, code: "ENOTFOUND", cause: "getaddrinfo ENOTFOUND db", sequence: 1 } });
    expect(records[1]).toMatchObject({ failure: { sequence: 2 } });
    expect(health.probe("report").body.verdict?.diagnoses).toMatchObject([{ source: { kind: "check", name: "db.ping" }, cause: "tcp.refused", action: "stop", taken: "none", facts: ["port 443 refused"], parkedUntil: null }]);
    // a reader of the verdict gets the cause without a question
    expect(seen).toContain(1);
    expect(polls).toBe(2);
    down = false;
    await clock.advance(5000);
    expect(health.verdict().diagnoses).toEqual([]);
    await clock.advance(5000);
    health.forceFail("db.ping", true);
    const before = records.length;
    await clock.advance(5000);
    expect(records).toHaveLength(before);
    health.stop();
  });

  it("has no list for a service without a diagnosis", async () => {
    const health = await app(() => Promise.reject(new Error("down"))).start({ clock: fakeClock(), random: seeded(1) });
    expect(health.verdict()).not.toHaveProperty("diagnoses");
    health.stop();
  });
});

describe("the telemetry of the parks", () => {
  const captures: OwnSdkTelemetryCapture[] = [];
  afterEach(async () => {
    for (const made of captures.splice(0)) await made.shutdown();
    context.disable();
  });

  it("gives the parks, their time, the stops and the probes as metrics, and each park as a span in the trace of its failure", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const clock = fakeClock();
    // a program registers it, thus the span of a round is the active span of its work
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const tracer = capture.tracerProvider.getTracer("test");
    const telemetry = diagnosisTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer });
    let probes = 0;
    const answer = (): Promise<boolean> => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error("no socket"));
      return Promise.resolve(probes === 3);
    };
    for (const action of [WAIT, STOP]) {
      const { runner, loops } = { runner: diagnosis(parks(action, answer), { ...OPTIONS, clock, park: ms(3000), ...telemetry }), loops: [] as { stop(): Promise<void> }[] };
      let down = true;
      const one = loop(schedule, tracedRound("feed", () => (down ? Promise.reject(new Error("down")) : Promise.resolve()), { tracer }), { name: "feed", clock, ...diagnosed(runner, { kind: "connection", name: "feed" }) });
      loops.push(one);
      one.start();
      await clock.advance(50);
      down = false;
      await clock.advance(1950);
      if (action === STOP) expect(one.states()).toEqual(["parked"]);
      await Promise.all(loops.map((each) => each.stop()));
    }
    const { resourceMetrics } = await capture.metricReader.collect();
    const points = resourceMetrics.scopeMetrics
      .flatMap((one) => one.metrics)
      .filter((metric) => /park|stops|recovery/.test(metric.descriptor.name))
      .flatMap((metric) =>
        metric.dataPoints.map((point) => {
          const value = typeof point.value === "number" ? point.value : (point.value as { readonly sum?: number }).sum;
          return `${metric.descriptor.name} ${metric.descriptor.unit} ${Object.values(point.attributes).join(" ")} = ${value}`;
        }),
      )
      .sort();
    expect(points).toEqual([
      "diagnosis.park.duration s tcp.refused stop connection stop = 2",
      "diagnosis.park.duration s tcp.refused wait-network connection resume = 0.3",
      "diagnosis.parked {source} tcp.refused stop connection = 0",
      "diagnosis.parked {source} tcp.refused wait-network connection = 0",
      "diagnosis.recovery.probes {probe} back = 1",
      "diagnosis.recovery.probes {probe} down = 1",
      "diagnosis.recovery.probes {probe} fault = 1",
      "diagnosis.stops {source} tcp.refused stop connection = 1",
    ]);
    // the verdict and the park are in the trace of the failed round
    const spans = await capture.spans();
    const failed = spans.filter((span) => span.name === "feed round" && span.attributes["error.type"] !== undefined);
    expect(failed).toHaveLength(2);
    for (const name of ["diagnosis", "diagnosis.park"])
      expect(spans.filter((span) => span.name === name).map((span) => [span.spanContext().traceId, span.parentSpanContext?.spanId]), name).toEqual(failed.map((span) => [span.spanContext().traceId, span.spanContext().spanId]));
    expect(spans.filter((span) => span.name === "diagnosis.park").map((span) => span.attributes["diagnosis.park.end"])).toEqual(["resume", "stop"]);
  });
});
