// @mark1russell7/quantity/time: the units of time, of frequency and the units with no dimension.
//
// This entry converts times, rates and counts exactly, as the root entry does, but its table has
// only these units. A bundle that converts only times and counts uses this entry, because it does not
// get the full table of the root entry. A spelling of a unit outside the table (m, kB, USD) gives a
// UnitError here.

import type { Rational } from "@mark1russell7/rational";
import type { Kind } from "./dimensions.ts";
import type { Extent, Quantity } from "./quantity.ts";
import type { MeasuredOn, Unit, UnitSystem } from "./system.ts";
import { unitSystem } from "./system.ts";
import { DIMENSIONLESS_ATOMS, FREQUENCY_ATOMS, TIME_ATOMS, TIME_SPELLINGS } from "./time-atoms.ts";
import { convertOver, limitOver } from "./values.ts";

export type { Rational } from "@mark1russell7/rational";
// the exact arithmetic itself, for an engine that computes with amounts
export * as rationals from "@mark1russell7/rational";
export type { Atom, Base, Kind, Vector } from "./dimensions.ts";
export type { Component, MeasuredOn, Unit, UnitErrorCode, UnitSystem } from "./system.ts";
export { UnitError, sameVector, unitErrorCode, unitSystem } from "./system.ts";
export type { Extent, Quantity, Unbounded } from "./quantity.ts";
export { DIMENSIONLESS_ATOMS, FREQUENCY_ATOMS, TIME_ATOMS, TIME_SPELLINGS } from "./time-atoms.ts";

/** This is the unit system of the times, the frequencies and the units with no dimension. */
export const TIME_UNITS: UnitSystem = unitSystem(
  [...TIME_ATOMS, ...FREQUENCY_ATOMS, ...DIMENSIONLESS_ATOMS],
  TIME_SPELLINGS,
);

/** This function resolves a unit of the table of this entry from its spelling. */
export const parseUnit: (spelling: string) => Unit = TIME_UNITS.parseUnit;

/** This function gives the unit of a spelling, or undefined when the spelling names no unit of this table. */
export const tryParseUnit: (spelling: string) => Unit | undefined = TIME_UNITS.tryParseUnit;

/** This function tells if stored data can have this spelling. Only the canonical spelling is correct. */
export const isCanonicalUnit: (spelling: string) => boolean = TIME_UNITS.isCanonicalUnit;

/** This function gives the canonical spelling of a unit: "hr" is "h". */
export const canonicalUnit: (spelling: string) => string = TIME_UNITS.canonicalUnit;

/** This function gives one text for each unit, whatever the order of its factors, as `unitKey` of the root entry does. */
export const unitKey: (spelling: string) => string = TIME_UNITS.unitKey;

/** This function gives the kind of a unit from its dimensions only, as `kindOf` of the root entry does. */
export const kindOf: (spelling: string) => Kind | "derived" = TIME_UNITS.kindOf;

/** This function gives the reason that `from` cannot become `to`, or undefined when it can. */
export const whyNotConvertible: (from: string, to: string) => string | undefined =
  TIME_UNITS.whyNotConvertible;

/** This function tells if `from` can become `to`. A spelling that names no unit of this table gives false, not an error. */
export const convertible: (from: string, to: string) => boolean = TIME_UNITS.convertible;

/** This function converts a value in one unit, exactly, into another unit. */
export const convertExact: (
  value: Rational,
  from: string,
  to: string,
  on?: MeasuredOn,
) => Rational = TIME_UNITS.convertExact;

/**
 * This function gives the number that one `from` is in `to`, as a double: `factorOf("h", "s")` is 3600. It keeps the factor of each
 * pair, thus a loop over many amounts converts each pair one time.
 */
export const factorOf: (from: string, to: string) => number = TIME_UNITS.factorOf;

/** This function converts an amount into another unit of this table, as `convert` of the root entry does. */
export const convert = (amount: Quantity, to: string, on?: MeasuredOn): Quantity => convertOver(TIME_UNITS, amount, to, on);

/** This function gives the number that an amount is in a unit of this table. */
export const valueIn = (amount: Quantity, unit: string, on?: MeasuredOn): number =>
  convert(amount, unit, on).value;

/**
 * This function gives the number that an extent is in a unit, and `Infinity` for an extent with no limit. A timer, a cap and a
 * comparison take this number as it is. A unit that the extent does not convert to gives a `UnitError`, also with no limit.
 */
export const limitIn = (extent: Extent, unit: string, on?: MeasuredOn): number =>
  limitOver(TIME_UNITS, extent, unit, on);

/** This function gives the canonical spelling of the product of two units of this table, as `multiplyUnits` of the root entry does. */
export const multiplyUnits: (a: string, b: string) => string = TIME_UNITS.multiplyUnits;

/** This function gives the canonical spelling of the quotient of two units of this table: `a` divided by `b`. */
export const divideUnits: (a: string, b: string) => string = TIME_UNITS.divideUnits;
