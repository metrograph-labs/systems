import { describe, expect, it } from "vitest";
import {
  type Recurrence,
  addDays,
  addMonths,
  dateOf,
  dateOfDay,
  dayNumber,
  daysBetween,
  instantNanos,
  instantText,
  nextOccurrence,
  occurrence,
  occurrencesBetween,
  recurrenceProblems,
  utcText,
  weekdayOfDate,
} from "./clock.ts";

describe("calendar dates", () => {
  it("counts days from 1970-01-01, in the two directions", () => {
    expect(dayNumber("1970-01-01")).toBe(0);
    expect(dayNumber("2026-12-01")).toBe(20788);
    expect(dayNumber("1969-12-31")).toBe(-1);
    expect(dateOfDay(20788)).toBe("2026-12-01");
    expect(dateOfDay(dayNumber("0001-01-01") ?? Number.NaN)).toBe("0001-01-01");
    expect(dateOfDay(dayNumber("9999-12-31") ?? Number.NaN)).toBe("9999-12-31");
  });

  it("refuses a text that is not a real date, and a day out of range", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "2026-1-01", "20261201", "", "0000-01-01", "2027-02-29"]) expect(dayNumber(bad)).toBeUndefined();
    expect(dayNumber("2028-02-29")).toBe(21243);
    expect(dateOfDay(0.5)).toBeUndefined();
    expect(dateOfDay((dayNumber("9999-12-31") ?? 0) + 1)).toBeUndefined();
    expect(dayNumber(42 as unknown as string)).toBeUndefined();
  });

  it("reads a year from 0 to 99 as that year, not as 1900 to 1999", () => {
    expect(addDays("0050-12-31", 1)).toBe("0051-01-01");
    expect(addMonths("0099-12-15", 1)).toBe("0100-01-15");
  });

  it("adds days and gives the days between two dates", () => {
    expect(addDays("2026-12-01", 15)).toBe("2026-12-16");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-01", 1.5)).toBeUndefined();
    expect(daysBetween("2026-12-01", "2028-09-12")).toBe(651);
    expect(daysBetween("2028-09-12", "2026-12-01")).toBe(-651);
    expect(daysBetween("2026-12-01", "bad")).toBeUndefined();
  });

  it("adds months and goes to the last day of a short month", () => {
    expect(addMonths("2027-01-31", 1)).toBe("2027-02-28");
    expect(addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-15");
    expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonths("2028-02-29", 12)).toBe("2029-02-28");
    expect(addMonths("2026-12-15", 0.5)).toBeUndefined();
  });

  it("agrees with the days of each month over 400 years", () => {
    // A cycle of the Gregorian calendar has 146,097 days. Each step of one month adds the days of the month before it.
    let date = "2000-01-01";
    let total = 0;
    for (let n = 0; n < 4800; n += 1) {
      const next = addMonths(date, 1) ?? "";
      total += daysBetween(date, next) ?? Number.NaN;
      date = next;
    }
    expect(date).toBe("2400-01-01");
    expect(total).toBe(146097);
  });

  it("gives the day of the week", () => {
    expect(weekdayOfDate("1970-01-01")).toBe(4);
    expect(weekdayOfDate("2026-11-21")).toBe(6);
    expect(weekdayOfDate("1969-12-28")).toBe(0);
    expect(weekdayOfDate("bad")).toBeUndefined();
  });

  it("gives the date of an instant on the wall clock of a zone", () => {
    const instant = Date.parse("2026-12-01T03:30:00Z");
    expect(dateOf(instant, "UTC")).toBe("2026-12-01");
    expect(dateOf(instant, "America/New_York")).toBe("2026-11-30");
    expect(dateOf(instant, "Asia/Tokyo")).toBe("2026-12-01");
    expect(dateOf(instant, "Not/AZone")).toBeUndefined();
    expect(dateOf(Number.NaN, "UTC")).toBeUndefined();
  });
});

