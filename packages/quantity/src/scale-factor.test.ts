import * as q from "@mark1russell7/rational";
import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { UnitError, quantity, scale } from "./index.ts";

describe("the factor of scale", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses %s with a UnitError that names the amount", (by) => {
    expect(() => scale(quantity(3, "s"), by)).toThrow(UnitError);
    expect(() => scale(quantity(3, "s"), by)).toThrow(`cannot scale 3 s by ${String(by)}`);
  });

  it("gives the exact product, rounded one time, for random finite factors", () => {
    const draw = random("scale finite factors");
    for (let index = 0; index < 500; index += 1) {
      const value = (draw.next() - 0.5) * 10 ** Math.floor(draw.next() * 30 - 15);
      const by = (draw.next() - 0.5) * 10 ** Math.floor(draw.next() * 30 - 15);
      const product = q.toNumber(q.mul(q.fromNumber(value), q.fromNumber(by)));
      expect(scale(quantity(value, "ms"), by)).toEqual({ value: product, unit: "ms" });
    }
  });

  it("takes 0, a negative factor and the smallest factor", () => {
    expect(scale(quantity(3, "s"), 0)).toEqual({ value: 0, unit: "s" });
    expect(scale(quantity(3, "s"), -2)).toEqual({ value: -6, unit: "s" });
    expect(scale(quantity(3, "s"), Number.MIN_VALUE)).toEqual({ value: 3 * Number.MIN_VALUE, unit: "s" });
  });
});
