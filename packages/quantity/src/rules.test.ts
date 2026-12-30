import { describe, expect, it } from "vitest";
import {
  UnitError,
  compare,
  convert,
  format,
  formatDuration,
  formatOnScale,
  isQuantity,
  kindOfQuantity,
  max,
  mean,
  min,
  quantity,
  sub,
  sum,
  unbounded,
  valueIn,
} from "./index.ts";
import type { Extent, Scale } from "./index.ts";
import { formatOnScaleExact, formatOnScaleFast } from "./format.ts";
import { quantitySchema, unknownSchema } from "./schema.ts";

// Each test here holds one small rule. A review changed these rules one at a time, and no other test failed.

describe("isQuantity", () => {
  it("accepts a finite number in a canonical unit", () => {
    expect(isQuantity({ value: 7200, unit: "s" })).toBe(true);
    expect(isQuantity(quantity(-0.5, "kcal/(h·kg)"))).toBe(true);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a number", 7200],
    ["a text", "7200 s"],
    ["a record with no value", { unit: "s" }],
    ["a record with no unit", { value: 1 }],
    ["a value that is a text", { value: "1", unit: "s" }],
    ["a value that is not finite", { value: Number.NaN, unit: "s" }],
    ["no limit", unbounded("s")],
    ["a unit that is not a text", { value: 1, unit: 1 }],
    ["an alias of a unit", { value: 1, unit: "hr" }],
    ["a text that names no unit", { value: 1, unit: "furlong" }],
  ])("refuses %s", (_, value) => {
    expect(isQuantity(value)).toBe(false);
  });
});

describe("the difference of two amounts", () => {
  it("is in the unit of the first amount, exactly", () => {
    expect(sub(quantity(2, "h"), quantity(30, "min"))).toEqual({ value: 1.5, unit: "h" });
    expect(sub(quantity(0.3, "USD"), quantity(0.1, "USD"))).toEqual({ value: 0.2, unit: "USD" });
    expect(sub(quantity(1, "min"), quantity(90, "s")).value).toBe(-0.5);
  });

  it("is not there for two levels", () => {
    expect(() => sub(quantity(60, "dBA"), quantity(50, "dBA"))).toThrow(/^a difference of levels in dBA is not a level: use meanLevel$/);
  });
});

describe("the order of two amounts", () => {
  it("gives the larger and the smaller amount, in its own unit", () => {
    const [minute, second] = [quantity(1, "min"), quantity(59, "s")];
    expect(max(minute, second)).toBe(minute);
    expect(max(second, minute)).toBe(minute);
    expect(min(minute, second)).toBe(second);
    expect(min(second, minute)).toBe(second);
  });

  it("gives the first of two equal amounts", () => {
    const [minute, seconds] = [quantity(1, "min"), quantity(60, "s")];
    expect(max(minute, seconds)).toBe(minute);
    expect(max(seconds, minute)).toBe(seconds);
    expect(min(minute, seconds)).toBe(minute);
    expect(min(seconds, minute)).toBe(seconds);
  });

  it("puts no limit above each amount, on each side", () => {
    const [none, hour]: [Extent, Extent] = [unbounded("s"), quantity(1, "h")];
    expect(compare(none, hour)).toBe(1);
    expect(compare(hour, none)).toBe(-1);
    expect(compare(none, unbounded("min"))).toBe(0);
    expect(max<Extent>(hour, none)).toBe(none);
    expect(min<Extent>(none, hour)).toBe(hour);
  });

  it("is not there for amounts of two dimensions", () => {
    expect(() => compare(quantity(1, "kg"), quantity(1, "s"))).toThrow(/^cannot compare kg with s: kg is a mass and s is a time$/);
    expect(() => max(quantity(1, "EUR"), quantity(1, "USD"))).toThrow(UnitError);
    expect(() => compare(unbounded("kg"), unbounded("s"))).toThrow(UnitError);
  });
});

