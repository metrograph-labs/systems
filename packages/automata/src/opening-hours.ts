/**
 * This entry reads the `opening_hours` text of OpenStreetMap into a schedule of `@mark1russell7/automata/clock`.
 * The parser is a pure function, and it does not throw. It skips each rule that it cannot read, with a problem.
 *
 * The parser reads these parts of the syntax (https://wiki.openstreetmap.org/wiki/Key:opening_hours/specification):
 *
 * - Rules with `;` between them, and more rules after `,` that add to the rules before them.
 * - Months, dates and their ranges, with a year or with no year: `Jan-Mar`, `Dec 24-26`, `Dec 24-Jan 02`, `2026 Dec 24`.
 * - Days of the week and their ranges: `Mo-Fr`, `Sa,Su`, `Fr-Mo`.
 * - The calendars `PH` (public holidays) and `SH` (school holidays). `Mo-Fr,PH` selects either. `SH Mo-Fr` selects both.
 * - Spans of time, also across midnight and after `24:00`: `08:00-12:00,13:00-17:00`, `22:00-02:00`, `24/7`.
 * - The states `open`, `off` and `closed`, and comments in double quotes.
 *
 * The parser skips a rule with a different part, and gives a problem. Examples are a fallback rule after `||`,
 * the state `unknown`, an open end `18:00+`, a weekday of the month `Mo[1]`, week numbers and `sunrise`.
 */
import { type DateRange, type Schedule, type ScheduleRule, type TimeSpan, dayNumber, scheduleProblems } from "./clock.ts";

/** A schedule, and the parts of the text that the parser skipped. */
export interface OpeningHoursResult {
  readonly schedule: Schedule;
  /**
   * Each problem names a rule and the reason that the parser skipped it. With a problem, the schedule can be
   * open at other times than the text says. Thus a caller shows the text with the schedule.
   */
  readonly problems: readonly string[];
}

type Kind =
  | "comment"
  | "always"
  | "time"
  | "year"
  | "number"
  | "month"
  | "weekday"
  | "holiday"
  | "state"
  | "fallback"
  | "dash"
  | "comma"
  | "colon"
  | "semicolon"
  | "plus"
  | "other";

interface Token {
  readonly kind: Kind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const PATTERNS: readonly (readonly [Kind, RegExp])[] = [
  ["comment", /^"[^"]*"/],
  ["always", /^24\/7/],
  ["time", /^\d{1,2}:\d{2}(?!\d)/],
  ["year", /^\d{4}(?!\d)/],
  ["number", /^\d{1,2}(?![\d:])/],
  ["month", /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?![a-z])/i],
  ["weekday", /^(?:mo|tu|we|th|fr|sa|su)(?![a-z])/i],
  ["holiday", /^(?:ph|sh)(?![a-z])/i],
  ["state", /^(?:open|off|closed|unknown)(?![a-z])/i],
  ["fallback", /^\|\|/],
  ["dash", /^[-–]/],
  ["comma", /^,/],
  ["colon", /^:/],
  ["semicolon", /^;/],
  ["plus", /^\+/],
  ["other", /^[^\s;,]+/],
];

