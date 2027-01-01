// The move of the pages of a refresh (SYS-101): each page that shows a study goes from its old data file to the new copy.
// The old file stays in src/data, because each study stays fixed and a retired file stays readable. A test keeps its
// old file too: it examines the numbers of that file, not the numbers of the page.

import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { datedName } from "../src/lib/newest-copy.ts";
import { fullNameOf, judgedOf, type StudyCell } from "../src/lib/study.ts";

/** One copy of a refresh: the series of its study and the day of its run, from its name. */
export interface Copy {
  readonly name: string;
  readonly series: string;
  readonly date: string;
}

/** The move of one copy: the old data file, the source files that changed, and the lines that a person must examine. */
export interface Move {
  readonly copy: Copy;
  /** This is the old data file of the pages. It is undefined when a copy overwrites a file of the same name. */
  readonly from: string | undefined;
  /** This flag tells that the copy is the first one of its series. */
  readonly first?: true;
  /** These are the source files that name the new copy after the move, relative to the site. */
  readonly files: readonly string[];
  /** This is the page of the study, relative to the site, when its first sentence shows the new day. */
  readonly page: string | undefined;
  /** These lines still name the day of the old file. Their text can be false for the new copy. */
  readonly review: readonly string[];
  /** These are the cells whose decision is not the decision of the old file. A claim of the text about them can be false now. */
  readonly turns: readonly Turn[];
}

/** One cell whose decision changed. `from` or `to` is undefined for a cell that only one of the two files has. */
export interface Turn {
  readonly cell: string;
  readonly from: string | undefined;
  readonly to: string | undefined;
}

/** This function gives the decision of each cell of a copy, by the full name of the cell. */
const decisionsOf = (text: string): ReadonlyMap<string, string> => {
  const { cells } = JSON.parse(text) as { readonly cells?: readonly StudyCell[] };
  return new Map((cells ?? []).map((cell) => [fullNameOf(cell), judgedOf(cell).decision ?? "no decision"]));
};

/** This function gives the cells whose decision changed between the text of an old file and the text of its new copy. */
export function turnsOf(old: string, copy: string): Turn[] {
  const before = decisionsOf(old);
  const after = decisionsOf(copy);
  return [...new Set([...before.keys(), ...after.keys()])]
    .map((cell) => ({ cell, from: before.get(cell), to: after.get(cell) }))
    .filter((turn) => turn.from !== turn.to);
}

/** This function gives the series and the day of a copy from its name. A name with no day stops the move. */
export function copyOf(name: string): Copy {
  const dated = datedName(name);
  if (dated === null) throw new Error(`The copy ${name} has no day in its name.`);
  return { name, ...dated };
}

/** The kinds of source file that can name a data file of a page. */
const SOURCE = /\.(?:ts|tsx|astro|mdx|md)$/;

/**
 * This function gives the source files of the site that a page reads: each file of `src` except the data files and
 * the tests. The walk reads the folders itself, thus no ignore rule of a tool hides a folder.
 */
export function sourcesOf(site: string): string[] {
  const out: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && path !== join(site, "src", "data")) walk(path);
      } else if (SOURCE.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name)) out.push(path);
    }
  };
  walk(join(site, "src"));
  return out.sort();
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A name in a source starts after a character that cannot be in a name, thus `ohttp-<day>.json` is not `http-<day>.json`. */
const START = "(?<![\\w-])";

/**
 * This function tells if a source reads a series by a glob, `../data/<series>-*.json`, and takes the newest file. Then a new
 * copy needs no edit of a source, and the first copy of the series has no old file.
 */
export const isGlobbed = (texts: readonly string[], series: string): boolean => {
  const pattern = new RegExp(`${START}${escape(series)}-\\*\\.json`);
  return texts.some((text) => pattern.test(text));
};

/** This function gives the data files of a series in a folder. */
const filesOf = (data: string, series: string): string[] => readdirSync(data).filter((name) => datedName(name)?.series === series);

/** This function gives the old data files of a series that the sources name, oldest first. */
export function namedFiles(texts: readonly string[], series: string): string[] {
  const pattern = new RegExp(`${START}${escape(series)}-(\\d{4}-\\d{2}-\\d{2})\\.json`, "g");
  const names = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(pattern)) names.add(match[0]);
  return [...names].sort((a, b) => copyOf(a).date.localeCompare(copyOf(b).date));
}

/**
 * The first sentence of a page of results, for example "These are the results of the HTTP cells, from 2026-10-17." A
 * study of two days names both, for example "from 2026-10-19 and 2026-10-20.". The copy of a round has one day. The page
 * of the queue R3 names its cells: "These are the cells of R3's queue, from 2026-12-18." A page that reads its numbers
 * from the copy has the component `Day` in place of the day, thus its first sentence moves with the copy.
 */
const FIRST_SENTENCE = /^These are the (?:results|cells)\b.*, from (\d{4}-\d{2}-\d{2}(?:(?:, | and )\d{4}-\d{2}-\d{2})*|<Day of="[\w-]+" \/>)\./;

/**
 * This function tells if a page shows a series through a component of its results, for example `<MemoryResults />`. The
 * component finds the newest copy by a glob, and it shows the day of the copy. Thus the page needs no first sentence.
 */
export const showsNewest = (site: string, page: string, series: string): boolean => {
  const components = [...readFileSync(join(site, page), "utf8").matchAll(/^<([A-Z]\w*Results) \/>$/gm)].map((match) => join(site, "src/components", `${match[1]}.tsx`));
  return components.some((path) => existsSync(path) && isGlobbed([readFileSync(path, "utf8")], series));
};

