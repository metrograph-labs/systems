import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fakeClock } from "./testing.ts";
import {
  durationWords,
  endFileOf,
  heartbeatLine,
  LIVENESS_RULES,
  livenessDetectionMs,
  livenessUrl,
  readLastEnd,
  startLine,
  startProbe,
  writeLastEnd,
  type LivenessEnd,
  type LivenessRules,
} from "./liveness.ts";

const RULES: LivenessRules = { intervalMs: 100, timeoutMs: 50, misses: 2 };

/** A probe on a fake clock. Each ping takes the next answer of the list, and the last answer stays. */
function probeOf(answers: readonly boolean[], running: () => boolean = () => true, rules: LivenessRules = RULES) {
  const clock = fakeClock(0);
  const lines: string[] = [];
  let ends = 0;
  let next = 0;
  const records: LivenessEnd[] = [];
  const probe = startProbe({
    url: "http://127.0.0.1:1/_probes/liveness",
    running,
    log: (line) => lines.push(line),
    end: () => void (ends += 1),
    ping: async () => answers[Math.min(next++, answers.length - 1)] ?? false,
    rules,
    clock,
    freeBytes: () => 1200 * 1024 * 1024,
    record: (end) => void records.push(end),
    now: () => new Date(Date.UTC(2026, 10, 18, 17, 0, 0) + clock.now()),
    pid: 42,
  });
  const ticks = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
      await clock.advance(RULES.intervalMs);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { probe, lines, records, ends: () => ends, ticks };
}

describe("startProbe", () => {
  it("ends the process after 2 failed probes in sequence, with the time of the last answer, and one time only", async () => {
    const { lines, ends, ticks } = probeOf([true, false]);
    await ticks(1);
    expect(ends()).toBe(0);
    await ticks(1);
    expect(ends()).toBe(0);
    expect(lines).toEqual(["liveness: probe 1 of 2 of http://127.0.0.1:1/_probes/liveness failed, the last answer at 2026-11-18T17:00:00.100Z."]);
    await ticks(1);
    expect(ends()).toBe(1);
    expect(lines.at(-1)).toBe(
      "liveness: 2 probes of http://127.0.0.1:1/_probes/liveness in sequence failed, the last answer at 2026-11-18T17:00:00.100Z. The reason is hang (an answer, and then none), with 1200 MB of free memory. The service (process 42) ends now, and its service manager starts it again.",
    );
    await ticks(5);
    expect(ends()).toBe(1);
  });

  it("names the start of the probe when no probe got an answer", async () => {
    const { lines, ends, ticks } = probeOf([false]);
    await ticks(2);
    expect(ends()).toBe(1);
    expect(lines.at(-1)).toContain("no answer since the start of the probe at 2026-11-18T17:00:00.000Z");
  });

  it("counts no miss while the lifecycle does not run, as in a stop", async () => {
    let running = false;
    const { ends, ticks } = probeOf([false], () => running);
    await ticks(10);
    expect(ends()).toBe(0);
    running = true;
    await ticks(2);
    expect(ends()).toBe(1);
  });

  // The gain of the start grace: under paging, a cold start that answers late is not ended as a hang.
  it("counts no miss before the first answer until the start grace ends, and then ends a start-stall", async () => {
    const { lines, records, ends, ticks } = probeOf([false], () => true, { ...RULES, startGraceMs: 500 });
    // The ticks at 100 ms to 400 ms are in the grace. The tick at 500 ms is the first miss that counts.
    await ticks(4);
    expect(ends()).toBe(0);
    expect(lines).toEqual([]);
    await ticks(2);
    expect(ends()).toBe(1);
    expect(lines.at(-1)).toContain("The reason is start-stall (no answer in the start grace of 500 ms and after it), with 1200 MB of free memory.");
    expect(records).toEqual([{ pid: 42, at: "2026-11-18T17:00:00.600Z", reason: "start-stall", lastAnswer: null, freeBytes: 1200 * 1024 * 1024 }]);
  });

  it("does not end a slow start that answers in the start grace", async () => {
    const { ends, ticks } = probeOf([false, false, false, false, true], () => true, { ...RULES, startGraceMs: 1000 });
    await ticks(20);
    expect(ends()).toBe(0);
  });

  it("after the first answer, the start grace does not delay the end of a hang", async () => {
    const { lines, records, ends, ticks } = probeOf([true, false], () => true, { ...RULES, startGraceMs: 60_000 });
    await ticks(3);
    expect(ends()).toBe(1);
    expect(lines.at(-1)).toContain("The reason is hang");
    expect(records.map((end) => [end.reason, end.lastAnswer])).toEqual([["hang", "2026-11-18T17:00:00.100Z"]]);
  });

  it("starts the count again after an answer", async () => {
    const { ends, ticks } = probeOf([false, true, false, true, false, true]);
    await ticks(6);
    expect(ends()).toBe(0);
  });
});

