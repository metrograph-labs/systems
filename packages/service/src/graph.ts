import type { Check, Controller, Dependency, ServiceDescription, Transport } from "./description.ts";
import { FORMAT } from "./description.ts";
import type { Limiter } from "./limiter/policy.ts";

/**
 * This is the format of a service as a graph: a list of nodes. A client, a server, a group of
 * routes, a check and a limiter are all nodes, and the edges are the dependencies of each node.
 * The settings of the whole process (its policies and its shutdown) are not a part, thus they
 * stay beside the nodes. The format `mark1russell7.service/1` converts to it with no loss.
 */
export const GRAPH_FORMAT = "mark1russell7.service/2";

/**
 * An edge kind tells what a dependency does for the node that names it:
 * - `hard` orders the start, gives the dependency to the node, and gates its readiness.
 * - `soft` orders the start and gives the dependency to the node, but it does not gate the
 *   readiness. A cache is an example.
 * - `after` only orders the start. The node gets nothing from it.
 */
export type EdgeKind = "hard" | "soft" | "after";

/** These are the kinds of an edge. */
export const EDGE_KINDS: readonly EdgeKind[] = ["hard", "soft", "after"];

/** A node reference names a node by its id, with the kind of the edge. Without a kind, the edge is `hard`. */
export interface NodeReference {
  readonly ref: string;
  readonly edge?: EdgeKind | undefined;
}

/**
 * The dependencies of a node are a list, or a map of named slots. A node uses a map when it
 * tells two dependencies apart, for example two databases. An id alone is a `hard` edge.
 */
export type NodeDependencies =
  | ReadonlyArray<string | NodeReference>
  | Readonly<Record<string, string | NodeReference>>;

/**
 * A service node is one part of a service: an id, a type and its dependencies. The entry `/graph-runner`
 * reads its own settings of a node from the field `run`. Each other field is the config of its type.
 */
export interface ServiceNode {
  /** This id is unique in the service. Other nodes name it. */
  readonly id: string;
  readonly type: string;
  /** These are the nodes that it depends on. Without a declaration, it depends on none. */
  readonly dependencies?: NodeDependencies | undefined;
  readonly [field: string]: unknown;
}

/** A service graph is a service as a list of nodes, as data. */
export interface ServiceGraph {
  /** This text is the name and the version of the format. */
  readonly format: typeof GRAPH_FORMAT;
  /** This text is the name of the service. */
  readonly name: string;
  /** This flag tells if a part joined after the start, as in a service description. */
  readonly partial: boolean;
  /** These are the parts of the service, each with its type and its dependencies. */
  readonly nodes: readonly ServiceNode[];
  /** These are the policies of the probes: the readiness, the liveness and the startup. */
  readonly policies: ServiceDescription["policies"];
  /** These are the declared edges between two policies. */
  readonly couplings: ServiceDescription["couplings"];
  /** This record is the shutdown: its phases, its bounds and its triggers. */
  readonly shutdown: ServiceDescription["shutdown"];
}

/** A node edge is one dependency of a node, in the one form that a list and a map both have. */
export interface NodeEdge {
  /** This name is the slot of a map, or null for a dependency of a list. */
  readonly slot: string | null;
  readonly ref: string;
  readonly edge: EdgeKind;
}

const edgeOf = (slot: string | null, given: string | NodeReference): NodeEdge =>
  typeof given === "string" ? { slot, ref: given, edge: "hard" } : { slot, ref: given.ref, edge: given.edge ?? "hard" };

/** This function gives the edges of a node, in their sequence. A list and a map give the same form. */
export const edgesOf = (node: ServiceNode): NodeEdge[] => {
  const given = node.dependencies;
  if (given === undefined) return [];
  // the type guard of an array does not narrow a readonly array
  if (Array.isArray(given)) return (given as ReadonlyArray<string | NodeReference>).map((each) => edgeOf(null, each));
  return Object.entries(given as Readonly<Record<string, string | NodeReference>>).map(([slot, each]) => edgeOf(slot, each));
};

/** A v1 node type is a type that the converter gives: one for each kind of part of the format v1. */
export type V1NodeType = "dependency" | "limiter" | Transport["kind"] | "controller" | "check";

