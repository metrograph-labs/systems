// The snapshots of the log of a voter. The laws of the group stay while each voter removes its old events: an event that counts
// stays at its place, and the events of a snapshot give the same state as all the events before it.

import { replay } from "@mark1russell7/algebra/replay";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AUTHORITY_VOTER_MACHINE } from "./authority.ts";
import type { PlacedEntry, Voter, VoterDisk, VoterEntry, VoterOptions } from "./voter.ts";
import { memoryDisk, openVoter } from "./voter.ts";
import { groupOf, HOSTS, playSteps, stepArb, votersOf } from "./voter-group-fixture.ts";

/** The state of a log of texts: the last event of each first letter. */
const stateOf = (events: Iterable<string>): Record<string, string> => Object.fromEntries([...events].map((event) => [event.slice(0, 1), event]));
/** This rule keeps the last event of each first letter, at its place. */
const keep = (entries: readonly PlacedEntry<string>[]): readonly PlacedEntry<string>[] => entries.filter((entry, at) => !entries.slice(at + 1).some((later) => later.event[0] === entry.event[0]));
const eventsOf = (entries: readonly VoterEntry<string>[]): string[] => entries.map(({ event }) => event);

/** A group whose voters compact their logs, and the proposals of `count` events that a majority has. */
const compacting = (after: number, own?: (host: string) => Partial<VoterOptions<string>>) => {
  const group = groupOf("snapshots", ["a", "b", "c"], (host) => ({ compact: { after, keep }, ...own?.(host) }));
  const fill = async (leader: Voter<string>, count: number, letter = "x"): Promise<void> => {
    for (let at = 0; at < count; at += 1) {
      const place = leader.propose(`${letter}${at}`)!;
      await group.until(() => leader.commit() >= place.index);
    }
  };
  return { ...group, fill };
};

