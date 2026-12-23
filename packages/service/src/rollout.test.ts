import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { context } from "@opentelemetry/api";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Outcome } from "./latch.ts";
import { rolloutTelemetry } from "./otel.ts";
import type { RolloutEvent, RolloutOptions, RolloutPlan, RolloutUndo } from "./rollout.ts";
import { ROLLOUT_FORMAT, ROLLOUT_UNDOS, rolloutProblems, rolloutState, runRollout } from "./rollout.ts";
import { fakeClock, testLogger } from "./testing.ts";

const s = (value: number) => ({ value, unit: "s" }) as const;
const PLAN: RolloutPlan = {
  format: ROLLOUT_FORMAT,
  name: "relay",
  from: "1.4.0",
  to: "1.5.0",
  cells: ["cell-a", "cell-b"],
  deploy: s(10),
  gate: { trials: 5, limit: 0.5, deadline: s(60), baseline: "required", every: s(1), timeout: s(1) },
  undo: "all",
};

/** Two or more cells with a daemon each. The work of a cell depends on its version. */
const cellsOf = (plan: RolloutPlan, works: (cell: string, version: string) => Outcome) => {
  const versions = new Map(plan.cells.map((cell) => [cell, plan.from]));
  const seen: string[] = [];
  return {
    versions,
    seen,
    deploy: async (cell: string, version: string): Promise<void> => {
      versions.set(cell, version);
      seen.push(`${cell} ${version}`);
    },
    trial: async (cell: string): Promise<Outcome> => works(cell, versions.get(cell)!),
  };
};

/** This function does a rollout on a fake clock to its end. */
const done = async (plan: RolloutPlan, options: Omit<RolloutOptions, "clock">) => {
  const clock = fakeClock();
  let result: Awaited<ReturnType<typeof runRollout>> | undefined;
  let failure: unknown;
  void runRollout(plan, { ...options, clock }).then((value) => (result = value), (error: unknown) => (failure = error));
  for (let i = 0; i < 400 && result === undefined && failure === undefined; i += 1) await clock.advance(500);
  if (failure !== undefined) throw failure;
  return result!;
};

const shutdowns: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const end of shutdowns.splice(0)) await end();
  context.disable();
});

