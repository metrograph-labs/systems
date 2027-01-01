import { describe, expect, it } from "vitest";
import type { Quantity } from "./index.ts";
import {
  add,
  compare,
  convert,
  divide,
  divideUnits,
  format,
  isQuantity,
  max,
  mean,
  min,
  multiply,
  multiplyUnits,
  quantity,
  ratio,
  round,
  scale,
  sub,
  sum,
  unitErrorCode,
  valueIn,
} from "./index.ts";
import { quantitySchema } from "./schema.ts";

const big = { value: 1.7e308, unit: "km" } as const;

describe("a result past the largest double", () => {
  it.each<[string, () => unknown]>([
    ["convert", () => convert(big, "m")],
    ["add", () => add(big, big)],
    ["sub", () => sub(big, { value: -1.7e308, unit: "km" })],
    ["sum", () => sum([big, big])],
    ["scale", () => scale(big, 2)],
    ["multiply", () => multiply(big, big)],
    ["divide", () => divide(big, { value: 1e-10, unit: "s" })],
  ])("is a RangeError of %s", (_, call) => {
    expect(call).toThrow(RangeError);
    expect(call).toThrow(/past the largest double/);
  });

  it("leaves a value that is not finite in its own unit, thus a check of the caller can name its field", () => {
    expect(valueIn({ value: Number.NaN, unit: "ms" }, "ms")).toBeNaN();
    expect(convert({ value: Number.POSITIVE_INFINITY, unit: "B" }, "B")).toEqual({ value: Number.POSITIVE_INFINITY, unit: "B" });
    expect(() => valueIn({ value: Number.NaN, unit: "ms" }, "s")).toThrow(RangeError);
  });

  it("does not stop the mean of two such amounts", () => {
    expect(mean([big, big])).toEqual(big);
  });
});

describe("the unit of each result", () => {
  // an amount from a cast can have an alias. The result has the canonical unit
  const hour = { value: 1, unit: "hr" };
  it.each<[string, () => Quantity]>([
    ["add", () => add(hour, hour)],
    ["sub", () => sub(hour, hour)],
    ["sum", () => sum([hour])],
    ["mean", () => mean([hour])],
    ["scale", () => scale(hour, 2)],
    ["convert", () => convert(hour, "hours")],
    ["round", () => round(hour, 0)],
  ])("is canonical after %s", (_, call) => {
    const result = call();
    expect(result.unit).toBe("h");
    expect(isQuantity(result)).toBe(true);
  });
});

describe("the four doors of an amount", () => {
  it.each([
    [1, "s", true],
    [-0, "s", true],
    [1, "hr", false],
    [1, "zz", false],
    [1, "", false],
    [Number.NaN, "s", false],
    [Number.POSITIVE_INFINITY, "s", false],
    [1, "m^0", false],
    [1, "m^100", false],
  ])("%d %s", (value, unit, good) => {
    expect(isQuantity({ value, unit })).toBe(good);
    expect(quantitySchema().safeParse({ value, unit }).success).toBe(good);
    const make = (): Quantity => quantity(value, unit);
    if (good) expect(make()).toEqual({ value, unit });
    else expect(make).toThrow();
    if (!Number.isFinite(value)) for (const call of [() => convert({ value, unit }, "ms"), () => add({ value, unit }, { value, unit }), () => format({ value, unit })]) expect(call).toThrow(RangeError);
  });
});

describe("round", () => {
  it("keeps the digits of a price for one thing", () => {
    expect(round(quantity(0.000003, "USD/{token}"))).toEqual({ value: 0.000003, unit: "USD/{token}" });
    expect(round(quantity(1.005, "USD"))).toEqual({ value: 1.01, unit: "USD" });
    expect(round(quantity(100.5, "JPY"))).toEqual({ value: 101, unit: "JPY" });
  });

  it("goes away from 0 on a half, as format does", () => {
    for (const cents of [0.5, 1.5, 100.5, 12_345.5]) {
      for (const sign of [1, -1]) {
        const amount = quantity((sign * cents) / 100, "USD");
        expect(format(round(amount), { digits: 2 })).toBe(format(amount, { digits: 2 }));
      }
    }
    expect(round(quantity(-2.5, "s"), 0).value).toBe(-3);
  });
});

