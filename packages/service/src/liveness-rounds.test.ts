import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { roundLine, watchRounds } from "./liveness.ts";

const LINE = /^sweep: a round started at \d{4}-\d{2}-\d{2}T\S+ and passed its limit of 400 ms\. The process \d+ ends now\./;

describe("watchRounds in a process", () => {
  const dir = mkdtempSync(join(tmpdir(), "liveness-rounds-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const started = performance.now();
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "..", "test", "liveness", "rounds.ts"), ...args], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    return { ...result, ms: performance.now() - started };
  };

  it("ends a process whose round blocks the event loop, and writes one line", () => {
    const { status, stderr, ms } = run("block");
    expect(stderr).toMatch(LINE);
    expect(status).not.toBe(3);
    expect(status).not.toBe(0);
    expect(ms).toBeLessThan(15_000);
  });

  it("writes the line to the log file when the caller gives one", () => {
    const file = join(dir, "sweep.log");
    const { stderr } = run("block", file);
    expect(readFileSync(file, "utf8")).toMatch(LINE);
    expect(stderr).not.toMatch(LINE);
  });

  it("does not end a process between two rounds, after a failed round or at its own end", () => {
    const { status, stderr } = run("calm");
    expect(status, stderr).toBe(0);
    expect(stderr).not.toContain("passed its limit");
  });
});

describe("watchRounds", () => {
  it("gives the result of a round, and refuses a round in a round", async () => {
    const watch = watchRounds({ name: "sweep" });
    try {
      expect(await watch.round(() => 7)).toBe(7);
      await watch.round(async () => {
        await expect(watch.round(() => 8)).rejects.toThrow("sweep: a round started in a round");
      });
      expect(await watch.round(() => 9)).toBe(9);
    } finally {
      await watch.stop();
    }
  });

  it("refuses a limit that ends each round", () => {
    for (const limitMs of [0, -1, Number.NaN]) expect(() => watchRounds({ name: "sweep", limitMs })).toThrow("above 0");
    expect(() => watchRounds({ name: "sweep", checkMs: 0 })).toThrow("above 0");
  });

  it("names the start, the limit and the process in its line", () => {
    expect(roundLine("sweep", new Date("2026-12-25T10:00:00.000Z"), 600_000, 7)).toBe(
      "sweep: a round started at 2026-12-25T10:00:00.000Z and passed its limit of 600 s. The process 7 ends now. A child process of the round can stay.",
    );
  });
});
