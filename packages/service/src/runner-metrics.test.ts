// The metrics of the runner: `run()` gives the instruments of the loops to each worker loop of the service, with the
// name of the worker as `loop.name`. The app writes no code for them. Each test is a probe of one class of bug: a worker
// with no metric, a metric with the name of the loop core in place of the name of the worker, a metric with the
// telemetry off, or a start that a broken API stops.

import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context, metrics } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkerKnobs } from "./index.ts";
import { workerLoop } from "./index.ts";
import type { RunOptions } from "./lifecycle.ts";
import { exited, rig, run } from "./rig.ts";
import { runnerLoopMetrics } from "./telemetry.ts";

const KNOBS: WorkerKnobs = {
  worker_sleep: { value: 1, unit: "s" },
  unit_processing_time: { value: 0.5, unit: "s" },
  retry_base: { value: 1, unit: "s" },
  retry_cap: { value: 1, unit: "s" },
  close_bound: { value: 1, unit: "s" },
  concurrency: { value: 1, unit: "count" },
};

interface Series {
  readonly metric: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  /** The sum of a counter, or the count of a histogram. */
  readonly value: number;
}

interface RawPoint {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: number | { readonly count: number };
}

/** This function collects each point after the last collection that is not zero. */
const collect = async (capture: OwnSdkTelemetryCapture): Promise<Series[]> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics
    .filter((scope) => scope.scope.name === "@mark1russell7/service")
    .flatMap((scope) =>
      scope.metrics.flatMap((metric) =>
        (metric.dataPoints as readonly RawPoint[]).map((point) => ({
          metric: metric.descriptor.name,
          attributes: point.attributes,
          value: typeof point.value === "number" ? point.value : point.value.count,
        })),
      ),
    )
    .filter((series) => series.value !== 0);
};

const captures: OwnSdkTelemetryCapture[] = [];
const unregisters: (() => void)[] = [];

afterEach(async () => {
  for (const unregister of unregisters.splice(0)) unregister();
  context.disable();
  for (const made of captures.splice(0)) await made.shutdown();
});

/**
 * This function runs the rig with the worker `feed` for some seconds of the fake clock, then its shutdown. The program
 * owns the context and the providers, as a test or an app with its own SDK does. The second iteration fails.
 */
const operate = async (options: RunOptions = {}): Promise<{ readonly series: Series[]; readonly iterations: number }> => {
  const telemetry = captureTelemetry();
  captures.push(telemetry);
  unregisters.push(telemetry.register());
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  let iterations = 0;
  const r = rig();
  const loop = workerLoop(KNOBS, {
    clock: r.clock,
    iteration: () => {
      iterations += 1;
      if (iterations === 2) throw new RangeError("the feed gave a bad page");
    },
  });
  r.svc.worker("feed", loop.knobs, loop);
  const life = await run(r, () => {}, options);
  await r.clock.advance(5000);
  void life.shutdown();
  expect(await exited(r, life)).toBe(0);
  return { series: await collect(telemetry), iterations };
};

describe("the loop metrics of run()", () => {
  it("count the rounds and the failures of each worker, with the name of the worker as loop.name", async () => {
    const { series, iterations } = await operate();
    expect(iterations).toBeGreaterThanOrEqual(3);
    const of = (metric: string): Series[] => series.filter((each) => each.metric === metric);
    expect(of("loop.rounds")).toEqual([{ metric: "loop.rounds", attributes: { "loop.name": "feed", "loop.lane": 0 }, value: iterations }]);
    expect(of("loop.failures")).toEqual([{ metric: "loop.failures", attributes: { "loop.name": "feed", "loop.lane": 0, "error.type": "RangeError" }, value: 1 }]);
    expect(of("loop.round.duration").reduce((sum, each) => sum + each.value, 0)).toBe(iterations);
    // no series names the loop core in place of the worker
    expect(series.filter((each) => each.attributes["loop.name"] !== "feed")).toEqual([]);
  });

  it("record nothing with the telemetry off", async () => {
    const { series, iterations } = await operate({ telemetry: false });
    expect(iterations).toBeGreaterThanOrEqual(3);
    expect(series).toEqual([]);
  });
});

describe("runnerLoopMetrics", () => {
  it("gives nothing when the telemetry is off, with no otel-ts, or with no loader", () => {
    const load = (): never => {
      throw new Error("no load is expected");
    };
    expect(runnerLoopMetrics("off", load)).toBeUndefined();
    expect(runnerLoopMetrics("no otel-ts", load)).toBeUndefined();
    expect(runnerLoopMetrics("owned", null)).toBeUndefined();
  });

  it("does not throw when the API does not load, or when it has no getMeter", () => {
    const broken = (): never => {
      throw new TypeError("a broken package");
    };
    expect(runnerLoopMetrics("owned", broken)).toBeUndefined();
    expect(runnerLoopMetrics("owned", () => ({ metrics: { getMeterProvider: () => undefined } }))).toBeUndefined();
  });

  it("makes the instruments on the meter @mark1russell7/service of the API that it loads", () => {
    const names: string[] = [];
    const meter = metrics.getMeter("unused");
    const made = runnerLoopMetrics({ shutdown: async () => {} }, (specifier) => {
      expect(specifier).toBe("@opentelemetry/api");
      return {
        metrics: {
          getMeterProvider: () => undefined,
          getMeter: (name: string) => {
            names.push(name);
            return meter;
          },
        },
      };
    });
    expect(made).toBeDefined();
    expect(names).toEqual(["@mark1russell7/service"]);
  });
});
