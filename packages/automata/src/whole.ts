/**
 * These functions read and write whole numbers for the laws of this package. A law computes with
 * `bigint`, thus no step of it rounds. Each function stops on a value that is not in its range.
 */

export const NSEC_PER_SEC = 1_000_000_000n;

/** This function gives a count of 0 or more. */
export const count = (value: number, what: string): bigint => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a count: ${value}`);
  return BigInt(value);
};

/** This function gives an integer, which can be negative. */
export const signed = (value: number, what: string): bigint => {
  if (!Number.isSafeInteger(value)) throw new Error(`${what} is not an integer: ${value}`);
  return BigInt(value);
};

/** This function gives a count of 1 or more. */
export const positive = (value: number, what: string): bigint => {
  const result = count(value, what);
  if (result === 0n) throw new Error(`${what} is 0`);
  return result;
};

/** This function gives the number of a whole result that a double holds with no loss. */
export const safe = (value: bigint, what: string): number => {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error(`${what} is not a safe count: ${value}`);
  return result;
};

/** This function divides two counts and rounds up. */
export const ceilDiv = (numerator: bigint, denominator: bigint): bigint => (numerator + denominator - 1n) / denominator;
