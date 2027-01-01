// @mark1russell7/algebra/structure: the durations, the instants, the calendar days and the intervals of time as data, with their laws and their maps.
/**
 * The entry `/structure` of the package: the types of the time in the form of a type library. The objects are plain data. They have the types
 * of `@mark1russell7/structures/catalog`, which reads them. The root entry and the entry `/clock` do not import this module.
 *
 * An instant and a calendar day are two types. An instant is a `bigint` on the time line. A day is a text of the calendar, and it has no
 * instant without a time zone.
 *
 * @packageDocumentation
 */
import { rationals } from "@mark1russell7/quantity";
import type { Amount, AmountGroup, AmountLattice, Decoded, Draw } from "@mark1russell7/quantity/structure";
import { amountsOf } from "@mark1russell7/quantity/structure";
import type { CivilDate } from "./clock.ts";
import { dateOfDay, dayNumber, instantNanos, instantText } from "./clock.ts";
import type { Duration, Instant, TimeInterval, TimeIntervals } from "./instants.ts";
import { dayStart, equalIntervals, intersectionOf, isTimeIntervals, shiftInstant, shiftIntervals, unionOf } from "./instants.ts";

export type { Duration, Instant, TimeInterval, TimeIntervals } from "./instants.ts";
export {
  dayIntervals,
  dayOf,
  dayStart,
  durationBetween,
  equalIntervals,
  intersectionOf,
  isTimeIntervals,
  shiftInstant,
  shiftIntervals,
  unionOf,
} from "./instants.ts";

const SECOND = 1_000_000_000n;
const HOUR = 3600n * SECOND;
const DAY = 24n * HOUR;

const isCount = (value: unknown): value is bigint => typeof value === "bigint";
const equalCounts = (a: bigint, b: bigint): boolean => a === b;
const notAfter = (a: bigint, b: bigint): boolean => a <= b;
const least = (a: bigint, b: bigint): bigint => (a <= b ? a : b);
const greatest = (a: bigint, b: bigint): bigint => (a >= b ? a : b);

/** A count of nanoseconds as a decimal text, because JSON has no integer of this size. */
const COUNT = /^(?:0|-?[1-9]\d*)$/;
const encodeCount = (count: bigint): string => count.toString();
const decodeCount = (json: unknown): Decoded<bigint> =>
  typeof json === "string" && COUNT.test(json) ? { tag: "ok", value: BigInt(json) } : { tag: "err", error: "a count of nanoseconds is the text of an integer" };
const FOREIGN_COUNTS = ["", "-0", "+1", "01", "1.5", "1n", " 1", "1e9", "PT1S", 1, null] as const;

const DURATION_EDGES: readonly Duration[] = [0n, 1n, -1n, SECOND, -SECOND, 23n * HOUR, DAY, 25n * HOUR, 7n * DAY];

/** This function draws a duration: an edge value, or a count of up to 400 years with nanoseconds. */
const sampleDuration = (random: Draw): Duration => {
  if (random.chance(0.2)) return random.pick(DURATION_EDGES);
  const seconds = random.pick([60, 86_400, 2 ** 31, 400 * 31_556_952]);
  return BigInt(random.int(-seconds, seconds)) * SECOND + BigInt(random.int(0, 999_999_999));
};

/** The domain of the durations. */
export const DURATIONS = {
  name: "Duration",
  description: "the durations, each as a whole count of nanoseconds with a sign",
  exact: true,
  equals: equalCounts as (a: Duration, b: Duration) => boolean,
  contains: isCount as (value: Duration) => boolean,
  sample: sampleDuration as (random: Draw) => Duration,
  show: (duration: Duration): string => `${duration} ns`,
} as const;

/** The durations as decimal texts of nanoseconds. */
export const DURATION_TEXT = {
  level: "codec",
  name: "Duration as text",
  carrier: DURATIONS as typeof DURATIONS,
  encode: { name: "encode", symbol: "encode", arity: 1, apply: encodeCount as (duration: Duration) => string },
  decode: { name: "decode", symbol: "decode", arity: 1, apply: decodeCount as (json: unknown) => Decoded<Duration> },
  foreign: FOREIGN_COUNTS as typeof FOREIGN_COUNTS,
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
} as const;

