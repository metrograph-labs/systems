import * as q from "@mark1russell7/rational";
import type { Rational } from "@mark1russell7/rational";
import { convertExact, divideUnits, multiplyUnits, parseUnit, whyNotConvertible } from "./parse.ts";
import type { MeasuredOn } from "./system.ts";
import { UnitError } from "./system.ts";
import { shownText } from "./unit-text.ts";
import type { Kind } from "./units.ts";

export type { MeasuredOn } from "./system.ts";

/**
 * A quantity is an amount in a unit: `{ "value": 7200, "unit": "s" }`. Its unit is always canonical. The parameter names the symbols that
 * the unit can be: a `Quantity<"ms" | "s">` is in milliseconds or in seconds. With no parameter, the unit is any text.
 */
export interface Quantity<U extends string = string> {
  /** This number is the amount, in the unit. */
  readonly value: number;
  /** This text is the canonical symbol of the unit. */
  readonly unit: U;
}

/** An unbounded extent has no limit at all. A timer that nothing sets is the most frequent example. */
export interface Unbounded<U extends string = string> {
  /** This word tells that the extent has no limit. */
  readonly value: "infinite";
  /** This text is the unit that a limit has. */
  readonly unit: U;
}

/** An extent is an amount, or no limit at all. */
export type Extent<U extends string = string> = Quantity<U> | Unbounded<U>;

/** An unknown is a value that nobody can give, and the reason. A cloud does not publish most of its internals. */
export interface Unknown {
  /** This text is the reason that nobody can give the value. */
  readonly unknown: string;
  /** This text is the unit of the value, when it is known. */
  readonly unit?: string | undefined;
}

/** A statistic tells which part of its distribution a value is. The p99 of a path is not the sum of the p99 of its steps. */
export const STATISTICS = [
  "exact",
  "at-least",
  "at-most",
  "mean",
  "p50",
  "p90",
  "p99",
  "p999",
  "min",
  "max",
] as const;
/** This word is one of the statistics. */
export type Statistic = (typeof STATISTICS)[number];

/** This function tells if an extent has no limit. */
export const isUnbounded = (extent: Extent): extent is Unbounded => extent.value === "infinite";

/** This function gives the reason that a text cannot be the unit of an amount, or undefined when it can. */
export const unitRefusal = (unit: string): UnitError | undefined => {
  try {
    const { symbol } = parseUnit(unit);
    return symbol === unit ? undefined : new UnitError(`${shownText(unit)} is not a canonical unit; write ${symbol}`, "not-canonical");
  } catch (error) {
    if (error instanceof UnitError) return error;
    throw error;
  }
};

const notFinite = (value: unknown, unit: string): RangeError => new RangeError(`not a finite amount: ${String(value)} ${shownText(unit)}`);

/**
 * This function gives the reason that a number and a unit are no quantity, or undefined when they are one. The constructor, the guard and
 * the schemas use this one check.
 */
const quantityRefusal = (value: number, unit: string): Error | undefined => (Number.isFinite(value) ? unitRefusal(unit) : notFinite(value, unit));

/** This function tells if a value from data is a quantity: a finite number and a canonical unit. */
export const isQuantity = (value: unknown): value is Quantity => {
  if (typeof value !== "object" || value === null) return false;
  const { value: amount, unit } = value as { value?: unknown; unit?: unknown };
  return typeof amount === "number" && typeof unit === "string" && quantityRefusal(amount, unit) === undefined;
};

/**
 * This function makes a quantity, and checks that it has a finite value and a canonical unit. The unit `1` of UCUM and
 * OpenTelemetry is a ratio, thus `quantity(0.02, "1")` has the unit `ratio` and converts to 2 %. Each other alias gives a `UnitError`.
 */
export const quantity = (value: number, unit: string): Quantity => {
  const symbol = unit === "1" ? "ratio" : unit;
  const refusal = quantityRefusal(value, symbol);
  if (refusal !== undefined) throw refusal;
  return { value, unit: symbol };
};

/** This function makes an extent with no limit, in a unit. It reads each spelling of the unit. */
export const unbounded = (unit: string): Unbounded => ({
  value: "infinite",
  unit: parseUnit(unit).symbol,
});

/** This function gives the exact value of an amount, or refuses a value that is not finite. */
const exactValue = ({ value, unit }: Quantity): Rational => {
  if (!Number.isFinite(value)) throw notFinite(value, unit);
  return q.fromNumber(value);
};

/**
 * This function makes the amount of a result. Each operation ends here, thus each result is a quantity: its unit is canonical, and a value
 * past the largest double gives a `RangeError`.
 */
