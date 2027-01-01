import type { Rational } from "@mark1russell7/rational";
import { ONE, ZERO, add, cmp, div, equals, fromNumber, mul, neg, rational, sub, toNumber } from "@mark1russell7/rational";
import type { Base } from "./dimensions.ts";
import { BASES } from "./dimensions.ts";
import { parseUnit } from "./parse.ts";
import type { Quantity } from "./quantity.ts";
import { quantity } from "./quantity.ts";
import type { MeasuredOn, Unit } from "./system.ts";
import { SHARE, UnitError, factorOn } from "./system.ts";
import { MAX_EXPONENTS, MAX_UNIT_TEXT, isAnnotation, joinFactors, powerText, shownText } from "./unit-text.ts";
import { ATOMS } from "./units.ts";

/**
 * A dimension is the text of the normal unit of an amount. It is `m/s^2` for an acceleration, `{request}/s` for a rate of requests, and
 * `ratio` for a plain number. Two units convert to each other exactly when they have the same dimension.
 *
 * A dimension is the text of a unit, thus it has the limits of a unit: its exponents add to 99 at most, each without its sign, and its text
 * has 256 characters at most. A product above a limit has no dimension, and it gives a `UnitError` with the code `limit`.
 */
export type Dimension = string;

/** An amount is an exact number of its normal unit. Two amounts are the same amount exactly when they have the same two fields. */
export interface Amount {
  /** This rational is the number of the normal unit. */
  readonly value: Rational;
  /** This text is the normal unit, which is the dimension of the amount. */
  readonly unit: Dimension;
}

/** The normal unit of each base with no name of its own. Money has none, because each currency stays apart. */
const BASE_UNITS: ReadonlyArray<readonly [Base, string]> = [
  ["time", "s"],
  ["length", "m"],
  ["mass", "g"],
  ["temperature", "K"],
  ["data", "bit"],
  ["current", "A"],
];

/** The normal atom of each name of `Atom.apart`: the atom with the factor 1. The table gives their order too. */
const APART_ATOMS = new Map(
  ATOMS.filter((a) => a.apart !== undefined && a.offset === undefined && equals(a.factor, ONE)).map((a) => [a.apart as string, a]),
);

/** The normal atoms in the order of the text: the bases, then the atoms that stay apart. */
const SYMBOLS: readonly string[] = [...BASE_UNITS.map(([, symbol]) => symbol), ...[...APART_ATOMS.values()].map((a) => a.symbol)];
const RANKS: ReadonlyMap<string, number> = new Map(SYMBOLS.map((symbol, rank) => [symbol, rank]));

/** The factors of a normal unit: each atom or each thing that it counts, with its exponent. No exponent is 0. */
type Factors = ReadonlyMap<string, bigint>;

const SHARE_OF = "ratio{";

/** A unit keeps `%{1RM}` as the count `of:1RM`. Its normal factor is `ratio{1RM}`, and the factor of another count is `{rep}`. */
const countFactor = (name: string): string => (name.startsWith(SHARE) ? `${SHARE_OF}${name.slice(SHARE.length)}}` : `{${name}}`);

/** This number gives the group of a factor: the atoms are first, then the shares, then the counts. */
const rankOf = (factor: string): number => RANKS.get(factor) ?? (factor.startsWith(SHARE_OF) ? SYMBOLS.length : SYMBOLS.length + 1);

const inOrder = ([a]: readonly [string, bigint], [b]: readonly [string, bigint]): number => rankOf(a) - rankOf(b) || (a < b ? -1 : 1);

/** This function tells if the exponents and the text of a dimension are in the limits of a unit. */
const isInLimits = (factors: Factors, text: string): boolean =>
  text.length <= MAX_UNIT_TEXT && [...factors.values()].reduce((sum, power) => sum + (power < 0n ? -power : power), 0n) <= MAX_EXPONENTS;

