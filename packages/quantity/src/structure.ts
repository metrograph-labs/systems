// @mark1russell7/quantity/structure: the exact amounts as data: one group and one order for each dimension, the product, and the text of an amount.
/**
 * The entry `/structure` of the package: the type of the amounts in the form of a type library. The objects are plain data. They have the
 * types of `@mark1russell7/structures/catalog`, which reads them. The root entry does not import this module.
 *
 * A `Quantity` keeps the unit that a person wrote, and its value is a double. Its sum has the unit of the first amount, thus the sum is not
 * commutative as a document. An `Amount` is the same amount in its normal unit with an exact value. Its sum is a commutative group.
 *
 * @packageDocumentation
 */
import type { Rational } from "@mark1russell7/rational";
import { ONE, ZERO, add, rational, toString } from "@mark1russell7/rational";
import { RATIONALS, RATIONAL_MUL, RATIONAL_TEXT } from "@mark1russell7/rational/structure";
import type { Amount, Dimension } from "./amount.ts";
import {
  addAmounts,
  compareAmounts,
  equalAmounts,
  invertDimension,
  isDimension,
  isLowest,
  multiplyAmounts,
  multiplyDimensions,
  negateAmount,
  normalUnit,
  scaleAmount,
} from "./amount.ts";
import { convertExact, tryParseUnit } from "./parse.ts";
import { UnitError } from "./system.ts";
import { TIME_ATOMS } from "./units.ts";

export type { Amount, Dimension } from "./amount.ts";
export {
  addAmounts,
  amountOf,
  compareAmounts,
  equalAmounts,
  invertDimension,
  isDimension,
  multiplyAmounts,
  multiplyDimensions,
  negateAmount,
  normalUnit,
  quantityOf,
  scaleAmount,
} from "./amount.ts";

/** The seeded draws that a sampler reads. A `Random` of `@mark1russell7/rigor-generators` has these methods. */
export type Draw = Parameters<typeof RATIONALS.sample>[0];

/** The result of a decoder: a value, or the reason of a refusal. */
export type Decoded<T> = { readonly tag: "ok"; readonly value: T } | { readonly tag: "err"; readonly error: string };

/** An operation of a structure, with its name, its sign and the count of its arguments. */
export interface Operation<Arguments extends readonly unknown[], Result> {
  readonly name: string;
  readonly symbol: string;
  readonly arity: Arguments["length"];
  readonly apply: (...values: Arguments) => Result;
}

/** A constant of a structure, for example the zero of a sum. */
export interface Constant<T> {
  readonly name: string;
  readonly symbol: string;
  readonly arity: 0;
  readonly value: T;
}

/** A domain of exact values. Two values have the same text exactly when they are equal. */
export interface Domain<T> {
  readonly name: string;
  readonly description: string;
  readonly exact: true;
  readonly equals: (a: T, b: T) => boolean;
  readonly contains: (value: T) => boolean;
  readonly sample: (random: Draw) => T;
  readonly show: (value: T) => string;
}

/** The JSON of an amount: `{ "value": "7/2", "unit": "s" }`. The decoder refuses each other value. */
export interface AmountJson {
  readonly level: "codec";
  readonly name: string;
  readonly carrier: Domain<Amount>;
  readonly encode: Operation<[Amount], { readonly value: string; readonly unit: string }>;
  readonly decode: Operation<[unknown], Decoded<Amount>>;
  readonly foreign: readonly unknown[];
  readonly claims: { readonly encodesToJson: true; readonly decodesBack: true; readonly refusesForeign: true };
}

/** The commutative group of the amounts of one dimension under add. */
export interface AmountGroup {
  readonly level: "group";
  readonly name: string;
  readonly carrier: Domain<Amount>;
  readonly op: Operation<[Amount, Amount], Amount>;
  readonly identity: Constant<Amount>;
  readonly inverse: Operation<[Amount], Amount>;
  readonly claims: {
    readonly closed: true;
    readonly associative: true;
    readonly commutative: true;
    readonly leftIdentity: true;
    readonly rightIdentity: true;
    readonly inverseClosed: true;
    readonly leftInverse: true;
    readonly rightInverse: true;
  };
}

/** The amounts of one dimension under the least or the greatest of two amounts. */
export interface AmountChoice {
  readonly level: "semigroup";
  readonly name: string;
  readonly carrier: Domain<Amount>;
  readonly op: Operation<[Amount, Amount], Amount>;
  readonly claims: { readonly closed: true; readonly associative: true; readonly commutative: true; readonly idempotent: true };
}

