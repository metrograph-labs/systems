// The text of a unit: its limits, its grammar, and how it shows in a message. Each module of the package uses these rules.

/** This word names the cause of a refusal. A program reads it with `unitErrorCode`, and a person reads the message. */
export type UnitErrorCode =
  /** The text names no unit of the table. */
  | "unknown-unit"
  /** The text names a unit, and it is not the canonical spelling. */
  | "not-canonical"
  /** The two units do not convert to each other. */
  | "not-convertible"
  /** A logarithmic level has no such result. */
  | "level"
  /** An absolute temperature has no such result. */
  | "offset"
  /** The size of the unit depends on a fact that the caller did not give, for example the HZ of the kernel. */
  | "parameter"
  /** The text or the exponents of the unit are above a limit. */
  | "limit"
  /** The list of the amounts is empty. */
  | "empty"
  /** The amount is no whole number of the unit. */
  | "inexact"
  /** The refusal has no code of its own. */
  | "refused";

/** Each copy of the package gives this mark to its errors, because `instanceof` is false for the class of a different copy. */
const MARK: unique symbol = Symbol.for("@mark1russell7/quantity/UnitError") as never;

/** This error refuses a unit, or an operation that a unit does not have. A number that is refused gives a `RangeError`. */
export class UnitError extends Error {
  override readonly name = "UnitError";
  /** This word is the cause, for a program. */
  readonly code: UnitErrorCode;

  constructor(message: string, code: UnitErrorCode = "refused") {
    super(message);
    this.code = code;
    Object.defineProperty(this, MARK, { value: true });
  }
}

/**
 * This function gives the code of a `UnitError`, or undefined for each other value. It also reads the error of a different copy of the
 * package, for which `instanceof UnitError` is false.
 */
export const unitErrorCode = (error: unknown): UnitErrorCode | undefined =>
  typeof error === "object" && error !== null && MARK in error ? (error as unknown as UnitError).code : undefined;

/**
 * This number is the largest sum of the exponents of a unit, each without its sign. A unit of a quantity has a sum
 * below 10. The exact factor of a unit has more digits for each step of an exponent. Without a limit, a short text,
 * for example `km^1000000000`, stops the process for seconds.
 */
export const MAX_EXPONENTS = 99;

/** This number is the most characters of the text of a unit. The longest unit of a table has fewer than 30. */
export const MAX_UNIT_TEXT = 256;

/** This number is the most characters of the name in braces. */
const MAX_ANNOTATION = 64;

/** This number is the most characters of a refused text that a message shows. */
const MAX_SHOWN = 60;

const ANNOTATION = /^[A-Za-z0-9%](?:[A-Za-z0-9 _.%-]*[A-Za-z0-9_.%-])?$/;

/** This function tells if a text, with no space at its ends, can stand in braces as the name of a counted thing. */
export const isAnnotation = (text: string): boolean => text.length <= MAX_ANNOTATION && ANNOTATION.test(text);

/** This function writes the factors above the slash and below it as one text: `m`, `/s`, `kcal/(h·kg)`. */
export const joinFactors = (top: readonly string[], bottom: readonly string[]): string =>
  bottom.length === 0 ? top.join("·") : `${top.join("·")}/${bottom.length > 1 ? `(${bottom.join("·")})` : bottom.join("")}`;

/** This function writes a factor with its power: `m^2`, and `m` for the power 1. */
export const powerText = (factor: string, power: number | bigint): string => (power === 1 || power === 1n ? factor : `${factor}^${power}`);

/**
 * This function gives a text from an input as a message shows it. It has at most 60 characters, and each control character is an
 * escape of JSON.
 * Thus an input cannot fill a log or write a false line into it.
 */
export const shownText = (text: string): string => {
  const cut = text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text;
  return cut.replaceAll(/[\p{C}\p{Zl}\p{Zp}]/gu, (char) =>
    [...Array(char.length).keys()].map((at) => `\\u${char.charCodeAt(at).toString(16).padStart(4, "0")}`).join(""),
  );
};

/** This number is the most entries of a cache. An input can name a new unit in each request, thus a cache has a limit. */
export const MAX_CACHED = 10_000;

/** This function keeps a value in a cache, and gives the value. A full cache becomes empty first: the next calls fill it again. */
export const keep = <K, V>(cache: Map<K, V>, key: K, value: V): V => {
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(key, value);
  return value;
};
