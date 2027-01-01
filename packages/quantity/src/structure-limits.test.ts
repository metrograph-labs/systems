import { describe, expect, it } from "vitest";
import { rationals, tryParseUnit, unitErrorCode } from "./index.ts";
import { AMOUNT_JSON, WRITTEN_TIMES, WRITTEN_TIME_JSON, isDimension, multiplyAmounts, multiplyDimensions, normalUnit, quantityOf } from "./structure.ts";

const { ONE } = rationals;

describe("the length of the value of an amount", () => {
  it("has a limit before the work with the digits", () => {
    const result = AMOUNT_JSON.decode.apply({ value: "7".repeat(5_000_000), unit: "s" });
    // the error comes from the length: with no limit, these digits are a correct value, and the work with them takes minutes
    expect(result).toEqual({ tag: "err", error: "the value of an amount has 4096 characters at most" });
  });

  it("accepts the exact value of each double", () => {
    for (const value of [Number.MAX_VALUE, Number.MIN_VALUE, 2 ** -1022, -Math.PI]) {
      const amount = { value: rationals.fromNumber(value), unit: "s" };
      expect(WRITTEN_TIME_JSON.decode.apply(WRITTEN_TIME_JSON.encode.apply(amount))).toEqual({ tag: "ok", value: amount });
    }
  });
});

describe("a dimension", () => {
  it("is the text of a unit, thus each amount of it is a quantity", () => {
    const near = normalUnit("m^60");
    expect(tryParseUnit(near)).toBeDefined();
    expect(quantityOf({ value: ONE, unit: near }, near)).toEqual({ value: 1, unit: near });
    let code: unknown;
    try {
      multiplyDimensions(near, near);
    } catch (error) {
      code = unitErrorCode(error);
    }
    expect(code).toBe("limit");
    expect(() => multiplyAmounts({ value: ONE, unit: near }, { value: ONE, unit: near })).toThrow(/above the limit/);
  });

  it("above a limit is no time, and the decoder of the times gives an error", () => {
    // J^30 is a unit, and its normal unit has too many exponents
    expect(WRITTEN_TIME_JSON.decode.apply({ value: "1", unit: "J^30" })).toMatchObject({ tag: "err" });
    expect(WRITTEN_TIMES.contains({ value: ONE, unit: "J^30" })).toBe(false);
  });

  it("above a limit is refused by the decoder", () => {
    expect(isDimension("m^100")).toBe(false);
    expect(isDimension(`{${"x".repeat(65)}}`)).toBe(false);
    expect(AMOUNT_JSON.decode.apply({ value: "1", unit: "m^100" })).toMatchObject({ tag: "err" });
  });
});
