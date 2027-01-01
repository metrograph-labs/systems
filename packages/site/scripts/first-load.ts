import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/** The scripts of a built page: the files of its first load, and the files that load after an action of the reader. */
export interface PageScripts {
  readonly first: readonly string[];
  readonly later: readonly string[];
}

/** A limit on the first load of a page. */
export interface FirstLoadLimit {
  /** The path of the page in the built site. */
  readonly page: string;
  /** The largest sum of the gzip sizes of the scripts, in bytes. */
  readonly bytes: number;
  /** The scripts that must load later, by the start of the file name. */
  readonly later: readonly string[];
}

/**
 * The limits of the site. The atlas had 276,660 bytes before the marks of `@mark1russell7/visuals`, and 281,288 with
 * them. On 2027-01-01 it had 288,071 bytes, and the rules of `@mark1russell7/quantity` for rare units and texts
 * made that 291,066. The later load is the stage of the stacked view, 189,620 bytes. A stage in the first load thus breaks the limit.
 */
export const FIRST_LOAD_LIMITS: readonly FirstLoadLimit[] = [{ page: "atlas/parts", bytes: 293_000, later: ["stack."] }];

const ENTRIES = /(?:component-url|renderer-url|before-hydration-url|src)="[^"]*\/_astro\/([^"/]+\.js)"/g;
const STATIC = /(?:\bfrom|\bimport)\s*["'`]\.\/([^"'`]+\.js)["'`]/g;
const DYNAMIC = /\bimport\(\s*["'`]\.\/([^"'`]+\.js)["'`]/g;

const names = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((match) => match[1]!);

/**
 * This function finds the scripts of a built page. The islands of the page and their static imports are the first load.
 * The files behind an `import()` are the later load.
 *
 * @param html - The HTML of the page.
 * @param read - The function that gives the text of a script from its file name.
 */
export const scriptsOf = (html: string, read: (file: string) => string): PageScripts => {
  const reach = (starts: readonly string[]): Set<string> => {
    const found = new Set(starts);
    for (const file of found) for (const next of names(read(file), STATIC)) found.add(next);
    return found;
  };
  const first = reach(names(html, ENTRIES));
  const later = reach([...first].flatMap((file) => names(read(file), DYNAMIC)));
  return { first: [...first], later: [...later].filter((file) => !first.has(file)) };
};

/**
 * This function tells what is wrong with the first load of a page.
 *
 * @param limit - The limit of the page.
 * @param scripts - The scripts of the page, from {@link scriptsOf}.
 * @param size - The function that gives the gzip size of a script, in bytes.
 * @returns One sentence for each fault.
 */
export const firstLoadProblems = (limit: FirstLoadLimit, scripts: PageScripts, size: (file: string) => number): string[] => {
  if (scripts.first.length === 0) return [`${limit.page} has no script, thus the limit measures nothing.`];
  const bytes = scripts.first.reduce((sum, file) => sum + size(file), 0);
  return [
    ...(bytes > limit.bytes ? [`${limit.page} loads ${bytes} bytes of scripts at first, and its limit is ${limit.bytes}.`] : []),
    ...limit.later.filter((start) => !scripts.later.some((file) => file.startsWith(start))).map((start) => `${limit.page} has no later script "${start}".`),
  ];
};

/** The command: it reads the built site after the build, prints each first load, and fails over a limit. */
const main = (dist: string): void => {
  const file = (name: string): string => join(dist, "_astro", name);
  const size = (name: string): number => gzipSync(readFileSync(file(name))).length;
  for (const limit of FIRST_LOAD_LIMITS) {
    const scripts = scriptsOf(readFileSync(join(dist, limit.page, "index.html"), "utf8"), (name) => readFileSync(file(name), "utf8"));
    const sum = (files: readonly string[]): number => files.reduce((total, name) => total + size(name), 0);
    process.stdout.write(`${limit.page}: ${sum(scripts.first)} of ${limit.bytes} bytes at first, ${sum(scripts.later)} bytes later\n`);
    for (const problem of firstLoadProblems(limit, scripts, size)) {
      process.stderr.write(`${problem}\n`);
      process.exitCode = 1;
    }
  }
};

if (import.meta.main) main(process.argv[2] ?? "dist");