/** This function writes the factors in the one order. Thus equal dimensions have equal texts. */
const write = (factors: Factors): Dimension => {
  const sorted = [...factors].sort(inOrder);
  if (sorted.length === 0) return "ratio";
  const text = joinFactors(
    sorted.filter(([, power]) => power > 0n).map(([factor, power]) => powerText(factor, power)),
    sorted.filter(([, power]) => power < 0n).map(([factor, power]) => powerText(factor, -power)),
  );
  if (!isInLimits(factors, text)) {
    throw new UnitError(`the dimension ${shownText(text)} is above the limit of ${MAX_EXPONENTS} exponents or ${MAX_UNIT_TEXT} characters`, "limit");
  }
  return text;
};

/** This function adds the exponents of `more` times `sign`, and drops each factor with the exponent 0. */
const merge = (factors: Factors, more: Iterable<readonly [string, bigint]>, sign: 1n | -1n = 1n): Factors => {
  const merged = new Map(factors);
  for (const [factor, power] of more) {
    const total = (merged.get(factor) ?? 0n) + sign * power;
    if (total === 0n) merged.delete(factor);
    else merged.set(factor, total);
  }
  return merged;
};

const isFactor = (text: string): boolean => {
  if (RANKS.has(text)) return true;
  const [, name] = /^(?:ratio)?\{([^{}]*)\}$/.exec(text) ?? [];
  return name !== undefined && isAnnotation(name);
};

/** This function reads one side of the slash, or gives undefined when a factor is not normal. */
const readSide = (text: string, sign: 1n | -1n): ReadonlyArray<readonly [string, bigint]> | undefined => {
  if (text === "") return [];
  const side = text.split("·").map((token): readonly [string, bigint] | undefined => {
    // two digits are enough for each power in the limit, thus a long power costs no work
    const [, factor = "", power = "1"] = /^(.+?)(?:\^(\d{1,2}))?$/.exec(token) ?? [];
    return isFactor(factor) ? [factor, sign * BigInt(power)] : undefined;
  });
  return side.every((factor) => factor !== undefined) ? side : undefined;
};

/** This function reads the text of a dimension. It gives undefined for each text that `write` does not give. */
const read = (text: string): Factors | undefined => {
  if (text === "ratio") return new Map();
  if (text.length > MAX_UNIT_TEXT) return undefined;
  const [above = "", below = "", ...rest] = text.split("/");
  const numerator = readSide(above, 1n);
  const divisor = readSide(/^\(.*\)$/.test(below) ? below.slice(1, -1) : below, -1n);
  if (rest.length > 0 || numerator === undefined || divisor === undefined) return undefined;
  const factors = merge(new Map(), [...numerator, ...divisor]);
  return isInLimits(factors, text) && write(factors) === text ? factors : undefined;
};

/** This function tells if a value from data is the text of a dimension. Only the normal unit is correct: `s` is, and `min` is not. */
export const isDimension = (value: unknown): value is Dimension => typeof value === "string" && read(value) !== undefined;

const factorsOf = (dimension: Dimension): Factors => {
  const factors = read(dimension);
  if (factors === undefined) throw new UnitError(`${shownText(dimension)} is not a normal unit: normalUnit gives the normal unit of a unit`, "not-canonical");
  return factors;
};

const normalOf = (unit: Unit): Dimension => {
  if (unit.log) throw new UnitError(`${unit.symbol} is a level, and a level has no exact amount`, "level");
  let factors: Factors = new Map();
  const vector = new Map(BASES.map((base) => [base, BigInt(unit.vector[base] ?? 0)]));
  for (const [name, count] of Object.entries(unit.apart ?? {})) {
    const atom = APART_ATOMS.get(name);
    if (atom === undefined) throw new UnitError(`${unit.symbol} has no normal unit for the name ${name}`);
    const power = BigInt(count);
    factors = merge(factors, [[atom.symbol, power]]);
    // the atom brings its own bases, thus only the rest of the vector goes to the base units
    for (const base of BASES) vector.set(base, (vector.get(base) ?? 0n) - power * BigInt(atom.vector[base] ?? 0));
  }
  factors = merge(
    factors,
    BASE_UNITS.map(([base, symbol]) => [symbol, vector.get(base) ?? 0n]),
  );
  return write(
    merge(
      factors,
      Object.entries(unit.counts).map(([name, power]) => [countFactor(name), BigInt(power)]),
    ),
  );
};

