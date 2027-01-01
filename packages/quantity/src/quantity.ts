import {
  UnitError,
  convertExact,
  divideUnits,
  isCanonicalUnit,
  multiplyUnits,
  parseUnit,
  whyNotConvertible,
} from "./parse.ts";
import type { Rational } from "@mark1russell7/rational";
import * as q from "@mark1russell7/rational";
import type { MeasuredOn } from "./system.ts";
import type { Kind } from "./units.ts";
import { UNITS } from "./units.ts";
import { convertOver, limitOver } from "./values.ts";

export type { MeasuredOn } from "./system.ts";

/** A quantity is an amount in a unit: `{ "value": 7200, "unit": "s" }`. Its unit is always canonical. */
export interface Quantity {
  /** This number is the amount, in the unit. */
  readonly value: number;
  /** This text is the canonical symbol of the unit. */
  readonly unit: string;
}

/** An unbounded extent has no limit at all. A timer that nothing sets is the most frequent example. */
export interface Unbounded {
  /** This word tells that the extent has no limit. */
  readonly value: "infinite";
  /** This text is the unit that a limit has. */
  readonly unit: string;
}

export type Extent = Quantity | Unbounded;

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
export type Statistic = (typeof STATISTICS)[number];

export const isUnbounded = (extent: Extent): extent is Unbounded => extent.value === "infinite";

/** This function tells if a value from data is a quantity: a finite number and a canonical unit. */
export const isQuantity = (value: unknown): value is Quantity => {
  if (typeof value !== "object" || value === null) return false;
  const { value: amount, unit } = value as { value?: unknown; unit?: unknown };
  return (
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    typeof unit === "string" &&
    isCanonicalUnit(unit)
  );
};

/**
 * This function makes a quantity, and checks that it has a finite value and a canonical unit. The unit `1` of UCUM and
 * OpenTelemetry is a ratio, thus `quantity(0.02, "1")` has the unit `ratio` and converts to 2 %. Each other alias gives a `UnitError`.
 */
export const quantity = (value: number, unit: string): Quantity => {
  if (!Number.isFinite(value))
    throw new RangeError(`not a finite amount: ${String(value)} ${unit}`);
  if (unit === "1") return { value, unit: "ratio" };
  if (!isCanonicalUnit(unit)) {
    throw new UnitError(`${unit} is not a canonical unit; write ${parseUnit(unit).symbol}`);
  }
  return { value, unit };
};

export const unbounded = (unit: string): Unbounded => ({
  value: "infinite",
  unit: parseUnit(unit).symbol,
});

export const convert = (amount: Quantity, to: string, on?: MeasuredOn): Quantity => convertOver(UNITS, amount, to, on);

/** This function gives the number that a quantity is in a unit. */
export const valueIn = (amount: Quantity, unit: string, on?: MeasuredOn): number =>
  convert(amount, unit, on).value;

/**
 * This function gives the number that an extent is in a unit, and `Infinity` for an extent with no limit. A timer, a cap and a
 * comparison take this number as it is. A unit that the extent does not convert to gives a `UnitError`, also with no limit.
 */
export const limitIn = (extent: Extent, unit: string, on?: MeasuredOn): number => limitOver(UNITS, extent, unit, on);

