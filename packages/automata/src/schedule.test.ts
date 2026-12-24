import { describe, expect, it } from "vitest";
import {
  type Calendars,
  type OpenSpan,
  type Schedule,
  type ScheduleRule,
  inSchedule,
  nextScheduleBoundary,
  SCHEDULE_DAYS_MAX,
  scheduleProblems,
  scheduleSpans,
} from "./clock.ts";

// Berlin has the offset +01:00 in winter and +02:00 in summer. In 2026 the clock changes on 03-29 and 10-25 at 01:00Z.
// 2026-12-01 is a Tuesday.
const zone = "Europe/Berlin";
const at = (iso: string): number => Date.parse(iso);
const iso = (spans: readonly OpenSpan[] | undefined): string[][] | undefined =>
  spans?.map((span) => [new Date(span.from).toISOString(), new Date(span.to).toISOString()]);
const schedule = (...rules: ScheduleRule[]): Schedule => ({ zone, rules });
const nineToSix: ScheduleRule = { days: [1, 2, 3, 4, 5], times: [{ start: "09:00", end: "18:00" }] };

describe("a schedule of days of the week", () => {
  const weekdays = schedule(nineToSix);

  it("is open from the start, and closed at the end", () => {
    expect(inSchedule(at("2026-12-01T07:59:00Z"), weekdays)).toBe(false);
    expect(inSchedule(at("2026-12-01T08:00:00Z"), weekdays)).toBe(true);
    expect(inSchedule(at("2026-12-01T16:59:00Z"), weekdays)).toBe(true);
    expect(inSchedule(at("2026-12-01T17:00:00Z"), weekdays)).toBe(false);
    expect(inSchedule(at("2026-12-05T10:00:00Z"), weekdays)).toBe(false);
  });

  it("gives the next close, the next open, and the open after a weekend", () => {
    expect(nextScheduleBoundary(at("2026-12-01T10:00:00Z"), weekdays)).toEqual({ at: at("2026-12-01T17:00:00Z"), opens: false });
    expect(nextScheduleBoundary(at("2026-12-01T17:00:00Z"), weekdays)).toEqual({ at: at("2026-12-02T08:00:00Z"), opens: true });
    expect(nextScheduleBoundary(at("2026-12-04T17:00:00Z"), weekdays)).toEqual({ at: at("2026-12-07T08:00:00Z"), opens: true });
  });

  it("gives the open spans of a range, cut at its ends", () => {
    expect(iso(scheduleSpans(at("2026-12-04T12:00:00Z"), at("2026-12-08T00:00:00Z"), weekdays))).toEqual([
      ["2026-12-04T12:00:00.000Z", "2026-12-04T17:00:00.000Z"],
      ["2026-12-07T08:00:00.000Z", "2026-12-07T17:00:00.000Z"],
    ]);
  });
});

describe("spans across midnight", () => {
  const nights = schedule({ days: [5, 6], times: [{ start: "22:00", end: "02:00" }] });

  it("end on the next day", () => {
    expect(iso(scheduleSpans(at("2026-12-04T00:00:00Z"), at("2026-12-07T00:00:00Z"), nights))).toEqual([
      ["2026-12-04T21:00:00.000Z", "2026-12-05T01:00:00.000Z"],
      ["2026-12-05T21:00:00.000Z", "2026-12-06T01:00:00.000Z"],
    ]);
    expect(inSchedule(at("2026-12-05T00:30:00Z"), nights)).toBe(true);
  });

  it("stay open on the next day, also when a rule closes the next day", () => {
    const fridayOnly = schedule(...nights.rules, { days: [6], off: true });
    expect(iso(scheduleSpans(at("2026-12-04T00:00:00Z"), at("2026-12-07T00:00:00Z"), fridayOnly))).toEqual([["2026-12-04T21:00:00.000Z", "2026-12-05T01:00:00.000Z"]]);
  });

  it("can end after 24:00, and an end equal to the start gives 24 hours", () => {
    const late = schedule({ days: [5], times: [{ start: "20:00", end: "26:00" }] });
    expect(iso(scheduleSpans(at("2026-12-04T00:00:00Z"), at("2026-12-06T00:00:00Z"), late))).toEqual([["2026-12-04T19:00:00.000Z", "2026-12-05T01:00:00.000Z"]]);
    const day = schedule({ days: [5], times: [{ start: "06:00", end: "06:00" }] });
    expect(iso(scheduleSpans(at("2026-12-04T00:00:00Z"), at("2026-12-06T00:00:00Z"), day))).toEqual([["2026-12-04T05:00:00.000Z", "2026-12-05T05:00:00.000Z"]]);
  });
});

