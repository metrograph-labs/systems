import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Layer, Limit, RigTerm } from "@mark1russell7/harness";
import { LAYERS, LAYER_FACTS, LAYER_RIG_ENV, layerOf, limitsOf, rigTermsOf } from "@mark1russell7/harness";
import { describe, expect, it } from "vitest";
import { ALL } from "./all.ts";
import { KIND_CATALOG } from "./kinds.ts";

/**
 * The facts of each layer tell what its cells apply: the faults that a cell injects, and the limits
 * that its load fills. This test holds the two lists of each layer equal to the cells of `ALL` and of
 * `KIND_CATALOG`. A new fault or limit on a layer thus changes `LAYER_FACTS` of the harness in the same
 * change. A cell of the harness is on E1 or E3 by its topology. A cell of kind is on E2, and its fault is
 * the kind of its trigger.
 */
const applied = (): ReadonlyMap<Layer, { readonly faults: ReadonlySet<string>; readonly limits: ReadonlySet<Limit> }> => {
  const out = new Map(LAYERS.map((layer) => [layer, { faults: new Set<string>(), limits: new Set<Limit>() }] as const));
  const add = (layer: Layer, fault: string, limits: readonly Limit[]): void => {
    const at = out.get(layer);
    if (at === undefined) return;
    if (fault !== "none") at.faults.add(fault);
    for (const limit of limits) at.limits.add(limit);
  };
  for (const cell of ALL) add(layerOf(cell.topology), cell.fault, limitsOf(cell));
  for (const cell of KIND_CATALOG) add("E2", cell.trigger.kind, limitsOf(cell));
  return out;
};

describe("the facts of each layer", () => {
  const cells = applied();

  it.each(LAYERS)("of %s name each fault and each limit of its cells, and nothing else", (layer) => {
    const facts = LAYER_FACTS[layer];
    const at = cells.get(layer);
    expect([...facts.faults].sort()).toEqual([...(at?.faults ?? [])].sort());
    expect([...facts.limits].sort()).toEqual([...(at?.limits ?? [])].sort());
  });
});

/**
 * These are the rigs of `docs/rigs.json` that hold the cells of each layer with a lab in this package. A layer has two
 * rigs when a gate starts only a part of its cells: the second rig has the cells with no gate.
 */
const LAYER_RIGS: readonly (readonly [Layer, readonly string[]])[] = [
  ["E1", ["systems.harness", "systems.harness-operations"]],
  ["E2", ["systems.kind", "systems.kind-operations"]],
  ["E3", ["systems.fabric"]],
];

interface RecordRig {
  readonly id: string;
  readonly cells: readonly Readonly<Record<string, readonly string[]>>[];
}

const records = (): readonly RecordRig[] => {
  const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
  return (JSON.parse(text) as { readonly rigs: readonly RecordRig[] }).rigs;
};

/** This function gives the pairs of the rigs, as `fault@layer`, and each environment of their cells. */
const recordPairs = (cells: RecordRig["cells"]): { readonly pairs: readonly string[]; readonly envs: readonly string[] } => {
  const pairs = new Set<string>();
  const envs = new Set<string>();
  for (const cell of cells) {
    for (const env of cell["env"] ?? []) envs.add(env);
    for (const fault of cell["fault"] ?? []) for (const layer of cell["layer"] ?? []) pairs.add(`${fault}@${layer}`);
  }
  return { pairs: [...pairs].sort(), envs: [...envs].sort() };
};

/** This function gives the pairs of the cells of a layer, as `fault@layer`, from `rigTermsOf`. */
const cellPairs = (layer: Layer): readonly string[] => {
  const pairs = new Set<string>();
  const add = (terms: readonly RigTerm[]): void => {
    for (const each of terms) pairs.add(`${each.fault}@${each.layer}`);
  };
  if (layer === "E2") for (const cell of KIND_CATALOG) add(rigTermsOf({ fault: cell.trigger.kind }));
  else for (const cell of ALL) if (layerOf(cell.topology) === layer) add(rigTermsOf(cell));
  return [...pairs].sort();
};

describe("the rig records of each layer", () => {
  const rigs = records();

  // A change of the cells of a layer thus changes its rig in `docs/rigs.json` in the same change, and the coverage of
  // the rig map of rigor follows the cells.
  it.each(LAYER_RIGS)("of %s: the rigs %j name each pair of the cells of the layer, and nothing else", (layer, ids) => {
    const found = rigs.filter((each) => ids.includes(each.id));
    expect(found.map((each) => each.id)).toEqual(ids);
    const { pairs, envs } = recordPairs(found.flatMap((each) => each.cells));
    expect(envs).toEqual([LAYER_RIG_ENV[layer]]);
    expect(pairs).toEqual(cellPairs(layer));
  });
});