const tokenize = (text: string): Token[] => {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const space = /^\s+/.exec(text.slice(at));
    if (space !== null) {
      at += space[0].length;
      continue;
    }
    const rest = text.slice(at);
    for (const [kind, pattern] of PATTERNS) {
      const match = pattern.exec(rest);
      if (match === null) continue;
      tokens.push({ kind, text: match[0], start: at, end: at + match[0].length });
      at += match[0].length;
      break;
    }
  }
  return tokens;
};

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS = MONTH_LABELS.map((label) => label.toLowerCase());
const WEEKDAYS = ["su", "mo", "tu", "we", "th", "fr", "sa"];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The reason that the parser skips a rule. The parser catches it, thus it does not leave `parseOpeningHours`. */
class Skip {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

interface DateSpec {
  readonly year: number | undefined;
  readonly month: number | undefined;
  readonly day: number | undefined;
}

/** The last day of a month: of the month of `year`, or the largest (29 for February) when the year is absent. */
const lastDay = (month: number, year: number | undefined): number =>
  year === undefined ? (DAYS_IN_MONTH[month - 1] ?? 31) : new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The range of dates of a date and an optional end. A date with no day is its month. */
const rangeOf = (from: DateSpec, to: DateSpec | undefined): DateRange => {
  const fromMonth = from.month as number;
  const endMonth = to?.month ?? fromMonth;
  if (from.year === undefined && to?.year !== undefined) throw new Skip("a year on the end of a range only");
  const fromText = `${pad(fromMonth)}-${pad(from.day ?? 1)}`;
  const endDay = to === undefined ? (from.day ?? lastDay(fromMonth, from.year)) : (to.day ?? lastDay(endMonth, to.year ?? from.year));
  if (from.year === undefined) {
    for (const [month, day] of [
      [fromMonth, from.day ?? 1],
      [endMonth, endDay],
    ] as const) {
      if (day < 1 || day > lastDay(month, undefined)) throw new Skip(`${MONTH_LABELS[month - 1]} ${day} is not a date`);
    }
    return { from: fromText, to: `${pad(endMonth)}-${pad(endDay)}` };
  }
  let endYear = to?.year ?? from.year;
  const fromDate = `${pad(from.year, 4)}-${fromText}`;
  let endDate = `${pad(endYear, 4)}-${pad(endMonth)}-${pad(endDay)}`;
  // An end with no year after the start is in the next year: `2026 Dec 24-Jan 02`
  if (to?.year === undefined && endDate < fromDate) {
    endYear += 1;
    endDate = `${pad(endYear, 4)}-${pad(endMonth)}-${pad(Math.min(endDay, lastDay(endMonth, endYear)))}`;
  }
  for (const date of [fromDate, endDate]) if (dayNumber(date) === undefined) throw new Skip(`${date} is not a date`);
  if (endDate < fromDate) throw new Skip(`the range ${fromDate} to ${endDate} ends before it starts`);
  return { from: fromDate, to: endDate };
};

/** A local time `H:MM` or `HH:MM` as `HH:MM`, with the largest hour that it can have. */
const timeOf = (token: Token, maxMinutes: number): string => {
  const [hours, minutes] = token.text.split(":").map(Number) as [number, number];
  if (minutes > 59 || hours * 60 + minutes > maxMinutes) throw new Skip(`"${token.text}" is not a time from 00:00 to ${maxMinutes === 1439 ? "23:59" : "48:00"} here`);
  return `${pad(hours)}:${pad(minutes)}`;
};

type MutableRule = { -readonly [K in keyof ScheduleRule]: ScheduleRule[K] };

/** The parser of one rule. It starts at a token, and stops at the `;`, `||` or `,` that ends the rule. */
class RuleParser {
  private readonly tokens: readonly Token[];
  at: number;

  constructor(tokens: readonly Token[], at: number) {
    this.tokens = tokens;
    this.at = at;
  }

  private peek(ahead = 0): Token | undefined {
    return this.tokens[this.at + ahead];
  }

  private is(kind: Kind, ahead = 0): boolean {
    return this.peek(ahead)?.kind === kind;
  }

  private take(): Token {
    const token = this.tokens[this.at];
    if (token === undefined) throw new Skip("the rule ends too early");
    this.at += 1;
    return token;
  }

  private expect(kind: Kind, what: string): Token {
    const token = this.peek();
    if (token?.kind !== kind) throw new Skip(token === undefined ? `the rule ends before ${what}` : `"${token.text}" is not ${what}`);
    return this.take();
  }

