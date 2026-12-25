// The gate of the actions (SYS-139 part 4): laws 8 and 9 of the diagnosis port for each class of fault, and their controls.

import { realClock } from "@mark1russell7/algebra/clock";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { calibration } from "@mark1russell7/rigor-statistics";
import type { ActionKind } from "@mark1russell7/service/diagnosis";
import { portCases, portProblems } from "@mark1russell7/service/diagnosis";
import { rootScope } from "@mark1russell7/service/scope";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { causeRegistry } from "./cause-procedures.ts";
import type { CauseClass, CauseOutcome, CausePort } from "./causes.ts";
import { CAUSE_ACTIONS, CAUSE_CLASSES, CAUSE_COSTS, CAUSE_LIMITS, CAUSE_OPTIONS, LIMIT_SEEDS, NO_ADD_ON, READINGS, causeFindings, causeRun, causeSweep, floorsOf, isHarmful, limitsOf, referencePort } from "./causes.ts";

/** This table gives a wrong cause for each class. Its action is not the action of the class. */
const WRONG: Readonly<Record<CauseClass, CauseClass>> = {
  blip: "path",
  overload: "blip",
  path: "link",
  copy: "name",
  link: "path",
  resolver: "copy",
  name: "link",
  certificate: "copy",
  unknown: "certificate",
};

describe("the gate of the actions", () => {
  it("holds the rates of the correct and the harmful actions of each class, on a seed that gave no limit", async () => {
    const rows = await causeSweep({ seed: "gate" });
    expect(rows.map((row) => row.cause)).toEqual([...CAUSE_CLASSES]);
    expect(causeFindings(rows)).toEqual([]);
    for (const { cause, correct, harm } of rows) for (const { rate, low, high } of [correct, harm]) expect(low <= rate && rate <= high && low < high, cause).toBe(true);
  }, 60_000);

  it.each(CAUSE_CLASSES)("fails the laws of a cell with a wrong cause: %s", async (cause) => {
    const rows = await causeSweep({ seed: "gate", causes: [cause], port: referencePort({ cause, as: WRONG[cause] }) });
    expect(causeFindings(rows).map((finding) => finding.check)).toEqual(["correct", "harm"]);
  });

  it("fails an add-on that sends a probe with no budget", async () => {
    const free: CausePort = (world) => {
      const port = referencePort()(world);
      return { ...port, diagnose: async (failure, budget) => (await world.read("dial"), port.diagnose(failure, budget)) };
    };
    const rows = await causeSweep({ seed: "gate", runs: 5, causes: ["path"], port: free });
    expect(causeFindings(rows).map((finding) => finding.check)).toEqual(["budget"]);
  });

  it("has the limits of its five reads: the worst read and the spread of the reads", async () => {
    const reads = [];
    for (const seed of LIMIT_SEEDS) reads.push(await causeSweep({ seed }));
    expect(limitsOf(reads)).toEqual(CAUSE_LIMITS);
  }, 60_000);

  it("gives a loop its next pass earlier than no add-on, for each class that an action can repair", async () => {
    const helped = await causeSweep({ seed: "gate" });
    const without = await causeSweep({ seed: "gate", port: NO_ADD_ON });
    const sooner = CAUSE_CLASSES.filter((_, index) => helped[index]!.back < without[index]!.back);
    expect(sooner).toEqual(expect.arrayContaining(["blip", "path", "copy", "link", "resolver"]));
    // no add-on does no harm, and it has no correct action but for the fault that no action repairs
    expect(without.map((row) => [row.harm.count, row.correct.rate])).toEqual(CAUSE_CLASSES.map((cause) => [0, cause === "unknown" ? 1 : 0]));
  }, 60_000);
});