describe("a level", () => {
  const level = quantity(60, "dB");
  it("has no multiple, no sum and no product", () => {
    for (const call of [() => scale(level, 2), () => add(level, level), () => multiply(level, quantity(2, "count")), () => divideUnits("dB", "dB"), () => multiplyUnits("dB", "count")]) {
      expect(call).toThrow(/level/);
    }
  });

  it("is the mean of itself", () => {
    for (let tenths = 0; tenths <= 1400; tenths += 1) {
      const one = { value: tenths / 10, unit: "dB" };
      expect(mean([one])).toEqual(one);
      expect(mean([one, one, one])).toEqual(one);
    }
    expect(mean([quantity(5000, "dB"), quantity(5000, "dB")]).value).toBe(5000);
    expect(mean([quantity(60, "dB"), quantity(70, "dB")]).value).toBeCloseTo(67.4036, 4);
  });
});

describe("a plain number in a product", () => {
  it.each([
    ["count", "s", "s"],
    ["s", "count", "s"],
    ["ratio", "USD/h", "USD/h"],
    ["count", "count", "count"],
    ["ratio", "ratio", "ratio"],
    ["{rep}", "count", "{rep}"],
  ])("%s times %s is %s", (a, b, product) => {
    expect(multiplyUnits(a, b)).toBe(product);
  });

  it("is what stays when each factor cancels", () => {
    expect(divideUnits("s", "s")).toBe("ratio");
    expect(ratio(quantity(2, "h"), quantity(30, "min"))).toEqual({ value: 4, unit: "ratio" });
  });
});

describe("a time in jiffies", () => {
  const jiffies = quantity(250, "jiffy");
  const second = quantity(1, "s");
  const on = { hz: 250 };

  it("works with each operation when the HZ is known", () => {
    expect(add(second, jiffies, on)).toEqual({ value: 2, unit: "s" });
    expect(sub(jiffies, second, on)).toEqual({ value: 0, unit: "jiffy" });
    expect(sum([second, jiffies], "ms", on)).toEqual({ value: 2000, unit: "ms" });
    expect(mean([second, jiffies], "s", on)).toEqual({ value: 1, unit: "s" });
    expect(compare(second, jiffies, on)).toBe(0);
    expect(min(quantity(2, "s"), jiffies, on)).toBe(jiffies);
    expect(max(quantity(2, "s"), jiffies, on)).toEqual({ value: 2, unit: "s" });
    expect(ratio(quantity(2, "s"), jiffies, on).value).toBe(2);
  });

  it("needs no HZ next to a different time in jiffies", () => {
    expect(add(jiffies, jiffies)).toEqual({ value: 500, unit: "jiffy" });
    expect(compare(jiffies, quantity(251, "jiffy"))).toBe(-1);
  });

  it("gives an error with a code when the HZ is not known", () => {
    try {
      add(second, jiffies);
      expect.unreachable();
    } catch (error) {
      expect(unitErrorCode(error)).toBe("parameter");
    }
  });

  it("does not take the index of a reduce as the HZ", () => {
    const times: Quantity[] = [second, quantity(2, "min"), quantity(3, "s")];
    expect(times.reduce(add)).toEqual({ value: 124, unit: "s" });
    expect(times.reduce(max)).toEqual({ value: 2, unit: "min" });
  });
});

describe("the order of amounts in one unit", () => {
  it("is the order of their doubles", () => {
    const values = [3, -1, 0.1, 0.30000000000000004, 0.3, 1e300, -1e-300, 0];
    const sorted = values.map((value) => quantity(value, "s")).sort(compare).map(({ value }) => value);
    expect(sorted).toEqual([...values].sort((a, b) => a - b));
  });
});