/** The total order of the amounts of one dimension, with the least and the greatest of two amounts. */
export interface AmountLattice {
  readonly level: "lattice";
  readonly name: string;
  readonly carrier: Domain<Amount>;
  readonly leq: Operation<[Amount, Amount], boolean>;
  readonly meet: AmountChoice;
  readonly join: AmountChoice;
  readonly claims: {
    readonly reflexive: true;
    readonly antisymmetric: true;
    readonly transitive: true;
    readonly total: true;
    readonly meetAgrees: true;
    readonly joinAgrees: true;
    readonly meetAbsorbs: true;
    readonly joinAbsorbs: true;
    readonly distributive: true;
  };
}

/** The action of the exact numbers on the amounts of one dimension: 2 times 3 s is 6 s. */
export interface AmountScale {
  readonly level: "action";
  readonly name: string;
  readonly carrier: Domain<Amount>;
  readonly actor: typeof RATIONAL_MUL;
  readonly act: Operation<[Rational, Amount], Amount>;
  readonly over: AmountGroup;
  readonly claims: {
    readonly actionClosed: true;
    readonly actionIdentity: true;
    readonly actionAssociative: true;
    readonly actionDistributive: true;
  };
}

/** The type of the amounts of one dimension, with its structures. */
export interface AmountType {
  readonly name: string;
  readonly domain: Domain<Amount>;
  readonly codecs: readonly [AmountJson];
  readonly structures: readonly [AmountGroup, AmountLattice, AmountScale];
  readonly maps: readonly [];
}

/** This function makes the JSON codec of a domain of amounts. */
const jsonOf = (carrier: Domain<Amount>, foreign: readonly unknown[]): AmountJson => ({
  level: "codec",
  name: `${carrier.name} as JSON`,
  carrier,
  encode: { name: "encode", symbol: "encode", arity: 1, apply: ({ value, unit }) => ({ value: toString(value), unit }) },
  decode: {
    name: "decode",
    symbol: "decode",
    arity: 1,
    apply: (json) => {
      const error = "an amount has the field value, a text n/d in lowest terms, the field unit, and no other field";
      if (typeof json !== "object" || json === null || Object.keys(json).length !== 2) return { tag: "err", error };
      const { value: text, unit } = json as { value?: unknown; unit?: unknown };
      const value = RATIONAL_TEXT.decode.apply(text);
      if (value.tag === "err" || typeof unit !== "string") return { tag: "err", error };
      const amount = { value: value.value, unit };
      return carrier.contains(amount) ? { tag: "ok", value: amount } : { tag: "err", error: `${unit} is not a unit of the domain ${carrier.name}` };
    },
  },
  foreign: [null, "7/2 s", [], {}, ...foreign],
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
});

const showAmount = ({ value, unit }: Amount): string => `${toString(value)} ${unit}`;

/**
 * This function gives the type of the amounts of one dimension. The type has the domain, the JSON, the group of the sum, the total order
 * and the action of the exact numbers. An amount of a different dimension is not in the domain, and the sum and the order give a `UnitError` for it.
 *
 * @param dimension - The normal unit. A unit that is not normal gives a `UnitError`: `s` is a dimension, and `min` is not.
 * @param title - The name of the dimension in words.
 */
