import type { Direction, Fault, FaultPlan, FaultSpec } from "@mark1russell7/rigor-chaos";
import { checkFaultPlan, faultPlan, faultPlanOf, faultsOf } from "@mark1russell7/rigor-chaos";

// This module imports no `node:` module and has no timer: a run is a function of its inputs.

/**
 * The lab of the memory shares (SYS-169). One host divides its memory between its children: the
 * daemons of two VMs, and a pool of slots for VMs that do one job. Each share is a grant of the host.
 * The host and a child agree only by messages, and a message can be lost, doubled or late.
 *
 * The lab operates a pair of brokers on a virtual clock, applies a fault plan of
 * `@mark1russell7/rigor-chaos` to their messages, and writes a trace. `sharesFindings` reads only the
 * trace. Thus a lab of real daemons that writes the same trace gets the same checks.
 */

/** This record is one child of the host. Each amount is in MiB. */
export interface ShareChild {
  readonly name: string;
  /** A `daemon` starts jobs of any size. A `pool` starts one VM in each slot. */
  readonly kind: "daemon" | "pool";
  /** This amount is the limit of the child at its start, before the first grant. */
  readonly floor: number;
  /** This amount is all the memory that the child can address. A child with no host has this limit. */
  readonly most: number;
  /** This amount is the memory of one slot of a pool. */
  readonly slot?: number;
}

/** This record is the topology of the lab, as data. Each amount is in MiB and each time is in ms. */
export interface SharesTopology {
  readonly host: string;
  /** This amount is the memory that the host divides. */
  readonly memory: number;
  /** The child at index `i` has the connection `i` of a fault plan. `up` goes to the host. */
  readonly children: readonly ShareChild[];
  /** This time is the interval of the reports of a child, and of the grants of the host. */
  readonly tick: number;
  /** This time is the age of the last word of the host at which a child is in silence. */
  readonly silence: number;
  /** This time is the travel time of a message with no fault. */
  readonly latency: number;
}

/** This record is one job of a child. A job of a pool is one VM, and its memory is one slot. */
export interface ShareJob {
  readonly child: string;
  readonly at: number;
  readonly memory: number;
  readonly ms: number;
}

/**
 * This record is a message of a child to the host. Each message has the full state of the child, thus
 * the next message repairs the loss of the last one.
 */
export interface UpFrame {
  readonly kind: "attach" | "report" | "shrink-done";
  readonly child: string;
  /** This number is the count of the messages of the child. A smaller number is an older state. */
  readonly seq: number;
  /** This number is the grant that the child applied last. */
  readonly applied: number;
  /** This amount is the limit that the child enforces at this time. */
  readonly limit: number;
  readonly used: number;
  /** This amount is the memory that the jobs of the child want, with the jobs that wait. */
  readonly want: number;
}

/** This record is a message of the host to a child: its last grant. The host sends it again at each tick. */
export interface DownFrame {
  readonly kind: "grow" | "shrink" | "keep";
  readonly child: string;
  /** This number is the count of the grants of this child. A smaller number is an older grant. */
  readonly seq: number;
  readonly limit: number;
  /** This number is the `seq` of the last message of the child that the host read. */
  readonly answers: number;
}

/** This interface is the broker of the host. Each time is on the clock of the host. */
export interface HostBroker {
  receive(frame: UpFrame, at: number): void;
  tick(at: number): readonly DownFrame[];
}

/** This interface is the broker of a child. Each time is on the clock of the child. */
export interface ChildBroker {
  receive(frame: DownFrame, at: number): void;
  /** This function gives the messages of one tick. `used` and `want` are the state of the jobs. */
  tick(at: number, used: number, want: number): readonly UpFrame[];
  /** This function gives the limit that the child enforces at this time. */
  limit(): number;
  /** This function gives the memory for the starts of jobs. It is less than the limit during a shrink. */
  room(): number;
}

/** This record is a pair of brokers under test. An adapter of a real daemon is one of these. */
export interface ShareBrokers {
  host(topology: SharesTopology): HostBroker;
  child(topology: SharesTopology, child: ShareChild): ChildBroker;
}

/** This value is the format of a trace. */
export const SHARES_TRACE_FORMAT = "harness-shares/1";

