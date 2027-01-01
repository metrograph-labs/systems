import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sources = readdirSync(new URL(".", import.meta.url)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));

/** This function gives each export of a module that has no doc comment directly before it. */
const undocumented = (source: string): string[] => {
  const lines = source.split("\n");
  return lines.flatMap((line, index) => {
    const name = /^export (?:abstract )?(?:const|function|interface|class|type) (\w+)/.exec(line)?.[1];
    return name !== undefined && !/\*\/$/.test(lines[index - 1] ?? "") ? [name] : [];
  });
};

describe("the doc comments", () => {
  it("finds an export with no comment", () => {
    expect(undocumented("/** This is a. */\nexport const a = 1;\n\nexport const b = 2;\nexport interface C {}")).toEqual(["b", "C"]);
  });

  // the site, the editors and the generator of the tools read these comments
  it.each(sources)("of %s stand at each export", (name) => {
    expect(undocumented(readFileSync(new URL(name, import.meta.url), "utf8"))).toEqual([]);
  });

  it("give each reference of the README one form", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).not.toMatch(/[.,],|,\./);
  });
});
