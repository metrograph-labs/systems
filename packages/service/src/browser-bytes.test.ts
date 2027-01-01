import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUDGETS, bundleOf } from "../test/browser/bytes.ts";
import { PACKAGE } from "../test/browser/files.ts";

// The byte gate of a page. The counts come from a build and not from a clock, thus each computer gives the same result.

describe("the bytes of a page", () => {
  it.each(BUDGETS)("$name: at most $limit bytes after gzip", async ({ file, limit }) => {
    const { gzip, atLoad, atCall } = await bundleOf(file);
    expect(gzip).toBeLessThanOrEqual(limit);
    // a limit far above the bytes finds no growth
    expect(gzip).toBeGreaterThan(limit * 0.8);
    expect(atLoad).toEqual([]);
    expect(atCall).toEqual(["node:dns/promises", "node:http", "node:net", "ws"]);
  }, 60_000);

  it("have the limits that the README tells", () => {
    const rows = [...readFileSync(join(PACKAGE, "README.md"), "utf8").matchAll(/^\| (.+?) \| [\d,]+ \| ([\d,]+) \|$/gm)].map((match) => [match[1], Number(match[2]!.replaceAll(",", ""))]);
    expect(rows).toEqual(BUDGETS.map(({ name, limit }) => [name, limit]));
  });
});