describe("the rules and the lines", () => {
  it("finds a hang in 70 s or less with the default rules", () => {
    expect(LIVENESS_RULES).toEqual({ intervalMs: 30_000, timeoutMs: 10_000, misses: 2, startGraceMs: 300_000 });
    expect(livenessDetectionMs()).toBe(70_000);
  });

  it("gives the liveness address from the probe bases of the host", () => {
    expect(livenessUrl(["http://127.0.0.1:4731/_probes"])).toBe("http://127.0.0.1:4731/_probes/liveness");
    expect(livenessUrl(["http://127.0.0.1:4731/_probes/", "http://127.0.0.1:9/_probes"])).toBe("http://127.0.0.1:4731/_probes/liveness");
    expect(livenessUrl(["http://127.0.0.1:9/_probes", "http://127.0.0.1:4731/_probes"], "http://127.0.0.1:4731/")).toBe("http://127.0.0.1:4731/_probes/liveness");
    expect(livenessUrl(["http://127.0.0.1:9/_probes"], "not a url")).toBe("http://127.0.0.1:9/_probes/liveness");
    expect(livenessUrl([])).toBeNull();
  });

  it("reads an address with very many slashes in linear time", { timeout: 2000 }, () => {
    const many = "/".repeat(200_000);
    expect(livenessUrl([`http://127.0.0.1:9${many}x`])).toBe(`http://127.0.0.1:9${many}x/liveness`);
    expect(livenessUrl([`http://127.0.0.1:9/_probes${many}`])).toBe("http://127.0.0.1:9/_probes/liveness");
  });

  it("writes the heartbeat line and the durations in words", () => {
    expect(heartbeatLine({ upS: 3600.4, rssBytes: 412 * 1024 * 1024, heapBytes: 180.6 * 1024 * 1024, inFlight: 2, lateMs: -3 })).toBe(
      "heartbeat: up 3600 s, rss 412 MB, heap 181 MB, 2 requests in flight, the line came 0 ms late.",
    );
    // the program adds its own words at the end, for example the counts of a cache
    expect(heartbeatLine({ upS: 60, rssBytes: 0, heapBytes: 0, inFlight: 0, lateMs: 0, more: "Cache: 900 hits, 120 reads (3 MB)." })).toBe(
      "heartbeat: up 60 s, rss 0 MB, heap 0 MB, 0 requests in flight, the line came 0 ms late. Cache: 900 hits, 120 reads (3 MB).",
    );
    expect(durationWords(30_000)).toBe("30 s");
    expect(durationWords(100)).toBe("100 ms");
  });
});

describe("the end record and the start line", () => {
  const dir = mkdtempSync(join(tmpdir(), "liveness-end-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes and reads the end record, and names it in the start line", () => {
    const file = endFileOf(join(dir, "service.log"));
    expect(file).toBe(join(dir, "service.log.liveness-end.json"));
    expect(readLastEnd(file)).toBeNull();
    const end: LivenessEnd = { pid: 7, at: "2026-11-27T02:16:47.000Z", reason: "start-stall", lastAnswer: null, freeBytes: 1800 * 1024 * 1024 };
    writeLastEnd(file, end);
    expect(readLastEnd(file)).toEqual(end);
    expect(startLine(9, new Date("2026-11-27T02:17:00.000Z"), end)).toBe(
      "liveness: the service (process 9) started at 2026-11-27T02:17:00.000Z. The last end by the liveness check: process 7 at 2026-11-27T02:16:47.000Z, the reason start-stall, with 1800 MB of free memory.",
    );
    expect(startLine(9, new Date("2026-11-27T02:17:00.000Z"), null)).toContain("No end by the liveness check is on record.");
  });

  it("reads a torn or wrong record as no record", () => {
    const file = join(dir, "torn.json");
    writeFileSync(file, '{"pid": 7, "at');
    expect(readLastEnd(file)).toBeNull();
    writeFileSync(file, JSON.stringify({ pid: 7, at: "x", reason: "sleep", lastAnswer: null, freeBytes: 1 }));
    expect(readLastEnd(file)).toBeNull();
  });
});

// The gain of the check: a process whose event loop blocks ends by itself, so its service manager can start it again.
describe("the liveness check in a process", () => {
  const dir = mkdtempSync(join(tmpdir(), "liveness-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (mode: "block" | "drain" | "calm") => {
    const log = join(dir, `${mode}.log`);
    // The monotonic clock measures the time of the run. The test does not depend on the day.
    const started = performance.now();
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "..", "test", "liveness", "process.ts"), mode, log], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    let text = "";
    try {
      text = readFileSync(log, "utf8");
    } catch {
      // No log: the asserts below fail with the output.
    }
    return { result, text, ms: performance.now() - started };
  };

  it("ends a process whose event loop blocks, long before the block ends", () => {
    const { result, text, ms } = run("block");
    expect(result.error, `${result.stderr}`).toBeUndefined();
    expect(text).toContain("fixture: the event loop blocks now");
    expect(text).toMatch(/liveness: 2 probes of \S+ in sequence failed, the last answer at \d{4}-\d{2}-\d{2}T/);
    expect(text).not.toContain("the block ended");
    expect(text).toContain("The reason is hang");
    expect(readLastEnd(endFileOf(join(dir, "block.log")))?.reason).toBe("hang");
    expect(result.status).not.toBe(3);
    expect(ms).toBeLessThan(15_000);
  });

  it("does not end a process that closes its listener in a stop", () => {
    const { result, text } = run("drain");
    expect(result.status, `${result.stderr}`).toBe(0);
    expect(text).toContain("fixture: the listener is closed");
    expect(text).not.toContain("liveness: probe ");
    expect(text).not.toContain("in sequence failed");
  });

  it("does not end a process that answers, and writes the heartbeat line", () => {
    const { result, text } = run("calm");
    expect(result.status, `${result.stderr}`).toBe(0);
    expect(text).toMatch(/heartbeat: up \d+ s, rss \d+ MB/);
    expect(text).toMatch(/liveness: the service \(process \d+\) started at \d{4}-/);
    expect(text).not.toContain("liveness: probe ");
    expect(text).not.toContain("in sequence failed");
  });
});