export const amountsOf = (dimension: Dimension, title: string = "amount"): AmountType => {
  if (!isDimension(dimension)) throw new UnitError(`${String(dimension)} is not a normal unit: normalUnit gives the normal unit of a unit`);
  const name = `${title} in ${dimension}`;
  const carrier: Domain<Amount> = {
    name,
    description: `the exact amounts in ${dimension}`,
    exact: true,
    equals: equalAmounts,
    contains: ({ value, unit }) => unit === dimension && isLowest(value),
    sample: (random) => ({ value: RATIONALS.sample(random), unit: dimension }),
    show: showAmount,
  };
  const group: AmountGroup = {
    level: "group",
    name: `${name} (+)`,
    carrier,
    op: { name: "add", symbol: "+", arity: 2, apply: addAmounts },
    identity: { name: "zero", symbol: "0", arity: 0, value: { value: ZERO, unit: dimension } },
    inverse: { name: "negate", symbol: "-", arity: 1, apply: negateAmount },
    claims: {
      closed: true,
      associative: true,
      commutative: true,
      leftIdentity: true,
      rightIdentity: true,
      inverseClosed: true,
      leftInverse: true,
      rightInverse: true,
    },
  };
  const choice = (word: "min" | "max", symbol: string, sign: 1 | -1): AmountChoice => ({
    level: "semigroup",
    name: `${name} (${word})`,
    carrier,
    op: { name: word, symbol, arity: 2, apply: (a, b) => (sign * compareAmounts(a, b) <= 0 ? a : b) },
    claims: { closed: true, associative: true, commutative: true, idempotent: true },
  });
  const lattice: AmountLattice = {
    level: "lattice",
    name: `${name} (min, max)`,
    carrier,
    leq: { name: "leq", symbol: "≤", arity: 2, apply: (a, b) => compareAmounts(a, b) <= 0 },
    meet: choice("min", "∧", 1),
    join: choice("max", "∨", -1),
    claims: {
      reflexive: true,
      antisymmetric: true,
      transitive: true,
      total: true,
      meetAgrees: true,
      joinAgrees: true,
      meetAbsorbs: true,
      joinAbsorbs: true,
      distributive: true,
    },
  };
  const scale: AmountScale = {
    level: "action",
    name: `Q (×) on ${name}`,
    carrier,
    actor: RATIONAL_MUL,
    act: { name: "scale", symbol: "•", arity: 2, apply: scaleAmount },
    over: group,
    claims: { actionClosed: true, actionIdentity: true, actionAssociative: true, actionDistributive: true },
  };
  const json = jsonOf(carrier, [
    { value: 3.5, unit: dimension },
    { value: "2/4", unit: dimension },
    { value: "1" },
    { value: "1", unit: dimension === "m" ? "s" : "m" },
    { value: "1", unit: ` ${dimension}` },
    { value: "1", unit: dimension, note: "" },
  ]);
  return { name, domain: carrier, codecs: [json], structures: [group, lattice, scale], maps: [] };
};

/**
 * The dimensions that have a name: each kind of the package with one vector, then each currency. The function `amountsOf` gives the type of
 * each other dimension too.
 */
export const NAMED_DIMENSIONS: ReadonlyArray<readonly [name: string, dimension: Dimension]> = [
  ["time", "s"],
  ["length", "m"],
  ["mass", "g"],
  ["temperature", "K"],
  ["data", "bit"],
  ["ratio", "ratio"],
  ["frequency", "/s"],
  ["transfer-rate", "{transfer}/s"],
  ["data-rate", "bit/s"],
  ["speed", "m/s"],
  ["area", "m^2"],
  ["volume", "m^3"],
  ["energy", "m^2·g/s^2"],
  ["power", "m^2·g/s^3"],
  ["current", "A"],
  ["voltage", "m^2·g/(s^3·A)"],
  ["charge", "s·A"],
  ["resistance", "m^2·g/(s^3·A^2)"],
  ["specific-power", "m^2/s^3"],
  ["specific-volume-rate", "m^3/(s·g)"],
  ["US dollar", "USD"],
  ["euro", "EUR"],
  ["pound sterling", "GBP"],
  ["Swiss franc", "CHF"],
  ["Swedish krona", "SEK"],
  ["yen", "JPY"],
];

/** The factors that a random dimension has: the bases, two currencies, the units that stay apart, a share and two counts. */
const SAMPLED_FACTORS: readonly Dimension[] = ["s", "m", "g", "K", "bit", "A", "USD", "EUR", "Sv", "sr", "ratio{1RM}", "{request}", "{core}"];

/** This function draws a dimension: a plain number, or a product of up to three factors with exponents from -3 to 3. */
const sampleDimension = (random: Draw): Dimension => {
  let dimension: Dimension = "ratio";
  for (let factors = random.int(0, 3); factors > 0; factors -= 1) {
    const factor = random.pick(SAMPLED_FACTORS);
    const step = random.chance(0.5) ? factor : invertDimension(factor);
    for (let power = random.int(1, 3); power > 0; power -= 1) dimension = multiplyDimensions(dimension, step);
  }
  return dimension;
};

/** The domain of the dimensions, as the texts of the normal units. */
export const DIMENSIONS = {
  name: "Dimension",
  description: "the dimensions of the amounts, each as the text of its normal unit",
  exact: true,
  equals: (a: Dimension, b: Dimension): boolean => a === b,
  contains: isDimension as (value: Dimension) => boolean,
  sample: sampleDimension as (random: Draw) => Dimension,
  show: (dimension: Dimension): string => dimension,
} as const;

