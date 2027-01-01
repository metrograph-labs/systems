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
  ["ns", "nanosecond", "nsec | nanosecond | nanosec | nanosecs | nanoseconds", {}],
  ["us", "microsecond", "µs | μs | usec | microsecond | microsec | microsecs | microseconds", { display: "µs" }],
  ["ms", "millisecond", "msec | millisecond | millisec | millisecs | milliseconds", {}],
  ["s", "second", "sec | secs | second | seconds", {}],
  ["min", "minute", "mins | minute | minutes", {}],
  ["h", "hour", "hr | hrs | hour | hours", {}],
  ["d", "day", "day | days", {}],
  ["wk", "week", "week | weeks", {}],
  ["mo", "month", "month | months", {}],
  ["yr", "year", "year | years", {}],
  ["jiffy", "jiffy", "jiffies", { param: "hz" }],
  ["nm", "nanometre", "nanometre | nanometer | nanometers | nanometres", {}],
  ["um", "micrometre", "µm | μm | micrometre | micrometer | micrometers | micrometres", { display: "µm" }],
  ["mm", "millimetre", "millimetre | millimeter | millimeters | millimetres", {}],
  ["cm", "centimetre", "centimetre | centimeter | centimeters | centimetres", {}],
  ["m", "metre", "meter | meters | metre | metres", {}],
  ["km", "kilometre", "kilometre | kilometer | kilometers | kilometres", {}],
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
  ["cwt", "hundredweight (US)", "hundredweight | hundredweights | hundredweight (US) | [scwt_av]", {}],
  ["acre", "acre", "acres | ac", {}],
  ["ha", "hectare", "hectare | hectares | har", {}],
  ["uL", "microlitre", "µL | μL | ul | microlitre | microliter | microliters | microlitres", { display: "µL" }],
  ["mL", "millilitre", "ml | millilitre | milliliter | milliliters | millilitres", {}],
  ["L", "litre", "l | liter | liters | litre | litres", {}],
  ["tsp", "teaspoon", "teaspoon | teaspoons | [tsp_us]", {}],
  ["tbsp", "tablespoon", "Tbsp | Tbs | tbs | tablespoon | tablespoons | [tbs_us]", {}],
  ["fl oz", "fluid ounce", "floz | fl. oz | fl. oz. | fluid ounce | fluid ounces | [foz_us]", {}],
  ["cup", "cup", "cups | [cup_us]", {}],
  ["pt", "pint", "pint | pints | [pt_us]", {}],
  ["qt", "quart", "quart | quarts | [qt_us]", {}],
  ["gal", "gallon", "gallon | gallons | [gal_us]", {}],
  ["K", "kelvin", "kelvin", {}],
  ["degC", "degree Celsius", "°C | celsius | degree Celsius | degrees Celsius | Cel", { display: "°C" }],
  ["degF", "degree Fahrenheit", "°F | fahrenheit | degree Fahrenheit | degrees Fahrenheit | [degF]", { display: "°F" }],
  ["bit", "bit", "bits", {}],
  ["kbit", "kilobit", "kb | Kbit | kilobit | kilobits", {}],
  ["Mbit", "megabit", "Mb | megabit | megabits", {}],
  ["Gbit", "gigabit", "Gb | gigabit | gigabits", {}],
  ["Tbit", "terabit", "Tb | terabit | terabits", {}],
  ["B", "byte", "byte | bytes | By", {}],
  ["kB", "kilobyte", "KB | kBy | kilobyte | kilobytes", {}],
  ["MB", "megabyte", "MBy | megabyte | megabytes", {}],
  ["GB", "gigabyte", "GBy | gigabyte | gigabytes", {}],
  ["TB", "terabyte", "TBy | terabyte | terabytes", {}],
  ["PB", "petabyte", "PBy | petabyte | petabytes", {}],
  ["KiB", "kibibyte", "KiBy | kibibyte | kibibytes", {}],
  ["MiB", "mebibyte", "MiBy | mebibyte | mebibytes", {}],
  ["GiB", "gibibyte", "GiBy | gibibyte | gibibytes", {}],
  ["TiB", "tebibyte", "TiBy | tebibyte | tebibytes", {}],
  ["PiB", "pebibyte", "PiBy | pebibyte | pebibytes", {}],
  ["mHz", "millihertz", "millihertz", {}],
  ["Hz", "hertz", "hertz", {}],
  ["kHz", "kilohertz", "kilohertz", {}],
  ["MHz", "megahertz", "megahertz", {}],
  ["GHz", "gigahertz", "gigahertz", {}],
  ["THz", "terahertz", "terahertz", {}],
  ["bpm", "beats per minute", "beats per minute", { counts: "beat" }],
  ["transfer", "transfer", "transfers", { counts: "transfer" }],
  ["MT", "megatransfer", "megatransfer | megatransfers", { counts: "transfer" }],
  ["GT", "gigatransfer", "gigatransfer | gigatransfers", { counts: "transfer" }],
  ["micromort", "micromort", "micromorts", { counts: "death" }],
  ["J", "joule", "joule | joules", {}],
  ["kJ", "kilojoule", "kilojoule | kilojoules", {}],
  ["MJ", "megajoule", "megajoule | megajoules", {}],
  ["cal", "calorie", "", {}],
  ["kcal", "kilocalorie", "Cal | kilocalorie | kilocalories", {}],
  ["BTU", "British thermal unit (IT)", "Btu | British thermal unit (IT) | [Btu_IT]", {}],
  ["Wh", "watt-hour", "watt-hour | watt-hours", {}],
  ["kWh", "kilowatt-hour", "kilowatt-hour | kilowatt-hours", {}],
  ["MWh", "megawatt-hour", "megawatt-hour | megawatt-hours", {}],
  ["GWh", "gigawatt-hour", "gigawatt-hour | gigawatt-hours", {}],
  ["TWh", "terawatt-hour", "terawatt-hour | terawatt-hours", {}],
  ["nW", "nanowatt", "nanowatt | nanowatts", {}],
  ["uW", "microwatt", "µW | μW | microwatt | microwatts", { display: "µW" }],
  ["mW", "milliwatt", "milliwatt | milliwatts", {}],
  ["W", "watt", "watt | watts", {}],
  ["kW", "kilowatt", "kilowatt | kilowatts", {}],
  ["MW", "megawatt", "megawatt | megawatts", {}],
  ["GW", "gigawatt", "gigawatt | gigawatts", {}],
  ["TW", "terawatt", "terawatt | terawatts", {}],
  ["Pa", "pascal", "pascal | pascals", {}],
  ["hPa", "hectopascal", "hectopascal | hectopascals", {}],
  ["kPa", "kilopascal", "kilopascal | kilopascals", {}],
  ["MPa", "megapascal", "megapascal | megapascals", {}],
  ["nT", "nanotesla", "nanotesla | nanoteslas", {}],
  ["uT", "microtesla", "µT | μT | microtesla | microteslas", { display: "µT" }],
  ["mT", "millitesla", "millitesla | milliteslas", {}],
  ["T", "tesla", "tesla | teslas", {}],
  ["Gy", "gray", "gray", {}],
  ["Sv", "sievert", "sievert | sieverts", { apart: "weighted dose" }],
  ["mSv", "millisievert", "millisievert | millisieverts", { apart: "weighted dose" }],
  ["uSv", "microsievert", "µSv | μSv | microsievert | microsieverts", { apart: "weighted dose", display: "µSv" }],
  ["nSv", "nanosievert", "nanosievert | nanosieverts", { apart: "weighted dose" }],
  ["Bq", "becquerel", "becquerel | becquerels", { counts: "decay" }],
  ["sr", "steradian", "steradian | steradians", { apart: "steradian" }],
  ["A", "ampere", "amp | amps | ampere | amperes", {}],
  ["mA", "milliampere", "milliampere | milliamp | milliamps | milliamperes", {}],
  ["uA", "microampere", "µA | μA | microampere | microamp | microamps | microamperes", { display: "µA" }],
  ["V", "volt", "volt | volts", {}],
  ["uV", "microvolt", "µV | μV | microvolt | microvolts", { display: "µV" }],
  ["mV", "millivolt", "millivolt | millivolts", {}],
  ["kV", "kilovolt", "kilovolt | kilovolts", {}],
  ["Ah", "ampere-hour", "ampere-hour | ampere-hours", {}],
  ["mAh", "milliampere-hour", "milliampere-hour | milliampere-hours", {}],
  ["ohm", "ohm", "Ω | ohms", { display: "Ω" }],
  ["USD", "US dollar", "$ | usd | dollar | dollars | US dollar | US dollars", { display: "$", decimals: 2, apart: "US dollar" }],
  ["EUR", "euro", "€ | eur | euro | euros", { display: "€", decimals: 2, apart: "euro" }],
  ["GBP", "pound sterling", "£ | gbp | pound sterling", { display: "£", decimals: 2, apart: "pound sterling" }],
  ["CHF", "Swiss franc", "chf | Swiss franc | Swiss francs", { decimals: 2, apart: "Swiss franc" }],
  ["SEK", "Swedish krona", "sek | Swedish krona | Swedish kronor", { decimals: 2, apart: "Swedish krona" }],
  ["JPY", "yen", "¥ | jpy | yen", { display: "¥", decimals: 0, apart: "yen" }],
  ["count", "count", "", {}],
  ["ratio", "ratio", "", { share: true }],
  ["%", "percent", "percent | pct", { share: true }],
  ["ppm", "part per million", "part per million | parts per million", { share: true }],
  ["ppb", "part per billion", "part per billion | parts per billion", { share: true }],
  ["dBA", "A-weighted decibel", "dBASPL | A-weighted decibel", { log: true }],
  ["dB", "decibel", "decibel | decibels", { log: true }],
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
      "beats/min": "bpm",
      "dB(A)": "dBA",
      mph: "mi/h",
      kph: "km/h",
      Mbps: "Mbit/s",
      Gbps: "Gbit/s",
      kbps: "kbit/s",
    });
    for (const [spelling, symbol] of Object.entries(SPELLINGS)) expect(canonicalUnit(spelling), spelling).toBe(symbol);
  });
});