/** The commutative group of the durations under add. */
export const DURATION_ADD = {
  level: "group",
  name: "Duration (+)",
  carrier: DURATIONS as typeof DURATIONS,
  op: { name: "add", symbol: "+", arity: 2, apply: (a: Duration, b: Duration): Duration => a + b },
  identity: { name: "zero", symbol: "0", arity: 0, value: 0n as Duration },
  inverse: { name: "negate", symbol: "-", arity: 1, apply: (a: Duration): Duration => -a },
  claims: {
    closed: true,
    associative: true,
    commutative: true,
    leftIdentity: true,
    rightIdentity: true,
    inverseClosed: true,
    leftInverse: true,
    rightInverse: true,
  },
} as const;

/** The durations under the shorter of two, by their sign and size. */
export const DURATION_MIN = {
  level: "semigroup",
  name: "Duration (min)",
  carrier: DURATIONS as typeof DURATIONS,
  op: { name: "min", symbol: "∧", arity: 2, apply: least as (a: Duration, b: Duration) => Duration },
  claims: { closed: true, associative: true, commutative: true, idempotent: true },
} as const;

/** The durations under the longer of two, by their sign and size. */
export const DURATION_MAX = {
  level: "semigroup",
  name: "Duration (max)",
  carrier: DURATIONS as typeof DURATIONS,
  op: { name: "max", symbol: "∨", arity: 2, apply: greatest as (a: Duration, b: Duration) => Duration },
  claims: { closed: true, associative: true, commutative: true, idempotent: true },
} as const;

/** The total order of the durations. */
export const DURATION_LATTICE = {
  level: "lattice",
  name: "Duration (min, max)",
  carrier: DURATIONS as typeof DURATIONS,
  leq: { name: "leq", symbol: "≤", arity: 2, apply: notAfter as (a: Duration, b: Duration) => boolean },
  meet: DURATION_MIN as typeof DURATION_MIN,
  join: DURATION_MAX as typeof DURATION_MAX,
  claims: {
    reflexive: true,
    antisymmetric: true,
    transitive: true,
    total: true,
    meetAgrees: true,
    joinAgrees: true,
    meetAbsorbs: true,
    joinAbsorbs: true,
    distributive: true,
  },
} as const;

const TIME_AMOUNTS = amountsOf("s", "time");

const amountOfDuration = (duration: Duration): Amount => ({ value: rationals.rational(duration, SECOND), unit: "s" });

/** The way back of an amount of time. An amount that is not a whole count of nanoseconds has none. */
const durationOfAmount = ({ value }: Amount): Duration | undefined => {
  const nanos = rationals.mul(value, rationals.rational(SECOND));
  return nanos.d === 1n ? nanos.n : undefined;
};

/** The map from a duration to the exact amount of time of `@mark1russell7/quantity/structure`, in seconds. It keeps the sum, and it has no loss. */
export const DURATION_TO_AMOUNT = {
  level: "homomorphism",
  name: "Duration → time in s",
  carrier: DURATIONS as typeof DURATIONS,
  source: DURATION_ADD as typeof DURATION_ADD,
  target: TIME_AMOUNTS.structures[0] as AmountGroup,
  map: { name: "amount", symbol: "·ns", arity: 1, apply: amountOfDuration as (duration: Duration) => Amount },
  back: { name: "nanoseconds", symbol: "/ns", arity: 1, apply: durationOfAmount as (amount: Amount) => Duration | undefined },
  claims: { mapClosed: true, keepsOperations: true, keepsIdentities: true, keepsInverses: true, injective: true },
} as const;

/** The same map on the two orders. */
export const DURATION_TO_AMOUNT_ORDER = {
  level: "homomorphism",
  name: "Duration (≤) → time in s (≤)",
  carrier: DURATIONS as typeof DURATIONS,
  source: DURATION_LATTICE as typeof DURATION_LATTICE,
  target: TIME_AMOUNTS.structures[1] as AmountLattice,
  map: { name: "amount", symbol: "·ns", arity: 1, apply: amountOfDuration as (duration: Duration) => Amount },
  back: { name: "nanoseconds", symbol: "/ns", arity: 1, apply: durationOfAmount as (amount: Amount) => Duration | undefined },
  claims: { mapClosed: true, keepsOperations: true, keepsOrder: true, injective: true },
} as const;

