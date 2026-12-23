// The laws of the fallback runner: the time of each path, the first confirmation, the late confirmation, the order that the
// caller gives at each step, and the end of each message. Each case operates on the fake clock.

import { algebraProblems, machineProblems } from "@mark1russell7/automata";
import { replay, type Transition } from "@mark1russell7/automata/replay";
import { machineSchema } from "@mark1russell7/automata/schema";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { ROOT_CONTEXT, trace } from "@opentelemetry/api";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { fallback, FALLBACK_MACHINE, type FallbackOptions, type FallbackPath, type FallbackResult } from "./fallback.ts";
import { ms } from "./loop-rig.ts";
import { fallbackTelemetry } from "./otel.ts";
import { fakeClock } from "./testing.ts";

/** What a path does: it confirms or refuses after a time, or it does nothing. */
interface Script {
  readonly name: string;
  readonly timeout: number;
  readonly after: number;
  readonly does: "confirm" | "refuse" | "nothing";
}

interface Run {
  readonly clock: ReturnType<typeof fakeClock>;
  readonly result: Promise<FallbackResult>;
  readonly transitions: Transition[];
  /** The time of the abort of the signal of each path. */
  readonly aborted: Map<string, number>;
  readonly end: () => FallbackResult | null;
}

const run = (scripts: readonly Script[], options: Partial<FallbackOptions> = {}): Run => {
  const clock = fakeClock();
  const transitions: Transition[] = [];
  const aborted = new Map<string, number>();
  const pathOf = (script: Script): FallbackPath => ({
    name: script.name,
    timeout: ms(script.timeout),
    send: (signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => aborted.set(script.name, clock.now()));
        if (script.does === "confirm") clock.after(script.after, () => resolve("ok"));
        if (script.does === "refuse") clock.after(script.after, () => reject(new Error(`${script.name} refused`)));
      }),
  });
  let end: FallbackResult | null = null;
  const result = fallback({
    name: "alert",
    clock,
    onTransition: (transition) => transitions.push(transition),
    next: (tried) => {
      const script = scripts[tried.length];
      return script === undefined ? null : pathOf(script);
    },
    ...options,
  });
  void result.then((value) => (end = value));
  return { clock, result, transitions, aborted, end: () => end };
};

const script = (name: string, does: Script["does"], after = 0, timeout = 100): Script => ({ name, does, after, timeout });
const starts = (result: FallbackResult | null): unknown[] | undefined => result?.tries.map((one) => [one.path, one.start, one.result]);

describe("the machine of a message", () => {
  it("is a valid document", () => {
    expect(machineSchema.safeParse(FALLBACK_MACHINE).success).toBe(true);
    expect(machineProblems(FALLBACK_MACHINE)).toEqual([]);
    expect(algebraProblems(FALLBACK_MACHINE)).toEqual([]);
  });
});

