// @mark1russell7/service/file-log: the log file of a program with no log collector, for example a service of one computer.
// Each line has its time. At its size limit the file moves to `<file>.1`, thus a log cannot fill the disk.
//
// The writes are synchronous: a line is in the file before the next step of the program, also before a crash. The entry
// loads only node:fs and node:util.

import { appendFileSync, renameSync, statSync } from "node:fs";
import { inspect } from "node:util";
import type { ConsoleTarget } from "./logger.ts";

/** This number is the default size limit of a log file, in bytes. */
export const FILE_LOG_LIMIT: number = 1024 * 1024;

/** These options change a log file. */
export interface FileLogOptions {
  /** This number is the size at which the file moves to `<file>.1`, in bytes. The default is `FILE_LOG_LIMIT`. */
  readonly limitBytes?: number | undefined;
  /** This count is the number of old files that stay, from `<file>.1`. The default is 1. With 0, the old lines go away. */
  readonly keep?: number | undefined;
  /** This function gives the time of a line, in milliseconds from 1970. The default is `Date.now`. */
  readonly now?: (() => number) | undefined;
  /**
   * This function gets the first fault of a sequence of faults, for example a full disk. A log that cannot write does not
   * stop the program: the line goes away, and `dropped` counts it.
   */
  readonly onFault?: ((error: unknown) => void) | undefined;
}

/** This type is a log file. It has the methods of a console, thus `consoleLogger({ console: log })` writes to it. */
export interface FileLog extends ConsoleTarget {
  /** This method adds a line with its time. A line break in the text stays. */
  readonly line: (text: string) => void;
  /** This count is the number of lines that a fault dropped. */
  readonly dropped: number;
}

/** This function gives a value as the console of Node shows it, on one line when it can: an error has its stack. */
const wordOf = (value: unknown): string => (typeof value === "string" ? value : inspect(value, { breakLength: Number.POSITIVE_INFINITY }));

/** This function opens a log file. The first line makes the file. Its folder must exist. */
export const fileLog = (file: string, options: FileLogOptions = {}): FileLog => {
  const { limitBytes = FILE_LOG_LIMIT, keep = 1, now = Date.now, onFault } = options;
  if (!(limitBytes > 0)) throw new Error("the size limit of a log file is above 0");
  if (!(Number.isInteger(keep) && keep >= 0)) throw new Error("the count of old log files is a whole number from 0");
  let size: number | undefined;
  let dropped = 0;
  let faulty = false;
  const move = (): void => {
    if (keep === 0) return appendFileSync(file, "", { flag: "w" });
    for (let index = keep - 1; index >= 1; index -= 1) {
      try {
        renameSync(`${file}.${index}`, `${file}.${index + 1}`);
      } catch (error) {
        // an old file that does not exist yet
        if ((error as { readonly code?: unknown }).code !== "ENOENT") throw error;
      }
    }
    // One try only: a line of a log does not block the program while a reader has the file open. The next line tries again.
    renameSync(file, `${file}.1`);
  };
  const line = (text: string): void => {
    const entry = Buffer.from(`${new Date(now()).toISOString()} ${text}\n`);
    try {
      size ??= statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + entry.length > limitBytes) {
        move();
        size = 0;
      }
      appendFileSync(file, entry);
      size += entry.length;
      faulty = false;
    } catch (error) {
      dropped += 1;
      // the next line reads the size again, because another program can move the file
      size = undefined;
      if (!faulty) onFault?.(error);
      faulty = true;
    }
  };
  const write = (...data: unknown[]): void => line(data.map(wordOf).join(" "));
  return {
    line,
    debug: write,
    info: write,
    warn: write,
    error: write,
    get dropped() {
      return dropped;
    },
  };
};
