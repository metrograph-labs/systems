// The lab of the causes (SYS-139 part 4): one cell for each class of fault, under a loop with a diagnosis port.
// The world is simulated on a fake clock: a service with two paths and two copies, one fault, and probes that can read wrong.
// The loop, the runner and the parks are the real code of the service package. An add-on fills the port with the probes of the
// world. The lab counts the correct actions and the harmful actions of each class, each with a Wilson interval.

import type { Clock } from "@mark1russell7/algebra/clock";
import { delay, fakeClock } from "@mark1russell7/algebra/clock";
import type { Quantity } from "@mark1russell7/quantity";
import { mulberry32, seedOf } from "@mark1russell7/rigor-generators";
import { median, wilson } from "@mark1russell7/rigor-statistics";
import type { Action, ActionKind, DiagnosisEvent, DiagnosisPort, DiagnosisRecord, PortOptions, ProbeBudget } from "@mark1russell7/service/diagnosis";
import { diagnosed, diagnosis, nullPort } from "@mark1russell7/service/diagnosis";
import type { Schedule } from "@mark1russell7/service/loop";
import { loop } from "@mark1russell7/service/loop";

const ms = (value: number): Quantity => ({ value, unit: "ms" });

/** These are the classes of fault. Each class has one cell. `unknown` is a fault that no action of the set repairs. */
export const CAUSE_CLASSES = ["blip", "overload", "path", "copy", "link", "resolver", "name", "certificate", "unknown"] as const;
/** This type is one class of fault. */
export type CauseClass = (typeof CAUSE_CLASSES)[number];

/** These are the probes of the world. Each one gives one reading, for example `fail`. */
export const CAUSE_PROBES = ["gateway", "lookup", "dial", "other-path", "tls", "status", "other-copy"] as const;
/** This type is one probe of the world. */
export type CauseProbe = (typeof CAUSE_PROBES)[number];

/** These are the readings that each probe can give. The first one is the reading of a healthy world. */
export const READINGS: Readonly<Record<CauseProbe, readonly [string, ...string[]]>> = {
  gateway: ["ok", "fail"],
  lookup: ["ok", "fail", "no-name"],
  dial: ["ok", "fail"],
  "other-path": ["ok", "fail"],
  tls: ["ok", "fail", "expired"],
  status: ["200", "500", "503", "none"],
  "other-copy": ["200", "500", "503", "none"],
};

const CUT = { dial: "fail", tls: "fail", status: "none", "other-copy": "none" } as const;

/** These are the readings that each fault changes. Each other probe reads as in a healthy world. */
export const SIGNS: Readonly<Record<CauseClass, Partial<Readonly<Record<CauseProbe, string>>>>> = {
  blip: {},
  overload: { status: "503", "other-copy": "503" },
  path: CUT,
  copy: { status: "500" },
  link: { ...CUT, gateway: "fail", lookup: "fail", "other-path": "fail" },
  resolver: { lookup: "fail" },
  name: { ...CUT, lookup: "no-name", "other-path": "fail" },
  certificate: { tls: "expired", status: "none", "other-copy": "none" },
  unknown: { status: "500", "other-copy": "500" },
};

/** This table is the correct action of each class. */
export const CAUSE_ACTIONS: Readonly<Record<CauseClass, Action>> = {
  blip: { kind: "retry" },
  overload: { kind: "back-off", least: ms(5000) },
  path: { kind: "change-path", prefer: "ipv4" },
  copy: { kind: "change-copy" },
  link: { kind: "wait-network", key: "network" },
  resolver: { kind: "wait-network", key: "resolver" },
  name: { kind: "stop", until: null },
  certificate: { kind: "stop", until: null },
  unknown: { kind: "none" },
};

const CODES: Readonly<Record<CauseClass, string>> = {
  blip: "ECONNRESET",
  overload: "http 503",
  path: "ETIMEDOUT",
  copy: "http 500",
  link: "ETIMEDOUT",
  resolver: "EAI_AGAIN",
  name: "ENOTFOUND",
  certificate: "CERT_HAS_EXPIRED",
  unknown: "http 500",
};

