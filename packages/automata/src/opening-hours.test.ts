import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inSchedule, nextScheduleBoundary } from "./clock.ts";
import { parseOpeningHours } from "./opening-hours.ts";

describe("the entry @mark1russell7/automata/opening-hours", () => {
  it("imports only the clock entry: a client in a browser can import it", () => {
    const source = readFileSync(new URL("./opening-hours.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/^import\b[^;]*?from\s+"([^"]+)"/gm)].map((match) => match[1])).toEqual(["./clock.ts"]);
  });
});

const zone = "Europe/Berlin";
const at = (iso: string): number => Date.parse(iso);
const rules = (text: string) => {
  const result = parseOpeningHours(text, zone);
  expect(result.problems).toEqual([]);
  return result.schedule.rules;
};
const weekdays = [1, 2, 3, 4, 5];
const span = (start: string, end: string) => ({ start, end });

describe("parseOpeningHours: the examples of the OpenStreetMap wiki, one for each kind of rule", () => {
  it("reads days of the week, ranges of them, and rules after ;", () => {
    expect(rules("Mo-Fr 09:00-18:00; Sa 10:00-14:00")).toEqual([
      { days: weekdays, times: [span("09:00", "18:00")] },
      { days: [6], times: [span("10:00", "14:00")] },
    ]);
    expect(rules("Fr-Mo 10:00-26:00")).toEqual([{ days: [0, 1, 5, 6], times: [span("10:00", "26:00")] }]);
    expect(rules("mo-fr: 9:00 – 17:00")).toEqual([{ days: weekdays, times: [span("09:00", "17:00")] }]);
  });

  it("reads two spans on a day, a span across midnight, and 24/7", () => {
    expect(rules("Mo-Fr 08:00-12:00,13:00-17:30")).toEqual([{ days: weekdays, times: [span("08:00", "12:00"), span("13:00", "17:30")] }]);
    expect(rules("Fr-Sa 22:00-02:00")).toEqual([{ days: [5, 6], times: [span("22:00", "02:00")] }]);
    expect(rules("24/7")).toEqual([{}]);
  });

  it("reads the states off, closed and open, and comments", () => {
    expect(rules("Mo-Fr 09:00-18:00; PH off")).toEqual([
      { days: weekdays, times: [span("09:00", "18:00")] },
      { holidays: ["PH"], off: true },
    ]);
    expect(rules("closed")).toEqual([{ off: true }]);
    expect(rules("open")).toEqual([{}]);
    expect(rules('Mo-Fr 09:00-17:00 "by appointment"')).toEqual([{ days: weekdays, times: [span("09:00", "17:00")], comment: "by appointment" }]);
  });

  it("reads additional rules after a comma", () => {
    expect(rules("Mo-Fr 10:00-20:00, We off")).toEqual([
      { days: weekdays, times: [span("10:00", "20:00")] },
      { days: [3], off: true, add: true },
    ]);
  });

  it("reads PH and SH: with a comma either selects, and SH before a space selects both", () => {
    expect(rules("Mo-Fr,PH 10:00-18:00")).toEqual([{ days: weekdays, holidays: ["PH"], times: [span("10:00", "18:00")] }]);
    expect(rules("Su,PH off")).toEqual([{ days: [0], holidays: ["PH"], off: true }]);
    expect(rules("SH Mo-Fr 10:00-12:00")).toEqual([{ during: ["SH"], days: weekdays, times: [span("10:00", "12:00")] }]);
  });

  it("reads months, dates and their ranges, with a year and with no year", () => {
    expect(rules("Jan-Mar Mo-Fr 10:00-16:00")).toEqual([{ dates: [{ from: "01-01", to: "03-31" }], days: weekdays, times: [span("10:00", "16:00")] }]);
    expect(rules("24/7; Dec 25 off")).toEqual([{}, { dates: [{ from: "12-25", to: "12-25" }], off: true }]);
    expect(rules("Dec 24-26 off")[0]?.dates).toEqual([{ from: "12-24", to: "12-26" }]);
    expect(rules("Dec 24-Jan 02 off")[0]?.dates).toEqual([{ from: "12-24", to: "01-02" }]);
    expect(rules("2026 Dec 24-Jan 02 off")[0]?.dates).toEqual([{ from: "2026-12-24", to: "2027-01-02" }]);
    expect(rules("Dec 24,31 10:00-14:00")[0]?.dates).toEqual([
      { from: "12-24", to: "12-24" },
      { from: "12-31", to: "12-31" },
    ]);
    expect(rules("Jan 01, Dec 25 off")[0]?.dates).toEqual([
      { from: "01-01", to: "01-01" },
      { from: "12-25", to: "12-25" },
    ]);
    expect(rules("Nov-Feb 10:00-16:00")[0]?.dates).toEqual([{ from: "11-01", to: "02-29" }]);
    expect(rules("2027 Feb 10:00-16:00")[0]?.dates).toEqual([{ from: "2027-02-01", to: "2027-02-28" }]);
  });
});

describe("parseOpeningHours: the parts that it skips", () => {
  const skipped = (text: string) => parseOpeningHours(text, zone);

  it("skips a fallback rule, and keeps the rules before it", () => {
    const result = skipped('Mo-Fr 08:00-18:00 || "by appointment"');
    expect(result.schedule.rules).toEqual([{ days: weekdays, times: [span("08:00", "18:00")] }]);
    expect(result.problems).toEqual(['Rule 2 ""by appointment"": a fallback rule after || is not supported. The parser skipped it.']);
  });

  it("skips one rule, and keeps the rules before it and after it", () => {
    const result = skipped("Mo-Fr 09:00-17:00; Sa sunrise-14:00; Su off");
    expect(result.schedule.rules).toEqual([{ days: weekdays, times: [span("09:00", "17:00")] }, { days: [0], off: true }]);
    expect(result.problems).toEqual(['Rule 2 "Sa sunrise-14:00": a time from the sun ("sunrise-14:00") is not supported. The parser skipped it.']);
  });

  it("gives the reason for each part that it does not read", () => {
    const reasons: [string, string][] = [
      ["Mo-Fr sunrise-sunset", 'a time from the sun ("sunrise-sunset") is not supported'],
      ["Mo[1] 10:00-12:00", 'a weekday of the month ("[1]") is not supported'],
      ["Mo-Fr 18:00+", "an open end (as 18:00+) is not supported"],
      ["Mo 10:00", "the time 10:00 has no end: a point in time is not supported"],
      ["unknown", "the state unknown gives no hours"],
      ["week 01-10 Mo 10:00-12:00", "week numbers are not supported"],
      ["easter off", "easter is not supported"],
      ["2026 10:00-12:00", "a range of years is not supported"],
      ["Feb 30 off", "Feb 30 is not a date"],
      ["2027 Feb 29 off", "2027-02-29 is not a date"],
      ["Mo 24:00-25:00", '"24:00" is not a time from 00:00 to 23:59 here'],
      ["Mo 10:00-49:00", '"49:00" is not a time from 00:00 to 48:00 here'],
      ['"call us"', "a rule with only a comment gives no hours"],
      ["Mo-Fr 10:00-12:00 maybe", '"maybe" is not a part that the parser reads here'],
      ["Mo 10:60-12:00", '"10:60" is not a time from 00:00 to 23:59 here'],
      ["Mo 10:00-", "the span has no end"],
      ["Mo 10:00-sunset", 'a time from the sun ("sunset") is not supported'],
      ["Dec 24-2027 Jan 02 off", "a year on the end of a range only"],
      ["Jan-15 off", "a range from a month to a day"],
      ["2026 Dec 24-2025 Dec 26 off", "the range 2026-12-24 to 2025-12-26 ends before it starts"],
      [",Mo off", "the rule is empty"],
    ];
    for (const [text, reason] of reasons) {
      expect(skipped(text).problems, text).toEqual([`Rule 1 "${text}": ${reason}. The parser skipped it.`]);
    }
  });

  it("gives a problem for an empty text, a text that is not a string and a bad zone", () => {
    expect(skipped("")).toEqual({ schedule: { zone, rules: [] }, problems: ["The opening hours have no rule."] });
    expect(skipped("Mo 10:00-12:00;").problems).toEqual([]);
    expect(parseOpeningHours(5 as unknown as string, zone).problems).toEqual(["The opening hours are not a text."]);
    expect(parseOpeningHours("Mo-Fr 09:00-17:00", "Mars/Base").problems).toEqual(['"Mars/Base" is not the IANA name of a time zone.']);
  });
});

describe("parseOpeningHours with the schedule functions", () => {
  it("tells if a shop is open, and when it opens next after a holiday and a weekend", () => {
    const { schedule } = parseOpeningHours("Mo-Fr 09:00-18:00; PH off", zone);
    const holidays = { PH: ["2026-12-25"] };
    expect(inSchedule(at("2026-12-24T10:00:00Z"), schedule, holidays)).toBe(true);
    expect(inSchedule(at("2026-12-25T10:00:00Z"), schedule, holidays)).toBe(false);
    expect(nextScheduleBoundary(at("2026-12-24T17:00:00Z"), schedule, holidays)).toEqual({ at: at("2026-12-28T08:00:00Z"), opens: true });
  });
});
