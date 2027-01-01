import { describe, expect, it } from "vitest";
import { UNITS, UnitError, canonicalUnit, convert, convertible, isCanonicalUnit, kindOf, parseUnit, quantity, tryParseUnit, unitErrorCode, unitKey, whyNotConvertible } from "./index.ts";
import { unitSystem } from "./system.ts";
import { MAX_CACHED, MAX_UNIT_TEXT, keep, shownText } from "./unit-text.ts";

/** This function gives the error that a call throws. */
const thrown = (call: () => unknown): unknown => {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error("the call gave a result");
};

describe("a text that is no unit", () => {
  it.each(["m^0", "kg·s^0", "m/s^0", "{rep}^0", "m^-0"])("has an exponent of 0: %s", (text) => {
    expect(tryParseUnit(text)).toBeUndefined();
  });

  it.each(["m 2", "m2 3", "h 5", "s -1", "m ^", "m^ 2", "m^1.5"])("has a number that is no exponent: %s", (text) => {
    expect(tryParseUnit(text)).toBeUndefined();
  });

  it("is refused by its length, before the parser reads it", () => {
    const text = `${"m·".repeat(MAX_UNIT_TEXT)}m`;
    expect(() => parseUnit(text)).toThrow(/it has 513 characters, and the limit is 256/);
  });

  it("does not fill a message, and does not write a second line", () => {
    const { message } = thrown(() => parseUnit(`zz\n[error] false line\u2028${"x".repeat(200)}`)) as Error;
    expect(message).toMatch(/^unknown unit zz\\u000a\[error\] false line\\u2028x+…$/);
    expect(message.length).toBeLessThan(100);
  });

  it("shows each control character as an escape", () => {
    expect(shownText("a\u0000b\u202ec\u{e0001}")).toBe("a\\u0000b\\u202ec\\udb40\\udc01");
    expect(shownText("µg/m^3")).toBe("µg/m^3");
  });
});

describe("the spellings of UCUM", () => {
  it.each([
    ["m2", "m^2"],
    ["m.s-2", "m·s^-2"],
    ["/min", "/min"],
    ["kW.h", "kW·h"],
    ["By", "B"],
    ["KiBy", "KiB"],
    ["MBy", "MB"],
    ["hL", undefined],
    ["GHz", "GHz"],
    ["mmol", undefined],
  ])("%s", (text, unit) => {
    const found = tryParseUnit(text)?.symbol;
    expect(found === undefined ? undefined : unitKey(found)).toBe(unit === undefined ? undefined : unitKey(unit));
  });

  it("differ after the slash: all that follows it divides", () => {
    // UCUM reads kcal/h.kg as (kcal/h)·kg
    expect(canonicalUnit("kcal/h.kg")).toBe("kcal/(h·kg)");
    expect(canonicalUnit("kcal/h/kg")).toBe("kcal/(h·kg)");
  });
});

describe("the key of a unit", () => {
  it("is one for each order of the factors", () => {
    expect(canonicalUnit("kW·h")).not.toBe(canonicalUnit("h·kW"));
    expect(unitKey("kW·h")).toBe(unitKey("h·kW"));
    expect(unitKey("m·m")).toBe(unitKey("m^2"));
    expect(unitKey("J/(kg·K)")).toBe(unitKey("J/(K·kg)"));
  });

  it("is different for two units that are not the same", () => {
    const units = ["J", "W·s", "s/{request}", "s", "%", "%{1RM}", "{of}", "ratio", "count", "degC", "degC·s/s", "K"];
    expect(new Set(units.map(unitKey)).size).toBe(units.length);
  });

  it("names a unit with the same factor", () => {
    for (const unit of ["kW·h", "USD/({person}·mo)", "nW/(cm^2·sr)", "s·s/m"]) {
      expect(convert({ value: 3, unit: canonicalUnit(unit) }, unitKey(unit)).value).toBe(3);
    }
  });
});

describe("the names that a unit counts", () => {
  it("keep a transfer rate that says what it transfers", () => {
    expect(kindOf("GT{read}/s")).toBe("transfer-rate");
    expect(whyNotConvertible("GT{read}/s", "GT/s")).toMatch(/counts transfer and read/);
    expect(convertible("GT{read}/s", "MT{read}/s")).toBe(true);
  });

  it("do not mix with a share of the same thing", () => {
    expect(convertible("{of 1RM}", "%{1RM}")).toBe(false);
    expect(convertible("{1RM}", "%{1RM}")).toBe(false);
    expect(tryParseUnit("{of:1RM}")).toBeUndefined();
  });

  it("keep the offset of a temperature", () => {
    expect(convert(quantity(37, "degC{body}"), "degF{body}").value).toBe(98.6);
  });
});