/** The dimensions as texts. The decoder refuses a unit that is not normal, for example `min` or `m·s`. */
export const DIMENSION_TEXT = {
  level: "codec",
  name: "Dimension as text",
  carrier: DIMENSIONS as typeof DIMENSIONS,
  encode: { name: "encode", symbol: "encode", arity: 1, apply: (dimension: Dimension): Dimension => dimension },
  decode: {
    name: "decode",
    symbol: "decode",
    arity: 1,
    apply: (json: unknown): Decoded<Dimension> =>
      isDimension(json) ? { tag: "ok", value: json } : { tag: "err", error: "a dimension is the text of a normal unit" },
  },
  foreign: ["", "min", "m·s", "s^1", "s^0", "s^-1", "s·s", "m/m", "/s/s", "/(s)", "ratio/s", "s·ratio", " s", "{of 1RM}", "dB", "degC", "toString", 1, null],
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
} as const;

/** The commutative group of the dimensions under the product. The exponents add. */
export const DIMENSION_MUL = {
  level: "group",
  name: "Dimension (×)",
  carrier: DIMENSIONS as typeof DIMENSIONS,
  op: { name: "mul", symbol: "×", arity: 2, apply: multiplyDimensions as typeof multiplyDimensions },
  identity: { name: "plain number", symbol: "1", arity: 0, value: "ratio" as Dimension },
  inverse: { name: "invert", symbol: "⁻¹", arity: 1, apply: invertDimension as typeof invertDimension },
  claims: {
    closed: true,
    associative: true,
    commutative: true,
    leftIdentity: true,
    rightIdentity: true,
    inverseClosed: true,
    leftInverse: true,
    rightInverse: true,
  },
} as const;

/** The domain of all exact amounts, of each dimension. It has a product. It has no sum, because two dimensions have none. */
export const AMOUNTS = {
  name: "Amount",
  description: "the exact amounts of all dimensions, each in its normal unit",
  exact: true,
  equals: equalAmounts as typeof equalAmounts,
  contains: ({ value, unit }: Amount): boolean => isLowest(value) && isDimension(unit),
  sample: (random: Draw): Amount => ({ value: RATIONALS.sample(random), unit: sampleDimension(random) }),
  show: showAmount as (amount: Amount) => string,
} as const;

/** The amounts of all dimensions as JSON. */
export const AMOUNT_JSON: AmountJson = jsonOf(AMOUNTS, [
  { value: 3.5, unit: "s" },
  { value: "2/4", unit: "s" },
  { value: "1" },
  { value: "1", unit: "min" },
  { value: "1", unit: "m·s" },
  { value: "1", unit: "s", note: "" },
]);

/** The commutative monoid of the amounts under the product. The dimension of the result is the product of the dimensions. */
export const AMOUNT_MUL = {
  level: "monoid",
  name: "Amount (×)",
  carrier: AMOUNTS as typeof AMOUNTS,
  op: { name: "mul", symbol: "×", arity: 2, apply: multiplyAmounts as typeof multiplyAmounts },
  identity: { name: "one", symbol: "1", arity: 0, value: { value: ONE, unit: "ratio" } as Amount },
  claims: { closed: true, associative: true, commutative: true, leftIdentity: true, rightIdentity: true },
} as const;

/** The map from an amount to its dimension. The dimension of a product is the product of the dimensions. */
export const AMOUNT_TO_DIMENSION = {
  level: "homomorphism",
  name: "Amount → Dimension",
  carrier: AMOUNTS as typeof AMOUNTS,
  source: AMOUNT_MUL as typeof AMOUNT_MUL,
  target: DIMENSION_MUL as typeof DIMENSION_MUL,
  map: { name: "dimension", symbol: "dim", arity: 1, apply: ({ unit }: Amount): Dimension => unit },
  claims: { mapClosed: true, keepsOperations: true, keepsIdentities: true },
} as const;

const WRITTEN_TIME_UNITS: readonly string[] = TIME_ATOMS.filter((a) => a.param === undefined).map((a) => a.symbol);

/** The size of a jiffy changes with the kernel, thus a time in jiffies is not an exact amount. */
const isWrittenTime = ({ value, unit }: Amount): boolean => {
  const parsed = tryParseUnit(unit);
  return isLowest(value) && parsed?.symbol === unit && parsed.param === undefined && !parsed.log && normalUnit(unit) === "s";
};

/**
 * The domain of the times as a person writes them: 90 min and 3/2 h are two documents of one amount. The unit is a canonical unit of the
 * package. This is a `Quantity` with an exact value.
 */
