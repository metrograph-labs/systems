// The change of the voters of a group while they operate. The laws of the group stay on random cuts, losses, restarts and
// changes: one leader in each term, and an event that counts stays at its place in the log of each process.

import { replay, type Transition } from "@mark1russell7/algebra/replay";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AUTHORITY_VOTER_MACHINE } from "./authority.ts";
import { netOf } from "./elected-fixture.ts";
import { seeded } from "./fakes.ts";
import type { Voter, VoterDisk, VoterEntry, VoterRecord } from "./voter.ts";
import { memoryDisk, openVoter } from "./voter.ts";

const HOSTS = ["a", "b", "c", "d", "e"] as const;
type Host = (typeof HOSTS)[number];

/** The event of a change is the text `=` and the names. Each other text is a usual event. */
const changeOf = (voters: readonly string[]): string => `=${voters.join("")}`;
const votersOf = (event: string): readonly string[] | undefined => (event.startsWith("=") ? [...event.slice(1)] : undefined);

/** Five processes on one fake clock. The first voters are `a`, `b` and `c`, and the others join. */
const groupOf = (seed = "changes", first: readonly Host[] = ["a", "b", "c"]) => {
  const net = netOf();
  const records: VoterRecord[] = [];
  const transitions: Transition[] = [];
  const disks = new Map<string, VoterDisk<string>>(HOSTS.map((host) => [host, memoryDisk<string>()]));
  const voters = new Map<string, Voter<string>>();
  let opens = 0;
  const open = (host: Host): Voter<string> => {
    opens += 1;
    const id = opens;
    const voter = openVoter<string>({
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
    /** This function moves the clock until one process leads and a majority has an event of its term. */
    leader: async (): Promise<Voter<string>> => {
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
    /** This function teaches a process and proposes the change, and waits until a majority has it. */
    change: async (voter: Voter<string>, voters_: readonly string[]): Promise<void> => {
      const fresh = voters_.find((name) => !voter.voters().includes(name));
      if (fresh !== undefined) {
        const taught = voter.teach(fresh, 2_000);
        await net.clock.advance(500);
        expect(await taught).toBe(true);
      }
      const place = voter.propose(changeOf(voters_));
      expect(place).toBeDefined();
      await until(() => voter.commit() >= place!.index);
    },
  };
};

describe("a change of the voters", () => {
  it("replaces a lost voter with a new process, and the group then survives the loss of another one", async () => {
    const group = groupOf();
    const leader = await group.leader();
    const lost = ["a", "b", "c"].find((name) => name !== leader.process)!;
    group.stop(lost);
    await group.change(leader, ["a", "b", "c", "d"]);
    await group.change(leader, ["a", "b", "c", "d"].filter((name) => name !== lost));
    // the old leader goes too. With the first voters, one of three is no majority
    group.stop(leader.process);
    const next = await group.leader();
    expect(next.process).not.toBe(leader.process);
    const [one, two] = ["a", "b", "c", "d"].filter((name) => name !== lost && name !== leader.process) as [string, string];
    await group.until(() => group.of(one).commit() === group.of(two).commit());
    expect(group.of(one).entries()).toEqual(group.of(two).entries());
    expect(next.voters()).toEqual(["a", "b", "c", "d"].filter((name) => name !== lost));
    expect(replay(AUTHORITY_VOTER_MACHINE, group.transitions)).toEqual([]);
  });

  it("counts only the voters for a majority: two of three voters and two others are not enough for four", async () => {
    const group = groupOf();
    const leader = await group.leader();
    await group.change(leader, ["a", "b", "c", "d"]);
    // two of four voters stop. The process `e` gets the log, and it is no voter
    const others = ["a", "b", "c", "d"].filter((name) => name !== leader.process);
    const taught = leader.teach("e", 1_000);
    await group.net.clock.advance(200);
    expect(await taught).toBe(true);
    for (const name of others.slice(0, 2)) group.stop(name);
    const place = leader.propose("two of four")!;
    await group.net.clock.advance(1_000);
    expect(leader.commit()).toBeLessThan(place.index);
    expect(leader.leads()).toBe(false);
    expect(group.leaders()).toEqual([]);
  });

  it("stops a leader that removes itself, and another voter leads", async () => {
    const group = groupOf();
    const leader = await group.leader();
    const rest = ["a", "b", "c"].filter((name) => name !== leader.process);
    await group.change(leader, rest);
    expect(leader.role()).toBe("follower");
    const next = await group.leader();
    expect(rest).toContain(next.process);
    await group.net.clock.advance(5_000);
    // a process that is no voter starts no election
    expect(leader.role()).toBe("follower");
    expect(group.leaders()).toEqual([next.process]);
    expect(group.transitions.filter((each) => each.on === "leave")).toHaveLength(1);
    expect(replay(AUTHORITY_VOTER_MACHINE, group.transitions)).toEqual([]);
  });

  it("starts no election at a process that joins, and gives no change to a voter that does not lead", async () => {
    const group = groupOf();
    const leader = await group.leader();
    await group.net.clock.advance(5_000);
    expect(group.records.filter((record) => record.kind === "role" && ["d", "e"].includes(record.process))).toEqual([]);
    const other = group.of(["a", "b", "c"].find((name) => name !== leader.process)!);
    expect(other.votersProblem(["a", "b", "c", "d"])).toBe("not-leader");
    expect(await other.teach("d", 10)).toBe(false);
    expect(await leader.teach(leader.process, 10)).toBe(false);
  });

  it("refuses a change of two processes, a process with no log, and a second change before the end of the first", async () => {
    const group = groupOf();
    const leader = await group.leader();
    expect(leader.votersProblem(["a", "b", "c", "d", "e"])).toBe("not-one");
    expect(leader.votersProblem(["a", "b", "c"])).toBe("not-one");
    expect(leader.votersProblem(["a", "b", "c", "c"])).toBe("not-one");
    expect(leader.votersProblem(["a", "b", "c", "d"])).toBe("behind");
    expect(leader.propose("=abcd")).toBeUndefined();
    const taught = leader.teach("d", 1_000);
    await group.net.clock.advance(200);
    expect(await taught).toBe(true);
    expect(leader.votersProblem(["a", "b", "c", "d"])).toBeUndefined();
    expect(leader.propose("=abcd")).toBeDefined();
    expect(leader.votersProblem(["a", "b", "c"])).toBe("open-change");
    expect(leader.propose("=abc")).toBeUndefined();
  });

  it("changes no voter before a majority has an event of the term of the leader", async () => {
    const group = groupOf();
    await group.until(() => group.leaders().length === 1);
    const leader = group.of(group.leaders()[0]!);
    expect(leader.votersProblem(["a", "b"])).toBe("no-kept-event");
    leader.propose("one");
    await group.net.clock.advance(100);
    expect(leader.votersProblem(["a", "b"])).toBeUndefined();
  });

  it("goes back to the earlier voters when another leader replaces the change", async () => {
    const group = groupOf();
    const old = await group.leader();
    const taught = old.teach("d", 1_000);
    await group.net.clock.advance(200);
    expect(await taught).toBe(true);
    group.net.apart.add(old.process);
    expect(old.propose("=abcd")).toBeDefined();
    expect(old.voters()).toEqual(["a", "b", "c", "d"]);
    await group.until(() => !old.leads());
    await group.leader();
    group.net.apart.clear();
    await group.net.clock.advance(2_000);
    expect(old.voters()).toEqual(["a", "b", "c"]);
    expect(group.of("d").voters()).toEqual(["a", "b", "c"]);
  });

  it("gives a removed voter its removal, and then no more messages", async () => {
    const group = groupOf();
    const leader = await group.leader();
    await group.change(leader, ["a", "b", "c", "d"]);
    await group.change(leader, ["a", "b", "c"]);
    const place = leader.commit();
    await group.net.clock.advance(1_000);
    expect(group.of("d").commit()).toBe(place);
    expect(group.of("d").voters()).toEqual(["a", "b", "c"]);
    const later = leader.propose("later")!;
    await group.net.clock.advance(200);
    expect(leader.commit()).toBe(later.index);
    expect(group.of("d").head()).toBe(place);
  });

  it("lets a process that leaves win the election that decides its removal", async () => {
    const group = groupOf();
    const leader = await group.leader();
    await group.change(leader, ["a", "b", "c", "d"]);
    // only the leader and `d` have the removal of `d`, and then the leader stops for ever. No other log is as new as the log of `d`
    group.net.link = (_, to) => (to === "d" || to === leader.process ? 5 : null);
    const place = leader.propose("=abc")!;
    await group.net.clock.advance(20);
    expect(group.of("d").head()).toBe(place.index);
    expect(leader.commit()).toBeLessThan(place.index);
    group.stop(leader.process);
    group.net.link = () => 5;
    await group.until(() => group.of("d").leads());
    group.of("d").propose("removal");
    await group.until(() => group.of("d").role() === "follower" && group.of("d").commit() > place.index);
    const next = await group.leader();
    expect(["a", "b", "c"]).toContain(next.process);
    expect(next.entries(place.index - 1, place.index).map(({ event }) => event)).toEqual(["=abc"]);
  });

  it("reads the voters from the disk after a restart", async () => {
    const group = groupOf();
    const leader = await group.leader();
    await group.change(leader, ["a", "b", "c", "d"]);
    await group.net.clock.advance(200);
    group.restart("d");
    expect(group.of("d").voters()).toEqual(["a", "b", "c", "d"]);
  });
});

/** One step of a random run: an act, the process of the act, and the time to the next step. */
const stepArb = fc.record({
  act: fc.constantFrom("propose" as const, "propose" as const, "change" as const, "change" as const, "teach" as const, "cut" as const, "heal" as const, "restart" as const, "lose" as const, "steady" as const),
  who: fc.constantFrom(...HOSTS),
  ms: fc.integer({ min: 1, max: 900 }),
});

describe("the laws of a group that changes", () => {
  it("has one leader in each term, and an event that counts stays at its place", { timeout: 120_000 }, async () => {
    const seen = { kept: 0, changes: 0, terms: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 10, maxLength: 60 }), fc.integer(), async (steps, seed) => {
        const group = groupOf(String(seed));
        const { net, of } = group;
        const kept: VoterEntry<string>[] = [];
        let count = 0;
        const check = (): void => {
          for (const host of HOSTS)
            for (const [at, entry] of of(host).entries(0, of(host).commit()).entries()) {
              if (at === kept.length) kept.push(entry);
              expect(entry).toEqual(kept[at]);
            }
        };
        const run = async (ms: number): Promise<void> => {
          for (let left = ms; left > 0; left -= 50) {
            await net.clock.advance(Math.min(50, left));
            check();
          }
        };
        for (const { act, who, ms } of steps) {
          if (act === "propose") for (const host of HOSTS) of(host).propose(`${host}${(count += 1)}`);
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
        const voters = leader.voters();
        expect(voters).toContain(leader.process);
        for (const name of voters) expect(of(name).commit()).toBe(leader.commit());
        const wins = group.records.flatMap((record) => (record.kind === "role" && record.to === "leader" ? [record.term] : []));
        expect(new Set(wins).size).toBe(wins.length);
        seen.kept += kept.length;
        seen.changes += kept.filter(({ event }) => votersOf(event) !== undefined).length;
        seen.terms += wins.length;
      }),
      { numRuns: 400, seed: 171 },
    );
    // the runs have many changes and elections, thus the laws are not empty
    expect(seen.changes).toBeGreaterThan(200);
    expect(seen.terms).toBeGreaterThan(800);
  });
});