const resultOf = (value: number, unit: string): Quantity => {
  const { symbol } = parseUnit(unit);
  if (!Number.isFinite(value)) throw new RangeError(`the result is past the largest double, in ${symbol}`);
  return { value, unit: symbol };
};

/**
 * This function gives an amount in a different unit. The work is exact, and the result is the nearest double. Two units that do not convert
 * give a `UnitError`. An amount in its own unit comes back as it is, also with a value that is not finite: thus a check of the caller can
 * read that value and name its field.
 *
 * @param on - The facts of the measured system. A jiffy needs the HZ of its kernel: `{ hz: 250 }`.
 */
export const convert = (amount: Quantity, to: string, on?: MeasuredOn): Quantity => {
  const unit = parseUnit(to).symbol;
  if (amount.unit === unit) return amount;
  return resultOf(q.toNumber(convertExact(exactValue(amount), amount.unit, unit, on)), unit);
};

/** This function gives the number that a quantity is in a unit. */
export const valueIn = (amount: Quantity, unit: string, on?: MeasuredOn): number =>
  convert(amount, unit, on).value;

/** This function gives the reason that an amount in `from` has no value in `to`, or undefined when it has one. It does not throw. */
export const whyNoValueIn = (from: string, to: string, on?: MeasuredOn): string | undefined => {
  const why = whyNotConvertible(from, to);
  if (why !== undefined) return why;
  // `convert` does not calculate for one unit, thus a jiffy is a jiffy at each HZ
  if (parseUnit(from).symbol === parseUnit(to).symbol) return undefined;
  const { hz } = on ?? {};
  if (hz !== undefined && Number.isInteger(hz) && hz > 0) return undefined;
  const loose = [from, to].find((unit) => parseUnit(unit).param === "hz");
  return loose === undefined ? undefined : `the size of ${loose} depends on the HZ of the kernel`;
};

/**
 * This function tells if `valueIn` gives a number for an amount and a unit. It does not throw, thus a guard of data can use it.
 * The kind of a unit is only its dimension: `s/{request}` has the kind `time`, and it does not convert to `s`.
 *
 * - An amount with no limit has no number, thus the result is false.
 * - A jiffy needs the HZ of the kernel (`on`). Without it, the result is false for a different unit.
 */
export const hasValueIn = (amount: Extent, unit: string, on?: MeasuredOn): boolean =>
  Number.isFinite(amount.value) && whyNoValueIn(amount.unit, unit, on) === undefined;

const exact = (amount: Quantity, unit: string, on: MeasuredOn | undefined): Rational => convertExact(exactValue(amount), amount.unit, unit, on);

const refuseLevel = (unit: string, what: string): void => {
  if (parseUnit(unit).log) {
    throw new UnitError(`${what} of levels in ${unit} is not a level: use mean`, "level");
  }
};

/**
 * This type is an operation on two amounts. The call with two arguments has its own form, thus `reduce` takes the operation:
 * `amounts.reduce(add)`.
 */
export interface PairOperation {
  /** This call works on two amounts whose units convert to each other. */
  (a: Quantity, b: Quantity): Quantity;
  /** This call gives the facts of the measured system too: a jiffy and a second need the HZ of the kernel. */
  (a: Quantity, b: Quantity, on: MeasuredOn | undefined): Quantity;
}

/** This type is a choice of one of two extents. Its two forms are the forms of `PairOperation`. */
export interface PairChoice {
  /** This call compares two extents whose units convert to each other. */
  <T extends Extent>(a: T, b: T): T;
  /** This call gives the facts of the measured system too. */
  <T extends Extent>(a: T, b: T, on: MeasuredOn | undefined): T;
}

/** The unit of the difference of two absolute temperatures. It has no offset. */
const DIFFERENCE_UNIT = "K";

/** This function gives the unit of the difference of two points. It keeps the name of a point: `degC{body}` gives `K{body}`. */
const differenceUnit = (point: string): string => {
  const annotation = parseUnit(point).components[0]?.annotation;
  return annotation === undefined ? DIFFERENCE_UNIT : `${DIFFERENCE_UNIT}{${annotation}}`;
};

/** This function tells if an amount in a unit is a point: an absolute temperature in a unit with an offset, for example `degC`. */
const isPoint = (unit: string): boolean => parseUnit(unit).offset !== undefined;

/** This function converts a difference: 10 K is 18 `degF`, because the offset of `degF` has no effect. The amount is not a point. */
const exactDifference = (amount: Quantity, unit: string, on: MeasuredOn | undefined): Rational =>
  isPoint(unit) ? q.sub(exact(amount, unit, on), convertExact(q.ZERO, amount.unit, unit, on)) : exact(amount, unit, on);

