import type { AuthorityEvent, EpochReason, Lease } from "@mark1russell7/service/authority";
import { memoryLog, openAuthority } from "@mark1russell7/service/authority";
import { fakeClock } from "@mark1russell7/automata/clock";
import { NO_FAULTS, messageChannel } from "@mark1russell7/harness/shares";
import type { Direction, FaultPlan } from "@mark1russell7/rigor-chaos";
import { faultPlan } from "@mark1russell7/rigor-chaos";

/**
 * The lab of a link cut and a promote (SYS-170). Two hosts share a queue of jobs, and each job gets one VM. The
 * arbiter of the two is `dedicated`: one host is the primary, and the other is the standby. The lab cuts the link
 * between them, stops the primary and promotes the standby. Then the link and the old primary come back.
 *
 * Each host has a copy of the log of the arbiter. A claim is the record of the one owner of a job id. The rules are:
 *
 * - `claim`: a host starts the VM of a job only after a claim of the job.
 * - `ack`: a claim counts only when the standby has it. A host that a person promoted counts it alone, until the other host has its epoch.
 * - `fence`: a host refuses each write of an epoch that is older than its own.
 *
 * The epochs come from `openAuthority` of the service package. The lab is on a virtual clock, and the messages go
 * through a fault plan. `claimFindings` reads only the trace, thus a lab of real hosts can write the same trace.
 */

export const CLAIM_HOSTS = ["host-a", "host-b"] as const;
export type ClaimHost = (typeof CLAIM_HOSTS)[number];

/** These names are the rules of a dispatcher. A test breaks one rule at a time. */
export const CLAIM_RULES = ["claim", "ack", "fence"] as const;
export type ClaimRule = (typeof CLAIM_RULES)[number];

/** These names are the checks of the lab. */
export const CLAIM_CHECKS = ["owner", "fence", "linearizable"] as const;
export type ClaimCheck = (typeof CLAIM_CHECKS)[number];

/** These are the acts of the lab, each at a time in ms. An act of null does not occur. */
export interface ClaimActs {
  readonly cut: number;
  /** The primary stops with no warning. With null, it stays up, and the person promotes the standby all the same. */
  readonly stop: number | null;
  readonly promote: number | null;
  readonly heal: number;
  readonly wake: number | null;
}

/** This record is one job of the queue. The two hosts read the same queue. */
export interface ClaimJob {
  readonly job: number;
  readonly at: number;
}

/** This record is the inputs of one run. Each time is in ms. */
export interface ClaimRun {
  readonly jobs: readonly ClaimJob[];
  readonly acts: ClaimActs;
  readonly plan: FaultPlan;
  readonly end: number;
  readonly tick: number;
  readonly latency: number;
  /** This time is the start of a VM. The queue lists a job until its VM is ready. */
  readonly boot: number;
}

/** This value is the format of a trace. */
export const CLAIMS_TRACE_FORMAT = "cells-claims/1";

/** This type is one line of a trace. Each time is in ms, on one clock. */
export type ClaimEvent =
  | { readonly ev: "act"; readonly at: number; readonly act: keyof ClaimActs }
  | { readonly ev: "vm"; readonly at: number; readonly host: ClaimHost; readonly job: number }
  | { readonly ev: "epoch"; readonly at: number; readonly host: ClaimHost; readonly epoch: number; readonly reason: EpochReason }
  /** A host refused a write of `host` in `epoch`, or the arbiter refused its start. */
  | { readonly ev: "refused"; readonly at: number; readonly host: ClaimHost; readonly epoch: number; readonly why: string }
  /** The host asked at `call` that `want` gets the job, and it got the answer `owner` at `at`. */
  | { readonly ev: "claim"; readonly at: number; readonly call: number; readonly host: ClaimHost; readonly epoch: number; readonly job: number; readonly want: ClaimHost; readonly owner: ClaimHost }
  /** The host asked at `call`, and it got no answer before `at`. The claim can count or not. */
  | { readonly ev: "open"; readonly at: number; readonly call: number; readonly host: ClaimHost; readonly epoch: number; readonly job: number; readonly want: ClaimHost };

/** This record is one break of a check. */
export interface ClaimFinding {
  readonly check: ClaimCheck;
  readonly at: number;
  readonly why: string;
}

type EpochTaken = Extract<ClaimEvent, { readonly ev: "epoch" }>;

