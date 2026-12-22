import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import r3 from "./r3-2026-12-18.json";

const decisions = (decision: string) => r3.cells.filter((each) => each.decision === decision);
const stage = (group: string, name: string) => r3.cells.filter((each) => each.group === group && each.stage === name);

describe("the copy of R3's queue holds the figures of its CI runs", () => {
  it("has the 115 cells of the queue and 6 canonical cells at one commit, on Linux 7.0 at HZ 1000", () => {
    // the commit is main 655644d with one more file: the queue of the compiled cells, on the branch r3-cells-2026-12-18
    expect([r3.commit, r3.kernel, r3.hz, r3.target, r3.runs, r3.ranAt]).toEqual(["9247ab7dd512b333f7eab75a351edb4de6caa44d", "7.0.0", 1000, "redis:7.4", 11, "2026-12-18"]);
    expect(r3.cells).toHaveLength(121);
    expect([decisions("holds").length, decisions("fails").length, decisions("measured").length]).toEqual([115, 0, 6]);
    expect(["defaults", "border-off", "array", "random"].map((name) => [stage("T01", name).length, stage("T03", name).length])).toEqual([
      [3, 7],
      [4, 2],
      [48, 31],
      [12, 14],
    ]);
  });

  it("holds each cell at its first run, after the fix of the two gaps of the corpus", () => {
    expect(r3.cells.filter((each) => each.first !== null || each.repeated !== null).map((each) => each.plan)).toEqual([]);
    // the gap of 2026-10-16: Redis closes an idle client itself, with a FIN
    const idle = r3.cells.filter((each) => each.group === "T01" && /Redis closes the idle client/.test(each.prediction.text));
    expect(idle.length).toBeGreaterThan(0);
    for (const each of idle) expect(each.decision).toBe("holds");
  });

  it("gives the measurements only: the either order of 600 s and the forget behind a router", () => {
    expect(decisions("measured").map((each) => each.plan)).toEqual(["T01.array.7", "T01.array.17", "T01.array.17", "T01.array.17", "T01.array.17", "T03.random.15"]);
    for (const each of decisions("measured")) expect(each.prediction.kind).toBe("measured");
    // each of the 55 runs of the 5 either-order cells ends on the idle close of Redis, in its range of 600 s to 601.1 s
    const either = decisions("measured").filter((each) => each.plan.startsWith("T01."));
    const times = either.flatMap((each) => each.runs.flat()).filter((value): value is number => value !== null);
    expect(times).toHaveLength(55);
    expect(Math.min(...times)).toBeGreaterThanOrEqual(600);
    expect(Math.max(...times)).toBeLessThanOrEqual(601.1);
    expect(decisions("measured").find((each) => each.plan === "T03.random.15")!.median).toBeNull();
  });

  it("holds the canonical silence behind a router with an idle timeout of 600 s", () => {
    const silent = r3.cells.find((each) => each.plan === "T03.random.31")!;
    expect([silent.decision, silent.prediction.window, silent.median]).toEqual(["holds", 1205, null]);
  });

  it("names no machine and no claim of the corpus", () => {
    // the commit of the code is the one long hex string that the copy can name
    const text = readFileSync(new URL("./r3-2026-12-18.json", import.meta.url), "utf8").replace(r3.commit, "");
    expect(text).not.toMatch(/boot_id|sha256|digest|netns|inode|[0-9a-f]{12,}|\b\d{1,3}(\.\d{1,3}){3}\b/i);
    expect(text).not.toMatch(/@|[A-Za-z]:[\\/]|\\\\|\/(home|Users|tmp|var|mnt|opt)\/|AppData|azure|WSL|microsoft|systems\.claim\.|systems\.knob\./i);
  });
});