const refuseSumOfPoints = (a: string, b: string): never => {
  throw new UnitError(
    `a sum of absolute temperatures in ${a === b ? a : `${a} and ${b}`} has no meaning: add a difference in ${DIFFERENCE_UNIT}`,
    "offset",
  );
};

/**
 * This function gives a + b in the unit of a. It is exact for decimal inputs, thus money adds to the cent.
 *
 * An amount in a unit with an offset (`degC`, `degF`) is a point, and an amount in `K` is a difference. A point and a difference give a
 * point in the unit of the point, in each order: 20 `degC` and 10 `K` give 30 `degC`. The sum of two points gives a `UnitError`.
 *
 * An amount in `K` has no mark that tells an absolute temperature from a difference. Thus do not convert a point to `K` before a sum.
 */
export const add: PairOperation = (a: Quantity, b: Quantity, on?: MeasuredOn): Quantity => {
  refuseLevel(a.unit, "a sum");
  if (isPoint(b.unit)) return isPoint(a.unit) ? refuseSumOfPoints(a.unit, b.unit) : add(b, a, on);
  return resultOf(q.toNumber(q.add(exactValue(a), exactDifference(b, a.unit, on))), a.unit);
};

/**
 * This function gives a - b in the unit of a. The difference of two points is an amount in `K`: 20 `degC` less 15 `degC` is 5 `K`.
 * A point less a difference is a point. A difference less a point gives a `UnitError`.
 */
export const sub: PairOperation = (a: Quantity, b: Quantity, on?: MeasuredOn): Quantity => {
  refuseLevel(a.unit, "a difference");
  if (isPoint(b.unit)) {
    if (!isPoint(a.unit)) {
      throw new UnitError(
        `an amount in ${a.unit} less an absolute temperature in ${b.unit} has no meaning: convert the two amounts to one unit`,
        "offset",
      );
    }
    const unit = differenceUnit(a.unit);
    return resultOf(q.toNumber(q.sub(exact(a, unit, on), exact(b, unit, on))), unit);
  }
  return resultOf(q.toNumber(q.sub(exactValue(a), exactDifference(b, a.unit, on))), a.unit);
};

/**
 * This function gives the sum in `unit`, or in the unit of the first amount. An empty sum needs `unit`.
 *
 * A sum can have one point and its differences, as in `add`. Without `unit`, the result is in the unit of the point. Two points give a
 * `UnitError`. Differences alone are not a point, thus a `unit` with an offset then gives a `UnitError` too.
 */
export const sum = (amounts: readonly Quantity[], unit?: string, on?: MeasuredOn): Quantity => {
  const [point, second] = amounts.filter((amount) => isPoint(amount.unit));
  if (point !== undefined && second !== undefined) return refuseSumOfPoints(point.unit, second.unit);
  const target = unit === undefined ? (point ?? amounts[0])?.unit : parseUnit(unit).symbol;
  if (target === undefined) throw new UnitError("an empty sum needs a unit", "empty");
  refuseLevel(target, "a sum");
  if (point === undefined && isPoint(target)) {
    throw new UnitError(`a sum of differences is no absolute temperature in ${target}: use ${DIFFERENCE_UNIT}`, "offset");
  }
  const total = amounts.reduce(
    (acc, amount) => q.add(acc, amount === point ? exact(amount, target, on) : exactDifference(amount, target, on)),
    q.ZERO,
  );
  return resultOf(q.toNumber(total), target);
};

/**
 * This function gives the arithmetic mean. For a logarithmic level, it gives the energy mean: 10·log10 of the mean power. The mean of
 * absolute temperatures is an absolute temperature. An amount in `K` next to an amount in `degC` or `degF` is a difference, as in
 * `add`. Thus the mean of the two gives a `UnitError`.
 */
