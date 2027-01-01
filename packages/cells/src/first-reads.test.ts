// The first reads: each entry starts cells that exist, the schedule gives each entry its day, and an item stays open while its record waits.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scheduleMinute } from "@mark1russell7/conventions";
import { estimatedTime, shardOf } from "@mark1russell7/kind";
import { valueIn } from "@mark1russell7/quantity";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { ProcedureRegistry, invokePath, outputValue } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { ALL } from "./all.ts";
import { FIRST_READS, FIRST_READ_CRON, FIRST_READ_TURNS, type FirstRead, firstReadAt, firstReadOf, firstReadProcedures } from "./first-reads.ts";
import { DISTRIBUTIONS_NAME, distributionCells } from "./kind-distributions.ts";
import { KIND_CATALOG } from "./kinds.ts";
import { REFRESH_CELLS } from "./refresh.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-01-04T15:12:00Z");
const root = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const starts = FIRST_READS.flatMap((entry) => entry.starts.map((start) => ({ entry, start })));

/** This function gives the inputs that a workflow declares for a dispatch. */
const inputsOf = (workflow: string): string[] => {
  const block = /\n {4}inputs:\n([\s\S]*?)\n {0,2}\S/.exec(root(`.github/workflows/${workflow}`))?.[1] ?? "";
  return [...block.matchAll(/^ {6}(\w+):$/gm)].map((match) => match[1]!);
};

describe("the first reads", () => {
  it("have a name each, and start only inputs that their workflow declares", () => {
    expect(new Set(FIRST_READS.map((each) => each.name)).size).toBe(FIRST_READS.length);
    for (const { name } of FIRST_READS) expect(name).toMatch(/^first-[a-z-]+$/);
    for (const { entry, start } of starts) {
      const known = inputsOf(start.workflow);
      expect(known, start.workflow).toContain("only");
      expect(Object.keys(start.inputs).filter((key) => !known.includes(key)), entry.name).toEqual([]);
    }
  });

  it("start cells that the catalogs have, and no cell in two entries of one workflow", () => {
    for (const { entry, start } of starts.filter(({ start }) => start.workflow !== "kind.yml")) {
      const only = new RegExp(start.inputs["only"]!);
      expect(ALL.filter((cell) => only.test(cell.name)).length, entry.name).toBeGreaterThan(0);
    }
    const cells = starts.filter(({ start }) => start.workflow === "cells.yml").map(({ start }) => new RegExp(start.inputs["only"]!));
    for (const cell of ALL) expect(cells.filter((only) => only.test(cell.name)).length, cell.name).toBeLessThanOrEqual(1);
  });

  it("start no cell that a round of the refresh operates, because the round gives that record", () => {
    const rounds = Object.values(REFRESH_CELLS);
    for (const { entry, start } of starts.filter(({ start }) => start.workflow === "cells.yml")) {
      const only = new RegExp(start.inputs["only"]!);
      const twice = ALL.filter((cell) => only.test(cell.name) && rounds.some((round) => round.test(cell.name)));
      expect(twice.map((cell) => cell.name), entry.name).toEqual([]);
    }
  });

  it("give the cells of the two distributions time to end on each shard", () => {
    const { inputs } = firstReadOf("first-distributions").starts[0]!;
    expect(inputs["only"]).toBe(DISTRIBUTIONS_NAME);
    const cells = distributionCells(KIND_CATALOG);
    for (let shard = 0; shard < Number(inputs["shards"]); shard += 1) {
      const minutes = shardOf(cells, shard, Number(inputs["shards"])).reduce((sum, cell) => sum + valueIn(estimatedTime(cell), "s") / 60, 0);
      // the shard does its cells on kind, and then on k3s
      expect(2 * minutes, `shard ${shard}`).toBeLessThan(Number(inputs["minutes"]) / 2);
    }
  });

  it("wait only for an item of the roadmap that is open", () => {
    const roadmap = root("docs/ROADMAP.md");
    for (const { name, item, read } of FIRST_READS) {
      const status = new RegExp(`^### ${item} · .*\\n\\n- \\*\\*Status:\\*\\* (.*)$`, "m").exec(roadmap)?.[1];
      expect(status, `${item} of ${name}`).toBeDefined();
      if (read === undefined) expect(status, `${item} is done, but the record of ${name} has no reader: write the id of its run in read`).not.toBe("done");
    }
  });
});

