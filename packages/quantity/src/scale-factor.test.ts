import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { quantity, scale } from "./index.ts";

/** A decimal text as an integer and a power of 10: "-1.5e-7" is -15 and -8. It uses no function of the package. */
const decimalOf = (value: number): readonly [digits: bigint, exponent: number] => {
  const [, sign = "", whole = "", part = "", power = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value)) ?? [];
  return [BigInt(`${sign}${whole}${part}`), Number(power) - part.length];
};

/** The product of the two decimal texts. The language rounds the text of the exact product to the nearest double. */
const productOf = (a: number, b: number): number => {
  const [[digitsA, powerA], [digitsB, powerB]] = [decimalOf(a), decimalOf(b)];
  return Number(`${digitsA * digitsB}e${powerA + powerB}`);
};

describe("the factor of scale", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses %s with a RangeError that names the amount", (by) => {
    expect(() => scale(quantity(3, "s"), by)).toThrow(RangeError);
    expect(() => scale(quantity(3, "s"), by)).toThrow(`cannot scale 3 s by ${String(by)}`);
  });

  it("gives the exact product, rounded one time, for random finite factors", () => {
    const draw = random("scale finite factors");
    for (let index = 0; index < 500; index += 1) {
      const value = (draw.next() - 0.5) * 10 ** Math.floor(draw.next() * 30 - 15);
      const by = (draw.next() - 0.5) * 10 ** Math.floor(draw.next() * 30 - 15);
      expect(scale(quantity(value, "ms"), by)).toEqual({ value: productOf(value, by), unit: "ms" });
    }
  });

  it("keeps an amount at the factor 1, turns its sign at -1, and comes back from a power of 2", () => {
    const draw = random("scale laws");
    for (let index = 0; index < 200; index += 1) {
      const amount = quantity((draw.next() - 0.5) * 10 ** Math.floor(draw.next() * 20 - 10), "B");
      const power = 2 ** draw.int(1, 40);
      expect(scale(amount, 1)).toEqual(amount);
      expect(scale(amount, -1)).toEqual(quantity(-amount.value, "B"));
      expect(scale(scale(amount, power), 1 / power).value).toBeCloseTo(amount.value, 4);
    }
  });

  it("takes 0, a negative factor and the smallest factor", () => {
    expect(scale(quantity(3, "s"), 0)).toEqual({ value: 0, unit: "s" });
    expect(scale(quantity(3, "s"), -2)).toEqual({ value: -6, unit: "s" });
    expect(scale(quantity(3, "s"), Number.MIN_VALUE)).toEqual({ value: 3 * Number.MIN_VALUE, unit: "s" });
  });

  it("refuses a multiple past the largest double, and a multiple of a level", () => {
    expect(() => scale(quantity(1e308, "s"), 10)).toThrow(RangeError);
    expect(() => scale(quantity(60, "dB"), 2)).toThrow(/level/);
  });
});