/** This table gives the classes for which an action does no harm. An action that is not in the table does no harm. */
const HARMLESS: Partial<Readonly<Record<ActionKind, readonly CauseClass[]>>> = {
  // a try at once gives more load to a service that has too much
  retry: CAUSE_CLASSES.filter((cause) => cause !== "overload"),
  "change-path": ["path"],
  "change-copy": ["copy"],
  "wait-network": ["link", "resolver"],
  stop: ["name", "certificate"],
};

/** This function tells if an action is harmful for a fault. Examples are a park of a live source and a change away from a healthy copy. */
export const isHarmful = (cause: CauseClass, action: ActionKind): boolean => HARMLESS[action]?.includes(cause) === false;

/** This table is the cost of a wrong action and the gain of a correct one. The unit is the cost of one backoff of the loop. */
export const CAUSE_COSTS: Readonly<Record<Exclude<ActionKind, "none">, { readonly gain: number; readonly harm: number }>> = {
  retry: { gain: 1, harm: 1 },
  "back-off": { gain: 2, harm: 1 },
  "change-path": { gain: 5, harm: 5 },
  "change-copy": { gain: 5, harm: 5 },
  "wait-network": { gain: 2, harm: 4 },
  stop: { gain: 1, harm: 9 },
};

/**
 * This function gives the floor of each action with the least expected cost. An action with the probability `p` of its cause
 * gains `p * gain` and costs `(1 - p) * harm`. Thus it is worth its risk from `harm / (gain + harm)`. The law needs
 * calibrated probabilities.
 */
export const floorsOf = (costs: typeof CAUSE_COSTS): PortOptions["floors"] =>
  Object.fromEntries(Object.entries(costs).map(([kind, { gain, harm }]) => [kind, harm / (gain + harm)])) as unknown as PortOptions["floors"];

/** These are the options of the runner in each cell. */
export const CAUSE_OPTIONS: PortOptions = {
  floors: floorsOf(CAUSE_COSTS),
  park: ms(20_000),
  probe: { every: ms(1000), spread: ms(200) },
  budget: { time: ms(500), probes: 8, bytes: 1000 },
};

const SCHEDULE: Schedule = {
  from: "end",
  period: ms(1000),
  jitter: 0,
  first: ms(0),
  timeout: ms(2000),
  backoff: { base: 1000, factor: 2, cap: 8000 },
  overlap: "fail",
  lanes: 1,
  budget: null,
  hold: true,
  stable: null,
};

/** These numbers are the times of one run in ms, and the part of the probes that read wrong. */
export const CAUSE_RUN = { end: 60_000, probe: 8, bytes: 100, noise: 0.1 } as const;

/**
 * This type sends one probe that is not in `CAUSE_PROBES`, for example the DNS query of a real add-on. `signs` gives the reading
 * under each fault that changes it. `readings` has each reading, and the first one is the reading of a healthy world.
 */
export type CauseSense = <T extends string>(signs: Partial<Readonly<Record<CauseClass, T>>>, readings: readonly [T, ...T[]]) => Promise<T>;

/** This interface is the world as an add-on sees it: a clock, and the probes. */
export interface CauseWorld {
  readonly clock: Clock;
  /** This number is the part of the readings that are wrong. */
  readonly noise: number;
  /** This method sends one probe. Spend it in the budget first. */
  readonly read: (probe: CauseProbe) => Promise<string>;
  /** This method sends one probe with its own signs, with the time and the noise of each other probe. Spend it in the budget first. */
  readonly sense: CauseSense;
}

/** This function makes the port of an add-on for one world. */
export type CausePort = (world: CauseWorld) => DiagnosisPort;

/** This record is a wrong cause: the port reads `cause` and takes the action of `as`. */
export interface Misread {
  readonly cause: CauseClass;
  readonly as: CauseClass;
}

/**
 * This function makes the reference add-on. It reads each probe and calculates the probability of each class from its
 * signs. It does not read the code of the failure, thus each fact can be wrong. `misread` gives a port with a wrong cause.
 */
