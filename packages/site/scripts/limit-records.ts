// Synthetic records of the memory cells, for the tests of the copy. A record here follows the law of its cell, and it goes
// through JSON as a record of a runner does. No number of these records is a measured value, and no page shows one.

import { memcgThrottle } from "@mark1russell7/algebra";
import type { Cell, MemoryOomPrediction, MemoryThrottlePrediction, ProbeEvent, Run } from "../../harness/src/index.ts";
import { judge } from "../../harness/src/index.ts";
import type { CellRecord, Summary } from "./judged.ts";
import type { Found } from "./records.ts";

const SECOND = 1_000_000_000;
export const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** This function gives one line of a client, at a time in nanoseconds. */
export const line = (ev: string, t: number, fields: Record<string, unknown> = {}): ProbeEvent => ({ ev, t, ...fields });

/** This function gives a run of a client with no fault and no line of the kernel. */
export const runOf = (index: number, events: readonly ProbeEvent[], hz: number): Run => ({ environment: index % 2, index, events, fault: null, kernel: [], netns: 11, targetNetns: 22, lost: 0, hz });

const limit = (pages: number | null, page: number): string => (pages === null ? "max" : String(pages * page));
const NO_EVENTS = { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0, oom_group_kill: 0 };
const START = 832;

/** This function gives the lines of a growth that sleeps as the law says, and that wakes `late` seconds after each sleep. */
const growth = (law: MemoryThrottlePrediction, late: number): ProbeEvent[] => {
  const steps: ProbeEvent[] = [];
  let high = 0;
  let stall = 0;
  let t = 2 * SECOND;
  for (let usage = START + law.batch, n = 0; usage <= law.until; usage += law.batch, n++) {
    const step = memcgThrottle([{ usage: usage - law.batch, high: law.limits.high! }], 1, law.hz, law.batch);
    const ns = Math.round((step.jiffies / law.hz + late) * SECOND);
    high += step.high;
    stall += step.jiffies / law.hz;
    t += ns;
    steps.push(line("step", t, { n, ns, current: usage, high }));
  }
  const some = Math.round(stall * 1e6);
  return [...steps, line("pressure", t, { some, full: some }), line("events", t, { ...NO_EVENTS, high }), line("done", t, { touched: steps.length * law.batch })];
};

/** This function gives the lines of the tasks of an OOM cell, each with the outcome of the law. */
const oom = (law: MemoryOomPrediction): ProbeEvent[] => [
  ...law.tasks.map((task) => line("task", 5 * SECOND, { name: task.name, pid: 100, outcome: task.outcome, signal: task.outcome === "killed" ? 9 : null, code: null })),
  line("events", 6 * SECOND, { ...NO_EVENTS, oom: law.kills, oom_kill: law.kills }),
  line("done", 6 * SECOND),
];

/** This function gives a run of a memory cell that follows its law. Each run wakes 0.1 ms later than the run before it. */
export const memoryRun = (cell: Cell, index: number, hz: number): Run => {
  const law = cell.prediction.detects === null ? cell.prediction.memory : undefined;
  if (law === undefined) throw new Error(`${cell.name} has no law of the memory`);
  const { high, max, page } = law.limits;
  const ready = line("ready", SECOND, { high: limit(high, page), max: limit(max, page), swap: "0", current: START, events: NO_EVENTS, page, cpu: 3, locked: true });
  return runOf(index, [ready, ...(law.kind === "throttle" ? growth(law, (index + 1) / 10_000) : oom(law))], hz);
};

/** This function gives the records of the cells as the exporter finds them. `change` changes a run before the harness judges it. */
export const foundOf = (cells: readonly Cell[], run: (cell: Cell, index: number) => Run): Map<string, Found<CellRecord, Summary>> =>
  new Map(
    cells.map((cell) => {
      const runs = Array.from({ length: cell.runs }, (_, index) => run(cell, index));
      const { verdict } = judge(cell, runs);
      const record = { code: { commit: COMMIT, dirty: false }, cell, manifests: [], runs, at: { started: "2027-01-06T12:00:00Z", ended: "2027-01-06T12:10:00Z" } } satisfies CellRecord;
      const summary: Summary = { name: cell.name, decision: verdict.decision, counted: verdict.counted, voided: verdict.voided, median: verdict.median, warmups: [] };
      return [cell.name, { ...(JSON.parse(JSON.stringify({ record, summary })) as Pick<Found<CellRecord, Summary>, "record" | "summary">), first: null }];
    }),
  );
