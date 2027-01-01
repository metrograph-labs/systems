import { deriveSeed } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as root from "./index.ts";
import { ATOMS, UnitError, add, convert, convertible, format, formatOnScale, mean, parseUnit, quantity, scale, sub, sum, valueIn } from "./index.ts";
import type { Quantity } from "./index.ts";

const seeds = (label: string, numRuns: number): { seed: number; numRuns: number } => ({ seed: deriveSeed(20261230, label), numRuns });
/** Values with 3 decimal places, of both signs. */
const values = fc.integer({ min: -1_000_000, max: 1_000_000 }).map((whole) => whole / 1000);

const UNITS = ATOMS.map((atom) => atom.symbol);
const POINTS = UNITS.filter((unit) => parseUnit(unit).offset !== undefined);
/** The units of a difference of temperatures: they convert to kelvins and have no offset. */
const DIFFERENCES = UNITS.filter((unit) => convertible(unit, "K") && !POINTS.includes(unit));
const PAIRS = UNITS.flatMap((a) => UNITS.filter((b) => convertible(a, b)).map((b) => [a, b] as const));

/** The result of a call, or the word `refused` for a `UnitError`. Each other error goes on. */
const attempt = (call: () => Quantity): Quantity | "refused" => {
  try {
    return call();
  } catch (error) {
    if (error instanceof UnitError) return "refused";
    throw error;
  }
};

describe("an absolute temperature is a point", () => {
  it("has units with an offset and units of a difference in the table", () => {
    expect(POINTS).toEqual(["degC", "degF"]);
    expect(DIFFERENCES).toContain("K");
  });

  it("adds a difference to a point, in each order", () => {
    expect(add(quantity(20, "degC"), quantity(10, "K"))).toEqual(quantity(30, "degC"));
    expect(add(quantity(10, "K"), quantity(20, "degC"))).toEqual(quantity(30, "degC"));
    expect(add(quantity(32, "degF"), quantity(100, "K"))).toEqual(quantity(212, "degF"));
    expect(sub(quantity(212, "degF"), quantity(100, "K"))).toEqual(quantity(32, "degF"));
  });

  it("gives the difference of two points in kelvins", () => {
    expect(sub(quantity(20, "degC"), quantity(15, "degC"))).toEqual(quantity(5, "K"));
    expect(sub(quantity(212, "degF"), quantity(0, "degC"))).toEqual(quantity(100, "K"));
    expect(sub(quantity(-40, "degF"), quantity(-40, "degC"))).toEqual(quantity(0, "K"));
  });

  it("refuses the sum of two points, a point after the minus sign and a multiple of a point", () => {
    for (const a of POINTS) {
      for (const b of POINTS) {
        expect(() => add(quantity(20, a), quantity(20, b)), `${a} + ${b}`).toThrow(UnitError);
        expect(() => add(quantity(20, a), quantity(20, b))).toThrow(/absolute temperatures .* has no meaning/);
        expect(() => sum([quantity(20, a), quantity(1, "K"), quantity(20, b)])).toThrow(/absolute temperatures .* has no meaning/);
        expect(() => sum([quantity(20, a), quantity(20, b)], "K")).toThrow(UnitError);
      }
      expect(() => sub(quantity(10, "K"), quantity(20, a))).toThrow(/absolute temperature/);
      expect(() => scale(quantity(20, a), 2)).toThrow(/an absolute temperature in deg[CF] has no meaning/);
    }
    // a length is not a difference of temperatures
    expect(() => add(quantity(20, "degC"), quantity(1, "m"))).toThrow(UnitError);
    expect(() => sub(quantity(20, "degC"), quantity(1, "m"))).toThrow(UnitError);
  });

  it("sums one point and its differences in the unit of the point, or in the unit of the call", () => {
    const amounts = [quantity(10, "K"), quantity(20, "degC"), quantity(-4, "K")];
    expect(sum(amounts)).toEqual(quantity(26, "degC"));
    expect(sum(amounts, "K")).toEqual(quantity(299.15, "K"));
    expect(sum([quantity(20, "degC")], "degF")).toEqual(quantity(68, "degF"));
    expect(sum([quantity(10, "K"), quantity(5, "K")])).toEqual(quantity(15, "K"));
    // differences alone, or nothing at all, are not a point
    expect(() => sum([quantity(10, "K")], "degC")).toThrow(/no absolute temperature/);
    expect(() => sum([], "degC")).toThrow(/no absolute temperature/);
    expect(sum([], "K")).toEqual(quantity(0, "K"));
  });

  it("keeps the mean of points, which is a point", () => {
    expect(mean([quantity(10, "degC"), quantity(20, "degC")])).toEqual(quantity(15, "degC"));
    expect(mean([quantity(0, "degC"), quantity(212, "degF")], "K")).toEqual(quantity(323.15, "K"));
    expect(mean([quantity(280, "K"), quantity(300, "K")])).toEqual(quantity(290, "K"));
    // next to a point, an amount in K is a difference, thus the two have no mean
    for (const amounts of [[quantity(20, "degC"), quantity(10, "K")], [quantity(10, "K"), quantity(20, "degC")]]) {
      expect(() => mean(amounts)).toThrow(/a mean of an absolute temperature in degC and a difference in K/);
      expect(() => mean(amounts, "K")).toThrow(UnitError);
    }
  });

  it("takes a compound with a temperature as a difference, as before", () => {
    expect(add(quantity(5, "degC/h"), quantity(9, "degF/h"))).toEqual(quantity(10, "degC/h"));
    expect(scale(quantity(5, "degC/h"), 2)).toEqual(quantity(10, "degC/h"));
  });

  it("adds in each order to the same amount, over all pairs of units that add accepts", () => {
    let accepted = 0;
    for (const [unitA, unitB] of PAIRS) {
      const point = [unitA, unitB].some((unit) => POINTS.includes(unit));
      fc.assert(
        fc.property(values, values, (x, y) => {
          const [a, b] = [quantity(x, unitA), quantity(y, unitB)];
          const [one, other] = [attempt(() => add(a, b)), attempt(() => add(b, a))];
          if (one === "refused" || other === "refused") return one === other;
          accepted += 1;
          // the two orders of a point give one amount, and each other sum has the rounding of one double in its own unit
          const size = point ? 0 : Math.max(Math.abs(x), Math.abs(valueIn(b, unitA))) * 1e-12;
          return Math.abs(valueIn(other, one.unit) - one.value) <= size;
        }),
        seeds(`${unitA} + ${unitB}`, 5),
      );
    }
    expect(accepted).toBeGreaterThan(2000);
  });

  it("gives back a point from the difference of two points", () => {
    fc.assert(
      fc.property(values, values, fc.constantFrom(...POINTS), fc.constantFrom(...POINTS), (x, y, unitA, unitB) => {
        const [a, b] = [quantity(x, unitA), quantity(y, unitB)];
        const back = add(b, sub(a, b));
        expect(back.unit).toBe(unitB);
        expect(valueIn(back, unitA)).toBeCloseTo(x, 8);
        expect(sub(a, b).value).toBeCloseTo(-sub(b, a).value, 10);
      }),
      seeds("the difference of two points", 500),
    );
  });
});

