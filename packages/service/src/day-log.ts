// @mark1russell7/service/day-log: a log of records in a folder, with one file for each UTC day and one JSON record on each line.
//
// - Each append is one write for each day of its records. The class adds no lock.
// - At the first record of each day, the log deletes each file older than its count of days. It touches no file with another name.
// - The parser of the caller reads the text of a file. A missing file gives no records.
//
// The entry loads only node:fs, node:path and the clock of the algebra.

import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dateOf } from "@mark1russell7/algebra/clock";

const DAY_MS = 24 * 3_600_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** This function gives the UTC day of a time, `YYYY-MM-DD`. A time that is not a number throws a `RangeError`. */
function dayOf(ms: number): string {
  const day = dateOf(ms, "UTC");
  if (day === undefined) throw new RangeError(`day-log: no day for the time ${ms}`);
  return day;
}

/** This function reads a text file. A missing file gives an empty text. Another error throws. */
export function readOrEmpty(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/**
 * This class is the log of the records of one kind: one file for each UTC day, `YYYY-MM-DD.jsonl`. The field `at` of a
 * record is its time as an ISO text in UTC.
 */
export class DayLog<T extends { readonly at: string }> {
  /** This path is the folder of the files. The first record makes it. */
  readonly folder: string;
  private readonly parse: (text: string) => readonly T[];
  private readonly days: number;
  private pruned: string | undefined;

  /**
   * This constructor takes the folder, the parser of the text of a file, and the count of days that a file stays. It does
   * not touch the disk.
   */
  constructor(folder: string, parse: (text: string) => readonly T[], days: number) {
    this.folder = folder;
    this.parse = parse;
    this.days = days;
  }

  /**
   * This method adds each record to the file of its own day, with one write for each day. An empty list writes nothing. An
   * error of the disk throws, and the days before it stay written.
   */
  append(records: readonly T[]): void {
    const texts = new Map<string, string>();
    for (const record of records) {
      const day = record.at.slice(0, 10);
      texts.set(day, `${texts.get(day) ?? ""}${JSON.stringify(record)}\n`);
    }
    for (const [day, text] of texts) {
      if (this.pruned !== day) {
        mkdirSync(this.folder, { recursive: true });
        this.prune(Date.parse(day));
        this.pruned = day;
      }
      appendFileSync(join(this.folder, `${day}.jsonl`), text);
    }
  }

  private prune(now: number): void {
    const cutoff = dayOf(now - this.days * DAY_MS);
    for (const name of readdirSync(this.folder)) {
      const day = DAY_FILE.exec(name)?.[1];
      if (day !== undefined && day < cutoff) rmSync(join(this.folder, name), { force: true });
    }
  }

  /** This method gives the records from `from` to `to`, in milliseconds from 1970. The end is not in the span. */
  read(from: number, to: number): T[] {
    const out: T[] = [];
    for (let day = Date.parse(dayOf(from)); day < to; day += DAY_MS) out.push(...this.parse(readOrEmpty(join(this.folder, `${dayOf(day)}.jsonl`))));
    return out.filter((record) => Date.parse(record.at) >= from && Date.parse(record.at) < to);
  }
}
