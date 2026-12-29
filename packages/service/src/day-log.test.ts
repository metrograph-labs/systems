import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DayLog, readOrEmpty } from "./day-log.ts";

interface Order {
  readonly at: string;
  readonly item: string;
}

const root = mkdtempSync(join(tmpdir(), "day-log-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;
const folder = (): string => join(root, `log-${(folders += 1)}`, "orders");
const parse = (text: string): Order[] => text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Order);
const ms = (at: string): number => Date.parse(at);
const order = (at: string, item = "tea"): Order => ({ at, item });

describe("DayLog", () => {
  it("touches no disk before the first record, and writes nothing for an empty list", () => {
    const dir = folder();
    const log = new DayLog(dir, parse, 7);
    log.append([]);
    expect(log.read(ms("2026-03-01T00:00:00Z"), ms("2026-03-03T00:00:00Z"))).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it("writes one JSON record on each line, in the file of the day of each record", () => {
    const dir = folder();
    const log = new DayLog(dir, parse, 7);
    const late = order("2026-03-01T23:59:59.999Z");
    const early = [order("2026-03-02T00:00:00.000Z", "a\nb"), order("2026-03-02T00:00:01.000Z")];
    log.append([late, ...early]);
    expect(readdirSync(dir).sort()).toEqual(["2026-03-01.jsonl", "2026-03-02.jsonl"]);
    expect(readFileSync(join(dir, "2026-03-01.jsonl"), "utf8")).toBe(`${JSON.stringify(late)}\n`);
    expect(readFileSync(join(dir, "2026-03-02.jsonl"), "utf8")).toBe(early.map((record) => `${JSON.stringify(record)}\n`).join(""));
  });

  it("gives the records after midnight of one call to a read that starts at midnight", () => {
    const log = new DayLog(folder(), parse, 7);
    log.append([order("2026-03-01T23:59:59.000Z", "before"), order("2026-03-02T00:00:01.000Z", "after")]);
    expect(log.read(ms("2026-03-02T00:00:00Z"), ms("2026-03-03T00:00:00Z")).map(({ item }) => item)).toEqual(["after"]);
  });

  it("adds to the file that an earlier start made", () => {
    const dir = folder();
    new DayLog(dir, parse, 7).append([order("2026-03-01T08:00:00.000Z", "one")]);
    new DayLog(dir, parse, 7).append([order("2026-03-01T09:00:00.000Z", "two")]);
    expect(new DayLog(dir, parse, 7).read(ms("2026-03-01T00:00:00Z"), ms("2026-03-02T00:00:00Z")).map(({ item }) => item)).toEqual(["one", "two"]);
  });

  it("reads a span over more than one day, with its start and without its end", () => {
    const log = new DayLog(folder(), parse, 7);
    const times = ["2026-03-01T10:00:00.000Z", "2026-03-01T12:00:00.000Z", "2026-03-03T00:00:00.000Z", "2026-03-03T06:00:00.000Z"];
    for (const at of times) log.append([order(at)]);
    const read = (from: string, to: string): string[] => log.read(ms(from), ms(to)).map(({ at }) => at);
    expect(read("2026-03-01T12:00:00Z", "2026-03-03T06:00:00Z")).toEqual([times[1], times[2]]);
    expect(read("2026-03-01T12:00:00Z", "2026-03-03T00:00:00Z")).toEqual([times[1]]);
    expect(read("2026-03-02T00:00:00Z", "2026-03-03T00:00:00Z")).toEqual([]);
  });

  it("deletes the files that are older than its days at the first record of a day, and no file with another name", () => {
    const dir = folder();
    mkdirSync(dir, { recursive: true });
    const old = ["2026-02-20.jsonl", "2026-02-26.jsonl", "2026-02-27.jsonl"];
    const others = ["2026-02-20.jsonl.gz", "2026-2-1.jsonl", "notes.txt"];
    for (const name of [...old, ...others]) writeFileSync(join(dir, name), "");
    const log = new DayLog(dir, parse, 2);
    log.append([order("2026-03-01T08:00:00.000Z")]);
    expect(readdirSync(dir).sort()).toEqual(["2026-02-27.jsonl", ...others, "2026-03-01.jsonl"].sort());
    // the same day does not look at the old files again
    writeFileSync(join(dir, "2026-02-20.jsonl"), "");
    log.append([order("2026-03-01T09:00:00.000Z")]);
    expect(existsSync(join(dir, "2026-02-20.jsonl"))).toBe(true);
    log.append([order("2026-03-02T00:00:00.000Z")]);
    expect(readdirSync(dir).sort()).toEqual([...others, "2026-03-01.jsonl", "2026-03-02.jsonl"].sort());
  });

  it("throws an error of the disk, and a time that is not a number", () => {
    const dir = folder();
    mkdirSync(join(dir, "2026-03-01.jsonl"), { recursive: true });
    const log = new DayLog(dir, parse, 7);
    expect(() => log.append([order("2026-03-01T08:00:00.000Z")])).toThrow(/EISDIR/);
    expect(() => log.read(ms("2026-03-01T00:00:00Z"), ms("2026-03-02T00:00:00Z"))).toThrow(/EISDIR/);
    expect(() => log.read(Number.NaN, 0)).toThrow(RangeError);
  });
});

describe("readOrEmpty", () => {
  it("gives the text of a file, an empty text for a missing file, and throws each other error", () => {
    const file = join(root, "text.txt");
    writeFileSync(file, "é\n");
    expect(readOrEmpty(file)).toBe("é\n");
    expect(readOrEmpty(join(root, "missing.txt"))).toBe("");
    expect(() => readOrEmpty(root)).toThrow(/EISDIR/);
  });
});
