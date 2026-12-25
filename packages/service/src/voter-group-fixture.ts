// Five processes of a group on one fake clock, for the tests of the changes and of the snapshots of the voters. A random run has
// cuts, losses, restarts and changes of the voters.

import type { Transition } from "@mark1russell7/algebra/replay";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { expect } from "vitest";
import { type Net, netOf } from "./elected-fixture.ts";
import { seeded } from "./fakes.ts";
import type { Voter, VoterDisk, VoterOptions, VoterRecord } from "./voter.ts";
import { memoryDisk, openVoter } from "./voter.ts";

/** The names of the five processes. */
export const HOSTS: readonly ["a", "b", "c", "d", "e"] = ["a", "b", "c", "d", "e"];
export type Host = (typeof HOSTS)[number];

/** The event of a change is the text `=` and the names. Each other text is a usual event. */
export const changeOf = (voters: readonly string[]): string => `=${voters.join("")}`;
export const votersOf = (event: string): readonly string[] | undefined => (event.startsWith("=") ? [...event.slice(1)] : undefined);

/** A group of five processes, and the functions that a test operates it with. */
export interface VoterGroup {
  readonly net: Net;
  readonly records: VoterRecord[];
  readonly transitions: readonly Transition[];
  readonly of: (host: string) => Voter<string>;
  readonly leaders: () => Host[];
  readonly until: (done: () => boolean, ms?: number) => Promise<void>;
  /** This function moves the clock until one process leads and a majority has an event of its term. */
  readonly leader: () => Promise<Voter<string>>;
  readonly stop: (host: string) => void;
  readonly restart: (host: Host) => void;
  /** This function teaches a process and proposes the change, and waits until a majority has it. */
  readonly change: (voter: Voter<string>, voters: readonly string[]) => Promise<void>;
}

/**
 * Five processes on one fake clock. The first voters are `a`, `b` and `c`, and the others join. `own` gives more options of one
 * process at each open.
 */
export const groupOf = (seed = "changes", first: readonly Host[] = ["a", "b", "c"], own?: (host: Host, voter: () => Voter<string>) => Partial<VoterOptions<string>>): VoterGroup => {
  const net = netOf();
  const records: VoterRecord[] = [];
  const transitions: Transition[] = [];
  const disks = new Map<string, VoterDisk<string>>(HOSTS.map((host) => [host, memoryDisk<string>()]));
  const voters = new Map<string, Voter<string>>();
  let opens = 0;
  const open = (host: Host): Voter<string> => {
    opens += 1;
    const id = opens;
    const voter: Voter<string> = openVoter<string>({
      group: "g",
      process: host,
      voters: first,
      votersOf,
      disk: disks.get(host)!,
      clock: net.clock,
      heartbeat: 50,
      patience: 300,
      random: seeded(seedOf(`${seed}/${host}/${id}`)),
      send: net.send(host, (to) => voters.get(to)),
      record: (record) => records.push(record),
      onTransition: (each) => transitions.push({ ...each, instance: `${each.instance}/${id}` }),
      ...own?.(host, () => voter),
    });
    voters.set(host, voter);
    voter.start();
    return voter;
  };
  for (const host of HOSTS) open(host);
  const of = (host: string): Voter<string> => voters.get(host)!;
  const leaders = (): Host[] => HOSTS.filter((host) => of(host).leads());
  const until = async (done: () => boolean, ms = 10_000): Promise<void> => {
    for (let left = ms; left > 0 && !done(); left -= 10) await net.clock.advance(10);
    expect(done()).toBe(true);
  };
  return {
    net,
    records,
    transitions,
    of,
    leaders,
    until,
    leader: async () => {
      await until(() => leaders().length === 1);
      const voter = of(leaders()[0]!);
      const place = voter.propose(`lead ${voter.term()}`)!;
      await until(() => voter.commit() >= place.index);
      return voter;
    },
    stop: (host: string) => of(host).stop(),
    restart: (host: Host) => {
      of(host).stop();
      open(host);
    },
    change: async (voter, next) => {
      const fresh = next.find((name) => !voter.voters().includes(name));
      if (fresh !== undefined) {
        const taught = voter.teach(fresh, 2_000);
        await net.clock.advance(500);
        expect(await taught).toBe(true);
      }
      const place = voter.propose(changeOf(next));
      expect(place).toBeDefined();
      await until(() => voter.commit() >= place!.index);
    },
  };
};

/** One step of a random run: an act, the process of the act, and the time to the next step. */
export interface VoterStep {
  readonly act: "propose" | "change" | "teach" | "cut" | "heal" | "restart" | "lose" | "steady";
  readonly who: Host;
  readonly ms: number;
}

export const stepArb: fc.Arbitrary<VoterStep> = fc.record({
  act: fc.constantFrom<VoterStep["act"][]>("propose", "propose", "change", "change", "teach", "cut", "heal", "restart", "lose", "steady"),
  who: fc.constantFrom(...HOSTS),
  ms: fc.integer({ min: 1, max: 900 }),
});

/**
 * This function does the steps of a random run on a group, and calls `check` each 50 ms. `burst` is the count of the events of
 * one proposal. The function then heals the network, and gives the voter that leads the group.
 */
export const playSteps = async (group: VoterGroup, steps: readonly VoterStep[], check: () => void, burst = 1): Promise<Voter<string>> => {
  const { net, of } = group;
  let count = 0;
  const run = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0; left -= 50) {
      await net.clock.advance(Math.min(50, left));
      check();
    }
  };
  for (const { act, who, ms } of steps) {
    if (act === "propose") for (let each = 0; each < burst; each += 1) for (const host of HOSTS) of(host).propose(`${host}${(count += 1)}`);
    else if (act === "teach") for (const host of HOSTS) void of(host).teach(who, 500);
    else if (act === "change")
      for (const host of HOSTS) {
        const now = of(host).voters();
        const next = now.includes(who) ? now.filter((name) => name !== who) : [...now, who];
        if (next.length >= 2) of(host).propose(changeOf(next));
      }
    else if (act === "cut") net.apart.add(who);
    else if (act === "heal") net.apart.clear();
    else if (act === "restart") group.restart(who);
    else if (act === "lose") net.link = () => ((count += 1) % 3 === 0 ? null : 1 + ((count * 37) % 120));
    else net.link = () => 5;
    await run(ms);
  }
  net.apart.clear();
  net.link = () => 5;
  await run(4_000);
  // the group operates again: one voter leads, and a new event counts on each voter
  let leader = await group.leader();
  // a process that left can win one more time to decide its removal, and then another voter leads
  while (!leader.voters().includes(leader.process)) leader = await group.leader();
  await run(500);
  return leader;
};
