import * as home from "@mark1russell7/visuals/lens";
import { quantity } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import * as lens from "./lens.ts";

describe("the home of the lens contract", () => {
  it("gives each function of the site module, thus the site has no copy", () => {
    const names = Object.keys(lens);
    expect(names).toContain("say");
    const copies = names.filter((name) => lens[name as keyof typeof lens] !== home[name as keyof typeof home]);
    expect(copies).toEqual([]);
  });

  it("prints each size of a time in its unit", () => {
    const text = (value: number): string => lens.say(quantity(value, "s"));
    expect([0, 0.000_012_34, 0.004_567, 0.204, 6.528, 119.9].map(text)).toEqual(["0 s", "12.3 µs", "4.57 ms", "204 ms", "6.528 s", "119.9 s"]);
    expect(text(924.6)).toBe("15 min 25 s");
    expect(lens.say({ value: "infinite", unit: "s" })).toBe("never");
    expect(lens.say(undefined)).toBe("never");
  });
});