describe("a message over its paths", () => {
  it("ends at the first confirmation, and starts no later path", async () => {
    const made = run([script("push", "confirm", 40), script("call", "confirm")]);
    await made.clock.advance(500);
    expect(made.end()).toEqual({ state: "delivered", path: "push", took: 40, fault: null, tries: [{ path: "push", start: 0, end: 40, result: "confirmed", error: null }] });
  });

  it("starts the next path at once after a refusal, and after the time-out when a path is silent", async () => {
    const made = run([script("push", "refuse", 30), script("mail", "nothing"), script("call", "confirm", 5)]);
    await made.clock.advance(500);
    expect(starts(made.end())).toEqual([["push", 0, "refused"], ["mail", 30, "dropped"], ["call", 130, "confirmed"]]);
    expect(made.end()).toMatchObject({ state: "delivered", path: "call", took: 135 });
    expect(made.end()?.tries[0]?.error).toBe("push refused");
    // the silent path gets the abort at the end of the message, and not at its own time-out
    expect([...made.aborted]).toEqual([["mail", 135]]);
  });

  it("takes a late confirmation of an older path, and stops the newer path", async () => {
    const made = run([script("push", "confirm", 150), script("call", "confirm", 90)]);
    await made.clock.advance(500);
    expect(made.end()).toMatchObject({ state: "delivered", path: "push", took: 150 });
    expect(starts(made.end())).toEqual([["push", 0, "late"], ["call", 100, "dropped"]]);
    expect([...made.aborted]).toEqual([["call", 150]]);
  });

  it("does not start a path early when an older path refuses after its time-out", async () => {
    const made = run([script("push", "refuse", 150), script("call", "nothing"), script("radio", "confirm")]);
    await made.clock.advance(500);
    expect(starts(made.end())).toEqual([["push", 0, "refused"], ["call", 100, "dropped"], ["radio", 200, "confirmed"]]);
  });

  it("is exhausted when no path is left, also with no path at the start", async () => {
    const made = run([script("push", "nothing"), script("call", "refuse", 10)]);
    await made.clock.advance(500);
    expect(made.end()).toMatchObject({ state: "exhausted", path: null, took: 110 });
    const none = run([]);
    await none.clock.advance(0);
    expect(none.end()).toEqual({ state: "exhausted", path: null, tries: [], took: 0, fault: null });
  });

  it("asks for the next path at each step, thus a part that fails during the message changes the order", async () => {
    const down = new Set<string>();
    const order = [
      { name: "push", needs: "net" },
      { name: "mail", needs: "net" },
      { name: "radio", needs: "radio" },
    ];
    const seen: (readonly string[])[] = [];
    const made = run([], {
      next: (tried) => {
        seen.push(tried);
        const path = order.find((one) => !tried.includes(one.name) && !down.has(one.needs));
        return path === undefined ? null : { name: path.name, timeout: ms(100), send: () => (path.name === "radio" ? Promise.resolve() : new Promise(() => undefined)) };
      },
    });
    await made.clock.advance(50);
    down.add("net");
    await made.clock.advance(500);
    expect(starts(made.end())).toEqual([["push", 0, "dropped"], ["radio", 100, "confirmed"]]);
    expect(seen).toEqual([[], ["push"]]);
  });

  it("stops at the abort of the caller, before the start and during a path", async () => {
    const early = run([script("push", "confirm")], { signal: AbortSignal.abort() });
    await early.clock.advance(100);
    expect(early.end()).toMatchObject({ state: "stopped", tries: [] });
    const control = new AbortController();
    const made = run([script("push", "confirm", 50), script("call", "confirm")], { signal: control.signal });
    await made.clock.advance(20);
    control.abort();
    await made.clock.advance(500);
    expect(made.end()).toMatchObject({ state: "stopped", path: null, took: 20 });
    expect([...made.aborted]).toEqual([["push", 20]]);
  });

  it("names a fault of the order, and does not reject", async () => {
    const good = { name: "push", timeout: ms(10), send: () => Promise.reject(new Error("no")) };
    const cases: readonly (readonly [FallbackOptions["next"], RegExp])[] = [
      [() => { throw new Error("no order"); }, /next threw: no order/],
      [() => good, /the path "push" comes two times/],
      [() => ({ ...good, timeout: ms(-1) }), /time-out of the path "push"/],
      [() => ({ ...good, timeout: { value: 1, unit: "B" } as never }), /time-out of the path "push"/],
    ];
    for (const [next, text] of cases) {
      const made = run([], { next });
      await made.clock.advance(100);
      expect(made.end()?.state).toBe("exhausted");
      expect(made.end()?.fault).toMatch(text);
      expect(made.end()?.tries.length).toBeLessThanOrEqual(1);
    }
  });

  it("takes a throw of a send as a refusal, and a fault of an observer changes nothing", async () => {
    const boom = (): never => { throw new Error("boom"); };
    const made = run([], {
      next: (tried) => (tried.length === 0 ? { name: "push", timeout: ms(10), send: boom } : { name: "call", timeout: ms(10), send: () => Promise.resolve() }),
      record: boom,
      onTransition: boom,
    });
    await made.clock.advance(100);
    expect(made.end()).toMatchObject({ state: "delivered", path: "call", tries: [{ result: "refused", error: "boom" }, { result: "confirmed" }] });
  });
});

