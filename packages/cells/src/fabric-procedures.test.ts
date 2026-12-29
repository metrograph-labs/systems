import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, type Meter } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { fabricRegistry } from "./fabric-procedures.ts";
import { fabricRecords, type FabricTimes } from "./fabric-records.fixture.ts";

const captures: OwnSdkTelemetryCapture[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** This function gives the lab with a capture of its telemetry, and a call of one of its procedures. */
const lab = () => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = fabricRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
  const call = async (name: string, input: unknown) => outputValue(await invokePath(["lab", "fabric", name], input, { registry }));
  return { capture, call };
};

/** The records as a reader gets them from a file. */
const written = (times?: Partial<FabricTimes>): unknown[] => JSON.parse(JSON.stringify(fabricRecords(times))) as unknown[];
/** These records are of a fabric whose BFD does not detect: the hold timer moves each leaf. */
const DEAF: Partial<FabricTimes> = { bfd: [5.3, 5.4], bfdRecovery: 6.55 };

describe("the procedures of the three clocks", () => {
  it("give the prediction before a run, with its HZ on the span", async () => {
    const { capture, call } = lab();
    const { clocks } = (await call("clocks", { hz: 1000 })) as { clocks: { name: string; low: number }[] };
    expect(clocks.map(({ name, low }) => [name, low])).toEqual([["bfd", 0.48], ["bgp", 4], ["tcp", 924.6]]);
    expect((await capture.spans()).map((span) => [span.name, span.attributes["lab.fabric.hz"], span.status.code])).toEqual([["lab.fabric.clocks", 1000, SpanStatusCode.UNSET]]);
  });

  it("take records that obey the prediction, and mark a read with a problem as an error", async () => {
    const { capture, call } = lab();
    expect(await call("read", { records: written() })).toMatchObject({ problems: [] });
    const { problems } = (await call("read", { records: written(DEAF) })) as { problems: string[] };
    expect(problems).toContain("BFD moved a leaf after 5.4 s, not before the first move of the hold timer at 5.2 s");
    expect((await capture.spans()).map((span) => [span.name, span.attributes["lab.fabric.runs"], span.attributes["lab.fabric.broken.order"], span.status.code])).toEqual([
      ["lab.fabric.read", 24, 0, SpanStatusCode.UNSET],
      ["lab.fabric.read", 24, problems.length, SpanStatusCode.ERROR],
    ]);
    const points = (await capture.metricPoints()).filter((point) => point.name === "lab.fabric.reads");
    expect(points.map((point) => point.attributes)).toEqual([{ "lab.fabric.held": true }, { "lab.fabric.held": false }]);
  });

  it("give the time of each call, and the type of the error of a call that throws", async () => {
    const { capture, call } = lab();
    await call("clocks", {});
    const noCounter = Object.assign(Object.create(capture.meterProvider.getMeter("test")) as Meter, {
      createCounter: () => ({ add: () => { throw new TypeError("the counter is broken"); } }),
    });
    const broken = fabricRegistry({ meter: noCounter, tracer: capture.tracerProvider.getTracer("test") });
    await expect(invokePath(["lab", "fabric", "read"], { records: written() }, { registry: broken }).then(outputValue)).rejects.toThrow("the counter is broken");
    const points = (await capture.metricPoints()).filter((point) => point.name === "lab.fabric.duration");
    expect(points.map((point) => point.attributes)).toEqual([{ "lab.fabric.procedure": "lab.fabric.clocks" }, { "lab.fabric.procedure": "lab.fabric.read", "error.type": "TypeError" }]);
  });

  it("name a record of another format, and refuse a record of another shape", async () => {
    const { capture, call } = lab();
    const [first, ...rest] = written() as [object, ...object[]];
    const { problems } = (await call("read", { records: [{ ...first, format: "loom.cell-record/0" }, ...rest] })) as { problems: string[] };
    expect(problems).toEqual(["E3.T01 client idle, blackhole: holds, not a record: the format is loom.cell-record/0"]);
    await expect(call("read", { records: [{ ...first, runs: null }] })).rejects.toThrow(/runs/);
    // the refusal is before the handler: the read above has the only span
    expect(await capture.spans()).toHaveLength(1);
  });
});

describe("the command line of the three clocks", () => {
  const start = (records: readonly unknown[]) => {
    const folder = mkdtempSync(join(tmpdir(), "fabric-clocks-"));
    folders.push(folder);
    for (const [at, record] of records.entries()) writeFileSync(join(folder, `${at}.json`), JSON.stringify(record));
    writeFileSync(join(folder, "summary.ndjson"), "{}\n");
    return spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fabric-cli.ts", import.meta.url)), folder], { encoding: "utf8", timeout: 60_000 });
  };

  it("exits with 0 for records that obey the prediction, and prints the clocks and each run", () => {
    const { status, stdout } = start(written());
    expect(stdout).toContain("bfd: the leaf moves its route after 0.48 s to 0.8 s");
    expect(stdout).toContain("E3.F1.bgp, run 1.1: leaf1 moved after 5.2 s, leaf2 after 5.3 s, the request ended after 6.55 s, 4 retransmissions");
    expect(stdout).toContain("The predicted order holds.");
    expect(status).toBe(0);
  });

  it("exits with 1 when BFD does not detect, and when a folder has no record", () => {
    const deaf = start(written(DEAF));
    expect(deaf.stdout).toContain("PROBLEM E3.F1.bfd, run 0.0: leaf1 moved after 5.3 s, not in 0.48 s to 0.8 s");
    expect(deaf.status).toBe(1);
    const empty = start([]);
    expect(empty.stdout).toContain("6 problems.");
    expect(empty.status).toBe(1);
  });
});
