// The laws of the arbiter of a lease, on random trees of depth 1 to 8 and random scripts of starts, restarts,
// promotes and grants by the processes of each arbiter, also by old processes that a newer epoch fenced:
// 1. At each lease, the children fit in it: in the record, and in the granted size after each grant that the log keeps.
// 2. Each epoch has one writer: each grant of an epoch is by the process that took the epoch.
// 3. The epoch never goes down: in the log of each arbiter, and at each holder of a child lease.

import { replay, type Transition } from "@mark1russell7/automata/replay";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Authority, AuthorityEvent, GrantFrame, Lease } from "./authority.ts";
import { AUTHORITY_MACHINES, arbiterOf, domainOf, grantInbox, leaseProblems, memoryLog, openAuthority, processesOf, totalOf, walkLeases } from "./authority.ts";

/** The runs of each law. A deeper run sets AUTHORITY_LAW_RUNS. */
const RUNS = Number(process.env["AUTHORITY_LAW_RUNS"] ?? 150);
const TOP = 1_000_000_000_000;

/** The shape of a random tree. The first child carries the depth, and the other children are shallow. */
interface Shape {
  readonly weight: number;
  readonly machine: boolean;
  readonly arbiter: "default" | "local" | "dedicated";
  readonly children: readonly Shape[];
}

const node = (children: fc.Arbitrary<readonly Shape[]>): fc.Arbitrary<Shape> =>
  fc.record({
    weight: fc.integer({ min: 1, max: 10 }),
    machine: fc.boolean(),
    arbiter: fc.constantFrom("default" as const, "default" as const, "local" as const, "dedicated" as const),
    children,
  });

/** A shape with exactly `levels` levels on its first path. */
const shapeOf = (levels: number): fc.Arbitrary<Shape> => {
  if (levels <= 1) return node(fc.constant([]));
  const shallow = shapeOf(Math.min(levels - 1, 2));
  return node(fc.tuple(shapeOf(levels - 1), fc.array(shallow, { maxLength: 2 })).map(([first, rest]) => [first, ...rest]));
};

/** A random tree: its count of levels from 1 to 8, and the tree. */
const treeArb: fc.Arbitrary<{ readonly levels: number; readonly tree: Lease }> = fc
  .integer({ min: 1, max: 8 })
  .chain((levels) => shapeOf(levels).map((shape) => ({ levels, tree: build(shape) })));

/** This function makes a tree of leases from a shape. Each child gets a share of its parent, thus the children fit. */
const build = (shape: Shape): Lease => {
  let count = 0;
  const make = (at: Shape, size: number): Lease => {
    const id = `L${count++}`;
    const weights = at.children.reduce((sum, child) => sum + child.weight, 0) + 1;
    const children = at.children.map((child) => make(child, Math.floor((size * child.weight) / weights)));
    const machine = at.machine ? `m-${id}` : undefined;
    const arbiter =
      at.arbiter === "local"
        ? { kind: "local" as const, at: machine ?? `p-${id}` }
        : at.arbiter === "dedicated"
          ? { kind: "dedicated" as const, primary: `p-${id}`, standby: [`s-${id}`], promote: "by-hand" as const }
          : undefined;
    return { id, size: { memory: size }, holder: `h-${id}`, children, ...(machine === undefined ? {} : { machine }), ...(arbiter === undefined ? {} : { arbiter }) };
  };
  return make(shape, TOP);
};

/** One step of a script. The numbers pick an arbiter, a handle, a lease of its domain, a child and a share of the lease. */
interface Step {
  readonly op: "open" | "start" | "promote" | "grant";
  readonly arbiter: number;
  readonly who: number;
  readonly split: number;
  readonly child: number;
  readonly share: number;
}

const stepArb: fc.Arbitrary<Step> = fc.record({
  op: fc.constantFrom("open" as const, "start" as const, "promote" as const, "grant" as const, "grant" as const, "grant" as const),
  // a few arbiters get most steps, thus each gets restarts, promotes and late writes
  arbiter: fc.nat({ max: 3 }),
  who: fc.nat(),
  split: fc.nat(),
  child: fc.nat(),
  share: fc.integer({ min: 0, max: 70 }),
});

/** A script of 0 to 80 steps. */
const scripts: fc.Arbitrary<Step[]> = fc.array(stepArb, { maxLength: 80, size: "max" });

/** The result of a script on a tree: the log, the frames of the kept grants and the transitions of the processes. */
interface Played {
  readonly events: readonly { readonly seq: number; readonly event: AuthorityEvent }[];
  readonly frames: readonly GrantFrame[];
  readonly transitions: readonly Transition[];
  /** This value counts the refused shrinks: a size below the grants inside the child. */
  readonly shrinks: number;
}

