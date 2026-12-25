import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import { s } from "./catalog.ts";
import { TENANT } from "./recovery.ts";

/**
 * This module is the plan and the law of a recovery rung on a cluster, where shards hold the tenants. A rung of the ladder
 * of recovery (`recovery.ts`) is one store on one runner, and its timer starts at the recovery. On a cluster, the control
 * plane starts the recovery. Thus the time to service holds four parts. The cluster sees the loss, and it removes the pods
 * of the lost node. Then each pod starts on another node, and each store restores.
 *
 * The law gives three facts before a drill:
 *
 * - The toleration that Kubernetes gives to each pod is 300 s. It is the whole budget of this rung.
 * - The restores on one node share its disk. More shards do not make the loss of a node shorter. More nodes do.
 * - The largest drill with a record has 8,000 tenants. More data than that on one disk is outside of the records.
 *
 * The plan is not a rung of the ladder. A rung counts only with a record from its own place, and this place has none.
 */

/** The budgets of the rung of 10,000 tenants. */
export const SHARD_RUNG = { name: "10000", tenants: 10_000, rpo: s(10), rto: s(300) } as const;

/** The time of a restore as a fixed part and a part for each GB of data, from the drills with a record. */
export interface RestoreLaw {
  readonly name: string;
  /** This time is the start of the store, its set and its first accepted write. */
  readonly fixed: Quantity;
  /** This time in s is the restore of 1 GB from one disk. */
  readonly perGb: number;
}

/**
 * The two lines through the medians of the three sizes of three members, from the run 51321103240 of 2026-12-23. The
 * forecast of a plan is the longest time of the two. Thus it goes through each of the three medians, and a store above 8 GB
 * keeps the growth of the second line. The restore grows faster above 1 GB: 12.7 s for each GB against 6.2 s.
 */
export const RESTORE_LAWS: readonly RestoreLaw[] = [
  { name: "from 100 MB to 1 GB", fixed: s(15.21), perGb: 6.152 },
  { name: "from 1 GB to 8 GB", fixed: s(8.38), perGb: 12.664 },
];

/** The count of tenants of the largest drill with a record. The two lines have no evidence for more data on one disk. */
export const LARGEST_DRILL = 8_000;

/** Kubernetes gives this toleration of an unreachable node to a pod with no toleration of its own (`DefaultTolerationSeconds`). */
export const DEFAULT_TOLERATION: Quantity = s(300);
/** The longest time from a power-off of a k3s agent to its condition `Unknown`, from the first record of `k3s.yml` (48.6 s to 51.7 s). */
export const NODE_UNKNOWN: Quantity = s(51.7);

/** Who puts the pod of a shard on another node after the loss of its node. */
export type Replacer =
  /** A Deployment makes the new pod when the toleration of the old pod ends. */
  | "deployment"
  /** A StatefulSet waits until the old pod is gone. The pod of a lost node stays in `Terminating`, thus nothing starts. */
  | "stateful-set"
  /** A StatefulSet, with an operator that sets the taint `node.kubernetes.io/out-of-service`. The taint removes the pod with no wait for its node. */
  | "stateful-set-with-taint";

/** The plan of the shards and of their place. */
export interface ShardPlan {
  readonly tenants: number;
  readonly perTenant: Quantity;
  readonly shards: number;
  /** This count is the nodes that can hold a shard. */
  readonly nodes: number;
  /** This count of MB is the memory of the server of one shard. */
  readonly memoryOfShard: number;
  /** This count of MB is the memory that a node has for shards. */
  readonly memoryOfNode: number;
  /** This time is the interval of the slices of the oplog. */
  readonly sliceEvery: Quantity;
  /** This time is the longest time to write a slice and to copy it off the node. */
  readonly sliceTakes: Quantity;
  readonly replacer: Replacer;
  /** This time is the toleration of an unreachable node in the pod of a shard. `null` is a pod with no toleration of its own. */
  readonly toleration: Quantity | null;
  /** This time is the longest time from a new pod to its first process, with the image on the node. */
  readonly podStarts: Quantity;
}

/**
 * A plan that holds the two budgets by the law, on two guests of 5 GB. Three of its numbers have no record: the memory of a
 * shard, the time of a slice and the start of a pod. A drill at the place reads them.
 */
export const SHARD_PLAN: ShardPlan = {
  tenants: SHARD_RUNG.tenants,
  perTenant: TENANT,
  shards: 10,
  nodes: 2,
  memoryOfShard: 400,
  memoryOfNode: 4_000,
  sliceEvery: s(5),
  sliceTakes: s(3),
  replacer: "deployment",
  toleration: s(0),
  podStarts: s(10),
};

/** What a plan loses: one shard with its disk, one node with its disk, or the disk of each node. */
export type ShardLoss = "shard" | "node" | "each-disk";
/** Each loss that the law examines. */
export const SHARD_LOSSES: readonly ShardLoss[] = ["shard", "node", "each-disk"];

