/**
 * The check of the self-test of the disk tier (`disk.test.ts`). It operates in the folder below the mount of LazyFS,
 * after the fault. It writes one JSON value: for each file of the writer, the count of the lines that the disk kept in
 * their sequence. A file that the disk did not keep gives `null`. It also writes the size in bytes of `synced.log`: a torn
 * write leaves a part of a line after the whole lines. `syncedLast` is the index of the last line of `synced.log` that
 * ends with a line break. When it is more than the count less one, the disk lost a line and kept later lines.
 */
import { readFileSync, statSync } from "node:fs";

/** This function tells if a line is the line of an index, with or without the padding of `DISK_PAD`. */
const isLine = (line: string | undefined, index: number): boolean => line === `line ${index}` || line?.startsWith(`line ${index} `) === true;

/** This function gives the count of the whole lines `line 0`, `line 1` and the next lines at the start of a file. */
const kept = (file: string): number | null => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw error;
  }
  const lines = text.split("\n");
  let count = 0;
  while (count < lines.length - 1 && isLine(lines[count], count)) count += 1;
  return count;
};

/**
 * This function gives the index of the last whole line that ends with `line <n>`, with or without the padding, or
 * `null`. A line can start with the zero bytes of a hole.
 */
const last = (file: string): number | null => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw error;
  }
  const lines = text.split("\n").slice(0, -1);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const found = /line (\d+)(?: x*)?$/.exec(lines[index]!);
    if (found !== null) return Number(found[1]);
  }
  return null;
};

const syncedBytes = statSync("synced.log", { throwIfNoEntry: false })?.size ?? null;
process.stdout.write(`${JSON.stringify({ synced: kept("synced.log"), unsynced: kept("unsynced.log"), syncedBytes, syncedLast: last("synced.log") })}\n`);