describe("recurrence rules", () => {
  const monthly: Recurrence = { start: "2027-01-31", every: 1, unit: "month" };

  it("gives each date from the start, not from the date before it", () => {
    expect(occurrencesBetween(monthly, "2027-01-01", "2027-05-31")).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
    expect(occurrence({ start: "2028-02-29", every: 1, unit: "year" }, 1)).toBe("2029-02-28");
    expect(occurrence({ start: "2028-02-29", every: 1, unit: "year" }, 4)).toBe("2032-02-29");
  });

  it("gives the dates of each unit", () => {
    expect(occurrencesBetween({ start: "2026-12-01", every: 3, unit: "day" }, "2026-12-01", "2026-12-10")).toEqual(["2026-12-01", "2026-12-04", "2026-12-07", "2026-12-10"]);
    expect(occurrencesBetween({ start: "2026-11-21", every: 2, unit: "week" }, "2026-11-22", "2027-01-01")).toEqual(["2026-12-05", "2026-12-19"]);
    expect(occurrencesBetween({ start: "2026-12-01", every: 6, unit: "month" }, "2026-01-01", "2028-01-01")).toEqual(["2026-12-01", "2027-06-01", "2027-12-01"]);
    expect(occurrence({ start: "2026-12-01", every: 1, unit: "year" }, 3)).toBe("2029-12-01");
  });

  it("stops at until and at count", () => {
    expect(occurrencesBetween({ ...monthly, until: "2027-03-31" }, "2027-01-01", "2028-01-01")).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(occurrencesBetween({ ...monthly, count: 2 }, "2027-01-01", "2028-01-01")).toEqual(["2027-01-31", "2027-02-28"]);
    expect(occurrence({ ...monthly, count: 2 }, 2)).toBeUndefined();
    expect(nextOccurrence({ ...monthly, until: "2027-03-30" }, "2027-03-01")).toBeUndefined();
    expect(occurrencesBetween({ ...monthly, count: 0 }, "2027-01-01", "2028-01-01")).toEqual([]);
  });

  it("holds the limit of the dates", () => {
    expect(occurrencesBetween({ start: "2026-01-01", every: 1, unit: "day" }, "2026-01-01", "2030-01-01")).toHaveLength(1000);
    expect(occurrencesBetween({ start: "2026-01-01", every: 1, unit: "day" }, "2026-01-01", "2030-01-01", 3)).toEqual(["2026-01-01", "2026-01-02", "2026-01-03"]);
  });

  it("gives the first date on or after a date, as a scan of the occurrences gives it", () => {
    const rules: Recurrence[] = [];
    for (const unit of ["day", "week", "month", "year"] as const) {
      for (const every of [1, 2, 5, 13]) {
        for (const start of ["2024-02-29", "2026-01-31", "2026-12-01"]) rules.push({ start, every, unit });
      }
    }
    for (const rule of rules) {
      const scan: string[] = [];
      for (let n = 0; n < 60; n += 1) scan.push(occurrence(rule, n) ?? "");
      // The days near each date, and the day halfway to the next date
      const days = scan.flatMap((d, n) => {
        const day = dayNumber(d) ?? 0;
        const after = dayNumber(scan[n + 1] ?? d) ?? day;
        return [day - 2, day - 1, day, day + 1, Math.floor((day + after) / 2)];
      });
      for (const day of days.filter((d) => d <= (dayNumber(scan[scan.length - 1] ?? "") ?? 0))) {
        const date = dateOfDay(day) ?? "";
        const expected = scan.find((d) => (dayNumber(d) ?? 0) >= day);
        expect(nextOccurrence(rule, date), `${JSON.stringify(rule)} from ${date}`).toBe(expected);
      }
    }
  });

  it("names each problem of a bad rule, and a bad rule gives no date", () => {
    const bad = { start: "2026-02-30", every: 0, unit: "hour", until: "x", count: -1 } as unknown as Recurrence;
    expect(recurrenceProblems(bad)).toHaveLength(5);
    expect(recurrenceProblems(monthly)).toEqual([]);
    expect(occurrence(bad, 0)).toBeUndefined();
    expect(nextOccurrence(bad, "2026-01-01")).toBeUndefined();
    expect(occurrencesBetween(bad, "2026-01-01", "2027-01-01")).toEqual([]);
    expect(occurrence(monthly, -1)).toBeUndefined();
    expect(nextOccurrence(monthly, "bad")).toBeUndefined();
  });

  it("gives no date past the year 9999", () => {
    expect(nextOccurrence({ start: "9999-06-01", every: 1, unit: "year" }, "9999-07-01")).toBeUndefined();
    expect(occurrencesBetween({ start: "9999-12-30", every: 1, unit: "day" }, "9999-12-01", "9999-12-31")).toEqual(["9999-12-30", "9999-12-31"]);
  });
});

