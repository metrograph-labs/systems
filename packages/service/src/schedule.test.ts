// The cron schedules (SYS-177): the starts of a loop on a cron expression follow the rules of the entry /cron of the algebra, also
// on a change for daylight time.

import { fakeWallClock } from "@mark1russell7/automata/clock";
import { fireTimes, parseCron } from "@mark1russell7/automata/cron";
import { describe, expect, it } from "vitest";
import { loop, scheduleProblems } from "./loop.ts";
import type { CronTime } from "./schedule.ts";
import { cronCalendar, cronProblems, cronSchedule } from "./schedule.ts";
import { fakeClock } from "./testing.ts";

const HOUR = 3_600_000;
const at = (iso: string): number => Date.parse(iso);

/** This function operates a loop on a cron time from an instant, and gives the real start of each round on the wall clock. */
const startsOf = async (time: CronTime, from: string, hours: number): Promise<string[]> => {
  const clock = fakeClock();
  const wall = fakeWallClock(at(from), clock);
  const starts: string[] = [];
  const jobs = loop(cronSchedule(time, { wall }), () => void starts.push(new Date(wall.now()).toISOString()), { name: "job", clock });
  jobs.start();
  await clock.advance(hours * HOUR);
  await jobs.stop();
  return starts;
};

describe("a cron schedule (SYS-177)", () => {
  it.each([
    // the night of the spring has no 02:30, and the night of the autumn has two
    { zone: "Europe/Zurich", from: "2026-03-28T00:00:00Z" },
    { zone: "Europe/Zurich", from: "2026-10-24T00:00:00Z" },
    { zone: "America/New_York", from: "2026-03-07T00:00:00Z" },
    { zone: "America/New_York", from: "2026-10-31T00:00:00Z" },
    { zone: undefined, from: "2026-03-28T00:00:00Z" },
  ])("starts each round at the times of the algebra over a change for daylight time in $zone from $from", async ({ zone, from }) => {
    for (const cron of ["30 2 * * *", "*/20 1-3 * * *"]) {
      const parsed = parseCron(cron);
      if (!parsed.ok) throw new Error(parsed.why);
      const times = fireTimes(parsed.cron, at(from) + 1, at(from) + 72 * HOUR + 1, { zone });
      const starts = await startsOf({ cron, zone }, from, 72);
      expect(starts.map(at)).toEqual(times);
      expect(starts.length).toBeGreaterThan(1);
    }
  });

  it("keeps the local time of a daily job over the change", async () => {
    expect(await startsOf({ cron: "0 9 * * *", zone: "Europe/Zurich" }, "2026-03-28T00:00:00Z", 72)).toEqual(["2026-03-28T08:00:00.000Z", "2026-03-29T07:00:00.000Z", "2026-03-30T07:00:00.000Z"]);
  });

  it("gives the problems of an expression and of a zone, and makes no calendar from them", () => {
    expect(cronProblems({ cron: "0 9 * * *", zone: "Europe/Zurich" })).toEqual([]);
    const problems = cronProblems({ cron: "61 * * * *", zone: "Mars/Olympus" });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("61 * * * *");
    expect(problems[1]).toBe('the zone "Mars/Olympus" is not a time zone of this computer');
    expect(() => cronCalendar({ cron: "x" })).toThrow("is not correct");
    expect(() => cronCalendar({ cron: "* * * * *", zone: "Mars/Olympus" })).toThrow("time zone");
  });

  it("is a schedule with no problems, and it takes the settings of the caller", () => {
    expect(scheduleProblems(cronSchedule({ cron: "* * * * *" }))).toEqual([]);
    expect(cronSchedule({ cron: "* * * * *" }, { overlap: "queue", missed: "all", hold: false, timeout: { value: 5, unit: "s" } })).toMatchObject({ overlap: "queue", missed: "all", hold: false, timeout: { value: 5, unit: "s" }, backoff: null });
  });
});