/** The recovery that the law gives for one loss. Each time is in s. */
export interface ShardRecovery {
  readonly loss: ShardLoss;
  /** The tenants with no service during the recovery. */
  readonly tenants: number;
  /** The time until the cluster sees the loss. */
  readonly seen: number;
  /** The time until the cluster removes the old pods. It is `Infinity` when nothing removes them. */
  readonly removed: number;
  readonly started: number;
  /** The restores at the same time on the disk of one node. */
  readonly together: number;
  /** The longest time of a restore, over the laws. */
  readonly restore: number;
  /** The time to service. */
  readonly rto: number;
}

const GB = 1e9;

/** This function gives the most tenants of one shard. */
export const tenantsOfShard = (plan: ShardPlan): number => Math.ceil(plan.tenants / plan.shards);

/** This function gives the most data in s that a plan can lose. A write just after a slice waits one interval and the time of the next slice. */
export const rpoOf = (plan: ShardPlan): number => valueIn(plan.sliceEvery, "s") + valueIn(plan.sliceTakes, "s");

/** This function gives the longest time in s of `together` restores on one disk. The fixed part of each is at the same time, and the data shares the disk. */
export const restoreOf = (plan: ShardPlan, together: number, laws: readonly RestoreLaw[] = RESTORE_LAWS): number => {
  const gb = (together * tenantsOfShard(plan) * valueIn(plan.perTenant, "B")) / GB;
  return Math.max(...laws.map((law) => valueIn(law.fixed, "s") + law.perGb * gb));
};

/** This function gives the most shards on one node of `nodes`. */
const shardsOn = (plan: ShardPlan, nodes: number): number => (nodes === 0 ? Infinity : Math.ceil(plan.shards / nodes));

/** This function gives the recovery of a plan after one loss. */
export const recoveryOf = (plan: ShardPlan, loss: ShardLoss, laws: readonly RestoreLaw[] = RESTORE_LAWS): ShardRecovery => {
  const each = shardsOn(plan, plan.nodes);
  // the kubelet of a node that lives restarts the pod: no node goes, thus the cluster sees and removes nothing
  const node = loss === "node";
  const seen = node ? valueIn(NODE_UNKNOWN, "s") : 0;
  const removed = !node ? 0 : plan.replacer === "stateful-set" ? Infinity : plan.replacer === "stateful-set-with-taint" ? 0 : valueIn(plan.toleration ?? DEFAULT_TOLERATION, "s");
  const others = plan.nodes - 1;
  const together = loss === "shard" ? 1 : loss === "each-disk" ? each : others === 0 ? Infinity : Math.ceil(each / others);
  const started = valueIn(plan.podStarts, "s");
  const restore = restoreOf(plan, together, laws);
  const lost = loss === "shard" ? tenantsOfShard(plan) : loss === "node" ? Math.min(plan.tenants, each * tenantsOfShard(plan)) : plan.tenants;
  return { loss, tenants: lost, seen, removed, started, together, restore, rto: seen + removed + started + restore };
};

const seconds = (value: number): string => (Number.isFinite(value) ? `${Math.round(value * 10) / 10} s` : "no time");

/** This function gives each reason why a plan does not hold the budgets of the rung, by the law. An empty list says that a drill can start. It is not evidence that the rung holds. */
export const shardPlanProblems = (plan: ShardPlan, laws: readonly RestoreLaw[] = RESTORE_LAWS): string[] => {
  const problems: string[] = [];
  const together = Math.max(...SHARD_LOSSES.map((loss) => recoveryOf(plan, loss, laws).together).filter(Number.isFinite));
  const size = together * tenantsOfShard(plan);
  if (size > LARGEST_DRILL) problems.push(`the restores on one disk have ${size} tenants, and the largest drill with a record has ${LARGEST_DRILL}`);
  const rpo = rpoOf(plan);
  if (rpo > valueIn(SHARD_RUNG.rpo, "s")) problems.push(`the RPO is ${seconds(rpo)}, above the budget of ${seconds(valueIn(SHARD_RUNG.rpo, "s"))}`);
  // two slices at the same time read the same writes, and the second one ends later at each interval
  if (valueIn(plan.sliceTakes, "s") > valueIn(plan.sliceEvery, "s")) problems.push("a slice takes longer than its interval, thus the slices get later and later");
  for (const loss of SHARD_LOSSES) {
    const { rto, removed } = recoveryOf(plan, loss, laws);
    if (rto <= valueIn(SHARD_RUNG.rto, "s")) continue;
    const reason = loss !== "node" ? "" : plan.nodes === 1 ? ": no other node is there" : removed === Infinity ? ": a StatefulSet keeps the pod of a lost node" : removed >= valueIn(DEFAULT_TOLERATION, "s") ? ": the toleration alone is the whole budget" : "";
    problems.push(`the loss ${loss} has an RTO of ${seconds(rto)}, above the budget of ${seconds(valueIn(SHARD_RUNG.rto, "s"))}${reason}`);
  }
  // after the loss of a node, the other nodes hold each shard
  const most = shardsOn(plan, Math.max(1, plan.nodes - 1));
  if (most * plan.memoryOfShard > plan.memoryOfNode) problems.push(`after the loss of a node, ${most} shards need ${most * plan.memoryOfShard} MB on a node with ${plan.memoryOfNode} MB`);
  return problems;
};