const FIRST_DAY: CivilDate = "0001-01-01";
const LAST_DAY: CivilDate = "9999-12-31";
const [FIRST_COUNT, LAST_COUNT] = [dayNumber(FIRST_DAY) as number, dayNumber(LAST_DAY) as number];
/** The calendar of an RFC 3339 text in UTC: the years 1 to 9999. */
const [FIRST_INSTANT, END_INSTANT] = [BigInt(FIRST_COUNT) * DAY, BigInt(LAST_COUNT + 1) * DAY];

const INSTANT_EDGES: readonly Instant[] = [0n, -1n, 1n, FIRST_INSTANT, END_INSTANT - 1n];

/** This function draws an instant of the calendar: an edge value, or an instant of the years 1 to 9999. Most are in the years 1900 to 2100. */
const sampleCalendarInstant = (random: Draw): Instant => {
  if (random.chance(0.1)) return random.pick(INSTANT_EDGES);
  const [from, to] = random.chance(0.8) ? [-25_567, 47_482] : [FIRST_COUNT, LAST_COUNT];
  return BigInt(random.int(from, to)) * DAY + BigInt(random.int(0, 86_399)) * SECOND + BigInt(random.int(0, 999_999_999));
};

/** This function draws an instant. A small part of the samples is far out of the calendar, because the time line has no end. */
const sampleInstant = (random: Draw): Instant => (random.chance(0.05) ? BigInt(random.int(-1000, 1000)) * END_INSTANT : sampleCalendarInstant(random));

/** The domain of the instants: the full time line, with no first and no last instant. */
export const INSTANTS = {
  name: "Instant",
  description: "the instants, each as the count of nanoseconds from 1970-01-01T00:00:00Z with no leap seconds",
  exact: true,
  equals: equalCounts as (a: Instant, b: Instant) => boolean,
  contains: isCount as (value: Instant) => boolean,
  sample: sampleInstant as (random: Draw) => Instant,
  show: (instant: Instant): string => instantText(instant) ?? `${instant} ns from 1970`,
} as const;

/** The instants as decimal texts of nanoseconds from 1970. */
export const INSTANT_TEXT = {
  level: "codec",
  name: "Instant as text",
  carrier: INSTANTS as typeof INSTANTS,
  encode: { name: "encode", symbol: "encode", arity: 1, apply: encodeCount as (instant: Instant) => string },
  decode: { name: "decode", symbol: "decode", arity: 1, apply: decodeCount as (json: unknown) => Decoded<Instant> },
  foreign: FOREIGN_COUNTS as typeof FOREIGN_COUNTS,
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
} as const;

/** The domain of the instants that have an RFC 3339 text in UTC: the years 1 to 9999. */
export const CALENDAR_INSTANTS = {
  name: "Instant of the calendar",
  description: "the instants of the years 1 to 9999 in UTC",
  exact: true,
  equals: equalCounts as (a: Instant, b: Instant) => boolean,
  contains: (value: Instant): boolean => isCount(value) && value >= FIRST_INSTANT && value < END_INSTANT,
  sample: sampleCalendarInstant as (random: Draw) => Instant,
  show: (instant: Instant): string => instantText(instant) ?? `${instant} ns from 1970`,
} as const;

/** The instants of the calendar as RFC 3339 texts in UTC. The decoder accepts the one text that `instantText` gives. An instant out of the calendar has no text, and `encode` gives a `RangeError`. */
export const INSTANT_RFC3339 = {
  level: "codec",
  name: "Instant as RFC 3339",
  carrier: CALENDAR_INSTANTS as typeof CALENDAR_INSTANTS,
  encode: {
    name: "encode",
    symbol: "encode",
    arity: 1,
    apply: (instant: Instant): string => {
      const text = instantText(instant);
      if (text === undefined) throw new RangeError(`the instant ${instant} ns from 1970 is out of the years 1 to 9999: it has no RFC 3339 text`);
      return text;
    },
  },
  decode: {
    name: "decode",
    symbol: "decode",
    arity: 1,
    apply: (json: unknown): Decoded<Instant> => {
      const instant = typeof json === "string" ? instantNanos(json) : undefined;
      return instant === undefined || instantText(instant) !== json ? { tag: "err", error: "an instant is an RFC 3339 text in UTC, with Z" } : { tag: "ok", value: instant };
    },
  },
  foreign: [
    "",
    "2026-12-03",
    "2026-12-03T10:04:05",
    "2026-12-03T10:04:05+00:00",
    "2026-12-03T10:04:05.0Z",
    "2026-02-29T00:00:00Z",
    "2026-12-31T23:59:60Z",
    "0000-12-31T23:59:59Z",
    1_764_756_245,
    null,
  ],
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
} as const;

