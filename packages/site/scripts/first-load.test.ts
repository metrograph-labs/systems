import { describe, expect, it } from "vitest";
import { FIRST_LOAD_LIMITS, firstLoadProblems, scriptsOf } from "./first-load.ts";

const HTML = '<astro-island component-url="/systems/_astro/Stage.a1.js" renderer-url="/systems/_astro/client.b2.js"></astro-island>';
const FILES: Readonly<Record<string, string>> = {
  "Stage.a1.js": 'import{a}from"./react.c3.js";const open=()=>import(`./stack.d4.js`);',
  "client.b2.js": 'import"./react.c3.js";',
  "react.c3.js": "export const a=1;",
  "stack.d4.js": 'import{a}from"./react.c3.js";import{t}from"./three.e5.js";',
  "three.e5.js": "export const t=1;",
};
const LIMIT = { page: "atlas/parts", bytes: 100, later: ["stack."] };
const size = (file: string): number => (file.startsWith("three.") ? 90 : 30);
const problems = (files: Readonly<Record<string, string>>): string[] => firstLoadProblems(LIMIT, scriptsOf(HTML, (file) => files[file]!), size);

describe("the first load of a page", () => {
  it("has the islands and their static imports, and not the files behind an import()", () => {
    const scripts = scriptsOf(HTML, (file) => FILES[file]!);
    expect([...scripts.first].sort()).toEqual(["Stage.a1.js", "client.b2.js", "react.c3.js"]);
    expect([...scripts.later].sort()).toEqual(["stack.d4.js", "three.e5.js"]);
    expect(problems(FILES)).toEqual([]);
  });

  it("fails when the stage comes with the page", () => {
    expect(problems({ ...FILES, "Stage.a1.js": 'import{a}from"./react.c3.js";import{s}from"./stack.d4.js";' })).toEqual([
      "atlas/parts loads 210 bytes of scripts at first, and its limit is 100.",
      'atlas/parts has no later script "stack.".',
    ]);
  });

  it("fails when it finds no script", () => {
    expect(firstLoadProblems(LIMIT, scriptsOf("<p></p>", () => ""), size)).toEqual(["atlas/parts has no script, thus the limit measures nothing."]);
  });

  it("has a limit for the atlas that the bytes of three.js break", () => {
    const atlas = FIRST_LOAD_LIMITS.find((each) => each.page === "atlas/parts")!;
    expect(atlas.bytes).toBeLessThan(281_288 + 100_000);
    expect(atlas.later).toEqual(["stack."]);
  });
});
