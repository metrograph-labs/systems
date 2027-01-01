import { describe, expect, it } from "vitest";
import type { Quantity, Scale } from "./index.ts";
import {
  BYTES_1024,
  DURATION_MS,
  format,
  formatDuration,
  formatOnScale,
  formatOnScaleToParts,
  formatToParts,
  formatUnit,
  quantity,
  unbounded,
} from "./index.ts";

const on = (units: readonly string[], parts?: number): Scale => ({ steps: [], compound: { units, ...(parts === undefined ? {} : { parts }) } });
const CLOCK = ["d", "h", "min", "s"];

describe("a compound with a count of parts", () => {
  it("shows an amount below the units that it keeps from the top", () => {
    // the last `parts` units of the list, and not the first ones, hold a small amount
    expect(formatOnScale(quantity(5, "s"), on(CLOCK, 1))).toBe("5 s");
    expect(formatOnScale(quantity(0.6, "s"), on(CLOCK, 1))).toBe("1 s");
    expect(formatOnScale(quantity(59.6, "s"), on(CLOCK, 1))).toBe("1 min");
    expect(formatOnScale(quantity(0, "s"), on(CLOCK, 1))).toBe("0 s");
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses %d parts", (parts) => {
    expect(() => formatOnScale(quantity(90, "s"), on(CLOCK, parts))).toThrow(RangeError);
    expect(() => formatDuration(quantity(90, "s"), parts)).toThrow(RangeError);
    expect(() => formatDuration(quantity(0, "s"), parts)).toThrow(RangeError);
  });

  it("refuses units that do not go down", () => {
    expect(() => formatOnScale(quantity(90, "s"), on(["s", "min"]))).toThrow(/from the largest to the smallest, and s comes before min/);
    expect(() => formatOnScale(quantity(90, "s"), on(["min", "min"]))).toThrow(RangeError);
    expect(() => formatOnScale(quantity(90, "s"), on([]))).toThrow(/needs one unit or more/);
  });

  it("has no sign when it shows 0", () => {
    expect(formatOnScale(quantity(-0.2, "s"), on(CLOCK))).toBe("0 s");
    expect(formatOnScale(quantity(-0.6, "s"), on(CLOCK))).toBe("-1 s");
  });

  it("counts a calendar from the exact amount", () => {
    const calendar = on(["yr", "mo", "d"]);
    expect(formatOnScale(quantity(2, "yr"), calendar)).toBe("2 years");
    expect(formatOnScale(quantity(18, "mo"), calendar)).toBe("1 year 6 months");
    expect(formatOnScale(quantity(1, "mo"), calendar)).toBe("1 month");
  });

  it("has the word of a unit for an alias too", () => {
    expect(formatOnScale(quantity(93_600, "s"), on(["days", "hours"]))).toBe("1 day 2 h");
  });
});

describe("a duration", () => {
  it("shows as 0 only for a time below 0.005 ns", () => {
    expect(formatDuration(quantity(0.001, "s"))).toBe("1 ms");
    expect(formatDuration(quantity(0.0015, "ms"))).toBe("1.5 µs");
    expect(formatDuration(quantity(3e-9, "s"))).toBe("3 ns");
    expect(formatDuration(quantity(0.001, "h"))).toBe("4 s");
    expect(formatDuration(quantity(-0.25, "s"))).toBe("-250 ms");
    expect(formatDuration(quantity(0.006, "ns"))).toBe("0.01 ns");
    expect(formatDuration(quantity(1e-12, "s"))).toBe("0 ns");
    expect(formatDuration(quantity(0, "min"))).toBe("0 min");
  });

  it("goes up to the next unit, never to 60 s", () => {
    expect(formatDuration(quantity(3599.6, "s"))).toBe("1 h");
    expect(formatDuration(quantity(999.999, "ms"))).toBe("1 s");
  });

  it("reads jiffies when the HZ is known", () => {
    expect(formatDuration(quantity(500, "jiffy"), 3, { hz: 250 })).toBe("2 s");
    expect(() => formatDuration(quantity(500, "jiffy"))).toThrow(/HZ/);
  });
});