/** This type is one line of a trace. Each time is in ms, on one clock. */
export type ShareEvent =
  | { readonly at: number; readonly ev: "limit"; readonly child: string; readonly limit: number }
  /** The host sent the frame at `sent`, and the child got it at `at`. */
  | { readonly at: number; readonly ev: "word"; readonly child: string; readonly sent: number; readonly limit: number }
  | { readonly at: number; readonly ev: "start"; readonly child: string; readonly job: number; readonly memory: number; readonly slot?: number }
  | { readonly at: number; readonly ev: "end"; readonly child: string; readonly job: number };

/** This record is the trace of one run. */
export interface SharesTrace {
  readonly format: typeof SHARES_TRACE_FORMAT;
  readonly plan: FaultPlan;
  readonly events: readonly ShareEvent[];
  /** These counts are the messages that each child sent and that the host sent to it, in the order of the children. */
  readonly frames: ReadonlyArray<Readonly<Record<Direction, number>>>;
  /** These numbers are the jobs that did not start before the end of the run. */
  readonly waiting: readonly number[];
}

/** These names are the checks of the lab. */
export const SHARE_CHECKS = ["sum", "silence", "slot"] as const;
export type ShareCheck = (typeof SHARE_CHECKS)[number];

/** This record is one break of a check. */
export interface ShareFinding {
  readonly check: ShareCheck;
  readonly at: number;
  readonly child: string;
  readonly why: string;
}

/**
 * This function gives each break of the three checks in a trace.
 *
 * - `sum`: the sum of the limits is not more than the memory of the host, at each time.
 * - `silence`: the limit of a child does not grow with an old word of the host. The age counts from
 *   the send time of the newest word that the child has, and `silence` is its limit.
 * - `slot`: no VM starts in a slot that the pool gave back. A slot comes back to the pool with a word
 *   that the host sent after that time, and whose limit has the slot in it.
 */
export const sharesFindings = (topology: SharesTopology, events: readonly ShareEvent[]): readonly ShareFinding[] => {
  const findings: ShareFinding[] = [];
  const limits = new Map(topology.children.map((child) => [child.name, child.floor]));
  const slots = new Map(topology.children.flatMap((child) => (child.slot === undefined ? [] : [[child.name, child.slot] as const])));
  const newest = new Map<string, number>();
  // the time at which each slot of a pool went back to the host
  const back = new Map<string, Map<number, number>>(topology.children.map((child) => [child.name, new Map()]));
  for (const event of events) {
    const { at, child } = event;
    const slot = slots.get(child);
    const gone = back.get(child);
    const before = limits.get(child);
    if (gone === undefined || before === undefined) throw new RangeError(`the topology has no child ${child}`);
    switch (event.ev) {
      case "limit": {
        limits.set(child, event.limit);
        if (event.limit > before) {
          const word = newest.get(child);
          if (word === undefined || at - word > topology.silence) {
            const age = word === undefined ? "with no word of the host" : `${at - word} ms after the last word of the host`;
            findings.push({ check: "silence", at, child, why: `the limit grows from ${before} to ${event.limit} MiB ${age}` });
          }
          const sum = [...limits.values()].reduce((total, limit) => total + limit, 0);
          if (sum > topology.memory) findings.push({ check: "sum", at, child, why: `the limits are ${sum} MiB, and the host has ${topology.memory} MiB` });
        }
        if (slot !== undefined) for (let index = Math.floor(event.limit / slot); index < Math.floor(before / slot); index += 1) gone.set(index, at);
        break;
      }
      case "word":
        newest.set(child, Math.max(newest.get(child) ?? -Infinity, event.sent));
        if (slot !== undefined) for (const [index, given] of gone) if (event.sent > given && (index + 1) * slot <= event.limit) gone.delete(index);
        break;
      case "start": {
        const given = event.slot === undefined ? undefined : gone.get(event.slot);
        if (given !== undefined) findings.push({ check: "slot", at, child, why: `a VM starts in slot ${event.slot}, which the pool gave back at ${given} ms` });
        break;
      }
      case "end":
        break;
    }
  }
  return findings;
};

/** These kinds of a fault have a meaning for one message. A cut or a split has a meaning only for a stream. */
export const MESSAGE_FAULTS = ["drop", "duplicate", "delay", "reorder"] as const;

/**
 * This function gives a channel: the arrival times of each message under a plan. No arrival is a lost
 * message, and two arrivals are a doubled one. It throws for a fault that has no meaning for a message.
 */