export const mean = (amounts: readonly Quantity[], unit?: string, on?: MeasuredOn): Quantity => {
  const target = unit === undefined ? amounts[0]?.unit : parseUnit(unit).symbol;
  if (target === undefined || amounts.length === 0) throw new UnitError("a mean of nothing", "empty");
  if (parseUnit(target).log) {
    for (const amount of amounts) {
      const why = whyNotConvertible(amount.unit, target);
      if (why !== undefined) throw new UnitError(`cannot average ${shownText(amount.unit)} with ${target}: ${why}`, "not-convertible");
      if (!Number.isFinite(amount.value)) throw notFinite(amount.value, target);
    }
    // the powers are relative to the largest level: the mean of one level is that level, and no power is past the largest double
    const largest = amounts.reduce((most, { value }) => Math.max(most, value), Number.NEGATIVE_INFINITY);
    const power = amounts.reduce((acc, { value }) => acc + 10 ** ((value - largest) / 10), 0) / amounts.length;
    return resultOf(largest + 10 * Math.log10(power), target);
  }
  const point = amounts.find((amount) => isPoint(amount.unit));
  const difference = amounts.find((amount) => !isPoint(amount.unit));
  if (point !== undefined && difference !== undefined) {
    throw new UnitError(
      `a mean of an absolute temperature in ${point.unit} and a difference in ${difference.unit} has no meaning: convert the amounts to one unit`,
      "offset",
    );
  }
  const total = amounts.reduce((acc, amount) => q.add(acc, exact(amount, target, on)), q.ZERO);
  return resultOf(q.toNumber(q.div(total, q.rational(BigInt(amounts.length)))), target);
};

/**
 * This function gives -1, 0 or 1. An extent with no limit is larger than all amounts, and equal to itself. Two amounts in one unit compare
 * as their doubles, thus a sort of many amounts is fast. Two units that do not convert give a `UnitError`.
 */
export const compare = (a: Extent, b: Extent, on?: MeasuredOn): number => {
  const why = whyNotConvertible(a.unit, b.unit);
  if (why !== undefined) throw new UnitError(`cannot compare ${shownText(a.unit)} with ${shownText(b.unit)}: ${why}`, "not-convertible");
  if (isUnbounded(a) || isUnbounded(b)) return isUnbounded(a) ? (isUnbounded(b) ? 0 : 1) : -1;
  if (a.unit === b.unit && Number.isFinite(a.value) && Number.isFinite(b.value)) return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  return q.cmp(exactValue(a), exact(b, a.unit, on));
};

/** This function gives the smaller of two extents, and the first one when they are equal. */
export const min: PairChoice = <T extends Extent>(a: T, b: T, on?: MeasuredOn): T => (compare(a, b, on) <= 0 ? a : b);

/** This function gives the larger of two extents, and the first one when they are equal. */
export const max: PairChoice = <T extends Extent>(a: T, b: T, on?: MeasuredOn): T => (compare(a, b, on) >= 0 ? a : b);

/**
 * This function multiplies an amount by a plain number: a count of probes, or a share. A factor that is not finite gives a `RangeError`.
 * These give a `UnitError`, because their zero is not a zero of the amount:
 *
 * - An absolute temperature: 2 times 20 `degC` is not 40 `degC`.
 * - A level: 2 times 60 `dB` is not 120 `dB`.
 */
export const scale = (amount: Quantity, by: number): Quantity => {
  if (!Number.isFinite(by)) throw new RangeError(`cannot scale ${String(amount.value)} ${shownText(amount.unit)} by ${String(by)}`);
  refuseLevel(amount.unit, "a multiple");
  if (isPoint(amount.unit)) {
    throw new UnitError(`a multiple of an absolute temperature in ${amount.unit} has no meaning: convert it to K`, "offset");
  }
  return resultOf(q.toNumber(q.mul(exactValue(amount), q.fromNumber(by))), amount.unit);
};

/**
 * This function gives a share as its number: 50 `%` is 0.5 `ratio`. A product of a share and a different amount then has no share in its
 * unit. A share of a named thing (`%{1RM}`) stays, and so does each other amount.
 */
const withoutShare = (amount: Quantity): readonly [value: Rational, unit: string] => {
  const unit = parseUnit(amount.unit);
  const [lone] = unit.components;
  const isShare = unit.components.length === 1 && lone?.exponent === 1 && lone.atom?.share === true && lone.annotation === undefined;
  return isShare ? [q.mul(exactValue(amount), unit.factor), "ratio"] : [exactValue(amount), unit.symbol];
};

/**
 * This function gives the product of two amounts, in the product of their units (`multiplyUnits`).
 * Thus a rate of 50 `{request}/s` times 4 `{core}·ms/{request}` is 200 `{core}·ms/s`. Convert that
 * amount to `{core}` to get 0.2 `{core}`. The value is exact for decimal inputs. A share is its number: 20 `%` of 50 `s` is 10 `s`.
 */
export const multiply = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a product");
  refuseLevel(b.unit, "a product");
  const [left, unit] = withoutShare(a);
  const [right, by] = withoutShare(b);
  return resultOf(q.toNumber(q.mul(left, right)), multiplyUnits(unit, by));
};

/**
 * This function gives the quotient of two amounts, in the quotient of their units (`divideUnits`).
 * It throws a `RangeError` for a divisor of 0. A share is its number, as in `multiply`.
 */
