import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ATOMS, UnitError, hasValueIn, quantity, unbounded, valueIn } from "./index.ts";
import type { Extent } from "./index.ts";
import { extentSchema, isQuantitySchema, quantitySchema, unitSchema } from "./schema.ts";

/** Units of each kind that a schema of a kind accepts, and texts that are no unit. */
const SPELLINGS = [...ATOMS.map((atom) => atom.symbol), "s/{request}", "{core}·s", "USD/{token}", "jiffy^2/s", "m·K", "hr", "", "toString", "km^1000000000"];

describe("hasValueIn", () => {
  it("tells if valueIn gives a number, and does not throw", () => {
    expect(hasValueIn(quantity(5, "min"), "s")).toBe(true);
    expect(hasValueIn(quantity(5, "s/{request}"), "s")).toBe(false);
    expect(hasValueIn(quantity(5, "kg"), "s")).toBe(false);
    expect(hasValueIn(quantity(5, "min"), "fortnight")).toBe(false);
    expect(hasValueIn({ value: 5, unit: "fortnight" }, "s")).toBe(false);
    // an amount with no limit has no number
    expect(hasValueIn(unbounded("s"), "s")).toBe(false);
    expect(hasValueIn({ value: Number.NaN, unit: "min" }, "s")).toBe(false);
  });

  it("asks for the timer frequency of the kernel where the conversion needs it", () => {
    expect(hasValueIn(quantity(5, "jiffy"), "s")).toBe(false);
    expect(hasValueIn(quantity(5, "s"), "jiffy")).toBe(false);
    expect(hasValueIn(quantity(5, "jiffy"), "jiffy")).toBe(true);
    expect(hasValueIn(quantity(5, "jiffy"), "s", { hz: 250 })).toBe(true);
    expect(hasValueIn(quantity(5, "jiffy"), "s", { hz: 0 })).toBe(false);
  });

  it("agrees with valueIn over all pairs of units, with the frequency and without it", () => {
    const wrong: string[] = [];
    for (const from of SPELLINGS) {
      for (const to of SPELLINGS) {
        for (const on of [undefined, { hz: 250 }]) {
          let works = true;
          try {
            valueIn({ value: 1, unit: from }, to, on);
          } catch (error) {
            if (!(error instanceof UnitError)) throw error;
            works = false;
          }
          if (hasValueIn({ value: 1, unit: from }, to, on) !== works) wrong.push(`${from} in ${to}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("the option convertsTo of the schemas", () => {
  const time = quantitySchema("time", { convertsTo: "s", positive: true });

  it("accepts only an amount that has a value in the unit", () => {
    for (const unit of ["s", "min", "yr", "ns"]) expect(time.safeParse({ value: 5, unit }).success, unit).toBe(true);
    for (const unit of ["s/{request}", "{core}·s", "jiffy", "kg", "hr"]) expect(time.safeParse({ value: 5, unit }).success, unit).toBe(false);
    expect(time.safeParse({ value: -5, unit: "s" }).success).toBe(false);
    expect(quantitySchema("money", { convertsTo: "USD" }).safeParse({ value: 5, unit: "USD/{token}" }).success).toBe(false);
    expect(quantitySchema("money", { convertsTo: "USD" }).safeParse({ value: 5, unit: "EUR" }).success).toBe(false);
  });

  it("holds its promise for each unit of the table", () => {
    for (const unit of SPELLINGS) {
      const read = time.safeParse({ value: 5, unit });
      if (read.success) expect(Number.isFinite(valueIn(read.data, "s")), unit).toBe(true);
    }
  });

  it("gives the reason", () => {
    const issues = (unit: string): string[] => time.safeParse({ value: 5, unit }).error?.issues.map((issue) => issue.message) ?? [];
    expect(issues("s/{request}")).toEqual(["s/{request} does not convert to s: s/{request} counts request^-1 and s nothing in particular"]);
    expect(issues("jiffy")).toEqual(["jiffy does not convert to s: the size of jiffy depends on the HZ of the kernel"]);
    // the first reason is the kind
    expect(issues("kg")).toEqual(["kg has the kind mass, and this field takes the kind time"]);
  });

  it("works for an extent and for a unit alone", () => {
    const limit = extentSchema("time", { convertsTo: "s" });
    const read = (value: Extent): boolean => limit.safeParse(value).success;
    expect(read({ value: "infinite", unit: "min" })).toBe(true);
    expect(read({ value: "infinite", unit: "s/{request}" })).toBe(false);
    expect(read({ value: 5, unit: "jiffy" })).toBe(false);
    expect(unitSchema("time", { convertsTo: "s" }).safeParse("{core}·s").success).toBe(false);
    expect(isQuantitySchema(limit)).toBe(true);
  });

  it("needs a unit of the table, in any spelling", () => {
    expect(quantitySchema("time", { convertsTo: "hr" }).safeParse({ value: 5, unit: "s" }).success).toBe(true);
    expect(() => quantitySchema("time", { convertsTo: "fortnight" })).toThrow(UnitError);
    // a schema that accepts nothing is an error of its author
    expect(() => quantitySchema("time", { convertsTo: "kg" })).toThrow(/kg has the kind mass, and no unit of the kind time converts to it/);
    expect(() => extentSchema(["time", "derived"], { convertsTo: "kg" })).toThrow(UnitError);
    expect(quantitySchema(["mass", "time"], { convertsTo: "kg" }).safeParse({ value: 5, unit: "g" }).success).toBe(true);
    expect(quantitySchema("ratio", { convertsTo: "count" }).safeParse({ value: 5, unit: "%" }).success).toBe(true);
    expect(quantitySchema("derived", { convertsTo: "kg·m" }).safeParse({ value: 5, unit: "g·m" }).success).toBe(true);
    expect(quantitySchema(undefined, { convertsTo: "s" }).safeParse({ value: 5, unit: "kg" }).success).toBe(false);
  });

  it("stays the same schema without the option, and names the unit for a generator with it", () => {
    expect(quantitySchema("time").safeParse({ value: 5, unit: "s/{request}" }).success).toBe(true);
    expect(z.globalRegistry.get(quantitySchema("time"))).toEqual({ quantity: "time" });
    expect(z.globalRegistry.get(time)).toEqual({ quantity: "time", convertsTo: "s" });
  });
});
