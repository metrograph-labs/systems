import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { firstInstantOf, instantsOf, localTime, offsetChanges } from "./clock.ts";
import { dueFire, fireTimes, firstFire, lastFire, nextFire, parseCron } from "./cron.ts";
import type { Cron, CronFieldName } from "./cron.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NEW_YORK = "America/New_York";

const at = (iso: string): number => Date.parse(iso);
const iso = (instant: number | undefined): string | undefined => (instant === undefined ? undefined : new Date(instant).toISOString());
const range = (low: number, high: number): number[] => Array.from({ length: high - low + 1 }, (_, index) => low + index);

/** The schedule of a text that is a cron expression. */
const cronOf = (text: string): Cron => {
  const result = parseCron(text);
  if (!result.ok) throw new Error(`"${text}" is not a cron expression: ${result.why}`);
  return result.cron;
};

const next = (text: string, after: string, zone?: string): string | undefined =>
  iso(nextFire(cronOf(text), at(after), zone === undefined ? undefined : { zone }));

const times = (text: string, from: string, until: string, zone?: string): (string | undefined)[] =>
  fireTimes(cronOf(text), at(from), at(until), zone === undefined ? undefined : { zone }).map(iso);

/**
 * The rule of a match, written again for the tests with no search: the fields of a time against the
 * lists of the schedule, and the rule of Vixie cron for the day.
 */
const matches = (cron: Cron, minute: number, hour: number, day: number, month: number, weekday: number): boolean => {
  const inDays = cron.days.includes(day);
  const inWeekdays = cron.weekdays.includes(weekday);
  const both = cron.stars.includes("day") || cron.stars.includes("weekday");
  return cron.minutes.includes(minute) && cron.hours.includes(hour) && cron.months.includes(month) && (both ? inDays && inWeekdays : inDays || inWeekdays);
};

/** True when the fields of a wall-clock time, in milliseconds with the arithmetic of UTC, match the schedule. */
const matchesWall = (cron: Cron, wall: number): boolean => {
  const date = new Date(wall);
  return matches(cron, date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay());
};

/** The first minute after `after` that matches in UTC, by a scan of each minute. No match in `minutes` minutes gives `undefined`. */
const scanNext = (cron: Cron, after: number, minutes: number): number | undefined => {
  const start = (Math.floor(after / MINUTE) + 1) * MINUTE;
  for (let index = 0; index < minutes; index += 1) {
    if (matchesWall(cron, start + index * MINUTE)) return start + index * MINUTE;
  }
  return undefined;
};

