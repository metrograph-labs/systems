/**
 * The memory of a process: the lenses of the page `lab/memory`. Programs grow in one cgroup of cgroup v2,
 * one after the other. The cgroup also holds the page cache and a few other pages. Its two limits act in a
 * different way: `memory.high` makes a program slow, and `memory.max` calls the OOM killer.
 *
 * The model is the memory law of `@mark1russell7/algebra`: `memcgThrottle` gives the sleep of each charge.
 * The functions `oomBadness` and `oomVictim` give the task that the OOM killer takes. The page computes no sleep and
 * no points of its own. It adds the order of the kernel around the law: a charge, the reclaim of the page
 * cache, then the sleep or the kill. Each time counts from the start of the first program.
 *
 * Five lanes tell the story:
 *
 * - The programs touch their pages. No call of a program fails, and SIGKILL gives it no last word.
 * - The page cache gives its clean pages back first. The reclaim cannot free the files of a tmpfs.
 * - The throttle of `memory.high` puts a program to sleep on its way back to user space.
 * - The pressure stall information counts each sleep, thus a monitor can read it. A trigger tells a monitor of it.
 * - The OOM killer of `memory.max` takes one task, or each task of the cgroup with `memory.oom.group`.
 */
import { memcgSleepBounds, memcgThrottle, oomBadness, oomVictim, type OomTask } from "@mark1russell7/algebra";
import { BYTES_1024, format, formatOnScale, quantity, valueIn, type Quantity } from "@mark1russell7/quantity";
import type { QueueCellCopy, QueueCopy } from "../../lib/cell-copy.ts";
import { bandOf, memo, say, type Fact, type Lane, type Lens, type Mark } from "../lens.ts";
import { cellAt, measuredOf, termAt } from "../measured.ts";

// ---------------------------------------------------------------------------------------------
// the settings
// ---------------------------------------------------------------------------------------------

/** A program of the cgroup: its name, the memory that it touches, and its `oom_score_adj`. */
export interface Program {
  readonly name: string;
  readonly size: Quantity;
  readonly adj: number;
}

/** The settings of the memory of a cgroup. A limit of 0 B is off, as the value `max` of the kernel. */
export interface MemorySettings {
  /** the programs in the order of their starts: each one starts after the growth of the one before it */
  readonly programs: readonly Program[];
  /** how fast a program touches new memory when nothing stops it */
  readonly pace: Quantity;
  /** the clean pages of files that the cgroup holds at the start */
  readonly pageCache: Quantity;
  /** the files of a tmpfs in the cgroup, for example `/dev/shm`. With no swap, the reclaim cannot free them. 0 B is none */
  readonly tmpfs: Quantity;
  readonly memoryHigh: Quantity;
  readonly memoryMax: Quantity;
  /** `memory.oom.group`: with `true`, the OOM killer ends each task of the cgroup and not one */
  readonly oomGroup: boolean;
  /** the stall in one window of 1 s that gives an event to a monitor of `memory.pressure`. 0 s is no monitor */
  readonly psiTrigger: Quantity;
  readonly hz: number;
}

/** the page of the kernel, in bytes */
export const PAGE = 4096;
/** the pages of one charge: `MEMCG_CHARGE_BATCH` */
export const BATCH = 64;
/** the least pages that one reclaim asks for: `SWAP_CLUSTER_MAX` */
const CLUSTER = 32;
/** the other pages of the cgroup, as in the cells: the parent, the code, the page tables and kernel memory */
export const OTHER_PAGES = 2000;
/** the resident pages of the parent, PID 1 of the container, which are a part of the other pages */
const PARENT_PAGES = 500;

const MiB = (value: number): Quantity => quantity(value, "MiB");
const ofPages = (pages: number): Quantity => quantity(pages * PAGE, "B");
const pagesOf = (size: Quantity): number => Math.max(0, Math.floor(valueIn(size, "B") / PAGE));
const OFF = MiB(0);