describe("a schedule that is always open, and one with no rule", () => {
  it("is open with no change, or closed with no change", () => {
    const always = schedule({});
    expect(inSchedule(at("2026-12-01T03:00:00Z"), always)).toBe(true);
    expect(nextScheduleBoundary(at("2026-12-01T03:00:00Z"), always, undefined, 30)).toBeUndefined();
    expect(iso(scheduleSpans(at("2026-12-01T00:00:00Z"), at("2026-12-03T00:00:00Z"), always))).toEqual([["2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z"]]);
    const never = schedule();
    expect(inSchedule(at("2026-12-01T03:00:00Z"), never)).toBe(false);
    expect(nextScheduleBoundary(at("2026-12-01T03:00:00Z"), never)).toBeUndefined();
  });
});

describe("the order of the rules", () => {
  const wednesday = [at("2026-12-02T00:00:00Z"), at("2026-12-03T00:00:00Z")] as const;

  it("closes only the spans of a rule with off and times", () => {
    const lunch = schedule(nineToSix, { days: [3], times: [{ start: "12:00", end: "13:00" }], off: true });
    expect(iso(scheduleSpans(...wednesday, lunch))).toEqual([
      ["2026-12-02T08:00:00.000Z", "2026-12-02T11:00:00.000Z"],
      ["2026-12-02T12:00:00.000Z", "2026-12-02T17:00:00.000Z"],
    ]);
  });

  it("replaces the spans of a date, or adds to them with add", () => {
    const morning: ScheduleRule = { days: [1, 2, 3, 4, 5], times: [{ start: "09:00", end: "12:00" }] };
    const afternoon: ScheduleRule = { days: [3], times: [{ start: "14:00", end: "16:00" }] };
    expect(iso(scheduleSpans(...wednesday, schedule(morning, afternoon)))).toEqual([["2026-12-02T13:00:00.000Z", "2026-12-02T15:00:00.000Z"]]);
    expect(iso(scheduleSpans(...wednesday, schedule(morning, { ...afternoon, add: true })))).toEqual([
      ["2026-12-02T08:00:00.000Z", "2026-12-02T11:00:00.000Z"],
      ["2026-12-02T13:00:00.000Z", "2026-12-02T15:00:00.000Z"],
    ]);
  });
});

describe("calendars of holidays", () => {
  const holidays: Calendars = { PH: ["not a date", "2026-12-25"], SH: ["2026-12-21", "2026-12-22"] };

  it("close a date with off, and a date without the calendar stays open", () => {
    const shop = schedule(nineToSix, { holidays: ["PH"], off: true });
    expect(inSchedule(at("2026-12-25T10:00:00Z"), shop, holidays)).toBe(false);
    expect(inSchedule(at("2026-12-25T10:00:00Z"), shop)).toBe(true);
    expect(inSchedule(at("2026-12-24T10:00:00Z"), shop, holidays)).toBe(true);
    // Friday 12-25 is a holiday, then the weekend: the next open is on Monday 12-28
    expect(nextScheduleBoundary(at("2026-12-24T17:00:00Z"), shop, holidays)).toEqual({ at: at("2026-12-28T08:00:00Z"), opens: true });
  });

  it("select a date as a day of the week does, with holidays", () => {
    const weekend = schedule({ days: [6], holidays: ["PH"], times: [{ start: "10:00", end: "14:00" }] });
    expect(inSchedule(at("2026-12-25T10:00:00Z"), weekend, holidays)).toBe(true);
    expect(inSchedule(at("2026-12-24T10:00:00Z"), weekend, holidays)).toBe(false);
    expect(inSchedule(at("2026-12-26T10:00:00Z"), weekend, holidays)).toBe(true);
  });

  it("select only the dates in the calendar, with during", () => {
    const school = schedule({ during: ["SH"], days: [1, 2, 3, 4, 5], times: [{ start: "10:00", end: "12:00" }] });
    expect(inSchedule(at("2026-12-21T09:30:00Z"), school, holidays)).toBe(true);
    expect(inSchedule(at("2026-12-01T09:30:00Z"), school, holidays)).toBe(false);
    expect(inSchedule(at("2026-12-21T09:30:00Z"), school, { SH: "2026-12-21" } as unknown as Calendars)).toBe(false);
  });
});

describe("date ranges", () => {
  it("select dates of each year, also across the new year, and dates of one year", () => {
    const closedAtChristmas = schedule({ times: [{ start: "09:00", end: "18:00" }] }, { dates: [{ from: "12-24", to: "12-26" }], off: true });
    expect(inSchedule(at("2026-12-25T10:00:00Z"), closedAtChristmas)).toBe(false);
    expect(inSchedule(at("2026-12-23T10:00:00Z"), closedAtChristmas)).toBe(true);
    const winter = schedule({ dates: [{ from: "11-01", to: "02-28" }], times: [{ start: "10:00", end: "16:00" }] });
    expect(inSchedule(at("2027-01-15T11:00:00Z"), winter)).toBe(true);
    expect(inSchedule(at("2026-12-01T11:00:00Z"), winter)).toBe(true);
    expect(inSchedule(at("2026-06-01T11:00:00Z"), winter)).toBe(false);
    const market = schedule({ dates: [{ from: "2026-12-24", to: "2026-12-31" }], times: [{ start: "10:00", end: "16:00" }] });
    expect(inSchedule(at("2026-12-28T10:00:00Z"), market)).toBe(true);
    expect(inSchedule(at("2027-12-28T10:00:00Z"), market)).toBe(false);
  });

  it("give the next open after a closed season, inside the look ahead", () => {
    const summer = schedule({ dates: [{ from: "04-01", to: "10-31" }], times: [{ start: "10:00", end: "18:00" }] });
    expect(nextScheduleBoundary(at("2026-12-01T12:00:00Z"), summer)).toEqual({ at: at("2027-04-01T08:00:00Z"), opens: true });
    expect(nextScheduleBoundary(at("2026-12-01T12:00:00Z"), summer, undefined, 30)).toBeUndefined();
  });
});

