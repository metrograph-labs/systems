// @mark1russell7/algebra/cron: a cron expression as data, and the fire times of its schedule. Each
// function is pure, and it does not throw. The entry imports only the clock entry, thus a client in
// a browser can use it.
//
// The parser reads the form of POSIX and of Vixie cron, with 5 fields: the minute, the hour, the day
// of the month, the month and the day of the week.
//
// - A field is `*`, a value, a range `a-b`, or a list of them with `,` between them.
// - A step `/n` goes after `*` or after a range: `*/15`, `10-50/10`.
// - A month is a number from 1 to 12 or a name from `JAN` to `DEC`. A day of the week is a number
//   from 0 to 7 or a name from `SUN` to `SAT`. The numbers 0 and 7 are Sunday.
// - The macros are `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight` and `@hourly`.
//
// The parser refuses a field of seconds or of years, and the Quartz forms `?`, `L`, `W` and `#`.

import { firstInstantOf, instantsOf, localTime, offsetChanges } from "./clock.ts";

/** The name of a field of a cron expression. The fields of an expression are in this order. */
export type CronFieldName = "minute" | "hour" | "day" | "month" | "weekday";

/**
 * A cron schedule as data, thus a configuration can hold it. `parseCron` makes it from a text. Each
 * list has the values of one field, in order.
 *
 * A time matches the schedule when its minute, its hour and its month are in the lists, and its day
 * matches. The rule of the day is the rule of Vixie cron:
 *
 * - With a star in the day field or in the weekday field, the day must be in the two lists.
 * - With no star in these two fields, a day in one of the two lists is sufficient. Thus
 *   `0 0 1,15 * 5` matches the 1st, the 15th and each Friday.
 */
export interface Cron {
  /** The minutes, from 0 to 59. */
  readonly minutes: readonly number[];
  /** The hours, from 0 to 23. */
  readonly hours: readonly number[];
  /** The days of the month, from 1 to 31. */
  readonly days: readonly number[];
  /** The months, from 1 (January) to 12. */
  readonly months: readonly number[];
  /** The days of the week, from 0 (Sunday) to 6 (Saturday). */
  readonly weekdays: readonly number[];
  /**
   * The fields that start with `*` in the text, in the order of the fields. A `*` with a step is
   * also a star, as in Vixie cron. Thus a step of 2 days with the weekday 1 matches only a Monday
   * with an odd day of the month.
   */
  readonly stars: readonly CronFieldName[];
}

/** The result of `parseCron` for a text that is a cron expression. */
export interface CronParsed {
  readonly ok: true;
  readonly cron: Cron;
}

/** The result of `parseCron` for a text that is not a cron expression. */
export interface CronRefused {
  readonly ok: false;
  /** The reason, as a sentence for a person. */
  readonly why: string;
  /** The index in the text of the first character of the bad part. It is absent when no part is bad by itself. */
  readonly at?: number | undefined;
}

/** The result of `parseCron`: the schedule, or the reason that the text is not a cron expression. */
export type CronResult = CronParsed | CronRefused;

/** The options of `nextFire`. */
export interface CronOptions {
  /**
   * The IANA name of the time zone of the schedule, for example `America/New_York`. The fields are
   * then the time on the wall of that zone. Without a zone, the fields are in UTC.
   */
  readonly zone?: string | undefined;
}

