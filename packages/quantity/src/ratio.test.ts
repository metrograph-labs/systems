import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { UnitError, canonicalUnit, convert, convertible, divide, format, isCanonicalUnit, kindOf, quantity, ratio, valueIn } from "./index.ts";
import { quantitySchema } from "./schema.ts";
import * as time from "./time.ts";

describe("ratio", () => {
  it("gives the ratio of two amounts, in any units that convert to each other", () => {
    expect(ratio(quantity(2, "h"), quantity(30, "min"))).toEqual({ value: 4, unit: "ratio" });
    expect(ratio(quantity(1, "MiB"), quantity(1, "kB"))).toEqual({ value: 1048.576, unit: "ratio" });
    expect(ratio(quantity(0.3, "USD"), quantity(0.1, "USD")).value).toBe(3);
    expect(ratio(quantity(-1, "m"), quantity(4, "m")).value).toBe(-0.25);
    expect(ratio(quantity(50, "%"), quantity(1, "ratio")).value).toBe(0.5);
    expect(ratio(quantity(1, "s"), quantity(1, "jiffy"), { hz: 250 }).value).toBe(250);
    // divide keeps the two units
    expect(divide(quantity(2, "h"), quantity(30, "min")).unit).toBe("h/min");
  });

  it("refuses amounts that do not convert, a level, an absolute temperature and a divisor of 0", () => {
    expect(() => ratio(quantity(1, "EUR"), quantity(1, "USD"))).toThrow(UnitError);
    expect(() => ratio(quantity(1, "{rep}"), quantity(1, "{set}"))).toThrow(UnitError);
    expect(() => ratio(quantity(60, "dB"), quantity(30, "dB"))).toThrow(/a ratio of levels/);
    expect(() => ratio(quantity(20, "degC"), quantity(10, "degC"))).toThrow(/absolute temperatures/);
    expect(() => ratio(quantity(300, "K"), quantity(10, "degC"))).toThrow(/absolute temperatures/);
    expect(ratio(quantity(300, "K"), quantity(150, "K")).value).toBe(2);
    expect(() => ratio(quantity(1, "s"), quantity(0, "ms"))).toThrow(RangeError);
    // a value that no double holds is no amount
    expect(() => ratio(quantity(1e300, "s"), quantity(1e-300, "s"))).toThrow(RangeError);
  });

  it("does not change with the units of the amounts, and its inverse is the ratio of the other order", () => {
    const draw = random("quantity/ratio");
    const units = ["ms", "s", "min", "h", "d"] as const;
    for (let index = 0; index < 500; index += 1) {
      const a = quantity(draw.int(1, 1e6), draw.pick(units));
      const b = quantity(draw.int(1, 1e6), draw.pick(units));
      const share = ratio(a, b);
      // whole seconds and milliseconds convert to milliseconds with no rounding
      expect(ratio(convert(a, "ms"), convert(b, "ms"))).toEqual(share);
      expect(share.value).toBe(valueIn(a, "ms") / valueIn(b, "ms"));
      expect(share.value * ratio(b, a).value).toBeCloseTo(1, 12);
      expect(ratio(a, a).value).toBe(1);
    }
  });
});

describe("the unit ratio", () => {
  it("prints as its number, with the digits and the sign of the options", () => {
    expect(format(quantity(1.32, "ratio"))).toBe("1.32");
    expect(format(quantity(1.3249, "ratio"))).toBe("1.32");
    expect(format(quantity(1234.5, "ratio"), { digits: 0 })).toBe("1,235");
    expect(format(quantity(0.5, "ratio"), { signed: true })).toBe("+0.5");
    expect(format(quantity(-0.001, "ratio"))).toBe("0");
    expect(format({ value: "infinite", unit: "ratio" })).toBe("∞");
  });

  it("is a ratio, not a count, and converts to a percentage", () => {
    expect(kindOf("ratio")).toBe("ratio");
    expect(kindOf("count")).toBe("count");
    expect(convert(quantity(0.345, "ratio"), "%")).toEqual({ value: 34.5, unit: "%" });
    expect(convert(quantity(410, "ppm"), "ratio").value).toBe(0.00041);
    expect(convertible("ratio", "m")).toBe(false);
    expect(quantitySchema("ratio").safeParse({ value: 1.32, unit: "ratio" }).success).toBe(true);
    expect(quantitySchema("count").safeParse({ value: 1.32, unit: "ratio" }).success).toBe(false);
  });

  it("has the spelling 1 of UCUM, and the entry of the times has it too", () => {
    expect(canonicalUnit("1")).toBe("ratio");
    expect(() => canonicalUnit("1/s")).toThrow(UnitError);
    // an amount never keeps the spelling 1, and stored data does not have it
    expect(quantity(1, "1")).toEqual({ value: 1, unit: "ratio" });
    expect(isCanonicalUnit("1")).toBe(false);
    expect(quantitySchema("ratio").safeParse({ value: 1, unit: "1" }).success).toBe(false);
    // each other alias stays an error
    expect(() => quantity(1, "hr")).toThrow(/write h/);
    expect(() => quantity(Number.NaN, "1")).toThrow(RangeError);
    expect(time.canonicalUnit("1")).toBe("ratio");
    expect(time.kindOf("ratio")).toBe("ratio");
  });

  it("converts from the unit 1 to each unit of a share and back, with no change of a decimal value", () => {
    const draw = random("quantity/unit-one");
    const shares = [["%", 100], ["ppm", 1e6], ["ppb", 1e9]] as const;
    for (let index = 0; index < 500; index += 1) {
      const count = draw.int(-1e6, 1e6);
      const value = count / 1e6;
      const [unit, size] = draw.pick(shares);
      const share = convert(quantity(value, "1"), unit);
      // the exact product of the decimal value, as one division of whole numbers
      expect(share).toEqual({ value: (count * size) / 1e6, unit });
      expect(convert(share, "1")).toEqual({ value, unit: "ratio" });
    }
  });

  it("converts a double of any size to a percentage and back within the last digit", () => {
    const draw = random("quantity/unit-one/doubles");
    for (let index = 0; index < 500; index += 1) {
      const value = draw.next() * 10 ** draw.int(-12, 12);
      const back = convert(convert(quantity(value, "1"), "%"), "1").value;
      expect(Math.abs(back - value)).toBeLessThanOrEqual(2 * Number.EPSILON * Math.abs(value));
    }
  });
});