/** This function tells if an epoch wins over another one. With the same number, the promote of a person wins over a start. */
const outranks = (a: Pick<EpochTaken, "epoch" | "reason">, b: Pick<EpochTaken, "epoch" | "reason">): boolean =>
  a.epoch > b.epoch || (a.epoch === b.epoch && a.reason === "promote" && b.reason !== "promote");

/** This record is one claim of a history: a register that gets one value one time. A claim with no answer has no `owner`. */
export interface ClaimOp {
  readonly call: number;
  readonly at: number;
  readonly want: string;
  readonly owner?: string | undefined;
}

/**
 * This function tells why the claims of one job are not linearizable, or gives null. The register keeps its first value,
 * and each claim gives that value. Thus all the answers are equal, and a claim that asked for that value started before the first answer.
 */
export const claimsProblem = (ops: readonly ClaimOp[]): string | null => {
  const answered = ops.filter((op) => op.owner !== undefined);
  const owners = [...new Set(answered.map((op) => op.owner!))];
  if (owners.length > 1) return `the claims gave the owners ${owners.join(" and ")}`;
  const [owner] = owners;
  if (owner === undefined) return null;
  const first = Math.min(...answered.map((op) => op.at));
  return ops.some((op) => op.want === owner && op.call <= first) ? null : `no claim asked for the owner ${owner} before the first answer`;
};

/**
 * This function gives each break of the three checks in a trace.
 *
 * - `owner`: no job id has two VMs.
 * - `fence`: no job gets its owner from a claim that started after a newer epoch of the other host. A read of an owner
 *   that an earlier answer gave is permitted, because an owner does not change.
 * - `linearizable`: the claims of each job act as one register that gets one value one time.
 */
export const claimFindings = (events: readonly ClaimEvent[]): readonly ClaimFinding[] => {
  const findings: ClaimFinding[] = [];
  const vms = new Map<number, ClaimHost>();
  const taken: EpochTaken[] = [];
  const history = new Map<number, ClaimOp[]>();
  const last = new Map<number, number>();
  for (const event of events) {
    if (event.ev === "vm") {
      const before = vms.get(event.job);
      if (before !== undefined) findings.push({ check: "owner", at: event.at, why: `the job ${event.job} gets a VM on ${event.host}, and it has one on ${before}` });
      else vms.set(event.job, event.host);
    } else if (event.ev === "epoch") taken.push(event);
    else if (event.ev === "claim" || event.ev === "open") {
      history.set(event.job, [...(history.get(event.job) ?? []), event]);
      if (event.ev === "open") continue;
      const read = last.has(event.job);
      last.set(event.job, event.at);
      if (read) continue;
      const own = taken.findLast((each) => each.host === event.host && each.epoch === event.epoch) ?? { epoch: event.epoch, reason: "start" };
      const newer = taken.find((each) => each.host !== event.host && each.at < event.call && outranks(each, own));
      if (newer !== undefined) findings.push({ check: "fence", at: event.at, why: `${event.host} claims the job ${event.job} in the epoch ${event.epoch}, after ${newer.host} took the epoch ${newer.epoch}` });
    }
  }
  for (const [job, ops] of history) {
    const why = claimsProblem(ops);
    if (why !== null) findings.push({ check: "linearizable", at: last.get(job) ?? 0, why: `the job ${job}: ${why}` });
  }
  return findings;
};

/** This record is the trace of one run. */
export interface ClaimTrace {
  readonly format: typeof CLAIMS_TRACE_FORMAT;
  readonly acts: ClaimActs;
  readonly events: readonly ClaimEvent[];
  /** These are the messages that the hosts sent: `up` goes to the standby of the start, and `down` comes back. */
  readonly frames: Readonly<Record<Direction, number>>;
  /** These jobs have no VM at the end of the run. */
  readonly waiting: readonly number[];
}

/** This record is the copy of a host: the events of the arbiter, and the owner of each claimed job. */
interface Copy {
  readonly events: readonly AuthorityEvent[];
  readonly claims: ReadonlyMap<number, ClaimHost>;
}

/** This type is a message between the hosts. Each message has a full copy, thus the next message repairs a lost one. */
type Frame =
  /** The writer of an epoch sends its log and its claims, with the claims that wait for the standby. */
  | ({ readonly kind: "write"; readonly epoch: number } & Copy)
  | ({ readonly kind: "kept" | "refused"; readonly epoch: number } & Copy)
  /** A host that starts again asks for the copy of the other host first. */
  | { readonly kind: "hello" }
  | ({ readonly kind: "copy" } & Copy);