export const WRITTEN_TIMES = {
  name: "written time",
  description: "the exact times, each in the unit that a document has",
  exact: true,
  equals: equalAmounts as typeof equalAmounts,
  contains: isWrittenTime as (value: Amount) => boolean,
  sample: (random: Draw): Amount => ({ value: RATIONALS.sample(random), unit: random.pick(WRITTEN_TIME_UNITS) }),
  show: showAmount as (amount: Amount) => string,
} as const;

/** The written times as JSON. */
export const WRITTEN_TIME_JSON: AmountJson = jsonOf(WRITTEN_TIMES, [
  { value: 3.5, unit: "min" },
  { value: "1", unit: "minutes" },
  { value: "1", unit: "m" },
  { value: "1", unit: "jiffy" },
]);

/** This function gives the sum in the unit of the first time, as the function `add` of the root entry does. This one is exact. */
const addWritten = (a: Amount, b: Amount): Amount => ({ value: add(a.value, convertExact(b.value, b.unit, a.unit)), unit: a.unit });

/**
 * The sum of the written times. The result has the unit of the first time, thus the sum is not commutative: 30 min + 1 h is 90 min, and
 * 1 h + 30 min is 3/2 h. The sum of each other dimension with two units has the same defect. The normal unit repairs it.
 */
export const WRITTEN_TIME_ADD = {
  level: "semigroup",
  name: "written time (+)",
  carrier: WRITTEN_TIMES as typeof WRITTEN_TIMES,
  op: { name: "add", symbol: "+", arity: 2, apply: addWritten as (a: Amount, b: Amount) => Amount },
  claims: { closed: true, associative: true },
  refuted: [
    {
      law: "commutative",
      arguments: [{ value: rational(30n), unit: "min" } as Amount, { value: ONE, unit: "h" } as Amount],
      note: "the sum has the unit of the first time: 90 min against 3/2 h",
    },
  ],
} as const;

const TIME_AMOUNTS: AmountType = amountsOf("s", "time");

/** The normal form of a written time: the same amount in seconds. It keeps the sum, thus the group of the seconds gives each total. */
export const WRITTEN_TIME_TO_AMOUNT = {
  level: "homomorphism",
  name: "written time → time in s",
  carrier: WRITTEN_TIMES as typeof WRITTEN_TIMES,
  source: WRITTEN_TIME_ADD as typeof WRITTEN_TIME_ADD,
  target: TIME_AMOUNTS.structures[0] as AmountGroup,
  map: {
    name: "normal form",
    symbol: "norm",
    arity: 1,
    apply: ({ value, unit }: Amount): Amount => ({ value: convertExact(value, unit, "s"), unit: "s" }),
  },
  claims: { mapClosed: true, keepsOperations: true },
} as const;

/** The type of all amounts, with the product and the map to the dimensions. */
export const AMOUNT_TYPE = {
  name: "Amount",
  domain: AMOUNTS as typeof AMOUNTS,
  codecs: [AMOUNT_JSON as typeof AMOUNT_JSON],
  structures: [AMOUNT_MUL as typeof AMOUNT_MUL],
  maps: [AMOUNT_TO_DIMENSION as typeof AMOUNT_TO_DIMENSION],
} as const;

/** The type of the dimensions. */
export const DIMENSION_TYPE = {
  name: "Dimension",
  domain: DIMENSIONS as typeof DIMENSIONS,
  codecs: [DIMENSION_TEXT as typeof DIMENSION_TEXT],
  structures: [DIMENSION_MUL as typeof DIMENSION_MUL],
  maps: [],
} as const;

/** The type of the written times, with the map to their normal form. */
export const WRITTEN_TIME_TYPE = {
  name: "written time",
  domain: WRITTEN_TIMES as typeof WRITTEN_TIMES,
  codecs: [WRITTEN_TIME_JSON as typeof WRITTEN_TIME_JSON],
  structures: [WRITTEN_TIME_ADD as typeof WRITTEN_TIME_ADD],
  maps: [WRITTEN_TIME_TO_AMOUNT as typeof WRITTEN_TIME_TO_AMOUNT],
} as const;

/**
 * The types of this library: one for each named dimension, then all amounts, the dimensions and the written times. The function `checkPackage`
 * of `@mark1russell7/structures/catalog` reads this list.
 */
export const TYPES: ReadonlyArray<AmountType | typeof AMOUNT_TYPE | typeof DIMENSION_TYPE | typeof WRITTEN_TIME_TYPE> = [
  ...NAMED_DIMENSIONS.map(([title, dimension]) => (dimension === "s" ? TIME_AMOUNTS : amountsOf(dimension, title))),
  AMOUNT_TYPE,
  DIMENSION_TYPE,
  WRITTEN_TIME_TYPE,
];
