// The voters of a group. The laws of the vote and of the log are on random cuts, losses, restarts and proposals: one leader in
// each term, and an event that counts stays at its place in the log of each voter.

import { replay } from "@mark1russell7/algebra/replay";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AUTHORITY_VOTER_MACHINE } from "./authority.ts";
import type { Group, Name } from "./elected-fixture.ts";
import { groupOf, NAMES } from "./elected-fixture.ts";
import type { VoterEntry, VoterFrame } from "./voter.ts";
import { memoryDisk, openVoter } from "./voter.ts";

const eventsOf = (group: Group, name: Name): string[] => group.voters[name].entries().map((entry) => entry.event);
const others = (name: Name): Name[] => NAMES.filter((each) => each !== name);

/** One voter with a script of messages, and the messages that it sent. */
const alone = (entries: readonly VoterEntry<string>[] = []) => {
  const disk = memoryDisk<string>();
  disk.write(0, entries);
  const sent: { readonly to: string; readonly frame: VoterFrame<string> }[] = [];
  const { net } = groupOf();
  const open = () => {
    const voter = openVoter<string>({ group: "g", process: "a", voters: NAMES, disk, clock: net.clock, random: () => 0, send: (to, frame) => sent.push({ to, frame }) });
    voter.start();
    return voter;
  };
  const base = { group: "g", seed: "[0,null]" };
  const ask = (from: string, term: number, index = 0, last = 0): VoterFrame<string> => ({ ...base, kind: "ask", from, term, pre: false, index, last });
  return { disk, sent, open, ask, base, clock: net.clock, answers: () => sent.splice(0).map(({ to, frame }) => [to, frame.kind, frame.term, "granted" in frame ? frame.granted : undefined]) };
};

describe("an election", () => {
  it("gives one leader, and a kept event is on each voter", async () => {
    const group = groupOf();
    await group.net.clock.advance(3_000);
    const [leader, ...more] = group.leaders();
    expect(more).toEqual([]);
    const voter = group.voters[leader!];
    const place = voter.propose("one")!;
    expect(voter.commit()).toBe(0);
    const settled = voter.settled(place, 1_000);
    await group.net.clock.advance(300);
    expect(await settled).toBe("kept");
    for (const name of NAMES) {
      expect(eventsOf(group, name)).toEqual(["one"]);
      expect(group.voters[name].commit()).toBe(1);
      expect(group.voters[name].leader()).toBe(leader);
    }
    expect(group.voters[others(leader!)[0]!].propose("two")).toBeUndefined();
    expect(replay(AUTHORITY_VOTER_MACHINE, group.transitions)).toEqual([]);
  });

  it("stops a leader that is alone before the others elect a leader, and its event without a majority does not count", async () => {
    const group = groupOf();
    await group.net.clock.advance(3_000);
    const [old] = group.leaders() as [Name];
    group.net.apart.add(old);
    const place = group.voters[old].propose("alone")!;
    const settled = group.voters[old].settled(place, 1_500);
    const asked = group.voters[old].confirm(1_500);
    for (let step = 0; step < 400; step += 1) {
      await group.net.clock.advance(10);
      expect(group.leaders().length).toBeLessThanOrEqual(1);
    }
    expect(await settled).toBe("open");
    expect(await asked).toBe(false);
    const [next] = group.leaders() as [Name];
    expect(next).not.toBe(old);
    group.voters[next].propose("next");
    await group.net.clock.advance(200);
    const late = group.voters[old].settled(place, 5_000);
    group.net.apart.clear();
    await group.net.clock.advance(1_000);
    expect(await late).toBe("lost");
    for (const name of NAMES) expect(eventsOf(group, name)).toEqual(["next"]);
  });

  it("keeps the leader when a voter comes back from a cut", async () => {
    const group = groupOf();
    await group.net.clock.advance(3_000);
    const [leader] = group.leaders() as [Name];
    const term = group.voters[leader].term();
    const [away] = others(leader) as [Name];
    group.net.apart.add(away);
    await group.net.clock.advance(20_000);
    expect(group.voters[away].role()).toBe("asking");
    group.net.apart.clear();
    await group.net.clock.advance(5_000);
    expect(group.leaders()).toEqual([leader]);
    expect(group.voters[leader].term()).toBe(term);
  });

  it("continues the log of a seed, and voters with different seeds elect no leader", async () => {
    const seed = ["old-1", "old-2"];
    const same = groupOf({ seeds: { a: seed, b: seed, c: seed } });
    expect(same.voters.a.commit()).toBe(2);
    await same.net.clock.advance(3_000);
    expect(same.leaders()).toHaveLength(1);
    const mixed = groupOf({ seeds: { a: seed, b: ["old-1"], c: [] } });
    await mixed.net.clock.advance(20_000);
    expect(mixed.leaders()).toEqual([]);
    expect(mixed.records.some((record) => record.kind === "dropped" && record.why === "seed")).toBe(true);
    // with two equal seeds, the third voter gets no vote and gives none
    const two = groupOf({ seeds: { a: seed, b: seed, c: [] } });
    await two.net.clock.advance(20_000);
    expect(["a", "b"]).toContain(two.leaders()[0]);
    expect(two.voters.c.role()).toBe("asking");
  });

  it("sends a long log to a voter that was away in more than one message", async () => {
    const group = groupOf();
    await group.net.clock.advance(3_000);
    const [leader] = group.leaders() as [Name];
    const [away] = others(leader) as [Name];
    group.net.apart.add(away);
    for (let at = 0; at < 1_300; at += 1) group.voters[leader].propose(`e${at}`);
    await group.net.clock.advance(500);
    expect(group.voters[leader].commit()).toBe(1_300);
    group.net.apart.clear();
    await group.net.clock.advance(500);
    expect(group.voters[away].commit()).toBe(1_300);
    expect(eventsOf(group, away)).toEqual(eventsOf(group, leader));
  });
});