export const messageChannel = (plan: FaultPlan, latency: number): ((connection: number, direction: Direction, frame: number, at: number) => readonly number[]) => {
  const problems = checkFaultPlan(plan);
  if (problems.length > 0) throw new RangeError(`the fault plan has problems: ${problems.join("; ")}`);
  if (plan.windows !== undefined) throw new RangeError("the lab of the shares takes no fault of a window");
  for (const fault of plan.faults) {
    if (!MESSAGE_FAULTS.some((kind) => kind === fault.kind)) throw new RangeError(`the fault ${fault.kind} has no meaning for a message`);
    if (!("frame" in fault.at)) throw new RangeError(`a fault of a message has its point in frames, not ${JSON.stringify(fault.at)}`);
  }
  // the time at which the first frame of a fault with a duration went out
  const since = new Map<Fault, number>();
  return (connection, direction, frame, at) => {
    let arrivals: readonly number[] = [at + latency];
    for (const fault of faultsOf(plan, connection)) {
      const first = "frame" in fault.at ? fault.at.frame : Infinity;
      if (fault.direction !== direction || frame < first) continue;
      if (frame === first) since.set(fault, at);
      const start = since.get(fault) ?? at;
      if (fault.kind === "drop" && frame < first + fault.count) arrivals = [];
      if (fault.kind === "duplicate" && frame === first) arrivals = arrivals.flatMap((time) => Array.from({ length: fault.copies + 1 }, (_, copy) => time + copy * latency));
      if (fault.kind === "delay" && (frame === first || at < start + fault.forMs)) arrivals = arrivals.map((time) => time + fault.ms);
      if (fault.kind === "reorder" && frame < first + fault.count) arrivals = arrivals.map((time) => Math.max(time, start + fault.holdMs + latency) + first + fault.count - 1 - frame);
    }
    return arrivals;
  };
};

/** This record is the inputs of one run. */
export interface SharesRun {
  readonly topology: SharesTopology;
  readonly jobs: readonly ShareJob[];
  readonly plan: FaultPlan;
  /** This time is the end of the run, in ms. */
  readonly end: number;
}

/** This record is a job that a child operates. */
interface Running {
  readonly job: number;
  readonly memory: number;
  readonly ends: number;
  readonly slot?: number;
}

/** This function gives the memory that a child must keep. A pool keeps each slot up to its highest one in use. */
const usedOf = (child: ShareChild, running: readonly Running[]): number =>
  child.slot === undefined
    ? running.reduce((total, each) => total + each.memory, 0)
    : running.reduce((top, each) => Math.max(top, ((each.slot ?? 0) + 1) * child.slot!), 0);

/**
 * This function does one run of the lab on a virtual clock, and gives its trace. The children tick one
 * after the other, and the host ticks in the middle between two ticks of the first child.
 */