export const referencePort =
  (misread: Misread | null = null): CausePort =>
  ({ clock, noise, read }) => {
    const likelihood = (cause: CauseClass, probe: CauseProbe, reading: string): number =>
      reading === (SIGNS[cause][probe] ?? READINGS[probe][0]) ? 1 - noise : noise / (READINGS[probe].length - 1);
    const reads = async (probes: readonly CauseProbe[], budget: ProbeBudget): Promise<(readonly [CauseProbe, string])[]> => {
      const got: (readonly [CauseProbe, string])[] = [];
      for (const probe of probes) {
        if (budget.signal.aborted || !budget.spend(CAUSE_RUN.bytes)) break;
        got.push([probe, await read(probe)]);
      }
      return got;
    };
    return {
      key: (failure) => failure.source.name,
      diagnose: async (_failure, budget) => {
        const facts = await reads(CAUSE_PROBES, budget);
        const weights = CAUSE_CLASSES.map((cause) => facts.reduce((weight, [probe, reading]) => weight * likelihood(cause, probe, reading), 1));
        const best = weights.indexOf(Math.max(...weights));
        const cause = CAUSE_CLASSES[best]!;
        const action = CAUSE_ACTIONS[misread?.cause === cause ? misread.as : cause];
        return {
          cause,
          confidence: weights[best]! / weights.reduce((sum, weight) => sum + weight, 0),
          action,
          // the end of the facts also ends a park, thus the facts of a park hold for longer
          until: clock.now() + (action.kind === "wait-network" || action.kind === "stop" ? 20_000 : 5000),
          facts: facts.map(([probe, reading]) => `${probe} ${reading}`),
        };
      },
      // two readings in sequence, because one wrong reading ends the wait too early
      recovered: async (key, budget) => {
        const probe: CauseProbe = key === "resolver" ? "lookup" : "gateway";
        const facts = await reads([probe, probe], budget);
        return facts.length === 2 && facts.every(([, reading]) => reading === "ok");
      },
    };
  };

/** This record is one run of a cell. */
export interface CauseOutcome {
  /** `true`: the runner took the correct action after the first failure. */
  readonly correct: boolean;
  /** These are the harmful actions of the run. */
  readonly harmful: readonly ActionKind[];
  /** This record is the first verdict: its cause, its confidence and the action that it asks for. */
  readonly first: { readonly cause: string; readonly confidence: number; readonly action: ActionKind } | null;
  /** This time is the time from the first failure to the next pass, in ms. It is `null` when no pass came. */
  readonly back: number | null;
  /** This count is the number of probes in the world that no budget gave. */
  readonly unpaid: number;
}

/** An add-on can name the part of the network after the first word of its key, for example `resolver 192.0.2.53:53`. */
const partOf = (key: string): string => key.split(" ", 1)[0]!;

const sameAction = (taken: DiagnosisRecord, right: Action): boolean => {
  const { action } = taken.verdict;
  if (taken.taken !== right.kind) return false;
  if (right.kind === "wait-network") return action.kind === "wait-network" && partOf(action.key) === right.key;
  return right.kind !== "change-path" || (action.kind === "change-path" && action.prefer === right.prefer);
};

/** This target is the address of the service in the world. The names and the addresses of the world are for documentation. */
export const CAUSE_TARGET = { scheme: "https", host: "api.shop.test", port: 443 } as const;

