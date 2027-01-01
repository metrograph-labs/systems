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
import { FIRST_READS, FIRST_READ_CRON, FIRST_READ_GAP, type FirstRead, firstReadAt, firstReadOf, firstReadProcedures, firstReadsOver } from "./first-reads.ts";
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

/** This function gives the days of a year with a turn, by the name of the entry. */
const turnsOf = (reads: readonly FirstRead[]): Map<string, string[]> => {
  const turns = new Map<string, string[]>();
  for (let day = -30; day < 335; day += 1) {
    const at = new Date(START + day * DAY);
    const entry = firstReadAt(at, reads);
    if (entry !== undefined) turns.set(entry.name, [...(turns.get(entry.name) ?? []), at.toISOString().slice(0, 10)]);
  }
  return turns;
};

describe("the turns of a first read", () => {
  const later = (since: string): string => new Date(Date.parse(since) + FIRST_READ_GAP * DAY).toISOString().slice(0, 10);

  it("are two for each entry, on its day and a week later: no two entries have a turn on one day", () => {
    const waiting = FIRST_READS.filter((each) => each.read === undefined);
    expect(turnsOf(waiting)).toEqual(new Map(waiting.map((each) => [each.name, [each.since, later(each.since)]])));
  });

  it("stay on their days when the list gets an entry, and when a person read one", () => {
    const [done, ...rest] = FIRST_READS as [FirstRead, ...FirstRead[]];
    const extra: FirstRead = { ...done, name: "first-extra", since: "2027-02-01" };
    const before = turnsOf(rest);
    const after = turnsOf([extra, { ...done, read: "51635804996" }, ...rest]);
    expect(after.get("first-extra")).toEqual(["2027-02-01", "2027-02-08"]);
    after.delete("first-extra");
    expect(after).toEqual(before);
    expect(firstReadOf(done.name, [{ ...done, read: "51635804996" }]).read).toBe("51635804996");
    expect(() => firstReadOf("first-nothing")).toThrow("no first read has the name first-nothing");
  });

  it("are over after the second one: the entry stays in the warning until a person reads its record", () => {
    const entry: FirstRead = { ...FIRST_READS[0]!, since: "2027-01-04" };
    const over = (day: number, read?: string) => firstReadsOver(new Date(START + day * DAY), [read === undefined ? entry : { ...entry, read }]).length;
    expect([0, FIRST_READ_GAP, FIRST_READ_GAP + 1, 300].map((day) => over(day))).toEqual([0, 0, 1, 1]);
    expect(over(300, "51635804996")).toBe(0);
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
      expect(await call({ at })).toEqual({ name: entry.name, item: entry.item, next: entry.next, starts: entry.starts, waiting: FIRST_READS.filter((each) => each.read === undefined).map((each) => each.name), over: [] });
      expect(await call({ at, name: "first-tick" })).toMatchObject({ item: "SYS-82", starts: [{ workflow: "vm.yml" }, { workflow: "vm.yml" }, { workflow: "vm.yml" }] });
      await expect(call({ at, name: "first-nothing" })).rejects.toThrow("first-nothing");
      const late = new Date(START + 300 * DAY).toISOString();
      expect(await call({ at: late })).toMatchObject({ starts: [], over: FIRST_READS.filter((each) => each.read === undefined).map((each) => each.name) });
      const spans = await capture.spans();
      expect(spans.map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.UNSET, SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
      expect(spans[1]!.attributes).toMatchObject({ "lab.reads.count": 3 });
      expect((await capture.metricPoints()).map((point) => point.attributes["lab.reads.workflow"])).toContain("vm.yml");
    } finally {
      await capture.shutdown();
    }
  });
});
