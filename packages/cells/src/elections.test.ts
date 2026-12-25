import { NO_FAULTS } from "@mark1russell7/harness/shares";
import { describe, expect, it } from "vitest";
import type { ElectionCheck, ElectionEvent, ElectionRule } from "./elections.ts";
import { ELECTIONS_ACTS, ELECTIONS_RUN, ELECTION_CHECKS, ELECTION_RULES, electionActs, electionFindings, electionsTrace, sweepElections } from "./elections.ts";

/** A sweep is more than 100 runs on a virtual clock. With coverage, the default limit of 5 s is too near. */
const SWEEP_LIMIT = 120_000;

const checksOf = (events: readonly ElectionEvent[]): readonly ElectionCheck[] => electionFindings(events).map((finding) => finding.check);

describe("the checks of a trace of elections", () => {
  it("finds an epoch with two leaders", () => {
    const first: ElectionEvent = { ev: "epoch", at: 1, host: "host-a", epoch: 1 };
    expect(checksOf([first, { ...first, at: 2, host: "host-b", epoch: 2 }])).toEqual([]);
    expect(electionFindings([first, { ...first, at: 2, host: "host-b" }])).toEqual([{ check: "leader", at: 2, why: "the epoch 1 has the leaders host-a and host-b" }]);
  });

  it("finds an event that counted and that a later answer or a log does not have", () => {
    const kept: ElectionEvent = { ev: "kept", at: 1, host: "host-a", seq: 2, what: "claim 7 host-a#1" };
    const log = (...events: string[]): ElectionEvent => ({ ev: "log", at: 9, host: "host-b", events });
    expect(checksOf([kept, kept, log("epoch 1 host-a", kept.what), log("epoch 1 host-a")])).toEqual([]);
    expect(checksOf([kept, { ...kept, at: 3, what: "epoch 2 host-b" }])).toEqual(["decision"]);
    expect(checksOf([kept, log("epoch 1 host-a", "epoch 2 host-b")])).toEqual(["decision"]);
    expect(checksOf([log("epoch 1 host-a"), log("epoch 1 host-b")])).toEqual(["decision"]);
    expect(electionFindings([kept, log("epoch 1 host-a")])).toEqual([{ check: "decision", at: 9, why: 'the event 2 was "claim 7 host-a#1", and it is in no log' }]);
  });

  it("finds a different event in a snapshot, and takes the positions behind it", () => {
    const kept: ElectionEvent = { ev: "kept", at: 1, host: "host-a", seq: 2, what: "claim 7 host-a#1" };
    const log = (base: number, old: { readonly seq: number; readonly what: string }[], ...events: string[]): ElectionEvent => ({ ev: "log", at: 9, host: "host-b", base, old, events });
    // a snapshot can lose the event of a job that ended
    expect(checksOf([kept, log(3, [{ seq: 1, what: "epoch 1 host-a" }], "claim 8 host-b#1")])).toEqual([]);
    expect(checksOf([kept, log(3, [{ seq: 2, what: "epoch 1 host-a" }])])).toEqual(["decision"]);
    expect(checksOf([kept, log(1, [], "claim 8 host-b#1")])).toEqual(["decision"]);
    expect(checksOf([kept, log(1, [])])).toEqual(["decision"]);
  });

  it("finds a job that operates on two hosts", () => {
    const job = (at: number, host: "host-a" | "host-b", act: "start" | "end" | "stop"): ElectionEvent => ({ ev: "job", at, host, job: 7, act });
    for (const act of ["end", "stop"] as const) expect(checksOf([job(1, "host-a", "start"), job(2, "host-a", act), job(2, "host-b", "start")])).toEqual([]);
    expect(electionFindings([job(1, "host-a", "start"), job(2, "host-b", "start")])).toEqual([{ check: "owner", at: 2, why: "the job 7 starts on host-b, and it operates on host-a" }]);
  });
});

