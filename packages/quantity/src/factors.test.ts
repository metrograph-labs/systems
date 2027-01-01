import { div, fromDecimal, mul, pow, rational, toString as text } from "@mark1russell7/rational";
import type { Rational } from "@mark1russell7/rational";
import { describe, expect, it } from "vitest";
import { ATOMS } from "./index.ts";
import type { Atom, Vector } from "./index.ts";
import { TIME_UNITS } from "./time.ts";

/** The dimension of each unit that a source gives its factor in. This list does not use a table of the package. */
const IN: Readonly<Record<string, Vector>> = {
  "1": {},
  s: { time: 1 },
  Hz: { time: -1 },
  m: { length: 1 },
  "m^2": { length: 2 },
  "m^3": { length: 3 },
  kg: { mass: 1 },
  K: { temperature: 1 },
  bit: { data: 1 },
  J: { mass: 1, length: 2, time: -2 },
  W: { mass: 1, length: 2, time: -3 },
  Pa: { mass: 1, length: -1, time: -2 },
  T: { mass: 1, time: -2, current: -1 },
  "J/kg": { length: 2, time: -2 },
  A: { current: 1 },
  C: { current: 1, time: 1 },
  V: { mass: 1, length: 2, time: -3, current: -1 },
  ohm: { mass: 1, length: 2, time: -3, current: -2 },
  money: { money: 1 },
};

/**
 * One row for each atom: its symbol, its factor and the unit of the factor. Each factor is a literal from the source of
 * its group, and no code of the package computes it. A fraction has the form `5/9`.
 */
type Row = readonly [symbol: string, factor: string, unit: string];

const ROWS: Readonly<Record<string, readonly Row[]>> = {
  "SI Brochure, 9th edition, Table 7 (the prefixes)": [
    ["ns", "0.000000001", "s"],
    ["us", "0.000001", "s"],
    ["ms", "0.001", "s"],
    ["mHz", "0.001", "Hz"],
    ["kHz", "1000", "Hz"],
    ["MHz", "1000000", "Hz"],
    ["GHz", "1000000000", "Hz"],
    ["THz", "1000000000000", "Hz"],
    ["nm", "0.000000001", "m"],
    ["um", "0.000001", "m"],
    ["mm", "0.001", "m"],
    ["cm", "0.01", "m"],
    ["km", "1000", "m"],
    ["mL", "0.000001", "m^3"],
    ["uL", "0.000000001", "m^3"],
    ["ug", "0.000000001", "kg"],
    ["mg", "0.000001", "kg"],
    ["g", "0.001", "kg"],
    ["kbit", "1000", "bit"],
    ["Mbit", "1000000", "bit"],
    ["Gbit", "1000000000", "bit"],
    ["Tbit", "1000000000000", "bit"],
    ["kJ", "1000", "J"],
    ["MJ", "1000000", "J"],
    ["MWh", "3600000000", "J"],
    ["GWh", "3600000000000", "J"],
    ["TWh", "3600000000000000", "J"],
    ["nW", "0.000000001", "W"],
    ["uW", "0.000001", "W"],
    ["mW", "0.001", "W"],
    ["kW", "1000", "W"],
    ["MW", "1000000", "W"],
    ["GW", "1000000000", "W"],
    ["TW", "1000000000000", "W"],
    ["hPa", "100", "Pa"],
    ["kPa", "1000", "Pa"],
    ["MPa", "1000000", "Pa"],
    ["nT", "0.000000001", "T"],
    ["uT", "0.000001", "T"],
    ["mT", "0.001", "T"],
    ["mSv", "0.001", "J/kg"],
    ["uSv", "0.000001", "J/kg"],
    ["nSv", "0.000000001", "J/kg"],
    ["mA", "0.001", "A"],
    ["uA", "0.000001", "A"],
    ["mAh", "3.6", "C"],
    ["mV", "0.001", "V"],
    ["uV", "0.000001", "V"],
    ["kV", "1000", "V"],
    ["MT", "1000000", "1"],
    ["GT", "1000000000", "1"],
  ],
  "SI Brochure, 9th edition, Tables 2 and 4 (the base units, and the units with a name)": [
    ["s", "1", "s"],
    ["m", "1", "m"],
    ["kg", "1", "kg"],
    ["K", "1", "K"],
    ["A", "1", "A"],
    ["Hz", "1", "Hz"],
    ["J", "1", "J"],
    ["W", "1", "W"],
    ["Pa", "1", "Pa"],
    ["V", "1", "V"],
    ["T", "1", "T"],
    ["ohm", "1", "ohm"],
    ["Gy", "1", "J/kg"],
    ["Sv", "1", "J/kg"],
    ["Bq", "1", "Hz"],
    ["sr", "1", "1"],
    ["degC", "1", "K"],
  ],
  "SI Brochure, 9th edition, Table 8 (the units with the SI), and its section 5.4.7 (the percent)": [
    ["min", "60", "s"],
    ["h", "3600", "s"],
    ["d", "86400", "s"],
    ["ha", "10000", "m^2"],
    ["L", "0.001", "m^3"],
    ["%", "0.01", "1"],
    ["ppm", "0.000001", "1"],
    ["ppb", "0.000000001", "1"],
  ],
  "NIST SP 811 (2008), Appendix B.8": [
    ["in", "0.0254", "m"],
    ["ft", "0.3048", "m"],
    ["yd", "0.9144", "m"],
    ["mi", "1609.344", "m"],
    ["oz", "0.028349523125", "kg"],
    ["lb", "0.45359237", "kg"],
    ["degF", "5/9", "K"],
    ["cal", "4.184", "J"],
    ["kcal", "4184", "J"],
    ["BTU", "1055.05585262", "J"],
    ["Wh", "3600", "J"],
    ["kWh", "3600000", "J"],
    ["Ah", "3600", "C"],
  ],
  // The appendix B.8 of SP 811 rounds these to seven digits. Handbook 44 has the exact relations: 100 pounds for the
  // hundredweight, 43560 square feet of 0.3048 m for the acre, and 231 cubic inches for the gallon.
  "NIST Handbook 44, Appendix C": [
    ["cwt", "45.359237", "kg"],
    ["acre", "4046.8564224", "m^2"],
    ["gal", "0.003785411784", "m^3"],
    ["qt", "0.000946352946", "m^3"],
    ["pt", "0.000473176473", "m^3"],
    ["cup", "0.0002365882365", "m^3"],
    ["fl oz", "0.0000295735295625", "m^3"],
    ["tbsp", "0.00001478676478125", "m^3"],
    ["tsp", "0.00000492892159375", "m^3"],
  ],
  "IEC 80000-13 (the byte of 8 bits, and the binary prefixes)": [
    ["bit", "1", "bit"],
    ["B", "8", "bit"],
    ["kB", "8000", "bit"],
    ["MB", "8000000", "bit"],
    ["GB", "8000000000", "bit"],
    ["TB", "8000000000000", "bit"],
    ["PB", "8000000000000000", "bit"],
    ["KiB", "8192", "bit"],
    ["MiB", "8388608", "bit"],
    ["GiB", "8589934592", "bit"],
    ["TiB", "8796093022208", "bit"],
    ["PiB", "9007199254740992", "bit"],
  ],
  "the Gregorian calendar: 7 days in a week, and 146097 days in 400 years of 12 months": [
    ["wk", "604800", "s"],
    ["mo", "2629746", "s"],
    ["yr", "31556952", "s"],
  ],
  "the definition of the unit in the package: a count, a ratio, a level, a rate of counts, and a base with no fixed size": [
    ["count", "1", "1"],
    ["ratio", "1", "1"],
    ["dB", "1", "1"],
    ["dBA", "1", "1"],
    ["transfer", "1", "1"],
    ["bpm", "1/60", "Hz"],
    // R. A. Howard, 1980: a chance of one in a million
    ["micromort", "0.000001", "1"],
    // the factor of one jiffy at 1 HZ
    ["jiffy", "1", "s"],
    ["USD", "1", "money"],
    ["EUR", "1", "money"],
    ["GBP", "1", "money"],
    ["CHF", "1", "money"],
    ["SEK", "1", "money"],
    ["JPY", "1", "money"],
  ],
};

