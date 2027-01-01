// @mark1russell7/quantity: amounts in typed units, and exact arithmetic on them.
//
// A unit resolves from its spelling into an exponent vector over seven bases (time, length, mass,
// temperature, data, money, current), an exact rational factor, and what it counts. A kind names a
// dimension that a schema can ask for. Conversions are exact for decimal inputs, so money adds to
// the cent and 7875 s is exactly 131.25 min.
//
// This entry does not import zod. The schemas are in the entry "@mark1russell7/quantity/schema":
// a bundle that uses only the amounts does not get zod (approximately 95 kB of gzip).

export type { Rational } from "@mark1russell7/rational";
// the exact arithmetic itself, for an engine that computes with amounts
export * as rationals from "@mark1russell7/rational";
export type { Atom, Base, Kind, Vector } from "./units.ts";
export {
  ATOMS,
  BASES,
  DIMENSIONLESS_ATOMS,
  FREQUENCY_ATOMS,
  KINDS,
  KIND_NAMES,
  SPELLINGS,
  TIME_ATOMS,
  UNITS,
  atomBySymbol,
  lookupAtom,
} from "./units.ts";
export type { UnitSystem } from "./system.ts";
export { unitSystem } from "./system.ts";
export type { Component, Unit, UnitErrorCode } from "./parse.ts";
export {
  UnitError,
  atomAbove,
  canonicalUnit,
  convertExact,
  convertible,
  divideUnits,
  factorOf,
  isCanonicalUnit,
  kindOf,
  multiplyUnits,
  parseUnit,
  sameVector,
  tryParseUnit,
  unitErrorCode,
  unitKey,
  whyNotConvertible,
} from "./parse.ts";
export type { Extent, MeasuredOn, PairChoice, PairOperation, Quantity, Statistic, Unbounded, Unknown } from "./quantity.ts";
export {
  STATISTICS,
  add,
  compare,
  convert,
  divide,
  hasValueIn,
  isQuantity,
  isUnbounded,
  kindOfQuantity,
  limitIn,
  max,
  mean,
  min,
  multiply,
  quantity,
  ratio,
  round,
  scale,
  sub,
  sum,
  toNanoseconds,
  unbounded,
  valueIn,
} from "./quantity.ts";
export type { AmountPart, FormatOptions, Plurals, Scale, ScaleCompound, ScaleStep, ShowOptions } from "./format.ts";
export {
  BITS_1000,
  BITS_PER_SECOND_1000,
  BYTES_1000,
  BYTES_1024,
  DURATION_MS,
  DURATION_NS,
  format,
  formatDuration,
  formatOnScale,
  formatOnScaleToParts,
  formatToParts,
  formatUnit,
} from "./format.ts";
export { parseQuantity } from "./read.ts";
export type { DataUnit, TimeUnit } from "./symbols.ts";
export { DATA_UNIT_SYMBOLS, TIME_UNIT_SYMBOLS, isInUnits, unitsOfKind } from "./symbols.ts";