describe("the cron entry", () => {
  it("imports only the clock entry, thus a client in a browser can use it", () => {
    const source = readFileSync(new URL("./cron.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/^import\b[^;]*?from\s+"([^"]+)"/gm)].map((match) => match[1])).toEqual(["./clock.ts"]);
  });
});

describe("parseCron: the schedule of a text", () => {
  const all: CronFieldName[] = ["minute", "hour", "day", "month", "weekday"];
  const cases: readonly (readonly [text: string, cron: Cron])[] = [
    ["* * * * *", { minutes: range(0, 59), hours: range(0, 23), days: range(1, 31), months: range(1, 12), weekdays: range(0, 6), stars: all }],
    ["*/15 9-17 1,15 jan-MAR mon-fri", { minutes: [0, 15, 30, 45], hours: range(9, 17), days: [1, 15], months: [1, 2, 3], weekdays: range(1, 5), stars: ["minute"] }],
    ["10-50/20 */6 1-31/10 */3 SUN,sat", { minutes: [10, 30, 50], hours: [0, 6, 12, 18], days: [1, 11, 21, 31], months: [1, 4, 7, 10], weekdays: [0, 6], stars: ["hour", "month"] }],
    // A list has each value one time, in order
    ["5,1,3,1,0-2 0 * * 2", { minutes: [0, 1, 2, 3, 5], hours: [0], days: range(1, 31), months: range(1, 12), weekdays: [2], stars: ["day", "month"] }],
    // The day 7 is Sunday, alone and at the end of a range
    ["0 0 * * 7", { minutes: [0], hours: [0], days: range(1, 31), months: range(1, 12), weekdays: [0], stars: ["day", "month"] }],
    ["0 0 * * 5-7", { minutes: [0], hours: [0], days: range(1, 31), months: range(1, 12), weekdays: [0, 5, 6], stars: ["day", "month"] }],
    ["0 0 1 1 0-7", { minutes: [0], hours: [0], days: [1], months: [1], weekdays: range(0, 6), stars: [] }],
    // A star with a step is a star. A star after another item is not.
    ["0 0 */2 * 1", { minutes: [0], hours: [0], days: range(1, 31).filter((day) => day % 2 === 1), months: range(1, 12), weekdays: [1], stars: ["day", "month"] }],
    ["0 0 1,* * 1", { minutes: [0], hours: [0], days: range(1, 31), months: range(1, 12), weekdays: [1], stars: ["month"] }],
    // A step that is larger than the range gives the first value
    ["*/90 0 1 DEC *", { minutes: [0], hours: [0], days: [1], months: [12], weekdays: range(0, 6), stars: ["minute", "weekday"] }],
    // The space around the fields does not change the schedule
    ["  30\t9 * *   1-5 \n", { minutes: [30], hours: [9], days: range(1, 31), months: range(1, 12), weekdays: range(1, 5), stars: ["day", "month"] }],
  ];

  it.each(cases)("reads %j", (text, cron) => {
    expect(parseCron(text)).toEqual({ ok: true, cron });
  });

  it.each([
    ["@yearly", "0 0 1 1 *"],
    ["@annually", "0 0 1 1 *"],
    ["@monthly", "0 0 1 * *"],
    ["@weekly", "0 0 * * 0"],
    ["@daily", "0 0 * * *"],
    ["@midnight", "0 0 * * *"],
    ["@hourly", "0 * * * *"],
    ["  @Daily ", "0 0 * * *"],
    ["@HOURLY", "0 * * * *"],
  ])("reads the macro %j as %j", (macro, text) => {
    expect(parseCron(macro)).toEqual(parseCron(text));
    expect(parseCron(macro).ok).toBe(true);
  });

  it("gives each name the value of its number", () => {
    expect(cronOf("0 0 1 jan,feb,mar,apr,may,jun,jul,aug,sep,oct,nov,dec *").months).toEqual(range(1, 12));
    expect(cronOf("0 0 * * sun,mon,tue,wed,thu,fri,sat").weekdays).toEqual(range(0, 6));
    expect(cronOf("0 0 * FEB-NOV/3 TUE-SAT/2")).toMatchObject({ months: [2, 5, 8, 11], weekdays: [2, 4, 6] });
  });
});

describe("parseCron: the reason of a refusal", () => {
  const cases: readonly (readonly [text: string, at: number | undefined, why: RegExp])[] = [
    ["", undefined, /is empty/],
    [" \t\n ", undefined, /is empty/],
    ["* * * *", undefined, /has 4 of the 5 fields minute, hour, day of the month, month and day of the week/],
    ["30 9", undefined, /has 2 of the 5 fields/],
    // A field of seconds, a field of years, and the two
    ["0 30 9 * * 1", 11, /has 6 fields\. A field of seconds or of years is not supported/],
    ["30 9 * * 1 2026", 11, /has 6 fields/],
    ["0 0 12 * * ? 2026", 11, /has 7 fields/],
    // The Quartz forms
    ["0 0 ? * 1", 4, /day of the month field has "\?"\. The Quartz forms "\?", "L", "W" and "#" are not supported/],
    ["0 0 L * *", 4, /day of the month field has "L"\. The Quartz forms/],
    ["0 0 15W * *", 4, /has "15W"\. The Quartz forms/],
    ["0 0 LW * *", 4, /has "LW"\. The Quartz forms/],
    ["0 0 L-3 * *", 4, /has "L-3"\. The Quartz forms/],
    ["0 0 * * 5L", 8, /day of the week field has "5L"\. The Quartz forms/],
    ["0 0 * * 5#3", 8, /has "5#3"\. The Quartz forms/],
    ["0 0 1 * ?", 8, /day of the week field has "\?"/],
    // A value out of the range of its field
    ["60 * * * *", 0, /minute field has "60": "60" is not a minute from 0 to 59/],
    ["* 24 * * *", 2, /hour field has "24": "24" is not an hour from 0 to 23/],
    ["* * 0 * *", 4, /"0" is not a day of the month from 1 to 31/],
    ["* * 32 * *", 4, /"32" is not a day of the month/],
    ["* * * 0 *", 6, /"0" is not a month from 1 to 12 or from JAN to DEC/],
    ["* * * 13 *", 6, /"13" is not a month/],
    ["* * * * 8", 8, /"8" is not a day of the week from 0 to 7 or from SUN to SAT/],
    ["0 0 1-32 * *", 4, /has "1-32": "32" is not a day of the month/],
    // A text that is not a value
    ["* * * FOO *", 6, /"FOO" is not a month/],
    ["* * * * MONDAY", 8, /"MONDAY" is not a day of the week/],
    ["mon * * * *", 0, /"mon" is not a minute/],
    ["* * jan * *", 4, /"jan" is not a day of the month/],
    ["1.5 * * * *", 0, /"1\.5" is not a minute/],
    ["-1 * * * *", 0, /"" is not a minute/],
    ["1- * * * *", 0, /"" is not a minute/],
    ["+5 * * * *", 0, /"\+5" is not a minute/],
    ["1-2-3 * * * *", 0, /"1-2-3" is not a minute/],
    ["/5 * * * *", 0, /"" is not a minute/],
    ["** * * * *", 0, /"\*\*" is not a minute/],
    // The index of the bad item of a list
    ["1,,2 * * * *", 2, /minute field has an empty item in its list/],
    ["1, * * * *", 2, /an empty item/],
    ["0 1,x * * *", 4, /hour field has "x": "x" is not an hour/],
    ["0 0 1,15,40 * *", 9, /"40" is not a day of the month/],
    // Ranges and steps
    ["30-10 * * * *", 0, /has "30-10": the range ends before it starts/],
    ["0 0 * * SAT-SUN", 8, /the range ends before it starts/],
    ["5/15 * * * *", 0, /has "5\/15": a step goes after "\*" or after a range, as in "5-59\/15"/],
    ["*/0 * * * *", 0, /the step "0" is not a whole number of 1 or more/],
    ["*/x * * * *", 0, /the step "x" is not a whole number/],
    ["*/ * * * *", 0, /the step "" is not a whole number/],
    ["*/-2 * * * *", 0, /the step "-2" is not a whole number/],
    ["1-5/2/3 * * * *", 0, /has "1-5\/2\/3", with more than one "\/"/],
    // Macros
    ["@reboot", 0, /@reboot is the start of a computer, not a time/],
    ["@fortnightly", 0, /"@fortnightly" is not a macro\. The macros are @yearly, @annually, @monthly, @weekly, @daily, @midnight, @hourly/],
    ["  @every 5m", 2, /"@every" is not a macro/],
    ["@daily 5", 7, /no field goes after "@daily"/],
    ["* * * * @daily", 8, /"@daily" is not a day of the week/],
  ];

  it.each(cases)("refuses %j at %j", (text, index, why) => {
    const result = parseCron(text);
    expect(result).toMatchObject({ ok: false, why: expect.stringMatching(why) });
    // A refusal with no bad part has no `at`: the key is absent
    expect(result).toEqual(index === undefined ? { ok: false, why: expect.any(String) } : { ok: false, why: expect.any(String), at: index });
  });

  it("refuses a text that is too long, and a value that is not a text", () => {
    expect(parseCron("* ".repeat(600))).toEqual({ ok: false, why: "The cron expression has more than 1000 characters." });
    for (const value of [undefined, null, 5, {}, ["* * * * *"]]) {
      expect(parseCron(value as unknown as string)).toEqual({ ok: false, why: "The cron expression is not a text." });
    }
  });

  it("does not throw, and ends each reason as a sentence", () => {
    const texts = ["\u0000", "* * * * * * * * * *", "💥 * * * *", "0 0 0 0 0", ",", "-", "/", "*/*", "1-1-1/1/1 ? L W #", "@", "@@daily", "0x10 * * * *", "1e1 * * * *", "٣ * * * *"];
    for (const text of texts) {
      const result = parseCron(text);
      expect(result.ok, text).toBe(false);
      if (!result.ok) expect(result.why, text).toMatch(/^[A-Z"].*\.$/s);
    }
  });
});

describe("nextFire in UTC", () => {
  it("gives the first minute that matches, after the instant and not at it", () => {
    expect(next("*/15 * * * *", "2026-01-01T00:00:00Z")).toBe("2026-01-01T00:15:00.000Z");
    expect(next("*/15 * * * *", "2026-01-01T00:14:59.999Z")).toBe("2026-01-01T00:15:00.000Z");
    expect(next("*/15 * * * *", "2026-01-01T00:15:00.001Z")).toBe("2026-01-01T00:30:00.000Z");
    expect(next("*/15 * * * *", "2026-01-01T00:45:00Z")).toBe("2026-01-01T01:00:00.000Z");
    expect(next("* * * * *", "2026-01-01T00:00:00Z")).toBe("2026-01-01T00:01:00.000Z");
    expect(next("* * * * *", "2026-01-01T00:00:59.999Z")).toBe("2026-01-01T00:01:00.000Z");
  });

  it("gives weekdays at 09:30", () => {
    // 2026-12-04 is a Friday
    expect(next("30 9 * * 1-5", "2026-12-04T09:29:00Z")).toBe("2026-12-04T09:30:00.000Z");
    expect(next("30 9 * * 1-5", "2026-12-04T09:30:00Z")).toBe("2026-12-07T09:30:00.000Z");
    expect(next("30 9 * * MON-FRI", "2026-12-05T12:00:00Z")).toBe("2026-12-07T09:30:00.000Z");
    expect(times("30 9 * * 1-5", "2026-12-01T00:00:00Z", "2026-12-12T00:00:00Z")).toEqual(
      ["01", "02", "03", "04", "07", "08", "09", "10", "11"].map((day) => `2026-12-${day}T09:30:00.000Z`),
    );
  });

  it("gives the 1st and the 15th", () => {
    expect(next("0 0 1,15 * *", "2026-01-01T00:00:00Z")).toBe("2026-01-15T00:00:00.000Z");
    expect(next("0 0 1,15 * *", "2026-01-15T00:00:00Z")).toBe("2026-02-01T00:00:00.000Z");
    expect(next("0 0 1,15 * *", "2026-12-15T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
  });

  it("gives February 29 only in a leap year", () => {
    expect(next("0 0 29 2 *", "2026-01-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
    expect(next("0 0 29 2 *", "2028-02-29T00:00:00Z")).toBe("2032-02-29T00:00:00.000Z");
    // 2100 is not a leap year
    expect(next("0 0 29 2 *", "2096-02-29T00:00:00Z")).toBe("2104-02-29T00:00:00.000Z");
    // 2000 was a leap year
    expect(next("0 0 29 2 *", "1996-02-29T00:00:00Z")).toBe("2000-02-29T00:00:00.000Z");
    expect(next("0 12 29 * *", "2027-01-29T12:00:00Z")).toBe("2027-03-29T12:00:00.000Z");
  });

  it("gives the end of a month and the end of a year", () => {
    expect(next("0 0 31 * *", "2026-01-31T00:00:00Z")).toBe("2026-03-31T00:00:00.000Z");
    expect(next("0 0 31 * *", "2026-03-31T00:00:00Z")).toBe("2026-05-31T00:00:00.000Z");
    expect(next("0 0 30,31 * *", "2026-01-31T00:00:00Z")).toBe("2026-03-30T00:00:00.000Z");
    expect(next("59 23 * * *", "2026-04-30T23:59:00Z")).toBe("2026-05-01T23:59:00.000Z");
    expect(next("59 23 31 12 *", "2026-12-31T23:58:59Z")).toBe("2026-12-31T23:59:00.000Z");
    expect(next("59 23 31 12 *", "2026-12-31T23:59:00Z")).toBe("2027-12-31T23:59:00.000Z");
    expect(next("*/15 * * * *", "2026-12-31T23:50:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(next("@yearly", "2026-06-01T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(next("0 6 * 3 *", "2026-03-31T06:00:00Z")).toBe("2027-03-01T06:00:00.000Z");
  });

  it("gives a time before 1970", () => {
    expect(next("30 9 * * 1-5", "1969-07-18T10:00:00Z")).toBe("1969-07-21T09:30:00.000Z");
    expect(next("0 0 1 1 *", "1899-12-31T23:59:59.999Z")).toBe("1900-01-01T00:00:00.000Z");
  });

  it("reads a list in each order, with a value more than one time", () => {
    const cron: Cron = { minutes: [30, 0, 30], hours: [17, 9], days: range(1, 31).reverse(), months: [12, 1], weekdays: [6, 5, 4, 3, 2, 1, 0], stars: ["weekday", "day"] };
    expect(fireTimes(cron, at("2026-12-31T00:00:00Z"), at("2027-01-01T10:00:00Z")).map(iso)).toEqual([
      "2026-12-31T09:00:00.000Z",
      "2026-12-31T09:30:00.000Z",
      "2026-12-31T17:00:00.000Z",
      "2026-12-31T17:30:00.000Z",
      "2027-01-01T09:00:00.000Z",
      "2027-01-01T09:30:00.000Z",
    ]);
  });
});

describe("the rule of Vixie cron for the day", () => {
  // In April 2026 the 13th is a Monday, and the Fridays are the 3rd, 10th, 17th and 24th
  const april = (text: string): (string | undefined)[] => times(text, "2026-04-01T00:00:00Z", "2026-05-01T00:00:00Z").map((time) => time?.slice(8, 10));

  it("takes a day that is in one of the two fields, when the two have no star", () => {
    expect(april("0 0 13 * 5")).toEqual(["03", "10", "13", "17", "24"]);
    expect(april("0 0 13 * FRI")).toEqual(["03", "10", "13", "17", "24"]);
    expect(april("0 0 1,15 * 1")).toEqual(["01", "06", "13", "15", "20", "27"]);
    expect(next("0 0 13 * 5", "2026-04-10T00:00:00Z")).toBe("2026-04-13T00:00:00.000Z");
    expect(next("0 0 13 * 5", "2026-04-13T00:00:00Z")).toBe("2026-04-17T00:00:00.000Z");
  });

  it("takes only the other field, when one of the two is a star", () => {
    expect(april("0 0 13 * *")).toEqual(["13"]);
    expect(april("0 0 * * 5")).toEqual(["03", "10", "17", "24"]);
    expect(april("0 0 * * *")).toHaveLength(30);
  });

  it("takes a day that is in the two fields, when one of them is a star with a step", () => {
    // The Mondays with an odd day of the month
    expect(april("0 0 */2 * 1")).toEqual(["13", "27"]);
    // A Sunday the 13th
    expect(next("0 0 13 * */7", "2026-12-06T00:00:00Z")).toBe("2026-12-13T00:00:00.000Z");
    expect(next("0 0 13 * */7", "2026-12-13T00:00:00Z")).toBe("2027-06-13T00:00:00.000Z");
  });

  it("finds a day that is many years away", () => {
    // February 29 on a Sunday: 2032, 2060 and 2088, then 2128, because 2100 is not a leap year
    expect(next("0 0 29 2 */7", "2026-12-06T00:00:00Z")).toBe("2032-02-29T00:00:00.000Z");
    expect(next("0 0 29 2 */7", "2032-02-29T00:00:00Z")).toBe("2060-02-29T00:00:00.000Z");
    expect(next("0 0 29 2 */7", "2060-02-29T00:00:00Z")).toBe("2088-02-29T00:00:00.000Z");
    expect(next("0 0 29 2 */7", "2088-02-29T00:00:00Z")).toBe("2128-02-29T00:00:00.000Z");
    expect(new Date(at("2128-02-29T00:00:00Z")).getUTCDay()).toBe(0);
  });
});

describe("a schedule with no date", () => {
  it.each(["0 0 31 2 *", "0 0 30 2 *", "0 0 31 4,6,9,11 *", "* * 30-31 feb *", "0 0 31 2 */3"])("gives no fire time for %j", (text) => {
    expect(next(text, "2026-01-01T00:00:00Z")).toBeUndefined();
    expect(next(text, "2026-01-01T00:00:00Z", NEW_YORK)).toBeUndefined();
    expect(times(text, "2026-01-01T00:00:00Z", "2099-01-01T00:00:00Z")).toEqual([]);
  });

  it("ends fast", () => {
    const cron = cronOf("0 0 31 2 *");
    const start = performance.now();
    for (let count = 0; count < 50; count += 1) expect(nextFire(cron, at("2026-01-01T00:00:00Z") + count * DAY)).toBeUndefined();
    // 50 searches of 400 years each. A scan of each minute of one such range is 210 million steps.
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("has a date when one of the two day fields gives one", () => {
    // February 31 does not exist, and a Monday of February does
    expect(next("0 0 31 2 1", "2026-01-01T00:00:00Z")).toBe("2026-02-02T00:00:00.000Z");
  });
});

describe("nextFire in a time zone", () => {
  it("reads the fields as the time on the wall of the zone", () => {
    // New York is 5 hours behind UTC in the winter and 4 hours in the summer
    expect(next("0 9 * * *", "2026-01-15T00:00:00Z", NEW_YORK)).toBe("2026-01-15T14:00:00.000Z");
    expect(next("0 9 * * *", "2026-07-15T00:00:00Z", NEW_YORK)).toBe("2026-07-15T13:00:00.000Z");
    expect(next("0 9 * * *", "2026-01-15T14:00:00Z", NEW_YORK)).toBe("2026-01-16T14:00:00.000Z");
    // The day of the zone, not the day of UTC: 20:00 on the Friday 2026-12-04 in New York
    expect(next("0 20 * * 5", "2026-12-04T00:00:00Z", NEW_YORK)).toBe("2026-12-05T01:00:00.000Z");
    // A zone with half an hour in its offset
    expect(next("0 9 * * *", "2026-01-15T00:00:00Z", "Asia/Kolkata")).toBe("2026-01-15T03:30:00.000Z");
    expect(next("*/15 * * * *", "2026-01-15T00:00:00Z", "Asia/Kathmandu")).toBe("2026-01-15T00:15:00.000Z");
    expect(next("0 0 1 1 *", "2026-06-01T00:00:00Z", "Pacific/Auckland")).toBe("2026-12-31T11:00:00.000Z");
    expect(next("0 9 * * *", "2026-01-15T00:00:00Z", "UTC")).toBe("2026-01-15T09:00:00.000Z");
  });

  it("gives the time across a change of the clock, for a time that the change does not touch", () => {
    // The clock of New York goes forward on 2026-03-08 and back on 2026-11-01
    expect(times("0 9 * * *", "2026-03-07T00:00:00Z", "2026-03-10T00:00:00Z", NEW_YORK)).toEqual([
      "2026-03-07T14:00:00.000Z",
      "2026-03-08T13:00:00.000Z",
      "2026-03-09T13:00:00.000Z",
    ]);
    expect(times("0 9 * * *", "2026-10-31T00:00:00Z", "2026-11-03T00:00:00Z", NEW_YORK)).toEqual([
      "2026-10-31T13:00:00.000Z",
      "2026-11-01T14:00:00.000Z",
      "2026-11-02T14:00:00.000Z",
    ]);
  });

  describe("the clock goes forward: 02:00 to 03:00 on 2026-03-08, at 07:00Z", () => {
    it("fires a fixed time that the clock skips at the end of the gap", () => {
      expect(times("30 2 * * *", "2026-03-07T00:00:00Z", "2026-03-10T00:00:00Z", NEW_YORK)).toEqual([
        "2026-03-07T07:30:00.000Z",
        // 02:30 does not exist on this day: the fire time is 03:00, the end of the gap
        "2026-03-08T07:00:00.000Z",
        "2026-03-09T06:30:00.000Z",
      ]);
      expect(next("30 2 * * *", "2026-03-08T06:59:59.999Z", NEW_YORK)).toBe("2026-03-08T07:00:00.000Z");
      expect(next("30 2 * * *", "2026-03-08T07:00:00Z", NEW_YORK)).toBe("2026-03-09T06:30:00.000Z");
    });

    it("fires one time for many fixed times in the gap", () => {
      expect(times("0,20,40 2 * * *", "2026-03-08T00:00:00Z", "2026-03-09T00:00:00Z", NEW_YORK)).toEqual(["2026-03-08T07:00:00.000Z"]);
      // 03:00 is also the end of the gap: the two times are one fire time
      expect(times("0 2,3 * * *", "2026-03-08T00:00:00Z", "2026-03-09T00:00:00Z", NEW_YORK)).toEqual(["2026-03-08T07:00:00.000Z"]);
      expect(times("30 1,2,3 * * *", "2026-03-08T00:00:00Z", "2026-03-09T00:00:00Z", NEW_YORK)).toEqual([
        "2026-03-08T06:30:00.000Z",
        "2026-03-08T07:00:00.000Z",
        "2026-03-08T07:30:00.000Z",
      ]);
    });

    it("does not fire a schedule with a star at a time that the clock skips", () => {
      expect(times("*/20 2 * * *", "2026-03-07T00:00:00Z", "2026-03-10T00:00:00Z", NEW_YORK)).toEqual([
        "2026-03-07T07:00:00.000Z",
        "2026-03-07T07:20:00.000Z",
        "2026-03-07T07:40:00.000Z",
        // No time on 2026-03-08: the clock does not show 02:00 to 02:59
        "2026-03-09T06:00:00.000Z",
        "2026-03-09T06:20:00.000Z",
        "2026-03-09T06:40:00.000Z",
      ]);
      expect(next("30 * * * *", "2026-03-08T06:30:00Z", NEW_YORK)).toBe("2026-03-08T07:30:00.000Z");
      expect(next("* 2 * * *", "2026-03-08T06:59:00Z", NEW_YORK)).toBe("2026-03-09T06:00:00.000Z");
      // A schedule of each minute fires each minute of real time
      expect(times("* * * * *", "2026-03-08T06:58:00Z", "2026-03-08T07:02:00Z", NEW_YORK)).toEqual([
        "2026-03-08T06:58:00.000Z",
        "2026-03-08T06:59:00.000Z",
        "2026-03-08T07:00:00.000Z",
        "2026-03-08T07:01:00.000Z",
      ]);
    });
  });

  describe("the clock goes back: 02:00 to 01:00 on 2026-11-01, at 06:00Z", () => {
    it("fires a fixed time that the clock shows two times only the first time", () => {
      expect(times("30 1 * * *", "2026-10-31T00:00:00Z", "2026-11-03T00:00:00Z", NEW_YORK)).toEqual([
        "2026-10-31T05:30:00.000Z",
        "2026-11-01T05:30:00.000Z",
        "2026-11-02T06:30:00.000Z",
      ]);
      expect(next("30 1 * * *", "2026-11-01T05:30:00Z", NEW_YORK)).toBe("2026-11-02T06:30:00.000Z");
      // 06:15Z is 01:15 for the second time, thus 01:30 is the next time on the wall. It does not fire again.
      expect(next("30 1 * * *", "2026-11-01T06:15:00Z", NEW_YORK)).toBe("2026-11-02T06:30:00.000Z");
      expect(times("0,20,40 1 * * *", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", NEW_YORK)).toEqual([
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T05:20:00.000Z",
        "2026-11-01T05:40:00.000Z",
      ]);
    });

    it("fires a schedule with a star each time that the clock shows the time", () => {
      expect(times("*/20 1 * * *", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", NEW_YORK)).toEqual([
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T05:20:00.000Z",
        "2026-11-01T05:40:00.000Z",
        "2026-11-01T06:00:00.000Z",
        "2026-11-01T06:20:00.000Z",
        "2026-11-01T06:40:00.000Z",
      ]);
      // An hourly schedule fires each hour of real time
      expect(times("@hourly", "2026-11-01T04:00:00Z", "2026-11-01T08:00:00Z", NEW_YORK)).toEqual([
        "2026-11-01T04:00:00.000Z",
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T06:00:00.000Z",
        "2026-11-01T07:00:00.000Z",
      ]);
      // After 01:50 for the first time, the second 01:10 is before 02:10
      expect(next("10 * 1 11 *", "2026-11-01T05:50:00Z", NEW_YORK)).toBe("2026-11-01T06:10:00.000Z");
      expect(next("*/30 1 * * *", "2026-11-01T05:10:00Z", NEW_YORK)).toBe("2026-11-01T05:30:00.000Z");
      expect(next("*/30 1 * * *", "2026-11-01T05:30:00Z", NEW_YORK)).toBe("2026-11-01T06:00:00.000Z");
      expect(next("*/30 1 * * *", "2026-11-01T06:10:00Z", NEW_YORK)).toBe("2026-11-01T06:30:00.000Z");
      expect(next("*/30 1 * * *", "2026-11-01T06:30:00Z", NEW_YORK)).toBe("2026-11-02T06:00:00.000Z");
    });

    it("gives no fire time for a schedule with a star and no date", () => {
      expect(next("* * 31 2 *", "2026-11-01T05:30:00Z", NEW_YORK)).toBeUndefined();
    });
  });

  it("follows a change that skips a full day", () => {
    // The clock of Apia went from the end of 2011-12-29 to the start of 2011-12-31, at 10:00Z on 2011-12-30
    const zone = "Pacific/Apia";
    // A fixed time on the day that the clock skips fires at the end of the gap
    expect(next("0 12 30 12 *", "2011-12-01T00:00:00Z", zone)).toBe("2011-12-30T10:00:00.000Z");
    expect(next("0 12 30 12 *", "2011-12-30T10:00:00Z", zone)).toBe("2012-12-29T22:00:00.000Z");
    // A schedule with a star does not fire on that day: 1,440 minutes with no instant
    expect(next("* * 30 12 *", "2011-12-29T00:00:00Z", zone)).toBe("2012-12-29T10:00:00.000Z");
    expect(next("0 * * * *", "2011-12-30T09:00:00Z", zone)).toBe("2011-12-30T10:00:00.000Z");
  });

  it("follows a change of half an hour", () => {
    // The clock of Lord Howe Island goes back from 02:00 to 01:30 on 2026-04-05, at 15:00Z on 2026-04-04
    const zone = "Australia/Lord_Howe";
    expect(times("45 1 * * *", "2026-04-04T00:00:00Z", "2026-04-06T00:00:00Z", zone)).toEqual(["2026-04-04T14:45:00.000Z", "2026-04-05T15:15:00.000Z"]);
    expect(times("45 * * * *", "2026-04-04T14:00:00Z", "2026-04-04T16:00:00Z", zone)).toEqual(["2026-04-04T14:45:00.000Z", "2026-04-04T15:15:00.000Z"]);
  });
});

describe("fireTimes", () => {
  it("has the start of the range and does not have its end", () => {
    const cron = cronOf("*/15 * * * *");
    expect(fireTimes(cron, at("2026-01-01T00:00:00Z"), at("2026-01-01T01:00:00Z")).map(iso)).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:15:00.000Z",
      "2026-01-01T00:30:00.000Z",
      "2026-01-01T00:45:00.000Z",
    ]);
    expect(fireTimes(cron, at("2026-01-01T00:00:00.001Z"), at("2026-01-01T00:15:00.001Z")).map(iso)).toEqual(["2026-01-01T00:15:00.000Z"]);
    // A start between two milliseconds
    expect(fireTimes(cron, at("2026-01-01T00:15:00Z") - 0.5, at("2026-01-01T00:15:00Z") + 0.5).map(iso)).toEqual(["2026-01-01T00:15:00.000Z"]);
    expect(fireTimes(cron, at("2026-01-01T00:15:00Z") + 0.5, at("2026-01-01T00:30:00Z")).map(iso)).toEqual([]);
    expect(fireTimes(cron, at("2026-01-01T01:00:00Z"), at("2026-01-01T00:00:00Z"))).toEqual([]);
    expect(fireTimes(cron, at("2026-01-01T00:00:00Z"), at("2026-01-01T00:00:00Z"))).toEqual([]);
  });

  it("stops at the limit, thus a schedule of each minute stays small in a range of a year", () => {
    const cron = cronOf("* * * * *");
    const from = at("2026-01-01T00:00:00Z");
    const year = fireTimes(cron, from, from + 365 * DAY);
    expect(year).toHaveLength(1000);
    expect(year[0]).toBe(from);
    expect(year[999]).toBe(from + 999 * MINUTE);
    expect(fireTimes(cron, from, from + 365 * DAY, { limit: 5 })).toEqual([0, 1, 2, 3, 4].map((index) => from + index * MINUTE));
    expect(fireTimes(cron, from, from + 365 * DAY, { limit: 0 })).toEqual([]);
    expect(fireTimes(cron, from, from + 2 * DAY, { limit: 5000 })).toHaveLength(2880);
    // The next page starts 1 millisecond after the last instant
    const page = fireTimes(cron, (year[999] as number) + 1, from + 365 * DAY, { limit: 3 });
    expect(page).toEqual([1000, 1001, 1002].map((index) => from + index * MINUTE));
    expect(fireTimes(cron, from, from + HOUR, { limit: 5, zone: NEW_YORK })).toHaveLength(5);
  });

  it("gives the same instants as nextFire, one after the other", () => {
    for (const zone of [undefined, NEW_YORK]) {
      const cron = cronOf("7,37 */5 * * *");
      const from = at("2026-10-30T00:00:00Z");
      const expected: number[] = [];
      for (let after = from - 1; expected.length < 40; ) {
        after = nextFire(cron, after, { zone }) as number;
        expected.push(after);
      }
      expect(fireTimes(cron, from, (expected[39] as number) + 1, { zone })).toEqual(expected);
    }
  });
});

describe("bad input", () => {
  const good = cronOf("0 0 * * *");
  const t = at("2026-01-01T00:00:00Z");
  const bad: readonly (readonly [name: string, cron: unknown])[] = [
    ["no schedule", undefined],
    ["null", null],
    ["a text", "0 0 * * *"],
    ["the result of parseCron", parseCron("0 0 * * *")],
    ["an empty list", { ...good, minutes: [] }],
    ["a minute of 60", { ...good, minutes: [0, 60] }],
    ["an hour of 24", { ...good, hours: [24] }],
    ["a day of 0", { ...good, days: [0] }],
    ["a month of 13", { ...good, months: [13] }],
    ["a weekday of 7", { ...good, weekdays: [7] }],
    ["a value that is not a whole number", { ...good, hours: [1.5] }],
    ["a value that is a text", { ...good, hours: ["1"] }],
    ["a list that is not an array", { ...good, days: new Set([1]) }],
    ["no list of stars", { ...good, stars: undefined }],
  ];

  it.each(bad)("gives no fire time for a schedule with %s", (_name, cron) => {
    expect(nextFire(cron as Cron, t)).toBeUndefined();
    expect(fireTimes(cron as Cron, t, t + 365 * DAY)).toEqual([]);
  });

  it("gives no fire time for a zone that does not exist", () => {
    expect(nextFire(good, t, { zone: "Mars/Olympus_Mons" })).toBeUndefined();
    expect(nextFire(good, t, { zone: "" })).toBeUndefined();
    expect(fireTimes(good, t, t + DAY, { zone: "Mars/Olympus_Mons" })).toEqual([]);
    expect(fireTimes(cronOf("* * * * *"), t, t + DAY, { zone: "Mars/Olympus_Mons" })).toEqual([]);
  });

  it("gives no fire time for an instant that is not a date", () => {
    for (const instant of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1, -8.64e15 - 2, "2026-01-01" as unknown as number, undefined as unknown as number]) {
      expect(nextFire(good, instant)).toBeUndefined();
      expect(nextFire(good, instant, { zone: NEW_YORK })).toBeUndefined();
      expect(fireTimes(good, instant, t)).toEqual([]);
    }
    expect(fireTimes(good, t, Number.NaN)).toEqual([]);
    expect(fireTimes(good, t, Number.POSITIVE_INFINITY, { limit: 3 })).toHaveLength(3);
  });

  it("gives no fire time for a limit that is not a whole number of 0 or more", () => {
    for (const limit of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "3" as unknown as number]) {
      expect(fireTimes(good, t, t + 365 * DAY, { limit })).toEqual([]);
    }
    // An absent limit is the default
    expect(fireTimes(good, t, t + 3 * DAY, { limit: undefined, zone: undefined })).toHaveLength(3);
  });

  it("gives no fire time past the last date", () => {
    // The last instant of a date is 275760-09-13T00:00:00Z
    const last = 8.64e15;
    expect(nextFire(good, last - 1)).toBe(last);
    expect(nextFire(good, last)).toBeUndefined();
    expect(nextFire(cronOf("* * * * *"), last)).toBeUndefined();
    expect(nextFire(cronOf("0 0 1 1 *"), last - 1)).toBeUndefined();
    expect(nextFire(cronOf("0 0 1 1 *"), last - 1, { zone: NEW_YORK })).toBeUndefined();
    expect(nextFire(cronOf("* * * * *"), last, { zone: NEW_YORK })).toBeUndefined();
    expect(fireTimes(cronOf("0 12 * * *"), last - 3 * DAY, last + 1)).toHaveLength(3);
    expect(iso(nextFire(good, -last))).toBe("-271821-04-21T00:00:00.000Z");
  });
});

describe("nextFire against a scan of each minute", () => {
  // Each schedule has a date in each range of 40 days, but the two last ones
  const texts = [
    "* * * * *",
    "*/15 * * * *",
    "7 * * * *",
    "0 */6 * * *",
    "30 9 * * 1-5",
    "0 0 1,15 * *",
    "0 0 13 * 5",
    "0 0 */2 * 1",
    "59 23 28-31 * *",
    "5-55/10 22-23,0-1 * * *",
    "0 12 * * 0",
    "0 0 1 * *",
    "*/7 */5 */3 * *",
    "0 0 31 * 6",
    "23 4 * 2 *",
    "15,45 8-18/2 * 1,6,12 MON,WED,FRI",
  ];
  // A grid of instants over 12 years. The step is not a whole count of minutes, days or weeks.
  const starts = Array.from({ length: 24 }, (_, index) => at("2019-12-28T21:47:13.250Z") + index * (182 * DAY + 5 * HOUR + 11 * MINUTE + 4321));
  const SCAN_MINUTES = 40 * 1440;

  it.each(texts)("%s: the fire time is after the instant, it matches, and no minute before it matches", (text) => {
    const cron = cronOf(text);
    for (const start of starts) {
      const found = nextFire(cron, start) as number;
      const name = `${text} after ${iso(start)}`;
      expect(found, name).toBeGreaterThan(start);
      expect(found % MINUTE, name).toBe(0);
      expect(matchesWall(cron, found), name).toBe(true);
      const expected = scanNext(cron, start, SCAN_MINUTES);
      // No minute of the scan matches: the fire time is after the scan
      if (expected === undefined) expect(found, name).toBeGreaterThan(start + SCAN_MINUTES * MINUTE);
      else expect(iso(found), name).toBe(iso(expected));
    }
  });

  it("finds no earlier minute for a time that is 11 months away", () => {
    const cron = cronOf("23 4 * 2 *");
    const after = at("2026-02-28T04:23:00Z");
    expect(iso(nextFire(cron, after))).toBe("2027-02-01T04:23:00.000Z");
    expect(iso(scanNext(cron, after, 366 * 1440))).toBe("2027-02-01T04:23:00.000Z");
  });

  it("gives each matching minute of a range, and no other", () => {
    // 14 days across the end of a year
    const from = at("2027-12-25T00:00:00Z");
    for (const text of texts) {
      const cron = cronOf(text);
      const expected: number[] = [];
      for (let minute = 0; minute < 14 * 1440; minute += 1) {
        if (matchesWall(cron, from + minute * MINUTE)) expected.push(from + minute * MINUTE);
      }
      expect(fireTimes(cron, from, from + 14 * DAY, { limit: 100_000 }), text).toEqual(expected);
    }
  });
});

describe("fireTimes in a zone against a scan of each minute", () => {
  // Each offset of these zones in 2026 is a whole count of minutes, thus each fire time is a minute of UTC
  const zones = [NEW_YORK, "Europe/London", "Australia/Lord_Howe", "America/St_Johns", "Asia/Kolkata", "Pacific/Apia"];

  /** The ranges of the scan in a zone: 36 hours each side of each change of its clock in 2026. A zone with no change has one range of 3 days. */
  const rangesOf = (zone: string): (readonly [from: number, until: number])[] => {
    const changes = offsetChanges(at("2026-01-01T00:00:00Z"), at("2027-01-01T00:00:00Z"), zone);
    if (changes === undefined) throw new Error(`${zone} is not a zone of this computer`);
    if (changes.length === 0) return [[at("2026-03-07T00:00:00Z"), at("2026-03-10T00:00:00Z")]];
    return changes.map((change) => [change - 36 * HOUR, change + 36 * HOUR] as const);
  };

  it("scans the changes of the clock of each zone", () => {
    expect(rangesOf(NEW_YORK).map(([from]) => iso(from + 36 * HOUR))).toEqual(["2026-03-08T07:00:00.000Z", "2026-11-01T06:00:00.000Z"]);
    expect(rangesOf("Europe/London").map(([from]) => iso(from + 36 * HOUR))).toEqual(["2026-03-29T01:00:00.000Z", "2026-10-25T01:00:00.000Z"]);
    // A change of 30 minutes
    expect(rangesOf("Australia/Lord_Howe").map(([from]) => iso(from + 36 * HOUR))).toEqual(["2026-04-04T15:00:00.000Z", "2026-10-03T15:30:00.000Z"]);
    // An offset with half an hour
    expect(rangesOf("America/St_Johns").map(([from]) => iso(from + 36 * HOUR))).toEqual(["2026-03-08T05:30:00.000Z", "2026-11-01T04:30:00.000Z"]);
    expect(rangesOf("Asia/Kolkata")).toHaveLength(1);
    expect(rangesOf("Pacific/Apia")).toHaveLength(1);
  });

  it.each(zones)("in %s, a schedule with a star fires at each instant whose time on the wall matches", (zone) => {
    const texts = ["*/20 * * * *", "30 * * * *", "* 1-2 * * 0", "*/10 1,2,3 * * *", "15 */3 * * *", "0 * * * *", "*/45 0-4 * * 6,0"];
    for (const [from, until] of rangesOf(zone)) {
      const locals: NonNullable<ReturnType<typeof localTime>>[] = [];
      for (let instant = from; instant < until; instant += MINUTE) {
        const local = localTime(instant, zone);
        if (local === undefined) throw new Error(`no local time in ${zone}`);
        locals.push(local);
      }
      for (const text of texts) {
        const cron = cronOf(text);
        const expected = locals.flatMap((local, index) => (matches(cron, local.minute, local.hour, local.day, local.month, local.weekday) ? [from + index * MINUTE] : []));
        expect(fireTimes(cron, from, until, { zone, limit: 100_000 }).map(iso), `${text} in ${zone}`).toEqual(expected.map(iso));
      }
    }
  });

  it.each(zones)("in %s, a fixed time fires at the first instant of each matching time on the wall", (zone) => {
    const texts = ["30 2 * * *", "0,20,40 1-3 * * *", "45 1 * * 0", "0 0 * * *", "59 23 * * *", "10 3 1-7 * *", "15 1,2 * * 6,0"];
    for (const [from, until] of rangesOf(zone)) {
      for (const text of texts) {
        const cron = cronOf(text);
        const found = new Set<number>();
        // The times on the wall from 2 days before the range to 2 days after it
        for (let wall = from - 2 * DAY; wall < until + 2 * DAY; wall += MINUTE) {
          if (!matchesWall(cron, wall)) continue;
          const first = firstInstantOf(wall, zone);
          if (first !== undefined && first >= from && first < until) found.add(first);
        }
        const expected = [...found].sort((a, b) => a - b);
        const fired = fireTimes(cron, from, until, { zone, limit: 100_000 });
        expect(fired.map(iso), `${text} in ${zone}`).toEqual(expected.map(iso));
        for (const instant of fired) {
          const local = localTime(instant, zone);
          if (local === undefined) throw new Error(`no local time in ${zone}`);
          const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
          // The instant is not the second one of a time that the clock shows two times
          expect(instantsOf(wall, zone)?.[0], `${text} in ${zone} at ${iso(instant)}`).toBe(instant);
          // The time on the wall matches, or the instant is the end of a gap with a matching time
          if (!matchesWall(cron, wall)) expect(offsetChanges(instant - 1, instant, zone), `${text} in ${zone} at ${iso(instant)}`).toEqual([instant]);
        }
      }
    }
  });
});

describe("lastFire", () => {
  const texts = ["* * * * *", "*/20 * * * *", "30 2 * * *", "45 1 * * 0", "0 0 1,15 * 5", "7,37 */5 * * *", "@monthly"];
  const zones = [undefined, NEW_YORK, "Europe/London", "Australia/Lord_Howe"];

  it.each(texts)("%s: it is a fire time with no later one up to the instant, also at a change of the clock", (text) => {
    const cron = cronOf(text);
    for (const zone of zones)
      for (const middle of ["2026-03-08T07:00:00Z", "2026-03-29T01:00:00Z", "2026-04-04T15:00:00Z", "2026-10-25T01:00:00Z", "2026-11-01T06:00:00Z"]) {
        for (let step = -9; step <= 9; step += 1) {
          const instant = at(middle) + step * 23 * MINUTE + step;
          const last = lastFire(cron, instant, { zone }) as number;
          expect(fireTimes(cron, last, instant + 1, { zone }), `${zone} ${iso(instant)}`).toEqual([last]);
        }
      }
  });

  it("has the instant itself, and agrees with nextFire", () => {
    const cron = cronOf("15 9 * * 1-5");
    const fire = nextFire(cron, at("2026-12-25T00:00:00Z")) as number;
    expect(lastFire(cron, fire)).toBe(fire);
    expect(lastFire(cron, fire + 0.5)).toBe(fire);
    expect(iso(lastFire(cron, fire - 1))).toBe("2026-12-24T09:15:00.000Z");
  });

  it("finds a leap day 8 years back", () => {
    expect(iso(lastFire(cronOf("0 0 29 2 *"), at("2104-02-28T00:00:00Z")))).toBe("2096-02-29T00:00:00.000Z");
  });

  it("gives undefined for no date, a bad zone and an instant that is not a date", () => {
    expect(lastFire(cronOf("0 0 30 2 *"), at("2026-01-01T00:00:00Z"))).toBeUndefined();
    expect(lastFire(cronOf("@daily"), at("2026-01-01T00:00:00Z"), { zone: "No/Where" })).toBeUndefined();
    expect(lastFire(cronOf("@daily"), Number.NaN)).toBeUndefined();
    expect(lastFire(cronOf("@daily"), Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});

describe("firstFire and dueFire", () => {
  const morning = { cron: cronOf("0 9 * * *"), zone: NEW_YORK };
  const noon = { cron: cronOf("0 12 * * *") };

  it("gives the first fire time of the list and its schedule", () => {
    expect(firstFire([morning, noon], at("2026-12-25T11:00:00Z"))).toEqual({ at: at("2026-12-25T12:00:00Z"), index: 1 });
    expect(firstFire([morning, noon], at("2026-12-25T12:00:00Z"))).toEqual({ at: at("2026-12-25T14:00:00Z"), index: 0 });
    // the first schedule of the list wins a tie
    expect(firstFire([noon, noon], at("2026-12-25T11:00:00Z"))?.index).toBe(0);
    expect(firstFire([], 0)).toBeUndefined();
  });

  it("gives one start for a week of missed fire times, and counts them", () => {
    expect(dueFire([noon], at("2026-12-18T12:00:00Z"), at("2026-12-25T12:00:00Z"))).toEqual({ at: at("2026-12-25T12:00:00Z"), index: 0, missed: 6 });
    expect(dueFire([noon], at("2026-12-18T12:00:00Z"), at("2026-12-25T11:59:59Z"))).toEqual({ at: at("2026-12-24T12:00:00Z"), index: 0, missed: 5 });
  });

  it("gives nothing when no fire time passed since the last start", () => {
    expect(dueFire([noon], at("2026-12-25T12:00:00Z"), at("2026-12-26T11:59:00Z"))).toBeUndefined();
    expect(dueFire([noon], at("2026-12-26T00:00:00Z"), at("2026-12-25T00:00:00Z"))).toBeUndefined();
    expect(dueFire([], 0, at("2026-12-25T00:00:00Z"))).toBeUndefined();
  });

  it("counts an instant of two schedules one time, and stops the count at the limit", () => {
    const since = at("2026-12-20T12:00:00Z");
    const now = at("2026-12-25T13:00:00Z");
    expect(dueFire([noon, noon], since, now)).toEqual({ at: at("2026-12-25T12:00:00Z"), index: 0, missed: 4 });
    expect(dueFire([morning, noon], since, now)?.missed).toBe(9);
    expect(dueFire([noon], since, now, { limit: 2 })?.missed).toBe(2);
    expect(dueFire([noon], since, now, { limit: 0.5 })?.missed).toBe(0);
  });
});
