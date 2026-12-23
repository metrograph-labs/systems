// @mark1russell7/service/schedule: the cron schedules of the loop core (SYS-177). A cron expression in a time zone is a
// calendar of a `Schedule`, thus a cron job is a loop with the same overlap, timeout, backoff, records and metrics. The parser
// and the rules of daylight time are in `@mark1russell7/automata/cron`. The entry is apart from `/loop`, thus a client with only
// a period does not load the parser. It imports no node: module and no zod.

import type { WallClock } from "@mark1russell7/automata/clock";
import { localTime, wallClock } from "@mark1russell7/automata/clock";
import type { Cron } from "@mark1russell7/automata/cron";
import { nextFire, parseCron } from "@mark1russell7/automata/cron";
import type { Extent, Quantity } from "@mark1russell7/quantity";
import type { Calendar, Schedule } from "./loop.ts";

/** A cron time is a cron expression with the time zone of its fields. */
export interface CronTime {
  /** This text has five fields: the minute, the hour, the day of the month, the month and the day of the week. */
  readonly cron: string;
  /** This name is the IANA name of a time zone, for example `Europe/Zurich`. The default is UTC. */
  readonly zone?: string | undefined;
}

/** The options of a cron calendar. */
export interface CronCalendarOptions {
  /** This wall clock gives the instant of each question. The default is the wall clock of the platform. */
  readonly wall?: Pick<WallClock, "now"> | undefined;
}

/** This function gives the parsed expression of a cron time, or its problems. */
const read = ({ cron, zone }: CronTime): { readonly cron: Cron | null; readonly problems: string[] } => {
  const parsed = parseCron(cron);
  const problems = parsed.ok ? [] : [`the cron expression ${JSON.stringify(cron)} is not correct: ${parsed.why}`];
  if (zone !== undefined && localTime(0, zone) === undefined) problems.push(`the zone ${JSON.stringify(zone)} is not a time zone of this computer`);
  return { cron: parsed.ok ? parsed.cron : null, problems };
};

/** This function gives the problems of a cron time: an expression that is not correct, and a zone that does not exist. */
export const cronProblems = (time: CronTime): string[] => read(time).problems;

/**
 * This function gives the calendar of a cron time, for the field `calendar` of a schedule. It throws for a cron time with
 * problems. On a change for daylight time, the starts follow the rules of `nextFire` of `@mark1russell7/automata/cron`.
 */
export const cronCalendar = (time: CronTime, options: CronCalendarOptions = {}): Calendar => {
  const { cron, problems } = read(time);
  if (cron === null || problems.length > 0) throw new Error(problems.join("; "));
  const wall = options.wall ?? wallClock();
  const zone = time.zone === undefined ? {} : { zone: time.zone };
  return { wall: () => wall.now(), next: (instant) => nextFire(cron, instant, zone) };
};

/** The options of a cron schedule: the fields of the schedule that a calendar does not decide. */
export interface CronScheduleOptions extends CronCalendarOptions {
  /** This time bounds one round. The default has no bound. */
  readonly timeout?: Extent | undefined;
  /** This setting acts on a start that is due while a round is in flight. The default is `skip`. */
  readonly overlap?: Schedule["overlap"] | undefined;
  /** This setting acts on the starts that a late loop missed. The default is `one`. */
  readonly missed?: Schedule["missed"];
  /** This policy gives the delay after each failure in sequence. The default waits for the next planned start. */
  readonly backoff?: Schedule["backoff"] | undefined;
  /** This value tells if the timers keep a Node process alive. The default is `true`. */
  readonly hold?: boolean | undefined;
}

const ZERO: Quantity = { value: 0, unit: "s" };
const UNBOUNDED: Extent = { value: "infinite", unit: "s" };

/** This function gives the schedule of a cron job with one lane. It throws for a cron time with problems. */
export const cronSchedule = (time: CronTime, options: CronScheduleOptions = {}): Schedule => ({
  from: "start",
  period: UNBOUNDED,
  jitter: 0,
  first: ZERO,
  timeout: options.timeout ?? UNBOUNDED,
  backoff: options.backoff ?? null,
  overlap: options.overlap ?? "skip",
  missed: options.missed ?? "one",
  calendar: cronCalendar(time, options),
  lanes: 1,
  budget: null,
  hold: options.hold ?? true,
  stable: null,
});