const TREE: Lease = {
  id: "group",
  size: { vms: 64 },
  holder: "group",
  arbiter: { kind: "dedicated", primary: CLAIM_HOSTS[0], standby: [CLAIM_HOSTS[1]], promote: "by-hand" },
  children: CLAIM_HOSTS.map((host) => ({ id: host, size: { vms: 32 }, holder: host, machine: host, children: [] })),
};

/** This function gives the newest epoch of a log, or the epoch 0. */
const newestOf = (events: readonly AuthorityEvent[]): { readonly epoch: number; readonly reason: EpochReason; readonly writer: string } =>
  events.findLast((event) => event.type === "epoch") ?? { epoch: 0, reason: "start", writer: "" };

/** This record is what a host needs from the lab. */
interface World {
  readonly now: () => number;
  readonly listed: () => readonly number[];
  readonly send: (from: ClaimHost, frame: Frame) => void;
  readonly boot: (host: ClaimHost, job: number) => void;
  readonly tell: (event: ClaimEvent) => void;
}

/** This function makes one host with its dispatcher. `broken` names the rules that it does not follow. */
const openHost = (self: ClaimHost, world: World, broken: readonly ClaimRule[]) => {
  const other = CLAIM_HOSTS.find((each) => each !== self)!;
  const keeps = (rule: ClaimRule): boolean => !broken.includes(rule);
  // the disk of the host: a stop does not change it
  let events: readonly AuthorityEvent[] = [];
  const claims = new Map<number, ClaimHost>();
  const started = new Set<number>();
  /** The host counts a claim with no standby: only after a promote, and until the other host has the epoch. */
  let alone = false;
  // the memory of the host: a stop removes it
  let up = true;
  let asking = false;
  const pending = new Map<number, { readonly call: number; readonly want: ClaimHost }>();
  const asked = new Set<number>();

  /** This function opens the arbiter on the log of the disk. */
  const openOn = (from: readonly AuthorityEvent[]) => {
    const log = memoryLog();
    for (const event of from) log.append(event);
    const wall = { now: world.now };
    return { log, authority: openAuthority({ tree: TREE, lease: "group", process: self, log, wall, clock: { now: world.now } }) };
  };
  let node = openOn(events);
  const save = (): void => {
    events = [...node.log.entries()].map((entry) => entry.event);
  };
  const copyOf = (): Copy => ({ events, claims: new Map(claims) });

  const boot = (job: number): void => {
    if (started.has(job)) return;
    started.add(job);
    world.boot(self, job);
  };
  const bootOwn = (): void => {
    for (const [job, owner] of claims) if (owner === self) boot(job);
  };
  const answer = (job: number, epoch: number, { call, want }: { readonly call: number; readonly want: ClaimHost }, owner: ClaimHost | undefined): void => {
    pending.delete(job);
    const op = { at: world.now(), call, host: self, epoch, job, want };
    world.tell(owner === undefined ? { ev: "open", ...op } : { ev: "claim", ...op, owner });
  };
  /** This function ends each claim that waits, with no answer: the other host can have it, and this host has no epoch to tell so. */
  const endPending = (): void => {
    const epoch = node.authority.epoch();
    if (epoch !== undefined) for (const [job, op] of [...pending]) answer(job, epoch, op, undefined);
  };
  /** This function takes the copy of the other host in place of the copy on the disk. The host is no writer after it. */
  const adopt = (copy: Copy): void => {
    endPending();
    events = copy.events;
    node = openOn(events);
    claims.clear();
    for (const [job, owner] of copy.claims) claims.set(job, owner);
    alone = false;
    asked.clear();
    bootOwn();
  };
  const take = (action: "start" | "promote"): void => {
    const result = node.authority[action]();
    if (result.ok) {
      save();
      world.tell({ ev: "epoch", at: world.now(), host: self, epoch: result.epoch, reason: result.reason });
    } else world.tell({ ev: "refused", at: world.now(), host: self, epoch: newestOf(events).epoch, why: result.refusal.kind });
  };

  return {
    self,
    start: () => take("start"),
    promote: () => {
      take("promote");
      alone = true;
    },
    stop: () => {
      endPending();
      asked.clear();
      up = false;
    },
    wake: () => {
      up = true;
      asking = true;
      node = openOn(events);
    },
    receive: (frame: Frame): void => {
      if (!up) return;
      const mine = node.authority.epoch();
      switch (frame.kind) {
        case "hello":
          world.send(self, { kind: "copy", ...copyOf() });
          return;
        case "copy":
          if (!asking) return;
          asking = false;
          adopt(frame);
          // the arbiter permits this start only when no person promoted the other host
          take("start");
          return;
        case "write": {
          const [theirs, own] = [newestOf(frame.events), newestOf(events)];
          const newer = outranks(theirs, own);
          if (!newer && theirs.writer !== own.writer && keeps("fence")) {
            world.tell({ ev: "refused", at: world.now(), host: other, epoch: frame.epoch, why: "stale-epoch" });
            world.send(self, { kind: "refused", epoch: frame.epoch, ...copyOf() });
            return;
          }
          // an older write of the same writer has fewer claims, thus the host adds and removes nothing
          if (newer) {
            asking = false;
            adopt({ events: frame.events, claims: new Map([...claims, ...frame.claims]) });
          } else for (const [job, owner] of frame.claims) if (!claims.has(job)) claims.set(job, owner);
          bootOwn();
          world.send(self, { kind: "kept", epoch: frame.epoch, ...copyOf() });
          return;
        }
        case "kept":
          if (mine !== frame.epoch) return;
          alone = false;
          for (const [job, op] of [...pending]) {
            const owner = frame.claims.get(job);
            if (owner === undefined) continue;
            claims.set(job, owner);
            answer(job, mine, op, owner);
          }
          bootOwn();
          return;
        case "refused":
          if (mine === frame.epoch) adopt(frame);
      }
    },
    tick: (): void => {
      if (!up) return;
      if (asking) {
        world.send(self, { kind: "hello" });
        return;
      }
      const epoch = node.authority.epoch();
      if (epoch === undefined) return;
      if (!keeps("claim")) {
        for (const job of world.listed()) boot(job);
        return;
      }
      for (const job of world.listed()) {
        if (asked.has(job)) continue;
        asked.add(job);
        const op = { call: world.now(), want: alone ? self : CLAIM_HOSTS[job % CLAIM_HOSTS.length]! };
        const owner = claims.get(job);
        if (owner !== undefined) answer(job, epoch, op, owner);
        else if (alone || !keeps("ack")) {
          claims.set(job, op.want);
          answer(job, epoch, op, op.want);
        } else pending.set(job, op);
      }
      bootOwn();
      world.send(self, { kind: "write", epoch, events, claims: new Map([...[...pending].map(([job, op]) => [job, op.want] as const), ...claims]) });
    },
    end: (): void => {
      if (up) endPending();
    },
  };
};