describe("the sum and the mean of a list", () => {
  it("need a unit, or an amount", () => {
    expect(() => sum([])).toThrow(/^an empty sum needs a unit$/);
    expect(() => mean([])).toThrow(/^a mean of nothing$/);
    expect(() => mean([], "s")).toThrow(/^a mean of nothing$/);
  });

  it("are in the unit that the caller names, or in the unit of the first amount", () => {
    const times = [quantity(1, "h"), quantity(30, "min")];
    expect(sum(times)).toEqual({ value: 1.5, unit: "h" });
    expect(sum(times, "minutes")).toEqual({ value: 90, unit: "min" });
    expect(mean(times)).toEqual({ value: 0.75, unit: "h" });
    expect(mean(times, "minutes")).toEqual({ value: 45, unit: "min" });
  });

  it("refuse a sum of levels, and a mean of two kinds of level", () => {
    expect(() => sum([quantity(60, "dBA"), quantity(50, "dBA")])).toThrow(/^a sum of levels in dBA is not a level: use meanLevel$/);
    expect(() => sum([], "dB")).toThrow(UnitError);
    expect(() => mean([quantity(60, "dBA"), quantity(60, "dB")])).toThrow(/^cannot average dB with dBA: .*converts only to itself$/);
    expect(mean([quantity(60, "dB"), quantity(60, "dB")]).value).toBeCloseTo(60, 12);
  });
});

describe("the HZ of the kernel", () => {
  it("goes through valueIn", () => {
    expect(valueIn(quantity(250, "jiffy"), "ms", { hz: 1000 })).toBe(250);
    expect(valueIn(quantity(1, "s"), "jiffy", { hz: 100 })).toBe(100);
  });

  it("counts one time for each power of a jiffy", () => {
    expect(convert(quantity(1, "jiffy^2"), "ms^2", { hz: 250 }).value).toBe(16);
    expect(convert(quantity(1, "count/jiffy"), "count/s", { hz: 250 }).value).toBe(250);
  });

  it.each([0, -250, 2.5, Number.NaN, undefined])("refuses %s", (hz) => {
    expect(() => convert(quantity(1, "jiffy"), "ms", { hz })).toThrow(/^jiffy depends on the kernel's HZ: say which, as \{ hz: 250 \}$/);
  });
});

describe("kindOfQuantity", () => {
  it("gives the kind of the unit, also for no limit", () => {
    expect(kindOfQuantity(quantity(1, "USD/kWh"))).toBe("energy-price");
    expect(kindOfQuantity(quantity(1, "kg·s"))).toBe("derived");
    expect(kindOfQuantity(unbounded("ms"))).toBe("time");
  });
});

describe("the schemas", () => {
  it("accept 0 and refuse an amount below 0 with the option nonnegative", () => {
    const fat = quantitySchema("mass", { nonnegative: true });
    expect(fat.safeParse({ value: 0, unit: "g" }).success).toBe(true);
    expect(fat.safeParse({ value: -0.1, unit: "g" }).success).toBe(false);
    expect(quantitySchema("mass").safeParse({ value: -0.1, unit: "g" }).success).toBe(true);
  });

  it("need a reason for an unknown value", () => {
    expect(unknownSchema.safeParse({ unknown: "not published" }).success).toBe(true);
    expect(unknownSchema.safeParse({ unknown: "not published", unit: "s" }).success).toBe(true);
    expect(unknownSchema.safeParse({ unknown: "" }).success).toBe(false);
    expect(unknownSchema.safeParse({ unknown: "not published", unit: "hr" }).success).toBe(false);
  });
});

describe("the text of an amount", () => {
  it("says a month as a word", () => {
    expect(format(quantity(1, "mo"))).toBe("1 month");
    expect(format(quantity(3, "mo"))).toBe("3 months");
  });

  it("names each unit of a compound when the scale gives no count of parts", () => {
    const scale: Scale = { steps: [], compound: { units: ["d", "h", "min", "s"] } };
    const time = quantity(93_784, "s");
    expect(formatOnScale(time, scale)).toBe("1 day 2 h 3 min 4 s");
    expect(formatOnScaleFast(time, scale)).toBe("1 day 2 h 3 min 4 s");
    expect(formatOnScaleExact(time, scale)).toBe("1 day 2 h 3 min 4 s");
    expect(formatDuration(time)).toBe("1 day 2 h 3 min");
  });
});