describe("the sign of an amount on a scale", () => {
  const on = (amount: Quantity, unit: string, more: object = {}): string => formatOnScale(amount, { steps: [{ unit, ...more }] });

  it("converts the amount with its sign", () => {
    expect(on(quantity(-5, "degC"), "degF")).toBe("23°F");
    expect(on(quantity(-5, "degC"), "K")).toBe("268.15 K");
    expect(on(quantity(-40, "degF"), "degC")).toBe("-40°C");
    expect(on(quantity(5, "degF"), "degC", { significant: 2 })).toBe("-15°C");
    expect(on(quantity(263.15, "K"), "degC")).toBe("-10°C");
    expect(on(quantity(-0.001, "degC"), "degC")).toBe("0°C");
    expect(on(quantity(-5, "s"), "ms")).toBe("-5,000 ms");
  });

  it("shows the converted number for both signs, over all pairs of units of the table", () => {
    for (const [from, to] of PAIRS) {
      if ([from, to].some((unit) => parseUnit(unit).param !== undefined)) continue;
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 5000 }), fc.constantFrom(1, -1), (size, sign) => {
          const amount = quantity(sign * size, from);
          const text = on(amount, to, { digits: 6 });
          // a currency leads its number: -$1,234.5
          const shown = Number((/^-?[\d,.]+/.exec(text.replace(/[$€£¥]/, ""))?.[0] ?? "").replaceAll(",", ""));
          const truth = convert(amount, to).value;
          return Math.abs(shown - truth) <= 5.01e-7 + Math.abs(truth) * 1e-12;
        }),
        seeds(`${from} on ${to}`, 6),
      );
    }
  });

  it("takes the next step by the size of the converted amount", () => {
    // -5 degC is 23 degF, and a step is full from 1 of the next unit: 1 degC is 33.8 degF
    const steps = [{ unit: "degF" }, { unit: "degC" }];
    expect(formatOnScale(quantity(-5, "degC"), { steps })).toBe("-5°C");
    expect(formatOnScale(quantity(0.5, "degC"), { steps })).toBe("32.9°F");
    expect(formatOnScale(quantity(263.15, "K"), { steps: [{ unit: "K" }] })).toBe("263.15 K");
  });

  it("shows a compound of kelvins, and refuses whole parts of an absolute temperature", () => {
    expect(formatOnScale(quantity(-5, "degC"), { steps: [], compound: { units: ["K"] } })).toBe("268 K");
    expect(formatOnScale(quantity(-300, "degC"), { steps: [], compound: { units: ["K"] } })).toBe("-27 K");
    expect(() => formatOnScale(quantity(5, "degC"), { steps: [], compound: { units: ["degC", "K"] } })).toThrow(/absolute temperature/);
    expect(() => formatOnScale(quantity(5, "K"), { steps: [], compound: { units: ["degC", "K"] } })).toThrow(UnitError);
  });

  it("agrees with format on the number", () => {
    expect(format(convert(quantity(-5, "degC"), "degF"))).toBe("23°F");
    expect(root.formatDuration(quantity(-90, "min"))).toBe("-1 h 30 min");
  });
});