describe("the UTC text of an instant", () => {
  const at = Date.UTC(2026, 11, 3, 15, 4, 5, 123);

  it("gives each form, and RFC 3339 to the second by default", () => {
    expect(utcText(at)).toBe("2026-12-03T15:04:05Z");
    expect(utcText(at, "rfc3339")).toBe("2026-12-03T15:04:05Z");
    expect(utcText(at, "rfc3339-ms")).toBe("2026-12-03T15:04:05.123Z");
    expect(utcText(at, "rfc5322")).toBe("Thu, 03 Dec 2026 15:04:05 +0000");
  });

  it("goes down to the start of the second, also before 1970 and for a part of a millisecond", () => {
    expect(utcText(-1)).toBe("1969-12-31T23:59:59Z");
    expect(utcText(-0.5, "rfc3339-ms")).toBe("1969-12-31T23:59:59.999Z");
    expect(utcText(999.9, "rfc3339-ms")).toBe("1970-01-01T00:00:00.999Z");
  });

  it("agrees with the text of the platform on a sweep of instants, and the text reads back to its second", () => {
    const step = 7_919_917_301; // a prime count of milliseconds, about 92 days
    for (let instant = Date.UTC(1900, 0, 1); instant < Date.UTC(2200, 0, 1); instant += step) {
      const second = Math.floor(instant / 1000) * 1000;
      expect(utcText(instant, "rfc3339-ms")).toBe(new Date(instant).toISOString());
      expect(Date.parse(utcText(instant) ?? "")).toBe(second);
      expect(utcText(instant, "rfc5322")).toBe(new Date(instant).toUTCString().replace(/GMT$/, "+0000"));
      expect(Date.parse(utcText(instant, "rfc5322") ?? "")).toBe(second);
    }
  });

  it("gives the years 1 to 9999 with four digits, and no text out of them", () => {
    // Date.UTC gives the years 0 to 99 as 1900 to 1999, thus the year 1 comes from setUTCFullYear.
    const yearOne = new Date(0).setUTCFullYear(1, 0, 1);
    expect(utcText(yearOne)).toBe("0001-01-01T00:00:00Z");
    expect(utcText(Date.UTC(9999, 11, 31, 23, 59, 59, 999))).toBe("9999-12-31T23:59:59Z");
    expect(utcText(yearOne - 1)).toBeUndefined();
    expect(utcText(Date.UTC(10000, 0, 1))).toBeUndefined();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1]) expect(utcText(bad)).toBeUndefined();
  });

  it("gives no mail date before the year 1900, and no text for a form that it does not know", () => {
    expect(utcText(Date.UTC(1900, 0, 1), "rfc5322")).toBe("Mon, 01 Jan 1900 00:00:00 +0000");
    expect(utcText(Date.UTC(1900, 0, 1) - 1, "rfc5322")).toBeUndefined();
    expect(utcText(Date.UTC(1899, 11, 31))).toBe("1899-12-31T00:00:00Z");
    expect(utcText(at, "iso" as never)).toBeUndefined();
  });
});