export const sharesTrace = (brokers: ShareBrokers, { topology, jobs, plan, end }: SharesRun): SharesTrace => {
  const events: ShareEvent[] = [];
  const channel = messageChannel(plan, topology.latency);
  const host = brokers.host(topology);
  const frames = topology.children.map(() => ({ up: 0, down: 0 }));
  const children = topology.children.map((facts) => ({
    facts,
    broker: brokers.child(topology, facts),
    waiting: [...jobs.keys()].filter((job) => jobs[job]!.child === facts.name).sort((a, b) => jobs[a]!.at - jobs[b]!.at),
    running: [] as Running[],
    limit: facts.floor,
  }));
  type Step = { readonly at: number; readonly run: (at: number) => void };
  const steps: Step[] = [];
  /** This function puts a step in the queue, behind each step of the same time. */
  const plant = (at: number, run: Step["run"]): void => {
    let low = 0;
    for (let high = steps.length; low < high; ) {
      const middle = (low + high) >> 1;
      if (steps[middle]!.at <= at) low = middle + 1;
      else high = middle;
    }
    steps.splice(low, 0, { at, run });
  };

  /** This function ends and starts the jobs of a child, and writes a change of its limit. */
  const settle = (child: (typeof children)[number], at: number): void => {
    const { facts, broker } = child;
    const limit = broker.limit();
    if (limit !== child.limit) events.push({ at, ev: "limit", child: facts.name, limit });
    child.limit = limit;
    for (const job of [...child.waiting]) {
      const { memory, ms, at: planned } = jobs[job]!;
      if (planned > at) break;
      let slot: number | undefined;
      if (facts.slot === undefined) {
        if (usedOf(facts, child.running) + memory > broker.room()) break;
      } else {
        slot = 0;
        while (child.running.some((each) => each.slot === slot)) slot += 1;
        if ((slot + 1) * facts.slot > broker.room()) break;
      }
      child.waiting.shift();
      child.running.push({ job, memory, ends: at + ms, ...(slot === undefined ? {} : { slot }) });
      events.push({ at, ev: "start", child: facts.name, job, memory, ...(slot === undefined ? {} : { slot }) });
    }
  };

  const childTick = (index: number) => (at: number): void => {
    const child = children[index]!;
    const { facts, broker } = child;
    for (const each of child.running.filter((one) => one.ends <= at)) events.push({ at, ev: "end", child: facts.name, job: each.job });
    child.running = child.running.filter((one) => one.ends > at);
    settle(child, at);
    const used = usedOf(facts, child.running);
    const wanted = child.waiting.filter((job) => jobs[job]!.at <= at).reduce((total, job) => total + (facts.slot ?? jobs[job]!.memory), 0);
    for (const frame of broker.tick(at, used, Math.min(facts.most, used + wanted))) {
      for (const arrival of channel(index, "up", frames[index]!.up++, at)) plant(arrival, (time) => host.receive(frame, time));
    }
    settle(child, at);
    plant(at + topology.tick, childTick(index));
  };
  const hostTick = (at: number): void => {
    for (const frame of host.tick(at)) {
      const index = topology.children.findIndex((child) => child.name === frame.child);
      if (index === -1) throw new RangeError(`the topology has no child ${frame.child}`);
      for (const arrival of channel(index, "down", frames[index]!.down++, at)) {
        plant(arrival, (time) => {
          events.push({ at: time, ev: "word", child: frame.child, sent: at, limit: frame.limit });
          children[index]!.broker.receive(frame, time);
          settle(children[index]!, time);
        });
      }
    }
    plant(at + topology.tick, hostTick);
  };
  for (const index of children.keys()) plant(index, childTick(index));
  plant(topology.tick / 2, hostTick);
  for (let step = steps.shift(); step !== undefined && step.at <= end; step = steps.shift()) step.run(step.at);
  return { format: SHARES_TRACE_FORMAT, plan, events, frames, waiting: children.flatMap((child) => child.waiting) };
};

/** These names are the rules of the reference brokers. A test breaks one rule at a time. */
export const SHARE_RULES = ["silence", "fence", "answer", "booking", "reclaim"] as const;
export type ShareRule = (typeof SHARE_RULES)[number];

/**
 * This function divides the memory between the children. Each child gets its floor. The rest goes to
 * the children that want more, in equal parts, and no child gets more than it wants.
 */
export const fairShares = (memory: number, children: ReadonlyArray<{ readonly floor: number; readonly want: number }>): readonly number[] => {
  const shares = children.map((child) => child.floor);
  let rest = memory - shares.reduce((total, share) => total + share, 0);
  let open = [...children.keys()].filter((index) => children[index]!.want > shares[index]!);
  while (rest >= 1 && open.length > 0) {
    const part = Math.max(1, Math.floor(rest / open.length));
    for (const index of open) {
      const more = Math.min(part, children[index]!.want - shares[index]!, rest);
      shares[index]! += more;
      rest -= more;
    }
    open = open.filter((index) => children[index]!.want > shares[index]!);
  }
  return shares;
};

/**
 * This function gives the reference brokers. Their rules are:
 *
 * - `silence`: a child with no word of the host keeps its last grant. It gives memory back, and it does
 *   not grow.
 * - `fence`: a child applies no grant that is older than the last grant that it applied.
 * - `answer`: a child grows only on a grant that answers a report of its last `silence` ms. The child
 *   reads the age on its own clock, thus the two clocks do not need the same time.
 * - `booking`: the host books the largest limit that a child can have. That is its last reported limit,
 *   or a larger grant that the child can still apply. Memory is free only after `shrink-done`.
 * - `reclaim`: the host does not take back the memory of a child that is in silence.
 *
 * `broken` names the rules that the brokers do not follow. A lab that passes such a pair measures nothing.
 */