describe("the snapshot of a voter", () => {
  it("keeps the log short, and the events that still have an effect at their places", async () => {
    const group = compacting(10);
    const leader = await group.leader();
    await group.fill(leader, 95);
    await group.net.clock.advance(200);
    for (const host of ["a", "b", "c"]) {
      const voter = group.of(host);
      expect(voter.head()).toBe(96);
      expect(voter.base()).toBeGreaterThanOrEqual(76);
      expect(voter.entries()).toHaveLength(96 - voter.base());
      const { entries, index, term } = voter.snapshot()!;
      // the event of the leader is the first one, and the last `x` is at the index
      expect(entries).toEqual([
        { place: 1, term, event: `lead ${term}` },
        { place: index, term, event: `x${index - 2}` },
      ]);
    }
    expect(() => leader.entries(0)).toThrow(RangeError);
    expect(replay(AUTHORITY_VOTER_MACHINE, group.transitions)).toEqual([]);
  });

  it("gives the usual entries to a voter that is behind by less than the count, and else one snapshot", async () => {
    const group = compacting(20);
    const leader = await group.leader();
    const [slow] = ["a", "b", "c"].filter((name) => name !== leader.process) as [string];
    group.net.apart.add(slow);
    await group.fill(leader, 15);
    group.net.apart.clear();
    await group.until(() => group.of(slow).commit() === leader.commit());
    expect(group.records.filter((record) => record.kind === "snapshot")).toEqual([]);

    group.net.apart.add(slow);
    await group.fill(leader, 100);
    expect(leader.base()).toBeGreaterThan(group.of(slow).head());
    group.records.splice(0);
    group.net.apart.clear();
    await group.until(() => group.of(slow).commit() === leader.commit());
    const ways = group.records.flatMap((record) => (record.kind === "snapshot" ? [`${record.process === slow ? "slow" : "leader"} ${record.way}`] : []));
    expect(ways).toEqual(["leader sent", "slow installed"]);
    expect(group.of(slow).entries()).toEqual(leader.entries(group.of(slow).base()));
    expect(leader.leads()).toBe(true);
  });

  it("sends the snapshot to a lost voter one time in the patience, and still tells it that it leads", async () => {
    const group = compacting(5);
    const leader = await group.leader();
    const lost = ["a", "b", "c"].find((name) => name !== leader.process)!;
    group.net.apart.add(lost);
    await group.fill(leader, 40);
    group.records.splice(0);
    const before = group.records.length;
    await group.net.clock.advance(3_000);
    const count = group.records.slice(before).filter((record) => record.kind === "snapshot" && record.way === "sent").length;
    // the heartbeat is 50 ms and the patience is 300 ms: ten copies in 3 s, not sixty
    expect(count).toBeGreaterThanOrEqual(9);
    expect(count).toBeLessThanOrEqual(11);
    expect(leader.leads()).toBe(true);
  });

  it("lets a new process join a group with a snapshot, and the group then survives the loss of its leader", async () => {
    const group = compacting(5);
    const leader = await group.leader();
    await group.fill(leader, 60);
    await group.change(leader, ["a", "b", "c", "d"]);
    expect(group.of("d").base()).toBeGreaterThan(0);
    // the change of the voters goes into a snapshot too, and the voters stay
    await group.fill(leader, 30);
    expect(leader.snapshot()!.voters).toEqual(["a", "b", "c", "d"]);
    await group.net.clock.advance(200);
    const gone = ["a", "b", "c"].find((name) => name !== leader.process)!;
    await group.change(leader, ["a", "b", "c", "d"].filter((name) => name !== gone));
    group.stop(gone);
    group.stop(leader.process);
    const next = await group.leader();
    expect(next.voters()).toHaveLength(3);
    const all = [...next.snapshot()!.entries, ...next.entries()];
    expect(stateOf(eventsOf(all))).toMatchObject({ x: "x29" });
  });

  it("opens again on its disk with the snapshot, the voters and the seed of the group", async () => {
    const group = compacting(5);
    const leader = await group.leader();
    await group.change(leader, ["a", "b", "c", "d"]);
    await group.fill(leader, 40);
    await group.net.clock.advance(200);
    const was = { base: leader.base(), snapshot: leader.snapshot(), entries: leader.entries() };
    group.restart(leader.process as "a");
    const again = group.of(leader.process);
    expect({ base: again.base(), snapshot: again.snapshot(), entries: again.entries() }).toEqual(was);
    // the events of the snapshot count from the start, and no other event does
    expect([again.commit(), again.voters()]).toEqual([was.base, ["a", "b", "c", "d"]]);
    await group.leader();
    expect(group.records.filter((record) => record.kind === "dropped")).toEqual([]);
  });

  it("keeps the log and tries again later when the disk throws an error", async () => {
    let full = true;
    const disks = new Map<string, VoterDisk<string>>();
    const group = compacting(5, (host) => {
      const disk = disks.get(host) ?? memoryDisk<string>();
      disks.set(host, disk);
      return {
        disk: {
          ...disk,
          compact: (snapshot, rest) => {
            if (full) throw new Error("the disk is full");
            disk.compact!(snapshot, rest);
          },
        },
      };
    });
    const leader = await group.leader();
    await group.fill(leader, 30);
    const failed = () => group.records.filter((record) => record.kind === "compacted" && record.process === leader.process && !record.ok).length;
    expect([leader.base(), leader.entries().length]).toEqual([0, 31]);
    // one try for each five events, not one for each event
    expect(failed()).toBeLessThanOrEqual(6);
    expect(failed()).toBeGreaterThanOrEqual(4);
    full = false;
    await group.fill(leader, 10);
    expect(leader.base()).toBeGreaterThan(20);
    expect(leader.leads()).toBe(true);
  });

  it("leaves a voter behind whose disk takes no snapshot, and the group operates", async () => {
    const group = groupOf("old-disk", ["a", "b", "c"], (host) => {
      if (host !== "c") return { compact: { after: 5, keep } };
      const { compact: _, ...disk } = memoryDisk<string>();
      return { disk };
    });
    group.net.apart.add("c");
    const leader = await group.leader();
    for (let at = 0; at < 40; at += 1) {
      leader.propose(`x${at}`);
      await group.net.clock.advance(20);
    }
    group.net.apart.clear();
    await group.net.clock.advance(2_000);
    expect(group.records.filter((record) => record.kind === "dropped" && record.process === "c" && record.why === "snapshot").length).toBeGreaterThan(0);
    expect(group.of("c").commit()).toBe(0);
    expect(leader.commit()).toBe(41);
  });

  it("refuses a count that is not whole and above 0, and a disk that cannot compact", () => {
    const open = (after: number, disk: VoterDisk<string> = memoryDisk()) => openVoter<string>({ group: "g", process: "a", voters: ["a", "b", "c"], disk, send: () => undefined, compact: { after, keep } });
    for (const after of [0, -1, 1.5, Number.NaN]) expect(() => open(after)).toThrow(RangeError);
    const { compact: _, ...old } = memoryDisk<string>();
    expect(() => open(5, old)).toThrow(RangeError);
    expect(open(5).base()).toBe(0);
  });
});

