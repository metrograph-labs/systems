import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { checkLadder } from "@mark1russell7/rigor-bench";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAULT_FACTOR } from "./held.ts";
import { CHANGED, HOLES, RECOVERY_LADDER, RPO, RTO } from "./recovery.ts";
import { SHARD_LOSSES, SHARD_RUNG, type ShardLoss } from "./recovery-shards.ts";
import { shardDrillRegistry } from "./shard-drill-procedures.ts";
import { holesOf, SHARD_DRILLS, NO_SERVICE, SHARD_LADDER, shardDrill, type ShardDrill, shardDrillFlip, type ShardDrillFacts, shardDrillProblems, shardDrillRead, shardReadings, type ShardWrites } from "./shard-drill.ts";

const NOW = "2027-01-01T12:00:00.000Z";
const SHARDS = 10;
const EVERY = 100;

/** The settings of a drill that the test makes: the age of the oldest lost write and the time to service, in s. */
interface Made {
  readonly loss?: ShardLoss;
  readonly rpo?: number;
  readonly rto?: number;
  readonly minute?: number;
}

/** This function gives the facts of a drill of ten shards, with one write each 100 ms in each shard for 30 s. */
const factsOf = ({ loss = "shard", rpo = 6, rto = 90, minute = 0 }: Made = {}): ShardDrillFacts => {
  const fault = 30_000;
  const stopped = loss === "shard" ? 1 : loss === "node" ? SHARDS / 2 : SHARDS;
  const accepted = Array.from({ length: fault / EVERY }, (_, seq) => [seq, seq * EVERY] as const);
  const kept = accepted.length - Math.round((rpo * 1_000) / EVERY);
  return {
    commit: "a".repeat(40),
    at: `2027-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
    loss,
    tenants: SHARD_RUNG.tenants,
    load: SHARDS * (1_000 / EVERY),
    fault,
    shards: Array.from({ length: SHARDS }, (_, index): ShardWrites => {
      const down = index < stopped;
      return { shard: `shard-${index}`, tenants: SHARD_RUNG.tenants / SHARDS, stopped: down, accepted, kept: [[0, down ? kept - 1 : accepted.length - 1]], served: fault + (down ? rto * 1_000 : EVERY), changed: 0 };
    }),
  };
};
const drillOf = (made?: Made): ShardDrill => shardDrill(factsOf(made));
const LOSSES: readonly ShardLoss[] = ["shard", "node", "each-disk", "shard", "node"];
/** This function gives five drills that hold the rung, with one drill changed. */
const five = (change: Made = {}): ShardDrill[] => LOSSES.map((loss, minute) => drillOf({ loss, minute, ...(minute === 2 ? change : {}) }));
const withShard = (drill: ShardDrill, change: Partial<ShardWrites>): ShardDrill => shardDrill({ ...drill, shards: drill.shards.map((shard, index) => (index === 0 ? { ...shard, ...change } : shard)) });
const outcomeOf = (drills: readonly ShardDrill[], measure: string) => shardDrillRead(drills, NOW).verdict.rungs[0]!.budgets.find((budget) => budget.measure === measure)?.outcome;

describe("the readings of a drill on shards", () => {
  it("come from the writes, for each age of a loss and each time to service", () => {
    // ages from 0 s to 28.7 s, with a time to service that no other age has
    for (const loss of SHARD_LOSSES)
      for (let tenths = 0; tenths <= 290; tenths += 7) {
        const made = { rpo: tenths / 10, rto: 1 + tenths };
        const drill = drillOf({ ...made, loss });
        expect(drill.readings).toEqual(made);
        expect(shardDrillProblems(drill)).toEqual([]);
      }
  });

  it("is the worst shard, and a shard with no service gives no time", () => {
    const [first, ...others] = factsOf({ loss: "node" }).shards;
    const shards = [{ ...first!, kept: [[0, 199]] as const, served: 230_000 }, ...others];
    expect(shardReadings({ fault: 30_000, shards })).toEqual({ rpo: 10, rto: 200 });
    expect(shardReadings({ fault: 30_000, shards: [{ ...first!, served: null }, ...others] }).rto).toBeNull();
  });

  it("finds a lost write below a kept write", () => {
    const { shards } = factsOf();
    expect(holesOf(shards)).toBe(0);
    expect(holesOf([{ ...shards[0]!, kept: [[0, 199], [205, 239]] }, ...shards.slice(1)])).toBe(5);
  });
});

describe("the gate of the rung of 10,000 tenants", () => {
  it("is a right ladder, and it is not in the ladder that the weekly run holds", () => {
    expect(checkLadder(SHARD_LADDER)).toEqual([]);
    expect(RECOVERY_LADDER.rungs.map((rung) => rung.name)).not.toContain(SHARD_RUNG.name);
  });

  it("holds five drills of five within the two budgets", () => {
    expect(shardDrillRead(five(), NOW)).toMatchObject({ held: true, problems: [], verdict: { held: "10000", failed: false } });
    expect(shardDrillRead(five({ rpo: 10, rto: 300 }), NOW).held).toBe(true);
  });

  it.each([
    ["an RPO above its limit", { rpo: 10.1 }, RPO],
    ["an RTO above its limit", { rto: 300.1 }, RTO],
  ])("fails for one drill of five with %s", (_, change, measure) => {
    const read = shardDrillRead(five(change), NOW);
    expect(read).toMatchObject({ held: false, problems: [], verdict: { failed: true } });
    expect(outcomeOf(five(change), measure)).toBe("beyond");
  });

  it("fails for a shard with no service, a hole and a changed tenant", () => {
    const [first, ...others] = five();
    expect(outcomeOf([withShard(first!, { served: null }), ...others], RTO)).toBe("beyond");
    expect(outcomeOf([withShard(first!, { kept: [[0, 250], [252, 299]] }), ...others], HOLES)).toBe("beyond");
    expect(outcomeOf([withShard(first!, { changed: 1 }), ...others], CHANGED)).toBe("beyond");
  });

  it("does not hold with no drill, and with fewer drills than it needs", () => {
    expect(shardDrillRead([], NOW)).toMatchObject({ held: false, verdict: { failed: true } });
    const four = five().slice(0, SHARD_DRILLS - 1);
    expect(shardDrillRead(four, NOW)).toMatchObject({ held: false, problems: [] });
    expect(outcomeOf(four, RPO)).toBe("cannot decide");
  });

  it("turns each budget to beyond under the fault of the flip", () => {
    expect(FAULT_FACTOR).toBeGreaterThan(1);
    expect(shardDrillFlip(five(), NOW)).toEqual([RPO, RTO, HOLES, CHANGED].map((measure) => ({ measure, stayed: [] })));
    expect(shardDrillFlip([], NOW).every((flip) => flip.stayed.length === 1)).toBe(true);
  });

  it.each<readonly [string, (drill: ShardDrill) => ShardDrill, RegExp]>([
    ["a short commit", (drill) => ({ ...drill, commit: "abc1234" }), /is not a full commit/],
    ["a time that is no time", (drill) => ({ ...drill, at: "soon" }), /is not a time/],
    ["too few tenants", (drill) => ({ ...drill, tenants: 9_999 }), /the drill has 9999 tenants/],
    ["a count of tenants that its shards do not hold", (drill) => ({ ...drill, tenants: 20_000 }), /the shards hold 10000 tenants/],
    ["the loss of a node that stopped one shard less than all", (drill) => ({ ...drill, loss: "each-disk" }), /the loss each-disk stopped 1 of 10 shards/],
    ["a loss that stopped nothing", (drill) => withShard(drill, { stopped: false }), /the loss shard stopped 0 of 10 shards/],
    ["a shard with no write", (drill) => withShard(drill, { accepted: [] }), /shard-0 accepted no write/],
    ["a writer that is silent at the fault", (drill) => withShard(drill, { accepted: drill.shards[0]!.accepted.slice(0, 285) }), /shard-0 had no write for 1.6 s in the 15 s before the fault/],
    ["a writer that is silent between two writes", (drill) => withShard(drill, { accepted: drill.shards[0]!.accepted.filter(([seq]) => seq < 100 || seq > 294) }), /shard-0 had no write for 14.5 s/],
    ["writes that start just before the fault", (drill) => withShard(drill, { accepted: drill.shards[0]!.accepted.slice(160) }), /started 14 s before the fault, and 15 s/],
    ["a load that the writes do not show", (drill) => ({ ...drill, load: 1_000 }), /the load is 1000 writes each second, and the record shows 100/],
    ["a load that falls to a tenth before the fault", (drill) => shardDrill({ ...drill, shards: drill.shards.map((shard) => ({ ...shard, accepted: shard.accepted.filter(([seq]) => seq < 140 || seq % 10 === 0) })) }), /the load is 100 writes each second, and the record shows 10/],
    ["the same shard two times", (drill) => withShard(drill, { shard: "shard-1" }), /two shards of the drill have one name/],
    ["no load", (drill) => ({ ...drill, load: 0 }), /the load is 0 writes/],
    ["a service before the fault", (drill) => withShard(drill, { served: 29_000 }), /a time before it/],
    ["an RPO that its writes do not give", (drill) => ({ ...drill, readings: { ...drill.readings, rpo: 1 } }), /states an RPO of 1 s, and its writes give 6 s/],
    ["an RTO that its writes do not give", (drill) => ({ ...drill, readings: { ...drill.readings, rto: 1 } }), /states an RTO of 1 s, and its writes give 90 s/],
  ])("refuses a drill with %s", (_, change, problem) => {
    const drills = five();
    const wrong = change(drills[0]!);
    expect(shardDrillProblems(wrong).join("\n")).toMatch(problem);
    expect(shardDrillRead([wrong, ...drills.slice(1)], NOW).held).toBe(false);
  });

  it("needs a drill of each loss, from one commit", () => {
    const copy = five();
    expect(shardDrillRead([...copy.slice(0, 3), copy[0]!, copy[0]!], NOW)).toMatchObject({ held: false, problems: ["two drills have the time 2027-01-01T10:00:00.000Z, thus one is a copy"] });
    const same = LOSSES.map((_, minute) => drillOf({ minute }));
    expect(shardDrillRead(same, NOW)).toMatchObject({ held: false, problems: ["no drill has the loss node", "no drill has the loss each-disk"] });
    const [first, ...others] = five();
    expect(shardDrillRead([{ ...first!, commit: "b".repeat(40) }, ...others], NOW)).toMatchObject({ held: false, problems: ["the drills are from 2 commits"] });
  });
});

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

describe("the procedure and the command of the gate", () => {
  it("gives the read, a span with its status, and the two readings as metrics", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const registry = shardDrillRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
    const check = async (drills: readonly ShardDrill[]) => outputValue(await invokePath(["lab", "shards", "check"], { drills: JSON.parse(JSON.stringify(drills)) as unknown, now: NOW }, { registry }));
    expect(await check(five())).toMatchObject({ held: true, problems: [], readings: LOSSES.map((loss) => ({ loss, rpo: 6, rto: 90, tenants: 10_000, load: 100 })) });
    expect(await check(five({ rto: 400 }))).toMatchObject({ held: false });
    expect(await check([])).toMatchObject({ held: false });
    const spans = await capture.spans();
    expect(spans.map((span) => [span.name, span.attributes["lab.shards.drills"], span.attributes["lab.shards.held"], span.status.code])).toEqual([
      ["lab.shards.check", 5, true, SpanStatusCode.UNSET],
      ["lab.shards.check", 5, false, SpanStatusCode.ERROR],
      ["lab.shards.check", 0, false, SpanStatusCode.ERROR],
    ]);
    const points = await capture.metricPoints();
    for (const metric of ["lab.shards.drills", "lab.shards.rpo", "lab.shards.rto"])
      expect(points.filter((point) => point.name === metric).map((point) => point.attributes["lab.shards.loss"]).toSorted()).toEqual([...SHARD_LOSSES].toSorted());
  });

  it("gives the readings of the writes, and a drill with no service a time above each budget", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const meter = capture.meterProvider.getMeter("test");
    const recorded: (readonly [string, number])[] = [];
    vi.spyOn(meter, "createHistogram").mockImplementation((name) => ({ record: (value: number) => void recorded.push([name, value]) }));
    const registry = shardDrillRegistry({ meter, tracer: capture.tracerProvider.getTracer("test") });
    const [first] = five();
    const dead = { ...withShard(first!, { served: null }), readings: { rpo: 1, rto: 1 } };
    const answer = await outputValue(await invokePath(["lab", "shards", "check"], { drills: JSON.parse(JSON.stringify([dead])) as unknown, now: NOW }, { registry }));
    expect(answer).toMatchObject({ held: false, readings: [{ rpo: 6, rto: null }] });
    expect(recorded).toEqual([["lab.shards.rpo", 6], ["lab.shards.rto", NO_SERVICE]]);
  });

  it("puts a fault in each measure, with a span that is red when the gate stays green", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const registry = shardDrillRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
    const flip = async (drills: readonly ShardDrill[]) => outputValue(await invokePath(["lab", "shards", "flip"], { drills: JSON.parse(JSON.stringify(drills)) as unknown, now: NOW }, { registry }));
    const red = (await flip(five())) as { readonly flips: readonly { readonly measure: string; readonly red: boolean }[] };
    expect(red.flips.map((each) => each.red)).toEqual([true, true, true, true]);
    // with no drill there is no record to change, thus no measure turns red
    const none = (await flip([])) as typeof red;
    expect(none.flips.map((each) => each.red)).toEqual([false, false, false, false]);
    expect((await capture.spans()).map((span) => [span.name, span.status.code])).toEqual([
      ["lab.shards.flip", SpanStatusCode.UNSET],
      ["lab.shards.flip", SpanStatusCode.ERROR],
    ]);
    const counted = (await capture.metricPoints()).filter((point) => point.name === "lab.shards.flips").map((point) => point.attributes["lab.shards.red"]);
    expect(counted.toSorted()).toEqual([false, false, false, false, true, true, true, true]);
  });

  it("exits with 1 for a folder whose drills do not hold the rung, and with 0 for one that does", async () => {
    const folder = mkdtempSync(join(tmpdir(), "shard-drill-"));
    const write = (drills: readonly ShardDrill[]): void => drills.forEach((drill, index) => writeFileSync(join(folder, `${index}.json`), JSON.stringify(drill)));
    const run = () =>
      new Promise<readonly [unknown, string]>((done) => {
        execFile(process.execPath, ["--import", "tsx", fileURLToPath(new URL("shard-drill-cli.ts", import.meta.url)), "--flip", folder], (error, out) => done([error?.code ?? 0, out]));
      });
    try {
      expect(await run()).toEqual([1, expect.stringContaining("The drills do not hold the rung.")]);
      write(five());
      const [exit, out] = await run();
      expect([exit, out]).toEqual([0, expect.stringContaining("The drills hold the rung.")]);
      expect(out.match(/the rung is beyond/g)).toHaveLength(4);
      writeFileSync(join(folder, "cut.json"), '{"format": "shard');
      writeFileSync(join(folder, "wrong.json"), "{}");
      const [refused, text] = await run();
      expect(refused).toBe(1);
      expect(text).toContain("cut.json is not JSON");
      expect(text).toContain("wrong.json is not a record: format");
      expect(text.match(/RPO 6 s, RTO 90 s/g)).toHaveLength(5);
      for (const name of ["cut.json", "wrong.json"]) rmSync(join(folder, name));
      write(five({ rto: 400 }));
      expect(await run()).toEqual([1, expect.stringContaining("RTO 400 s")]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);
});