describe("the rules of a voter", () => {
  it("gives one vote in a term, also after a restart", () => {
    const one = alone();
    const voter = one.open();
    voter.receive(one.ask("b", 5));
    voter.receive(one.ask("c", 5));
    voter.stop();
    const again = one.open();
    again.receive(one.ask("c", 5));
    again.receive(one.ask("b", 5));
    again.receive(one.ask("c", 6));
    expect(one.answers()).toEqual([
      ["b", "vote", 5, true],
      ["c", "vote", 5, false],
      ["c", "vote", 5, false],
      ["b", "vote", 5, true],
      ["c", "vote", 6, true],
    ]);
  });

  it("sends no answer after a failed write, and its term and its vote stay as the disk has them", async () => {
    const one = alone();
    const vote = one.disk.vote;
    const voter = one.open();
    const full = (): never => {
      throw new Error("the disk is full");
    };
    one.disk.vote = full;
    expect(() => voter.receive(one.ask("b", 5))).toThrow("the disk is full");
    // a leader of the failed term gets no answer, because the voter can still vote for another process in that term
    expect(() => voter.receive({ ...one.base, kind: "append", from: "b", term: 5, index: 0, last: 0, entries: [], commit: 0, round: 1, sent: 0 })).toThrow("the disk is full");
    expect([voter.term(), one.answers()]).toEqual([0, []]);
    one.disk.vote = vote;
    voter.receive(one.ask("c", 5));
    expect(one.answers()).toEqual([["c", "vote", 5, true]]);
    expect(one.disk.load()).toMatchObject({ term: 5, vote: "c" });
  });

  it("supports no election while it has a leader, also just after its start", async () => {
    const one = alone();
    const voter = one.open();
    const pre: VoterFrame<string> = { ...one.base, kind: "ask", from: "c", term: 2, pre: true, index: 0, last: 0 };
    voter.receive(pre);
    voter.receive({ ...one.base, kind: "append", from: "b", term: 1, index: 0, last: 0, entries: [], commit: 0, round: 1, sent: 0 });
    await one.clock.advance(999);
    voter.receive(pre);
    expect(one.answers().filter(([, kind]) => kind === "vote")).toEqual([["c", "vote", 0, false], ["c", "vote", 1, false]]);
    await one.clock.advance(1);
    one.sent.splice(0);
    voter.receive(pre);
    expect(one.answers()).toEqual([["c", "vote", 2, true]]);
    // the support changes no term and gives no vote
    expect([voter.term(), one.disk.load().vote]).toEqual([1, undefined]);
  });

  it("gives no vote to an older log", () => {
    const one = alone([{ term: 1, event: "x" }, { term: 3, event: "y" }]);
    const voter = one.open();
    voter.receive(one.ask("b", 4, 9, 2));
    voter.receive(one.ask("b", 5, 1, 3));
    voter.receive(one.ask("b", 6, 2, 3));
    expect(one.answers().map(([, , , granted]) => granted)).toEqual([false, false, true]);
  });

  it("counts an event of an older term only with an event of its own term", async () => {
    const one = alone([{ term: 1, event: "old" }]);
    const voter = one.open();
    await one.clock.advance(1_000);
    voter.receive({ ...one.base, kind: "vote", from: "b", term: 1, pre: true, granted: true });
    voter.receive({ ...one.base, kind: "vote", from: "b", term: 1, pre: false, granted: true });
    expect([voter.role(), voter.term()]).toEqual(["leader", 1]);
    // the voter leads the term 1 in this script, thus the next one takes the term 2
    voter.receive({ ...one.base, kind: "vote", from: "b", term: 1, pre: false, granted: false });
    voter.receive(one.ask("c", 2, 1, 1));
    voter.receive({ ...one.base, kind: "append", from: "c", term: 2, index: 1, last: 1, entries: [], commit: 0, round: 1, sent: 0 });
    await one.clock.advance(1_000);
    voter.receive({ ...one.base, kind: "vote", from: "b", term: 3, pre: true, granted: true });
    voter.receive({ ...one.base, kind: "vote", from: "b", term: 3, pre: false, granted: true });
    expect([voter.role(), voter.term()]).toEqual(["leader", 3]);
    voter.receive({ ...one.base, kind: "kept", from: "b", term: 3, ok: true, index: 1, round: 1, sent: 0 });
    expect(voter.commit()).toBe(0);
    expect(await voter.confirm(100)).toBe(false);
    voter.propose("new");
    voter.receive({ ...one.base, kind: "kept", from: "b", term: 3, ok: true, index: 2, round: 1, sent: 0 });
    expect(voter.commit()).toBe(2);
  });

  it("drops a message of a stranger and of another group", () => {
    const { voters, records } = groupOf();
    const frame: VoterFrame<string> = { kind: "ask", group: "g", seed: "[0,null]", from: "x", term: 9, pre: false, index: 0, last: 0 };
    voters.a.receive(frame);
    voters.a.receive({ ...frame, from: "b", group: "h" });
    expect(records.map((record) => record.kind === "dropped" && record.why)).toEqual(["stranger", "group"]);
    expect(voters.a.term()).toBe(0);
  });

  it("refuses a group with no place for the process, and a patience that is not above the heartbeat", () => {
    const of = (own: object) => () => openVoter<string>({ group: "g", process: "a", voters: NAMES, disk: memoryDisk(), send: () => undefined, ...own });
    expect(of({ process: "x" })).toThrow(RangeError);
    expect(of({ voters: ["a", "a", "b"] })).toThrow(RangeError);
    expect(of({ heartbeat: 100, patience: 100 })).toThrow(RangeError);
  });
});