export const referenceBrokers = (broken: readonly ShareRule[] = []): ShareBrokers => {
  const keeps = (rule: ShareRule): boolean => !broken.includes(rule);
  return {
    host: (topology) => {
      const books = topology.children.map((child) => ({
        child,
        seen: undefined as UpFrame | undefined,
        heard: 0,
        /** These grants are the ones that the child can still apply, and the last one. */
        grants: [{ seq: 0, limit: child.floor }],
      }));
      type Book = (typeof books)[number];
      const limitOf = (book: Book): number => book.seen?.limit ?? book.child.floor;
      const lastOf = (book: Book) => book.grants.at(-1)!;
      const bookedOf = (book: Book, at: number): number => {
        if (!keeps("reclaim") && at - book.heard > topology.silence) return 0;
        if (!keeps("booking")) return lastOf(book).limit;
        const applied = book.seen?.applied ?? 0;
        return Math.max(limitOf(book), ...book.grants.filter((grant) => grant.seq > applied).map((grant) => grant.limit));
      };
      return {
        receive: (frame, at) => {
          const book = books.find((each) => each.child.name === frame.child);
          if (book === undefined || (book.seen !== undefined && frame.seq <= book.seen.seq)) return;
          book.seen = frame;
          book.heard = at;
          book.grants = book.grants.filter((grant) => grant.seq >= frame.applied || grant === lastOf(book));
        },
        tick: (at) => {
          const shares = fairShares(topology.memory, books.map((book) => ({ floor: book.child.floor, want: book.seen?.want ?? 0 })));
          let free = topology.memory - books.reduce((total, book) => total + bookedOf(book, at), 0);
          for (const [index, book] of books.entries()) {
            const share = shares[index]!;
            const last = lastOf(book).limit;
            const booked = bookedOf(book, at);
            // a grant above the booked memory needs free memory, and a grant below it frees nothing yet
            const limit = share <= booked ? share : booked + Math.min(share - booked, Math.max(0, free));
            if (limit === last) continue;
            book.grants.push({ seq: lastOf(book).seq + 1, limit });
            free -= Math.max(0, limit - booked);
          }
          return books.flatMap((book): DownFrame[] => {
            if (book.seen === undefined) return [];
            const { seq, limit } = lastOf(book);
            const kind = limit > limitOf(book) ? "grow" : limit < limitOf(book) ? "shrink" : "keep";
            return [{ kind, child: book.child.name, seq, limit, answers: book.seen.seq }];
          });
        },
      };
    },
    child: (topology, facts) => {
      let limit = facts.floor;
      let target = facts.floor;
      let applied = 0;
      let seq = 0;
      let used = 0;
      let shrank = false;
      /** This time is the send time of the newest report that the host answered. */
      let word = 0;
      const sent = new Map<number, number>();
      const shrink = (): void => {
        if (target >= limit || used > target) return;
        limit = target;
        shrank = true;
      };
      return {
        limit: () => limit,
        room: () => Math.min(limit, target),
        receive: (frame, at) => {
          const asked = sent.get(frame.answers);
          if (asked !== undefined) word = Math.max(word, asked);
          if (keeps("fence") && frame.seq <= applied) return;
          if (frame.limit > limit && keeps("answer") && (asked === undefined || at - asked > topology.silence)) return;
          applied = frame.seq;
          target = frame.limit;
          limit = Math.max(limit, target);
          shrink();
        },
        tick: (at, now, want) => {
          used = now;
          for (const [old, time] of sent) if (at - time > topology.silence) sent.delete(old);
          if (!keeps("silence") && at - word > topology.silence) target = limit = facts.most;
          shrink();
          seq += 1;
          sent.set(seq, at);
          const kind = seq === 1 ? "attach" : shrank ? "shrink-done" : "report";
          shrank = false;
          return [{ kind, child: facts.name, seq, applied, limit, used, want }];
        },
      };
    },
  };
};

/** This topology is the lab of SYS-169: a host of 16 GiB, the daemons of two VMs, and a pool of slots of 2 GiB. */
export const SHARES_TOPOLOGY: SharesTopology = {
  host: "host",
  memory: 16_384,
  children: [
    { name: "vm-a", kind: "daemon", floor: 2_048, most: 12_288 },
    { name: "vm-b", kind: "daemon", floor: 2_048, most: 12_288 },
    { name: "pool", kind: "pool", floor: 2_048, most: 12_288, slot: 2_048 },
  ],
  tick: 1_000,
  silence: 3_000,
  latency: 20,
};

/** This time is the end of a run of `SHARES_JOBS`, in ms. The jobs need 60 s, and the rest is for a plan with a silence. */
export const SHARES_END = 120_000;

/** This function gives `count` jobs of one child that come at the same time. */
const burst = (child: string, at: number, count: number, memory: number, ms: number): readonly ShareJob[] => Array.from({ length: count }, () => ({ child, at, memory, ms }));

