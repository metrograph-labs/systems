import { ONE } from "@mark1russell7/rational";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { isDimension, isLowest, normalUnit } from "./amount.ts";
import { atom } from "./dimensions.ts";
import {
  BYTES_1024,
  UnitError,
  add,
  atomAbove,
  canonicalUnit,
  convert,
  divide,
  divideUnits,
  factorOf,
  format,
  formatOnScale,
  formatUnit,
  kindOf,
  multiply,
  multiplyUnits,
  quantity,
  sub,
  ratio,
  unbounded,
  unitSystem,
  whyNotConvertible,
} from "./index.ts";
import { extentSchema, isQuantitySchema, quantitySchema, unitSchema } from "./schema.ts";

// Each table here holds the words that a person reads: a unit, an amount, or the reason of a refusal.

/** This function gives the name and the message of the error of a call, thus a test compares the full text. */
const refusal = (call: () => unknown): string => {
  try {
    return `no error: ${String(call())}`;
  } catch (error) {
    return `${(error as Error).constructor.name}: ${(error as Error).message}`;
  }
};

describe("the spelling of a unit", () => {
  it.each([
    [" m · s ", "m·s"],
    ["( m·s )", "m·s"],
    ["m/( h·kg )", "m/(h·kg)"],
    ["{ rep }", "{rep}"],
    ["%{ 1RM }", "%{1RM}"],
    ["fl. oz", "fl oz"],
    ["nW/(cm^2 . sr)", "nW/(cm^2·sr)"],
    ["{a.b}.m", "{a.b}·m"],
    ["m.{a.b}", "m·{a.b}"],
  ])("reads %j as %s", (spelling, symbol) => {
    expect(canonicalUnit(spelling)).toBe(symbol);
  });

  it.each([
    ["", "an empty unit"],
    ["  ", "an empty unit"],
    ["m·", "unit m·: an empty factor"],
    ["/", "unit /: nothing to measure in"],
    ["()", "unit (): nothing to measure in"],
    ["{!a}", "unit {!a}: {!a} is not a name of what it counts"],
    ["{a!}", "unit {a!}: {a!} is not a name of what it counts"],
    ["(m", "unit (m: parentheses only around a divisor"],
    ["m)", "unit m): parentheses only around a divisor"],
    ["m(s)", "unit m(s): parentheses only around a divisor"],
    ["m/", "unit m/: nothing after a slash"],
    ["m//s", "unit m//s: nothing after a slash"],
    ["m.x", "unknown unit x in m.x"],
    ["dB^2", "unit dB^2: a logarithmic level cannot be part of a compound"],
    ["m·dB", "unit m·dB: a logarithmic level cannot be part of a compound"],
  ])("refuses %j: %s", (spelling, message) => {
    expect(refusal(() => canonicalUnit(spelling))).toBe(`UnitError: ${message}`);
  });

  it("names one atom only in each system", () => {
    const [first, second] = [atom("Q", "first", {}, ONE), atom("R", "second", {}, ONE, { aliases: ["Q"] })];
    expect(refusal(() => unitSystem([first, second]))).toBe("Error: unit spelling Q names both Q and R");
    expect(refusal(() => unitSystem([first]).divideUnits("Q", "Q"))).toBe(
      "UnitError: the quotient of Q and Q: each factor cancels, and the table has no unit ratio",
    );
  });
});

describe("the kind of a unit", () => {
  it.each([
    ["count", "count"],
    ["{transfer}/{x}", "count"],
    ["ratio·count", "ratio"],
    ["count/ratio", "ratio"],
    ["dB", "level"],
    ["/s", "frequency"],
    ["/(s·{transfer})", "frequency"],
    ["MT/s", "transfer-rate"],
    ["s/{transfer}", "time"],
    ["m·s", "derived"],
  ])("of %s is %s", (unit, kind) => {
    expect(kindOf(unit)).toBe(kind);
  });
});

