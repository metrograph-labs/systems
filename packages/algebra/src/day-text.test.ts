import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dayText, localTime } from "./clock.ts";

const at = (iso: string): number => Date.parse(iso);
const NEW_YORK = "America/New_York";

describe("dayText", () => {
  it("gives the five shapes of the pages", () => {
    // 2026-12-03T19:05Z is 2:05 PM on Thursday in New York, and 4:05 AM on Friday in Tokyo
    const instant = at("2026-12-03T19:05:00Z");
    expect(dayText(instant, { zone: NEW_YORK })).toBe("Dec 3");
    expect(dayText(instant, { zone: NEW_YORK, year: true })).toBe("Dec 3, 2026");
    expect(dayText(instant, { zone: NEW_YORK, weekday: true })).toBe("Thu, Dec 3");
    expect(dayText(instant, { zone: NEW_YORK, clock: true })).toBe("Dec 3, 2:05 PM");
    expect(dayText(instant, { zone: "Asia/Tokyo", weekday: true, clock: true })).toBe("Fri, Dec 4, 4:05 AM");
    expect(dayText(instant, { zone: NEW_YORK, weekday: true, year: true, clock: true })).toBe("Thu, Dec 3, 2026, 2:05 PM");
  });

  it("follows the wall clock across midnight on the day that DST ends in New York (2026-11-01)", () => {
    const text = (iso: string): string | undefined => dayText(at(iso), { zone: NEW_YORK, weekday: true, clock: true });
    expect(text("2026-11-01T03:59:00Z")).toBe("Sat, Oct 31, 11:59 PM");
    expect(text("2026-11-01T04:00:00Z")).toBe("Sun, Nov 1, 12:00 AM");
    // 1:30 AM occurs two times: first in EDT, then in EST
    expect(text("2026-11-01T05:30:00Z")).toBe("Sun, Nov 1, 1:30 AM");
    expect(text("2026-11-01T06:30:00Z")).toBe("Sun, Nov 1, 1:30 AM");
    expect(text("2026-11-01T17:00:00Z")).toBe("Sun, Nov 1, 12:00 PM");
    // the day has 25 hours: its last minute is at 04:59Z on the next day
    expect(text("2026-11-02T04:59:00Z")).toBe("Sun, Nov 1, 11:59 PM");
    expect(text("2026-11-02T05:00:00Z")).toBe("Mon, Nov 2, 12:00 AM");
  });

  it("gives undefined for a bad zone, an instant that is not a date and a year out of 1 to 9999", () => {
    expect(dayText(0, { zone: "Not/AZone" })).toBeUndefined();
    expect(dayText(Number.NaN, { zone: "UTC" })).toBeUndefined();
    expect(dayText(at("+010000-01-01T00:00:00Z"), { zone: "UTC" })).toBeUndefined();
    expect(dayText(at("0001-01-01T00:00:00Z"), { zone: "UTC", year: true })).toBe("Jan 1, 1");
  });

  it("gives the text of Intl en-US with a plain space, for each shape, zone and instant of a grid", () => {
    const zones = ["UTC", NEW_YORK, "Europe/Berlin", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Kiritimati"];
    const shapes = [{}, { year: true }, { weekday: true }, { clock: true }, { weekday: true, clock: true }, { year: true, weekday: true, clock: true }, { clock: true, seconds: true }, { year: true, weekday: true, clock: true, seconds: true }];
    // one formatter for each zone and shape: with a formatter for each text, a slow runner passed the time limit of the test
    const cases = zones.flatMap((zone) =>
      shapes.map((shape) => {
        const options: Intl.DateTimeFormatOptions = { timeZone: zone, month: "short", day: "numeric" };
        if ("year" in shape) options.year = "numeric";
        if ("weekday" in shape) options.weekday = "short";
        if ("clock" in shape) Object.assign(options, { hour: "numeric", minute: "2-digit", hour12: true });
        if ("seconds" in shape) options.second = "2-digit";
        return { zone, shape, format: new Intl.DateTimeFormat("en-US", options) };
      }),
    );
    const start = at("1999-12-31T00:00:00Z");
    const bad: string[] = [];
    for (let index = 0; index < 400; index += 1) {
      // a step of 7919 minutes reaches each hour and each day of the week
      const instant = start + index * 7919 * 60_000 + index * 13_000;
      for (const { zone, shape, format } of cases) {
        const expected = format.format(instant).replace(/[\u202f\u00a0]/g, " ");
        const got = dayText(instant, { zone, ...shape });
        if (got !== expected) bad.push(`${new Date(instant).toISOString()} ${zone} ${JSON.stringify(shape)}: ${String(got)} against ${expected}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it("gives only the time with `date: false` and `clock: true`", () => {
    const instant = at("2026-12-03T19:05:00Z");
    expect(dayText(instant, { zone: NEW_YORK, clock: true, date: false })).toBe("2:05 PM");
    expect(dayText(instant, { zone: "Asia/Tokyo", clock: true, date: false })).toBe("4:05 AM");
    expect(dayText(at("2026-12-03T05:00:00Z"), { zone: NEW_YORK, clock: true, date: false })).toBe("12:00 AM");
    // the year and the day of the week are parts of the day, so they go too
    expect(dayText(instant, { zone: NEW_YORK, year: true, weekday: true, clock: true, date: false })).toBe("2:05 PM");
    // with true or with no value, the text keeps the date
    expect(dayText(instant, { zone: NEW_YORK, clock: true, date: true })).toBe("Dec 3, 2:05 PM");
    expect(dayText(instant, { zone: NEW_YORK, clock: true, date: undefined })).toBe("Dec 3, 2:05 PM");
  });

  it("gives undefined for `date: false` with no clock, and for a bad zone or instant", () => {
    const instant = at("2026-12-03T19:05:00Z");
    expect(dayText(instant, { zone: NEW_YORK, date: false })).toBeUndefined();
    expect(dayText(instant, { zone: NEW_YORK, year: true, weekday: true, clock: false, date: false })).toBeUndefined();
    expect(dayText(instant, { zone: "Not/AZone", clock: true, date: false })).toBeUndefined();
    expect(dayText(Number.NaN, { zone: "UTC", clock: true, date: false })).toBeUndefined();
  });

  it("gives with `date: false` the end of the text with the date, for each instant, zone and shape", () => {
    const flag = fc.option(fc.boolean(), { nil: undefined });
    fc.assert(
      fc.property(
        fc.integer({ min: at("0001-01-02T00:00:00Z"), max: at("9999-12-30T00:00:00Z") }),
        fc.constantFrom("UTC", NEW_YORK, "Europe/Berlin", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Kiritimati"),
        flag,
        flag,
        (instant, zone, year, weekday) => {
          const full = dayText(instant, { zone, year, weekday, clock: true });
          const time = dayText(instant, { zone, year, weekday, clock: true, date: false });
          const day = dayText(instant, { zone, year, weekday });
          expect(time).toMatch(/^(?:1[0-2]|[1-9]):[0-5][0-9] [AP]M$/);
          expect(full).toBe(`${String(day)}, ${String(time)}`);
        },
      ),
      { seed: 20261222, numRuns: 500 },
    );
  });

  it("gives the five shapes in a second language with `locale`, and en-US with no `locale`", () => {
    const instant = at("2026-12-03T19:05:00Z");
    const german = { zone: "Europe/Berlin", locale: "de-DE" };
    expect(dayText(instant, german)).toBe("3. Dez.");
    expect(dayText(instant, { ...german, year: true })).toBe("3. Dez. 2026");
    expect(dayText(instant, { ...german, weekday: true })).toBe("Do., 3. Dez.");
    expect(dayText(instant, { ...german, clock: true })).toBe("3. Dez., 20:05");
    expect(dayText(instant, { ...german, weekday: true, clock: true })).toBe("Do., 3. Dez., 20:05");
    expect(dayText(instant, { ...german, weekday: true, year: true, clock: true })).toBe("Do., 3. Dez. 2026, 20:05");
    expect(dayText(instant, { ...german, clock: true, date: false })).toBe("20:05");
    // the zone of the reader gives the day in each language
    expect(dayText(instant, { ...german, zone: "Asia/Tokyo", weekday: true })).toBe("Fr., 4. Dez.");
    for (const locale of [undefined, "en-US"]) expect(dayText(instant, { zone: NEW_YORK, weekday: true, clock: true, locale })).toBe("Thu, Dec 3, 2:05 PM");
  });

  it("gives plain spaces in each language, and undefined for a text that is not a language tag", () => {
    const instant = at("2026-12-03T19:05:00Z");
    for (const locale of ["en-CA", "en-GB", "fr-FR", "ja-JP", "pt-BR"]) {
      expect(dayText(instant, { zone: NEW_YORK, weekday: true, year: true, clock: true, locale }), locale).toMatch(/^[^\u00a0\u202f]+$/);
    }
    expect(dayText(instant, { zone: NEW_YORK, locale: "not a tag" })).toBeUndefined();
    expect(dayText(instant, { zone: NEW_YORK, locale: "" })).toBeUndefined();
    expect(dayText(instant, { zone: NEW_YORK, locale: "a".repeat(200) })).toBeUndefined();
    expect(dayText(instant, { zone: "Not/AZone", locale: "de-DE" })).toBeUndefined();
    expect(dayText(Number.NaN, { zone: "UTC", locale: "de-DE" })).toBeUndefined();
    expect(dayText(instant, { zone: "UTC", locale: "de-DE", date: false })).toBeUndefined();
    expect(dayText(at("+010000-01-01T00:00:00Z"), { zone: "UTC", locale: "de-DE" })).toBeUndefined();
  });

  it("gives the seconds with `seconds: true` and `clock: true`", () => {
    const instant = at("2026-12-03T19:05:09.999Z");
    expect(dayText(instant, { zone: NEW_YORK, clock: true, seconds: true })).toBe("Dec 3, 2:05:09 PM");
    expect(dayText(instant, { zone: NEW_YORK, clock: true, seconds: true, date: false })).toBe("2:05:09 PM");
    expect(dayText(at("2026-12-03T05:00:00Z"), { zone: NEW_YORK, clock: true, seconds: true, date: false })).toBe("12:00:00 AM");
    expect(dayText(instant, { zone: "Europe/Berlin", locale: "de-DE", clock: true, seconds: true })).toBe("3. Dez., 20:05:09");
    // the format of the text with no seconds is a different entry of the cache
    expect(dayText(instant, { zone: "Europe/Berlin", locale: "de-DE", clock: true })).toBe("3. Dez., 20:05");
    for (const seconds of [false, undefined]) expect(dayText(instant, { zone: NEW_YORK, clock: true, seconds })).toBe("Dec 3, 2:05 PM");
  });

  it("changes nothing with `seconds: true` and no clock", () => {
    const instant = at("2026-12-03T19:05:09Z");
    for (const locale of [undefined, "de-DE"]) {
      expect(dayText(instant, { zone: "UTC", locale, seconds: true })).toBe(dayText(instant, { zone: "UTC", locale }));
      expect(dayText(instant, { zone: "UTC", locale, seconds: true, date: false })).toBeUndefined();
    }
  });

  it("gives with `seconds: true` the text with no seconds and the second of localTime in it, for each instant and zone", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: at("0001-01-02T00:00:00Z"), max: at("9999-12-30T00:00:00Z") }),
        fc.constantFrom("UTC", NEW_YORK, "Europe/Berlin", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Kiritimati"),
        fc.boolean(),
        (instant, zone, date) => {
          const text = dayText(instant, { zone, clock: true, seconds: true, date }) ?? "";
          const second = /:([0-5][0-9]) [AP]M$/.exec(text)?.[1];
          expect(Number(second)).toBe(localTime(instant, zone)?.second);
          expect(text.replace(/:[0-5][0-9]( [AP]M)$/, "$1")).toBe(dayText(instant, { zone, clock: true, date }));
        },
      ),
      { seed: 20261224, numRuns: 500 },
    );
  });

  it("gives the day of localTime", () => {
    const instant = at("2026-06-15T23:30:00Z");
    const local = localTime(instant, "Asia/Kolkata");
    expect(local?.day).toBe(16);
    expect(dayText(instant, { zone: "Asia/Kolkata" })).toBe("Jun 16");
  });
});
