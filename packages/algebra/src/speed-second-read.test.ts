import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FreshRun, StartChild } from "@mark1russell7/rigor-bench/fresh";
import { SPEED_ROUNDS, speedGate } from "@mark1russell7/rigor-bench/speed-gate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SPEED_GATE } from "../bench/speed-options.ts";

const REPO = join(tmpdir(), "head-of-the-speed-gate");
const [LOUD = "", ...QUIET] = SPEED_GATE.cases;

/** The time of the head over the base in one child of the loud case. The count starts at 0. */
type Head = (child: number) => number;

/** The head is as fast as the base, or two times slower, in turn. No interval of these rounds reads an outcome. */
const loud: Head = (child) => 1 + (child % 2);

/**
 * This function gives a start that starts no process and reads no clock. Each child gives a time from its arm and its number.
 * `children` counts the children of the head for each case.
 */
const fakeStart = (head: Head, children: Map<string, number>): StartChild => {
  return async (argv, options) => {
    const after = (flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
    const id = after("--case");
    if (id === undefined) {
      const hash = (argv.some((word) => word.startsWith("HEAD")) ? "b" : "a").repeat(40);
      return { stdout: argv.includes("rev-parse") ? `${hash}\n` : "", stderr: "", code: 0 };
    }
    let ms = 10 * Number(after("--slow") ?? 1);
    if (options.cwd === REPO) {
      const child = children.get(id) ?? 0;
      children.set(id, child + 1);
      if (id === LOUD) ms *= head(child);
    }
    return { stdout: `${JSON.stringify({ ms, hash: "same" })}\n`, stderr: "", code: 0 };
  };
};

// The test starts the gate of the package with false times. It reads no time of this computer.
describe("the second read of the speed gate", () => {
  let folder = "";
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "algebra-speed-"));
  });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  /** This function gives the timed rounds of the head with the case `id`. The warm-up children are not in them. */
  const timed = (one: FreshRun | undefined, id = LOUD): number => (one?.pairs["head"] ?? []).filter((pair) => pair.case === id).length;

  /** This function gives a head that is loud in the first read, and that has the ratio `later` after it. */
  const loudFirst = async (later: number): Promise<Head> => {
    // A run with no second read tells the count of the children of one read, with the warm-up children of the harness.
    const firstRead = (await run(() => 1)).children.get(LOUD) ?? 0;
    return (child) => (child < firstRead ? loud(child) : later);
  };

  const run = async (head: Head) => {
    const children = new Map<string, number>();
    const env = { cpu: "test", cores: 1, os: "test", arch: "test", node: "test" };
    const start = fakeStart(head, children);
    const result = await speedGate({ ...SPEED_GATE, base: "base", dir: join(folder, "base"), repo: REPO, env, start });
    return { result, children };
  };

  it("follows a no read, with two times the rounds, for the open case only", async () => {
    const { result } = await run(await loudFirst(1));
    expect(result.second?.first.outcome).toBe("no read");
    expect(result.second?.cases).toEqual([LOUD]);
    expect(result.second?.rounds).toBe(2 * SPEED_ROUNDS);
    expect(SPEED_GATE.cases.map((id) => timed(result.run, id))).toEqual(SPEED_GATE.cases.map(() => SPEED_ROUNDS));
    expect(SPEED_GATE.cases.map((id) => timed(result.second?.run, id))).toEqual([2 * SPEED_ROUNDS, ...QUIET.map(() => 0)]);
    expect(result.gate.outcome).toBe("pass");
  });

  it("can give a block", async () => {
    const { result } = await run(await loudFirst(2));
    expect(result.second?.rounds).toBe(2 * SPEED_ROUNDS);
    expect(result.gate.outcome).toBe("block");
  });

  it("is the last one: a second no read stays a no read", async () => {
    const { result } = await run(loud);
    expect([timed(result.run), timed(result.second?.run)]).toEqual([SPEED_ROUNDS, 2 * SPEED_ROUNDS]);
    expect(result.gate.outcome).toBe("no read");
  });

  it.each([
    ["pass", 1],
    ["block", 2],
  ] as const)("does not follow a %s", async (outcome, ratio) => {
    const { result } = await run(() => ratio);
    expect(result.gate.outcome).toBe(outcome);
    expect(result.second).toBeUndefined();
    expect(timed(result.run)).toBe(SPEED_ROUNDS);
  });
});