describe("the lab of an elected arbiter", () => {
  it("gives the lease to another host at a stop and at a cut, and each job comes to its end", async () => {
    const run = { ...ELECTIONS_RUN, acts: ELECTIONS_ACTS, plan: NO_FAULTS };
    const { events, waiting } = await electionsTrace(run);
    expect(electionFindings(events)).toEqual([]);
    expect(waiting).toEqual([]);
    const epochs = events.filter((event) => event.ev === "epoch");
    expect(epochs.map((event) => event.epoch)).toEqual([1, 2, 3]);
    expect(events.filter((event) => event.ev === "act").map((event) => [event.act, event.host])).toEqual([["stop", epochs[0]!.host], ["wake", undefined], ["cut", epochs[1]!.host], ["step", epochs[1]!.host], ["heal", undefined]]);
    // the three logs agree at the end
    const logs = events.filter((event) => event.ev === "log").map((event) => event.events);
    expect(logs).toHaveLength(3);
    expect(logs[1]).toEqual(logs[0]);
    expect(logs[2]).toEqual(logs[0]);
    // the same inputs give the same trace
    expect((await electionsTrace(run)).events).toEqual(events);
  });

  it("gives the place of a lost host to a fourth host, and the group survives a second loss", async () => {
    const acts = electionActs().find((each) => each.some((act) => act.act === "add"))!;
    const { events, waiting } = await electionsTrace({ ...ELECTIONS_RUN, acts, plan: NO_FAULTS });
    expect(electionFindings(events)).toEqual([]);
    expect(waiting).toEqual([]);
    const lost = events.find((event) => event.ev === "act" && event.act === "stop");
    const down = lost?.ev === "act" ? lost.host! : "host-d";
    const voters = events.flatMap((event) => (event.ev === "kept" && event.what.startsWith("voters") ? [event.what] : []));
    expect(voters).toEqual(["voters host-a host-b host-c host-d", `voters ${["host-a", "host-b", "host-c", "host-d"].filter((host) => host !== down).join(" ")}`]);
    // two hosts are up at the end: the fourth host is one of them, and it has the same log
    const logs = events.filter((event) => event.ev === "log");
    expect(logs.map((event) => event.host)).toContain("host-d");
    expect(logs).toHaveLength(2);
    expect(logs[1]!.events).toEqual(logs[0]!.events);
    // without the change of the voters, the second loss stops the group
    const same = await electionsTrace({ ...ELECTIONS_RUN, acts: acts.filter((act) => act.act === "stop"), plan: NO_FAULTS });
    expect(same.waiting.length).toBeGreaterThan(0);
  });

  it(
    "breaks no check with all the rules, with faults of the messages too",
    async () => {
      const sweep = await sweepElections([], { drawn: 6 });
      expect(sweep).toMatchObject({ runs: electionActs().length * 7, broken: { leader: 0, decision: 0, owner: 0 }, stuck: 0, first: null });
      // the sweep has elections, and it has hosts that stopped a job themselves
      expect(sweep.moved).toBe(sweep.runs);
      expect(sweep.halted).toBeGreaterThan(sweep.runs / 2);
    },
    SWEEP_LIMIT,
  );

  it(
    "breaks no check when each host puts a snapshot in the place of its old events",
    async () => {
      const sweep = await sweepElections([], { compactAfter: 5 });
      expect(sweep).toMatchObject({ runs: electionActs().length * 3, broken: { leader: 0, decision: 0, owner: 0 }, stuck: 0, first: null });
      expect(sweep.moved).toBe(sweep.runs);
      expect(sweep.shortened).toBe(sweep.runs);
      expect((await sweepElections([], { drawn: 0 })).shortened).toBe(0);
    },
    SWEEP_LIMIT,
  );

  it("finds a job on two hosts also with snapshots, when a host does not stop its job", async () => {
    const { broken } = await sweepElections(["stop"], { drawn: 0, compactAfter: 5 });
    expect(broken.owner).toBeGreaterThan(0);
  }, SWEEP_LIMIT);

  const caught: Readonly<Record<ElectionRule, readonly ElectionCheck[]>> = {
    disk: ["leader", "decision"],
    majority: ["decision", "owner"],
    newest: ["leader", "decision"],
    stop: ["owner"],
    clock: ["owner"],
    release: ["owner"],
  };
  it.each(ELECTION_RULES)(
    "finds a group that does not follow the rule %s",
    async (rule) => {
      const { broken, first } = await sweepElections([rule]);
      for (const check of ELECTION_CHECKS) if (caught[rule].includes(check)) expect(broken[check], check).toBeGreaterThan(0);
      expect(first?.findings.length).toBeGreaterThan(0);
    },
    SWEEP_LIMIT,
  );
});
