import { describe, expect, it } from "vitest";
import type { Atom } from "./units.ts";
import { ATOMS, SPELLINGS } from "./units.ts";
import { canonicalUnit } from "./index.ts";

/** The marks of a unit that are not its name, its spellings, its dimension or its size. */
type Marks = Omit<Atom, "symbol" | "name" | "vector" | "factor" | "offset" | "aliases">;

/**
 * Each unit with its name, its other spellings (with " | " between them) and its marks. A document and a caller use these texts, thus the
 * loss of one breaks them. The sizes of the units are in `factors.test.ts`.
 */
const ROWS: ReadonlyArray<readonly [symbol: string, name: string, aliases: string, marks: Marks]> = [
  ["ns", "nanosecond", "nsec | nanoseconds", {}],
  ["us", "microsecond", "µs | μs | usec | microseconds", { display: "µs" }],
  ["ms", "millisecond", "msec | milliseconds", {}],
  ["s", "second", "sec | secs | second | seconds", {}],
  ["min", "minute", "mins | minute | minutes", {}],
  ["h", "hour", "hr | hrs | hour | hours", {}],
  ["d", "day", "day | days", {}],
  ["wk", "week", "week | weeks", {}],
  ["mo", "month", "month | months", {}],
  ["yr", "year", "year | years", {}],
  ["jiffy", "jiffy", "jiffies", { param: "hz" }],
  ["mm", "millimetre", "millimeter | millimeters", {}],
  ["cm", "centimetre", "centimeter | centimeters", {}],
  ["m", "metre", "meter | meters | metre | metres", {}],
  ["km", "kilometre", "kilometer | kilometers", {}],
  ["in", "inch", "inch | inches | [in_i]", {}],
  ["ft", "foot", "foot | feet | [ft_i]", {}],
  ["yd", "yard", "yard | yards | [yd_i]", {}],
  ["mi", "mile", "mile | miles | [mi_i]", {}],
  ["ug", "microgram", "µg | μg | mcg | microgram | micrograms", { display: "µg" }],
  ["mg", "milligram", "milligram | milligrams", {}],
  ["g", "gram", "gram | grams", {}],
  ["kg", "kilogram", "kgs | kilogram | kilograms", {}],
  ["oz", "ounce", "ounce | ounces | [oz_av]", {}],
  ["lb", "pound", "lbs | pound | pounds | [lb_av]", {}],
  ["cwt", "hundredweight (US)", "hundredweight | hundredweights | [scwt_av]", {}],
  ["acre", "acre", "acres | ac", {}],
  ["ha", "hectare", "hectare | hectares | har", {}],
  ["mL", "millilitre", "ml | milliliter | milliliters", {}],
  ["L", "litre", "l | liter | liters | litre | litres", {}],
  ["tsp", "teaspoon", "teaspoon | teaspoons | [tsp_us]", {}],
  ["tbsp", "tablespoon", "Tbsp | Tbs | tbs | tablespoon | tablespoons | [tbs_us]", {}],
  ["fl oz", "fluid ounce", "floz | fl. oz | fl. oz. | fluid ounce | fluid ounces | [foz_us]", {}],
  ["cup", "cup", "cups | [cup_us]", {}],
  ["pt", "pint", "pint | pints | [pt_us]", {}],
  ["qt", "quart", "quart | quarts | [qt_us]", {}],
  ["gal", "gallon", "gallon | gallons | [gal_us]", {}],
  ["K", "kelvin", "kelvin", {}],
  ["degC", "degree Celsius", "°C | celsius | Cel", { display: "°C" }],
  ["degF", "degree Fahrenheit", "°F | fahrenheit | [degF]", { display: "°F" }],
  ["bit", "bit", "bits", {}],
  ["kbit", "kilobit", "kb | Kbit", {}],
  ["Mbit", "megabit", "Mb", {}],
  ["Gbit", "gigabit", "Gb", {}],
  ["Tbit", "terabit", "Tb", {}],
  ["B", "byte", "byte | bytes", {}],
  ["kB", "kilobyte", "KB", {}],
  ["MB", "megabyte", "", {}],
  ["GB", "gigabyte", "", {}],
  ["TB", "terabyte", "", {}],
  ["KiB", "kibibyte", "", {}],
  ["MiB", "mebibyte", "", {}],
  ["GiB", "gibibyte", "", {}],
  ["TiB", "tebibyte", "", {}],
  ["mHz", "millihertz", "", {}],
  ["Hz", "hertz", "hertz", {}],
  ["kHz", "kilohertz", "", {}],
  ["MHz", "megahertz", "", {}],
  ["GHz", "gigahertz", "", {}],
  ["bpm", "beats per minute", "", { counts: "beat" }],
  ["transfer", "transfer", "transfers", { counts: "transfer" }],
  ["MT", "megatransfer", "", { counts: "transfer" }],
  ["GT", "gigatransfer", "", { counts: "transfer" }],
  ["micromort", "micromort", "micromorts", { counts: "death" }],
  ["J", "joule", "joule | joules", {}],
  ["kJ", "kilojoule", "", {}],
  ["MJ", "megajoule", "", {}],
  ["cal", "calorie", "", {}],
  ["kcal", "kilocalorie", "Cal | kilocalorie | kilocalories", {}],
  ["BTU", "British thermal unit (IT)", "Btu | [Btu_IT]", {}],
  ["Wh", "watt-hour", "", {}],
  ["kWh", "kilowatt-hour", "", {}],
  ["MWh", "megawatt-hour", "", {}],
  ["GWh", "gigawatt-hour", "", {}],
  ["nW", "nanowatt", "", {}],
  ["W", "watt", "watt | watts", {}],
  ["kW", "kilowatt", "", {}],
  ["MW", "megawatt", "", {}],
  ["GW", "gigawatt", "", {}],
  ["Pa", "pascal", "pascal | pascals", {}],
  ["hPa", "hectopascal", "", {}],
  ["nT", "nanotesla", "", {}],
  ["Gy", "gray", "gray", {}],
  ["Sv", "sievert", "sievert | sieverts", { apart: "weighted dose" }],
  ["mSv", "millisievert", "", { apart: "weighted dose" }],
  ["uSv", "microsievert", "µSv | μSv", { apart: "weighted dose", display: "µSv" }],
  ["nSv", "nanosievert", "", { apart: "weighted dose" }],
  ["Bq", "becquerel", "becquerel | becquerels", { counts: "decay" }],
  ["sr", "steradian", "steradian | steradians", { percent: true, apart: "steradian" }],
  ["A", "ampere", "amp | amps | ampere | amperes", {}],
  ["mA", "milliampere", "milliampere | milliamperes", {}],
  ["V", "volt", "volt | volts", {}],
  ["mV", "millivolt", "", {}],
  ["kV", "kilovolt", "", {}],
  ["Ah", "ampere-hour", "ampere-hour | ampere-hours", {}],
  ["mAh", "milliampere-hour", "", {}],
  ["ohm", "ohm", "Ω | ohms", { display: "Ω" }],
  ["USD", "US dollar", "$ | usd | dollar | dollars", { display: "$", decimals: 2, apart: "US dollar" }],
  ["EUR", "euro", "€ | eur | euro | euros", { display: "€", decimals: 2, apart: "euro" }],
  ["GBP", "pound sterling", "£ | gbp", { display: "£", decimals: 2, apart: "pound sterling" }],
  ["CHF", "Swiss franc", "chf", { decimals: 2, apart: "Swiss franc" }],
  ["SEK", "Swedish krona", "sek", { decimals: 2, apart: "Swedish krona" }],
  ["JPY", "yen", "¥ | jpy | yen", { display: "¥", decimals: 0, apart: "yen" }],
  ["count", "count", "", {}],
  ["ratio", "ratio", "", { percent: true }],
  ["%", "percent", "percent | pct", { percent: true }],
  ["ppm", "part per million", "", { percent: true }],
  ["ppb", "part per billion", "", { percent: true }],
  ["dBA", "A-weighted decibel", "dBASPL", { log: true }],
  ["dB", "decibel", "", { log: true }],
];

