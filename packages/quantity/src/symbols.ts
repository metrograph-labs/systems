// The symbols of the units of one kind, as types and as lists. A function with a parameter `Quantity<TimeUnit>` takes only a time.
import { tryParseUnit } from "./parse.ts";
import type { Quantity } from "./quantity.ts";
import { isQuantity } from "./quantity.ts";
import type { Kind } from "./units.ts";
import { ATOMS } from "./units.ts";

/** This list has the symbols of the units of time, from the smallest to the largest, then the jiffy of a kernel. */
export const TIME_UNIT_SYMBOLS = ["ns", "us", "ms", "s", "min", "h", "d", "wk", "mo", "yr", "jiffy"] as const;

/** This type is the symbol of a unit of time. A `Quantity<TimeUnit>` is a time, and the compiler refuses a length for it. */
export type TimeUnit = (typeof TIME_UNIT_SYMBOLS)[number];

/** This list has the symbols of the units of data: the bits and the bytes, with their prefixes. */
export const DATA_UNIT_SYMBOLS = [
  "bit",
  "kbit",
  "Mbit",
  "Gbit",
  "Tbit",
  "B",
  "kB",
  "MB",
  "GB",
  "TB",
  "PB",
  "KiB",
  "MiB",
  "GiB",
  "TiB",
  "PiB",
] as const;

/** This type is the symbol of a unit of data. */
export type DataUnit = (typeof DATA_UNIT_SYMBOLS)[number];

/**
 * This function tells if a value is an amount in one of some units, and it gives the amount that type:
 * `isInUnits(amount, TIME_UNIT_SYMBOLS)` makes a `Quantity<TimeUnit>`. It converts nothing. A value that is no quantity gives false.
 *
 * @param value - An amount, or a value from data
 * @param units - The symbols of the units, for example `["ms", "s"] as const`
 */
export const isInUnits = <U extends string>(value: unknown, units: readonly U[]): value is Quantity<U> =>
  isQuantity(value) && (units as readonly string[]).includes(value.unit);

/**
 * This function gives the symbols of the units of a kind, in the order of the table: `unitsOfKind("data")` starts with `bit`. A page can show them
 * as the choices of a field. The list has the units with one factor. A kind with no such unit, for example `speed`, gives an empty list.
 */
export const unitsOfKind = (kind: Kind | "derived"): readonly string[] =>
  ATOMS.filter(({ symbol }) => tryParseUnit(symbol)?.kind === kind).map(({ symbol }) => symbol);