/** The instants under the earlier of two. */
export const INSTANT_MIN = {
  level: "semigroup",
  name: "Instant (earlier)",
  carrier: INSTANTS as typeof INSTANTS,
  op: { name: "earlier", symbol: "∧", arity: 2, apply: least as (a: Instant, b: Instant) => Instant },
  claims: { closed: true, associative: true, commutative: true, idempotent: true },
} as const;

/** The instants under the later of two. */
export const INSTANT_MAX = {
  level: "semigroup",
  name: "Instant (later)",
  carrier: INSTANTS as typeof INSTANTS,
  op: { name: "later", symbol: "∨", arity: 2, apply: greatest as (a: Instant, b: Instant) => Instant },
  claims: { closed: true, associative: true, commutative: true, idempotent: true },
} as const;

/** The total order of the instants. The instants have no sum: only a duration adds to an instant. */
export const INSTANT_LATTICE = {
  level: "lattice",
  name: "Instant (earlier, later)",
  carrier: INSTANTS as typeof INSTANTS,
  leq: { name: "not after", symbol: "≤", arity: 2, apply: notAfter as (a: Instant, b: Instant) => boolean },
  meet: INSTANT_MIN as typeof INSTANT_MIN,
  join: INSTANT_MAX as typeof INSTANT_MAX,
  claims: {
    reflexive: true,
    antisymmetric: true,
    transitive: true,
    total: true,
    meetAgrees: true,
    joinAgrees: true,
    meetAbsorbs: true,
    joinAbsorbs: true,
    distributive: true,
  },
} as const;

/** The action of the durations on the instants: an instant and a duration give an instant. */
export const INSTANT_SHIFT = {
  level: "action",
  name: "Duration (+) on Instant",
  carrier: INSTANTS as typeof INSTANTS,
  actor: DURATION_ADD as typeof DURATION_ADD,
  act: { name: "shift", symbol: "•", arity: 2, apply: shiftInstant as typeof shiftInstant },
  claims: { actionClosed: true, actionIdentity: true, actionAssociative: true },
} as const;

/** The day texts have a fixed width, thus the order of the texts is the order of the days. */
const dayNotAfter = (a: CivilDate, b: CivilDate): boolean => a <= b;

/** This function draws a day: an end of the calendar, or a day of the years 1 to 9999. Most are in the years 1900 to 2100. */
const sampleDay = (random: Draw): CivilDate => {
  if (random.chance(0.1)) return random.pick([FIRST_DAY, LAST_DAY, "1970-01-01", "2028-02-29"]);
  return dateOfDay(random.chance(0.8) ? random.int(-25_567, 47_482) : random.int(FIRST_COUNT, LAST_COUNT)) as CivilDate;
};

/** The domain of the calendar days. A day has no instant and no zone: it is a date on a calendar. */
export const DAYS = {
  name: "Day",
  description: "the days of the calendar from 0001-01-01 to 9999-12-31, with no time and no zone",
  exact: true,
  equals: (a: CivilDate, b: CivilDate): boolean => a === b,
  contains: (value: CivilDate): boolean => dayNumber(value) !== undefined,
  sample: sampleDay as (random: Draw) => CivilDate,
  show: (day: CivilDate): string => day,
} as const;

/** The days as texts `YYYY-MM-DD`. The decoder refuses the text of an instant. */
export const DAY_TEXT = {
  level: "codec",
  name: "Day as text",
  carrier: DAYS as typeof DAYS,
  encode: { name: "encode", symbol: "encode", arity: 1, apply: (day: CivilDate): CivilDate => day },
  decode: {
    name: "decode",
    symbol: "decode",
    arity: 1,
    apply: (json: unknown): Decoded<CivilDate> =>
      typeof json === "string" && dayNumber(json) !== undefined ? { tag: "ok", value: json } : { tag: "err", error: "a day is a real date YYYY-MM-DD" },
  },
  foreign: ["", "2026-2-3", "2026-02-29", "2026-13-01", "0000-12-31", "10000-01-01", "2026-12-03T00:00:00Z", " 2026-12-03", 20_261_203, null],
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
} as const;

