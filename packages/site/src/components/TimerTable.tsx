/**
 * This table counts the firings of the timers of each observed socket, from the records of the prober
 * (`lib/timers.ts`). It tells how many fired on their wheel slot, and how many fired one jiffy late or more. It also
 * tells how many found their socket held by its owner. `Timing` puts one number of the table in a sentence.
 */
import type { ReactElement } from "react";
import { count } from "../lib/format.ts";
import { TIMERS } from "../lib/timers.ts";
import { jiffies, type TimedCell } from "../lib/timing.ts";

const NUMBERS = ["firings", "onSlot", "oneBehind", "twoOrMore", "owned"] as const;

/** This is the name of one number that a sentence shows. `worst` is the longest delay behind a slot, in jiffies and as a time. */
export type Shown = (typeof NUMBERS)[number] | "cells" | "runs" | "late" | "worst" | "day" | "kernel" | "place";

/** This function gives one number of the runs as text. */
export const timingText = (show: Shown): string => {
  const { total, cells, ranAt, kernel, hz, runner } = TIMERS;
  switch (show) {
    case "cells":
      return count(cells.length);
    case "worst":
      return jiffies(total.mostBehind, hz);
    case "day":
      return ranAt;
    case "kernel":
      return `Linux ${kernel.split(".").slice(0, 2).join(".")}, with HZ ${hz}`;
    case "place":
      return runner ? "the hosted runners of GitHub" : "one lab machine";
    default:
      return count(total[show]);
  }
};

/** This component shows one number of the runs in a sentence of the page. */
export function Timing(props: { readonly show: Shown }): ReactElement {
  return <>{timingText(props.show)}</>;
}

const numbersOf = (cell: TimedCell): ReactElement => (
  <>
    {NUMBERS.map((key) => (
      <td key={key} className="num">
        {count(cell[key])}
      </td>
    ))}
    <td className="num">
      {cell.voided} of {cell.runs}
    </td>
  </>
);

export default function TimerTable(): ReactElement {
  return (
    <div className="sy-scroll not-content">
      <table className="sy-table">
        <thead>
          <tr>
            <th>Cell</th>
            <th className="num">Firings</th>
            <th className="num">On the slot</th>
            <th className="num">1 jiffy late</th>
            <th className="num">2 jiffies or more</th>
            <th className="num">Socket held</th>
            <th className="num">Void runs</th>
          </tr>
        </thead>
        <tbody>
          {TIMERS.cells.map((cell) => (
            <tr key={cell.name}>
              <td className="sy-text">{cell.name}</td>
              {numbersOf(cell)}
            </tr>
          ))}
          <tr className="sy-total">
            <th scope="row">{TIMERS.total.name}</th>
            {numbersOf(TIMERS.total)}
          </tr>
        </tbody>
      </table>
    </div>
  );
}