describe("the rollout of a version from cell to cell (SYS-168)", () => {
  it("with a failed canary in the first cell, the second cell keeps the old version", async () => {
    const cells = cellsOf(PLAN, (_, version) => (version === "1.5.0" ? "error" : "ok"));
    const result = await done(PLAN, cells);
    expect(result).toMatchObject({ outcome: "refused", cell: "cell-a", reason: "the canary is failed: over-limit" });
    expect(cells.seen).toEqual(["cell-a 1.5.0", "cell-a 1.4.0"]);
    expect(Object.fromEntries(cells.versions)).toEqual({ "cell-a": "1.4.0", "cell-b": "1.4.0" });
    expect(result.versions).toEqual({ "cell-a": "1.4.0", "cell-b": "1.4.0" });
  });

  it("goes to the next cell only after the gate of the cell before it", async () => {
    const cells = cellsOf(PLAN, () => "ok");
    const events: string[] = [];
    const result = await done(PLAN, { ...cells, record: (event) => void events.push(`${event.ev} ${event.cell} ${Object.fromEntries(cells.versions)["cell-b"]}`) });
    expect(result).toMatchObject({ outcome: "done", versions: { "cell-a": "1.5.0", "cell-b": "1.5.0" } });
    expect(events).toEqual(["deploy cell-a 1.4.0", "gate cell-a 1.4.0", "deploy cell-b 1.5.0", "gate cell-b 1.5.0"]);
    // the last cell has no cell beside it with the old version, thus its canary has no baseline
    expect(result.events.map((event) => (event.ev === "gate" ? event.verdict.baseline.passed > 0 : null))).toEqual([null, true, null, false]);
  });

  it("does not go on when a fault hits the two versions: nobody knows if the new one is good", async () => {
    const cells = cellsOf(PLAN, () => "error");
    expect(await done({ ...PLAN, undo: "none" }, cells)).toMatchObject({ outcome: "refused", reason: "the canary is indeterminate: baseline-differs", versions: { "cell-a": "1.5.0", "cell-b": "1.4.0" } });
  });

  it("undoes the cell or each cell, the last one first, as the plan tells", async () => {
    const works = (cell: string, version: string): Outcome => (cell === "cell-b" && version === "1.5.0" ? "error" : "ok");
    const seen = async (undo: RolloutUndo) => {
      const cells = cellsOf(PLAN, works);
      await done({ ...PLAN, undo }, cells);
      return cells.seen.slice(2);
    };
    expect(await seen("none")).toEqual([]);
    expect(await seen("cell")).toEqual(["cell-b 1.4.0"]);
    expect(await seen("all")).toEqual(["cell-b 1.4.0", "cell-a 1.4.0"]);
  });

  it("bounds a deploy, undoes it, and is stuck when the undo fails too", async () => {
    const aborted: string[] = [];
    const hang = (cell: string, version: string, signal: AbortSignal): Promise<void> =>
      new Promise((_, reject) => signal.addEventListener("abort", () => (aborted.push(`${cell} ${version}`), reject(new Error("cut")))));
    const cells = cellsOf(PLAN, () => "ok");
    const late = await done(PLAN, { ...cells, deploy: (cell, version, signal) => (version === "1.5.0" ? hang(cell, version, signal) : cells.deploy(cell, version)) });
    expect(late).toMatchObject({ outcome: "refused", reason: "the deploy failed: no end in 10000 ms", versions: { "cell-a": "1.4.0" } });
    expect(aborted).toEqual(["cell-a 1.5.0"]);
    const stuck = await done(PLAN, { ...cells, deploy: async () => Promise.reject(new Error("no disk")) });
    expect(stuck).toMatchObject({ outcome: "stuck", cell: "cell-a", reason: "the undo failed: no disk", versions: { "cell-a": null, "cell-b": "1.4.0" } });
  });

  it("stops at the signal with no event for the step in flight, and goes on from its record", async () => {
    const cells = cellsOf(PLAN, () => "ok");
    const owner = new AbortController();
    const record: RolloutEvent[] = [];
    const clock = fakeClock();
    const first = runRollout(PLAN, { ...cells, clock, signal: owner.signal, record: (event) => void record.push(event) });
    await clock.advance(1500);
    owner.abort();
    expect(await first).toMatchObject({ outcome: "stopped", cell: "cell-a" });
    expect(record.map(({ ev }) => ev)).toEqual(["deploy"]);
    const later = await done(PLAN, { ...cells, history: record });
    expect(later.outcome).toBe("done");
    expect(cells.seen).toEqual(["cell-a 1.5.0", "cell-b 1.5.0"]);
    // a deploy in flight at the stop leaves no event too
    const cut = new AbortController();
    const stopped = runRollout(PLAN, { ...cells, clock, signal: cut.signal, deploy: (_c, _v, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cut")))) });
    cut.abort();
    expect(await stopped).toMatchObject({ outcome: "stopped", events: [] });
  });

  it("refuses a plan with problems, and events that are not of the plan", async () => {
    expect(rolloutProblems(PLAN)).toEqual([]);
    expect(rolloutProblems({ ...PLAN, format: "x" as never, name: "", to: "1.4.0", cells: ["a"], undo: "some" as never, deploy: s(0), gate: { ...PLAN.gate, trials: 1 } })).toHaveLength(8);
    expect(rolloutProblems({ ...PLAN, cells: ["a", "b", "a"] })).toEqual(["a cell is two times in the plan"]);
    await expect(runRollout({ ...PLAN, cells: ["a"] }, cellsOf(PLAN, () => "ok"))).rejects.toThrow(/less than two cells/);
    const wrong: RolloutEvent = { ev: "deploy", cell: "cell-b", version: "1.5.0", outcome: "ok", error: null };
    expect(() => rolloutState(PLAN, [wrong])).toThrow(/the event 0 of the rollout relay is the deploy of cell-b/);
    expect(() => rolloutState(PLAN, [{ ...wrong, cell: "cell-a", version: "1.4.0" }])).toThrow(RangeError);
  });

  it("in each rollout, at most one cell has the new version with no ok, and a restart at each event gives the same end", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 5 }),
        fc.constantFrom(...ROLLOUT_UNDOS),
        fc.nat(6),
        fc.constantFrom<Outcome>("ok", "error"),
        fc.nat(12),
        async (count, undo, bad, elsewhere, cutAt) => {
          const plan: RolloutPlan = { ...PLAN, undo, cells: Array.from({ length: count }, (_, index) => `cell-${index}`) };
          const works = (cell: string, version: string): Outcome => (version === plan.from ? elsewhere : cell === `cell-${bad}` ? "error" : "ok");
          const cells = cellsOf(plan, works);
          const passed = new Set<string>();
          const whole = await done(plan, {
            ...cells,
            record: (event) => {
              if (event.ev === "gate" && event.verdict.outcome === "ok") passed.add(event.cell);
              const open = plan.cells.filter((cell) => cells.versions.get(cell) === plan.to && !passed.has(cell));
              expect(open.length).toBeLessThanOrEqual(1);
            },
          });
          expect(whole.versions).toEqual(Object.fromEntries(cells.versions));
          expect(whole.outcome).toBe(bad < count ? "refused" : "done");
          // no cell after the refused one got the new version
          for (const cell of plan.cells.slice(bad + 1)) expect(cells.seen).not.toContain(`${cell} ${plan.to}`);
          const history = whole.events.slice(0, cutAt);
          const again = cellsOf(plan, works);
          for (const [cell, version] of Object.entries(rolloutState(plan, history).versions)) again.versions.set(cell, version!);
          const rest = await done(plan, { ...again, history });
          expect(rest.versions).toEqual(whole.versions);
          expect(rest.events.map(({ ev, cell }) => [ev, cell])).toEqual(whole.events.map(({ ev, cell }) => [ev, cell]));
        },
      ),
      { numRuns: 60 },
    );
  });

  it("gives a span for the rollout with a child for each step, two counters and a log entry for each step", async () => {
    const capture = captureTelemetry();
    shutdowns.push(async () => capture.shutdown());
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const logger = testLogger();
    const telemetry = rolloutTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test"), logger });
    await done(PLAN, { ...cellsOf(PLAN, (_, version) => (version === "1.5.0" ? "error" : "ok")), telemetry });
    const spans = await capture.spans();
    const root = spans.find((span) => span.name === "rollout relay")!;
    expect(root).toMatchObject({ status: { code: 2 }, attributes: { "service.rollout.to": "1.5.0", "service.rollout.outcome": "refused" } });
    const steps = spans.filter((span) => span !== root);
    expect(steps.map((span) => [span.name, span.attributes["service.rollout.cell"], span.attributes["service.rollout.outcome"], span.status.code])).toEqual([
      ["rollout deploy", "cell-a", "ok", 0],
      ["rollout gate", "cell-a", "failed", 2],
      ["rollout undo", "cell-a", "ok", 0],
    ]);
    expect(steps.every((span) => span.parentSpanContext?.spanId === root.spanContext().spanId)).toBe(true);
    const points = await capture.metricPoints();
    expect(points.map(({ name, attributes }) => [name, attributes["service.rollout.step"], attributes["service.rollout.outcome"]])).toEqual([
      ["service.rollout.steps", "deploy", "ok"],
      ["service.rollout.steps", "gate", "failed"],
      ["service.rollout.steps", "undo", "ok"],
      ["service.rollout.answers", undefined, "refused"],
    ]);
    expect(logger.messages("warn")).toEqual(["the gate of the cell cell-a is failed", "the rollout relay to 1.5.0 is refused"]);
    // a rollout that throws ends its span with an error
    const broken = { ...cellsOf(PLAN, () => "ok" as const), record: () => Promise.reject(new Error("no disk")) };
    await expect(done(PLAN, { ...broken, telemetry })).rejects.toThrow("no disk");
    expect((await capture.spans()).at(-1)).toMatchObject({ name: "rollout relay", status: { code: 2 } });
  });
});
