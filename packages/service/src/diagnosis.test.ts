// The laws of the diagnosis port (SYS-139 part 1): the null port, one diagnosis for each key, the fault of the port, the
// degrade and the floor. Each case operates a loop on the fake clock, with scripted rounds.

import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { replay } from "@mark1russell7/algebra/replay";
import { ROOT_CONTEXT, trace } from "@opentelemetry/api";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Action, DiagnosisOptions, DiagnosisPort, DiagnosisRecord, Failure, LoopSource, PortOptions, Verdict } from "./diagnosis.ts";
import { diagnosed, diagnosis, nullPort, portCases, portProblems, verdictProblem } from "./diagnosis.ts";
import type { Case, Rig } from "./loop-rig.ts";
import { base, caseOf, fail, HORIZON, ms, NO_JITTER, pass, rig, s } from "./loop-rig.ts";
import { LOOP_MACHINE } from "./machines.ts";
import { diagnosisTelemetry } from "./otel.ts";
import { rootScope } from "./scope.ts";
import { fakeClock, seeded } from "./testing.ts";

/** The runs of each law. A deeper run sets DIAGNOSIS_LAW_RUNS. */
const RUNS = Number(process.env["DIAGNOSIS_LAW_RUNS"] ?? 100);

const FLOOR = 0.6;
const OPTIONS: PortOptions = {
  floors: { retry: FLOOR, "back-off": FLOOR, "change-path": FLOOR, "change-copy": FLOOR, "wait-network": FLOOR, stop: FLOOR },
  park: s(60),
  budget: { time: ms(50), probes: 3, bytes: 1000 },
};

const verdictOf = (action: Action, patch: Partial<Verdict> = {}): Verdict => ({ cause: "tcp.refused", confidence: 0.9, action, until: 0, facts: ["port 443 refused"], ...patch });

/** A port that gives one verdict for each failure, on one key. */
const portOf = (diagnose: DiagnosisPort["diagnose"], key: DiagnosisPort["key"] = () => "k"): DiagnosisPort => ({ key, diagnose, recovered: () => Promise.resolve(true) });

interface Told {
  readonly rig: Rig;
  readonly records: DiagnosisRecord[];
}

/** A loop with a port. Its records tell what the runner did. */
const loopWith = (one: Pick<Case, "schedule"> & { readonly script: Parameters<typeof rig>[1]; readonly seed?: number }, port: DiagnosisPort, source: Partial<LoopSource> = {}, options: Partial<DiagnosisOptions> = {}): Told => {
  const records: DiagnosisRecord[] = [];
  const made = rig(one.schedule, one.script, {
    random: seeded(one.seed ?? 7),
    onFailure: (clock) => diagnosed(diagnosis(port, { ...OPTIONS, clock, record: (record) => records.push(record), ...options }), { kind: "call", name: "api", ...source }),
  });
  return { rig: made, records };
};

const scriptOf = (one: Case) => (round: number) => one.scripts[(round - 1) % one.scripts.length]!;

/** This function operates a loop up to its stop and one more horizon, and gives its trace. */
const traceOf = async (made: Rig, stopAt: number): Promise<unknown> => {
  made.handle.start();
  await made.fake.advance(stopAt);
  void made.handle.stop().catch(() => undefined);
  await made.fake.advance(HORIZON);
  const { records, transitions, calls } = made;
  return JSON.parse(JSON.stringify({ records, transitions, calls }));
};

const bare = (one: Case): Rig => rig(one.schedule, scriptOf(one), { random: seeded(one.seed) });

