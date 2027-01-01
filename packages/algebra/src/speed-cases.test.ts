import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { canonicalJson, sha256Hex } from "@mark1russell7/rigor-generators";
import { SPEED_ROUNDS } from "@mark1russell7/rigor-bench/speed-gate";
import { describe, expect, it } from "vitest";
import { CASES, CONNECTION, PACKAGE_CASES, PACKAGE_RECORD_CASES, RECORD_CASES } from "../bench/speed-cases.ts";
import { SPEED_GATE, speedRecord } from "../bench/speed-options.ts";
import { machineProblems } from "./machine.ts";

// The test uses only the folder of the package, because a mutation run copies only that folder.
const FOLDER = fileURLToPath(new URL("..", import.meta.url));

// This test reads no time. The speed gate reads the times in CI (`bench/speed-gate.ts`).
describe("the cases of the speed gate", () => {
  const all = { ...PACKAGE_CASES, ...PACKAGE_RECORD_CASES };
  it.each(Object.keys(all))("%s: gives one result for the same input", async (id) => {
    const [first, second] = [await all[id]?.(FOLDER), await all[id]?.(FOLDER)];
    expect(first?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.hash).toBe(first?.hash);
    // A second call in the same process gives the same result too.
    expect(sha256Hex(canonicalJson(first?.run()))).toBe(first?.hash);
    expect(Object.keys({ ...CASES, ...RECORD_CASES })).toContain(id);
  });

  it("have a machine with no problem, and each of its three timers fires in the run", async () => {
    expect(machineProblems(CONNECTION)).toEqual([]);
    const arm = await PACKAGE_CASES["run a connection with three timers through 300 events"]?.(FOLDER);
    const { taken } = arm?.run() as { taken: Record<string, number> };
    expect(taken["ping"]).toBeGreaterThan(20);
    expect(taken["timeout"]).toBeGreaterThan(5);
    expect(taken["retry"]).toBeGreaterThan(5);
  });

  it("have local times that the package can read", async () => {
    const arm = await PACKAGE_CASES["read the local time of 1000 instants in four zones"]?.(FOLDER);
    expect((arm?.run() as unknown[]).filter((time) => time === undefined)).toEqual([]);
  });

  it("start no timer of the platform in the gate, and give the platform back", async () => {
    const id = "start 20000 timers on a still platform, and cancel or fire each";
    const arm = await PACKAGE_CASES[id]?.(FOLDER);
    const { setTimeout: start, clearTimeout: stop } = globalThis;
    const calls = { start: 0 };
    const counted = ((...args: Parameters<typeof start>) => ((calls.start += 1), start(...args))) as typeof start;
    globalThis.setTimeout = counted;
    try {
      // Each timer goes through the code of the package one time: one half ends with a cancel, and one half fires.
      expect(arm?.run()).toMatchObject({ started: 20_000, stopped: 10_000, fired: 10_000 });
      expect(calls.start).toBe(0);
      expect(globalThis.setTimeout).toBe(counted);
      expect(globalThis.clearTimeout).toBe(stop);
    } finally {
      globalThis.setTimeout = start;
    }
  });

  it("have the timers of the platform as a record, and not in the gate", async () => {
    const record = Object.keys(RECORD_CASES);
    expect(record).toEqual(["start and cancel 5000 timers of the platform"]);
    expect(SPEED_GATE.cases.filter((id) => record.includes(id))).toEqual([]);
    const asked: string[] = [];
    const line = await speedRecord({
      start: async (argv) => {
        asked.push(argv[argv.indexOf("--case") + 1] ?? "");
        return { stdout: `${JSON.stringify({ ms: 3, hash: "same" })}\n`, stderr: "", code: 0 };
      },
    });
    const { record: name, records } = JSON.parse(line) as { record: string; records: { case: string; a: number }[] };
    expect(name).toBe("record-pair");
    expect(records).toHaveLength(SPEED_ROUNDS);
    expect(new Set(asked)).toEqual(new Set(record));
    expect(records.every((r) => r.a === 3)).toBe(true);
  });

  // The script of the gate writes an error of the record to stderr only. Thus this test starts the real child one time.
  it("have a child that knows the case of the record", async () => {
    const [node = "", ...args] = SPEED_GATE.command;
    const [id = ""] = Object.keys(RECORD_CASES);
    const { stdout } = await promisify(execFile)(node, [...args, "--case", id], { cwd: fileURLToPath(new URL("../../..", import.meta.url)) });
    expect(JSON.parse(stdout)).toMatchObject({ ms: expect.any(Number), hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  }, 30_000);
});