describe("the instant of an RFC 3339 text", () => {
  const SECOND = 1_000_000_000n;

  it("counts nanoseconds from 1970-01-01T00:00:00Z, in the two directions", () => {
    expect(instantNanos("1970-01-01T00:00:00Z")).toBe(0n);
    expect(instantNanos("1970-01-01T00:00:00.000000001Z")).toBe(1n);
    expect(instantNanos("1969-12-31T23:59:59.999999999Z")).toBe(-1n);
    expect(instantNanos("1970-01-01T00:00:00.5Z")).toBe(SECOND / 2n);
    expect(instantNanos("2026-12-03T15:04:05Z")).toBe(BigInt(Date.UTC(2026, 11, 3, 15, 4, 5)) * 1_000_000n);
    expect(instantNanos("2026-12-03t15:04:05z")).toBe(instantNanos("2026-12-03T15:04:05Z"));
  });

  it("gives one instant for each offset of it", () => {
    const utc = instantNanos("2026-12-03T15:04:05.123456789Z");
    expect(instantNanos("2026-12-03T10:04:05.123456789-05:00")).toBe(utc);
    expect(instantNanos("2026-12-04T00:34:05.123456789+09:30")).toBe(utc);
    expect(instantNanos("2026-12-03T15:04:05.123456789+00:00")).toBe(utc);
    expect(instantNanos("2026-12-03T15:04:05.123456789-00:00")).toBe(utc);
  });

  // The probe of the class of a time order by text: a text comparison and a comparison to the millisecond fail here.
  it("orders two instants where their texts and their milliseconds do not", () => {
    const [early, late] = ["2026-01-01T01:00:00+02:00", "2026-01-01T00:00:00Z"];
    expect(early > late).toBe(true);
    expect((instantNanos(late) ?? 0n) - (instantNanos(early) ?? 0n)).toBe(3600n * SECOND);
    const [first, second] = ["2026-01-01T00:00:00.00005Z", "2026-01-01T00:00:00.0001Z"];
    expect(Date.parse(first)).toBe(Date.parse(second));
    expect((instantNanos(second) ?? 0n) - (instantNanos(first) ?? 0n)).toBe(50_000n);
  });

  it("refuses a text that is not an instant of RFC 3339", () => {
    for (const bad of [
      "",
      "2026-01-01",
      "2026-01-01T00:00:00",
      "2026-01-01 00:00:00Z",
      "2026-1-01T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "0000-01-01T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:60:00Z",
      "2026-12-31T23:59:60Z",
      "2026-01-01T00:00:00.Z",
      "2026-01-01T00:00:00.1234567890Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00+05:60",
      "2026-01-01T00:00:00+0500",
      " 2026-01-01T00:00:00Z",
    ]) {
      expect(instantNanos(bad), bad).toBeUndefined();
    }
    expect(instantNanos(42 as unknown as string)).toBeUndefined();
  });

  it("is the inverse of utcText from the year 1 to 9999, in each offset", () => {
    const first = (dayNumber("0001-01-01") ?? 0) * 86_400_000;
    const last = ((dayNumber("9999-12-31") ?? 0) + 1) * 86_400_000 - 1;
    const steps = 2000;
    const stride = Math.floor((last - first) / steps) + 7;
    const offsets = [-(23 * 60 + 59), -5 * 60, -30, 0, 45, 9 * 60 + 30, 23 * 60 + 59];
    let checked = 0;
    for (let instant = first; instant <= last; instant += stride) {
      const nanos = BigInt(instant) * 1_000_000n;
      expect(instantNanos(utcText(instant, "rfc3339-ms") ?? "")).toBe(nanos);
      for (const offset of offsets) {
        const local = utcText(instant + offset * 60_000, "rfc3339-ms");
        if (local === undefined) continue;
        const sign = offset < 0 ? "-" : "+";
        const zone = `${sign}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`;
        expect(instantNanos(`${local.slice(0, -1)}${zone}`)).toBe(nanos);
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThanOrEqual(steps);
  });
});

describe("the RFC 3339 text of an instant", () => {
  const SECOND = 1_000_000_000n;

  it("writes the instant on the clock of the offset, with the digits of its fraction", () => {
    expect(instantText(0n)).toBe("1970-01-01T00:00:00Z");
    expect(instantText(1n)).toBe("1970-01-01T00:00:00.000000001Z");
    expect(instantText(-1n)).toBe("1969-12-31T23:59:59.999999999Z");
    expect(instantText(SECOND / 2n)).toBe("1970-01-01T00:00:00.5Z");
    const at = instantNanos("2026-12-03T15:04:05.12345Z") ?? 0n;
    expect(instantText(at, -5 * 60)).toBe("2026-12-03T10:04:05.12345-05:00");
    expect(instantText(at, 9 * 60 + 30)).toBe("2026-12-04T00:34:05.12345+09:30");
    expect(instantText(at, -30)).toBe("2026-12-03T14:34:05.12345-00:30");
  });

  it("refuses an offset that RFC 3339 does not have, and a local date out of the years 1 to 9999", () => {
    for (const offset of [24 * 60, -24 * 60, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(instantText(0n, offset), String(offset)).toBeUndefined();
    }
    expect(instantText(instantNanos("9999-12-31T23:59:59Z") ?? 0n, 60)).toBeUndefined();
    expect(instantText(instantNanos("9999-12-31T23:59:59Z") ?? 0n, -60)).toBe("9999-12-31T22:59:59-01:00");
    expect(instantText(instantNanos("0001-01-01T00:00:00Z") ?? 0n, -1)).toBeUndefined();
    expect(instantText(42 as unknown as bigint)).toBeUndefined();
  });

  // The probe of the class of a writer that loses part of an instant: each text gives its instant again
  it("is the inverse of instantNanos from the year 1 to 9999, in each offset and with each fraction", () => {
    const first = BigInt(dayNumber("0001-01-02") ?? 0) * 86_400n * SECOND;
    const last = BigInt((dayNumber("9999-12-30") ?? 0) + 1) * 86_400n * SECOND - 1n;
    const steps = 1000n;
    const stride = (last - first) / steps + 7_777_777n;
    const offsets = [-(23 * 60 + 59), -14 * 60, -9 * 60 - 30, -1, 0, 1, 5 * 60 + 45, 14 * 60, 23 * 60 + 59];
    const near = [0n, 1n, SECOND - 1n, SECOND / 2n, 999_000n];
    let checked = 0;
    for (let instant = first; instant <= last; instant += stride) {
      for (const offset of offsets) {
        for (const nanos of near) {
          const text = instantText(instant - (instant % SECOND) + nanos, offset);
          expect(instantNanos(text ?? ""), text).toBe(instant - (instant % SECOND) + nanos);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(Number(steps) * offsets.length * near.length);
  });
});
