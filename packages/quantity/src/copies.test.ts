import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The packages of this repository convert an amount through `valueIn` and `limitIn`. A copy of these two functions by hand
// fails this test, and its text names the file and the line.
const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

const COPIES: readonly (readonly [name: string, pattern: RegExp])[] = [
  ["valueIn", /\btoNumber\(\s*(?:\w+\.)?convertExact\(\s*(?:\w+\.)?fromNumber\(/g],
  ["limitIn", /"infinite"\s*\?\s*(?:Number\.POSITIVE_INFINITY|Infinity)\s*:/g],
  ["limitIn", /"infinite"\)\s*\{?\s*return (?:Number\.POSITIVE_INFINITY|Infinity);\s*\}?\s*(?:return|const \w+ =) valueIn\(/g],
];

const copiesIn = (text: string): string[] =>
  COPIES.flatMap(([name, pattern]) =>
    [...text.matchAll(pattern)].map((match) => `${text.slice(0, match.index).split("\n").length}: a copy of ${name}`),
  );

describe("the copies of the conversions", () => {
  it("are found in each form that the packages had", () => {
    expect(copiesIn('\nconst s = (a) =>\n  r.toNumber(convertExact(r.fromNumber(a.value), a.unit, "s"));')).toEqual(["3: a copy of valueIn"]);
    expect(copiesIn('a.value === "infinite" ? Number.POSITIVE_INFINITY : valueIn(a, "ms")')).toEqual(["1: a copy of limitIn"]);
    expect(copiesIn('if (a.value === "infinite") return Infinity;\n  return valueIn(a, "s");')).toEqual(["1: a copy of limitIn"]);
    expect(copiesIn('if (a.value === "infinite") return Number.POSITIVE_INFINITY;\n  const value = valueIn(a, "s");')).toEqual(["1: a copy of limitIn"]);
    expect(copiesIn('limitIn(a, "ms")')).toEqual([]);
  });

  it("are in no other package of the repository", () => {
    const files = globSync("*/{src,scripts}/**/*.{ts,tsx,mjs}", { cwd: PACKAGES }).filter((file) => !/^quantity[\\/]/.test(file));
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((file) => copiesIn(readFileSync(join(PACKAGES, file), "utf8")).map((copy) => `${file}:${copy}`))).toEqual([]);
  });
});
