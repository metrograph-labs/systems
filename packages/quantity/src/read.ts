// The reader of an amount from a text. It is the other direction of `format`.
import * as q from "@mark1russell7/rational";
import type { Rational } from "@mark1russell7/rational";
import { convertExact, tryParseUnit, whyNotConvertible } from "./parse.ts";
import type { Quantity } from "./quantity.ts";
import { lookupAtom } from "./units.ts";

/** This number is the most characters of the text of an amount: a unit has 256 at most, and the rest is for the number. */
const MAX_TEXT = 320;

/** A number with no sign: groups of three digits with commas, or digits with no comma, then decimals and a power of 10. */
const NUMBER = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?/y;

/** The unit of one part of a compound: it ends at a space or at a digit. */
const PART_UNIT = /\s*([^\s\d]+)(?:\s+|$)/y;

/** A number, and the place of the text after it. */
interface Digits {
  readonly value: number;
  readonly end: number;
}

const numberAt = (text: string, from: number): Digits | undefined => {
  NUMBER.lastIndex = from;
  const [digits] = NUMBER.exec(text) ?? [];
  if (digits === undefined) return undefined;
  const end = from + digits.length;
  // "1,5" and "1.2.3" are no numbers of this format: the digits must not go on after the number
  return /[\d.,]/.test(text.charAt(end)) ? undefined : { value: Number(digits.replaceAll(",", "")), end };
};

/** This function gives the amount of one number and the text of its unit. The text "% of 1RM" is the form of `%{1RM}` in a text. */
const single = (value: number, unitText: string): Quantity | undefined => {
  const share = /^% of ([^{}]+)$/.exec(unitText)?.[1];
  // a number with no unit is a plain number
  const spelling = unitText === "" ? "ratio" : share === undefined ? unitText : `%{${share}}`;
  if (/^\d/.test(spelling)) return undefined;
  const unit = tryParseUnit(spelling)?.symbol;
  return unit === undefined ? undefined : { value, unit };
};

/** This function gives the amount of a compound: whole numbers of units that go down, and a last number that can have decimals. */
const compound = (text: string): Quantity | undefined => {
  let total: Rational = q.ZERO;
  let last: string | undefined;
  for (let at = 0; at < text.length; at = PART_UNIT.lastIndex) {
    const digits = numberAt(text, at);
    if (digits === undefined || !Number.isFinite(digits.value)) return undefined;
    PART_UNIT.lastIndex = digits.end;
    const spelling = PART_UNIT.exec(text)?.[1];
    const unit = spelling === undefined ? undefined : tryParseUnit(spelling);
    if (unit === undefined || unit.offset !== undefined || unit.log || unit.param !== undefined) return undefined;
    if (last !== undefined) {
      if (whyNotConvertible(last, unit.symbol) !== undefined || !q.isInteger(total)) return undefined;
      const size = convertExact(q.ONE, last, unit.symbol);
      if (q.compare(size, q.ONE) <= 0) return undefined;
      total = q.mul(total, size);
    }
    total = q.add(total, q.fromNumber(digits.value));
    last = unit.symbol;
  }
  return last === undefined ? undefined : { value: q.toNumber(total), unit: last };
};

const amountIn = (text: string): Quantity | undefined => {
  // a currency leads its number: $1,234.56/mo
  const money = lookupAtom(text.charAt(0));
  const isLed = money?.vector.money === 1;
  const digits = numberAt(text, isLed ? 1 : 0);
  if (digits === undefined) return undefined;
  const rest = text.slice(digits.end).trim();
  if (isLed) return rest === "" || rest.startsWith("/") ? single(digits.value, `${money.symbol}${rest}`) : undefined;
  return single(digits.value, rest) ?? compound(text);
};

/**
 * This function reads an amount from a text: "1.5 KiB", "$1,234.56/mo", "34.5%", "72°F", "120/min". It also reads a compound: "2 h 11 min 15 s",
 * "2 days 3 h", "5 ft 10 in". A text that is no amount gives undefined. It is the other direction of `format`,
 * `formatOnScale` and `formatDuration`. The amount is the shown amount, thus the digits that a rounding took away do not come back.
 *
 * - The unit of the result is canonical: "2 hours" gives `h`. A compound is in its smallest unit: "2 min 5 s" gives 125 `s`.
 * - A number with no unit gives `ratio`. `format` shows a `count` in the same form, thus a text cannot tell one from the other.
 * - A counted thing reads only with its braces: "12 {rep}". The text "12 reps" gives undefined, because a word that is no unit can be an error.
 * - The number has the format of en-US, as in `format`: "1,234.5". The text "1.234,5" gives undefined.
 * - An amount with no limit ("∞ s") gives undefined, because it is no quantity.
 * - A text with more than 320 characters gives undefined.
 */
export const parseQuantity = (text: string): Quantity | undefined => {
  if (text.length > MAX_TEXT) return undefined;
  const trimmed = text.trim();
  const sign = /^[+\-\u2212]/.exec(trimmed)?.[0];
  const amount = amountIn(sign === undefined ? trimmed : trimmed.slice(1));
  if (amount === undefined || !Number.isFinite(amount.value)) return undefined;
  return sign === undefined || sign === "+" || amount.value === 0 ? amount : { value: -amount.value, unit: amount.unit };
};
