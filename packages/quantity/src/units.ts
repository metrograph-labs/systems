import type { Rational } from "@mark1russell7/rational";
import { ONE, div, mul, pow, rational } from "@mark1russell7/rational";
import type { Atom, Vector } from "./dimensions.ts";
import { JOULE, KINDS, atom, decimal as r } from "./dimensions.ts";
import { prefixed } from "./prefixes.ts";
import type { UnitSystem } from "./system.ts";
import { unitSystem } from "./system.ts";
import { DIMENSIONLESS_ATOMS, FREQUENCY_ATOMS, TIME_ATOMS, TIME_SPELLINGS } from "./time-atoms.ts";

export { BASES, KINDS, KIND_NAMES } from "./dimensions.ts";
export type { Atom, Base, Kind, Vector } from "./dimensions.ts";
export { DIMENSIONLESS_ATOMS, FREQUENCY_ATOMS, TIME_ATOMS } from "./time-atoms.ts";

const L: Vector = { length: 1 };
const M: Vector = { mass: 1 };
const D: Vector = { data: 1 };
const V: Vector = { length: 3 };
const E: Vector = KINDS.energy;
const P: Vector = KINDS.power;
const I: Vector = KINDS.current;
const U: Vector = KINDS.voltage;
const Q: Vector = KINDS.charge;
const NONE: Vector = {};
/** A pascal is kg/(m·s²), and a tesla is kg/(A·s²). */
const PRESSURE: Vector = { mass: 1, length: -1, time: -2 };
const FIELD: Vector = { mass: 1, time: -2, current: -1 };
/** A gray is a joule per kilogram: m²/s². */
const DOSE: Vector = { length: 2, time: -2 };

/** The US gallon is 231 cubic inches exactly, and the measures of a kitchen divide it. */
const GALLON = mul(r("231"), pow(r("0.0254"), 3));
const kitchen = (parts: number): Rational => div(GALLON, rational(BigInt(parts)));

const METRE = atom("m", "metre", L, ONE, { aliases: ["meter", "meters", "metre", "metres"] });
const GRAM = atom("g", "gram", M, ONE, { aliases: ["gram", "grams"] });
const LITRE = atom("L", "litre", V, r("0.001"), { aliases: ["l", "liter", "liters", "litre", "litres"] });
const BIT = atom("bit", "bit", D, ONE, { aliases: ["bits"] });
/** The code of UCUM for a byte is `By`. */
const BYTE = atom("B", "byte", D, r("8"), { aliases: ["byte", "bytes", "By"] });
/** A bus transfer is a count. It stays apart from bits and from clocks. */
const TRANSFER = atom("transfer", "transfer", NONE, ONE, { counts: "transfer", aliases: ["transfers"] });
const JOULES = atom("J", "joule", E, JOULE, { aliases: ["joule", "joules"] });
/** The word "calorie" names no unit here, because the label of a food means a kilocalorie with it. */
const CALORIE = atom("cal", "calorie", E, mul(JOULE, r("4.184")));
const WATT_HOUR = atom("Wh", "watt-hour", E, mul(JOULE, r("3600")), { aliases: ["watt-hour", "watt-hours"] });
const WATT = atom("W", "watt", P, JOULE, { aliases: ["watt", "watts"] });
const PASCAL = atom("Pa", "pascal", PRESSURE, JOULE, { aliases: ["pascal", "pascals"] });
const TESLA = atom("T", "tesla", FIELD, JOULE, { aliases: ["tesla", "teslas"] });
const SIEVERT = atom("Sv", "sievert", DOSE, ONE, { apart: "weighted dose", aliases: ["sievert", "sieverts"] });
const AMPERE = atom("A", "ampere", I, ONE, { aliases: ["amp", "amps", "ampere", "amperes"] });
const VOLT = atom("V", "volt", U, JOULE, { aliases: ["volt", "volts"] });
const AMPERE_HOUR = atom("Ah", "ampere-hour", Q, r("3600"), { aliases: ["ampere-hour", "ampere-hours"] });