describe("the floors of the actions", () => {
  const firsts = async (): Promise<{ readonly cause: CauseClass; readonly first: NonNullable<CauseOutcome["first"]> }[]> => {
    const all = [];
    for (const cause of CAUSE_CLASSES) for (let run = 0; run < 300; run += 1) all.push({ cause, first: (await causeRun(cause, `floors/${run}`)).first! });
    return all;
  };

  it("stand on probabilities that are calibrated, and cost less than each floor of a grid but for a small part", async () => {
    const all = await firsts();
    const levels = calibration(all.map(({ cause, first }) => ({ p: Math.round(first.confidence * 5) / 5, hit: first.cause === cause }))).filter((level) => level.n >= 100);
    expect(levels.length).toBeGreaterThanOrEqual(3);
    for (const { stated, rate } of levels) expect(Math.abs(rate - stated), `level ${stated}`).toBeLessThan(0.12);

    const costOf = (kind: Exclude<ActionKind, "none">, floor: number): number =>
      all.reduce((cost, { cause, first }) => {
        if (first.action !== kind || first.confidence < floor) return cost;
        return cost + (first.cause === cause ? -CAUSE_COSTS[kind].gain : CAUSE_COSTS[kind].harm);
      }, 0);
    for (const kind of Object.keys(CAUSE_COSTS) as (keyof typeof CAUSE_COSTS)[]) {
      const least = Math.min(...Array.from({ length: 101 }, (_, index) => costOf(kind, index / 100)));
      const own = costOf(kind, CAUSE_OPTIONS.floors[kind]);
      expect(own, kind).toBeLessThan(0);
      expect(own - least, kind).toBeLessThanOrEqual(0.05 * Math.abs(least));
    }
  }, 60_000);

  it("are higher for an action with more harm, and are options with no problem", () => {
    expect(portProblems(CAUSE_OPTIONS)).toEqual([]);
    expect(CAUSE_OPTIONS.floors.stop).toBeCloseTo(0.9);
    const equal = floorsOf({ ...CAUSE_COSTS, stop: { gain: 1, harm: 1 } });
    expect(equal.stop).toBe(0.5);
    expect(equal.retry).toBe(CAUSE_OPTIONS.floors.retry);
  });
});

describe("the reference add-on", () => {
  const failure = {
    source: { kind: "call" as const, name: "api" },
    target: null,
    cause: "connect ECONNREFUSED",
    code: "ECONNREFUSED",
    timedOut: false,
    took: { value: 3, unit: "ms" as const },
    sequence: 1,
    scope: rootScope({ name: "test", clock: realClock }),
  };
  const make = () => referencePort()({ clock: realClock, noise: 0.1, read: (probe) => Promise.resolve(READINGS[probe][0]), sense: (_, readings) => Promise.resolve(readings[0]) });

  it.each(portCases(make, [failure]).map((one) => [one.name, one] as const))("passes the case of a port: %s", async (_, one) => one.run());

  it("does no harm with the action of the class", () => {
    for (const cause of CAUSE_CLASSES) expect(isHarmful(cause, CAUSE_ACTIONS[cause].kind), cause).toBe(false);
    expect(isHarmful("overload", "retry")).toBe(true);
    expect(isHarmful("blip", "stop")).toBe(true);
    expect(isHarmful("path", "back-off")).toBe(false);
  });

  it("gives the same run for the same seed", async () => {
    expect(await causeRun("link", "one")).toEqual(await causeRun("link", "one"));
  });
});

describe("the procedures of the lab of the causes", () => {
  it("give the rates of each cell, and an error for a cell with a wrong cause", async () => {
    const capture = captureTelemetry();
    try {
      const registry = causeRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
      const call = async (name: string, input: unknown) => (await outputValue(await invokePath(["lab", "causes", name], input, { registry }))) as { readonly rows: readonly unknown[]; readonly findings: readonly unknown[] };
      const good = await call("sweep", { runs: 50, causes: ["path"] });
      expect(good).toMatchObject({ rows: [{ cause: "path", runs: 50 }], findings: [] });
      const wrong = await call("sweep", { runs: 50, causes: ["path"], misread: { cause: "path", as: "name" } });
      expect(wrong.findings).toMatchObject([{ check: "correct", cause: "path" }, { check: "harm", cause: "path" }]);
      expect((await call("check", { rows: JSON.parse(JSON.stringify(wrong.rows)) })).findings).toEqual(wrong.findings);

      // with no add-on, no first action is correct, and nothing harmful occurs
      const none = await call("sweep", { runs: 50, causes: ["path"], port: "none" });
      expect(none).toMatchObject({ rows: [{ correct: { count: 0 }, harm: { count: 0 } }], findings: [{ check: "correct", cause: "path" }] });

      expect((await capture.spans()).map((span) => [span.name, span.status.code])).toEqual([
        ["lab.causes.sweep", SpanStatusCode.UNSET],
        ["lab.causes.sweep", SpanStatusCode.ERROR],
        ["lab.causes.check", SpanStatusCode.ERROR],
        ["lab.causes.sweep", SpanStatusCode.ERROR],
      ]);
      const names = (await capture.metricPoints()).map((point) => [point.name, point.attributes["lab.causes.cause"]]);
      expect(names).toEqual(expect.arrayContaining([["lab.causes.runs", "path"], ["lab.causes.correct", "path"], ["lab.causes.harmful", "path"]]));
    } finally {
      await capture.shutdown();
    }
  });
});