  rule(): ScheduleRule {
    const rule: MutableRule = {};
    const first = this.at;
    if (this.is("year") || this.is("month")) {
      rule.dates = this.dates();
      if (this.is("colon")) this.take();
    }
    if (this.is("weekday") || this.is("holiday")) {
      this.daySelectors(rule);
      if (this.is("colon")) this.take();
    }
    if (this.is("always")) this.take();
    else if (this.is("time")) rule.times = this.times();
    if (this.is("state")) {
      const state = this.take().text.toLowerCase();
      if (state === "unknown") throw new Skip("the state unknown gives no hours");
      if (state !== "open") rule.off = true;
    }
    if (this.is("comment")) rule.comment = this.take().text.slice(1, -1);
    const end = this.peek();
    if (end !== undefined && end.kind !== "semicolon" && end.kind !== "fallback" && end.kind !== "comma") throw new Skip(this.unread(end));
    if (this.at === first) throw new Skip("the rule is empty");
    const keys = Object.keys(rule);
    if (keys.length === 1 && keys[0] === "comment") throw new Skip("a rule with only a comment gives no hours");
    return rule;
  }

  private unread(token: Token): string {
    const word = token.text.toLowerCase();
    if (word.startsWith("[")) return `a weekday of the month ("${token.text}") is not supported`;
    if (/^\(?(sunrise|sunset|dawn|dusk)/.test(word)) return `a time from the sun ("${token.text}") is not supported`;
    if (word === "week") return "week numbers are not supported";
    if (word === "easter") return "easter is not supported";
    if (token.kind === "plus") return "an open end (as 18:00+) is not supported";
    return `"${token.text}" is not a part that the parser reads here`;
  }

  private dateSpec(): DateSpec {
    let year: number | undefined;
    if (this.is("year")) {
      year = Number(this.take().text);
      if (!this.is("month")) throw new Skip("a range of years is not supported");
    }
    const month = MONTHS.indexOf(this.expect("month", "a month").text.toLowerCase()) + 1;
    const day = this.is("number") ? Number(this.take().text) : undefined;
    return { year, month, day };
  }

  private dateEnd(from: DateSpec): DateSpec {
    const year = this.is("year") ? Number(this.take().text) : undefined;
    if (this.is("month")) {
      const month = MONTHS.indexOf(this.take().text.toLowerCase()) + 1;
      const day = this.is("number") ? Number(this.take().text) : undefined;
      return { year, month, day };
    }
    if (from.day === undefined) throw new Skip("a range from a month to a day");
    const day = Number(this.expect("number", "the day at the end of a range").text);
    return { year, month: from.month, day };
  }

  private dates(): DateRange[] {
    const ranges: DateRange[] = [];
    for (;;) {
      const from = this.dateSpec();
      let to: DateSpec | undefined;
      if (this.is("dash") && (this.is("year", 1) || this.is("month", 1) || this.is("number", 1))) {
        this.take();
        to = this.dateEnd(from);
      }
      ranges.push(rangeOf(from, to));
      // `Dec 24,25`: a day after a comma is in the month of the date before it
      while (this.is("comma") && this.is("number", 1) && from.day !== undefined) {
        this.take();
        const day = Number(this.take().text);
        ranges.push(rangeOf({ ...from, day }, undefined));
      }
      if (this.is("comma") && (this.is("year", 1) || this.is("month", 1))) {
        this.take();
        continue;
      }
      return ranges;
    }
  }

  private dayList(): { days: number[]; holidays: string[] } {
    const days = new Set<number>();
    const holidays: string[] = [];
    for (;;) {
      if (this.is("holiday")) {
        const name = this.take().text.toUpperCase();
        if (!holidays.includes(name)) holidays.push(name);
      } else {
        const start = WEEKDAYS.indexOf(this.expect("weekday", "a day of the week").text.toLowerCase());
        let end = start;
        if (this.is("dash") && this.is("weekday", 1)) {
          this.take();
          end = WEEKDAYS.indexOf(this.take().text.toLowerCase());
        }
        // A range can cross the end of the week: Fr-Mo
        for (let day = start; ; day = (day + 1) % 7) {
          days.add(day);
          if (day === end) break;
        }
        if (this.peek()?.text.startsWith("[") === true) throw new Skip(this.unread(this.peek() as Token));
      }
      if (this.is("comma") && (this.is("weekday", 1) || this.is("holiday", 1))) {
        this.take();
        continue;
      }
      return { days: [...days].sort((a, b) => a - b), holidays };
    }
  }

  private daySelectors(rule: MutableRule): void {
    let list = this.dayList();
    // `SH Mo-Fr`: the holidays before a space select the dates in their calendars, and the days after it select in them
    if (list.days.length === 0 && (this.is("weekday") || this.is("holiday"))) {
      rule.during = list.holidays;
      list = this.dayList();
    }
    if (list.days.length > 0) rule.days = list.days;
    if (list.holidays.length > 0) rule.holidays = list.holidays;
  }

  private times(): TimeSpan[] {
    const spans: TimeSpan[] = [];
    for (;;) {
      const startToken = this.expect("time", "a time");
      if (this.is("plus")) throw new Skip("an open end (as 18:00+) is not supported");
      if (!this.is("dash")) throw new Skip(`the time ${startToken.text} has no end: a point in time is not supported`);
      this.take();
      const endToken = this.peek();
      if (endToken?.kind !== "time") throw new Skip(endToken === undefined ? "the span has no end" : this.unread(endToken));
      this.take();
      if (this.is("plus")) throw new Skip("an open end (as 18:00+) is not supported");
      spans.push({ start: timeOf(startToken, 1439), end: timeOf(endToken, 2880) });
      if (this.is("comma") && this.is("time", 1)) {
        this.take();
        continue;
      }
      return spans;
    }
  }
}

/**
 * This function reads an `opening_hours` text of OpenStreetMap into a schedule in the time zone `zone`. It does
 * not throw. The schedule has each rule that the parser could read, in order. Each rule that it skipped, and a
 * bad zone, is a problem. Public holidays and school holidays are the calendars `PH` and `SH`: the caller gives
 * their dates to `inSchedule` and `nextScheduleBoundary`.
 */
export function parseOpeningHours(text: string, zone: string): OpeningHoursResult {
  if (typeof text !== "string") return { schedule: { zone, rules: [] }, problems: ["The opening hours are not a text."] };
  const tokens = tokenize(text);
  const rules: ScheduleRule[] = [];
  const problems: string[] = [];
  let at = 0;
  let count = 0;
  let add = false;
  let fallback = false;
  while (at < tokens.length) {
    const token = tokens[at] as Token;
    if (token.kind === "semicolon" || token.kind === "fallback") {
      at += 1;
      add = false;
      fallback = token.kind === "fallback";
      continue;
    }
    count += 1;
    const parser = new RuleParser(tokens, at);
    let rule: ScheduleRule | Skip;
    try {
      rule = parser.rule();
    } catch (error) {
      rule = error instanceof Skip ? error : new Skip(String(error));
    }
    if (rule instanceof Skip || fallback) {
      // Skip to the end of the rule: the next `;` or `||`
      let end = Math.max(parser.at, at + 1);
      while (end < tokens.length && tokens[end]?.kind !== "semicolon" && tokens[end]?.kind !== "fallback") end += 1;
      const source = text.slice(token.start, (tokens[end - 1] as Token).end);
      const reason = fallback ? "a fallback rule after || is not supported" : (rule as Skip).reason;
      problems.push(`Rule ${count} "${source}": ${reason}. The parser skipped it.`);
      at = end;
      add = false;
      continue;
    }
    rules.push(add ? { ...rule, add: true } : rule);
    at = parser.at;
    add = tokens[at]?.kind === "comma";
    if (add) at += 1;
  }
  if (rules.length === 0 && problems.length === 0) problems.push("The opening hours have no rule.");
  const schedule: Schedule = { zone, rules };
  return { schedule, problems: [...problems, ...scheduleProblems(schedule)] };
}
