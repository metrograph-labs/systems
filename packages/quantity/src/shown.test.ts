import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { ATOMS, convert, format, formatOnScale, formatUnit, parseUnit, quantity, round } from "./index.ts";
import type { Scale } from "./index.ts";

const MONEY = ATOMS.filter((atom) => atom.vector.money === 1).map((atom) => atom.symbol);
/** This function gives the number that a text shows. */
const numberIn = (text: string): number => Number((/[\d,]*\.?\d+(?:e-\d+)?/.exec(text)?.[0] ?? "").replaceAll(",", ""));

describe("the word of an amount", () => {
  it("agrees with the shown number, and not with the exact amount", () => {
    expect(format(quantity(1.001, "d"))).toBe("1 day");
    expect(format(quantity(0.999, "d"))).toBe("1 day");
    expect(format(quantity(-1.001, "wk"))).toBe("-1 week");
    expect(format(quantity(1.02, "mo"), { digits: 0 })).toBe("1 month");
    expect(format(quantity(1.02, "mo"))).toBe("1.02 months");
    expect(format(quantity(1.001, "{rep}"))).toBe("1 rep");
    expect(format(quantity(1.001, "{set}/wk"))).toBe("1 set/wk");
    expect(format(quantity(1.04, "{rep}"), { significant: 2 })).toBe("1 rep");
    expect(format(quantity(0.96, "yr"), { significant: 1 })).toBe("1 year");
  });

  it("agrees for each unit of the table and each count of places", () => {
    const units = [...ATOMS.map((atom) => atom.symbol).filter((unit) => !MONEY.includes(unit)), "{rep}", "{set}/wk", "{large}", "%{1RM}"];
    for (const unit of units) {
      const [one, many] = [format(quantity(1, unit)), format(quantity(2, unit)).replace("2", "1")];
      for (const digits of [0, 1, 2, 3]) {
        for (const value of [0.6, 0.96, 0.996, 0.9996, 1, 1.0004, 1.004, 1.04, 1.4]) {
          const text = format(quantity(value, unit), { digits });
          const shown = numberIn(text);
          expect(text, `${value} ${unit} with ${digits}`).toBe((shown === 1 ? one : many).replace("1", String(shown)));
        }
      }
    }
  });

  it("gives no plural to an age of about one month or one year", () => {
    const texts = Array.from({ length: 400 }, (_, days) => quantity(days, "d")).flatMap((age) => [
      format(convert(age, "mo"), { digits: 0 }),
      format(convert(age, "yr"), { digits: 1 }),
    ]);
    expect(texts.filter((text) => /^1 (months|years)$/.test(text))).toEqual([]);
    expect(texts.filter((text) => text === "1 month")).toHaveLength(30);
  });
});

