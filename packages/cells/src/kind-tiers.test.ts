import { existsSync } from "node:fs";
import type { CellResult, Lab, OpenLab } from "@mark1russell7/harness";
import { openLab } from "@mark1russell7/harness";
import type { Cluster } from "@mark1russell7/kind";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { TIER_CELLS, TIER_RUNS, kindTiers, tierRegistry, tiersAgree, type TierVerdict } from "./kind-tiers.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

const docker: OpenLab = () => Promise.reject(new Error("no Docker"));
const kind: OpenLab = () => Promise.reject(new Error("no cluster"));

/** This function gives the comparison on two false tiers, with the decision or the error of each. */
const lab = (decisions: { readonly docker: string; readonly kind: string | Error }, counted = 3) => {
  const capture = captureTelemetry();
  captures.push(capture);
  const seen: string[] = [];
  const registry = tierRegistry({
    meter: capture.meterProvider.getMeter("test"),
    tracer: capture.tracerProvider.getTracer("test"),
    world: async (work) => {
      try {
        return await work({ docker, kind });
      } finally {
        seen.push("closed");
      }
    },
    log: (line) => seen.push(line),
    run: async (cell, say, { open }) => {
      const tier = open === docker ? "docker" : "kind";
      say(cell.name);
      const decision = decisions[tier];
      if (decision instanceof Error) throw decision;
      // the second run of the false tier has no read of the CPU time
      const runs = [{ resources: { end: { cpu: { usage: 1 } } } }, { resources: { end: { cpu: null } } }, {}];
      return { runs, verdict: { decision, counted, voided: 0, outside: [], median: { value: 1500, unit: "ms" }, why: "" } } as unknown as CellResult;
    },
  });
  const compare = async (input: unknown = {}) => (await outputValue(await invokePath(["lab", "tiers", "compare"], input, { registry }))) as Record<string, unknown>;
  return { capture, seen, compare };
};

describe("one cell on two tiers of the lab", () => {
  it("has a black hole at a router, and a toxic at a proxy, with the resources of each target", () => {
    expect(TIER_CELLS).toHaveLength(2);
    expect(TIER_CELLS[1]).toMatchObject({ fault: "toxic", runs: TIER_RUNS, environments: 1, prediction: { detects: true, errno: "EOF" } });
    expect(TIER_CELLS.map((cell) => cell.topology!.hops.map((hop) => hop.kind))).toEqual([["router"], ["proxy"]]);
    expect(TIER_CELLS.every((cell) => cell.resources?.period !== undefined)).toBe(true);
    expect(TIER_CELLS[0]).toMatchObject({ fault: "blackhole", runs: TIER_RUNS, environments: 1, faultAt: { toward: "client" } });
  });

  it("gives the verdict of each tier, in a span for each, and closes the world", async () => {
    const { capture, seen, compare } = lab({ docker: "holds", kind: "holds" });
    const cell = TIER_CELLS[0]!.name;
    expect(await compare()).toMatchObject({ cell, agree: true, tiers: [{ tier: "docker", decision: "holds", median: { value: 1.5, unit: "s" }, readings: 1 }, { tier: "kind", decision: "holds" }] });
    expect(seen).toEqual([`docker: ${cell}`, `kind: ${cell}`, "closed"]);
    const spans = await capture.spans();
    const whole = spans.find((span) => span.name === "lab.tiers.compare")!;
    const runs = spans.filter((span) => span.name === "lab.tiers.run");
    expect(runs.map((span) => span.attributes["lab.tiers.tier"])).toEqual(["docker", "kind"]);
    for (const span of runs) expect(span.parentSpanContext?.spanId).toBe(whole.spanContext().spanId);
    expect(whole.attributes["lab.tiers.agree"]).toBe(true);
    expect(whole.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("tells when the tiers do not agree, and gives the span the status of an error", async () => {
    const { capture, compare } = lab({ docker: "holds", kind: "fails" });
    expect(await compare()).toMatchObject({ agree: false });
    expect((await capture.spans()).find((span) => span.name === "lab.tiers.compare")!.status.code).toBe(SpanStatusCode.ERROR);
  });

  it("does not agree when no run counted", () => {
    const none: TierVerdict = { tier: "docker", decision: "holds", counted: 0, voided: 3, outside: 0, median: null, readings: 0, why: "" };
    expect(tiersAgree([none, { ...none, tier: "kind" }])).toBe(false);
  });

  it("closes the world and records the error of a tier", async () => {
    const { capture, seen, compare } = lab({ docker: "holds", kind: new Error("the pod did not start") });
    await expect(compare()).rejects.toThrow("the pod did not start");
    expect(seen.at(-1)).toBe("closed");
    const failed = (await capture.spans()).filter((span) => span.status.code === SpanStatusCode.ERROR && span.name.startsWith("lab.tiers"));
    expect(failed.map((span) => span.name)).toEqual(["lab.tiers.run", "lab.tiers.compare"]);
  });

  it("opens the second tier in one cluster, and deletes the cluster and its folder after the work", async () => {
    const seen: string[] = [];
    let folder = "";
    const cluster = { delete: async () => void seen.push("deleted") } as unknown as Cluster;
    const world = kindTiers({
      create: async (made, dir) => {
        folder = dir;
        seen.push(`${made.name} with ${made.workers} workers`);
        return cluster;
      },
      open: async (at, target) => {
        seen.push(`open ${String(at === cluster)} ${target.image}`);
        return {} as Lab;
      },
    });
    const { target } = TIER_CELLS[0]!;
    await world(async (tiers) => {
      expect(tiers["docker"]).toBe(openLab);
      expect(existsSync(folder)).toBe(true);
      await tiers["kind"]!(target);
    });
    expect(seen).toEqual(["systems-tiers with 0 workers", `open true ${target.image}`, "deleted"]);
    expect(existsSync(folder)).toBe(false);
    await expect(world(() => Promise.reject(new Error("stop")))).rejects.toThrow("stop");
    expect(seen.at(-1)).toBe("deleted");
  });

  it("needs no log", async () => {
    const run = async (_: unknown, say: (line: string) => void): Promise<CellResult> => {
      say("a line");
      return { runs: [], verdict: { decision: "holds", counted: 1, voided: 0, outside: [], median: null, why: "" } } as unknown as CellResult;
    };
    const registry = tierRegistry({ world: (work) => work({ docker, kind }), run });
    expect(await outputValue(await invokePath(["lab", "tiers", "compare"], {}, { registry }))).toMatchObject({ agree: true });
  });

  it("refuses a cell that it does not have", async () => {
    await expect(lab({ docker: "holds", kind: "holds" }).compare({ cell: "other" })).rejects.toThrow('no cell "other"');
  });
});