/** These are the defaults of the page: a limit alone, as most containers have it. */
export const MEMORY_DEFAULTS: MemorySettings = {
  programs: [{ name: "app", size: MiB(250), adj: 0 }],
  pace: quantity(50, "MiB/s"),
  pageCache: MiB(60),
  tmpfs: OFF,
  memoryHigh: OFF,
  memoryMax: MiB(200),
  oomGroup: false,
  psiTrigger: quantity(150, "ms"),
  hz: 1000,
};

// ---------------------------------------------------------------------------------------------
// the model
// ---------------------------------------------------------------------------------------------

/** A point of the growth: what the cgroup holds from the time `t`, in seconds and pages. */
export interface MemoryPoint {
  readonly t: number;
  readonly cache: number;
  /** the files of a tmpfs, which no reclaim frees */
  readonly tmpfs: number;
  /** the resident pages of each program */
  readonly rss: readonly number[];
}

/** One sleep of the throttle: its start and its length in seconds, and the usage that gave it in pages. */
export interface Sleep {
  readonly t: number;
  readonly length: number;
  readonly usage: number;
}

/** One candidate of the OOM killer: a program or the parent, and its points. No points say that the killer cannot take it. */
export interface Candidate {
  readonly name: string;
  readonly points: number | undefined;
}

/** One kill: its time in seconds, the index of the program or null for the parent, and the points of each candidate. */
export interface Kill {
  readonly t: number;
  readonly victim: number | null;
  /** this value tells if the kill ends the container: the killer takes the parent, or `memory.oom.group` is on */
  readonly whole: boolean;
  readonly candidates: readonly Candidate[];
}

/** The outcome of a program. A program that did not start waits for one that the parent took with it. */
export type ProgramOutcome = "held" | "killed" | "not started";