describe("the reason of a pair that does not convert", () => {
  it.each([
    ["m", "s", "m measures length and s measures time"],
    ["{rep}^2", "{set}", "{rep}^2 counts rep^2 and {set} set"],
    ["{a}·{b}", "count", "{a}·{b} counts a and b and count nothing in particular"],
    ["Sv/sr", "Gy", "Sv/sr (weighted dose and per steradian) and Gy (plain) stay apart"],
    ["Sv^2", "Gy^2", "Sv^2 (weighted dose^2) and Gy^2 (plain) stay apart"],
    ["dB", "dBA", "dB and dBA are levels, and a level converts only to itself"],
    ["furlong", "m", "furlong names no unit: unknown unit furlong"],
    ["m", "furlong", "furlong names no unit: unknown unit furlong"],
  ])("names %s and %s", (from, to, why) => {
    expect(whyNotConvertible(from, to)).toBe(why);
    // a second call reads the kept reason
    expect(whyNotConvertible(from, to)).toBe(why);
  });

  it("does not depend on the order of the names", () => {
    expect(whyNotConvertible("{b}·{a}", "{a}·{b}")).toBeUndefined();
    expect(whyNotConvertible("Sv·sr", "sr·Sv")).toBeUndefined();
  });

  it("is in the error of a conversion", () => {
    const text = "UnitError: cannot convert m to s: m measures length and s measures time";
    expect(refusal(() => factorOf("m", "s"))).toBe(text);
    expect(refusal(() => convert(quantity(1, "m"), "s"))).toBe(text);
  });
});

describe("a temperature with a name", () => {
  it("is a point, as the temperature with no name", () => {
    expect(convert(quantity(37, "degC{body}"), "degF{body}")).toEqual(quantity(98.6, "degF{body}"));
    expect(convert(quantity(1, "degC{x}"), "K{x}")).toEqual(quantity(274.15, "K{x}"));
    expect(format(quantity(37, "degC{body}"))).toBe("37°C body");
    expect(refusal(() => add(quantity(1, "degC{x}"), quantity(1, "degC{x}")))).toMatch(/has no meaning/);
    expect(sub(quantity(38, "degC{x}"), quantity(37, "degC{x}"))).toEqual(quantity(1, "K{x}"));
  });
});

describe("the product and the quotient", () => {
  it("have the factors in the order of the call", () => {
    expect(multiplyUnits("m", "s")).toBe("m·s");
    expect(divideUnits("m", "s")).toBe("m/s");
    expect(divideUnits("m", "s·kg")).toBe("m/(s·kg)");
    expect(divideUnits("m", "m")).toBe("ratio");
    expect(divideUnits("degC^2", "K")).toBe("degC^2/K");
    // a temperature with a name is a point too
    expect(refusal(() => divideUnits("degC{x}·s", "s"))).toMatch(/leaves degC\{x\} alone/);
    expect(divideUnits("degC^2·s", "s")).toBe("degC^2");
  });

  it.each([
    ["the product of degC and s: degC alone is an absolute temperature, and it has no product", () => multiplyUnits("degC", "s")],
    ["the quotient of s and degC: degC alone is an absolute temperature, and it has no product", () => divideUnits("s", "degC")],
    ["the product of degC·s and /s: it leaves degC alone, and degC alone is an absolute temperature", () => multiplyUnits("degC·s", "/s")],
    ["the quotient of degC·s and s: it leaves degC alone, and degC alone is an absolute temperature", () => divideUnits("degC·s", "s")],
    ["a sum of levels in dB is not a level: use mean", () => add(quantity(1, "dB"), quantity(1, "dB"))],
    ["a product of levels in dB is not a level: use mean", () => multiply(quantity(1, "dB"), quantity(1, "s"))],
    ["a product of levels in dB is not a level: use mean", () => multiply(quantity(1, "s"), quantity(1, "dB"))],
    ["a quotient of levels in dB is not a level: use mean", () => divide(quantity(1, "dB"), quantity(1, "s"))],
    ["a quotient of levels in dB is not a level: use mean", () => divide(quantity(1, "s"), quantity(1, "dB"))],
  ])("refuse a unit that has none: %s", (message, call) => {
    expect(refusal(call)).toBe(`UnitError: ${message}`);
  });

  it("refuse a division by 0, with the unit", () => {
    expect(refusal(() => divide(quantity(1, "s"), quantity(0, "min")))).toBe("RangeError: a quotient by 0 min");
    expect(refusal(() => ratio(quantity(1, "s"), quantity(0, "min")))).toBe("RangeError: a ratio to 0 min");
  });

  it("refuse a number that is not finite", () => {
    expect(refusal(() => quantity(Number.NaN, "s"))).toBe("RangeError: not a finite amount: NaN s");
    expect(refusal(() => quantity(Number.POSITIVE_INFINITY, "min"))).toBe("RangeError: not a finite amount: Infinity min");
  });
});

