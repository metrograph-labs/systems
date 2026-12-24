// A group of voters on one fake clock, for the tests of the entry `/elected`. Each message goes over a link that a test can
// cut, and a restart of a voter keeps only its disk.

import type { SyncFakeClock } from "@mark1russell7/algebra/clock";
import { fakeClock } from "@mark1russell7/algebra/clock";
import type { Transition } from "@mark1russell7/algebra/replay";
import { seedOf } from "@mark1russell7/rigor-generators";
import { seeded } from "./fakes.ts";
import type { Voter, VoterDisk, VoterFrame, VoterOptions, VoterRecord } from "./voter.ts";
import { memoryDisk, openVoter } from "./voter.ts";

export const NAMES = ["a", "b", "c"] as const;
export type Name = (typeof NAMES)[number];

/** This class of a link: the latency of a message in milliseconds, or null when the link loses it. */
export type Link = (from: string, to: string) => number | null;

export interface Net {
  readonly clock: SyncFakeClock;
  /** These names are apart from the others. */
  readonly apart: Set<string>;
  link: Link;
  /** This function gives the `send` of a process. `to` finds the receiver at the arrival. */
  send<E>(from: string, to: (name: string) => { receive(frame: VoterFrame<E>): void } | undefined): (name: string, frame: VoterFrame<E>) => void;
}

/** This function makes a network with a latency of 5 ms. */
export const netOf = (): Net => {
  const clock = fakeClock();
  const apart = new Set<string>();
  const isCut = (from: string, to: string): boolean => apart.has(from) !== apart.has(to);
  const net: Net = {
    clock,
    apart,
    link: () => 5,
    send: (from, to) => (name, frame) => {
      const latency = isCut(from, name) ? null : net.link(from, name);
      if (latency === null) return;
      const copy = JSON.parse(JSON.stringify(frame)) as typeof frame;
      clock.after(latency, () => (isCut(from, name) ? undefined : to(name)?.receive(copy)));
    },
  };
  return net;
};

export interface Group {
  readonly net: Net;
  readonly disks: Readonly<Record<Name, VoterDisk<string>>>;
  readonly voters: Record<Name, Voter<string>>;
  readonly transitions: Transition[];
  readonly records: VoterRecord[];
  leaders(): Name[];
  /** This function stops a voter, and opens it again on its disk. */
  restart(name: Name): void;
}

/** This function opens and starts three voters of texts. `disks` gives the disk of a voter at its first start and at each restart. */
export const groupOf = (options: { readonly seed?: string; readonly seeds?: Readonly<Partial<Record<Name, readonly string[]>>>; readonly own?: Partial<VoterOptions<string>>; readonly disks?: (name: Name, first: boolean) => VoterDisk<string> } = {}): Group => {
  const net = netOf();
  const transitions: Transition[] = [];
  const records: VoterRecord[] = [];
  const disks = Object.fromEntries(NAMES.map((name) => [name, options.disks?.(name, true) ?? memoryDisk(options.seeds?.[name] ?? [])])) as Record<Name, VoterDisk<string>>;
  let opens = 0;
  const open = (name: Name): Voter<string> => {
    opens += 1;
    const voter = openVoter<string>({
      group: "g",
      process: name,
      voters: NAMES,
      disk: disks[name],
      clock: net.clock,
      random: seeded(seedOf(`${options.seed ?? "group"}/${name}/${opens}`)),
      send: net.send(name, (to) => voters[to as Name]),
      record: (record) => records.push(record),
      onTransition: (each) => transitions.push({ ...each, instance: `${each.instance}/${opens}` }),
      ...options.own,
    });
    voter.start();
    return voter;
  };
  const voters = {} as Record<Name, Voter<string>>;
  for (const name of NAMES) voters[name] = open(name);
  return {
    net,
    disks,
    voters,
    transitions,
    records,
    leaders: () => NAMES.filter((name) => voters[name].leads()),
    restart: (name) => {
      voters[name].stop();
      disks[name] = options.disks?.(name, false) ?? disks[name];
      voters[name] = open(name);
    },
  };
};