/** This function operates one loop in one world with one fault. The seed gives the start and the end of the fault, and each wrong reading. */
export const causeRun = async (cause: CauseClass, seed: string, port: CausePort = referencePort(), options: PortOptions = CAUSE_OPTIONS): Promise<CauseOutcome> => {
  const clock = fakeClock();
  const random = mulberry32(seedOf(`causes/${cause}/${seed}`));
  const start = 3000 + random() * 1000;
  // an overload and a fault of the local network end without an action of the service. A blip ends after one failure
  const until = cause === "overload" || cause === "link" || cause === "resolver" ? start + 5000 + random() * 15_000 : Number.POSITIVE_INFINITY;
  let failedAt: number | null = null;
  let back: number | null = null;
  let [oldPath, oldCopy] = [true, true];
  let probes = 0;
  const broken = (): boolean => {
    const now = clock.now();
    if (now < start || now >= until) return false;
    return cause === "blip" ? failedAt === null : cause === "path" ? oldPath : cause === "copy" ? oldCopy : true;
  };
  const sense: CauseSense = async (signs, readings) => {
    probes += 1;
    await delay(clock, CAUSE_RUN.probe);
    const real = (broken() ? signs[cause] : undefined) ?? readings[0];
    if (random() >= CAUSE_RUN.noise) return real;
    const others = readings.filter((reading) => reading !== real);
    return others[Math.floor(random() * others.length)]!;
  };
  const read = (probe: CauseProbe): Promise<string> => sense({ [cause]: SIGNS[cause][probe] }, READINGS[probe]);
  const records: DiagnosisRecord[] = [];
  const events: DiagnosisEvent[] = [];
  const runner = diagnosis(port({ clock, noise: CAUSE_RUN.noise, read, sense }), {
    ...options,
    clock,
    random,
    record: (record) => void records.push(record),
    event: (event) => void events.push(event),
  });
  const transport = {
    actions: ["change-path", "change-copy"] as const,
    labels: ["ipv4", "ipv6"],
    take: (action: Action) => {
      if (action.kind === "change-path") oldPath = !oldPath;
      else oldCopy = !oldCopy;
      return true;
    },
  };
  const handle = loop(
    SCHEDULE,
    async () => {
      await delay(clock, 20);
      if (broken()) {
        failedAt ??= clock.now();
        throw Object.assign(new Error(`the call failed: ${CODES[cause]}`), { code: CODES[cause] });
      }
      if (failedAt !== null) back ??= clock.now() - failedAt;
    },
    { name: "calls", clock, random, ...diagnosed(runner, { kind: "call", name: "api", target: CAUSE_TARGET, transport }) },
  );
  handle.start();
  await clock.advance(CAUSE_RUN.end);
  runner.close();
  void handle.stop().catch(() => undefined);
  await clock.advance(2000);
  const paid = records.reduce((sum, record) => sum + record.probes, 0) + events.reduce((sum, event) => sum + (event.kind === "probed" ? event.probes : 0), 0);
  const [first] = records;
  return {
    correct: first !== undefined && sameAction(first, CAUSE_ACTIONS[cause]),
    harmful: records.map((record) => record.taken).filter((taken) => isHarmful(cause, taken)),
    first: first === undefined ? null : { cause: first.verdict.cause, confidence: first.verdict.confidence, action: first.verdict.action.kind },
    back,
    unpaid: Math.max(0, probes - paid),
  };
};

/** This record is a rate with its Wilson interval. */
export interface CauseRate {
  readonly count: number;
  readonly rate: number;
  readonly low: number;
  readonly high: number;
}

/** This record is the read of one cell. */
export interface CauseRow {
  readonly cause: CauseClass;
  readonly runs: number;
  /** This rate is the part of the runs with the correct first action. */
  readonly correct: CauseRate;
  /** This rate is the part of the runs with one harmful action or more. */
  readonly harm: CauseRate;
  /** This time is the middle time to the next pass, in ms. A run with no pass counts as the full run. */
  readonly back: number;
  readonly unpaid: number;
}

const rateOf = (count: number, runs: number): CauseRate => ({ count, rate: count / runs, ...wilson(count, runs) });

/** This function gives the row of a cell from its runs. */
export const causeRow = (cause: CauseClass, outcomes: readonly CauseOutcome[]): CauseRow => ({
  cause,
  runs: outcomes.length,
  correct: rateOf(outcomes.filter((outcome) => outcome.correct).length, outcomes.length),
  harm: rateOf(outcomes.filter((outcome) => outcome.harmful.length > 0).length, outcomes.length),
  back: median(outcomes.map((outcome) => outcome.back ?? CAUSE_RUN.end)),
  unpaid: outcomes.reduce((sum, outcome) => sum + outcome.unpaid, 0),
});

/** These options select the cells and the port of a sweep. */
export interface CauseSweepOptions {
  readonly runs?: number;
  readonly seed?: string;
  readonly causes?: readonly CauseClass[];
  readonly port?: CausePort;
  /** These are the options of the runner. The default is `CAUSE_OPTIONS`. */
  readonly options?: PortOptions;
}

