import { NO_FAULTS } from "@mark1russell7/harness/shares";
import { describe, expect, it } from "vitest";
import type { ClaimCheck, ClaimEvent, ClaimOp } from "./claims.ts";
import { CLAIMS_ACTS, CLAIMS_RUN, CLAIM_CHECKS, claimFindings, claimsProblem, claimsTrace, sweepClaims } from "./claims.ts";

/** A sweep is more than 700 runs on a virtual clock. With coverage, the default limit of 5 s is too near. */
const SWEEP_LIMIT = 60_000;

const checksOf = (events: readonly ClaimEvent[]): readonly ClaimCheck[] => [...new Set(claimFindings(events).map((finding) => finding.check))];

/** This function searches for an order of the claims that explains each answer, as the definition of linearizability tells it. */
const hasOrder = (ops: readonly ClaimOp[]): boolean => {
  const go = (rest: readonly ClaimOp[], value: string | null): boolean => {
    if (rest.every((op) => op.owner === undefined)) return true;
    // the next claim started before the answer of each other claim that is not in the order
    const first = Math.min(...rest.filter((op) => op.owner !== undefined).map((op) => op.at));
    return rest.some((op) => op.call <= first && (op.owner === undefined || op.owner === (value ?? op.want)) && go(rest.filter((each) => each !== op), value ?? op.want));
  };
  return go(ops, null);
};

describe("the checks of a trace of claims", () => {
  const epoch = (at: number, host: "host-a" | "host-b", number: number, reason: "start" | "promote"): ClaimEvent => ({ ev: "epoch", at, host, epoch: number, reason });
  const claim = (host: "host-a" | "host-b", number: number, call: number, at: number, owner = host): ClaimEvent => ({ ev: "claim", at, call, host, epoch: number, job: 7, want: host, owner });

  it("finds two VMs of one job id", () => {
    const events: ClaimEvent[] = [{ ev: "vm", at: 1, host: "host-a", job: 7 }, { ev: "vm", at: 2, host: "host-b", job: 8 }];
    expect(checksOf(events)).toEqual([]);
    expect(claimFindings([...events, { ev: "vm", at: 9, host: "host-b", job: 7 }])).toEqual([{ check: "owner", at: 9, why: "the job 7 gets a VM on host-b, and it has one on host-a" }]);
  });

  it("finds a claim of an old epoch, and permits a claim that started before the new epoch", () => {
    const taken = [epoch(0, "host-a", 1, "start"), epoch(100, "host-b", 2, "promote")];
    expect(checksOf([...taken, claim("host-a", 1, 100, 140)])).toEqual([]);
    expect(checksOf([...taken, claim("host-a", 1, 101, 140)])).toEqual(["fence"]);
    expect(checksOf([...taken, claim("host-b", 2, 101, 140)])).toEqual([]);
    // a read of an owner that an earlier answer gave is no write
    expect(checksOf([claim("host-a", 1, 20, 40), ...taken, claim("host-a", 1, 101, 140)])).toEqual([]);
    // the promote wins over a start with the same number
    expect(checksOf([epoch(0, "host-a", 1, "start"), epoch(5, "host-b", 1, "promote"), claim("host-b", 1, 6, 7)])).toEqual([]);
    expect(checksOf([epoch(0, "host-a", 1, "start"), epoch(5, "host-b", 1, "promote"), claim("host-a", 1, 6, 7)])).toEqual(["fence"]);
  });

  it("finds two owners in the claims of one job", () => {
    expect(checksOf([claim("host-a", 1, 0, 5), claim("host-b", 1, 6, 9, "host-a")])).toEqual([]);
    expect(checksOf([claim("host-a", 1, 0, 5), claim("host-b", 1, 6, 9)])).toEqual(["linearizable"]);
  });

  it("agrees with a search for an order of the claims, for each history of three claims", () => {
    const times = [0, 1, 2];
    const kinds = times.flatMap((call) => times.flatMap((took) => ["a", "b"].flatMap((want) => ["a", "b", undefined].map((owner): ClaimOp => ({ call, at: call + took, want, owner })))));
    const seen = { good: 0, bad: 0 };
    const wrong: ClaimOp[][] = [];
    for (const x of kinds) for (const y of kinds) for (const z of kinds) {
      const good = hasOrder([x, y, z]);
      seen[good ? "good" : "bad"] += 1;
      if ((claimsProblem([x, y, z]) === null) !== good) wrong.push([x, y, z]);
    }
    expect(wrong).toEqual([]);
    expect(Math.min(seen.good, seen.bad)).toBeGreaterThan(10_000);
  });
});