/** This function gives the reason that an amount in `from` has no value in `to`, or undefined when it has one. It does not throw. */
export const whyNoValueIn = (from: string, to: string, on?: MeasuredOn): string | undefined => {
  const why = whyNotConvertible(from, to);
  if (why !== undefined) return why;
  // `convert` does not calculate for one unit, thus a jiffy is a jiffy at each HZ
  if (from === parseUnit(to).symbol) return undefined;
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

const exact = (amount: Quantity, unit: string): Rational =>
  convertExact(q.fromNumber(amount.value), amount.unit, unit);

const refuseLevel = (unit: string, what: string): void => {
  if (parseUnit(unit).log) {
    throw new UnitError(`${what} of levels in ${unit} is not a level: use mean`);
  }
};

/** The unit of the difference of two absolute temperatures. It has no offset. */
const DIFFERENCE_UNIT = "K";

/** This function tells if an amount in a unit is a point: an absolute temperature in a unit with an offset, for example `degC`. */
const isPoint = (unit: string): boolean => parseUnit(unit).offset !== undefined;

/** This function converts a difference: 10 K is 18 `degF`, because the offset of `degF` has no effect. The amount is not a point. */
const exactDifference = (amount: Quantity, unit: string): Rational =>
  isPoint(unit) ? q.sub(exact(amount, unit), convertExact(q.ZERO, amount.unit, unit)) : exact(amount, unit);

const refuseSumOfPoints = (a: string, b: string): never => {
  throw new UnitError(
    `a sum of absolute temperatures in ${a === b ? a : `${a} and ${b}`} has no meaning: add a difference in ${DIFFERENCE_UNIT}`,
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
export const add = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a sum");
  if (isPoint(b.unit)) return isPoint(a.unit) ? refuseSumOfPoints(a.unit, b.unit) : add(b, a);
  return { value: q.toNumber(q.add(exact(a, a.unit), exactDifference(b, a.unit))), unit: a.unit };
};

/**
 * This function gives a - b in the unit of a. The difference of two points is an amount in `K`: 20 `degC` less 15 `degC` is 5 `K`.
 * A point less a difference is a point. A difference less a point gives a `UnitError`.
 */
export const sub = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a difference");
  if (isPoint(b.unit)) {
    if (!isPoint(a.unit)) {
      throw new UnitError(
        `an amount in ${a.unit} less an absolute temperature in ${b.unit} has no meaning: convert the two amounts to one unit`,
      );
    }
    return { value: q.toNumber(q.sub(exact(a, DIFFERENCE_UNIT), exact(b, DIFFERENCE_UNIT))), unit: DIFFERENCE_UNIT };
  }
  return { value: q.toNumber(q.sub(exact(a, a.unit), exactDifference(b, a.unit))), unit: a.unit };
};

/**
 * This function gives the sum in `unit`, or in the unit of the first amount. An empty sum needs `unit`.
 *
 * A sum can have one point and its differences, as in `add`. Without `unit`, the result is in the unit of the point. Two points give a
 * `UnitError`. Differences alone are not a point, thus a `unit` with an offset then gives a `UnitError` too.
 */
export const sum = (amounts: readonly Quantity[], unit?: string): Quantity => {
  const [point, second] = amounts.filter((amount) => isPoint(amount.unit));
  if (point !== undefined && second !== undefined) return refuseSumOfPoints(point.unit, second.unit);
  const target = unit === undefined ? (point ?? amounts[0])?.unit : parseUnit(unit).symbol;
  if (target === undefined) throw new UnitError("an empty sum needs a unit");
  refuseLevel(target, "a sum");
  if (point === undefined && isPoint(target)) {
    throw new UnitError(`a sum of differences is no absolute temperature in ${target}: use ${DIFFERENCE_UNIT}`);
  }
  const total = amounts.reduce(
    (acc, amount) => q.add(acc, amount === point ? exact(amount, target) : exactDifference(amount, target)),
    q.ZERO,
  );
  return { value: q.toNumber(total), unit: target };
};

/**
 * This function gives the arithmetic mean. For a logarithmic level, it gives the energy mean: 10·log10 of the mean power. The mean of
 * absolute temperatures is an absolute temperature. An amount in `K` next to an amount in `degC` or `degF` is a difference, as in
 * `add`. Thus the mean of the two gives a `UnitError`.
 */
export const mean = (amounts: readonly Quantity[], unit?: string): Quantity => {
  const target = unit === undefined ? amounts[0]?.unit : parseUnit(unit).symbol;
  if (target === undefined || amounts.length === 0) throw new UnitError("a mean of nothing");
  if (parseUnit(target).log) {
    for (const amount of amounts) {
      const why = whyNotConvertible(amount.unit, target);
      if (why !== undefined)
        throw new UnitError(`cannot average ${amount.unit} with ${target}: ${why}`);
    }
    const power =
      amounts.reduce((acc, amount) => acc + 10 ** (amount.value / 10), 0) / amounts.length;
    return { value: 10 * Math.log10(power), unit: target };
  }
  const point = amounts.find((amount) => isPoint(amount.unit));
  const difference = amounts.find((amount) => !isPoint(amount.unit));
  if (point !== undefined && difference !== undefined) {
    throw new UnitError(
      `a mean of an absolute temperature in ${point.unit} and a difference in ${difference.unit} has no meaning: convert the amounts to one unit`,
    );
  }
  const total = amounts.reduce((acc, amount) => q.add(acc, exact(amount, target)), q.ZERO);
  return { value: q.toNumber(q.div(total, q.rational(BigInt(amounts.length)))), unit: target };
};

/** This function gives -1, 0 or 1. Infinity is larger than all amounts, and equal to itself. */
export const compare = (a: Extent, b: Extent): number => {
  const why = whyNotConvertible(a.unit, b.unit);
  if (why !== undefined) throw new UnitError(`cannot compare ${a.unit} with ${b.unit}: ${why}`);
  if (isUnbounded(a) || isUnbounded(b)) return isUnbounded(a) ? (isUnbounded(b) ? 0 : 1) : -1;
  return q.cmp(exact(a, a.unit), exact(b, a.unit));
};

export const min = <T extends Extent>(a: T, b: T): T => (compare(a, b) <= 0 ? a : b);
export const max = <T extends Extent>(a: T, b: T): T => (compare(a, b) >= 0 ? a : b);

/**
 * This function multiplies an amount by a plain number: a count of probes, or a share. A factor
 * that is not finite gives a `UnitError`. An absolute temperature gives one too, because its zero is not
 * a zero of the amount: 2 times 20 `degC` is not 40 `degC`.
 */
export const scale = (amount: Quantity, by: number): Quantity => {
  if (!Number.isFinite(by))
    throw new UnitError(`cannot scale ${String(amount.value)} ${amount.unit} by ${String(by)}`);
  if (isPoint(amount.unit)) {
    throw new UnitError(`a multiple of an absolute temperature in ${amount.unit} has no meaning: convert it to K`);
  }
  return {
    value: q.toNumber(q.mul(q.fromNumber(amount.value), q.fromNumber(by))),
    unit: amount.unit,
  };
};

/**
 * This function gives the product of two amounts, in the product of their units (`multiplyUnits`).
 * Thus a rate of 50 `{request}/s` times 4 `{core}·ms/{request}` is 200 `{core}·ms/s`. Convert that
 * amount to `{core}` to get 0.2 `{core}`. The value is exact for decimal inputs.
 */
export const multiply = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a product");
  refuseLevel(b.unit, "a product");
  return {
    value: q.toNumber(q.mul(q.fromNumber(a.value), q.fromNumber(b.value))),
    unit: multiplyUnits(a.unit, b.unit),
  };
};

