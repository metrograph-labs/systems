import type { KindCell, PhaseRecord, RunOptions } from "@mark1russell7/kind";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { KIND_CATALOGS, KIND_RUNS_KEPT, kindLabRegistry } from "./kind-runs.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

const [first, second] = KIND_CATALOGS["gate"]! as [KindCell, KindCell];

/** This function gives a phase record at `after` seconds of a cell with a bound of 100 s. */
const at = (event: PhaseRecord["event"], phase: PhaseRecord["phase"], after: number, more: Partial<PhaseRecord> = {}): PhaseRecord => ({
  event,
  phase,
  after: { value: after * 1000, unit: "ms" },
  bound: { value: 100, unit: "s" },
  ...more,
});

/** This function gives the lab with a false runner of the cells. The test ends each run with `end`. */
const lab = () => {
  const capture = captureTelemetry();
  captures.push(capture);
  const seen: { cells: readonly KindCell[]; options: RunOptions }[] = [];
  const ends: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const registry = kindLabRegistry({
    out: "/none",
    meter: capture.meterProvider.getMeter("test"),
    tracer: capture.tracerProvider.getTracer("test"),
    run: (cells, options) =>
      new Promise((resolve, reject) => {
        seen.push({ cells, options });
        ends.push({ resolve: () => resolve([]), reject });
      }),
  });
  const call = async (name: string, input: unknown) => (await outputValue(await invokePath(["lab", "kind", name], input, { registry }))) as Record<string, unknown>;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { capture, call, seen, ends, settle };
};

describe("the procedures of the kind lab", () => {
  it("starts a run, and gives each phase of each cell and each stop", async () => {
    const { capture, call, seen, ends, settle } = lab();
    const started = await call("start", { catalog: "gate", cells: [first.id, second.id], runs: 1, environments: 1, bound: 2 });
    expect(started["cells"]).toEqual([first, second].map(({ id, name }) => ({ id, name })));
    const { cells, options } = seen[0]!;
    expect(cells.map((cell) => [cell.id, cell.runs])).toEqual([[first.id, 1], [second.id, 1]]);
    expect(options).toMatchObject({ environments: 1, bound: 2, out: `/none/${String(started["run"])}` });

    // a lab with no log takes each line of the runner
    expect(options.log!("a line")).toBeUndefined();
    const tell = options.onPhase!;
    tell(first, 0, at("start", "setup", 0));
    tell(first, 0, at("start", "warm-up", 60));
    tell(first, 0, at("start", "baseline", 70, { run: 0 }));
    expect(await call("phases", { run: started["run"] })).toMatchObject({ state: "running", why: null, phases: [{ end: "ended", took: { value: 60 } }, { end: "ended" }, { phase: "baseline", run: 0, end: "open", took: null }] });
    tell(first, 0, at("start", "run", 75, { run: 0 }));
    tell(first, 0, at("ended", "run", 90, { run: 0 }));
    tell(second, 0, at("start", "setup", 0));
    tell(second, 0, at("stopped", "setup", 100));
    ends[0]!.resolve();
    await settle();

    const { state, phases } = (await call("phases", { run: started["run"] })) as { state: string; phases: Record<string, unknown>[] };
    expect(state).toBe("ended");
    expect(phases.map((each) => [each["cell"], each["phase"], (each["took"] as { value: number }).value, each["end"]])).toEqual([
      [first.id, "setup", 60, "ended"],
      [first.id, "warm-up", 10, "ended"],
      [first.id, "baseline", 5, "ended"],
      [first.id, "run", 15, "ended"],
      [second.id, "setup", 100, "stopped"],
    ]);
    expect(await call("stops", { run: started["run"] })).toEqual({
      state: "ended",
      why: null,
      stops: [{ cell: second.id, name: second.name, env: 0, phase: "setup", after: { value: 100, unit: "s" }, bound: { value: 100, unit: "s" } }],
    });

    const spans = await capture.spans();
    const parentOf = (span: (typeof spans)[number]) => spans.find((each) => each.spanContext().spanId === span.parentSpanContext?.spanId)?.name;
    expect(spans.map((span) => [span.name, parentOf(span), span.status.code])).toEqual([
      ["lab.kind.setup", "lab.kind.cell", SpanStatusCode.UNSET],
      ["lab.kind.warm-up", "lab.kind.cell", SpanStatusCode.UNSET],
      ["lab.kind.baseline", "lab.kind.cell", SpanStatusCode.UNSET],
      ["lab.kind.run", "lab.kind.cell", SpanStatusCode.UNSET],
      ["lab.kind.cell", "lab.kind.catalog", SpanStatusCode.UNSET],
      ["lab.kind.setup", "lab.kind.cell", SpanStatusCode.ERROR],
      ["lab.kind.cell", "lab.kind.catalog", SpanStatusCode.ERROR],
      ["lab.kind.catalog", undefined, SpanStatusCode.UNSET],
    ]);
    expect(spans[5]!.events.map((event) => [event.name, event.attributes])).toEqual([
      ["lab.kind.stop", { "lab.kind.phase": "setup", "lab.kind.catalog": "gate", "lab.kind.after": 100, "lab.kind.bound": 100 }],
    ]);
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === "lab.kind.phase.duration").map((point) => point.attributes)).toEqual(
      ["setup", "warm-up", "baseline", "run"].map((phase) => ({ "lab.kind.phase": phase, "lab.kind.catalog": "gate" })),
    );
    expect(points.filter((point) => point.name === "lab.kind.stops").map((point) => point.attributes)).toEqual([{ "lab.kind.phase": "setup", "lab.kind.catalog": "gate" }]);
  });

  it("gives the failure of a run and of the phase where it was", async () => {
    const { capture, call, seen, ends, settle } = lab();
    const { run } = await call("start", { catalog: "gate" });
    seen[0]!.options.onPhase!(first, 1, at("start", "setup", 0));
    seen[0]!.options.onPhase!(first, 1, at("ended", "setup", 8, { failure: "Error: no Docker" }));
    ends[0]!.reject(new Error("no Docker"));
    await settle();
    expect(await call("phases", { run })).toMatchObject({ state: "failed", why: "no Docker", phases: [{ env: 1, end: "failed", took: { value: 8 } }] });
    expect(await call("stops", { run })).toMatchObject({ stops: [] });
    expect((await capture.spans()).map((span) => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.ERROR, SpanStatusCode.ERROR]);
  });

  it("does one run at a time, and keeps a limited count of runs", async () => {
    const { call, ends, settle } = lab();
    const { run } = await call("start", { catalog: "gate" });
    await expect(call("start", { catalog: "gate" })).rejects.toThrow(`the run ${String(run)} is not complete`);
    for (let count = 0; count < KIND_RUNS_KEPT; count += 1) {
      ends.at(-1)!.resolve();
      await settle();
      await call("start", { catalog: "gate" });
    }
    await expect(call("phases", { run })).rejects.toThrow("the lab has no run");
  });

  it("refuses a catalog, a cell and a run that it does not have", async () => {
    const { call, seen } = lab();
    await expect(call("start", { catalog: "constructor" })).rejects.toThrow('the lab has no catalog "constructor", it has all, gate');
    await expect(call("start", { catalog: "gate", cells: ["none"] })).rejects.toThrow("the catalog gate has no cell none");
    await expect(call("stops", { run: "none" })).rejects.toThrow('the lab has no run "none"');
    expect(seen).toEqual([]);
  });
});