/**
 * This function gives the normal unit of a unit: the base units, the currencies, `Sv`, `sr` and the counts in one order. Thus `min` and
 * `h` give `s`, and `kWh` gives `m^2·g/s^2`. Its size is the base unit of the conversions, exactly. A level gives a `UnitError`.
 */
export const normalUnit = (unit: string): Dimension => normalOf(parseUnit(unit));

/** This function gives the product of two dimensions. The exponents of each factor add. */
export const multiplyDimensions = (a: Dimension, b: Dimension): Dimension => write(merge(factorsOf(a), factorsOf(b)));

/** This function gives the dimension that divides: the inverse of `s` is `/s`. */
export const invertDimension = (dimension: Dimension): Dimension => write(merge(new Map(), factorsOf(dimension), -1n));

/**
 * This function gives the exact amount of a quantity. The unit and the factor go away: 90 min and 1.5 h give one amount. An absolute
 * temperature becomes kelvins. A level and a jiffy without the HZ of the kernel give a `UnitError`.
 */
export const amountOf = ({ value, unit }: Quantity, on?: MeasuredOn): Amount => {
  const from = parseUnit(unit);
  return { value: mul(add(fromNumber(value), from.offset ?? ZERO), factorOn(from, on)), unit: normalOf(from) };
};

const refuse = (what: string, a: Dimension, b: Dimension): void => {
  if (a !== b) throw new UnitError(`cannot ${what} ${a} and ${b}: they are two dimensions`, "not-convertible");
};

/** This function gives an amount as a quantity in a unit. The value is the nearest double. A unit of a different dimension gives a `UnitError`. */
export const quantityOf = (amount: Amount, unit: string, on?: MeasuredOn): Quantity => {
  const to = parseUnit(unit);
  refuse("convert", amount.unit, normalOf(to));
  return quantity(toNumber(sub(div(amount.value, factorOn(to, on)), to.offset ?? ZERO)), to.symbol);
};

/** This function gives the exact sum of two amounts. Two dimensions have no sum, thus they give a `UnitError`. */
export const addAmounts = (a: Amount, b: Amount): Amount => {
  refuse("add", a.unit, b.unit);
  return { value: add(a.value, b.value), unit: a.unit };
};

/** This function gives the amount that adds to zero with `a`. */
export const negateAmount = (a: Amount): Amount => ({ value: neg(a.value), unit: a.unit });

/** This function gives -1, 0 or 1. Two dimensions have no order, thus they give a `UnitError`. */
export const compareAmounts = (a: Amount, b: Amount): -1 | 0 | 1 => {
  refuse("compare", a.unit, b.unit);
  return cmp(a.value, b.value);
};

/** This function gives the exact product of two amounts. Its dimension is the product of the two dimensions. */
export const multiplyAmounts = (a: Amount, b: Amount): Amount => ({ value: mul(a.value, b.value), unit: multiplyDimensions(a.unit, b.unit) });

/** This function multiplies an amount by an exact number with no unit. */
export const scaleAmount = (by: Rational, amount: Amount): Amount => ({ value: mul(by, amount.value), unit: amount.unit });

/** This function tells if two amounts are the same amount. Two dimensions give false, also at zero: 0 s is not 0 m. */
export const equalAmounts = (a: Amount, b: Amount): boolean => a.unit === b.unit && equals(a.value, b.value);

/**
 * This function tells if a rational is in lowest terms. Each function of `rational` gives such a value, thus only the guard of a value from
 * outside needs it. The package `rational` has no such check, and this one is only a call of its constructor.
 */
export const isLowest = (value: Rational): boolean => value.d > 0n && equals(rational(value.n, value.d), value);