/** This list has each unit of the package. A unit with a prefix of SI or IEC comes from the unit with no prefix. */
export const ATOMS: readonly Atom[] = [
  ...TIME_ATOMS,
  // length
  ...prefixed(METRE, ["n", "u", "m", "c"]),
  METRE,
  ...prefixed(METRE, ["k"]),
  atom("in", "inch", L, r("0.0254"), { aliases: ["inch", "inches", "[in_i]"] }),
  atom("ft", "foot", L, r("0.3048"), { aliases: ["foot", "feet", "[ft_i]"] }),
  atom("yd", "yard", L, r("0.9144"), { aliases: ["yard", "yards", "[yd_i]"] }),
  atom("mi", "mile", L, r("1609.344"), { aliases: ["mile", "miles", "[mi_i]"] }),
  // mass (avoirdupois for oz and lb)
  ...prefixed(GRAM, ["u", "m"], { u: ["mcg"] }),
  GRAM,
  ...prefixed(GRAM, ["k"], { k: ["kgs"] }),
  atom("oz", "ounce", M, r("28.349523125"), { aliases: ["ounce", "ounces", "[oz_av]"] }),
  atom("lb", "pound", M, r("453.59237"), { aliases: ["lbs", "pound", "pounds", "[lb_av]"] }),
  // the US (short) hundredweight is 100 lb exactly, the unit of the crop yields of USDA NASS (cwt/acre)
  atom("cwt", "hundredweight (US)", M, r("45359.237"), { aliases: ["hundredweight", "hundredweights", "hundredweight (US)", "[scwt_av]"] }),
  // area: the international acre is 4840 square yards (0.9144 m each) exactly, and the hectare is 10000 square metres
  atom("acre", "acre", { length: 2 }, r("4046.8564224"), { aliases: ["acres", "ac"] }),
  atom("ha", "hectare", { length: 2 }, r("10000"), { aliases: ["hectare", "hectares", "har"] }),
  // volume (US customary for the kitchen measures)
  ...prefixed(LITRE, ["u", "m"], { u: ["ul"], m: ["ml"] }),
  LITRE,
  atom("tsp", "teaspoon", V, kitchen(768), { aliases: ["teaspoon", "teaspoons", "[tsp_us]"] }),
  atom("tbsp", "tablespoon", V, kitchen(256), {
    aliases: ["Tbsp", "Tbs", "tbs", "tablespoon", "tablespoons", "[tbs_us]"],
  }),
  atom("fl oz", "fluid ounce", V, kitchen(128), {
    aliases: ["floz", "fl. oz", "fl. oz.", "fluid ounce", "fluid ounces", "[foz_us]"],
  }),
  atom("cup", "cup", V, kitchen(16), { aliases: ["cups", "[cup_us]"] }),
  atom("pt", "pint", V, kitchen(8), { aliases: ["pint", "pints", "[pt_us]"] }),
  atom("qt", "quart", V, kitchen(4), { aliases: ["quart", "quarts", "[qt_us]"] }),
  atom("gal", "gallon", V, GALLON, { aliases: ["gallon", "gallons", "[gal_us]"] }),
  // temperature: kelvin is the base, and the Celsius and Fahrenheit scales are affine
  atom("K", "kelvin", { temperature: 1 }, ONE, { aliases: ["kelvin"] }),
  atom("degC", "degree Celsius", { temperature: 1 }, ONE, {
    offset: r("273.15"),
    display: "°C",
    aliases: ["°C", "celsius", "degree Celsius", "degrees Celsius", "Cel"],
  }),
  atom("degF", "degree Fahrenheit", { temperature: 1 }, div(r("5"), r("9")), {
    offset: r("459.67"),
    display: "°F",
    aliases: ["°F", "fahrenheit", "degree Fahrenheit", "degrees Fahrenheit", "[degF]"],
  }),
  // data: decimal prefixes for decimal multiples (KB is 1000 bytes), binary ones for KiB
  BIT,
  ...prefixed(BIT, ["k", "M", "G", "T"], { k: ["kb", "Kbit"], M: ["Mb"], G: ["Gb"], T: ["Tb"] }),
  BYTE,
  ...prefixed(BYTE, ["k", "M", "G", "T", "P", "Ki", "Mi", "Gi", "Ti", "Pi"], { k: ["KB"] }),
  ...FREQUENCY_ATOMS,
  TRANSFER,
  atom("MT", "megatransfer", NONE, r("1e6"), { counts: "transfer", aliases: ["megatransfer", "megatransfers"] }),
  atom("GT", "gigatransfer", NONE, r("1e9"), { counts: "transfer", aliases: ["gigatransfer", "gigatransfers"] }),
  // risk: a micromort is a chance of one in a million of a death (R. A. Howard, 1980). It counts deaths, thus it converts to {death}.
  atom("micromort", "micromort", NONE, r("1e-6"), { counts: "death", aliases: ["micromorts"] }),
  // energy and power
  JOULES,
  ...prefixed(JOULES, ["k", "M"]),
  CALORIE,
  atom("kcal", "kilocalorie", E, mul(JOULE, r("4184")), { aliases: ["Cal", "kilocalorie", "kilocalories"] }),
  // the international (IT) British thermal unit is 1055.05585262 J exactly (ISO 31-4, NIST SP 811, footnote 9 of Appendix B)
  atom("BTU", "British thermal unit (IT)", E, mul(JOULE, r("1055.05585262")), { aliases: ["Btu", "British thermal unit (IT)", "[Btu_IT]"] }),
  WATT_HOUR,
  ...prefixed(WATT_HOUR, ["k", "M", "G", "T"]),
  ...prefixed(WATT, ["n", "u", "m"]),
  WATT,
  ...prefixed(WATT, ["k", "M", "G", "T"]),
  // pressure: a pascal is a newton per square metre
  PASCAL,
  ...prefixed(PASCAL, ["h", "k", "M"]),
  // the magnetic field: a tesla is a volt-second per square metre, and the field of the Earth is some 50,000 nT
  // the symbol T is the tesla, thus 1 TB and 1 T are two different things
  ...prefixed(TESLA, ["n", "u", "m"]),
  TESLA,
  // radiation: a gray is an absorbed dose (J/kg). A sievert is a dose weighted by the kind of the radiation and
  // the tissue, thus it stays apart from a gray. A becquerel counts decays, thus it is not a hertz.
  atom("Gy", "gray", DOSE, ONE, { aliases: ["gray"] }),
  SIEVERT,
  ...prefixed(SIEVERT, ["m", "u", "n"]),
  atom("Bq", "becquerel", { time: -1 }, ONE, { counts: "decay", aliases: ["becquerel", "becquerels"] }),
  // a solid angle: the ratio of an area to the square of a radius. It stays apart, because a radiance per steradian is not an irradiance
  atom("sr", "steradian", NONE, ONE, { apart: "steradian", aliases: ["steradian", "steradians"] }),
  // electricity: the ampere is the base of the current, and a volt is a watt per ampere. A
  // volt-ampere has the vector of a watt, but it is not a real power, thus the package does not have it.
  AMPERE,
  ...prefixed(AMPERE, ["m", "u"]),
  VOLT,
  ...prefixed(VOLT, ["u", "m", "k"]),
  AMPERE_HOUR,
  ...prefixed(AMPERE_HOUR, ["m"]),
  atom("ohm", "ohm", KINDS.resistance, JOULE, { display: "Ω", aliases: ["Ω", "ohms"] }),
  // money: each currency stays apart, because currencies have no fixed rate. Each keeps the cent, and the yen
  // keeps no decimals. A currency without a symbol of its own prints its code: 12.50 CHF.
  atom("USD", "US dollar", { money: 1 }, ONE, {
    display: "$",
    decimals: 2,
    apart: "US dollar",
    aliases: ["$", "usd", "dollar", "dollars", "US dollar", "US dollars"],
  }),
  atom("EUR", "euro", { money: 1 }, ONE, {
    display: "€",
    decimals: 2,
    apart: "euro",
    aliases: ["€", "eur", "euro", "euros"],
  }),
  atom("GBP", "pound sterling", { money: 1 }, ONE, { display: "£", decimals: 2, apart: "pound sterling", aliases: ["£", "gbp", "pound sterling"] }),
  atom("CHF", "Swiss franc", { money: 1 }, ONE, { decimals: 2, apart: "Swiss franc", aliases: ["chf", "Swiss franc", "Swiss francs"] }),
  atom("SEK", "Swedish krona", { money: 1 }, ONE, { decimals: 2, apart: "Swedish krona", aliases: ["sek", "Swedish krona", "Swedish kronor"] }),
  atom("JPY", "yen", { money: 1 }, ONE, { display: "¥", decimals: 0, apart: "yen", aliases: ["¥", "jpy", "yen"] }),
  ...DIMENSIONLESS_ATOMS,
];

/**
 * These are whole spellings that other systems write and that the parser cannot read: each of them stands for a unit of the table. The
 * parser reads each other text by its factors. For example, one export writes "kcal/hr·kg" for per hour per kilogram, and all that follows
 * the slash divides.
 */
export const SPELLINGS: Readonly<Record<string, string>> = {
  ...TIME_SPELLINGS,
  mph: "mi/h",
  kph: "km/h",
  Mbps: "Mbit/s",
  Gbps: "Gbit/s",
  kbps: "kbit/s",
};

/** This is the unit system of all atoms. The functions of the root entry use it. */
export const UNITS: UnitSystem = unitSystem(ATOMS, SPELLINGS);

/** This map gives the atom of each canonical symbol. */
export const atomBySymbol: ReadonlyMap<string, Atom> = UNITS.atomBySymbol;

/** This function gives the atom that a spelling names: its symbol or one of its aliases. */
export const lookupAtom: (spelling: string) => Atom | undefined = UNITS.lookupAtom;
