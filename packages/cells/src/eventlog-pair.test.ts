import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { LineMatch } from "@mark1russell7/harness";
import { afterEach, describe, expect, it } from "vitest";
import { PAIR_CELLS, PAIR_EDGE, PAIR_SLACK, PAIR_SPECS, pairBandOf, pairCountsOf, pairLawOf, pairTarget, type PairKind, type PairScenario } from "./eventlog-pair.ts";

/** This function gives the scenario of a kind, as the cells have it. */
const specOf = (kind: PairKind): PairScenario => PAIR_SPECS.find((spec) => spec.scenario.kind === kind)!.scenario;

/** A line is one line of the program. */
type Line = Readonly<Record<string, unknown>> & { readonly ev: string };

/** This function gives the count of the lines that match. */
const countIn = (lines: readonly Line[], { ev, where = {} }: LineMatch): number => lines.filter((line) => line.ev === ev && Object.entries(where).every(([key, value]) => line[key] === value)).length;

const running = new Set<ReturnType<typeof spawn>>();
afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
});

/** This function starts the program of the target on this computer, sends the logical request and gives its lines. */
const operate = async (scenario: PairScenario, band: { readonly low: number; readonly high: number }): Promise<readonly Line[]> => {
  const program = fileURLToPath(new URL("../targets/eventlog-pair/pair.ts", import.meta.url));
  const child = spawn(process.execPath, [program, "--port", "0", "--scenario", JSON.stringify({ ...scenario, ...band })], { stdio: ["ignore", "pipe", "inherit"] });
  running.add(child);
  const lines: Line[] = [];
  for await (const text of createInterface({ input: child.stdout })) {
    const line = JSON.parse(text) as Line;
    lines.push(line);
    if (line.ev === "listening") void fetch(`http://127.0.0.1:${String(line["port"])}/run`).then(() => child.kill());
  }
  return lines;
};

describe("the band of a failover", () => {
  it("goes from the last miss but one period to the last miss, the retry and the slack", () => {
    expect([PAIR_EDGE, PAIR_SLACK]).toEqual([20, 700]);
    expect(pairBandOf(specOf("kill"))).toEqual({ low: 780, high: 1_800 });
    expect(pairBandOf(specOf("behind"))).toEqual(pairBandOf(specOf("kill")));
  });

  it("adds the time limit of a call for a frozen host, which accepts the connection", () => {
    expect(pairBandOf(specOf("freeze"))).toEqual({ low: 980, high: 1_900 });
  });

  it("moves by one period for each miss of the watch", () => {
    const spec = specOf("kill");
    expect(pairBandOf({ ...spec, misses: spec.misses + 1 }).low - pairBandOf(spec).low).toBe(spec.period);
  });
});

describe("the law of a failover", () => {
  it("loses no event of the type replica in each scenario", () => {
    for (const { scenario } of PAIR_SPECS) expect(pairLawOf(scenario).lostReplica).toBe(0);
  });

  it("gives the control no failover, and it stays in the first epoch", () => {
    expect(pairLawOf(specOf("control"))).toEqual({ epoch: 1, failovers: 0, old: [], answered: 150, lostReplica: 0, lostFile: 0 });
  });

  it("loses the one event that a thawed host accepts before the fence", () => {
    const law = pairLawOf(specOf("freeze"));
    expect(law).toMatchObject({ answered: 151, lostFile: 1 });
    expect(law.old.map(({ type, answer }) => `${type} ${answer}`)).toEqual(["file added", "replica FENCED", "file FENCED"]);
  });

  it("loses each event of the type file that the replica did not get", () => {
    const spec = specOf("behind");
    expect(pairLawOf(spec)).toMatchObject({ answered: 154, lostFile: 3 });
    expect(pairLawOf({ ...spec, strays: 7 })).toMatchObject({ answered: 158, lostFile: 7 });
  });
});

describe("the failover cells", () => {
  it("has one cell for each scenario, with its band in the argument of the program", () => {
    expect(PAIR_CELLS.map((cell) => cell.name.split(" ")[0])).toEqual(["EF.1", "EF.2", "EF.3", "EF.4"]);
    for (const [at, cell] of PAIR_CELLS.entries()) {
      const { scenario } = PAIR_SPECS[at]!;
      expect(JSON.parse(cell.target.command!.at(-1)!)).toEqual({ ...scenario, ...pairBandOf(scenario) });
      expect(cell.prediction).toMatchObject({ detects: null, counts: pairCountsOf(scenario) });
    }
  });

  it("counts the old answers by their kind, and it gives the total", () => {
    const counts = pairCountsOf(specOf("behind")).filter(({ match }) => match.ev === "old");
    expect(counts.map(({ match, count }) => [match.where, count])).toEqual([
      [{ type: "file", answer: "added" }, 3],
      [{ type: "replica", answer: "REPLICA_UNAVAILABLE" }, 1],
      [undefined, 4],
    ]);
  });

  it("builds the image with the version of the log that this test uses", () => {
    const read = (path: string): Record<string, Record<string, string>> => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Record<string, Record<string, string>>;
    const image = read("../targets/eventlog-pair/package.json")["dependencies"]!;
    const here = read("../package.json")["devDependencies"]!;
    expect(image).toEqual({ "@mark1russell7/sqlite": here["@mark1russell7/sqlite"], "@procedures/eventlog": here["@procedures/eventlog"] });
    const { subject } = pairTarget(specOf("kill"));
    const dockerfile = readFileSync(new URL("../targets/eventlog-pair/Dockerfile", import.meta.url), "utf8");
    if (subject?.kind !== "build") throw new Error("the target has no build");
    expect(subject.files).toContain("host.ts");
    for (const file of (subject.files ?? []).filter((name) => name !== "Dockerfile")) expect(dockerfile).toMatch(new RegExp(`^COPY .*${file.replaceAll(".", String.raw`\.`)}`, "mu"));
  });
});

// These runs use the real log, real processes and real signals, with no container. The time of a shared computer has no
// upper bound, thus the upper end of the band is open here. A slow call at the fault can also be the first miss, thus the
// lower end is one period less. The cells judge the full band in their own job.
describe("the program of the target", () => {
  it.each(PAIR_SPECS)("gives each line of the law: $plan", { timeout: 60_000 }, async ({ scenario }) => {
    const lines = await operate(scenario, { low: pairBandOf(scenario).low - scenario.period, high: Number.MAX_SAFE_INTEGER });
    const off = pairCountsOf(scenario).filter(({ match, count }) => countIn(lines, match) !== count);
    expect(off, lines.map((line) => JSON.stringify(line)).join("\n")).toEqual([]);
  });

  it("sees the failover of a watch that waits for too few misses", { timeout: 60_000 }, async () => {
    const lines = await operate({ ...specOf("kill"), misses: 1 }, { ...pairBandOf(specOf("kill")), high: Number.MAX_SAFE_INTEGER });
    expect(countIn(lines, { ev: "served", where: { within: false } })).toBe(1);
  });
});
