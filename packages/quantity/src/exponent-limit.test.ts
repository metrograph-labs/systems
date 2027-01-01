import { describe, expect, it } from "vitest";
import { canonicalUnit, convert, convertible, multiplyUnits, parseUnit, quantity, rationals, tryParseUnit, UNITS } from "./index.ts";
import { quantitySchema, unitSchema } from "./schema.ts";
import { TIME_UNITS } from "./time.ts";

// Each text is short, and its exact factor has many digits: from one hundred million to more than an engine can hold.
const LARGE = [
  "km^100000000",
  "km^1000000000",
  "km^999999999999999999999",
  `km^${"9".repeat(400)}`,
  "count/km^1000000000",
  "m/(s·km^1000000000)",
  "km^1000000000{rep}",
  "{rep}^1000000000",
  "cm^2.km^1000000000",
];

describe("a unit text with a large exponent is no unit", () => {
  it.each(LARGE)("%s: tryParseUnit gives undefined, and parseUnit throws a UnitError", (text) => {
    expect(tryParseUnit(text)).toBeUndefined();
    let error: unknown;
    try {
      parseUnit(text);
    } catch (thrown) {
      error = thrown;
    }
    expect((error as Error).name).toBe("UnitError");
  });

  it.each(LARGE)("%s: a schema refuses it and does not throw", (text) => {
    expect(quantitySchema("time").safeParse({ value: 1, unit: text }).success).toBe(false);
    expect(quantitySchema().safeParse({ value: 1, unit: text }).success).toBe(false);
    expect(unitSchema().safeParse(text).success).toBe(false);
  });

  it("gives a reason and not an exception for a conversion", () => {
    expect(convertible("km^1000000000", "m^1000000000")).toBe(false);
    expect(UNITS.whyNotConvertible("km", "km^1000000000")).toBe(
      "km^1000000000 names no unit: unit km^1000000000: its exponents add to 1000000000, and the limit is 99",
    );
    expect(() => convert(quantity(1, "km"), "km^1000000000")).toThrow(/the limit is 99/);
  });

  it("holds for the system of the times too", () => {
    expect(TIME_UNITS.tryParseUnit("h^1000000000")).toBeUndefined();
  });

  it("names the exponent and the limit in the error", () => {
    expect(() => parseUnit("km^100")).toThrow("unit km^100: its exponents add to 100, and the limit is 99");
  });
});

describe("the limit is for the sum of the exponents of a unit", () => {
  it("accepts each unit of the table at the exponent 99, and its factor stays exact", () => {
    for (const atom of UNITS.atoms) {
      // a level cannot be part of a compound at any exponent
      if (atom.log === true) continue;
      const unit = parseUnit(`${atom.symbol}^99`);
      expect(rationals.cmp(unit.factor, rationals.pow(atom.factor, 99))).toBe(0);
      expect(tryParseUnit(`${atom.symbol}^100`)).toBeUndefined();
    }
  });

  it("counts the factors above and below the slash", () => {
    expect(canonicalUnit("m^50/s^49")).toBe("m^50/s^49");
    expect(tryParseUnit("m^50/s^50")).toBeUndefined();
    expect(tryParseUnit("m^99/m^99")).toBeUndefined();
  });

  it("refuses a long text of many factors, each of them in the limit", () => {
    expect(tryParseUnit(Array.from({ length: 20_000 }, () => "km^99").join("·"))).toBeUndefined();
    expect(tryParseUnit(Array.from({ length: 100 }, () => "km").join("·"))).toBeUndefined();
  });

  it("holds for a product of two units", () => {
    expect(multiplyUnits("km^49", "km^50")).toBe("km^99");
    expect(() => multiplyUnits("km^50", "km^50")).toThrow(/the limit is 99/);
  });
});