/** The options of `fireTimes`. */
export interface FireTimesOptions extends CronOptions {
  /** The maximum count of fire times: a whole number of 0 or more. The default is 1,000. */
  readonly limit?: number | undefined;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The first and the last instant of a date are this count of milliseconds from the epoch. */
const INSTANT_MAX = 8.64e15;
/** The longest text of an expression, in characters. A longer text from configuration input is not an expression. */
const CRON_TEXT_MAX = 1000;
const FIRE_TIMES_LIMIT = 1000;

interface FieldSpec {
  readonly name: CronFieldName;
  readonly label: string;
  /** The values that the field takes, as words for a reason. */
  readonly what: string;
  readonly low: number;
  readonly high: number;
  /** The names of the values, in small letters. The first name is the value `low`. */
  readonly names: readonly string[];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const FIELDS: readonly FieldSpec[] = [
  { name: "minute", label: "minute", what: "a minute from 0 to 59", low: 0, high: 59, names: [] },
  { name: "hour", label: "hour", what: "an hour from 0 to 23", low: 0, high: 23, names: [] },
  { name: "day", label: "day of the month", what: "a day of the month from 1 to 31", low: 1, high: 31, names: [] },
  { name: "month", label: "month", what: "a month from 1 to 12 or from JAN to DEC", low: 1, high: 12, names: MONTHS },
  { name: "weekday", label: "day of the week", what: "a day of the week from 0 to 7 or from SUN to SAT", low: 0, high: 7, names: WEEKDAYS },
];

const FIELD_LIST = "minute, hour, day of the month, month and day of the week";

/** Each macro is the text of its 5 fields. */
const MACROS: ReadonlyMap<string, string> = new Map([
  ["@yearly", "0 0 1 1 *"],
  ["@annually", "0 0 1 1 *"],
  ["@monthly", "0 0 1 * *"],
  ["@weekly", "0 0 * * 0"],
  ["@daily", "0 0 * * *"],
  ["@midnight", "0 0 * * *"],
  ["@hourly", "0 * * * *"],
]);

/** A value of the Quartz forms: the last day `L`, the nearest weekday `15W`, and the last weekday `5L` or `LW`. */
const QUARTZ_VALUE = /^(?:l|lw|\d+l|\d+w)$/i;

const refused = (why: string, at?: number): CronRefused => (at === undefined ? { ok: false, why } : { ok: false, why, at });

/** The value of a number or of a name in a field. A text that is not a value of the field gives `undefined`. */
const valueOf = (field: FieldSpec, text: string): number | undefined => {
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    return value >= field.low && value <= field.high ? value : undefined;
  }
  const index = field.names.indexOf(text.toLowerCase());
  return index < 0 ? undefined : field.low + index;
};

/** The values of one item of the list of a field, or the reason that the item is bad. */
const itemValues = (field: FieldSpec, item: string): number[] | string => {
  const start = `The ${field.label} field has "${item}"`;
  const quartz = `${start}. The Quartz forms "?", "L", "W" and "#" are not supported.`;
  if (item === "") return `The ${field.label} field has an empty item in its list.`;
  if (/[?#]/.test(item)) return quartz;
  const parts = item.split("/");
  const range = parts[0] as string;
  const step = parts[1];
  if (parts.length > 2) return `${start}, with more than one "/".`;
  let from = field.low;
  let to = field.high;
  if (range !== "*") {
    const ends = range.split("-");
    const bad = ends.length > 2 ? range : ends.find((end) => valueOf(field, end) === undefined);
    if (bad !== undefined) return QUARTZ_VALUE.test(bad) ? quartz : `${start}: "${bad}" is not ${field.what}.`;
    from = valueOf(field, ends[0] as string) as number;
    to = valueOf(field, ends[ends.length - 1] as string) as number;
    if (from > to) return `${start}: the range ends before it starts.`;
    if (ends.length === 1 && step !== undefined) return `${start}: a step goes after "*" or after a range, as in "${range}-${field.high}/${step}".`;
  }
  let size = 1;
  if (step !== undefined) {
    if (!/^\d+$/.test(step) || Number(step) < 1) return `${start}: the step "${step}" is not a whole number of 1 or more.`;
    size = Number(step);
  }
  const values: number[] = [];
  for (let value = from; value <= to; value += size) values.push(value);
  return values;
};

/** The values of a field in order, or the refusal of its first bad item. `at` is the index of the field in the text. */
const fieldValues = (field: FieldSpec, text: string, at: number): number[] | CronRefused => {
  const found = new Set<number>();
  let index = at;
  for (const item of text.split(",")) {
    const values = itemValues(field, item);
    if (typeof values === "string") return refused(values, index);
    // The day 7 is Sunday, as the day 0
    for (const value of values) found.add(field.name === "weekday" && value === 7 ? 0 : value);
    index += item.length + 1;
  }
  return [...found].sort((a, b) => a - b);
};

/**
 * This function reads a cron expression of 5 fields, or a macro, into a schedule. It does not throw.
 * A text that is not such an expression gives `{ ok: false, why, at }`, with the reason and the index
 * of the bad part.
 *
 * - A month takes the names `JAN` to `DEC`, and a day of the week takes `SUN` to `SAT`, in each case.
 * - A step goes after `*` or after a range. A range does not go from a larger value to a smaller one.
 * - The function refuses a field of seconds or of years, and the Quartz forms `?`, `L`, `W` and `#`.
 */
export function parseCron(text: string): CronResult {
  if (typeof text !== "string") return refused("The cron expression is not a text.");
  if (text.length > CRON_TEXT_MAX) return refused(`The cron expression has more than ${CRON_TEXT_MAX} characters.`);
  const fields = [...text.matchAll(/\S+/g)];
  const first = fields[0];
  if (first === undefined) return refused("The cron expression is empty.");
  if (first[0].startsWith("@")) {
    const macro = MACROS.get(first[0].toLowerCase());
    if (first[0].toLowerCase() === "@reboot") return refused("The macro @reboot is the start of a computer, not a time. A schedule does not have it.", first.index);
    if (macro === undefined) return refused(`"${first[0]}" is not a macro. The macros are ${[...MACROS.keys()].join(", ")}.`, first.index);
    if (fields.length > 1) return refused(`A macro is a full expression, thus no field goes after "${first[0]}".`, fields[1]?.index);
    return parseCron(macro);
  }
  const extra = fields[5];
  if (extra !== undefined) {
    return refused(`The cron expression has ${fields.length} fields. A field of seconds or of years is not supported: give the 5 fields ${FIELD_LIST}.`, extra.index);
  }
  if (fields.length < 5) return refused(`The cron expression has ${fields.length} of the 5 fields ${FIELD_LIST}.`);
  const lists: Record<CronFieldName, number[]> = { minute: [], hour: [], day: [], month: [], weekday: [] };
  const stars: CronFieldName[] = [];
  for (const [index, field] of FIELDS.entries()) {
    const match = fields[index] as RegExpExecArray;
    const values = fieldValues(field, match[0], match.index);
    if (!Array.isArray(values)) return values;
    lists[field.name] = values;
    if (match[0].startsWith("*")) stars.push(field.name);
  }
  return { ok: true, cron: { minutes: lists.minute, hours: lists.hour, days: lists.day, months: lists.month, weekdays: lists.weekday, stars } };
}

/** A schedule in the form of the search. */
interface CheckedCron {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** The first minute of a day that matches, in minutes from 00:00. */
  readonly first: number;
  /** True: the day of the month and the day of the week must be in their lists. False: one of the two is sufficient. */
  readonly both: boolean;
  /** True: the minute field or the hour field has a star, thus the schedule follows the wall clock in a change of the clock. */
  readonly wild: boolean;
}

/** The values of a list in order, with each value one time. A list that is empty or has a bad value gives `undefined`. */
const listOf = (list: unknown, low: number, high: number): number[] | undefined => {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  if (!list.every((value: unknown) => Number.isInteger(value) && (value as number) >= low && (value as number) <= high)) return undefined;
  return [...new Set<number>(list)].sort((a, b) => a - b);
};

/** The schedule in the form of the search. A schedule that is not good data gives `undefined`. */
const checked = (cron: Cron): CheckedCron | undefined => {
  if (typeof cron !== "object" || cron === null) return undefined;
  const minutes = listOf(cron.minutes, 0, 59);
  const hours = listOf(cron.hours, 0, 23);
  const days = listOf(cron.days, 1, 31);
  const months = listOf(cron.months, 1, 12);
  const weekdays = listOf(cron.weekdays, 0, 6);
  const stars: unknown = cron.stars;
  if (minutes === undefined || hours === undefined || days === undefined || months === undefined || weekdays === undefined || !Array.isArray(stars)) return undefined;
  const star = (name: CronFieldName): boolean => stars.includes(name);
  return {
    minutes,
    hours,
    days: new Set(days),
    months: new Set(months),
    weekdays: new Set(weekdays),
    first: (hours[0] as number) * 60 + (minutes[0] as number),
    both: star("day") || star("weekday"),
    wild: star("minute") || star("hour"),
  };
};

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const monthLength = (year: number, month: number): number =>
  month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : (MONTH_DAYS[month - 1] as number);

/**
 * The months of 400 years. The Gregorian calendar repeats after 400 years, with the same days of the
 * week. Thus a schedule with no date in these months has no date.
 */
const MONTHS_OF_CYCLE = 4800;

/**
 * The first day at or after `from` whose date matches, as a count of days from 1970-01-01. The search
 * goes from month to month, and examines only the days of a month of the schedule.
 */
const dayFrom = (cron: CheckedCron, from: number): number | undefined => {
  const date = new Date(from * DAY_MS);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + 1;
  let day = date.getUTCDate();
  // A day past the last date has no fields
  if (Number.isNaN(year)) return undefined;
  // The count of days of the 1st of the month
  let first = from - (day - 1);
  // The rest of the first month, then 400 years of months
  for (let count = 0; count <= MONTHS_OF_CYCLE; count += 1) {
    const length = monthLength(year, month);
    if (cron.months.has(month)) {
      for (; day <= length; day += 1) {
        // 1970-01-01 was a Thursday
        const weekday = (((first + day + 3) % 7) + 7) % 7;
        const inDays = cron.days.has(day);
        const inWeekdays = cron.weekdays.has(weekday);
        if (cron.both ? inDays && inWeekdays : inDays || inWeekdays) return first + day - 1;
      }
    }
    first += length;
    day = 1;
    month = month === 12 ? 1 : month + 1;
    if (month === 1) year += 1;
  }
  return undefined;
};

/** The first minute of a day at or after `minute` that matches, in minutes from 00:00. */
const minuteOfDay = (cron: CheckedCron, minute: number): number | undefined => {
  const hour = Math.floor(minute / 60);
  for (const candidate of cron.hours) {
    if (candidate < hour) continue;
    const least = candidate === hour ? minute - hour * 60 : 0;
    const found = cron.minutes.find((value) => value >= least);
    if (found !== undefined) return candidate * 60 + found;
  }
  return undefined;
};

/**
 * The first wall-clock time at or after `from` that matches. The two are the start of a minute, in
 * milliseconds with the arithmetic of UTC, as for `instantsOf`. A schedule with no date gives `undefined`.
 */
const wallFrom = (cron: CheckedCron, from: number): number | undefined => {
  const day = Math.floor(from / DAY_MS);
  const found = dayFrom(cron, day);
  const minute = found === day ? minuteOfDay(cron, (from - day * DAY_MS) / MINUTE_MS) : undefined;
  if (minute !== undefined) return day * DAY_MS + minute * MINUTE_MS;
  // No later minute of the day of `from` matches: the first minute of the next day that matches
  const next = found === day ? dayFrom(cron, day + 1) : found;
  return next === undefined ? undefined : next * DAY_MS + cron.first * MINUTE_MS;
};

/** The start of the first minute after `wall`. */
const minuteAfter = (wall: number): number => (Math.floor(wall / MINUTE_MS) + 1) * MINUTE_MS;

/** The offset of the zone at an instant, in milliseconds. An old offset of local mean time has seconds, thus the product is rounded. */
const offsetAt = (instant: number, zone: string): number | undefined => {
  const local = localTime(instant, zone);
  return local === undefined ? undefined : Math.round(local.offset * MINUTE_MS);
};

/**
 * The first instant after `after` at which the clock shows a matching time for the second time. The
 * clock shows a time again only after a change back. The search looks 1 day ahead, and no zone goes
 * back more than 1 day.
 */
const shownAgain = (cron: CheckedCron, after: number, zone: string): number | undefined => {
  for (const change of offsetChanges(after, after + DAY_MS, zone) ?? []) {
    const before = offsetAt(change - 1, zone);
    const next = offsetAt(change, zone);
    if (before === undefined || next === undefined || next >= before) continue;
    // The clock goes back at `change`. It shows the times from change + next to change + before again.
    const wall = wallFrom(cron, Math.ceil((change + next) / MINUTE_MS) * MINUTE_MS);
    if (wall !== undefined && wall < change + before) return wall - next;
  }
  return undefined;
};

/** The longest run of matching times with no instant after `after`: the minutes of a change of the clock of 2 days. */
const WALL_TRIES = 2880;

/** The first fire time after `after` on the wall clock of a zone. `nextFire` tells the rules of a change of the clock. */
const zoneFireAfter = (cron: CheckedCron, after: number, zone: string): number | undefined => {
  const offset = offsetAt(after, zone);
  if (offset === undefined) return undefined;
  // A schedule that follows the wall clock also fires at a time that the clock shows again
  const again = cron.wild ? shownAgain(cron, after, zone) : undefined;
  // A time at or before the time on the wall at `after` has no first instant after `after`
  let wall = minuteAfter(after + offset);
  for (let tries = 0; tries < WALL_TRIES; tries += 1) {
    const found = wallFrom(cron, wall);
    // No later time matches, or the time is past the last date
    if (found === undefined || found > INSTANT_MAX + DAY_MS) break;
    // A fixed time fires at its first instant, or at the end of the gap that skips it
    const instants: readonly (number | undefined)[] = cron.wild ? (instantsOf(found, zone) ?? []) : [firstInstantOf(found, zone)];
    const first = instants.find((instant) => instant !== undefined && instant > after);
    if (first !== undefined) return again === undefined ? first : Math.min(again, first);
    wall = found + MINUTE_MS;
  }
  return again;
};

/** The first fire time after `after` of a checked schedule. A fire time past the last date gives `undefined`. */
const fireAfter = (cron: CheckedCron, after: number, zone: string | undefined): number | undefined => {
  const found = zone === undefined ? wallFrom(cron, minuteAfter(after)) : zoneFireAfter(cron, after, zone);
  return found !== undefined && found <= INSTANT_MAX ? found : undefined;
};

const isInstant = (value: number): boolean => typeof value === "number" && Math.abs(value) <= INSTANT_MAX;

/**
 * This function gives the first fire time of the schedule after `after`. An instant is in milliseconds
 * from 1970-01-01T00:00:00Z, as `Date.now()` gives. A fire time is the start of a minute that matches
 * the schedule. Without `zone`, the fields of the schedule are in UTC.
 *
 * With `zone`, the fields are the time on the wall of that zone. A change of the clock follows the
 * rules of Vixie cron:
 *
 * - A schedule with a star in its minute field or its hour field follows the wall clock. It does not
 *   fire at a time that the clock skips. It fires two times at a time that the clock shows two times.
 * - Each other schedule has fixed times. A time that the clock skips fires at the end of the gap, one
 *   time for the gap. A time that the clock shows two times fires only the first time.
 *
 * The function gives `undefined` for a bad schedule, a bad zone and an instant that is not a date. It
 * also gives `undefined` for a schedule with no date, for example `0 0 31 2 *`. The search steps from
 * month to day to hour to minute. It ends after the months of 400 years, a full cycle of the calendar.
 */
export function nextFire(cron: Cron, after: number, options?: CronOptions): number | undefined {
  const valid = checked(cron);
  if (valid === undefined || !isInstant(after)) return undefined;
  return fireAfter(valid, after, options?.zone);
}

/**
 * This function gives the fire times of the schedule from `from` to `until`, in order. `from` is in
 * the range, and `until` is not. The rules of `nextFire` apply.
 *
 * It gives at most `limit` instants (1,000 when it is absent). Thus a schedule of each minute stays
 * small in a range of a year. When the count is the limit, call again from the last instant plus 1.
 * A bad schedule, zone, instant or limit gives no instant.
 */
export function fireTimes(cron: Cron, from: number, until: number, options?: FireTimesOptions): number[] {
  const valid = checked(cron);
  const limit = options?.limit ?? FIRE_TIMES_LIMIT;
  const out: number[] = [];
  if (valid === undefined || !isInstant(from) || !Number.isInteger(limit)) return out;
  // A fire time is a whole millisecond. Thus the first one after `ceil(from) - 1` is at or after `from`.
  let after = Math.ceil(from) - 1;
  while (out.length < limit) {
    const next = fireAfter(valid, after, options?.zone);
    if (next === undefined || !(next < until)) break;
    out.push(next);
    after = next;
  }
  return out;
}

/**
 * This function gives the last fire time of the schedule at or before `at`. The rules of `nextFire` apply. Thus the
 * two functions agree: `lastFire(cron, nextFire(cron, t))` is `nextFire(cron, t)`.
 *
 * It gives `undefined` for a bad schedule, a bad zone, an instant that is not a date and a schedule with no date.
 */
export function lastFire(cron: Cron, at: number, options?: CronOptions): number | undefined {
  const valid = checked(cron);
  if (valid === undefined || !isInstant(at)) return undefined;
  const until = (after: number): number | undefined => {
    const fire = fireAfter(valid, after, options?.zone);
    return fire !== undefined && fire <= at ? fire : undefined;
  };
  // A step back that doubles finds one fire time before `at`. Then the range halves until no later fire time is in it.
  let found: number | undefined;
  for (let back = DAY_MS, low = at; found === undefined && low > -INSTANT_MAX; back *= 2) {
    low = Math.max(at - back, -INSTANT_MAX);
    found = until(low);
  }
  if (found === undefined) return undefined;
  for (let high = at; high - found >= 1; ) {
    const middle = found + Math.floor((high - found) / 2);
    const later = until(middle);
    if (later === undefined) high = middle;
    else found = later;
  }
  return found;
}

/** A schedule in its time zone, thus a list can hold schedules of different zones. */
export interface CronSchedule extends CronOptions {
  readonly cron: Cron;
}

/** A fire time of a list of schedules. */
export interface FireOf {
  /** The instant, in milliseconds from 1970-01-01T00:00:00Z. */
  readonly at: number;
  /** The index in the list of the first schedule that fires at the instant. */
  readonly index: number;
}

/** This function gives the first fire time of the schedules after `after`, or `undefined` when they have none. */
export function firstFire(schedules: readonly CronSchedule[], after: number): FireOf | undefined {
  let first: FireOf | undefined;
  for (const [index, { cron, zone }] of schedules.entries()) {
    const at = nextFire(cron, after, { zone });
    if (at !== undefined && (first === undefined || at < first.at)) first = { at, index };
  }
  return first;
}

/** The options of `dueFire`. */
export interface DueFireOptions {
  /** The maximum count of missed fire times: a whole number of 0 or more. The default is 1,000. */
  readonly limit?: number | undefined;
}

/** The fire time that is due, and the count of the older ones. */
export interface DueFire extends FireOf {
  /** The count of the older fire times after `since`. When it is the limit, the count is a lower bound. */
  readonly missed: number;
}

/**
 * This function gives the fire time that is due at `now`, for work that last started at `since`. It is the newest fire
 * time of the schedules after `since` and at or before `now`. It gives `undefined` when no fire time passed.
 *
 * This is the rule for missed fire times: one start replaces all of them, and `missed` gives their count. Thus a
 * program that was down for a week starts a daily job one time, not seven. Two schedules that fire at one instant
 * count one time. A bad limit counts no fire time.
 */
export function dueFire(schedules: readonly CronSchedule[], since: number, now: number, options?: DueFireOptions): DueFire | undefined {
  let newest: FireOf | undefined;
  for (const [index, { cron, zone }] of schedules.entries()) {
    const at = lastFire(cron, now, { zone });
    if (at !== undefined && at > since && (newest === undefined || at > newest.at)) newest = { at, index };
  }
  if (newest === undefined) return undefined;
  const limit = options?.limit ?? FIRE_TIMES_LIMIT;
  const older = new Set<number>();
  for (const { cron, zone } of schedules) for (const at of fireTimes(cron, Math.floor(since) + 1, newest.at, { zone, limit })) older.add(at);
  return { ...newest, missed: Math.min(older.size, Number.isInteger(limit) ? Math.max(0, limit) : 0) };
}