export interface MemoryModel {
  readonly points: readonly MemoryPoint[];
  readonly starts: readonly (number | null)[];
  readonly outcomes: readonly ProgramOutcome[];
  readonly sleeps: readonly Sleep[];
  readonly kills: readonly Kill[];
  /** the first and the last reclaim that gives cache back, in seconds, or null */
  readonly reclaim: { readonly first: number; readonly last: number } | null;
  readonly freed: number;
  /** the first charge that leaves the usage above `memory.high`, in seconds, or null */
  readonly over: number | null;
  /** the count of the event `high` in `memory.events` */
  readonly highEvents: number;
  /** the sum of the sleeps, in seconds: the total of `memory.pressure` */
  readonly stall: number;
  /** the most stall in a window of 10 s, in seconds */
  readonly worst: number;
  /** the time at which the stall of the last second reaches the trigger of the monitor, in seconds, or null */
  readonly triggered: number | null;
  readonly peak: number;
  readonly end: number;
  readonly high: number | null;
  readonly max: number | null;
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** This function gives the usage of a point: the other pages, the page cache, the tmpfs and the memory of each program. */
export const usageOf = (point: MemoryPoint): number => OTHER_PAGES + point.cache + point.tmpfs + sum(point.rss);

/** the window of the pressure fact: the shortest window of `memory.pressure` */
const WINDOW = 10;

/** This function gives the most stall in one window, in seconds. A window with the most stall ends at the end of a sleep. */
const worstOf = (sleeps: readonly Sleep[]): number => {
  let most = 0;
  let held = 0;
  let from = 0;
  for (const sleep of sleeps) {
    held += sleep.length;
    const start = sleep.t + sleep.length - WINDOW;
    while (sleeps[from]!.t + sleeps[from]!.length <= start) held -= sleeps[from++]!.length;
    most = Math.max(most, held - Math.max(0, start - sleeps[from]!.t));
  }
  return most;
};

/** the window of the trigger of a monitor, in seconds */
export const TRIGGER_WINDOW = 1;
/** the kernel reads a trigger this many times in each window: `UPDATES_PER_WINDOW` of `kernel/sched/psi.c` */
const TRIGGER_UPDATES = 10;

/**
 * This function gives the time at which the stall of the last window reaches the trigger, in seconds, or null. The stall
 * of a window only grows in a sleep. Thus the time is in the first sleep whose end has the stall of the trigger.
 */
const triggeredOf = (sleeps: readonly Sleep[], trigger: number): number | null => {
  if (trigger <= 0) return null;
  let from = 0;
  for (const [index, last] of sleeps.entries()) {
    const end = last.t + last.length;
    // a sleep that the window of the start of this sleep still holds counts in the search below
    while (sleeps[from]!.t + sleeps[from]!.length <= last.t - TRIGGER_WINDOW) from++;
    const stallAt = (at: number): number => sum(sleeps.slice(from, index + 1).map((sleep) => Math.max(0, Math.min(at, sleep.t + sleep.length) - Math.max(at - TRIGGER_WINDOW, sleep.t))));
    if (stallAt(end) < trigger - 1e-9) continue;
    let low = last.t;
    let high = end;
    for (let step = 0; step < 40; step++) {
      const mid = (low + high) / 2;
      if (stallAt(mid) < trigger) low = mid;
      else high = mid;
    }
    return high;
  }
  return null;
};

/** This function gives a task as the OOM killer sees it. One page table maps 512 pages. */
const taskOf = (rss: number, adj: number): OomTask => ({ rss, swap: 0, pageTables: Math.ceil(rss / 512) * PAGE, adj });

/**
 * This function computes the growth of the programs in the cgroup, one charge at a time. A charge goes in
 * the order of the kernel:
 *
 * 1. At `memory.max`, the charge takes the pages that are left. Then it reclaims page cache. With no cache
 *    left, the OOM killer takes one task. With `memory.oom.group`, the other tasks of the cgroup go with it.
 * 2. Above `memory.high`, the program reclaims its debt, and it goes on while a reclaim frees pages and the
 *    delay gives a sleep. With no cache left, it sleeps for the delay of the law.
 */
export const memoryModel = memo((settings: MemorySettings): MemoryModel => {
  const { programs, hz } = settings;
  const high = pagesOf(settings.memoryHigh) || null;
  const max = pagesOf(settings.memoryMax) || null;
  const perBatch = (BATCH * PAGE) / Math.max(1, valueIn(settings.pace, "B/s"));
  const rss = programs.map(() => 0);
  const outcomes = programs.map((): ProgramOutcome => "not started");
  const starts = programs.map((): number | null => null);
  const sleeps: Sleep[] = [];
  const kills: Kill[] = [];
  let highEvents = 0;
  // the cache at the start fits under each limit, as a cgroup that read its files before
  const least = Math.min(high ?? Number.POSITIVE_INFINITY, max ?? Number.POSITIVE_INFINITY);
  const tmpfs = Math.min(pagesOf(settings.tmpfs), Math.max(0, least - OTHER_PAGES));
  let cache = Math.min(pagesOf(settings.pageCache), Math.max(0, least - OTHER_PAGES - tmpfs));
  let t = 0;
  let over: number | null = null;
  let reclaim: { first: number; last: number } | null = null;
  let freed = 0;
  const points: MemoryPoint[] = [{ t, cache, tmpfs, rss: [...rss] }];
  const usage = (): number => OTHER_PAGES + cache + tmpfs + sum(rss);
  const mark = (): void => void points.push({ t, cache, tmpfs, rss: [...rss] });
  const free = (pages: number): number => {
    const got = Math.min(cache, pages);
    if (got === 0) return 0;
    cache -= got;
    freed += got;
    reclaim = { first: reclaim?.first ?? t, last: t };
    return got;
  };
  const kill = (): Kill => {
    const running = programs.flatMap((program, index) => (outcomes[index] === "held" ? [{ index, name: program.name, task: taskOf(rss[index]!, program.adj) }] : []));
    // the scan sees the parent first
    const seen = [{ index: null, name: "the parent", task: taskOf(PARENT_PAGES, 0) }, ...running];
    const chosen = oomVictim(seen.map((each) => each.task), max!, PAGE)!;
    const victim = seen[chosen]!.index;
    // the parent is PID 1 of the container: each process of the container ends with it. The group of the kill has the parent
    return { t, victim, whole: victim === null || settings.oomGroup, candidates: seen.map((each) => ({ name: each.name, points: oomBadness(each.task, max!, PAGE) })) };
  };

  let alive = true;
  for (let index = 0; index < programs.length && alive; index++) {
    outcomes[index] = "held";
    starts[index] = t;
    const size = pagesOf(programs[index]!.size);
    while (alive && outcomes[index] === "held" && rss[index]! < size) {
      const want = Math.min(BATCH, size - rss[index]!);
      t += (perBatch * want) / BATCH;
      let got = want;
      if (max !== null && usage() + want > max) {
        got = Math.min(want, Math.max(0, max - usage()) + free(Math.max(CLUSTER, usage() + want - max)));
        if (got === 0) {
          const taken = kill();
          mark();
          kills.push(taken);
          if (taken.victim === null || taken.whole) {
            alive = false;
            outcomes.forEach((outcome, n) => {
              if (outcome === "held") outcomes[n] = "killed";
              rss[n] = 0;
            });
          } else {
            outcomes[taken.victim] = "killed";
            rss[taken.victim] = 0;
          }
          mark();
          continue;
        }
      }
      rss[index]! += got;
      if (high !== null && usage() > high) {
        over ??= t;
        // the kernel charges a full batch, also for the last pages of a program. Only at memory.max it charges the pages that fit
        const debt = got < want ? got : BATCH;
        const law = () => memcgThrottle([{ usage: usage() - debt, high }], 1, hz, debt);
        free(Math.max(CLUSTER, debt));
        let step = law();
        highEvents += 1;
        while (step.sleeps > 0 && free(CLUSTER) > 0) {
          step = law();
          highEvents += 1;
        }
        // the first reclaim of the law is in the count: a sleep adds its 16 tries
        highEvents += Math.max(0, step.high - 1);
        if (step.sleeps > 0) {
          mark();
          const length = step.jiffies / hz;
          sleeps.push({ t, length, usage: usage() });
          t += length;
        }
      }
      mark();
    }
  }
  return {
    points,
    starts,
    outcomes,
    sleeps,
    kills,
    reclaim,
    freed,
    over,
    highEvents,
    stall: sum(sleeps.map((sleep) => sleep.length)),
    worst: worstOf(sleeps),
    triggered: triggeredOf(sleeps, valueIn(settings.psiTrigger, "s")),
    peak: Math.max(...points.map(usageOf)),
    end: t,
    high,
    max,
  };
});

// ---------------------------------------------------------------------------------------------
// the words
// ---------------------------------------------------------------------------------------------

export const sec = (value: number): Quantity => quantity(value, "s");
const count = (n: number): string => format(quantity(n, "count"));
const times = (n: number, one: string): string => (n === 1 ? `1 ${one}` : `${count(n)} ${one}s`);
/** This function gives an amount of memory for a reader, for example "100 MiB". */
export const sizeText = (size: Quantity): string => formatOnScale(size, BYTES_1024);
/** This function gives a count of pages as an amount of memory. */
export const pagesText = (pages: number): string => sizeText(ofPages(pages));

const limitText = (pages: number | null): string => (pages === null ? "max, no limit" : pagesText(pages));

const names = (settings: MemorySettings, model: MemoryModel): string =>
  model.kills
    .map((kill) => (kill.victim === null ? "the parent of the container" : `${settings.programs[kill.victim]!.name}${kill.whole ? " and each other task of the cgroup" : ""}`))
    .join(", then ");

/** This function gives the headline of the page: what the limits do to the programs, and when. */
export const headlineOf = (settings: MemorySettings): string => {
  const model = memoryModel(settings);
  const first = model.sleeps[0];
  const slow = first === undefined ? "" : `Above memory.high of ${pagesText(model.high!)}, the kernel puts the programs to sleep for ${say(sec(model.stall))} in total. `;
  const kill = model.kills[0];
  if (kill !== undefined) return `${slow}The cgroup is full at ${say(sec(kill.t))}, and the OOM killer takes ${names(settings, model)}.`;
  if (first !== undefined) return `${slow}No call fails, and no program gets a signal.`;
  if (model.reclaim !== null) return `The programs fit, because the kernel takes ${pagesText(model.freed)} of page cache back. No program sleeps.`;
  return `The programs fit at ${pagesText(model.peak)}. No limit acts.`;
};

// ---------------------------------------------------------------------------------------------
// the lanes
// ---------------------------------------------------------------------------------------------

/** The page with the tables of the cells MEM.1 to MEM.5. */
const PAGE_OF_CELLS = "lab/memory/";

export type MemoryLaneId = "programs" | "cache" | "throttle" | "pressure" | "oom";

const programsLane = (settings: MemorySettings): Lane<"programs"> => {
  const model = memoryModel(settings);
  const marks: Mark[] = [
    ...settings.programs.flatMap((program, index): Mark[] => {
      const start = model.starts[index] ?? null;
      return start === null ? [] : [{ t: sec(start), label: `${program.name} starts to touch ${sizeText(program.size)}`, kind: "send" }];
    }),
    ...model.kills.map((kill): Mark => ({ t: sec(kill.t), label: `SIGKILL to ${kill.victim === null || kill.whole ? "each program" : settings.programs[kill.victim]!.name}`, kind: "fire" })),
  ];
  const facts: Fact[] = [
    ...settings.programs.map((program, index) => ({ label: program.name, value: `${sizeText(program.size)}, ${model.outcomes[index]!}` })),
    { label: "The growth ends", value: say(sec(model.end)) },
  ];
  const summary =
    model.kills.length > 0
      ? "No allocation gives an error. SIGKILL ends the program, and the program cannot catch it."
      : model.sleeps.length > 0
        ? "Each allocation succeeds. The program is only slower, and nothing tells it why."
        : "Each allocation succeeds, at the pace of the program.";
  return { id: "programs", verdict: "silent", band: null, summary, facts, marks, measured: [], warning: null };
};

const cacheLane = (settings: MemorySettings): Lane<"cache"> => {
  const model = memoryModel(settings);
  const start = model.points[0]!.cache;
  const facts: Fact[] = [
    { label: "At the start", value: pagesText(start) },
    { label: "Given back", value: pagesText(model.freed) },
    { label: "At the end", value: pagesText(model.points.at(-1)!.cache) },
    { label: "The reclaim cannot free", value: pagesText(model.points[0]!.tmpfs) },
  ];
  const asked = pagesOf(settings.pageCache);
  const tmpfs = model.points[0]!.tmpfs;
  const askedFiles = pagesOf(settings.tmpfs);
  const cut = [
    ...(tmpfs < askedFiles ? [`A tmpfs of ${pagesText(askedFiles)} does not fit under the limit. The page starts with ${pagesText(tmpfs)}.`] : []),
    ...(start < asked ? [`A page cache of ${pagesText(asked)} does not fit under the limit. The page starts with ${pagesText(start)}.`] : []),
  ];
  const warning = cut.length === 0 ? null : cut.join(" ");
  const base = { id: "cache" as const, facts, measured: [], warning };
  const held = tmpfs === 0 ? "" : ` It cannot free the ${pagesText(tmpfs)} of the tmpfs, because no swap is there.`;
  if (model.reclaim === null) {
    const summary = start === 0 ? `The cgroup holds no clean page cache, thus a reclaim finds nothing to free.${held}` : "The usage stays below each limit, thus the cgroup keeps its page cache.";
    return { ...base, verdict: "silent", band: null, summary, marks: [] };
  }
  const { first, last } = model.reclaim;
  return {
    ...base,
    verdict: "detects",
    band: bandOf(sec(first), sec(last)),
    summary: `The reclaim takes clean pages of files first. It frees ${pagesText(model.freed)} from ${say(sec(first))} to ${say(sec(last))}, and the programs do not sleep for it.${held}`,
    marks: [{ t: sec(first), label: "The first reclaim of page cache", kind: "detect" }],
  };
};

const throttleLane = (settings: MemorySettings, cell: QueueCellCopy | null): Lane<"throttle"> => {
  const model = memoryModel(settings);
  const longest = Math.max(0, ...model.sleeps.map((sleep) => sleep.length));
  const measured = measuredOf(PAGE_OF_CELLS, cell, "the longest step at the cap of the sleep", `a sleep of ${say(sec(longest))}`);
  const base = { id: "throttle" as const, measured, warning: null };
  if (model.high === null) {
    return { ...base, verdict: "silent", band: null, summary: "memory.high is off, thus no program slows before memory.max.", facts: [{ label: "memory.high", value: limitText(null) }], marks: [] };
  }
  const bounds = memcgSleepBounds(model.high, BATCH, settings.hz);
  const facts: Fact[] = [
    { label: "memory.high", value: limitText(model.high) },
    { label: "The sleep starts", value: `at ${pagesText(bounds.first)}` },
    { label: "The sleep is 2 s", value: `from ${pagesText(bounds.capped)}` },
    { label: "Sleeps", value: count(model.sleeps.length) },
    { label: "Events high", value: count(model.highEvents) },
  ];
  const first = model.sleeps[0];
  if (first === undefined) {
    const summary = model.over === null ? "The usage stays at or below memory.high." : "The usage goes above memory.high, and the reclaim brings it back. No charge gives a sleep.";
    return { ...base, verdict: "silent", band: null, summary, facts, marks: [] };
  }
  const last = model.sleeps.at(-1)!;
  const marks: Mark[] = [{ t: sec(first.t), label: `The first sleep, ${say(sec(first.length))}`, kind: "detect" }];
  const capped = model.sleeps.find((sleep) => sleep.length === 2);
  if (capped !== undefined) marks.push({ t: sec(capped.t), label: "The first sleep of 2 s", kind: "fire" });
  return {
    ...base,
    verdict: "detects",
    band: bandOf(sec(first.t), sec(last.t + last.length)),
    summary: `From ${pagesText(bounds.first)}, each charge of 256 KiB gives a sleep. The sleep grows with the square of the overage, up to ${say(sec(longest))} here.`,
    facts,
    marks,
  };
};

const pressureLane = (settings: MemorySettings, cell: QueueCellCopy | null): Lane<"pressure"> => {
  const model = memoryModel(settings);
  const trigger = valueIn(settings.psiTrigger, "s");
  const facts: Fact[] = [
    { label: "Total stall", value: say(sec(model.stall)) },
    { label: "Most stall in 10 s", value: say(sec(model.worst)) },
    { label: "Trigger of the monitor", value: trigger > 0 ? `${say(settings.psiTrigger)} of stall in ${say(sec(TRIGGER_WINDOW))}` : "off" },
    ...(model.end > 0 ? [{ label: "Share of the growth", value: format(quantity((100 * model.stall) / model.end, "%"), { digits: 1 }) }] : []),
  ];
  const base = { id: "pressure" as const, facts, measured: measuredOf(PAGE_OF_CELLS, cell, "the sleep that memory.pressure does not count", say(sec(0))), warning: null };
  const first = model.sleeps[0];
  if (first === undefined) {
    const late = model.kills.length > 0 ? "No program sleeps, thus the pressure gives no sign before the kill." : "No program sleeps, thus the pressure stays at 0.";
    return { ...base, verdict: "silent", band: null, summary: late, marks: [] };
  }
  const last = model.sleeps.at(-1)!;
  const kill = model.kills[0];
  const before = kill === undefined ? "" : ` The first stall comes ${say(sec(kill.t - first.t))} before the kill.`;
  const late = TRIGGER_WINDOW / TRIGGER_UPDATES;
  const event = trigger <= 0 ? "" : model.triggered === null ? " The stall does not reach the trigger, thus the monitor gets no event." : ` The trigger of the monitor is true at ${say(sec(model.triggered))}, and the event comes ${say(sec(late))} later at the most.`;
  return {
    ...base,
    verdict: "detects",
    band: bandOf(sec(first.t), sec(last.t + last.length)),
    summary: `memory.pressure counts each sleep as a stall, thus a monitor can see the growth.${before}${event}`,
    marks: [
      { t: sec(first.t), label: "The first stall in memory.pressure", kind: "detect" },
      ...(model.triggered === null ? [] : [{ t: sec(model.triggered), label: "The trigger of the monitor is true", kind: "fire" as const }]),
    ],
  };
};

/** This function gives the measured kills of each program that the model kills, or that the OOM killer took in a run. */
const killsMeasured = (settings: MemorySettings, model: MemoryModel, cell: QueueCellCopy | null): Lane<"oom">["measured"] =>
  settings.programs.flatMap((program, index) => {
    const name = `the kills of the task ${program.name}`;
    const kills = model.kills.filter((kill) => kill.victim === index).length;
    return kills === 0 && (termAt(cell, name)?.median ?? 0) === 0 ? [] : measuredOf(PAGE_OF_CELLS, cell, name, count(kills));
  });

const oomLane = (settings: MemorySettings, cell: QueueCellCopy | null): Lane<"oom"> => {
  const model = memoryModel(settings);
  const kill = model.kills[0];
  const facts: Fact[] = [
    { label: "memory.max", value: limitText(model.max) },
    { label: "memory.oom.group", value: settings.oomGroup ? "1, each task of the cgroup" : "0, one task" },
    { label: "Most memory", value: pagesText(model.peak) },
    ...(kill === undefined ? [] : kill.candidates.map((each) => ({ label: `Points of ${each.name}`, value: each.points === undefined ? "none, at −1000" : count(each.points) }))),
  ];
  const base = { id: "oom" as const, facts, measured: killsMeasured(settings, model, cell), warning: model.max === null ? "memory.max is off. A growth with no end then fills the host, and the OOM killer of the host takes a task." : null };
  if (kill === undefined) return { ...base, verdict: "silent", band: null, summary: "The usage does not need more than memory.max, thus the OOM killer does not start.", marks: [] };
  const who = kill.victim === null ? "the parent, PID 1 of the container, and each program ends with it" : `${settings.programs[kill.victim]!.name}, the task with the most points${kill.whole ? ", and each other task of the cgroup with it" : ""}`;
  return {
    ...base,
    verdict: "detects",
    band: bandOf(sec(kill.t), sec(model.kills.at(-1)!.t)),
    summary: `The cgroup is full and has no clean page cache to give back. The OOM killer takes ${who}.${model.kills.length > 1 ? ` It takes ${times(model.kills.length, "task")} in total.` : ""}`,
    marks: model.kills.map((each) => ({ t: sec(each.t), label: `The OOM killer takes ${each.victim === null ? "the parent" : settings.programs[each.victim]!.name}`, kind: "detect" })),
  };
};

// ---------------------------------------------------------------------------------------------
// the presets
// ---------------------------------------------------------------------------------------------

export interface MemoryPreset {
  readonly id: string;
  readonly label: string;
  readonly settings: MemorySettings;
  /** the cell of the harness with these limits and programs, or null */
  readonly cell: string | null;
  readonly note: string;
}

const inPages = (name: string, pages: number, adj = 0): Program => ({ name, size: ofPages(pages), adj });

/** This function gives the settings of a cell: no page cache, one limit, and the programs of the cell. */
const cell = (settings: Partial<MemorySettings>): MemorySettings => ({ ...MEMORY_DEFAULTS, pace: quantity(100, "MiB/s"), pageCache: OFF, memoryHigh: OFF, memoryMax: OFF, ...settings });
const oom = (...programs: readonly Program[]): MemorySettings => cell({ programs, memoryMax: MiB(200) });

/** The presets of the page: three stories of one program, and the settings of the cells of the harness. */
export const MEMORY_PRESETS: readonly MemoryPreset[] = [
  { id: "defaults", label: "A limit alone", settings: MEMORY_DEFAULTS, cell: null, note: "A program of 250 MiB in a container of 200 MiB, with no memory.high. This is what most containers have." },
  { id: "soft", label: "A throttle first", settings: { ...MEMORY_DEFAULTS, memoryHigh: MiB(180) }, cell: null, note: "The same program with memory.high at 180 MiB. The kill comes later, and the pressure tells of it before." },
  { id: "cache", label: "The cache gives way", settings: { ...MEMORY_DEFAULTS, programs: [{ name: "app", size: MiB(150), adj: 0 }], memoryHigh: MiB(180) }, cell: null, note: "A program of 150 MiB fits, because the kernel takes page cache back." },
  { id: "tmpfs", label: "The reclaim finds nothing", settings: { ...MEMORY_DEFAULTS, programs: [{ name: "app", size: MiB(150), adj: 0 }], pageCache: OFF, tmpfs: MiB(60) }, cell: null, note: "The same 60 MiB as files of a tmpfs. The reclaim cannot free them, thus a program of 150 MiB does not fit." },
  { id: "group", label: "The whole cgroup goes", settings: { ...MEMORY_DEFAULTS, programs: [{ name: "app", size: MiB(150), adj: 0 }, { name: "helper", size: MiB(100), adj: 0 }], oomGroup: true }, cell: null, note: "With memory.oom.group, the OOM killer ends each task of the cgroup. No part of a program stays." },
  { id: "mem1", label: "MEM.1", settings: cell({ programs: [inPages("grow", 28_400)], memoryHigh: MiB(100) }), cell: "MEM.1", note: "The settings of the cell MEM.1: a growth above memory.high of 100 MiB, to the sleeps of 2 s." },
  { id: "mem2", label: "MEM.2", settings: cell({ programs: [inPages("grow", 13_360)], memoryHigh: MiB(50) }), cell: "MEM.2", note: "The settings of the cell MEM.2: the same law at half the pages." },
  { id: "mem3", label: "MEM.3", settings: oom(inPages("a", 10_000), inPages("b", 30_000), inPages("c", 15_000)), cell: "MEM.3", note: "The settings of the cell MEM.3: the largest task goes, and not the task that asks for the memory." },
  { id: "mem4", label: "MEM.4", settings: oom(inPages("a", 25_000, -500), inPages("b", 15_000), inPages("c", 15_000)), cell: "MEM.4", note: "The settings of the cell MEM.4: an oom_score_adj of −500 protects the largest task." },
  { id: "mem5", label: "MEM.5", settings: oom(inPages("a", 30_000, -1000), inPages("b", 12_000), inPages("c", 15_000)), cell: "MEM.5", note: "The settings of the cell MEM.5: the OOM killer cannot take a task at −1000." },
];

// ---------------------------------------------------------------------------------------------
// the lenses
// ---------------------------------------------------------------------------------------------

/** This function gives the cell of the copy whose settings are these. The bands of a cell are for one HZ, thus the page and the runs need the same HZ. */
const memoryCellAt = (copy: QueueCopy | null, settings: MemorySettings): QueueCellCopy | null => (copy === null || copy.hz !== settings.hz ? null : cellAt(copy, MEMORY_PRESETS, settings));

/** This function gives the five lenses of the memory of a cgroup, with the measured values of a copy. With no copy, no lane has one. */
export const memoryLenses = (copy: QueueCopy | null) => ({
  programs: {
    id: "programs",
    names: { title: "The programs", label: "Programs", short: "Prog", term: null },
    knobs: ["programs", "pace"],
    lanes: (settings) => [programsLane(settings)],
  },
  cache: {
    id: "cache",
    names: { title: "The page cache", label: "Page cache", short: "Cache", term: "page cache" },
    knobs: ["pageCache", "tmpfs"],
    lanes: (settings) => [cacheLane(settings)],
  },
  throttle: {
    id: "throttle",
    names: { title: "The throttle", label: "Throttle", short: "High", term: "memory.high" },
    knobs: ["memoryHigh", "hz"],
    lanes: (settings) => [throttleLane(settings, memoryCellAt(copy, settings))],
  },
  pressure: {
    id: "pressure",
    names: { title: "The pressure", label: "Pressure", short: "PSI", term: "memory.pressure" },
    knobs: ["psiTrigger"],
    lanes: (settings) => [pressureLane(settings, memoryCellAt(copy, settings))],
  },
  oom: {
    id: "oom",
    names: { title: "The OOM killer", label: "OOM killer", short: "OOM", term: "OOM killer" },
    knobs: ["memoryMax", "oomGroup"],
    lanes: (settings) => [oomLane(settings, memoryCellAt(copy, settings))],
  },
} as const satisfies Record<MemoryLaneId, Lens<MemorySettings, MemoryLaneId>>);

/** The five lenses with no copy: the page of the whole path and the atlas have settings of their own, and no cell has them. */
export const MEMORY_LENSES = memoryLenses(null);