describe("one amount", () => {
  it.each([
    [quantity(12, "USD/h"), "$12/h"],
    [quantity(34, "%"), "34%"],
    [quantity(72, "degF"), "72°F"],
    [quantity(120, "/min"), "120/min"],
    [quantity(3, "count"), "3"],
    [quantity(2, "d"), "2 days"],
    [quantity(1, "{rep}"), "1 rep"],
    [quantity(85, "SEK/MWh"), "85 SEK/MWh"],
  ])("has the same text with a scale and with none: $unit", (amount, text) => {
    expect(format(amount)).toBe(text);
    expect(formatOnScale(amount, { steps: [{ unit: amount.unit }] })).toBe(text);
    expect(formatOnScale(amount, on([amount.unit]))).toBe(text);
  });

  it("follows the rules of its unit when it has no limit", () => {
    expect(format(unbounded("USD/mo"))).toBe("$∞/mo");
    expect(format(unbounded("%"))).toBe("∞%");
    expect(format(unbounded("d"))).toBe("∞ days");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("has no text for %d", (value) => {
    const amount: Quantity = { value, unit: "s" };
    for (const call of [() => format(amount), () => formatToParts(amount), () => formatOnScale(amount, DURATION_MS), () => formatDuration(amount)]) expect(call).toThrow(RangeError);
  });

  it("prints as money when the money has a name", () => {
    expect(format(quantity(1234.5, "USD{tax}"))).toBe("$1,234.50 tax");
    expect(format(quantity(0, "USD"))).toBe("$0");
  });
});

describe("the plural of a name", () => {
  it.each([
    ["{query}", "queries"],
    ["{box}", "boxes"],
    ["{child}", "children"],
    ["{day}", "days"],
    ["{reps}", "reps"],
    ["{1RM}", "1RM"],
    ["{large}", "large"],
    ["{process}", "processes"],
    ["{analysis}", "analyses"],
    ["{exit status}", "exit statuses"],
    ["{bus}", "buses"],
    // plural already, with the same last letters
    ["{cpus}", "cpus"],
    ["{gpus}", "gpus"],
    ["{menus}", "menus"],
    ["{taxis}", "taxis"],
  ])("%s", (unit, many) => {
    expect(formatUnit(unit)).toBe(many);
  });

  it("is the word of the caller when the caller gives one", () => {
    const plurals = { cactus: "cacti" };
    expect(format(quantity(2, "{cactus}"), { plurals })).toBe("2 cacti");
    expect(format(quantity(1, "{cactus}"), { plurals })).toBe("1 cactus");
    expect(formatUnit("{cactus}", true, plurals)).toBe("cacti");
    // no text of one caller stays for the next one
    expect(formatUnit("{cactus}")).not.toBe("cacti");
    // an own key only
    expect(formatUnit("{constructor}", true, {})).toBe("constructors");
  });
});

describe("the parts of a text", () => {
  it.each([
    [quantity(-1234.5, "USD/mo"), [["minusSign", "-"], ["currency", "$"], ["number", "1,234.50"], ["unit", "/mo"]]],
    [quantity(34.5, "%"), [["number", "34.5"], ["unit", "%"]]],
    [quantity(3, "count"), [["number", "3"]]],
    [quantity(2, "h"), [["number", "2"], ["literal", " "], ["unit", "h"]]],
  ] as const)("$unit", (amount, parts) => {
    const all = formatToParts(amount);
    expect(all.map(({ type, value }) => [type, value])).toEqual(parts);
    expect(all.map(({ value }) => value).join("")).toBe(format(amount));
  });

  it("are the text of a scale", () => {
    for (const [amount, scale] of [
      [quantity(1536, "B"), BYTES_1024],
      [quantity(7500, "s"), DURATION_MS],
      [quantity(-3.5, "ms"), DURATION_MS],
    ] as const) {
      expect(formatOnScaleToParts(amount, scale).map(({ value }) => value).join("")).toBe(formatOnScale(amount, scale));
    }
    expect(formatOnScaleToParts(quantity(7500, "s"), DURATION_MS).filter(({ type }) => type === "number").map(({ value }) => value)).toEqual(["2", "5"]);
  });

  it("give the reason of an unknown value", () => {
    expect(formatToParts({ unknown: "not published" })).toEqual([{ type: "literal", value: "unknown: not published" }]);
  });

  it("have a + for a change", () => {
    expect(formatOnScale(quantity(1536, "B"), BYTES_1024, { signed: true })).toBe("+1.5 KiB");
    expect(formatOnScale(quantity(0, "B"), BYTES_1024, { signed: true })).toBe("0 B");
    expect(formatToParts(quantity(2, "h"), { signed: true })[0]).toEqual({ type: "plusSign", value: "+" });
  });
});
