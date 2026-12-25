// The reference service under a chaos schedule: the plan, the law of the wait, the verdict on runs that keep or break the law, and the procedure.
import type { Measured, RunLoad } from "@mark1russell7/harness";
import { PULSE_LATE, environmentProblems, verdictOf } from "@mark1russell7/harness";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { ProcedureRegistry, invokePath, outputValue } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { selectedOf, selectionOf, sourceOf } from "./all.ts";
import { RUNS, s } from "./catalog.ts";
import { CHAOS_CELLS, CHAOS_PLAN, CHAOS_RUNG, chaosCell, chaosLaw, chaosProcedures, chaosPulses, chaosTimes, waitOf } from "./chaos.ts";
import { faultedVerdict } from "./held.ts";
import { VOID_MARGIN, decidingCount } from "./ladder.ts";

const [CELL] = CHAOS_CELLS as [(typeof CHAOS_CELLS)[number]];
const PULSES = chaosPulses(CHAOS_PLAN);
const TIMES = chaosTimes(CHAOS_RUNG, CHAOS_PLAN);

/** This function gives the counted runs of a service: `latency` gives the time of the reply to an arrival, and `failed` the failed arrivals of a run. */
const runsOf = (latency: (at: number) => number, failed = 0): Measured[] => {
  const load: RunLoad = { planned: TIMES.length, unsent: 0, unfinished: 0, failed, latency: TIMES.map(latency), service: TIMES.map(latency), lag: TIMES.map(() => 0.3), censored: [] };
  return Array.from({ length: RUNS }, (_, index) => ({ environment: 0, index, elapsed: null, void: null, finding: null, outcome: { kind: "answered" }, retransmissions: 0, load }) as unknown as Measured);
};
const decision = (runs: readonly Measured[]) => verdictOf(CELL.prediction, runs, s(0.004)).decision;

describe("the chaos schedule of the reference service (SYS-93)", () => {
  it("freezes the service and the store in turn, at seeded times that do not overlap", () => {
    expect(PULSES.map((pulse) => (pulse.place === "target" ? "store" : pulse.place.hop))).toEqual(["reference", "target", "reference", "target", "reference"].map((name) => (name === "target" ? "store" : name)));
    expect(chaosPulses(CHAOS_PLAN)).toEqual(PULSES);
    expect(chaosPulses({ ...CHAOS_PLAN, seed: "chaos.100.b" })).not.toEqual(PULSES);
    expect(environmentProblems(CELL)).toEqual([]);
    expect(() => chaosPulses({ ...CHAOS_PLAN, rate: 0.000_001 })).toThrow("gives no freeze");
    expect(() => chaosPulses({ ...CHAOS_PLAN, seconds: 6 })).toThrow("wanted more than 6 s");
  });

  it("gives the wait to the end of a freeze, and no wait outside it", () => {
    const one = [{ from: 1_000, to: 1_500, place: "target" as const }];
    expect([999, 1_000, 1_400, 1_500].map((at) => waitOf(one, at))).toEqual([0, 500, 100, 0]);
    // 100 arrivals 10 ms apart from 1 s: 50 of them wait 500 ms to 10 ms
    expect(chaosLaw(one, Array.from({ length: 100 }, (_, i) => 1_000 + i * 10))).toEqual({ planned: 100, held: 50, p95: 450, p99: 490, max: 500 });
  });

  it("has enough arrivals to decide the availability of its rung, also with 2 void runs", () => {
    expect((RUNS - VOID_MARGIN) * TIMES.length).toBeGreaterThanOrEqual(decidingCount(1 - CHAOS_RUNG.availability));
  });

  it("holds for a service that answers at the end of each freeze", () => {
    expect(decision(runsOf((at) => waitOf(PULSES, at) + 2))).toBe("holds");
    expect(decision(runsOf((at) => waitOf(PULSES, at) + 80))).toBe("holds");
  });

  it("fails for a run with no freeze, for a slow recovery and for a lost request", () => {
    // the injector did nothing: the bottom of the band finds it
    expect(decision(runsOf(() => 2))).toBe("fails");
    // the service continues 200 ms after each freeze
    expect(decision(runsOf((at) => (waitOf(PULSES, at) === 0 ? 2 : waitOf(PULSES, at) + 200)))).toBe("fails");
    // one arrival of each freeze gets an error
    expect(decision(runsOf((at) => waitOf(PULSES, at) + 2, PULSES.length))).toBe("fails");
    expect(faultedVerdict(CELL, runsOf((at) => waitOf(PULSES, at) + 2)).decision).toBe("fails");
  });

  it("keeps its band for each signal that the harness accepts", () => {
    const late = PULSES.map((pulse) => ({ ...pulse, from: pulse.from + PULSE_LATE, to: pulse.to + PULSE_LATE }));
    expect(decision(runsOf((at) => waitOf(late, at) + 2))).toBe("holds");
    const short = PULSES.map((pulse) => ({ ...pulse, from: pulse.from + PULSE_LATE }));
    expect(decision(runsOf((at) => waitOf(short, at) + 2))).toBe("holds");
  });

  it("is in the run of each night", () => {
    expect(selectedOf(sourceOf("night"), selectionOf("night", undefined), 0, 1).map((cell) => cell.name)).toContain(CELL.name);
  });

  it("gives the law of a plan as a procedure, with a span and a count of the freezes", async () => {
    const capture = captureTelemetry();
    try {
      const registry = new ProcedureRegistry();
      registry.registerAll(chaosProcedures({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") }));
      const call = async (input: unknown) => outputValue(await invokePath(["lab", "chaos", "law"], input, { registry }));
      const answer = (await call({})) as { readonly freezes: readonly { readonly from: number; readonly place: string }[]; readonly law: unknown };
      expect(answer.law).toEqual(chaosLaw(PULSES, TIMES));
      expect(answer.freezes.map(({ from, place }) => [from, place])).toEqual(PULSES.map((pulse) => [pulse.from, pulse.place === "target" ? "store" : "service"]));
      await expect(call({ plan: { ...CHAOS_PLAN, rate: 0.000_001 } })).rejects.toThrow("gives no freeze");
      const spans = await capture.spans();
      expect(spans.map((span) => [span.name, span.status.code])).toEqual([["lab.chaos.law", SpanStatusCode.UNSET], ["lab.chaos.law", SpanStatusCode.ERROR]]);
      expect(spans[0]!.attributes).toMatchObject({ "lab.chaos.seed": CHAOS_PLAN.seed, "lab.chaos.count": PULSES.length });
      expect((await capture.metricPoints()).map((point) => point.attributes["lab.chaos.place"]).sort()).toEqual(["service", "store"]);
    } finally {
      await capture.shutdown();
    }
  });

  it("makes a cell for a plan of another rung", () => {
    const small = chaosCell({ tenants: 10, availability: 0.995 }, { ...CHAOS_PLAN, seconds: 30 });
    expect(small.name).toMatch(/^CHAOS[.]10, 10 tenants and 1 active for 30 s, \d+ freezes/);
    expect(environmentProblems(small)).toEqual([]);
  });
});