describe("a link cut and a promote", () => {
  const trace = (acts = CLAIMS_ACTS, broken: Parameters<typeof claimsTrace>[1] = []) => claimsTrace({ ...CLAIMS_RUN, acts, plan: NO_FAULTS }, broken);

  it("gives one VM to each job id, and refuses the old primary at its start", () => {
    const { events, waiting } = trace();
    expect(claimFindings(events)).toEqual([]);
    expect(waiting).toEqual([]);
    expect(events.filter((event) => event.ev === "vm")).toHaveLength(CLAIMS_RUN.jobs.length);
    expect(events.filter((event) => event.ev === "epoch").map((event) => [event.host, event.epoch, event.reason])).toEqual([
      ["host-a", 1, "start"],
      ["host-b", 2, "promote"],
    ]);
    // the old primary asks the other host first, and its arbiter then refuses the start
    expect(events.filter((event) => event.ev === "refused").map((event) => [event.host, event.why])).toEqual([["host-a", "not-writer"]]);
    // no claim gets an answer between the cut and the promote: with no standby, the primary stops its dispatch
    const { cut, promote } = CLAIMS_ACTS;
    expect(events.filter((event) => event.ev === "claim" && event.at > cut + CLAIMS_RUN.latency && event.at < promote!)).toEqual([]);
  });

  it("refuses the writes of a primary that did not stop", () => {
    const { events, waiting } = trace({ ...CLAIMS_ACTS, stop: null, wake: null });
    expect(claimFindings(events)).toEqual([]);
    expect(waiting).toEqual([]);
    const refused = events.filter((event) => event.ev === "refused");
    expect(refused.map((event) => [event.host, event.epoch, event.why])).toEqual([["host-a", 1, "stale-epoch"]]);
    expect(refused[0]!.at).toBeGreaterThanOrEqual(CLAIMS_ACTS.heal);
  });

  it("gives the lease back to the primary when no person promoted the standby", () => {
    const { events, waiting } = trace({ ...CLAIMS_ACTS, promote: null });
    expect(claimFindings(events)).toEqual([]);
    expect(waiting).toEqual([]);
    expect(events.filter((event) => event.ev === "epoch").map((event) => [event.host, event.epoch, event.reason])).toEqual([
      ["host-a", 1, "start"],
      ["host-a", 2, "restart"],
    ]);
  });

  it("gives two VMs to one job id when the dispatcher has no claims", () => {
    expect(checksOf(trace(CLAIMS_ACTS, ["claim"]).events)).toEqual(["owner"]);
  });

  it("does the same run two times from the same inputs", () => {
    expect(trace()).toEqual(trace());
  });

  it("passes each run of a sweep with the three rules", { timeout: SWEEP_LIMIT }, () => {
    const sweep = sweepClaims();
    expect(sweep).toMatchObject({ runs: 720, broken: { owner: 0, fence: 0, linearizable: 0 }, stuck: 0, first: null });
    expect(sweep.refused).toBeGreaterThan(sweep.runs / 3);
  });

  it.each([
    ["claim", ["owner"]],
    // the primary with no standby gives owners in its old epoch, thus this one breaks each check
    ["ack", ["owner", "fence", "linearizable"]],
    ["fence", ["fence"]],
  ] as const)("fails a dispatcher with no rule %s", { timeout: SWEEP_LIMIT }, (rule, checks) => {
    const { broken } = sweepClaims([rule], { drawn: 1 });
    for (const check of CLAIM_CHECKS) expect(broken[check] > 0, check).toBe((checks as readonly string[]).includes(check));
  });
});
