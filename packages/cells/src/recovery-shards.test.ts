import { readFileSync } from "node:fs";
import { valueIn } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { s } from "./catalog.ts";
import { RECOVERY_LADDER } from "./recovery.ts";
import {
  DEFAULT_TOLERATION,
  LARGEST_DRILL,
  recoveryOf,
  RESTORE_LAWS,
  restoreOf,
  rpoOf,
  SHARD_LOSSES,
  SHARD_PLAN,
  SHARD_RUNG,
  shardPlanProblems,
  type ShardPlan,
  tenantsOfShard,
} from "./recovery-shards.ts";

const planOf = (change: Partial<ShardPlan>): ShardPlan => ({ ...SHARD_PLAN, ...change });

/** The copy of the drills of 2026-12-23: each run has its time to service, and the bytes of its dump. */
interface Copy {
  readonly drills: readonly { readonly runs: readonly { readonly rto: { readonly value: number }; readonly dump: { readonly value: number } | null; readonly excess: unknown }[] }[];
}
const copy = JSON.parse(readFileSync(new URL("../../site/src/data/recovery-2026-12-23.json", import.meta.url), "utf8")) as Copy;

describe("the law of a restore", () => {
  it("is in 1 s of each run of the three sizes of three members", () => {
    const runs = copy.drills.flatMap((drill) => drill.runs).filter((run) => run.dump !== null && run.dump.value > 1e8);
    expect(runs).toHaveLength(12);
    expect(Math.max(...runs.map((run) => run.dump!.value))).toBeGreaterThan(LARGEST_DRILL * 1_048_576);
    for (const run of runs) {
      const gb = run.dump!.value / 1e9;
      const law = Math.max(...RESTORE_LAWS.map((each) => valueIn(each.fixed, "s") + each.perGb * gb));
      expect(Math.abs(law - run.rto.value)).toBeLessThan(1);
    }
  });

  it("takes the longest time of its fits: the fixed part decides for a small store, and the size decides for a large one", () => {
    const small = planOf({ tenants: 100, shards: 1 });
    expect(restoreOf(small, 1)).toBeCloseTo(15.21 + 6.152 * 0.1048576, 3);
    expect(restoreOf(SHARD_PLAN, 10)).toBeCloseTo(8.38 + 12.664 * 10.48576, 3);
  });
});

describe("the plan of the rung of 10,000 tenants", () => {
  it("holds the two budgets by the law, with no more data on one disk than a drill with a record", () => {
    expect(shardPlanProblems(SHARD_PLAN)).toEqual([]);
    expect(tenantsOfShard(SHARD_PLAN) * recoveryOf(SHARD_PLAN, "node").together).toBeLessThanOrEqual(LARGEST_DRILL);
    expect(rpoOf(SHARD_PLAN)).toBe(8);
  });

  it("is not a rung of the ladder, because its place has no record", () => {
    expect(RECOVERY_LADDER.rungs.map((rung) => rung.name)).not.toContain(SHARD_RUNG.name);
  });

  it("gives the parts of the recovery for each loss", () => {
    const [shard, node, all] = SHARD_LOSSES.map((loss) => recoveryOf(SHARD_PLAN, loss));
    expect(shard).toMatchObject({ tenants: 1_000, seen: 0, removed: 0, together: 1 });
    expect(node).toMatchObject({ tenants: 5_000, seen: 51.7, removed: 0, together: 5 });
    expect(all).toMatchObject({ tenants: 10_000, seen: 0, removed: 0, together: 5 });
    for (const each of [shard!, node!, all!]) expect(each.rto).toBeCloseTo(each.seen + each.removed + each.started + each.restore, 9);
  });

  it("does not make the loss of a node shorter with more shards, and does so with more nodes", () => {
    const at = (change: Partial<ShardPlan>): number => recoveryOf(planOf(change), "node").restore;
    expect(at({ shards: 20 })).toBeCloseTo(at({ shards: 10 }), 9);
    expect(at({ shards: 12, tenants: 12_000, nodes: 4 })).toBeLessThan(at({ shards: 12, tenants: 12_000, nodes: 2 }));
  });

  it.each<readonly [string, Partial<ShardPlan>, RegExp]>([
    ["a pod with no toleration of its own", { toleration: null }, /loss node has an RTO of .*: the toleration alone is the whole budget/],
    ["a StatefulSet with no taint", { replacer: "stateful-set" }, /loss node has an RTO of no time.*: a StatefulSet keeps the pod/],
    ["one node", { nodes: 1, memoryOfNode: 8_000 }, /loss node has an RTO of no time.*: no other node is there/],
    ["more data on one disk than the largest drill", { tenants: 20_000 }, /the restores on one disk have 10000 tenants/],
    ["a slice each 10 s", { sliceEvery: s(10) }, /the RPO is 13 s, above the budget of 10 s/],
    ["a slice longer than its interval", { sliceEvery: s(2), sliceTakes: s(4) }, /the slices get later and later/],
    ["too little memory on the node that stays", { memoryOfNode: 3_999 }, /10 shards need 4000 MB on a node with 3999 MB/],
    ["tenants of 5 MB", { perTenant: { value: 5_242_880, unit: "B" } }, /loss each-disk has an RTO of/],
  ])("finds the problem of %s", (_, change, problem) => {
    expect(shardPlanProblems(planOf(change)).join("\n")).toMatch(problem);
  });

  it("holds with a StatefulSet when an operator sets the taint, whatever the toleration is", () => {
    expect(shardPlanProblems(planOf({ replacer: "stateful-set-with-taint", toleration: null }))).toEqual([]);
  });

  it("has no room for the toleration of Kubernetes at any size", () => {
    const empty = planOf({ perTenant: { value: 0, unit: "B" }, toleration: null });
    expect(recoveryOf(empty, "node").rto).toBeGreaterThan(valueIn(SHARD_RUNG.rto, "s"));
    expect(valueIn(DEFAULT_TOLERATION, "s")).toBe(valueIn(SHARD_RUNG.rto, "s"));
  });
});
