import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { KindCell } from "@mark1russell7/kind";
import { estimatedTime, shardOf } from "@mark1russell7/kind";
import { describe, expect, it } from "vitest";
import { KIND_GATE, KIND_GATE_MINUTES, KIND_GATE_SHARDS, NETWORK_MINUTES, RIG_FAULT_TRIGGERS, gateDecision, kindGateCells, networkShard, shardMinutes, TIER_MINUTES, tierShard } from "./kind-gate.ts";
import { KIND_CATALOG } from "./kinds.ts";

/** These are the faults of the rig `systems.kind` of `docs/rigs.json`. */
const rigFaults = (): string[] => {
  const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
  const records = JSON.parse(text) as { readonly rigs: readonly { readonly id: string; readonly gated: boolean; readonly cells: readonly { readonly fault: readonly string[] }[] }[] };
  const rig = records.rigs.find((one) => one.id === "systems.kind");
  if (rig === undefined) throw new Error("docs/rigs.json has no rig systems.kind");
  return rig.cells.flatMap((cell) => cell.fault);
};

const gate = kindGateCells(KIND_CATALOG);

/** This function tells if a cell is in iptables mode with no mesh: the mode of each short cell of a fault. */
const plain = (cell: KindCell): boolean => cell.mode === "iptables" && cell.mesh === undefined;

describe("the gate of a pull request in kind.yml", () => {
  it("has each cell once, from the kind catalog", () => {
    expect(new Set(KIND_GATE.map((one) => one.id)).size).toBe(KIND_GATE.length);
    expect(gate.map((cell) => cell.id)).toEqual(KIND_GATE.map((one) => one.id));
  });

  it("runs the calibration of each kube-proxy mode", () => {
    expect(gate.filter((cell) => cell.calibrates).map((cell) => cell.mode)).toEqual(["iptables", "ipvs", "nftables"]);
  });

  it("runs one cell of each fault of the rig systems.kind, and no other cell", () => {
    const faults = rigFaults();
    expect([...faults].sort()).toEqual(Object.keys(RIG_FAULT_TRIGGERS).sort());
    const faultCells = gate.filter((cell) => !cell.calibrates);
    expect(faultCells.map((cell) => cell.trigger.kind).sort()).toEqual(faults.map((fault) => RIG_FAULT_TRIGGERS[fault]).sort());
  });

  it("takes the shortest cell of each trigger kind in iptables mode with no mesh, when one exists", () => {
    const longer = gate.flatMap((cell) => {
      if (cell.calibrates) return [];
      const peers = KIND_CATALOG.filter((one) => one.trigger.kind === cell.trigger.kind && !one.calibrates);
      const pool = peers.some(plain) ? peers.filter(plain) : peers;
      const time = (one: KindCell): number => estimatedTime({ ...one, runs: cell.runs }, 1).value;
      const shortest = Math.min(...pool.map(time));
      const shortestIds = pool.filter((one) => time(one) === shortest).map((one) => one.id);
      return shortestIds.includes(cell.id) ? [] : [`${cell.id} (${cell.trigger.kind}): the shortest is ${shortestIds.join(" or ")}, ${String(Math.round(shortest))} s`];
    });
    expect(longer).toEqual([]);
  });

  it("expects measured only of the cells with no bound, crash and cpu-throttle, and holds of each other fault", () => {
    const decisions = gate.map((cell) => `${cell.trigger.kind}: ${gateDecision(cell)}`);
    expect(decisions.filter((one) => one.endsWith("calibration"))).toHaveLength(3);
    expect(decisions.filter((one) => one.endsWith("measured")).sort()).toEqual(["cpu-throttle: measured", "crash: measured"]);
    // the first run of the gate in CI (systems#757) gave measured for these two cells, and holds for each other fault
    expect(decisions.filter((one) => one.endsWith("holds"))).toHaveLength(KIND_GATE.length - 5);
  });

  it("gives each shard an estimate of at most 80 % of the bound of the step The cells", () => {
    const minutes = Array.from({ length: KIND_GATE_SHARDS }, (_, index) => shardMinutes(shardOf(gate, index, KIND_GATE_SHARDS)));
    expect(minutes.filter((one) => one === 0)).toEqual([]);
    for (const one of minutes) expect(one).toBeLessThanOrEqual(0.8 * KIND_GATE_MINUTES);
  });

  it("gives the comparison of the two tiers to the lightest shard, in the same bound", () => {
    const at = tierShard(gate, KIND_GATE_SHARDS);
    const minutes = Array.from({ length: KIND_GATE_SHARDS }, (_, index) => shardMinutes(shardOf(gate, index, KIND_GATE_SHARDS)));
    expect(minutes[at]).toBe(Math.min(...minutes));
    expect(minutes[at]! + TIER_MINUTES).toBeLessThanOrEqual(0.8 * KIND_GATE_MINUTES);
  });

  it("gives the networks on pods to a shard that stays in the same bound, with the comparison of the tiers counted", () => {
    const at = networkShard(gate, KIND_GATE_SHARDS);
    const minutes = shardMinutes(shardOf(gate, at, KIND_GATE_SHARDS)) + (at === tierShard(gate, KIND_GATE_SHARDS) ? TIER_MINUTES : 0);
    expect(minutes + NETWORK_MINUTES).toBeLessThanOrEqual(0.8 * KIND_GATE_MINUTES);
  });
});