/**
 * A node shape tells what a node of a v1 type can have. The format v1 has a place for these
 * fields and edges only, thus the converter back refuses each other one.
 */
interface NodeShape {
  readonly fields: readonly string[];
  readonly optional: readonly string[];
  /** This text is the form of its dependencies: none, a list, or a map with this one slot. */
  readonly dependencies: "none" | "list" | { readonly slot: string };
  readonly edge: EdgeKind;
}

const TRANSPORT: NodeShape = { fields: ["name", "knobs"], optional: [], dependencies: "none", edge: "hard" };
const SHAPES: Readonly<Record<V1NodeType, NodeShape>> = {
  dependency: { fields: ["name", "system", "knobs", "operations"], optional: [], dependencies: "none", edge: "hard" },
  // the store of a limiter and the subject of a check gate no readiness of their own
  limiter: { fields: ["name", "key", "policy", "store", "evict"], optional: [], dependencies: { slot: "store" }, edge: "soft" },
  server: TRANSPORT,
  consumer: TRANSPORT,
  worker: TRANSPORT,
  controller: { fields: ["name", "routes"], optional: ["patterns"], dependencies: "list", edge: "hard" },
  check: { fields: ["name", "step", "ownConnection", "gates", "poll"], optional: ["marks"], dependencies: { slot: "examines" }, edge: "soft" },
};

/** These are the node types that the converter gives, in the sequence of the nodes of a graph. */
export const V1_NODE_TYPES: readonly V1NodeType[] = ["dependency", "limiter", "server", "consumer", "worker", "controller", "check"];

/**
 * This function gives the id of a part of v1: its type and its name. In v1, a dependency and a
 * check can have the same name, thus the name alone is not an id.
 */
export const nodeId = (type: V1NodeType, name: string): string => `${type}/${name}`;

/**
 * This function converts a service description to a graph, with no loss. `descriptionOf` converts
 * it back. It adds no edge that the description does not have:
 * - A controller has a `hard` edge to each dependency that it uses, in a list.
 * - A check has a `soft` edge to the dependency that it examines, in the slot `examines`.
 * - A limiter with a shared store has a `soft` edge to that dependency, in the slot `store`.
 */
export const graphOf = (description: ServiceDescription): ServiceGraph => {
  const on = (name: string): string => nodeId("dependency", name);
  const nodes: ServiceNode[] = [
    ...description.dependencies.map((entry) => ({ ...entry, id: on(entry.name), type: "dependency" })),
    ...(description.limiters ?? []).map((entry): ServiceNode => {
      const node = { ...entry, id: nodeId("limiter", entry.name), type: "limiter" };
      if (entry.store.kind === "local") return node;
      // the edge holds the name of the store, thus the config does not hold it too
      const { dependency, ...store } = entry.store;
      return { ...node, store, dependencies: { store: { ref: on(dependency), edge: "soft" } } };
    }),
    ...description.transports.map(({ kind, ...entry }) => ({ ...entry, id: nodeId(kind, entry.name), type: kind })),
    ...description.controllers.map(({ requires, ...entry }) => ({
      ...entry,
      id: nodeId("controller", entry.name),
      type: "controller",
      dependencies: requires.map(on),
    })),
    ...description.checks.map(({ dependency, ...entry }): ServiceNode => ({
      ...entry,
      id: nodeId("check", entry.name),
      type: "check",
      ...(dependency === null ? {} : { dependencies: { examines: { ref: on(dependency), edge: "soft" } } }),
    })),
  ];
  return {
    format: GRAPH_FORMAT,
    name: description.name,
    partial: description.partial,
    nodes,
    policies: description.policies,
    couplings: description.couplings,
    shutdown: description.shutdown,
  };
};

const isV1Type = (type: string): type is V1NodeType => Object.hasOwn(SHAPES, type);

