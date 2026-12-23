// The plan of a service graph (SYS-174): the layers of the start, the caps and the restart rule of each node, and the most
// time of the start and of the stop. The plan is data: a page shows it, and a start does it. The layers come from
// `layers.ts`, on the graph core of collections.

import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import type { NodeProblem, NodeRestart, NodeRun, ResolvedEdge, RestartRule } from "./check.ts";
import type { CheckGraphOptions, GraphCheck } from "./check.ts";
import { checkRecords } from "./check.ts";
import { layering } from "../layers.ts";
import type { NodeCaps, NodeRole, NodeStep } from "./types.ts";
import { capsOf, NODE_STEPS } from "./types.ts";

/** This is the format of a plan. */
export const PLAN_FORMAT = "mark1russell7.service-plan/1";

/**
 * This is the restart rule of a node that states none. A failure restarts the node and each node that uses it, after a delay
 * of 1 s that doubles to 60 s. At most 5 restarts occur in 60 s: the next failure stops the service.
 */
export const NODE_RESTART: NodeRestart = {
  rule: "dependents",
  backoff: { base: 1000, factor: 2, cap: 60_000, jitter: { kind: "subtract", fraction: 0.5 } },
  limit: { restarts: 5, within: { value: 60, unit: "s" } },
};

/** A planned node is one node of a plan, with its layer and each setting that the runner uses. */
export interface PlannedNode {
  readonly id: string;
  readonly type: string;
  readonly role: NodeRole;
  /** The index of its layer: the longest path of dependencies below the node. */
  readonly layer: number;
  readonly edges: readonly ResolvedEdge[];
  /** The caps of its role, with the changes of its type and of its record. */
  readonly caps: NodeCaps;
  readonly restart: NodeRestart;
}

/** A service plan tells how a graph starts and stops, as data. */
export interface ServicePlan {
  readonly format: typeof PLAN_FORMAT;
  readonly name: string;
  /** Each layer has the nodes that start at one time. Each edge goes from a lower layer to a higher layer. */
  readonly layers: readonly (readonly string[])[];
  /** The nodes, in the sequence of the layers. */
  readonly nodes: readonly PlannedNode[];
  /** The most time of the start and of the stop: the sum over the layers of the longest cap of each step. */
  readonly budget: { readonly start: Quantity; readonly stop: Quantity };
}

/** The result of a plan: the plan, or each problem of the graph. */
export type PlanResult = { readonly ok: true; readonly plan: ServicePlan } | { readonly ok: false; readonly problems: readonly NodeProblem[] };

/** This function gives the ids that come before each node: each edge counts, also a soft edge and an edge `after`. */
const needsOf = ({ places, edges }: GraphCheck): Map<string, readonly string[]> =>
  new Map(places.map(({ id }) => [id, [...new Set((edges.get(id) ?? []).map(({ ref }) => ref))]]));

/** This function adds the cycles of a graph to the problems of its records. The path of a cycle is in the problem. */
const checked = (graph: unknown, options: CheckGraphOptions): { readonly check: GraphCheck; readonly problems: readonly NodeProblem[]; readonly layers: string[][] } => {
  const check = checkRecords(graph, options);
  const { layers, cycles } = layering(needsOf(check));
  const at = new Map(check.places.map(({ id, path }) => [id, path]));
  const problems = cycles.map(
    (cycle): NodeProblem => ({
      code: "cycle",
      path: `${at.get(cycle[0]!)}/dependencies`,
      node: cycle[0]!,
      problem: `the nodes need each other: ${[...cycle, cycle[0]!].join(" -> ")}`,
      cycle,
    }),
  );
  return { check, problems: [...check.problems, ...problems], layers };
};

/**
 * This function gives each problem of a graph: the problems of `checkRecords`, and each cycle with its path. It starts
 * nothing, and it does not throw.
 */
export const checkGraph = (graph: unknown, options: CheckGraphOptions): readonly NodeProblem[] => checked(graph, options).problems;

/**
 * This function gives the nodes that a restart of a node stops, in the sequence of the layers. The rule `one` gives the node,
 * `dependents` adds each node that needs it through hard edges, and `all` gives the graph. A drain has the rule `dependents`.
 */
export const touchedNodes = (nodes: readonly PlannedNode[], id: string, rule: RestartRule): readonly string[] => {
  const found = new Set([id]);
  // each node of the plan comes after its dependencies, thus one walk finds each dependent
  if (rule === "dependents") for (const node of nodes) if (node.edges.some(({ ref, edge }) => edge === "hard" && found.has(ref))) found.add(node.id);
  return nodes.filter((node) => rule === "all" || found.has(node.id)).map((node) => node.id);
};

const longest = (nodes: readonly PlannedNode[], step: NodeStep): number => Math.max(0, ...nodes.map(({ caps }) => valueIn(caps[step], "ms")));

/** This function gives the plan of a graph, or its problems. The plan is data, and the function starts nothing. */
export const planGraph = (graph: unknown, options: CheckGraphOptions): PlanResult => {
  const { check, problems, layers } = checked(graph, options);
  if (problems.length > 0) return { ok: false, problems };
  const places = new Map(check.places.map((place) => [place.id, place]));
  const nodes = layers.flatMap((ids, layer) =>
    ids.map((id): PlannedNode => {
      const { type, record } = places.get(id)!;
      const run = (record["run"] ?? {}) as NodeRun;
      return {
        id,
        type: type!.type,
        role: type!.role,
        layer,
        edges: check.edges.get(id) ?? [],
        caps: { ...capsOf(type!), ...run.caps },
        restart: { ...NODE_RESTART, ...run.restart },
      };
    }),
  );
  const sum = (steps: readonly NodeStep[]): Quantity => ({
    value: layers.reduce((total, _, layer) => total + steps.reduce((most, step) => most + longest(nodes.filter((node) => node.layer === layer), step), 0), 0),
    unit: "ms",
  });
  return {
    ok: true,
    plan: { format: PLAN_FORMAT, name: check.name, layers, nodes, budget: { start: sum(NODE_STEPS.slice(0, 3)), stop: sum(NODE_STEPS.slice(3)) } },
  };
};