/** This function plays a script on a tree, with one shared log for each arbiter, as one file of a database. */
const play = (tree: Lease, steps: readonly Step[]): Played => {
  const log = memoryLog();
  const transitions: Transition[] = [];
  const frames: GrantFrame[] = [];
  const arbiters = walkLeases(tree).filter((each) => arbiterOf(each.lease, each.parent).kind !== "inline");
  const handles = new Map<string, Authority[]>();
  let opens = 0;
  let shrinks = 0;
  const placed = new Map(walkLeases(tree).map((each) => [each.lease.id, each]));
  for (const step of steps) {
    const { lease, parent } = arbiters[step.arbiter % arbiters.length]!;
    // the processes of the arbiter, and one process on a machine that is not a member
    const members = [...processesOf(arbiterOf(lease, parent)), "elsewhere"];
    const mine = handles.get(lease.id) ?? [];
    handles.set(lease.id, mine);
    if (step.op === "open" || mine.length === 0) {
      mine.push(openHandle(lease.id, members[step.who % members.length]!));
      if (step.op === "open") continue;
    }
    const handle = mine[step.who % mine.length]!;
    if (step.op === "start") handle.start();
    else if (step.op === "promote") handle.promote();
    else {
      const domain = domainOf(tree, lease.id).filter((each) => each.children.length > 0);
      if (domain.length === 0) continue;
      const split = domain[step.split % domain.length]!;
      const child = split.children[step.child % split.children.length]!;
      // an inline lease has no room before its grant. In half of the steps, the process first grants each lease on the path to it
      if (step.child % 2 === 0) {
        const path: Lease[] = [];
        for (let at = split; at.id !== lease.id; at = placed.get(at.id)!.parent!) path.unshift(at);
        const grants = handle.state().grants;
        for (const each of path) {
          const parent = placed.get(each.id)!.parent!;
          if (grants.get(parent.id)?.has(each.id) === true) continue;
          const opened = handle.grant(parent.id, each.id, each.size);
          if (opened.ok) frames.push(opened.frame);
        }
      }
      const granted = handle.grant(split.id, child.id, { memory: Math.floor(((split.size["memory"] ?? 0) * step.share) / 100) });
      if (granted.ok) frames.push(granted.frame);
      else if (granted.refusal.kind === "no-fit" && granted.refusal.split === child.id) shrinks += 1;
    }
  }
  return { events: [...log.entries()], frames, transitions, shrinks };

  function openHandle(lease: string, process: string): Authority {
    const instance = String((opens += 1));
    return openAuthority({ tree, lease, process, log, instance, onTransition: (each) => transitions.push(each) });
  }
};

describe("law 1: at each lease, the children fit in it", () => {
  it("a tree whose children take shares of their parents has no problem, at each depth from 1 to 8", () => {
    fc.assert(
      fc.property(treeArb, ({ levels, tree }) => {
        const all = walkLeases(tree);
        expect(Math.max(...all.map((each) => each.depth)) + 1).toBe(levels);
        expect(leaseProblems(tree)).toEqual([]);
      }),
      { numRuns: RUNS, seed: seedOf("authority-law-1-fit") },
    );
  });

  it("a child that grows past the room of its parent gives one finding, at that parent", () => {
    const grown = treeArb
      .filter(({ tree }) => tree.children.length > 0)
      .chain(({ tree }) => {
        const parents = walkLeases(tree).filter((each) => each.lease.children.length > 0);
        return fc.tuple(fc.constant(tree), fc.integer({ min: 0, max: parents.length - 1 }), fc.nat());
      });
    fc.assert(
      fc.property(grown, ([tree, pick, which]) => {
        const parent = walkLeases(tree).filter((each) => each.lease.children.length > 0)[pick]!.lease;
        const child = parent.children[which % parent.children.length]!;
        const used = totalOf(parent.children.map((each) => each.size))["memory"] ?? 0;
        const room = (parent.size["memory"] ?? 0) - used;
        // the child grows by one more than the room of its parent, thus the children of the parent do not fit
        const swap = (lease: Lease): Lease =>
          lease.id === child.id ? { ...lease, size: { memory: (lease.size["memory"] ?? 0) + room + 1 } } : { ...lease, children: lease.children.map(swap) };
        const findings = leaseProblems(swap(tree));
        expect(findings.map((each) => [each.lease, each.rule])).toEqual([[parent.id, "fits"]]);
      }),
      { numRuns: RUNS, seed: seedOf("authority-law-1-grow") },
    );
  });

  it("each split that the log keeps fits in its lease, after each grant", () => {
    fc.assert(
      fc.property(treeArb, scripts, ({ tree }, script) => {
        const { events } = play(tree, script);
        const placed = new Map(walkLeases(tree).map((each) => [each.lease.id, each]));
        const granted = new Map<string, number>();
        const inside = (id: string): number => placed.get(id)!.lease.children.reduce((sum, child) => sum + (granted.get(child.id) ?? 0), 0);
        for (const { event } of events) {
          if (event.type !== "grant") continue;
          granted.set(event.child, event.size["memory"] ?? 0);
          // the grant changes the split above the child and the room of the child
          for (const id of [event.split, event.child]) {
            const { lease, parent } = placed.get(id)!;
            const size = lease.size["memory"] ?? 0;
            // an inline lease with no grant has no room. An arbiter with no grant in the log uses the size in the tree
            const none = arbiterOf(lease, parent).kind === "inline" ? 0 : size;
            expect(inside(id), `${id} after ${event.id}`).toBeLessThanOrEqual(Math.min(size, granted.get(id) ?? none));
          }
        }
      }),
      { numRuns: RUNS, seed: seedOf("authority-law-1-log") },
    );
  });
});