/** This function gives the problems of a node that the format v1 has no place for. */
const nodeProblems = (node: ServiceNode, byId: ReadonlyMap<string, ServiceNode>): string[] => {
  if (!isV1Type(node.type)) return [`node ${node.id} has the type ${node.type}, which the format v1 does not have`];
  const shape = SHAPES[node.type];
  const problems: string[] = [];
  const known = new Set(["id", "type", "dependencies", ...shape.fields, ...shape.optional]);
  for (const field of shape.fields) if (node[field] === undefined) problems.push(`node ${node.id} has no field ${field}`);
  for (const field of Object.keys(node))
    if (!known.has(field)) problems.push(`node ${node.id} has the field ${field}, which the format v1 does not have`);
  for (const { slot, ref, edge } of edgesOf(node)) {
    const place = shape.dependencies === "none" ? undefined : shape.dependencies === "list" ? null : shape.dependencies.slot;
    if (place === undefined) problems.push(`node ${node.id} depends on ${ref}, but a ${node.type} of the format v1 has no dependencies`);
    else if (slot !== place) problems.push(`node ${node.id} depends on ${ref} in ${slot === null ? "a list" : `the slot ${slot}`}, not in ${place === null ? "a list" : `the slot ${place}`}`);
    else if (edge !== shape.edge) problems.push(`node ${node.id} has the ${edge} edge to ${ref}, but the format v1 has only a ${shape.edge} edge there`);
    const target = byId.get(ref);
    if (target === undefined) problems.push(`node ${node.id} depends on ${ref}, which is not a node`);
    else if (target.type !== "dependency") problems.push(`node ${node.id} depends on ${ref}, which is a ${target.type}, not a dependency`);
  }
  if (node.type === "limiter") {
    const store = node["store"] as { readonly kind?: unknown } | undefined;
    if (store?.kind === "shared" && edgesOf(node).length === 0) problems.push(`node ${node.id} has a shared store, but no dependency in the slot store`);
    if (store?.kind === "local" && edgesOf(node).length > 0) problems.push(`node ${node.id} has a local store and a dependency in the slot store`);
  }
  return problems;
};

/**
 * This function converts a graph back to a service description. The format v1 has fewer forms
 * than a graph. Thus the function refuses a graph with a part that v1 has no place for, and the
 * error names each part. It does not drop a part in silence. An empty list of limiters comes back
 * as no list, which has the same meaning.
 */
export const descriptionOf = (graph: ServiceGraph): ServiceDescription => {
  const byId = new Map<string, ServiceNode>();
  const problems: string[] = [];
  if (graph.format !== GRAPH_FORMAT) problems.push(`the format is ${String(graph.format)}, not ${GRAPH_FORMAT}`);
  for (const node of graph.nodes) {
    if (byId.has(node.id)) problems.push(`two nodes have the id ${node.id}`);
    byId.set(node.id, node);
  }
  for (const node of graph.nodes) problems.push(...nodeProblems(node, byId));
  if (problems.length > 0) throw new Error(`${graph.name}: ${problems.join("; ")}`);

  // the problems above are empty, thus each edge goes to a node of the type dependency with a name
  const targets = (node: ServiceNode): string[] => edgesOf(node).map(({ ref }) => byId.get(ref)!["name"] as string);
  /** This function gives the config of each node of the types, in the sequence of the graph. */
  const parts = <Part>(types: readonly V1NodeType[], part: (config: Readonly<Record<string, unknown>>, node: ServiceNode) => unknown): Part[] =>
    graph.nodes
      .filter((node) => (types as readonly string[]).includes(node.type))
      .map((node) => {
        const { id: _id, type: _type, dependencies: _dependencies, ...config } = node;
        return part(config, node) as Part;
      });
  const limiters = parts<Limiter>(["limiter"], (config, node) => {
    const [dependency] = targets(node);
    return dependency === undefined ? config : { ...config, store: { ...(config["store"] as object), dependency } };
  });
  return {
    format: FORMAT,
    name: graph.name,
    partial: graph.partial,
    transports: parts<Transport>(["server", "consumer", "worker"], (config, node) => ({ ...config, kind: node.type })),
    dependencies: parts<Dependency>(["dependency"], (config) => config),
    controllers: parts<Controller>(["controller"], (config, node) => ({ ...config, requires: targets(node) })),
    checks: parts<Check>(["check"], (config, node) => ({ ...config, dependency: targets(node)[0] ?? null })),
    ...(limiters.length === 0 ? {} : { limiters }),
    policies: graph.policies,
    couplings: graph.couplings,
    shutdown: graph.shutdown,
  };
};