/** One step of a random run: an act, the voter of the act, and the time to the next step. */
const stepArb = fc.record({
  act: fc.constantFrom("propose" as const, "propose" as const, "cut" as const, "heal" as const, "restart" as const, "lose" as const, "steady" as const),
  who: fc.constantFrom(...NAMES),
  ms: fc.integer({ min: 1, max: 1_500 }),
});

describe("the laws of a group", () => {
  it("has one leader in each term, and an event that counts stays at its place", { timeout: 60_000 }, async () => {
    const seen = { kept: 0, terms: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 5, maxLength: 40 }), fc.integer(), async (steps, seed) => {
        const group = groupOf({ seed: String(seed), own: { heartbeat: 50, patience: 300 } });
        const { net } = group;
        const kept: VoterEntry<string>[] = [];
        let count = 0;
        const check = (): void => {
          for (const name of NAMES) {
            const voter = group.voters[name];
            for (const [at, entry] of voter.entries(0, voter.commit()).entries()) {
              if (at === kept.length) kept.push(entry);
              expect(entry).toEqual(kept[at]);
            }
          }
        };
        const run = async (ms: number): Promise<void> => {
          for (let left = ms; left > 0; left -= 50) {
            await net.clock.advance(Math.min(50, left));
            check();
          }
        };
        for (const { act, who, ms } of steps) {
          if (act === "propose") for (const name of NAMES) group.voters[name].propose(`${name}${(count += 1)}`);
          else if (act === "cut") net.apart.add(who);
          else if (act === "heal") net.apart.clear();
          else if (act === "restart") group.restart(who);
          else if (act === "lose") net.link = () => ((count += 1) % 3 === 0 ? null : 1 + ((count * 37) % 120));
          else net.link = () => 5;
          await run(ms);
        }
        net.apart.clear();
        net.link = () => 5;
        await run(3_000);
        // the group operates again, and each voter has each kept event
        expect(group.leaders()).toHaveLength(1);
        const wins = group.records.filter((record) => record.kind === "role" && record.to === "leader").map((record) => (record.kind === "role" ? record.term : 0));
        expect(new Set(wins).size).toBe(wins.length);
        for (const name of NAMES) expect(group.voters[name].entries().slice(0, kept.length)).toEqual(kept);
        expect(replay(AUTHORITY_VOTER_MACHINE, group.transitions)).toEqual([]);
        seen.kept += kept.length;
        seen.terms += wins.length;
      }),
      { numRuns: 60 },
    );
    expect(seen.kept).toBeGreaterThan(60);
    expect(seen.terms).toBeGreaterThan(90);
  });
});