/** The days under the earlier of two. The last day of the calendar changes nothing. */
export const DAY_MIN = {
  level: "monoid",
  name: "Day (earlier)",
  carrier: DAYS as typeof DAYS,
  op: { name: "earlier", symbol: "∧", arity: 2, apply: (a: CivilDate, b: CivilDate): CivilDate => (dayNotAfter(a, b) ? a : b) },
  identity: { name: "last day", symbol: "⊤", arity: 0, value: LAST_DAY as CivilDate },
  claims: { closed: true, associative: true, commutative: true, idempotent: true, leftIdentity: true, rightIdentity: true },
} as const;

/** The days under the later of two. The first day of the calendar changes nothing. */
export const DAY_MAX = {
  level: "monoid",
  name: "Day (later)",
  carrier: DAYS as typeof DAYS,
  op: { name: "later", symbol: "∨", arity: 2, apply: (a: CivilDate, b: CivilDate): CivilDate => (dayNotAfter(a, b) ? b : a) },
  identity: { name: "first day", symbol: "⊥", arity: 0, value: FIRST_DAY as CivilDate },
  claims: { closed: true, associative: true, commutative: true, idempotent: true, leftIdentity: true, rightIdentity: true },
} as const;

/** The total order of the days, with the two ends of the calendar. */
export const DAY_LATTICE = {
  level: "bounded-lattice",
  name: "Day (earlier, later)",
  carrier: DAYS as typeof DAYS,
  leq: { name: "not after", symbol: "≤", arity: 2, apply: dayNotAfter as (a: CivilDate, b: CivilDate) => boolean },
  meet: DAY_MIN as typeof DAY_MIN,
  join: DAY_MAX as typeof DAY_MAX,
  claims: {
    reflexive: true,
    antisymmetric: true,
    transitive: true,
    total: true,
    meetAgrees: true,
    joinAgrees: true,
    meetAbsorbs: true,
    joinAbsorbs: true,
    distributive: true,
  },
} as const;

/** The map from the days to their first instants in one time zone. */
export interface DayStarts {
  readonly level: "homomorphism";
  readonly name: string;
  readonly carrier: typeof DAYS;
  readonly source: typeof DAY_LATTICE;
  readonly target: typeof INSTANT_LATTICE;
  readonly map: { readonly name: string; readonly symbol: string; readonly arity: 1; readonly apply: (day: CivilDate) => Instant };
  readonly claims: { readonly mapClosed: true; readonly keepsOperations: true; readonly keepsOrder: true };
}

/**
 * This function gives the map from the days to their first instants in `zone`. There is no such map without a zone. The map keeps the order.
 * It does not claim that two days have two instants: `Pacific/Apia` skipped 2011-12-30, thus that day starts with the next one.
 *
 * @param zone - The IANA name of a time zone. Another text gives a `RangeError`.
 */
export const dayStartsIn = (zone: string): DayStarts => {
  const startOf = (day: CivilDate): Instant => {
    const start = dayStart(day, zone);
    if (start === undefined) throw new RangeError(`${String(day)} has no start in the zone ${zone}: one of the two is not correct`);
    return start;
  };
  startOf(FIRST_DAY);
  return {
    level: "homomorphism",
    name: `Day → Instant in ${zone}`,
    carrier: DAYS,
    source: DAY_LATTICE,
    target: INSTANT_LATTICE,
    map: { name: "start of the day", symbol: "start", arity: 1, apply: startOf },
    claims: { mapClosed: true, keepsOperations: true, keepsOrder: true },
  };
};

/** This function draws a set of up to four intervals near 2026. The ends are on a grid, thus many intervals touch or have common instants. */
const sampleIntervals = (random: Draw): TimeIntervals => {
  let intervals: TimeIntervals = [];
  for (let count = random.int(0, 4); count > 0; count -= 1) {
    const from = BigInt(20_454 * 24 + random.int(0, 48)) * HOUR;
    intervals = unionOf(intervals, [{ from, to: from + BigInt(random.int(1, 12)) * HOUR }]);
  }
  return intervals;
};