const rows: readonly (readonly [...Row, string])[] = Object.entries(ROWS).flatMap(([source, group]) =>
  group.map((row): readonly [...Row, string] => [...row, source]),
);

const literal = (fraction: string): Rational => {
  const [top = "", bottom = "1"] = fraction.split("/");
  return div(fromDecimal(top), fromDecimal(bottom));
};

/** The base of mass is the gram in the package and the kilogram in the sources. */
const inGrams = (factor: Rational, vector: Vector): Rational => mul(factor, pow(rational(1000n), vector.mass ?? 0));

const atomOf = (atoms: readonly Atom[], symbol: string): Atom | undefined => atoms.find((atom) => atom.symbol === symbol);

describe("the factor of each unit", () => {
  it("has one row in the table of the sources, and each row has its unit", () => {
    expect(rows.map(([symbol]) => symbol).sort()).toEqual(ATOMS.map((atom) => atom.symbol).sort());
  });

  it.each(rows)("%s is %s %s (%s)", (symbol, factor, unit) => {
    const vector = IN[unit] as Vector;
    const atom = atomOf(ATOMS, symbol);
    expect(atom?.vector).toEqual(vector);
    expect(text(atom?.factor as Rational)).toBe(text(inGrams(literal(factor), vector)));
  });

  it("is the same in the table of the entry ./time", () => {
    for (const atom of TIME_UNITS.atoms) expect(atom, atom.symbol).toBe(atomOf(ATOMS, atom.symbol));
  });

  // SI Brochure, 5.4.3 for the Celsius scale. NIST SP 811, B.8 for the Fahrenheit scale: T/K = (t/°F + 459.67)/1.8.
  it("has an offset for the Celsius and the Fahrenheit scales only", () => {
    const offsets = ATOMS.filter((atom) => atom.offset !== undefined).map((atom) => [atom.symbol, text(atom.offset as Rational)]);
    expect(offsets).toEqual([
      ["degC", text(literal("273.15"))],
      ["degF", text(literal("459.67"))],
    ]);
  });
});
