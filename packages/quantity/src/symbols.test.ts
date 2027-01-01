import { describe, expect, expectTypeOf, it } from "vitest";
import type { DataUnit, Quantity, TimeUnit } from "./index.ts";
import { ATOMS, DATA_UNIT_SYMBOLS, KIND_NAMES, TIME_ATOMS, TIME_UNIT_SYMBOLS, convert, isInUnits, kindOf, quantity, unitsOfKind } from "./index.ts";

describe("the symbols of a kind", () => {
  it("are the symbols of the table", () => {
    expect([...TIME_UNIT_SYMBOLS]).toEqual(TIME_ATOMS.map(({ symbol }) => symbol));
    expect([...TIME_UNIT_SYMBOLS]).toEqual(unitsOfKind("time"));
    expect([...DATA_UNIT_SYMBOLS]).toEqual(unitsOfKind("data"));
  });

  it("have each unit of the table in one kind", () => {
    const all = [...KIND_NAMES, "derived" as const].flatMap((kind) => unitsOfKind(kind));
    expect(all.sort()).toEqual(ATOMS.map(({ symbol }) => symbol).sort());
    expect(unitsOfKind("speed")).toEqual([]);
    expect(unitsOfKind("money")).toEqual(["USD", "EUR", "GBP", "CHF", "SEK", "JPY"]);
    for (const unit of unitsOfKind("energy")) expect(kindOf(unit)).toBe("energy");
  });
});

describe("an amount with the type of its unit", () => {
  const seconds = (time: Quantity<TimeUnit>): number => convert(time, "s").value;

  it("is refused by the compiler for a unit of a different kind", () => {
    expect(seconds({ value: 2, unit: "min" })).toBe(120);
    // @ts-expect-error a metre is no unit of time
    expect(() => seconds({ value: 2, unit: "m" })).toThrow();
    // @ts-expect-error the unit of an amount with no parameter is any text
    expect(seconds(quantity(2, "min"))).toBe(120);
  });

  it("comes from the guard", () => {
    const amount: Quantity = quantity(2, "min");
    if (!isInUnits(amount, TIME_UNIT_SYMBOLS)) throw new Error("min is a unit of time");
    expectTypeOf(amount).toExtend<Quantity<TimeUnit>>();
    expect(seconds(amount)).toBe(120);
    expect(isInUnits(amount, DATA_UNIT_SYMBOLS)).toBe(false);
    expect(isInUnits({ value: Number.NaN, unit: "s" }, TIME_UNIT_SYMBOLS)).toBe(false);
    expect(isInUnits({ value: 1, unit: "hr" }, TIME_UNIT_SYMBOLS)).toBe(false);
    expect(isInUnits(undefined, TIME_UNIT_SYMBOLS)).toBe(false);
  });

  it("is an amount with no parameter for each function of today", () => {
    expectTypeOf<Quantity<DataUnit>>().toExtend<Quantity>();
    expectTypeOf<Quantity>().toEqualTypeOf<Quantity<string>>();
  });
});
