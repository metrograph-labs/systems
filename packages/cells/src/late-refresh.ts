import { OWN_REFRESHES, startOf, type Start } from "./own-refresh.ts";
import { REFRESH_EPOCH, REFRESH_SHARDS, REFRESHES, ROUNDS } from "./refresh.ts";

/**
 * This is the schedule of the second start in the workflow Studies: each Friday at 12 UTC, two days after a round. A round
 * that fails gives no copy, and its next turn comes 28 days later. The last copy is then 28 days old, and its limit is
 * 30 days. After the limit, the gate of the site stops each deployment. Thus the Friday starts each failed turn again.
 */
export const LATE_CRON = "12 12 * * 5";

/** This is the selection of the late turns, for a start by hand. */
export const LATE = "late";

/** This is a turn of the schedule that brought no copy to main (SYS-101). */
export interface Late {
  /** This is the selection of the round or of the study, for example refresh-2. */
  readonly selection: string;
  /** This is the Wednesday of the week of its last turn. */
  readonly due: string;
  /** These are the newest copies that are older than that day. */
  readonly copies: readonly string[];
  readonly start: Start;
}

/** A selection that a schedule starts, with the series of its copies. */
interface Turn {
  readonly selection: string;
  readonly round: number;
  readonly series: readonly string[];
  readonly start: Start;
}

/** These are all the turns: the rounds of refresh.ts, and the studies of own-refresh.ts. */
const TURNS: readonly Turn[] = [
  ...Array.from({ length: ROUNDS }, (_, round) => {
    const selection = `refresh-${round}`;
    const series = REFRESHES.filter((each) => each.round === round).map((each) => each.exporter);
    return { selection, round, series, start: { workflow: "cells.yml", inputs: { selection, shards: String(REFRESH_SHARDS) } } } as const;
  }),
  ...OWN_REFRESHES.map((each) => ({ selection: each.selection, round: each.round, series: [each.series], start: startOf(each) })),
];

const DAY = 86_400_000;
const EPOCH = Date.parse(`${REFRESH_EPOCH}T00:00:00Z`);

/** This function gives the newest copy of a series: `<series>-<day>.json`. A series can be the start of the name of another one. */
const newestOf = (names: readonly string[], series: string): string | undefined =>
  names
    .filter((name) => name.startsWith(`${series}-`) && /^-\d{4}-\d{2}-\d{2}\.json$/.test(name.slice(series.length)))
    .sort()
    .at(-1);

/** This function gives the day of the oldest copy of a late turn. */
const oldestDay = ({ copies }: Late): string => copies.map((name) => name.slice(-"yyyy-mm-dd.json".length)).sort()[0] ?? "";

/**
 * This function gives the turns of the last 4 weeks that brought no copy to main. The turn with the oldest copy is first,
 * because the page of that copy reaches its limit first. `names` are the files
 * of the data folder of the site, and `branches` are the branches of the open pull requests.
 *
 * - A turn with an open pull request is not late, because its copy waits for a person.
 * - A series with no copy is not late, because its page has no limit before its first copy.
 */
export const lateOf = (at: Date, names: readonly string[], branches: readonly string[]): readonly Late[] => {
  const week = Math.floor((at.getTime() - EPOCH) / (7 * DAY));
  return TURNS.flatMap((turn): Late[] => {
    const back = (((week - turn.round) % ROUNDS) + ROUNDS) % ROUNDS;
    if (week - back < 0) return [];
    if (branches.some((branch) => branch.startsWith(`refresh/${turn.selection}-`))) return [];
    const due = new Date(EPOCH + (week - back) * 7 * DAY).toISOString().slice(0, 10);
    const copies = turn.series.flatMap((series) => {
      const name = newestOf(names, series);
      return name !== undefined && name.slice(series.length + 1, -".json".length) < due ? [name] : [];
    });
    return copies.length === 0 ? [] : [{ selection: turn.selection, due, copies, start: turn.start }];
  }).sort((a, b) => oldestDay(a).localeCompare(oldestDay(b)) || a.due.localeCompare(b.due));
};