const isInterval = (value: unknown): value is TimeInterval =>
  typeof value === "object" && value !== null && isCount((value as TimeInterval).from) && isCount((value as TimeInterval).to);

/** The domain of the sets of instants that are lists of intervals. One interval is a list with one element. */
export const TIME_INTERVALS = {
  name: "TimeIntervals",
  description: "the finite unions of intervals of time, each interval with its start and without its end",
  exact: true,
  equals: equalIntervals as typeof equalIntervals,
  contains: (value: TimeIntervals): boolean => Array.isArray(value) && value.every(isInterval) && isTimeIntervals(value),
  sample: sampleIntervals as (random: Draw) => TimeIntervals,
  show: (intervals: TimeIntervals): string => `{${intervals.map(({ from, to }) => `[${INSTANTS.show(from)}, ${INSTANTS.show(to)})`).join(", ")}}`,
} as const;

/** This function reads one interval of JSON: the fields `from` and `to` as decimal texts, and no other field. */
const decodeInterval = (json: unknown): TimeInterval | undefined => {
  if (typeof json !== "object" || json === null || Object.keys(json).length !== 2) return undefined;
  const { from, to } = json as { from?: unknown; to?: unknown };
  const [start, end] = [decodeCount(from), decodeCount(to)];
  return start.tag === "ok" && end.tag === "ok" ? { from: start.value, to: end.value } : undefined;
};

/** The intervals as JSON: a list of `{ "from": "0", "to": "3600000000000" }`. The decoder refuses a list that is not the one list of its set. */
export const TIME_INTERVALS_JSON = {
  level: "codec",
  name: "TimeIntervals as JSON",
  carrier: TIME_INTERVALS as typeof TIME_INTERVALS,
  encode: {
    name: "encode",
    symbol: "encode",
    arity: 1,
    apply: (intervals: TimeIntervals): ReadonlyArray<{ readonly from: string; readonly to: string }> => intervals.map(({ from, to }) => ({ from: from.toString(), to: to.toString() })),
  },
  decode: {
    name: "decode",
    symbol: "decode",
    arity: 1,
    apply: (json: unknown): Decoded<TimeIntervals> => {
      const read = Array.isArray(json) ? json.map(decodeInterval) : [undefined];
      const intervals = read.filter((interval) => interval !== undefined);
      return intervals.length === read.length && isTimeIntervals(intervals)
        ? { tag: "ok", value: intervals }
        : { tag: "err", error: "the intervals are a list of from and to, in order, with a gap between two of them" };
    },
  },
  foreign: [
    null,
    {},
    [null],
    [{ from: "0" }],
    [{ from: 0, to: 1 }],
    [{ from: "0", to: "0" }],
    [{ from: "1", to: "0" }],
    [{ from: "0", to: "1", note: "" }],
    [
      { from: "0", to: "1" },
      { from: "1", to: "2" },
    ],
    [
      { from: "5", to: "6" },
      { from: "0", to: "1" },
    ],
  ],
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
} as const;

/** The intersection of the sets. It has no identity, because no finite interval has each instant. */
export const TIME_INTERSECTION = {
  level: "semigroup",
  name: "TimeIntervals (∩)",
  carrier: TIME_INTERVALS as typeof TIME_INTERVALS,
  op: { name: "intersection", symbol: "∩", arity: 2, apply: intersectionOf as typeof intersectionOf },
  claims: { closed: true, associative: true, commutative: true, idempotent: true },
} as const;

/** The union of the sets. The empty set changes nothing. */
export const TIME_UNION = {
  level: "monoid",
  name: "TimeIntervals (∪)",
  carrier: TIME_INTERVALS as typeof TIME_INTERVALS,
  op: { name: "union", symbol: "∪", arity: 2, apply: unionOf as typeof unionOf },
  identity: { name: "empty set", symbol: "∅", arity: 0, value: [] as TimeIntervals },
  claims: { closed: true, associative: true, commutative: true, idempotent: true, leftIdentity: true, rightIdentity: true },
} as const;

