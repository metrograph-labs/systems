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

export const convert = (amount: Quantity, to: string, on?: MeasuredOn): Quantity => {
  const unit = parseUnit(to).symbol;
  if (amount.unit === unit) return amount;
  return {
    value: q.toNumber(convertExact(q.fromNumber(amount.value), amount.unit, unit, on)),
    unit,
  };
};

/** This function gives the number that a quantity is in a unit. */
export const valueIn = (amount: Quantity, unit: string, on?: MeasuredOn): number =>
  convert(amount, unit, on).value;

const exact = (amount: Quantity, unit: string): Rational =>
  convertExact(q.fromNumber(amount.value), amount.unit, unit);

const refuseLevel = (unit: string, what: string): void => {
  if (parseUnit(unit).log) {
    throw new UnitError(`${what} of levels in ${unit} is not a level: use meanLevel`);
  }
};

/** This function gives a + b in the unit of a. It is exact for decimal inputs, thus money adds to the cent. */
export const add = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a sum");
  return { value: q.toNumber(q.add(exact(a, a.unit), exact(b, a.unit))), unit: a.unit };
};

export const sub = (a: Quantity, b: Quantity): Quantity => {
  refuseLevel(a.unit, "a difference");
  return { value: q.toNumber(q.sub(exact(a, a.unit), exact(b, a.unit))), unit: a.unit };
};

/** This function gives the sum in `unit`, or in the unit of the first amount. An empty sum needs `unit`. */
export const sum = (amounts: readonly Quantity[], unit?: string): Quantity => {
  const target = unit === undefined ? amounts[0]?.unit : parseUnit(unit).symbol;
  if (target === undefined) throw new UnitError("an empty sum needs a unit");
  refuseLevel(target, "a sum");
  const total = amounts.reduce((acc, amount) => q.add(acc, exact(amount, target)), q.ZERO);
  return { value: q.toNumber(total), unit: target };
};

/** This function gives the arithmetic mean. For a logarithmic level, it gives the energy mean: 10·log10 of the mean power. */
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
 * that is not finite gives a `UnitError`.
 */
export const scale = (amount: Quantity, by: number): Quantity => {
  if (!Number.isFinite(by))
    throw new UnitError(`cannot scale ${String(amount.value)} ${amount.unit} by ${String(by)}`);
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
    if (parseUnit(unit).offset !== undefined) {
      throw new UnitError(`a ratio of absolute temperatures in ${unit} has no meaning: convert them to K`);
    }
  }
  const part = convertExact(q.fromNumber(a.value), a.unit, b.unit, on);
  if (b.value === 0) throw new RangeError(`a ratio to 0 ${b.unit}`);
  return quantity(q.toNumber(q.div(part, q.fromNumber(b.value))), "ratio");
};

/**
 * This function rounds a value to `places` decimal places, exactly, with a half going up, as `Math.round` does.
 * It rounds the exact value and not a product of doubles: 1.005 is 100.5 hundredths and gives 1.01. The double
 * 1.005 * 100 is 100.49999999999999, and `Math.round` of it gives 1.
 */
export const roundExact = (value: Rational, places: number): Rational => {
  const factor = q.pow(q.rational(10n), places);
  return q.div(q.floor(q.add(q.mul(value, factor), q.rational(1n, 2n))), factor);
};

/** This function rounds an amount to the decimals that its unit keeps (money to the cent), or to `decimals`. */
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