/** This function does one run of the lab on a virtual clock, and gives its trace. */
export const claimsTrace = (run: ClaimRun, broken: readonly ClaimRule[] = []): ClaimTrace => {
  const events: ClaimEvent[] = [];
  const clock = fakeClock();
  const channel = messageChannel(run.plan, run.latency);
  const frames = { up: 0, down: 0 };
  const ready = new Map<number, number>();
  const isCut = (): boolean => clock.now() >= run.acts.cut && clock.now() < run.acts.heal;
  const world: World = {
    now: clock.now,
    listed: () => run.jobs.filter(({ job, at }) => at <= clock.now() && clock.now() < (ready.get(job) ?? Infinity)).map(({ job }) => job),
    send: (from, frame) => {
      const direction = from === CLAIM_HOSTS[0] ? "up" : "down";
      const arrivals = channel(0, direction, frames[direction]++, clock.now());
      if (isCut()) return;
      const to = hosts.find((host) => host.self !== from)!;
      // a cut also loses each message that is on the link
      for (const at of arrivals) clock.after(at - clock.now(), () => (isCut() ? undefined : to.receive(frame)));
    },
    boot: (host, job) => {
      events.push({ ev: "vm", at: clock.now(), host, job });
      if (!ready.has(job)) ready.set(job, clock.now() + run.boot);
    },
    tell: (event) => events.push(event),
  };
  const [first, second] = CLAIM_HOSTS.map((host) => openHost(host, world, broken)) as [ReturnType<typeof openHost>, ReturnType<typeof openHost>];
  const hosts = [first, second];
  const does: Readonly<Record<keyof ClaimActs, () => void>> = { cut: () => undefined, stop: first.stop, promote: second.promote, heal: () => undefined, wake: first.wake };
  for (const act of ["cut", "stop", "promote", "heal", "wake"] as const) {
    const at = run.acts[act];
    if (at === null) continue;
    clock.after(at, () => {
      events.push({ ev: "act", at, act });
      does[act]();
    });
  }
  first.start();
  for (const [index, host] of hosts.entries()) {
    const tick = (): void => {
      host.tick();
      clock.after(run.tick, tick);
    };
    // the two hosts do not tick at the same time
    clock.after(index * (run.tick / 2), tick);
  }
  clock.tick(run.end);
  for (const host of hosts) host.end();
  return { format: CLAIMS_TRACE_FORMAT, acts: run.acts, events, frames, waiting: run.jobs.map(({ job }) => job).filter((job) => !ready.has(job)) };
};