describe("law 2: each epoch has one writer", () => {
  it("each grant is by the process that took its epoch, and the processes replay against their machine", () => {
    fc.assert(
      fc.property(treeArb, scripts, ({ tree }, script) => {
        const { events, transitions } = play(tree, script);
        const writers = new Map<string, string>();
        for (const { event } of events) {
          const key = `${event.lease} ${event.epoch}`;
          if (event.type === "epoch") {
            expect(writers.has(key), `two writers took ${key}`).toBe(false);
            writers.set(key, event.writer);
          } else expect(event.writer, `a grant of ${key}`).toBe(writers.get(key));
        }
        expect(replay(AUTHORITY_MACHINES.writer, transitions, { machine: AUTHORITY_MACHINES.writer.id })).toEqual([]);
        expect(replay(AUTHORITY_MACHINES.box, transitions, { machine: AUTHORITY_MACHINES.box.id })).toEqual([]);
      }),
      { numRuns: RUNS, seed: seedOf("authority-law-2-writer") },
    );
  });
});

describe("law 3: the epoch never goes down", () => {
  it("in the log of each arbiter, each epoch is the next epoch, and each grant is in the newest epoch", () => {
    fc.assert(
      fc.property(treeArb, scripts, ({ tree }, script) => {
        const { events } = play(tree, script);
        const newest = new Map<string, number>();
        for (const { event } of events) {
          const before = newest.get(event.lease) ?? 0;
          if (event.type === "epoch") {
            expect(event.epoch).toBe(before + 1);
            newest.set(event.lease, event.epoch);
          } else expect(event.epoch).toBe(before);
        }
      }),
      { numRuns: RUNS, seed: seedOf("authority-law-3-log") },
    );
  });

  it("at each holder, for each order of the frames, the kept epoch never goes down and the newest frame wins", () => {
    const played = fc
      .tuple(treeArb, scripts)
      .map(([{ tree }, script]) => play(tree, script).frames)
      .chain((frames) => fc.tuple(fc.constant(frames), fc.shuffledSubarray([...frames], { minLength: frames.length, maxLength: frames.length })));
    fc.assert(
      fc.property(played, ([frames, order]) => {
        const transitions: Transition[] = [];
        const inboxes = new Map<string, ReturnType<typeof grantInbox>>();
        const kept = new Map<string, number>();
        for (const frame of order) {
          const inbox = inboxes.get(frame.child) ?? grantInbox(frame.child, (each) => transitions.push(each));
          inboxes.set(frame.child, inbox);
          inbox.offer(frame);
          const epoch = inbox.current()!.epoch;
          expect(epoch).toBeGreaterThanOrEqual(kept.get(frame.child) ?? 0);
          kept.set(frame.child, epoch);
        }
        for (const [child, inbox] of inboxes) {
          const newest = frames.filter((each) => each.child === child).reduce((a, b) => (b.epoch > a.epoch || (b.epoch === a.epoch && b.seq > a.seq) ? b : a));
          expect(inbox.current()).toEqual(newest);
        }
        expect(replay(AUTHORITY_MACHINES.holder, transitions)).toEqual([]);
      }),
      { numRuns: RUNS, seed: seedOf("authority-law-3-holder") },
    );
  });
});

describe("the scripts of the laws are not vacuous", () => {
  it("reach each depth, promotes, restarts, refused late writes, refused shrinks and grants of inline leases", () => {
    const samples = fc.sample(fc.tuple(treeArb, scripts), { numRuns: RUNS, seed: seedOf("authority-law-1-log") });
    const seen = { levels: new Set<number>(), promote: 0, restart: 0, elected: 0, stale: 0, inline: 0, grants: 0, shrinks: 0 };
    for (const [{ levels, tree }, script] of samples) {
      seen.levels.add(levels);
      const { events, transitions, shrinks } = play(tree, script);
      seen.shrinks += shrinks;
      for (const { event } of events) {
        if (event.type === "epoch" && event.reason !== "start") seen[event.reason] += 1;
        if (event.type === "grant") {
          seen.grants += 1;
          if (event.split !== event.lease) seen.inline += 1;
        }
      }
      seen.stale += transitions.filter((each) => each.on === "fence").length;
    }
    expect([...seen.levels].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const key of ["promote", "restart", "stale", "inline", "grants", "shrinks"] as const) expect(seen[key], key).toBeGreaterThan(10);
  });
});