/** These jobs move the memory from child to child: each burst needs memory that another child has. */
export const SHARES_JOBS: readonly ShareJob[] = [
  ...burst("vm-a", 2_000, 10, 1_024, 6_000),
  ...burst("pool", 6_000, 6, 2_048, 5_000),
  ...burst("vm-b", 14_000, 10, 1_024, 6_000),
  ...burst("vm-a", 22_000, 6, 1_536, 5_000),
  ...burst("pool", 28_000, 5, 2_048, 6_000),
  ...burst("vm-b", 34_000, 8, 1_024, 5_000),
  ...burst("vm-a", 40_000, 10, 1_024, 4_000),
  ...burst("pool", 46_000, 6, 2_048, 4_000),
];

/** This plan has no fault. */
export const NO_FAULTS: FaultPlan = faultPlanOf([]);

/** These settings are the sizes of the faults of a sweep. */
export interface SharesSweepOptions {
  /** This time is the delay of a late message. The default is more than the silence limit. */
  readonly late?: number;
  /** This count is the messages that a long silence loses, one after the other. */
  readonly lost?: number;
  /** This count is the plans with more than one fault for each link, from a seed. */
  readonly drawn?: number;
  readonly seed?: string;
}

/**
 * This function gives the fault plans of a sweep. The first plans lose, double and delay each message
 * of a run with no fault, one message in each plan. Then come a long silence from each message, and
 * plans of `faultPlan` with several faults on each link.
 */
export const sharesPlans = (frames: SharesTrace["frames"], options: SharesSweepOptions = {}): readonly FaultPlan[] => {
  const { late = 5_500, lost = 10, drawn = 200, seed = "shares" } = options;
  const plans: FaultPlan[] = [];
  for (const [connection, counts] of frames.entries()) {
    for (const direction of ["up", "down"] as const) {
      for (let frame = 0; frame < counts[direction]; frame += 1) {
        const point = { connection, direction, at: { frame } };
        plans.push(
          faultPlanOf([{ ...point, kind: "drop", count: 1 }]),
          faultPlanOf([{ ...point, kind: "duplicate", copies: 1 }]),
          faultPlanOf([{ ...point, kind: "delay", ms: late, forMs: 1 }]),
          faultPlanOf([{ ...point, kind: "drop", count: lost }]),
        );
      }
    }
  }
  const spec: FaultSpec = {
    connections: frames.length,
    perConnection: 12,
    kinds: { drop: 3, duplicate: 1, delay: 3, reorder: 1 },
    within: { frame: Math.max(...frames.map((counts) => Math.min(counts.up, counts.down))) },
    ranges: { dropCount: [1, lost], delayMs: [100, 2 * late], delayForMs: [1, 3_000], reorderHoldMs: [100, late] },
  };
  for (let index = 0; index < drawn; index += 1) plans.push(faultPlan(spec, `${seed}/${index}`));
  return plans;
};

/** This record is the answer of a sweep. */
export interface SharesSweep {
  /** This count is the runs, with the run that has no fault. */
  readonly runs: number;
  /** These counts are the runs with a break of each check. */
  readonly broken: Readonly<Record<ShareCheck, number>>;
  /** This count is the runs in which a job did not start before the end. */
  readonly stuck: number;
  /** This record is the first run with a break: its plan and its findings. */
  readonly first: { readonly plan: FaultPlan; readonly findings: readonly ShareFinding[] } | null;
}

/** This function operates the brokers against each plan of a sweep, and counts the runs that break a check. */
export const sweepShares = (brokers: ShareBrokers, run: Omit<SharesRun, "plan">, options: SharesSweepOptions = {}): SharesSweep => {
  const quiet = sharesTrace(brokers, { ...run, plan: NO_FAULTS });
  const plans = [NO_FAULTS, ...sharesPlans(quiet.frames, options)];
  const broken: Record<ShareCheck, number> = { sum: 0, silence: 0, slot: 0 };
  let stuck = 0;
  let first: SharesSweep["first"] = null;
  for (const plan of plans) {
    const trace = plan === NO_FAULTS ? quiet : sharesTrace(brokers, { ...run, plan });
    const findings = sharesFindings(run.topology, trace.events);
    for (const check of SHARE_CHECKS) if (findings.some((finding) => finding.check === check)) broken[check] += 1;
    if (trace.waiting.length > 0) stuck += 1;
    if (findings.length > 0) first ??= { plan, findings };
  }
  return { runs: plans.length, broken, stuck, first };
};
