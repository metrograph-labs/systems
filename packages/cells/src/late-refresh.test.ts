import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LATE_CRON, lateOf } from "./late-refresh.ts";
import { OWN_REFRESH_CRON, OWN_REFRESHES } from "./own-refresh.ts";
import { REFRESH_EPOCH, REFRESHES, ROUNDS } from "./refresh.ts";

const DAY = 86_400_000;
/** The Thursday of a week after the first round. A turn of the week writes its copy on this day. */
const thursday = (week: number): Date => new Date(Date.parse(`${REFRESH_EPOCH}T12:12:00Z`) + (7 * week + 1) * DAY);
/** The Friday of the week, when the workflow Studies looks for the late turns. */
const friday = (week: number): Date => new Date(thursday(week).getTime() + DAY);
const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

/** The copies of a schedule with no fault: each turn before a week wrote its copy on the day after its start. */
const copiesBefore = (week: number, except: (selection: string, week: number) => boolean = () => false): string[] =>
  Array.from({ length: week }, (_, each) => each).flatMap((each) => [
    ...REFRESHES.filter((study) => study.round === each % ROUNDS && !except(`refresh-${study.round}`, each)).map((study) => `${study.exporter}-${dayOf(thursday(each))}.json`),
    ...OWN_REFRESHES.filter((study) => study.round === each % ROUNDS && !except(study.selection, each)).map((study) => `${study.series}-${dayOf(thursday(each))}.json`),
  ]);

describe("the rounds with no new copy", () => {
  it("are none while each turn writes its copies", () => {
    for (let week = 0; week < 12; week += 1) expect(lateOf(friday(week), copiesBefore(week + 1), []), `week ${week}`).toEqual([]);
  });

  it("start again on the Friday, each with the inputs of its workflow, and again each week until a copy comes", () => {
    // on 2026-12-16 and on 2026-12-23 a round failed. The two rounds had their last copies from an earlier turn
    const failed = (selection: string, week: number): boolean => (selection === "refresh-1" && week === 5) || (selection === "refresh-2" && week === 6);
    const of = (week: number) => lateOf(friday(week), copiesBefore(week + 1, failed), []).map(({ selection, due, start }) => ({ selection, due, start }));
    const first = { selection: "refresh-1", due: "2026-12-16", start: { workflow: "cells.yml", inputs: { selection: "refresh-1", shards: "8" } } };
    const second = { selection: "refresh-2", due: "2026-12-23", start: { workflow: "cells.yml", inputs: { selection: "refresh-2", shards: "8" } } };
    expect(of(5)).toEqual([first]);
    expect(of(6)).toEqual([first, second]);
    expect(of(7)).toEqual([first, second]);
    expect(lateOf(friday(6), copiesBefore(7, failed), []).at(-1)?.copies).toEqual(["pg-2026-11-26.json"]);
  });

  it("start again before the last copy reaches the limit of 30 days, for each turn", () => {
    const turns = [...Array.from({ length: ROUNDS }, (_, round) => ({ selection: `refresh-${round}`, round })), ...OWN_REFRESHES];
    for (const { selection, round } of turns) {
      const failed = ROUNDS + round;
      const late = lateOf(friday(failed), copiesBefore(failed + 1, (each, week) => each === selection && week === failed), []);
      expect(late.map((each) => each.selection), selection).toEqual([selection]);
      const last = Math.min(...late[0]!.copies.map((name) => Date.parse(name.slice(-15, -5))));
      expect((friday(failed).getTime() - last) / DAY, selection).toBeLessThan(30);
    }
  });

  it("start the turn with the oldest copy first, because its page reaches the limit first", () => {
    const failed = (selection: string, week: number): boolean => (selection === "refresh-1" && week === 5) || (selection === "refresh-2" && week === 6);
    const names = copiesBefore(7, failed).map((name) => (name === "pg-2026-11-26.json" ? "pg-2026-11-18.json" : name));
    expect(lateOf(friday(6), names, []).map(({ selection, due }) => [selection, due])).toEqual([
      ["refresh-2", "2026-12-23"],
      ["refresh-1", "2026-12-16"],
    ]);
  });

  it("wait for a person when the pull request of the copies is open", () => {
    const names = copiesBefore(7, (selection, week) => selection === "refresh-2" && week === 6);
    expect(lateOf(friday(6), names, ["refresh/refresh-2-51412584680"])).toEqual([]);
    expect(lateOf(friday(6), names, ["refresh/refresh-1-51412584680", "main"]).map((each) => each.selection)).toEqual(["refresh-2"]);
  });

  it("leave out a series with no first copy, and do not count the copies of another series", () => {
    const names = copiesBefore(7).filter((name) => !name.startsWith("pg-"));
    expect(lateOf(friday(6), names, [])).toEqual([]);
    expect(lateOf(friday(6), [...names, "pg-2026-11-26.json", "pg-pool-2026-12-30.json"], []).map((each) => each.selection)).toEqual(["refresh-2"]);
  });

  it("read the names of the copies that the site has", () => {
    const names = readdirSync(new URL("../../site/src/data/", import.meta.url));
    const series = [...REFRESHES.map((each) => each.exporter), ...OWN_REFRESHES.map((each) => each.series)];
    // the calibration, the memory, the egress queue and Socket.IO get their first copy from a round
    expect(series.filter((each) => !names.some((name) => new RegExp(`^${each}-\\d{4}-\\d{2}-\\d{2}[.]json$`).test(name))).every((each) => ["calibration", "memory", "egress", "socketio"].includes(each))).toBe(true);
  });
});

describe("the workflow Studies", () => {
  const text = readFileSync(new URL("../../../.github/workflows/studies.yml", import.meta.url), "utf8");

  it("looks for the late turns each Friday, after the round of the week and the studies of the week", () => {
    expect(text).toContain(`- cron: "${LATE_CRON}"`);
    expect(text).toContain(`github.event.schedule == '${LATE_CRON}' && 'late'`);
    const [minute, ...days] = LATE_CRON.split(" ");
    expect([minute, ...days]).toEqual([OWN_REFRESH_CRON.split(" ")[0], "12", "*", "*", "5"]);
  });

  it("gives the branches of the open pull requests to the plan, and starts what the plan gives", () => {
    expect(text).toContain("pull-requests: read");
    expect(text).toContain("gh pr list");
    expect(text).toContain('own-refresh-cli.ts "$SELECTION" < "$RUNNER_TEMP/branches.txt"');
  });
});