/** This function operates each cell, and gives one row for each class of fault. */
export const causeSweep = async ({ runs = 200, seed = "causes", causes = CAUSE_CLASSES, port = referencePort(), options = CAUSE_OPTIONS }: CauseSweepOptions = {}): Promise<readonly CauseRow[]> => {
  const rows: CauseRow[] = [];
  for (const cause of causes) {
    const outcomes: CauseOutcome[] = [];
    for (let run = 0; run < runs; run += 1) outcomes.push(await causeRun(cause, `${seed}/${run}`, port, options));
    rows.push(causeRow(cause, outcomes));
  }
  return rows;
};

/** This port has no add-on: each verdict has no cause. */
export const NO_ADD_ON: CausePort = () => nullPort;

/** This record is the limit of one class: the least rate of the correct actions, and the largest rate of the harmful ones. */
export interface CauseLimit {
  readonly correct: number;
  readonly harm: number;
}

/** This function gives the limits of each class from its reads: the worst read, and the spread of the reads on top of it. */
export const limitsOf = (reads: readonly (readonly CauseRow[])[]): Readonly<Record<CauseClass, CauseLimit>> => {
  const limit = (cause: CauseClass): CauseLimit => {
    const of = (pick: (row: CauseRow) => number): readonly number[] => reads.map((rows) => pick(rows.find((row) => row.cause === cause)!));
    const [correct, harm] = [of((row) => row.correct.rate), of((row) => row.harm.rate)];
    const round = (value: number): number => Math.round(value * 1000) / 1000;
    return {
      correct: round(Math.max(0, 2 * Math.min(...correct) - Math.max(...correct))),
      harm: round(Math.min(1, 2 * Math.max(...harm) - Math.min(...harm))),
    };
  };
  return Object.fromEntries(CAUSE_CLASSES.map((cause) => [cause, limit(cause)])) as unknown as Record<CauseClass, CauseLimit>;
};

/** These are the seeds of the five reads that give the limits. The gate operates on a seed that is not one of them. */
export const LIMIT_SEEDS = ["read-1", "read-2", "read-3", "read-4", "read-5"] as const;

/** These limits are `limitsOf` of the five reads with the reference add-on, each with 200 runs. */
export const CAUSE_LIMITS: Readonly<Record<CauseClass, CauseLimit>> = {
  blip: { correct: 0.655, harm: 0.155 },
  overload: { correct: 0.82, harm: 0.045 },
  path: { correct: 0.75, harm: 0.08 },
  copy: { correct: 0.75, harm: 0.01 },
  link: { correct: 0.76, harm: 0.07 },
  resolver: { correct: 0.7, harm: 0.075 },
  name: { correct: 0.62, harm: 0.215 },
  certificate: { correct: 0.65, harm: 0.195 },
  unknown: { correct: 0.865, harm: 0.475 },
};

/** These are the checks of the lab: law 8, law 9 and law 3 of the port. */
export const CAUSE_CHECKS = ["correct", "harm", "budget"] as const;
/** This type is one check of the lab. */
export type CauseCheck = (typeof CAUSE_CHECKS)[number];

/** This record is one cell that breaks a check. */
export interface CauseFinding {
  readonly check: CauseCheck;
  readonly cause: CauseClass;
  readonly why: string;
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

/**
 * This function gives each cell that breaks a law. A rate breaks its limit when its full interval is past the limit. Thus a
 * cell with few runs needs a large difference.
 */
export const causeFindings = (rows: readonly CauseRow[], limits: Readonly<Record<CauseClass, CauseLimit>> = CAUSE_LIMITS): readonly CauseFinding[] =>
  rows.flatMap(({ cause, correct, harm, unpaid }): CauseFinding[] => {
    const limit = limits[cause];
    return [
      ...(correct.high < limit.correct ? [{ check: "correct" as const, cause, why: `${percent(correct.rate)} correct actions, below the limit ${percent(limit.correct)}` }] : []),
      ...(harm.low > limit.harm ? [{ check: "harm" as const, cause, why: `${percent(harm.rate)} harmful runs, above the limit ${percent(limit.harm)}` }] : []),
      ...(unpaid > 0 ? [{ check: "budget" as const, cause, why: `${unpaid} probes that no budget gave` }] : []),
    ];
  });