describe("a change of the clock", () => {
  it("follows the time on the wall when the clock goes back, as a TimeWindow does", () => {
    const night = schedule({ times: [{ start: "22:00", end: "02:30" }] });
    expect(iso(scheduleSpans(at("2026-10-24T18:00:00Z"), at("2026-10-25T06:00:00Z"), night))).toEqual([
      ["2026-10-24T20:00:00.000Z", "2026-10-25T00:30:00.000Z"],
      ["2026-10-25T01:00:00.000Z", "2026-10-25T01:30:00.000Z"],
    ]);
    expect(nextScheduleBoundary(at("2026-10-25T00:00:00Z"), night)).toEqual({ at: at("2026-10-25T00:30:00Z"), opens: false });
    expect(nextScheduleBoundary(at("2026-10-25T00:30:00Z"), night)).toEqual({ at: at("2026-10-25T01:00:00Z"), opens: true });
  });

  it("moves an end in the gap to the end of the gap, and a span in the gap does not open", () => {
    const early = schedule({ times: [{ start: "01:30", end: "02:30" }] });
    expect(iso(scheduleSpans(at("2026-03-29T00:00:00Z"), at("2026-03-29T12:00:00Z"), early))).toEqual([["2026-03-29T00:30:00.000Z", "2026-03-29T01:00:00.000Z"]]);
    const gap = schedule({ times: [{ start: "02:15", end: "02:45" }] });
    expect(scheduleSpans(at("2026-03-29T00:00:00Z"), at("2026-03-29T12:00:00Z"), gap)).toEqual([]);
  });
});

describe("scheduleProblems", () => {
  it("gives no problem for a good schedule, and each problem of a bad one", () => {
    expect(scheduleProblems(schedule(nineToSix, { holidays: ["PH"], off: true, comment: "closed on holidays" }))).toEqual([]);
    expect(scheduleProblems(null as unknown as Schedule)).toEqual(["The schedule is not an object { zone, rules }."]);
    expect(scheduleProblems({ zone, rules: 5 } as unknown as Schedule)).toEqual(["The rules are not a list."]);
    const bad = {
      zone: "Mars/Base",
      rules: [
        { dates: [{ from: "02-30", to: "03-01" }] },
        { dates: [{ from: "12-24", to: "2026-12-31" }] },
        { dates: [{ from: "2026-12-31", to: "2026-12-24" }] },
        { dates: [] },
        { dates: [{ from: 1, to: "12-31" }] },
        { days: [7] },
        { days: [] },
        { holidays: [""] },
        { during: "SH" },
        { times: [{ start: "24:00", end: "25:00" }, { start: "09:00", end: "49:00" }] },
        { times: [] },
        { off: "yes", add: 1, comment: 5 },
        "x",
      ],
    } as unknown as Schedule;
    const problems = scheduleProblems(bad);
    expect(problems).toHaveLength(17);
    expect(problems[0]).toBe('"Mars/Base" is not the IANA name of a time zone.');
    expect(problems).toContain("Rule 3: the range 2026-12-31 to 2026-12-24 ends before it starts.");
    expect(problems).toContain("Rule 5: the range 1 to 12-31 is not two dates MM-DD or two dates YYYY-MM-DD.");
    expect(problems).toContain("Rule 13 is not an object.");
  });

  it("makes each function give undefined for a bad schedule, a bad instant or a bad range", () => {
    const bad = { zone: "Mars/Base", rules: [] } as Schedule;
    expect(inSchedule(at("2026-12-01T10:00:00Z"), bad)).toBeUndefined();
    expect(nextScheduleBoundary(at("2026-12-01T10:00:00Z"), bad)).toBeUndefined();
    expect(scheduleSpans(0, 1, bad)).toBeUndefined();
    const good = schedule(nineToSix);
    expect(inSchedule(Number.NaN, good)).toBeUndefined();
    expect(nextScheduleBoundary(at("2026-12-01T10:00:00Z"), good, undefined, -1)).toBeUndefined();
    expect(nextScheduleBoundary(at("2026-12-01T10:00:00Z"), good, undefined, SCHEDULE_DAYS_MAX + 1)).toBeUndefined();
    expect(scheduleSpans(at("2026-01-01T00:00:00Z"), at("2026-01-01T00:00:00Z") + (SCHEDULE_DAYS_MAX + 2) * 86_400_000, good)).toBeUndefined();
  });
});
