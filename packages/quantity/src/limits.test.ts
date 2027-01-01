import { describe, expect, it } from "vitest";
import {
  BITS_1000,
  BITS_PER_SECOND_1000,
  DURATION_MS,
  DURATION_NS,
  UnitError,
  convert,
  factorOf,
  formatOnScale,
  formatOnScaleToParts,
  limitIn,
  quantity,
  unbounded,
  valueIn,
} from "./index.ts";
import * as time from "./time.ts";

describe("the number of an extent", () => {
  it("is Infinity for no limit, and the exact conversion for an amount", () => {
    for (const read of [limitIn, time.limitIn]) {
      expect(read(unbounded("s"), "ms")).toBe(Number.POSITIVE_INFINITY);
      expect(read(quantity(0.3, "s"), "ms")).toBe(300);
      expect(read(quantity(90, "s"), "min")).toBe(1.5);
    }
  });

  it("refuses a unit that the extent does not convert to, also with no limit", () => {
    for (const read of [limitIn, time.limitIn]) {
      expect(() => read(unbounded("s"), "count")).toThrow(UnitError);
      expect(() => read(quantity(1, "s"), "count")).toThrow(UnitError);
    }
  });

  it("has one refusal for the two kinds of extent, also for a jiffy with no HZ", () => {
    const refusal = (run: () => number): string => {
      try {
        return String(run());
      } catch (error) {
        return String(error);
      }
    };
    for (const read of [limitIn, time.limitIn]) {
      for (const [from, to] of [["s", "count"], ["jiffy", "s"]] as const) {
        const text = refusal(() => read(unbounded(from), to));
        expect(text).toMatch(/^UnitError: /);
        expect(text).toBe(refusal(() => read(quantity(1, from), to)));
      }
      expect(read(unbounded("jiffy"), "s", { hz: 250 })).toBe(Number.POSITIVE_INFINITY);
      expect(read(unbounded("jiffy"), "jiffy")).toBe(Number.POSITIVE_INFINITY);
    }
  });
});

describe("the conversions of the entry of the times", () => {
  const PAIRS = [["h", "s"], ["us", "ms"], ["s", "ns"], ["Hz", "count/min"], ["%", "ratio"], ["count/min", "count/ms"]] as const;

  it("give the results of the root entry", () => {
    for (const [from, to] of PAIRS) {
      if (!time.convertible(from, to)) throw new Error(`${from} does not convert to ${to}`);
      expect(time.factorOf(from, to)).toBe(factorOf(from, to));
      for (const value of [0, -0.1, 0.3, 7, 1 / 3, 1e9]) {
        const amount = quantity(value, from);
        expect(time.convert(amount, to)).toEqual(convert(amount, to));
        expect(time.valueIn(amount, to)).toBe(valueIn(amount, to));
      }
    }
  });

  it("round one time: 1.1 h is 3960 s, where the product of doubles is not", () => {
    expect(1.1 * 3600).not.toBe(3960);
    expect(time.valueIn(quantity(1.1, "h"), "s")).toBe(3960);
  });

  it("give an amount that is in the unit as it is, and read an alias of the unit", () => {
    const amount = quantity(5, "min");
    expect(time.convert(amount, "minutes")).toBe(amount);
  });

  it("give a jiffy its time by the HZ of the kernel only", () => {
    expect(time.valueIn({ value: 250, unit: "jiffy" }, "s", { hz: 250 })).toBe(1);
    expect(() => time.valueIn({ value: 250, unit: "jiffy" }, "s")).toThrow(UnitError);
  });

  it("refuse a value that is not finite and a result past the largest double, with the text of the root entry", () => {
    for (const read of [valueIn, time.valueIn]) {
      expect(() => read({ value: Number.NaN, unit: "s" }, "ms")).toThrow(new RangeError("not a finite amount: NaN s"));
      expect(() => read(quantity(1e308, "h"), "ms")).toThrow(new RangeError("the result is past the largest double, in ms"));
    }
  });

  it("refuse a unit outside their table", () => {
    expect(() => time.valueIn({ value: 1, unit: "km" }, "m")).toThrow(UnitError);
    expect(() => time.factorOf("km", "m")).toThrow(UnitError);
  });
});

describe("the scales of a small time and of bits", () => {
  const texts = (scale: typeof DURATION_NS, unit: string, values: readonly number[]): string[] =>
    values.map((value) => formatOnScale(quantity(value, unit), scale));

  it("show a time from nanoseconds, where the scale from milliseconds shows 0", () => {
    expect(formatOnScale(quantity(3, "ns"), DURATION_MS)).toBe("0 ms");
    expect(texts(DURATION_NS, "ns", [0, 0.25, 3, 999, 999.96, 4200, 42_000, 420_000])).toEqual([
      "0 ns", "0.3 ns", "3 ns", "999 ns", "1 µs", "4.2 µs", "42 µs", "420 µs",
    ]);
    expect(texts(DURATION_NS, "s", [0.0042, 0.42, 1.25, 59.99, 125, 7500, -0.0000042])).toEqual([
      "4.2 ms", "420 ms", "1.25 s", "59.99 s", "2 min 5 s", "2 h 5 min", "-4.2 µs",
    ]);
  });

  it("show bits, and the rate of a link, in steps of 1000", () => {
    expect(texts(BITS_1000, "bit", [1, 999, 1000, 1500, 999_950, 2.5e9, 3e15])).toEqual([
      "1 bit", "999 bit", "1 kbit", "1.5 kbit", "1 Mbit", "2.5 Gbit", "3,000 Tbit",
    ]);
    expect(formatOnScale(quantity(1, "MB"), BITS_1000)).toBe("8 Mbit");
    expect(texts(BITS_PER_SECOND_1000, "bit/s", [0, 56_000, 1e8, 2.5e9])).toEqual(["0 bit/s", "56 kbit/s", "100 Mbit/s", "2.5 Gbit/s"]);
    expect(formatOnScale(quantity(125, "MB/s"), BITS_PER_SECOND_1000)).toBe("1 Gbit/s");
  });

  it("show an extent with no limit in its own unit, and refuse a scale that does not fit it", () => {
    expect(formatOnScale(unbounded("s"), DURATION_NS)).toBe("∞ s");
    expect(formatOnScale(unbounded("bit/s"), BITS_PER_SECOND_1000)).toBe("∞ bit/s");
    expect(() => formatOnScale(unbounded("s"), BITS_1000)).toThrow(UnitError);
    expect(formatOnScale(unbounded("s"), DURATION_NS, { signed: true })).toBe("+∞ s");
    expect(formatOnScaleToParts(unbounded("s"), DURATION_NS).map((part) => part.value).join("")).toBe("∞ s");
  });
});