/** These inputs are a run with no act of the lab: a job each second, for one minute. */
export const CLAIMS_RUN: Omit<ClaimRun, "acts" | "plan"> = {
  jobs: Array.from({ length: 60 }, (_, job) => ({ job, at: job * 1_000 })),
  end: 120_000,
  tick: 1_000,
  latency: 20,
  boot: 15_000,
};

/** This act is the base of the sweep: the cut, then the stop, then the promote, then the two come back. */
export const CLAIMS_ACTS: ClaimActs = { cut: 20_000, stop: 21_000, promote: 25_000, heal: 40_000, wake: 45_000 };

/**
 * This function gives the acts of a sweep. The cut comes at eight points of a tick, with a primary that stops and with one
 * that stays up. The promote comes early and late, and the link comes back before it and after it. Some runs have no promote.
 */
export const claimActs = (): readonly ClaimActs[] =>
  Array.from({ length: 8 }, (_, index) => 20_000 + index * 130).flatMap((cut) =>
    [0, 700, null].flatMap((stop) =>
      [500, 6_000, null].flatMap((promote) =>
        [2_000, 20_000].map((heal) => {
          const stopped = stop === null ? null : cut + stop;
          return {
            cut,
            stop: stopped,
            promote: promote === null ? null : (stopped ?? cut) + promote,
            heal: cut + heal,
            wake: stopped === null ? null : Math.max(cut + heal, stopped) + 3_000,
          };
        }),
      ),
    ),
  );

/** This record is the answer of a sweep. */
export interface ClaimSweep {
  readonly runs: number;
  /** These counts are the runs with a break of each check. */
  readonly broken: Readonly<Record<ClaimCheck, number>>;
  /** This count is the runs in which a host refused an old primary. A sweep with none does not test the fence. */
  readonly refused: number;
  /** This count is the runs in which a job got no VM before the end. */
  readonly stuck: number;
  readonly first: { readonly acts: ClaimActs; readonly plan: FaultPlan; readonly findings: readonly ClaimFinding[] } | null;
}

/** This function operates the lab with each set of acts, one time with no other fault and `drawn` times with faults of the messages. */
export const sweepClaims = (broken: readonly ClaimRule[] = [], options: { readonly drawn?: number; readonly seed?: string } = {}): ClaimSweep => {
  const { drawn = 4, seed = "claims" } = options;
  const counts: Record<ClaimCheck, number> = { owner: 0, fence: 0, linearizable: 0 };
  let [runs, refused, stuck] = [0, 0, 0];
  let first: ClaimSweep["first"] = null;
  for (const [index, acts] of claimActs().entries()) {
    const plans = Array.from({ length: drawn }, (_, draw) =>
      faultPlan(
        {
          connections: 1,
          perConnection: 12,
          kinds: { drop: 3, duplicate: 1, delay: 3, reorder: 1 },
          within: { frame: CLAIMS_RUN.end / CLAIMS_RUN.tick },
          ranges: { dropCount: [1, 6], delayMs: [100, 9_000], delayForMs: [1, 3_000], reorderHoldMs: [100, 5_000] },
        },
        `${seed}/${index}/${draw}`,
      ),
    );
    for (const plan of [NO_FAULTS, ...plans]) {
      const { events, waiting } = claimsTrace({ ...CLAIMS_RUN, acts, plan }, broken);
      const findings = claimFindings(events);
      runs += 1;
      for (const check of CLAIM_CHECKS) if (findings.some((finding) => finding.check === check)) counts[check] += 1;
      if (events.some((event) => event.ev === "refused")) refused += 1;
      if (waiting.length > 0) stuck += 1;
      if (findings.length > 0) first ??= { acts, plan, findings };
    }
  }
  return { runs, broken: counts, refused, stuck, first };
};