describe("the atom above the slash", () => {
  it.each([
    ["USD/wk", "USD"],
    ["USD^2", undefined],
    ["USD·m", undefined],
    ["USD{x}", undefined],
    ["{x}/USD", undefined],
    ["/s", undefined],
    ["m", undefined],
    ["furlong", undefined],
  ])("of %s with the base money is %s", (unit, symbol) => {
    expect(atomAbove(unit, "money")).toBe(symbol);
  });
});

describe("the text of a unit next to an amount", () => {
  it.each([
    [2, "{rep}", "2 reps"],
    [1, "{rep}", "1 rep"],
    [2, "{glass}", "2 glasses"],
    [2, "{Rep}", "2 Rep"],
    [2, "{rep2}", "2 rep2"],
    [2, "{2rep}", "2 2rep"],
    [2, "{each}", "2 each"],
    [2, "{whole}", "2 whole"],
    [2, "{large}", "2 large"],
    [2, "{medium}", "2 medium"],
    [2, "{small}", "2 small"],
    [2, "{extra large}", "2 extra large"],
    [2, "{jumbo}", "2 jumbo"],
    [2, "{rep}·{set}", "2 reps·set"],
    [2, "{rep}/({set}·{day})", "2 reps/(set·day)"],
    [2, "m{rope}", "2 m rope"],
    [2, "ppm{air}", "2 ppm of air"],
    [2, "%{1RM}", "2% of 1RM"],
    [2, "mi/h", "2 mph"],
    [2, "/s", "2/s"],
    [5, "%/s", "5 %/s"],
    [5, "degC/s", "5 °C/s"],
    [5, "d/s", "5 d/s"],
    [5, "count/s", "5 count/s"],
  ])("reads %s %s as %s", (value, unit, text) => {
    expect(format(quantity(value, unit))).toBe(text);
    // the second call reads the kept text
    expect(format(quantity(value, unit))).toBe(text);
  });

  it("is for many, unless the caller says one", () => {
    expect([formatUnit("{rep}"), formatUnit("{rep}", true), formatUnit("{rep}", false)]).toEqual(["reps", "reps", "rep"]);
  });

  it("leads with the symbol of a currency only for a price", () => {
    expect(format(quantity(12.5, "USD/kWh"))).toBe("$12.50/kWh");
    expect(format(quantity(12.5, "CHF/h"))).toBe("12.50 CHF/h");
    expect(format(quantity(1234.6, "JPY"))).toBe("¥1,235");
    expect(format(quantity(12.5, "USD·s"))).toBe("12.5 $·s");
    expect(format(quantity(12.5, "s·USD"))).toBe("12.5 s·$");
    expect(format(quantity(12.5, "USD^2/s"))).toBe("12.5 $^2/s");
    expect(format(quantity(12.5, "USD{x}"))).toBe("$12.50 x");
    expect(format(quantity(5, "/(s·USD)"))).toBe("5/(s·$)");
  });

  it("names no unit for a ratio with no limit", () => {
    expect(format(unbounded("ratio"))).toBe("∞");
    expect(format(unbounded("s"))).toBe("∞ s");
  });
});