describe("the laws of a message", () => {
  // Each path has its own small part in its time, thus no two events of a case are at one time.
  const scriptsOf = fc
    .array(fc.record({ timeout: fc.integer({ min: 1, max: 5 }), after: fc.integer({ min: 0, max: 12 }), does: fc.constantFrom<Script["does"]>("confirm", "refuse", "nothing") }), { maxLength: 4 })
    .map((list) => list.map((one, at): Script => ({ name: `p${at}`, timeout: one.timeout * 100, after: one.after * 100 + 2 ** at, does: one.does })));

  /** The end of a message from a table of times. It uses no code of the runner. */
  const expected = (scripts: readonly Script[]): { state: string; path: string | null; took: number; started: number } => {
    let start = 0;
    let best: { path: string; at: number } | null = null;
    let started = 0;
    for (const one of scripts) {
      if (best !== null && best.at < start) break;
      started += 1;
      if (one.does === "confirm" && (best === null || start + one.after < best.at)) best = { path: one.name, at: start + one.after };
      start += one.does === "refuse" ? Math.min(one.after, one.timeout) : one.timeout;
    }
    if (best !== null && best.at < start) return { state: "delivered", path: best.path, took: best.at, started };
    return { state: "exhausted", path: null, took: start, started };
  };

  it("each message ends as the table of times tells, its trace replays on the machine, and no timer stays", async () => {
    const states = new Set<string>();
    await fc.assert(
      fc.asyncProperty(scriptsOf, async (scripts) => {
        const made = run(scripts);
        await made.clock.advance(10_000);
        const result = made.end();
        const { started, ...rest } = expected(scripts);
        expect(result).toMatchObject(rest);
        expect(result?.tries.map((one) => one.path)).toEqual(scripts.slice(0, started).map((one) => one.name));
        expect(replay(FALLBACK_MACHINE, made.transitions)).toEqual([]);
        // each path that did not settle gets one abort at the end of the message
        expect([...made.aborted.keys()].sort()).toEqual(result?.tries.filter((one) => one.result === "dropped").map((one) => one.path).sort());
        for (const at of made.aborted.values()) expect(at).toBe(result?.took);
        states.add(`${result?.state}`);
      }),
      { numRuns: Number(process.env["FALLBACK_LAW_RUNS"] ?? 300) },
    );
    expect([...states].sort()).toEqual(["delivered", "exhausted"]);
  });
});

describe("the telemetry of a message", () => {
  let capture: OwnSdkTelemetryCapture | undefined;
  afterEach(async () => {
    await capture?.shutdown();
    capture = undefined;
  });

  it("gives the messages, the tries and the duration as metrics, and one span with an event for each try in the trace of the caller", async () => {
    capture = captureTelemetry();
    const { record } = fallbackTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
    const parent = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1 };
    const options = { record, trace: trace.setSpanContext(ROOT_CONTEXT, parent) };
    const good = run([script("push", "refuse", 30), script("call", "confirm", 5)], options);
    await good.clock.advance(500);
    const bad = run([script("push", "nothing")], options);
    await bad.clock.advance(500);

    const { resourceMetrics } = await capture.metricReader.collect();
    const points = resourceMetrics.scopeMetrics
      .flatMap((one) => one.metrics)
      .flatMap((metric) =>
        metric.dataPoints.map((point) => {
          const value = typeof point.value === "number" ? point.value : (point.value as { readonly sum?: number }).sum;
          return `${metric.descriptor.name} ${metric.descriptor.unit} ${Object.values(point.attributes).join(" ")} = ${value}`;
        }),
      )
      .sort();
    expect(points).toEqual([
      "fallback.duration ms alert delivered = 35",
      "fallback.duration ms alert exhausted = 100",
      "fallback.messages {message} alert delivered = 1",
      "fallback.messages {message} alert exhausted = 1",
      "fallback.tries {try} alert call confirmed = 1",
      "fallback.tries {try} alert push dropped = 1",
      "fallback.tries {try} alert push refused = 1",
    ]);
    const [first, second] = await capture.spans();
    expect(first?.spanContext().traceId).toBe(parent.traceId);
    expect(first?.attributes).toEqual({ "fallback.name": "alert", "fallback.state": "delivered", "fallback.tries": 2, "fallback.path": "call" });
    expect(first?.events.map((event) => event.attributes)).toEqual([
      { "fallback.path": "push", "fallback.result": "refused", "fallback.took": 30, "fallback.error": "push refused" },
      { "fallback.path": "call", "fallback.result": "confirmed", "fallback.took": 5 },
    ]);
    expect(second?.status).toEqual({ code: 2, message: "no path confirmed the message" });
  });
});