/**
 * This function moves each copy of the folder `copies` into the site. Each copy goes into `src/data`. Then each source
 * that names the newest older file of its series names the copy. `pages` gives the page of each series, relative to
 * the site, for example `src/content/docs/results/http.mdx`. Its first sentence gets the day of the copy, and each other
 * line with the old day goes to `review`. The cells with a different decision go to `turns`. A copy that no source names or
 * finds by a glob stops the move, because no page shows it. A copy that is older than the copy of its page stops it too.
 */
export function moveCopies(site: string, copies: string, pages: Readonly<Record<string, string>>): Move[] {
  const data = join(site, "src", "data");
  const sources = sourcesOf(site);
  const moves: Move[] = [];
  for (const name of readdirSync(copies).filter((each) => each.endsWith(".json")).sort()) {
    const copy = copyOf(name);
    const texts = sources.map((path) => readFileSync(path, "utf8"));
    const literal = namedFiles(texts, copy.series);
    const globbed = literal.length === 0 && isGlobbed(texts, copy.series);
    const named = globbed ? filesOf(data, copy.series).sort() : literal;
    const older = named.filter((each) => copyOf(each).date < copy.date);
    const newer = named.filter((each) => copyOf(each).date > copy.date).at(-1);
    // the copy of an old run must not take the place of a newer one
    if (newer !== undefined) throw new Error(`The page of the series ${copy.series} shows ${newer} already, thus the older copy ${name} moves no page.`);
    const first = globbed && older.length === 0 && !named.includes(name);
    if (older.length === 0 && !named.includes(name) && !first) throw new Error(`No page shows the series ${copy.series}, thus the copy ${name} has no page.`);
    const from = named.includes(name) ? undefined : older.at(-1);
    const turns = first ? [] : turnsOf(readFileSync(join(data, from ?? name), "utf8"), readFileSync(join(copies, name), "utf8"));
    copyFileSync(join(copies, name), join(data, name));
    const files: string[] = [];
    const review: string[] = [];
    let page: string | undefined;
    if (from !== undefined || first) {
      const pattern = new RegExp(`${START}${escape(from ?? name)}`, "g");
      sources.forEach((path, at) => {
        const text = texts[at] ?? "";
        const moved = text.replace(pattern, () => name);
        if (moved === text) return;
        writeFileSync(path, moved);
        files.push(relative(site, path).replaceAll("\\", "/"));
      });
      const old = from === undefined ? undefined : copyOf(from).date;
      const at = pages[copy.series];
      if (at === undefined) review.push(`the series ${copy.series} has no first sentence of its own: examine the text of each page that shows it`);
      else {
        const lines = readFileSync(join(site, at), "utf8").split("\n");
        lines.forEach((line, index) => {
          const days = FIRST_SENTENCE.exec(line)?.[1];
          if (page === undefined && days?.startsWith("<")) page = at;
          else if (old === undefined) return;
          else if (page === undefined && days !== undefined && days.split(/, | and /).at(-1) === old) {
            lines[index] = line.replace(`, from ${days}.`, () => `, from ${copy.date}.`);
            page = at;
          } else if (line.includes(old)) review.push(`${at}:${index + 1}: ${line.trim()}`);
        });
        if (page === undefined && showsNewest(site, at, copy.series)) page = at;
        if (page !== undefined) writeFileSync(join(site, at), lines.join("\n"));
        else review.unshift(`${at}: no first sentence names ${old ?? "a day"}, thus the page keeps its text`);
      }
    }
    moves.push({ copy, from, ...(first ? { first: true as const } : {}), files, page, review, turns });
  }
  return moves;
}

/**
 * This function gives the page of each study, by the series of its copies. An exporter writes `<exporter>-<day>.json`,
 * or it writes the `series` that the study gives. When two studies share a page, its first sentence has the day of the
 * first one. The second one has no page here, thus the report lists it for a person.
 */
export const pagesOf = (refreshes: readonly { readonly exporter: string; readonly page: string; readonly series?: string }[]): Record<string, string> => {
  const taken = new Set<string>();
  const out: Record<string, string> = {};
  for (const each of refreshes) {
    if (taken.has(each.page)) continue;
    taken.add(each.page);
    out[each.series ?? each.exporter] = `src/content/docs/${each.page.replace(/\/index\.html$/, "")}.mdx`;
  }
  return out;
};

/** This function writes the report of the moves in Markdown, for the body of the pull request. */
export function reportOf(moves: readonly Move[]): string {
  const lines = ["| Copy | Old file | Changed sources |", "| --- | --- | --- |"];
  for (const move of moves) lines.push(`| \`${move.copy.name}\` | ${move.from === undefined ? (move.first === true ? "none, the first copy" : "the same name") : `\`${move.from}\``} | ${move.files.length} |`);
  const review = moves.flatMap((move) => move.review);
  if (review.length > 0) lines.push("", "These lines name the day of an old file. Examine each one against the new copy:", "", ...review.map((line) => `- ${line}`));
  const turns = moves.flatMap((move) => move.turns.map((turn) => `- ${move.copy.series}: \`${turn.cell}\`: ${turn.from ?? "no cell"} → ${turn.to ?? "no cell"}`));
  if (turns.length > 0) lines.push("", "The decision of these cells changed. Examine each sentence of the page about them:", "", ...turns);
  return `${lines.join("\n")}\n`;
}
