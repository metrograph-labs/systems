// The firings of the kernel timers in the raw records of a cell, for the copy that the page of the timers shows.

import type { Cell, Run } from "../../harness/src/index.ts";
import { socketOf } from "../../harness/src/index.ts";
import type { Timing } from "../src/lib/timing.ts";

/**
 * This function counts the firings of the keepalive and retransmit timers of the observed socket, over the runs of a
 * cell. The prober gives the jiffies between the wheel slot of a firing and the time of its work (`behind`), and it tells
 * if the timer found its socket held by its owner (`owned`).
 */
export const timingOf = (cell: Cell, runs: readonly Run[]): Timing => {
  const firings = runs.flatMap((run) => {
    const place = socketOf(cell, run);
    return place === undefined ? [] : run.kernel.filter((record) => record.ev === "timer" && record.netns === place.netns && record.cookie === place.cookie);
  });
  const behind = firings.map((record) => record.behind?.value ?? 0);
  return {
    firings: firings.length,
    onSlot: behind.filter((jiffies) => jiffies === 0).length,
    oneBehind: behind.filter((jiffies) => jiffies === 1).length,
    twoOrMore: behind.filter((jiffies) => jiffies >= 2).length,
    owned: firings.filter((record) => record.owned === true).length,
    mostBehind: Math.max(0, ...behind),
  };
};