export const divide = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a quotient");
  refuseLevel(b.unit, "a quotient");
  if (b.value === 0) throw new RangeError(`a quotient by 0 ${b.unit}`);
  const [left, unit] = withoutShare(a);
  const [right, by] = withoutShare(b);
  return resultOf(q.toNumber(q.div(left, right)), divideUnits(unit, by));
};

/**
 * This function gives the ratio of two amounts as an amount in `ratio`, a plain number with no unit: 2 h to 30 min is
 * 4. It converts the amounts to one unit first, exactly, thus the result does not depend on their units. `divide` does
 * not convert: it gives 0.0667 `h/min`.
 *
 * - Two amounts that do not convert to each other give a `UnitError`: a ratio of `EUR` to `USD` has no meaning.
 * - A level and an absolute temperature give a `UnitError`, because their zero is not a zero of the amount.
 * - A divisor of 0 gives a `RangeError`.
 */
export const ratio = (a: Quantity, b: Quantity, on?: MeasuredOn): Quantity => {
  for (const { unit } of [a, b]) {
    refuseLevel(unit, "a ratio");
    if (isPoint(unit)) {
      throw new UnitError(`a ratio of absolute temperatures in ${unit} has no meaning: convert them to K`, "offset");
    }
  }
  const part = exact(a, b.unit, on);
  if (b.value === 0) throw new RangeError(`a ratio to 0 ${b.unit}`);
  return resultOf(q.toNumber(q.div(part, exactValue(b))), "ratio");
};

/** This number is the most decimal places of an amount. It is the limit of `Intl.NumberFormat` too. */
export const MAX_PLACES = 100;

/**
 * This function refuses a count of digits that is not a whole number from `least` to 100, with a `RangeError`. The exact work makes a
 * power of 10, thus a large count from an input stops the process for seconds. The check comes before that work.
 */
export const checkCount = (count: number, what: string, least = 0): void => {
  if (!Number.isInteger(count) || count < least || count > MAX_PLACES) {
    throw new RangeError(`${what} (${String(count)}) must be a whole number from ${least} to ${MAX_PLACES}`);
  }
};

/**
 * This function rounds a value to `places` decimal places, exactly, with a half going away from 0. Thus -1.005 gives -1.01, and 1.005 gives
 * 1.01: the sign has no effect on the digits. It rounds the exact value and not a product of doubles: 1.005 is 100.5 hundredths. The double
 * 1.005 * 100 is 100.49999999999999, and `Math.round` of it gives 1. A count of places that is not a whole number from 0 to
 * 100 gives a `RangeError`.
 */
export const roundExact = (value: Rational, places: number): Rational => {
  checkCount(places, "the count of decimal places");
  const factor = q.pow(q.rational(10n), places);
  const size = q.div(q.floor(q.add(q.mul(q.abs(value), factor), q.rational(1n, 2n))), factor);
  return q.sign(value) < 0 ? q.neg(size) : size;
};

/**
 * This function gives the decimals that an amount in a unit keeps: 2 for `USD`, and undefined for a unit that keeps each digit. A price per
 * something has no smallest coin: `USD/{token}` keeps each digit.
 */
const decimalsOf = (unit: string): number | undefined => {
  const { components } = parseUnit(unit);
  const [lone] = components;
  return components.length === 1 && lone?.exponent === 1 ? lone.atom?.decimals : undefined;
};

/**
 * This function rounds an amount to the decimals that its unit keeps (money to the cent), or to `decimals`. A half goes away from 0. An
 * amount whose unit keeps each digit stays as it is: seconds, and also a price for one token. The number `decimals` is a whole number from
 * 0 to 100, or the result is a `RangeError`.
 */
export const round = (amount: Quantity, decimals?: number): Quantity => {
  const places = decimals ?? decimalsOf(amount.unit);
  return places === undefined ? amount : resultOf(q.toNumber(roundExact(exactValue(amount), places)), amount.unit);
};

/**
 * This function gives a time as a whole number of nanoseconds, or refuses it. A double holds each
 * whole nanosecond for approximately 104 days.
 */
export const toNanoseconds = (amount: Quantity, on?: MeasuredOn): number => {
  const ns = exact(amount, "ns", on);
  if (!q.isInteger(ns)) throw new UnitError(`${amount.value} ${amount.unit} is not a whole number of ns`, "inexact");
  const value = Number(ns.n);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(
      `${amount.value} ${amount.unit} is past what a double holds exactly in ns`,
    );
  }
  return value;
};

/** This function gives the kind that a quantity measures. */
export const kindOfQuantity = (amount: Quantity | Unbounded): Kind | "derived" =>
  parseUnit(amount.unit).kind;