/**
 * This function gives the quotient of two amounts, in the quotient of their units (`divideUnits`).
 * It throws a `RangeError` for a divisor of 0.
 */
export const divide = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a quotient");
  refuseLevel(b.unit, "a quotient");
  if (b.value === 0) throw new RangeError(`a quotient by 0 ${b.unit}`);
  return {
    value: q.toNumber(q.div(q.fromNumber(a.value), q.fromNumber(b.value))),
    unit: divideUnits(a.unit, b.unit),
  };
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
      throw new UnitError(`a ratio of absolute temperatures in ${unit} has no meaning: convert them to K`);
    }
  }
  const part = convertExact(q.fromNumber(a.value), a.unit, b.unit, on);
  if (b.value === 0) throw new RangeError(`a ratio to 0 ${b.unit}`);
  return quantity(q.toNumber(q.div(part, q.fromNumber(b.value))), "ratio");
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
 * This function rounds a value to `places` decimal places, exactly, with a half going up, as `Math.round` does.
 * It rounds the exact value and not a product of doubles: 1.005 is 100.5 hundredths and gives 1.01. The double
 * 1.005 * 100 is 100.49999999999999, and `Math.round` of it gives 1. A count of places that is not a whole number from 0 to
 * 100 gives a `RangeError`.
 */
export const roundExact = (value: Rational, places: number): Rational => {
  checkCount(places, "the count of decimal places");
  const factor = q.pow(q.rational(10n), places);
  return q.div(q.floor(q.add(q.mul(value, factor), q.rational(1n, 2n))), factor);
};

/**
 * This function rounds an amount to the decimals that its unit keeps (money to the cent), or to `decimals`. The number `decimals` is
 * a whole number from 0 to 100, or the result is a `RangeError`.
 */
export const round = (amount: Quantity, decimals?: number): Quantity => {
  const places = decimals ?? parseUnit(amount.unit).components[0]?.atom?.decimals ?? undefined;
  if (places === undefined) return amount;
  return { value: q.toNumber(roundExact(q.fromNumber(amount.value), places)), unit: amount.unit };
};

/**
 * This function gives a time as a whole number of nanoseconds, or refuses it. A double holds each
 * whole nanosecond for approximately 104 days.
 */
export const toNanoseconds = (amount: Quantity, on?: MeasuredOn): number => {
  const ns = convertExact(q.fromNumber(amount.value), amount.unit, "ns", on);
  if (!q.isInteger(ns))
    throw new UnitError(`${amount.value} ${amount.unit} is not a whole number of ns`);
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