describe("the table of the spellings", () => {
  it("has each unit one time, in the order of the package", () => {
    expect(ROWS.map(([symbol]) => symbol)).toEqual(ATOMS.map((atom) => atom.symbol));
  });

  it.each(ROWS)("holds %s, the %s", (symbol, name, aliases, marks) => {
    const atom = ATOMS.find((one) => one.symbol === symbol);
    const { vector, factor, offset, aliases: spellings = [], ...rest } = atom as Atom;
    expect(rest).toEqual({ symbol, name, ...marks });
    expect(spellings.join(" | ")).toBe(aliases);
    for (const spelling of [symbol, ...spellings]) expect(canonicalUnit(spelling), spelling).toBe(symbol);
  });

  it("holds the whole spellings of other systems", () => {
    expect(SPELLINGS).toEqual({
      "1": "ratio",
      "kcal/hr·kg": "kcal/(h·kg)",
      "beats/min": "bpm",
      "dB(A)": "dBA",
      mph: "mi/h",
      kph: "km/h",
      "km/hr": "km/h",
      Mbps: "Mbit/s",
      Gbps: "Gbit/s",
      kbps: "kbit/s",
    });
    for (const [spelling, symbol] of Object.entries(SPELLINGS)) expect(canonicalUnit(spelling), spelling).toBe(symbol);
  });
});