/** The lattice of the sets of instants under the intersection and the union. The order is the subset, and it is not total. */
export const TIME_INTERVALS_LATTICE = {
  level: "lattice",
  name: "TimeIntervals (∩, ∪)",
  carrier: TIME_INTERVALS as typeof TIME_INTERVALS,
  leq: {
    name: "subset",
    symbol: "⊆",
    arity: 2,
    apply: (a: TimeIntervals, b: TimeIntervals): boolean => a.every(({ from, to }) => b.some((outer) => outer.from <= from && to <= outer.to)),
  },
  meet: TIME_INTERSECTION as typeof TIME_INTERSECTION,
  join: TIME_UNION as typeof TIME_UNION,
  claims: {
    reflexive: true,
    antisymmetric: true,
    transitive: true,
    meetAgrees: true,
    joinAgrees: true,
    meetAbsorbs: true,
    joinAbsorbs: true,
    distributive: true,
  },
  refuted: [
    {
      law: "total",
      arguments: [[{ from: 0n, to: 1n }] as TimeIntervals, [{ from: 1n, to: 2n }] as TimeIntervals],
      note: "two intervals that touch: neither is in the other",
    },
  ],
} as const;

/** The action of the durations on the sets of instants. A move keeps each union. */
export const TIME_INTERVALS_SHIFT = {
  level: "action",
  name: "Duration (+) on TimeIntervals",
  carrier: TIME_INTERVALS as typeof TIME_INTERVALS,
  actor: DURATION_ADD as typeof DURATION_ADD,
  act: { name: "shift", symbol: "•", arity: 2, apply: shiftIntervals as typeof shiftIntervals },
  over: TIME_UNION as typeof TIME_UNION,
  claims: { actionClosed: true, actionIdentity: true, actionAssociative: true, actionDistributive: true },
} as const;

const UTC_DAY_STARTS: DayStarts = dayStartsIn("UTC");
const NEW_YORK_DAY_STARTS: DayStarts = dayStartsIn("America/New_York");
const BERLIN_DAY_STARTS: DayStarts = dayStartsIn("Europe/Berlin");
const SYDNEY_DAY_STARTS: DayStarts = dayStartsIn("Australia/Sydney");

/**
 * The types of this library. The function `checkPackage` of `@mark1russell7/structures/catalog` reads this list. The days have a map for UTC and
 * for three zones that change their clocks. `dayStartsIn` gives the map of each other zone.
 */
export const TYPES = [
  {
    name: "Duration",
    domain: DURATIONS as typeof DURATIONS,
    codecs: [DURATION_TEXT as typeof DURATION_TEXT],
    structures: [DURATION_ADD as typeof DURATION_ADD, DURATION_LATTICE as typeof DURATION_LATTICE],
    maps: [DURATION_TO_AMOUNT as typeof DURATION_TO_AMOUNT, DURATION_TO_AMOUNT_ORDER as typeof DURATION_TO_AMOUNT_ORDER],
  },
  {
    name: "Instant",
    domain: INSTANTS as typeof INSTANTS,
    codecs: [INSTANT_TEXT as typeof INSTANT_TEXT, INSTANT_RFC3339 as typeof INSTANT_RFC3339],
    structures: [INSTANT_LATTICE as typeof INSTANT_LATTICE, INSTANT_SHIFT as typeof INSTANT_SHIFT],
    maps: [],
  },
  {
    name: "Day",
    domain: DAYS as typeof DAYS,
    codecs: [DAY_TEXT as typeof DAY_TEXT],
    structures: [DAY_LATTICE as typeof DAY_LATTICE],
    maps: [UTC_DAY_STARTS as DayStarts, NEW_YORK_DAY_STARTS as DayStarts, BERLIN_DAY_STARTS as DayStarts, SYDNEY_DAY_STARTS as DayStarts],
  },
  {
    name: "TimeIntervals",
    domain: TIME_INTERVALS as typeof TIME_INTERVALS,
    codecs: [TIME_INTERVALS_JSON as typeof TIME_INTERVALS_JSON],
    structures: [TIME_INTERVALS_LATTICE as typeof TIME_INTERVALS_LATTICE, TIME_INTERVALS_SHIFT as typeof TIME_INTERVALS_SHIFT],
    maps: [],
  },
] as const;
