import type { Rational } from "@mark1russell7/rational";
import { ONE, div } from "@mark1russell7/rational";
import type { Atom, Vector } from "./dimensions.ts";
import { atom, decimal as r } from "./dimensions.ts";
import { prefixed } from "./prefixes.ts";

const T: Vector = { time: 1 };
const PER_T: Vector = { time: -1 };
const NONE: Vector = {};

/** This is the mean Gregorian year. A month is exactly a twelfth of it, thus USD/mo × 12 is USD/yr. */
const YEAR: Rational = r("31556952");

const SECOND = atom("s", "second", T, ONE, { aliases: ["sec", "secs", "second", "seconds"] });
const HERTZ = atom("Hz", "hertz", PER_T, ONE, { aliases: ["hertz"] });

/** These are the units of time. A jiffy is 1/HZ seconds, thus its conversion needs the HZ of the kernel. */
export const TIME_ATOMS: readonly Atom[] = [
  ...prefixed(SECOND, ["n", "u", "m"], { n: ["nsec"], u: ["usec"], m: ["msec"] }),
  SECOND,
  atom("min", "minute", T, r("60"), { aliases: ["mins", "minute", "minutes"] }),
  atom("h", "hour", T, r("3600"), { aliases: ["hr", "hrs", "hour", "hours"] }),
  atom("d", "day", T, r("86400"), { aliases: ["day", "days"] }),
  atom("wk", "week", T, r("604800"), { aliases: ["week", "weeks"] }),
  atom("mo", "month", T, div(YEAR, r("12")), { aliases: ["month", "months"] }),
  atom("yr", "year", T, YEAR, { aliases: ["year", "years"] }),
  atom("jiffy", "jiffy", T, ONE, { param: "hz", aliases: ["jiffies"] }),
];

/** These are the units of frequency, and the counts per time that say what they count. */
export const FREQUENCY_ATOMS: readonly Atom[] = [
  // the deviation of the frequency of a grid from 50 or 60 Hz is a few mHz
  ...prefixed(HERTZ, ["m"]),
  HERTZ,
  ...prefixed(HERTZ, ["k", "M", "G", "T"]),
  atom("bpm", "beats per minute", PER_T, div(ONE, r("60")), { counts: "beat", aliases: ["beats per minute"] }),
];

/** These are the units with no dimension: a count, a ratio and a level. */
export const DIMENSIONLESS_ATOMS: readonly Atom[] = [
  atom("count", "count", NONE, ONE),
  // a plain ratio: 1.32 of a detour, 3.5 of a speed-up. It is 100 %, and it is not a count.
  atom("ratio", "ratio", NONE, ONE, { share: true }),
  atom("%", "percent", NONE, r("0.01"), { share: true, aliases: ["percent", "pct"] }),
  atom("ppm", "part per million", NONE, r("1e-6"), { share: true, aliases: ["part per million", "parts per million"] }),
  atom("ppb", "part per billion", NONE, r("1e-9"), { share: true, aliases: ["part per billion", "parts per billion"] }),
  atom("dBA", "A-weighted decibel", NONE, ONE, { log: true, aliases: ["dBASPL", "A-weighted decibel"] }),
  // a level with no weighting: it converts only to itself, as dBA does
  atom("dB", "decibel", NONE, ONE, { log: true, aliases: ["decibel", "decibels"] }),
];

/** These are the whole spellings of other systems that name units of the three tables above. */
export const TIME_SPELLINGS: Readonly<Record<string, string>> = {
  "beats/min": "bpm",
  "dB(A)": "dBA",
  // UCUM and OpenTelemetry write 1 for a ratio with no unit
  "1": "ratio",
};