describe("the laws of the diagnosis port", () => {
  it("law 1: a loop with the null port gives the trace of a loop with no port", async () => {
    await fc.assert(
      fc.asyncProperty(caseOf(), async (one) => {
        const { rig: made } = loopWith({ schedule: one.schedule, script: scriptOf(one), seed: one.seed }, nullPort);
        expect(await traceOf(made, one.stopAt)).toEqual(await traceOf(bare(one), one.stopAt));
      }),
      { numRuns: RUNS },
    );
  });

  it("law 2: each key has at most one diagnosis in flight, also when the port ignores its deadline", async () => {
    let shared = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ key: fc.constantFrom("a", "b"), at: fc.integer({ min: 0, max: 300 }), took: fc.integer({ min: 0, max: 200 }), holds: fc.integer({ min: 0, max: 100 }) }), { minLength: 2, maxLength: 20 }), async (asks) => {
        const clock = fakeClock();
        const flying = new Map<string, number>();
        let most = 0;
        const port = portOf(
          (failure) => {
            const key = failure.cause;
            const ask = asks[failure.sequence]!;
            flying.set(key, (flying.get(key) ?? 0) + 1);
            most = Math.max(most, flying.get(key)!);
            return new Promise((resolve) => {
              clock.after(ask.took, () => {
                flying.set(key, flying.get(key)! - 1);
                resolve(verdictOf({ kind: "none" }, { until: clock.now() + ask.holds }));
              });
            });
          },
          (failure) => failure.cause,
        );
        const records: DiagnosisRecord[] = [];
        const runner = diagnosis(port, { ...OPTIONS, clock, record: (record) => records.push(record) });
        asks.forEach((ask, index) => clock.after(ask.at, () => void runner.recover(failureOf({ cause: ask.key, sequence: index }), { actions: [], take: () => true })));
        await clock.advance(1000);
        expect(most).toBe(1);
        expect(records).toHaveLength(asks.length);
        // no failure waits longer than the time of the budget
        for (const record of records) expect(record.took).toBeLessThanOrEqual(50);
        shared += records.filter((record) => record.shared).length;
      }),
      { numRuns: RUNS },
    );
    expect(shared).toBeGreaterThan(0);
  });

  it("law 4: a port that throws, hangs or gives a bad verdict gives the trace of the null port", async () => {
    const faults: readonly (readonly [string, DiagnosisPort])[] = [
      ["throws", portOf(() => { throw new Error("no route table"); })],
      ["rejects", portOf(() => Promise.reject(new Error("no route table")))],
      ["hangs", portOf(() => new Promise(() => undefined))],
      ["throws at the key", portOf(() => Promise.resolve(verdictOf({ kind: "retry" })), () => { throw new Error("no key"); })],
      ["gives nothing", portOf(() => Promise.resolve(undefined as unknown as Verdict))],
      ["gives an action with no kind", portOf(() => Promise.resolve(verdictOf({ kind: "reboot" } as unknown as Action)))],
      ["gives a confidence above 1", portOf(() => Promise.resolve(verdictOf({ kind: "retry" }, { confidence: 2 })))],
    ];
    await fc.assert(
      fc.asyncProperty(caseOf({ backoff: "some" }), fc.constantFrom(...faults), async (one, [, port]) => {
        const { rig: made, records } = loopWith({ schedule: one.schedule, script: scriptOf(one), seed: one.seed }, port);
        expect(await traceOf(made, one.stopAt)).toEqual(await traceOf(bare(one), one.stopAt));
        for (const record of records) {
          expect(record).toMatchObject({ taken: "none", reason: "fault" });
          expect(record.fault).not.toBeNull();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("law 6: a verdict below the floor of its action gives the trace of the null port", async () => {
    const actions = fc.constantFrom<Action>({ kind: "retry" }, { kind: "back-off", least: s(5) }, { kind: "change-path" }, { kind: "change-copy" }, { kind: "wait-network", key: "network" }, { kind: "stop", until: null });
    let declined = 0;
    await fc.assert(
      fc.asyncProperty(caseOf({ backoff: "some" }), actions, fc.double({ min: 0, max: FLOOR, maxExcluded: true, noNaN: true }), async (one, action, confidence) => {
        const port = portOf(() => Promise.resolve(verdictOf(action, { confidence })));
        const { rig: made, records } = loopWith({ schedule: one.schedule, script: scriptOf(one), seed: one.seed }, port);
        expect(await traceOf(made, one.stopAt)).toEqual(await traceOf(bare(one), one.stopAt));
        for (const record of records) expect(record).toMatchObject({ taken: "none", reason: "floor" });
        declined += records.length;
      }),
      { numRuns: RUNS },
    );
    expect(declined).toBeGreaterThan(0);
  });

  it("each trace with a taken action replays on the machine of the loop", async () => {
    let taken = 0;
    const actions = fc.constantFrom<Action>({ kind: "retry" }, { kind: "back-off", least: ms(1) }, { kind: "back-off", least: ms(90) });
    await fc.assert(
      fc.asyncProperty(caseOf({ backoff: "some" }), actions, fc.integer({ min: 0, max: 40 }), async (one, action, delay) => {
        let clock: { after(ms: number, run: () => void): unknown } | undefined;
        const port = portOf(() => new Promise((resolve) => clock!.after(delay, () => resolve(verdictOf(action)))));
        const { rig: made, records } = loopWith({ schedule: one.schedule, script: scriptOf(one), seed: one.seed }, port);
        clock = made.fake;
        await traceOf(made, one.stopAt);
        expect(replay(LOOP_MACHINE, made.transitions)).toEqual([]);
        taken += records.filter((record) => record.taken !== "none").length;
        // a verdict that comes after the next round started is late, and it changes nothing
        for (const record of records) expect([null, "late", "retry-spent", "fault", "cannot-take"]).toContain(record.reason);
      }),
      { numRuns: RUNS },
    );
    expect(taken).toBeGreaterThan(0);
  });
});

const SCOPE = rootScope({ name: "test", clock: fakeClock() });
const failureOf = (patch: Partial<Failure> = {}): Failure => ({
  source: { kind: "call", name: "api" },
  target: { scheme: "https", host: "api.example", port: 443 },
  cause: "connect ECONNREFUSED",
  code: "ECONNREFUSED",
  timedOut: false,
  took: ms(3),
  sequence: 1,
  scope: SCOPE,
  ...patch,
});

describe("the actions of a loop", () => {
  const schedule = base({ from: "end", backoff: NO_JITTER });
  const always = (action: Action, patch: Partial<Verdict> = {}) => portOf(() => Promise.resolve(verdictOf(action, patch)));

  it("starts the next round at once for a retry, and only for the first failure of a sequence", async () => {
    const { rig: made, records } = loopWith({ schedule, script: () => fail(10) }, always({ kind: "retry" }));
    made.handle.start();
    await made.fake.advance(60);
    // the first failure ends at 10, and its retry starts at 10. The second one waits its backoff of 20
    expect(made.starts()).toEqual([0, 10, 40]);
    expect(records.map(({ taken, reason }) => [taken, reason])).toEqual([["retry", null], ["none", "retry-spent"], ["none", "retry-spent"]]);
    await made.handle.stop();
  });

  it("keeps the next round back for the least time of a back-off, and never makes the backoff shorter", async () => {
    const long = loopWith({ schedule, script: (round) => (round === 1 ? fail(10) : pass(10)) }, always({ kind: "back-off", least: ms(200) }));
    long.rig.handle.start();
    await long.rig.fake.advance(250);
    expect(long.rig.starts()).toEqual([0, 210]);
    const short = loopWith({ schedule, script: (round) => (round === 1 ? fail(10) : pass(10)) }, always({ kind: "back-off", least: ms(1) }));
    short.rig.handle.start();
    await short.rig.fake.advance(60);
    expect(short.rig.starts()).toEqual([0, 20]);
    expect(short.records[0]).toMatchObject({ taken: "back-off", reason: null });
    await Promise.all([long.rig.handle.stop(), short.rig.handle.stop()]);
  });

  it("bounds the least time of a back-off by the park", async () => {
    const { rig: made } = loopWith({ schedule, script: (round) => (round === 1 ? fail(10) : pass(10)) }, always({ kind: "back-off", least: { value: 1, unit: "day" } }), {}, { park: ms(300) });
    made.handle.start();
    await made.fake.advance(350);
    expect(made.starts()).toEqual([0, 310]);
    await made.handle.stop();
  });

  it("does not wait for a slow port: a verdict after the next start is late", async () => {
    const { rig: made, records } = loopWith(
      { schedule, script: (round) => (round === 1 ? fail(10) : pass(100)) },
      portOf((_, budget) => new Promise((resolve) => made.fake.after(budget.deadline - made.fake.now() - 10, () => resolve(verdictOf({ kind: "retry" }))))),
    );
    made.handle.start();
    await made.fake.advance(100);
    expect(made.starts()).toEqual([0, 20]);
    expect(records).toMatchObject([{ taken: "none", reason: "late", took: 40 }]);
    await made.handle.stop();
  });

  it("asks for a round past its timeout when it settles, with the flag of the timeout", async () => {
    const { rig: made, records } = loopWith({ schedule: { ...schedule, timeout: ms(30) }, script: (round) => (round === 1 ? { ...fail(80), ignores: true } : pass(10)) }, always({ kind: "retry" }));
    made.handle.start();
    await made.fake.advance(85);
    expect(made.starts()).toEqual([0, 80]);
    expect(records).toMatchObject([{ taken: "retry", failure: { timedOut: true, sequence: 1, took: { value: 30, unit: "ms" } } }]);
    await made.handle.stop();
  });

  it("law 5: an action that the loop cannot take keeps the backoff, and the record tells the reason", async () => {
    for (const action of [{ kind: "change-path" }, { kind: "change-copy" }, { kind: "wait-network", key: "network" }, { kind: "stop", until: null }] as const) {
      const { rig: made, records } = loopWith({ schedule, script: () => fail(10) }, always(action));
      made.handle.start();
      await made.fake.advance(45);
      expect(made.starts(), action.kind).toEqual([0, 20]);
      expect(records[0], action.kind).toMatchObject({ taken: "none", reason: "cannot-take", verdict: { action } });
      await made.handle.stop();
    }
    // a loop with no backoff keeps its period
    const { rig: made, records } = loopWith({ schedule: base({ from: "end" }), script: () => fail(10) }, always({ kind: "retry" }));
    made.handle.start();
    await made.fake.advance(115);
    expect(made.starts()).toEqual([0, 110]);
    expect(records[0]).toMatchObject({ taken: "none", reason: "cannot-take" });
    await made.handle.stop();
  });

  it("law 5: a label that the transport does not know gives the action with no label, and the record names it", async () => {
    const taken: Action[] = [];
    const transport = { actions: ["change-path"] as const, labels: ["ipv4"], take: (action: Action) => taken.push(action) > 0 };
    for (const prefer of ["ipv4", "satellite"]) {
      const { rig: made, records } = loopWith({ schedule, script: () => fail(10) }, always({ kind: "change-path", prefer }), { transport });
      made.handle.start();
      await made.fake.advance(15);
      expect(records).toMatchObject([{ taken: "change-path", reason: null, droppedLabel: prefer === "ipv4" ? null : "satellite" }]);
      await made.handle.stop();
    }
    expect(taken).toEqual([{ kind: "change-path", prefer: "ipv4" }, { kind: "change-path" }]);
  });

  it("a transport that throws at its action gives a record of the fault, and the loop goes on", async () => {
    const transport = { actions: ["change-copy"] as const, take: () => { throw new Error("no copy is left"); } };
    const { rig: made, records } = loopWith({ schedule, script: () => fail(10) }, always({ kind: "change-copy" }), { transport });
    made.handle.start();
    await made.fake.advance(25);
    expect(made.starts()).toEqual([0, 20]);
    expect(records).toMatchObject([{ taken: "none", reason: "fault", fault: "the recovery threw: no copy is left" }]);
    await made.handle.stop();
  });
});

describe("the runner", () => {
  const RECOVERY = { actions: ["retry"] as const, take: () => true };

  it("holds a verdict until its time, and at most for the park", async () => {
    const clock = fakeClock();
    let asked = 0;
    const port = portOf(() => {
      asked += 1;
      return Promise.resolve(verdictOf({ kind: "retry" }, { until: clock.now() + (asked === 1 ? 100 : 1e12) }));
    });
    const runner = diagnosis(port, { ...OPTIONS, park: ms(500), clock });
    const shared: boolean[] = [];
    for (const wait of [0, 99, 1, 499, 1]) {
      await clock.advance(wait);
      shared.push((await runner.recover(failureOf(), RECOVERY)).shared);
    }
    expect(shared).toEqual([false, true, false, true, false]);
    expect(asked).toBe(3);
  });

  it("bounds the probes and the bytes, and counts the probes of a diagnosis one time", async () => {
    const clock = fakeClock();
    const answers: boolean[] = [];
    let late: (() => boolean) | undefined;
    const port = portOf(async (_, budget) => {
      for (const size of [400, 700, 400, 100, 100]) answers.push(budget.spend(size));
      late = () => budget.spend(1);
      await Promise.resolve();
      return verdictOf({ kind: "retry" });
    });
    const runner = diagnosis(port, { ...OPTIONS, clock });
    const [first, second] = await Promise.all([runner.recover(failureOf(), RECOVERY), runner.recover(failureOf(), RECOVERY)]);
    expect(answers).toEqual([true, false, true, true, false]);
    expect([first.probes, second.probes]).toEqual([3, 0]);
    expect([first.shared, second.shared]).toEqual([false, true]);
    // the budget is closed after the verdict
    expect(late!()).toBe(false);
  });

  it("aborts each diagnosis at its deadline and at the close, and then asks no more", async () => {
    const clock = fakeClock();
    const signals: AbortSignal[] = [];
    const port = portOf((_, budget) => {
      signals.push(budget.signal);
      return new Promise(() => undefined);
    }, (failure) => failure.cause);
    const runner = diagnosis(port, { ...OPTIONS, clock });
    const first = runner.recover(failureOf({ cause: "a" }), RECOVERY);
    await clock.advance(50);
    expect((await first).fault).toBe("the port gave no verdict in its time");
    // the port did not settle, thus its key is busy
    expect((await runner.recover(failureOf({ cause: "a" }), RECOVERY)).fault).toBe("the port did not settle its last diagnosis");
    const second = runner.recover(failureOf({ cause: "b" }), RECOVERY);
    await clock.advance(1);
    runner.close();
    expect((await second).fault).toBe("the runner closed");
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect((await runner.recover(failureOf({ cause: "c" }), RECOVERY)).fault).toBe("the runner closed");
    expect(signals).toHaveLength(2);
  });

  it("names each problem of the options and of a verdict", () => {
    expect(portProblems(OPTIONS)).toEqual([]);
    const bad: PortOptions = { floors: { ...OPTIONS.floors, stop: 2 }, park: { value: 1, unit: "kg" }, budget: { time: s(0), probes: -1, bytes: 0.5 } };
    expect(portProblems(bad)).toHaveLength(5);
    expect(() => diagnosis(nullPort, bad)).toThrow("the floor of stop is not a number from 0 to 1");
    expect(verdictProblem(verdictOf({ kind: "back-off", least: { value: 1, unit: "kg" } }))).toBe("the least time of the back-off is not a time");
    expect(verdictProblem(verdictOf({ kind: "back-off", least: { value: 1, unit: "no-such-unit" } }))).toBe("the least time of the back-off is not a time");
    expect(verdictProblem(verdictOf({ kind: "stop", until: null }))).toBeNull();
  });
});

describe("the conformance cases of a port", () => {
  for (const one of portCases(() => nullPort, [failureOf()])) it(`the null port: ${one.name}`, () => one.run());

  it("finds a port that breaks each rule", async () => {
    let keys = 0;
    const broken: DiagnosisPort = {
      key: () => `k${(keys += 1)}`,
      diagnose: (_, budget) => {
        for (let probe = 0; probe < 5; probe += 1) budget.spend(1);
        return budget.signal.aborted ? new Promise(() => undefined) : Promise.resolve(verdictOf({ kind: "retry" }));
      },
      recovered: () => Promise.resolve("yes" as unknown as boolean),
    };
    const names: string[] = [];
    for (const one of portCases(() => broken, [failureOf()])) await one.run().catch((error: unknown) => names.push((error as Error).message));
    expect(names).toEqual(["the key changes from one call to the next", "the port asked for 5 probes after the budget refused", "recovered gave a value that is not true or false"]);
    const hangs = portCases(() => portOf(() => new Promise(() => undefined)), [failureOf()], { within: 5 });
    await expect(hangs[1]!.run()).rejects.toThrow("the diagnosis did not settle in 5 ms");
    await expect(hangs[3]!.run()).rejects.toThrow("the diagnosis after the abort did not settle in 5 ms");
  });
});

describe("the telemetry of the port", () => {
  const captures: OwnSdkTelemetryCapture[] = [];
  afterEach(async () => {
    for (const made of captures.splice(0)) await made.shutdown();
  });

  it("gives each verdict as metrics with three attributes, and as a span in the trace of the failure", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const clock = fakeClock();
    const telemetry = diagnosisTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
    const parent = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1 };
    const scope = rootScope({ name: "call", clock, trace: trace.setSpanContext(ROOT_CONTEXT, parent) });
    let confidence = 0.9;
    const port = portOf((_, budget) => {
      budget.spend(10);
      budget.spend(10);
      return new Promise((resolve) => clock.after(20, () => resolve(verdictOf({ kind: "retry" }, { confidence }))));
    });
    const runner = diagnosis(port, { ...OPTIONS, clock, record: telemetry.record });
    for (const next of [0.9, 0.1]) {
      confidence = next;
      const done = runner.recover(failureOf({ scope }), { actions: ["retry"], take: () => true });
      await clock.advance(20);
      await done;
    }
    const { resourceMetrics } = await capture.metricReader.collect();
    const points = resourceMetrics.scopeMetrics
      .flatMap((one) => one.metrics)
      .flatMap((metric) =>
        metric.dataPoints.map((point) => {
          const value = typeof point.value === "number" ? point.value : (point.value as { readonly sum?: number }).sum;
          return `${metric.descriptor.name} ${metric.descriptor.unit} ${JSON.stringify(point.attributes)} = ${value}`;
        }),
      )
      .sort();
    const on = '{"diagnosis.cause":"tcp.refused","diagnosis.action":"retry","diagnosis.source":"call"}';
    expect(points).toEqual([
      `diagnosis.declined {verdict} ${on} = 1`,
      `diagnosis.duration ms ${on} = 40`,
      `diagnosis.probes {probe} ${on} = 4`,
      `diagnosis.verdicts {verdict} ${on} = 2`,
    ]);
    const spans = await capture.spans();
    expect(spans.map((span) => [span.name, span.spanContext().traceId, span.attributes["diagnosis.taken"], span.attributes["diagnosis.reason"]])).toEqual([
      ["diagnosis", parent.traceId, "retry", undefined],
      ["diagnosis", parent.traceId, "none", "floor"],
    ]);
    expect(spans[0]!.attributes).toMatchObject({ "diagnosis.facts": ["port 443 refused"], "diagnosis.failure": "connect ECONNREFUSED", "server.address": "api.example", "server.port": 443 });
  });
});
