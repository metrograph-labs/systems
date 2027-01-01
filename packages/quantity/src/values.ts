import type { Rational } from "@mark1russell7/rational";
import * as q from "@mark1russell7/rational";
import type { Extent, Quantity } from "./quantity.ts";
import type { MeasuredOn, UnitSystem } from "./system.ts";
import { shownText } from "./unit-text.ts";

// The conversions of an amount over a unit system. The root entry and the entry of the times use them, each
// with its own table. Thus this module imports no table, and the two entries refuse the same values.

/** This function gives the text of the refusal of a value that is not finite. */
export const notFinite = (value: unknown, unit: string): string => `not a finite amount: ${String(value)} ${shownText(unit)}`;

/** This function gives the exact value of an amount, or refuses a value that is not finite. */
export const exactValue = ({ value, unit }: Quantity): Rational => {
  if (!Number.isFinite(value)) throw new RangeError(notFinite(value, unit));
  return q.fromNumber(value);
};

/** This function makes the amount of a result from its number and its canonical unit. A value past the largest double gives a `RangeError`. */
export const resultIn = (value: number, symbol: string): Quantity => {
  if (!Number.isFinite(value)) throw new RangeError(`the result is past the largest double, in ${symbol}`);
  return { value, unit: symbol };
};

/** This function converts an amount into a unit of a system. An amount that is in the unit already comes back as it is. */
export const convertOver = (system: UnitSystem, amount: Quantity, to: string, on?: MeasuredOn): Quantity => {
  const unit = system.parseUnit(to).symbol;
  if (amount.unit === unit) return amount;
  return resultIn(q.toNumber(system.convertExact(exactValue(amount), amount.unit, unit, on)), unit);
};

/** This function gives the number of an extent in a unit of a system. An extent with no limit gives `Infinity`. */
export const limitOver = (system: UnitSystem, extent: Extent, unit: string, on?: MeasuredOn): number => {
  if (extent.value !== "infinite") return convertOver(system, extent, unit, on).value;
  // the conversion of 1 refuses each pair that an amount refuses, with the same text
  system.convertExact(q.ONE, extent.unit, unit, on);
  return Number.POSITIVE_INFINITY;
};
