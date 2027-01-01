import type { Rational } from "@mark1russell7/rational";
import * as q from "@mark1russell7/rational";
import type { Extent, Quantity } from "./quantity.ts";
import type { MeasuredOn, UnitSystem } from "./system.ts";
import { UnitError } from "./system.ts";

// The conversions of an amount over a unit system. The root entry and the entry of the times use them, each
// with its own table. Thus this module imports no table.

const exactIn = (system: UnitSystem, amount: Quantity, unit: string, on?: MeasuredOn): Rational =>
  system.convertExact(q.fromNumber(amount.value), amount.unit, unit, on);

/** This function converts an amount into a unit of a system. An amount that is in the unit already comes back as it is. */
export const convertOver = (system: UnitSystem, amount: Quantity, to: string, on?: MeasuredOn): Quantity => {
  const unit = system.parseUnit(to).symbol;
  if (amount.unit === unit) return amount;
  return { value: q.toNumber(exactIn(system, amount, unit, on)), unit };
};

/** This function gives the number of an extent in a unit of a system. An extent with no limit gives `Infinity`. */
export const limitOver = (system: UnitSystem, extent: Extent, unit: string, on?: MeasuredOn): number => {
  if (extent.value !== "infinite") return convertOver(system, extent, unit, on).value;
  const why = system.whyNotConvertible(extent.unit, unit);
  if (why !== undefined) throw new UnitError(why);
  return Number.POSITIVE_INFINITY;
};
