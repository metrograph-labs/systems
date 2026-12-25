import type { KindCell, TriggerKind } from "@mark1russell7/kind";
import { estimatedTime, shardOf } from "@mark1russell7/kind";
import { valueIn } from "@mark1russell7/quantity";

/**
 * This module holds the gate of a pull request in `kind.yml`, as data. The gate starts the calibration
 * of each kube-proxy mode, and one short cell of each fault of the rig `systems.kind` of `docs/rigs.json`.
 * The runner selects it with `KIND_ONLY=gate` (`kind.test.ts`).
 */

/** This name of `KIND_ONLY` selects the gate. It is a name, not a regular expression. */
export const KIND_GATE_NAME = "gate";

/** This record gives the trigger kind of the cells that do each fault of the rig `systems.kind`. */
export const RIG_FAULT_TRIGGERS: Readonly<Record<string, TriggerKind>> = {
  "node-loss": "zone-loss",
  kill: "crash",
  freeze: "freeze-process",
  cpu: "cpu-throttle",
  reset: "rst",
  blackhole: "blackhole",
  delay: "latency",
  stall: "app-stall",
  dns: "dns-blackhole",
  "cert-bad": "certificate-expiry",
};

/** A cell of the gate is the id of a cell of the kind catalog, and the runs of the cell in the gate. */
export interface GateCell {
  readonly id: string;
  readonly runs: number;
}

/**
 * These are the cells of the gate. Each cell of a fault is a shortest cell of its trigger kind in
 * iptables mode with no mesh. The cell of `cert-bad` is the only cell of its kind. It holds for
 * 630 s, thus it has 1 run.
 */
export const KIND_GATE: readonly GateCell[] = [
  { id: "CAL.T07.iptables", runs: 2 },
  { id: "CAL.T07.ipvs", runs: 2 },
  { id: "CAL.T07.nftables", runs: 2 },
  { id: "S2.T07.iptables.endpoints.zone", runs: 2 },
  { id: "T07.defaults.25", runs: 2 },
  { id: "T07.border-off.1", runs: 2 },
  { id: "T18.defaults.9", runs: 2 },
  { id: "T18.defaults.1", runs: 2 },
  { id: "S2.T07.iptables.endpoints.partition", runs: 2 },
  { id: "S2.T07.iptables.goaway.slow", runs: 2 },
  { id: "S2.T07.iptables.endpoints.stall", runs: 2 },
  { id: "S2.T07.iptables.dns.blackhole", runs: 2 },
  { id: "T15.border-off.92", runs: 1 },
];

/** These are the shards of the gate. Each runner of the gate gets one. */
export const KIND_GATE_SHARDS = 3;

/** This is the bound of the step The cells of the gate on each runner, in minutes. */
export const KIND_GATE_MINUTES = 45;

/** This function gives the cells of the gate from a catalog, each with its runs of the gate. It throws for an id that the catalog does not have. */
export const kindGateCells = (catalog: readonly KindCell[]): KindCell[] =>
  KIND_GATE.map((one) => {
    const cell = catalog.find((each) => each.id === one.id);
    if (cell === undefined) throw new Error(`the kind catalog has no cell ${one.id} of the gate`);
    return { ...cell, runs: one.runs };
  });

/** A decision that a cell of the gate must give. */
export type GateDecision = "calibration" | "measured" | "holds";

/**
 * This function gives the decision that a cell of the gate must give, from its catalog record. A calibration gives
 * `calibration`. A cell with no bound (the prediction `measured`) gives `measured`. Each other cell holds its bound.
 * The fault kinds `crash` and `cpu-throttle` have no short cell with a bound, thus their cells give `measured`.
 */
export const gateDecision = (cell: KindCell): GateDecision =>
  cell.calibrates ? "calibration" : cell.prediction.kind === "measured" ? "measured" : "holds";

/** This function gives the estimate of the cells of a shard in minutes, with one cluster for each group of cells. */
export const shardMinutes = (cells: readonly KindCell[]): number => cells.reduce((sum, cell) => sum + valueIn(estimatedTime(cell, 1), "s"), 0) / 60;

/** This is the estimate of the comparison of the two tiers (`kind-tiers.ts`), in minutes: the images, and a cluster and the runs of each cell. The run 51709044720 measured 2 minutes for one cell. */
export const TIER_MINUTES = 8;

/** This is the estimate of the networks on pods (`kind-network.ts`), in minutes: the images, a cluster and the cases. */
export const NETWORK_MINUTES = 10;

/** This function gives the shard with the lowest estimate, after the work that some shards got before it. */
const lightest = (gate: readonly KindCell[], of: number, before: readonly number[] = []): number => {
  const minutes = Array.from({ length: of }, (_, shard) => shardMinutes(shardOf([...gate], shard, of)) + (before[shard] ?? 0));
  return minutes.indexOf(Math.min(...minutes));
};

/** This function gives the shard that does the comparison of the two tiers: the shard with the lowest estimate of its cells. */
export const tierShard = (gate: readonly KindCell[], of: number): number => lightest(gate, of);

/** This function gives the shard that opens the networks on pods. It is the shard with the lowest estimate, with the comparison of the tiers in its shard. */
export const networkShard = (gate: readonly KindCell[], of: number): number => {
  const tiers = tierShard(gate, of);
  return lightest(gate, of, Array.from({ length: of }, (_, shard) => (shard === tiers ? TIER_MINUTES : 0)));
};