describe("a small price", () => {
  it("shows two significant digits below the smallest coin", () => {
    expect(format(quantity(0.000003, "USD/{token}"))).toBe("$0.000003/token");
    expect(format(quantity(0.00033, "USD/{request}"))).toBe("$0.00033/request");
    expect(format(quantity(0.0052, "USD/h"))).toBe("$0.0052/h");
    expect(format(quantity(0.0012345, "USD"))).toBe("$0.0012");
    expect(format(quantity(-0.004, "CHF"))).toBe("-0.004 CHF");
    expect(format(quantity(0.4, "JPY"))).toMatch(/0\.4/);
    expect(format(quantity(0.0004, "USD{tip}/h"))).toContain("0.0004");
    // from one cent, a price keeps its cents
    expect(format(quantity(0.00999, "USD"))).toBe("$0.01");
    expect(format(quantity(0.0336, "USD/h"))).toBe("$0.03/h");
    expect(format(quantity(0, "USD/h"))).toBe("$0/h");
    // an explicit count of places is the count that shows
    expect(format(quantity(0.0004, "USD"), { digits: 2 })).toBe("$0.00");
  });

  const draw = random("quantity/small-price");
  it(`never shows as 0, and is in 5 % of the amount below the smallest coin (seed ${draw.seed})`, () => {
    const wrong: string[] = [];
    const units = MONEY.flatMap((unit) => [unit, `${unit}/h`, `${unit}/{token}`, `${unit}{tip}`]);
    const values = [1e-300, Number.MIN_VALUE, 1e-101, 1e-100, 1e-99, ...Array.from({ length: 60 }, () => 10 ** (-12 + 13 * draw.next()))];
    for (const unit of units) {
      // money with a name in braces does not print as money, and it has the 2 decimal places of each other unit
      const coin = unit.endsWith("{tip}") ? 0.01 : 10 ** -(parseUnit(unit).components[0]?.atom?.decimals ?? 2);
      for (const value of values) {
        for (const options of [{}, { significant: 1 }, { significant: 3 }]) {
          const text = format(quantity(value, unit), options);
          const shown = numberIn(text);
          if (!(shown > 0)) wrong.push(`${value} ${unit}: ${text}`);
          if (options.significant === undefined && value < coin && value > 1e-99 && Math.abs(shown / value - 1) > 0.05001) wrong.push(`${value} ${unit}: ${text}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("the option for significant digits", () => {
  it("adds places for a small number, and keeps the whole part of a large one", () => {
    expect(format(quantity(1e-7, "s"), { significant: 2 })).toBe("0.0000001 s");
    expect(format(quantity(0.0004, "kWh"), { significant: 2 })).toBe("0.0004 kWh");
    expect(format(quantity(0.00123, "%"), { significant: 2 })).toBe("0.0012%");
    expect(format(quantity(12.34, "s"), { significant: 2 })).toBe("12 s");
    expect(format(quantity(123456, "s"), { significant: 2 })).toBe("123,456 s");
    expect(format(quantity(0, "s"), { significant: 2 })).toBe("0 s");
    expect(format(quantity(-0.0123, "s"), { significant: 2, signed: true })).toBe("-0.012 s");
  });

  it("keeps the cents of money", () => {
    expect(format(quantity(0.0336, "USD/h"), { significant: 3 })).toBe("$0.0336/h");
    expect(format(quantity(0.0336, "USD/h"), { significant: 6 })).toBe("$0.0336/h");
    expect(format(quantity(0.5, "USD"), { significant: 3 })).toBe("$0.50");
    expect(format(quantity(42.49, "USD"), { significant: 2 })).toBe("$42.49");
    expect(format(quantity(1234.5, "USD"), { significant: 2 })).toBe("$1,234.50");
    expect(format(quantity(400, "USD"), { significant: 5 })).toBe("$400");
  });

  it("has at most the decimal places of digits", () => {
    expect(format(quantity(0.0123, "s"), { significant: 2, digits: 2 })).toBe("0.01 s");
    expect(format(quantity(0.0336, "USD"), { significant: 3, digits: 3 })).toBe("$0.034");
    expect(format(quantity(0.0336, "USD"), { significant: 3, digits: 0 })).toBe("$0");
  });
});

describe("the limit of the count of decimal places", () => {
  const BAD = [-1, 0.5, 101, 1e9, Number.NaN, Number.POSITIVE_INFINITY];
  const pi = quantity(Math.PI, "s");
  const on = (step: object): (() => string) => () => formatOnScale(pi, { steps: [{ unit: "s", ...step }] } as Scale);

  it("refuses a count that is not a whole number from 0 to 100, before the power of 10", () => {
    // a power of 10 to 1e9 has no result in the time of a test, thus the check of the count comes first
    for (const count of BAD) {
      expect(() => round(pi, count), `round ${count}`).toThrow(/decimal places .* from 0 to 100/);
      expect(() => round(pi, count)).toThrow(RangeError);
      expect(() => format(pi, { digits: count }), `format ${count}`).toThrow(RangeError);
      expect(() => format(quantity(1, "USD"), { digits: count })).toThrow(/from 0 to 100/);
      expect(on({ digits: count }), `scale ${count}`).toThrow(/from 0 to 100/);
      expect(on({ digits: count, significant: 2 })).toThrow(RangeError);
    }
    for (const count of [0, ...BAD]) {
      expect(() => format(pi, { significant: count }), `significant ${count}`).toThrow(/significant digits .* from 1 to 100/);
      expect(on({ significant: count })).toThrow(RangeError);
    }
  });

  it("accepts 0 and 100", () => {
    expect(round(pi, 0)).toEqual(quantity(3, "s"));
    expect(round(pi, 100)).toEqual(pi);
    expect(format(pi, { digits: 100 })).toBe("3.141592653589793 s");
    expect(on({ digits: 0 })()).toBe("3 s");
    expect(on({ digits: 100 })()).toBe("3.141592653589793 s");
    expect(formatUnit("s")).toBe("s");
  });
});
