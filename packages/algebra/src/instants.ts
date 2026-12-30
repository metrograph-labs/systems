import type { CivilDate } from "./clock.ts";
import { dateOf, dayNumber, firstInstantOf } from "./clock.ts";

/** A duration is a whole count of nanoseconds. It has a sign: a negative duration goes back. The bigint has no limit and no rounding. */
export type Duration = bigint;

/**
 * An instant is a point on the time line: the count of nanoseconds from 1970-01-01T00:00:00Z, with no leap seconds. It has no zone and no
 * day. `instantNanos` of the entry `/clock` reads it from a text, and `instantText` writes it.
 */
export type Instant = bigint;

/** An interval of time: `from` is in it, and `to` is not. Thus an interval and the next one have no common instant. */
export interface TimeInterval {
  /** This instant is the first instant of the interval. */
  readonly from: Instant;
  /** This instant is the end. It is after `from`. */
  readonly to: Instant;
}

/**
 * A set of instants as a list of intervals, in order and with a gap between two of them. Each set has one list. The union of two intervals
 * with a gap is not one interval, thus a union gives a list. The empty list is the empty set.
 */
export type TimeIntervals = readonly TimeInterval[];

const DAY_MS = 86_400_000;
const MS = 1_000_000n;

/** This function moves an instant by a duration. The order of the arguments is the order of an action: the actor is first. */
export const shiftInstant = (by: Duration, instant: Instant): Instant => instant + by;

/** This function gives the duration that moves `from` to `to`. It is negative when `to` is before `from`. */
export const durationBetween = (from: Instant, to: Instant): Duration => to - from;

/** This function gives the first instant at which the clock of the zone shows a count of days from 1970-01-01, or a later time. */
const startOfDay = (day: number, zone: string): Instant | undefined => {
  const instant = firstInstantOf(day * DAY_MS, zone);
  return instant === undefined ? undefined : BigInt(instant) * MS;
};

/**
 * This function gives the first instant of a calendar day on the clock of `zone`. A change of the clock can skip 00:00, and the day then
 * starts at the end of the gap. A bad date or a bad zone gives `undefined`.
 */
export const dayStart = (day: CivilDate, zone: string): Instant | undefined => {
  const count = dayNumber(day);
  return count === undefined ? undefined : startOfDay(count, zone);
};

/** This function gives the calendar day that the clock of `zone` shows at an instant. A bad zone or an instant out of the calendar gives `undefined`. */
export const dayOf = (instant: Instant, zone: string): CivilDate | undefined => {
  // a bigint division goes to zero, and the millisecond of an instant before 1970 goes down
  const ms = Number((instant - (((instant % MS) + MS) % MS)) / MS);
  const day = dateOf(ms, zone);
  return day === undefined || dayNumber(day) === undefined ? undefined : day;
};

/**
 * This function gives the instants of a calendar day in `zone`: from its start to the start of the next day. The day of a change of the clock
 * has 23 or 25 hours in most zones. A day that the zone skipped gives an empty list. A bad date or a bad zone gives `undefined`.
 */
export const dayIntervals = (day: CivilDate, zone: string): TimeIntervals | undefined => {
  const count = dayNumber(day);
  if (count === undefined) return undefined;
  const [from, to] = [startOfDay(count, zone), startOfDay(count + 1, zone)];
  if (from === undefined || to === undefined) return undefined;
  return from < to ? [{ from, to }] : [];
};

/** This function tells if a list is the one list of its set. Each interval has an instant, and there is a gap before the next one. */
export const isTimeIntervals = (intervals: TimeIntervals): boolean =>
  intervals.every(({ from, to }, at) => {
    const before = intervals[at - 1];
    return from < to && (before === undefined || before.to < from);
  });

/**
 * This function gives the instants that are in one of two sets, or in the two. Two intervals that touch or that have common instants become
 * one. Two intervals with a gap stay two.
 */
export const unionOf = (a: TimeIntervals, b: TimeIntervals): TimeIntervals => {
  const joined: TimeInterval[] = [];
  for (const next of [...a, ...b].sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0))) {
    const last = joined.at(-1);
    if (last === undefined || last.to < next.from) joined.push(next);
    else if (last.to < next.to) joined[joined.length - 1] = { from: last.from, to: next.to };
  }
  return joined;
};

/** This function gives the instants that are in the two sets. Two intervals that only touch have no common instant. */
export const intersectionOf = (a: TimeIntervals, b: TimeIntervals): TimeIntervals => {
  const common: TimeInterval[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    const [x, y] = [a[i] as TimeInterval, b[j] as TimeInterval];
    const from = x.from > y.from ? x.from : y.from;
    const to = x.to < y.to ? x.to : y.to;
    if (from < to) common.push({ from, to });
    if (x.to < y.to) i += 1;
    else j += 1;
  }
  return common;
};

/** This function moves each interval of a set by a duration. */
export const shiftIntervals = (by: Duration, intervals: TimeIntervals): TimeIntervals =>
  intervals.map(({ from, to }) => ({ from: from + by, to: to + by }));

/** This function tells if two sets have the same instants. */
export const equalIntervals = (a: TimeIntervals, b: TimeIntervals): boolean =>
  a.length === b.length && a.every(({ from, to }, at) => from === b[at]?.from && to === b[at]?.to);