describe("the kind of a unit with no dimension", () => {
  it.each([
    ["count", "count"],
    ["{rep}", "count"],
    ["{core}·ms/s", "count"],
    ["ratio", "ratio"],
    ["%", "ratio"],
    ["%{1RM}", "ratio"],
    ["ppm", "ratio"],
    ["m/km", "ratio"],
    ["USD/EUR", "derived"],
    ["sr", "derived"],
    ["dB", "level"],
  ])("%s is %s", (unit, kind) => {
    expect(kindOf(unit)).toBe(kind);
  });

  it("does not stop a conversion between two plain numbers", () => {
    // the kind tells how a field is meant. A count and a share are both plain numbers, thus each has a value in the other
    expect(convert(quantity(1, "count"), "%").value).toBe(100);
    expect(convertible("count", "ratio")).toBe(true);
  });
});

describe("the reason that two units do not convert", () => {
  it.each([
    ["kg", "s", "kg measures mass and s measures time"],
    ["s^3", "m", "s^3 has the dimension time^3 and m measures length"],
    ["W/m^2", "count", "count has no dimension"],
    ["{rep}", "count", "{rep} counts rep and count nothing in particular"],
    ["dB", "dBA", "dB and dBA are levels, and a level converts only to itself"],
    ["dB", "ratio", "dB is a level, and a level converts only to itself"],
    ["USD", "EUR", "USD (US dollar) and EUR (euro) stay apart"],
    ["zz", "s", "zz names no unit: unknown unit zz"],
  ])("%s and %s", (from, to, reason) => {
    expect(whyNotConvertible(from, to)).toContain(reason);
  });
});

describe("the code of a refusal", () => {
  it.each<[string, () => unknown]>([
    ["unknown-unit", () => parseUnit("zz")],
    ["not-canonical", () => quantity(1, "hours")],
    ["not-convertible", () => convert(quantity(1, "s"), "m")],
    ["limit", () => parseUnit("m^100")],
    ["level", () => parseUnit("dB/s")],
    ["parameter", () => convert(quantity(1, "jiffy"), "s")],
    ["refused", () => parseUnit("")],
  ])("is %s", (code, call) => {
    const error = thrown(call);
    expect(error).toBeInstanceOf(UnitError);
    expect(unitErrorCode(error)).toBe(code);
  });

  it("reads from the error of a second copy of the package", async () => {
    const path = "./unit-text.ts?second-copy";
    const copy = (await import(path)) as typeof import("./unit-text.ts");
    const error = new copy.UnitError("unknown unit zz", "unknown-unit");
    expect(error).not.toBeInstanceOf(UnitError);
    expect(unitErrorCode(error)).toBe("unknown-unit");
  });

  it("is absent for each other value", () => {
    for (const value of [new Error("x"), new RangeError("x"), { code: "limit" }, null, undefined, "limit"]) expect(unitErrorCode(value)).toBeUndefined();
  });
});

describe("the caches", () => {
  it("become empty when they are full", () => {
    const cache = new Map<number, number>();
    for (let at = 0; at <= MAX_CACHED * 2; at += 1) {
      expect(keep(cache, at, at)).toBe(at);
      expect(cache.size).toBeLessThanOrEqual(MAX_CACHED);
    }
    expect(cache.size).toBe(1);
  });

  it("still give the correct unit after more spellings than they hold", () => {
    const before = parseUnit("s/{request}");
    for (let at = 0; at <= MAX_CACHED; at += 1) parseUnit(`s/{r${at}}`);
    // a new object tells that the first one left the cache
    expect(parseUnit("s/{request}")).not.toBe(before);
    expect(parseUnit("s/{request}")).toEqual(before);
  });

  it("give objects that nobody can change", () => {
    const unit = parseUnit("kcal/(h·kg)");
    for (const part of [unit, unit.components, unit.components[0], unit.vector, unit.factor, unit.counts]) expect(Object.isFrozen(part)).toBe(true);
    expect(() => Object.assign(unit.vector, { mass: 9 })).toThrow(TypeError);
  });
});

describe("the whole spellings of a unit system", () => {
  const atoms = UNITS.atoms;

  it("name a unit of the table", () => {
    expect(() => unitSystem(atoms, { furlongish: "furlong" })).toThrow(/stands for furlong, and that names no unit/);
  });

  it("do not hide a unit that has a meaning without the list", () => {
    expect(() => unitSystem(atoms, { h: "min" })).toThrow(/unit spelling h stands for min, and it names h without the list/);
  });

  it("read as the unit that they stand for", () => {
    expect(unitSystem(atoms, { "widgets per hour": "{widget}/h" }).canonicalUnit("widgets per hour")).toBe("{widget}/h");
  });

  it("are not canonical", () => {
    expect(isCanonicalUnit("dBASPL")).toBe(false);
    expect(canonicalUnit("dBASPL")).toBe("dBA");
  });
});