describe("a scale", () => {
  it("names a count in a compound as a word", () => {
    const reps = { steps: [], compound: { units: ["{rep}"] } };
    expect(formatOnScale(quantity(1, "{rep}"), reps)).toBe("1 rep");
    expect(formatOnScale(quantity(2, "{rep}"), reps)).toBe("2 reps");
  });

  it("shows a temperature with its offset", () => {
    expect(formatOnScale(quantity(20, "degC"), { steps: [{ unit: "K" }] })).toBe("293.15 K");
  });

  it("shows a compound whose units do not divide each other", () => {
    // a month is 30.436875 days
    expect(formatOnScale(quantity(65, "d"), { steps: [], compound: { units: ["mo", "d"] } })).toBe("2 months 4 days");
  });

  it("refuses an amount or a table that it cannot show", () => {
    expect(refusal(() => formatOnScale(quantity(1, "s"), { steps: [] }))).toBe("RangeError: a scale needs a step or a compound");
    expect(refusal(() => formatOnScale(quantity(1, "s"), { steps: [], compound: { units: [] } }))).toBe(
      "RangeError: a compound of a scale needs one unit or more",
    );
    expect(refusal(() => formatOnScale({ value: Number.POSITIVE_INFINITY, unit: "B" }, BYTES_1024))).toBe("RangeError: not a finite amount: Infinity B");
    expect(refusal(() => formatOnScale(quantity(1, "kg"), BYTES_1024))).toBe(
      "UnitError: cannot show kg on a scale with B: kg measures mass and B measures data",
    );
  });
});

describe("the normal unit", () => {
  it.each([
    ["{b}·{a}", "{a}·{b}"],
    ["{a}·{b}", "{a}·{b}"],
    ["{a}·%{b}", "ratio{b}·{a}"],
    ["%{x}^2", "ratio{x}^2"],
    ["{x of y}", "{x of y}"],
    ["m/({b}·{a})", "m/({a}·{b})"],
    ["Sv/sr", "Sv/sr"],
  ])("of %s is %s", (unit, normal) => {
    expect(normalUnit(unit)).toBe(normal);
    expect(isDimension(normal)).toBe(true);
  });

  it("needs a unit of the package for each name that stays apart", () => {
    const own = unitSystem([atom("Q", "own", {}, ONE, { apart: "own name" })]);
    expect(own.parseUnit("Q").apart).toEqual({ "own name": 1 });
    expect(refusal(() => normalUnit("dB"))).toBe("UnitError: dB is a level, and a level has no exact amount");
  });

  it.each(["x{a}", "{a}x", "{a }", "s/", "(s)", "/(s", "/s)", "s/m/g", "s/x", "x·s"])("is not %s", (text) => {
    expect(isDimension(text)).toBe(false);
  });

  it("has a value in lowest terms, with a divisor above 0", () => {
    expect(isLowest({ n: 1n, d: 2n })).toBe(true);
    for (const value of [{ n: 2n, d: 4n }, { n: 1n, d: 0n }, { n: 1n, d: -1n }]) expect(isLowest(value)).toBe(false);
  });
});

describe("the words of a schema", () => {
  const issues = (schema: z.ZodType, value: unknown): unknown => schema.safeParse(value).error?.issues.map(({ code, message }) => [code, message]);

  it("tell why it refuses a unit", () => {
    expect(issues(unitSchema(), "furlong")).toEqual([["custom", "unknown unit furlong"]]);
    expect(issues(unitSchema(), "hr")).toEqual([["custom", "hr is not a canonical unit; write h"]]);
    expect(issues(unitSchema(["mass", "time"]), "m")).toEqual([["custom", "m has the kind length, and this field takes the kind mass or time"]]);
  });

  it("name the kinds in the record of the schema", () => {
    expect(unitSchema().meta()).toMatchObject({ unit: "any" });
    expect(unitSchema(["mass", "time"]).meta()).toMatchObject({ unit: "mass|time" });
    expect(quantitySchema().meta()).toEqual({ quantity: "any" });
    expect(quantitySchema("mass").meta()).toEqual({ quantity: "mass" });
    expect(extentSchema("time").meta()).toEqual({ quantity: "time", unbounded: true });
  });

  it("stay the words of a quantity in each wrapper", () => {
    const mass = quantitySchema("mass");
    const some = quantity(1, "kg");
    for (const schema of [mass, extentSchema("time"), mass.optional(), mass.nullable(), mass.default(some), mass.readonly(), mass.optional().nonoptional()]) {
      expect(isQuantitySchema(schema)).toBe(true);
    }
    for (const schema of [unitSchema(), mass.array()]) expect(isQuantitySchema(schema)).toBe(false);
  });

  it("are errors of the package for a unit", () => {
    expect(() => canonicalUnit("furlong")).toThrow(UnitError);
  });
});
