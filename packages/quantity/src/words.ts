// The words of the units, as data: the format reads them, and it has no word of its own. A topic that needs more words gives them to the
// format with the option `plurals`.

/** The units of the calendar read as words next to an amount: 6 days, a week, 3 months, 2 years. */
export const SPOKEN: Readonly<Record<string, readonly [one: string, many: string]>> = {
  d: ["day", "days"],
  wk: ["week", "weeks"],
  mo: ["month", "months"],
  yr: ["year", "years"],
};

/** People know these compounds by another name: a wind speed reads "mph", not "mi/h". */
export const SAID: Readonly<Record<string, string>> = { "mi/h": "mph" };

/** These names of a counted thing read the same for many: two each, five large, three whole. */
export const SAME_FOR_MANY: ReadonlySet<string> = new Set(["each", "whole", "large", "medium", "small", "extra large", "jumbo"]);
