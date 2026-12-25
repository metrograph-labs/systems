import { mkdirSync, mkdtempSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fileLog } from "./file-log.ts";
import { consoleLogger } from "./logger.ts";

const dir = mkdtempSync(join(tmpdir(), "file-log-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const now = (): number => Date.parse("2026-12-25T10:00:00.000Z");
const TIME = "2026-12-25T10:00:00.000Z";
const read = (file: string): string => readFileSync(file, "utf8");

describe("fileLog", () => {
  it("adds each line with its time, after the lines of an earlier start", () => {
    const file = join(dir, "lines.log");
    writeFileSync(file, "old\n");
    fileLog(file, { now }).line("one");
    expect(read(file)).toBe(`old\n${TIME} one\n`);
  });

  it("moves the file at the limit in bytes, not in characters", () => {
    const file = join(dir, "bytes.log");
    // a line has 24 characters of time, a space, the text and a line break
    const log = fileLog(file, { now, limitBytes: 66 });
    log.line("éééé");
    // 34 bytes and 34 bytes are above 66. With the 30 characters of the second line, the sum is 64.
    log.line("éééé");
    expect(read(file)).toBe(`${TIME} éééé\n`);
    expect(read(`${file}.1`)).toBe(`${TIME} éééé\n`);
  });

  it("counts the size that the file had at the start", () => {
    const file = join(dir, "start.log");
    writeFileSync(file, "x".repeat(50));
    fileLog(file, { now, limitBytes: 60 }).line("new");
    expect(read(`${file}.1`)).toBe("x".repeat(50));
    expect(read(file)).toBe(`${TIME} new\n`);
  });

  it("keeps the count of old files that the caller gives", () => {
    const write = (name: string, keep: number): string => {
      const file = join(dir, name);
      const log = fileLog(file, { now, limitBytes: 1, keep });
      for (const text of ["a", "b", "c", "d"]) log.line(text);
      return file;
    };
    const two = write("two.log", 2);
    expect([two, `${two}.1`, `${two}.2`].map((file) => read(file).at(-2))).toEqual(["d", "c", "b"]);
    expect(existsSync(`${two}.3`)).toBe(false);
    const none = write("none.log", 0);
    expect(read(none)).toBe(`${TIME} d\n`);
    expect(existsSync(`${none}.1`)).toBe(false);
  });

  it("does not throw on a fault: it tells the first one, counts the lines, and writes again later", () => {
    const folder = join(dir, "later");
    const file = join(folder, "x.log");
    const faults: unknown[] = [];
    const log = fileLog(file, { now, onFault: (error) => faults.push(error) });
    log.line("lost");
    log.line("lost too");
    expect(faults).toHaveLength(1);
    expect(log.dropped).toBe(2);
    mkdirSync(folder);
    log.line("kept");
    expect(read(file)).toBe(`${TIME} kept\n`);
    // a second sequence of faults tells its first one again
    renameSync(folder, `${folder}-moved`);
    log.line("lost");
    expect(faults).toHaveLength(2);
  });

  it("is a console for the logger of a service", () => {
    const file = join(dir, "logger.log");
    consoleLogger({ console: fileLog(file, { now }) }).log("warn", "a slow disk", { disk: "a", error: new Error("no answer") });
    expect(read(file).startsWith(`${TIME} a slow disk {`)).toBe(true);
    expect(read(file)).toContain("disk: 'a'");
    expect(read(file)).toContain("Error: no answer");
  });

  it("refuses a bad limit and a bad count", () => {
    for (const limitBytes of [0, Number.NaN]) expect(() => fileLog("x", { limitBytes })).toThrow("above 0");
    for (const keep of [-1, 1.5]) expect(() => fileLog("x", { keep })).toThrow("whole number");
  });
});