describe("the laws of a group that compacts its log", () => {
  it("has one leader in each term, each event at its place, and the state of all events in each snapshot", { timeout: 120_000 }, async () => {
    const seen = { compacted: 0, installed: 0, changes: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 10, maxLength: 60 }), fc.integer(), fc.integer({ min: 1, max: 4 }), async (steps, seed, after) => {
        // each event that a majority has, from the voter that learned it first
        const kept: VoterEntry<string>[] = [];
        const problems: string[] = [];
        const group = groupOf(String(seed), ["a", "b", "c"], (host, voter) => ({
          compact: { after, keep },
          // the voter calls this function before it removes the events
          onCommit: (commit) => {
            const from = voter().base();
            for (const [at, entry] of voter().entries(from, commit).entries()) {
              if (from + at === kept.length) kept.push(entry);
              else if (JSON.stringify(kept[from + at]) !== JSON.stringify(entry)) problems.push(`${host} has ${entry.event} at the place ${from + at + 1}`);
            }
          },
        }));
        const check = (): void => {
          for (const host of HOSTS) {
            const snapshot = group.of(host).snapshot();
            if (snapshot === undefined) continue;
            const before = kept.slice(0, snapshot.index);
            expect(stateOf(eventsOf(snapshot.entries))).toEqual(stateOf(eventsOf(before)));
            expect(snapshot.voters).toEqual(before.map(({ event }) => votersOf(event)).findLast((each) => each !== undefined) ?? ["a", "b", "c"]);
            expect(group.of(host).entries().length).toBeLessThan(group.of(host).head() - group.of(host).commit() + after * 2 + 1);
          }
          expect(problems).toEqual([]);
        };
        const leader = await playSteps(group, steps, check, 6);
        for (const name of leader.voters()) expect(group.of(name).commit()).toBe(leader.commit());
        const wins = group.records.flatMap((record) => (record.kind === "role" && record.to === "leader" ? [record.term] : []));
        expect(new Set(wins).size).toBe(wins.length);
        expect(replay(AUTHORITY_VOTER_MACHINE, group.transitions)).toEqual([]);
        for (const record of group.records) {
          if (record.kind === "compacted") seen.compacted += 1;
          else if (record.kind === "snapshot" && record.way === "installed") seen.installed += 1;
          else if (record.kind === "voters") seen.changes += 1;
        }
      }),
      { numRuns: 400, seed: 171 },
    );
    // the runs have many compactions, snapshots and changes, thus the laws are not empty
    expect(seen.compacted).toBeGreaterThan(2_000);
    expect(seen.installed).toBeGreaterThan(150);
    expect(seen.changes).toBeGreaterThan(500);
  });
});