describe("the day of a first read", () => {
  it("comes for each entry in turn, thus each entry starts one time in a cycle", () => {
    const cycle = FIRST_READS.map((_, day) => firstReadAt(new Date(START + day * DAY))?.name);
    expect([...cycle].sort()).toEqual(FIRST_READS.map((each) => each.name).sort());
    expect(firstReadAt(new Date(START + FIRST_READS.length * DAY))?.name).toBe(cycle[0]);
  });

  it("stays the same for each other entry when a person read one, and the day of that one starts nothing", () => {
    const [done, ...rest] = FIRST_READS as [FirstRead, ...FirstRead[]];
    const list = [{ ...done, read: "51635804996" }, ...rest];
    for (let day = 0; day < list.length; day += 1) {
      const at = new Date(START + day * DAY);
      const before = firstReadAt(at)!;
      expect(firstReadAt(at, list)?.name).toBe(before.name === done.name ? undefined : before.name);
    }
    expect(firstReadAt(new Date(START), [])).toBeUndefined();
    expect(firstReadOf(done.name, list).read).toBe("51635804996");
    expect(() => firstReadOf("first-nothing")).toThrow("no first read has the name first-nothing");
  });
});

describe("the turns of a first read", () => {
  it("are two, from the first day of the entry: a record that nobody reads does not start for ever", () => {
    const turns = new Map<string, number>();
    const from = Date.parse(FIRST_READS[0]!.since) - 30 * DAY;
    for (let day = 0; day < 365; day += 1) {
      const entry = firstReadAt(new Date(from + day * DAY));
      if (entry === undefined) continue;
      expect(from + day * DAY).toBeGreaterThanOrEqual(Date.parse(entry.since));
      turns.set(entry.name, (turns.get(entry.name) ?? 0) + 1);
    }
    expect([...turns.keys()].sort()).toEqual(FIRST_READS.map((each) => each.name).sort());
    expect(new Set(turns.values())).toEqual(new Set([FIRST_READ_TURNS]));
  });
});

describe("the workflow Studies", () => {
  const text = root(".github/workflows/studies.yml");

  it("starts the first read of each day, at the minute of the rule runner-budget", () => {
    expect(text).toContain(`- cron: "${FIRST_READ_CRON}"`);
    expect(text).toContain(`(github.event.schedule == '${FIRST_READ_CRON}' && 'first')`);
    expect(FIRST_READ_CRON.split(" ")[0]).toBe(String(scheduleMinute("metrograph-labs/systems", ".github/workflows/studies.yml")));
  });

  it("gets one line of JSON for each start from the script", () => {
    const cells = fileURLToPath(new URL("..", import.meta.url));
    const out = execFileSync(process.execPath, ["--import", "tsx", "src/own-refresh-cli.ts", "first-tick"], { cwd: cells, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    expect(out.trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual(firstReadOf("first-tick").starts);
  });
});

describe("the procedure lab.reads.first", () => {
  it("gives the entry of a day with a span and a count of its starts, and an error for an unknown name", async () => {
    const capture = captureTelemetry();
    try {
      const registry = new ProcedureRegistry();
      registry.registerAll(firstReadProcedures({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") }));
      const call = async (input: unknown) => outputValue(await invokePath(["lab", "reads", "first"], input, { registry }));
      const at = new Date(START).toISOString();
      const entry = firstReadAt(new Date(START))!;
      expect(await call({ at })).toEqual({ name: entry.name, item: entry.item, next: entry.next, starts: entry.starts, waiting: FIRST_READS.filter((each) => each.read === undefined).map((each) => each.name) });
      expect(await call({ at, name: "first-tick" })).toMatchObject({ item: "SYS-82", starts: [{ workflow: "vm.yml" }, { workflow: "vm.yml" }, { workflow: "vm.yml" }] });
      await expect(call({ at, name: "first-nothing" })).rejects.toThrow("first-nothing");
      const spans = await capture.spans();
      expect(spans.map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
      expect(spans[1]!.attributes).toMatchObject({ "lab.reads.count": 3 });
      expect((await capture.metricPoints()).map((point) => point.attributes["lab.reads.workflow"])).toContain("vm.yml");
    } finally {
      await capture.shutdown();
    }
  });
});
