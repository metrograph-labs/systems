// The check of the records of a service graph against the types (SYS-173, SYS-174), with no start. Each problem has the
// JSON Pointer of the bad field in the graph. The input is data from outside, thus the check reads it as an unknown value
// and does not throw.

import { isOk } from "@mark1russell7/optional";
import { isRecord } from "@mark1russell7/optional/read";
import { pointerText } from "@mark1russell7/optional/schema";
import { convertible, isQuantity, valueIn } from "@mark1russell7/quantity";
import type { Backoff } from "../backoff.ts";
import { backoffProblems } from "../backoff.ts";
import type { EdgeKind } from "../graph.ts";
import { EDGE_KINDS, GRAPH_FORMAT } from "../graph.ts";
import type { NodeCaps, NodeType, SlotSpec, TypeRegistry } from "./types.ts";
import { NODE_STEPS } from "./types.ts";

/** The kinds of a problem of a graph. */
export type NodeProblemCode =
  | "format"
  | "record"
  | "duplicate-id"
  | "unknown-type"
  | "config"
  | "run"
  | "unknown-node"
  | "unknown-slot"
  | "wrong-kind"
  | "wrong-edge"
  | "empty-slot"
  | "no-handler"
  | "cycle";

/** A node problem is one reason that a graph cannot start, with the place of the bad field. */
export interface NodeProblem {
  readonly code: NodeProblemCode;
  /** The JSON Pointer (RFC 6901) of the bad field in the graph, for example `/nodes/2/url`. */
  readonly path: string;
  /** The id of the node, or null for a problem of the graph. */
  readonly node: string | null;
  readonly problem: string;
  /** The members of a cycle: each node needs the next node, and the last node needs the first node. Only the code `cycle` has it. */
  readonly cycle?: readonly string[] | undefined;
}

/** The rule of a restart: which nodes a failure of a node restarts. */
export type RestartRule = "one" | "dependents" | "all";

/** These are the rules of a restart. */
export const RESTART_RULES: readonly RestartRule[] = ["one", "dependents", "all"];

/**
 * A node restart tells what a failure of the node does. `one` restarts the node. `dependents` also restarts each node that
 * uses it, in the sequence of the layers. `all` restarts the graph. A failure past the limit stops the service.
 */
export interface NodeRestart {
  readonly rule: RestartRule;
  /** This policy gives the delay before each restart. Its times are in milliseconds. */
  readonly backoff: Backoff;
  /** At most `restarts` restarts occur in each window `within`. */
  readonly limit: { readonly restarts: number; readonly within: { readonly value: number; readonly unit: string } };
}

/** The settings of a node for the runner, in the field `run` of its record. They are not a part of the config of its type. */
export interface NodeRun {
  readonly caps?: Partial<NodeCaps> | undefined;
  readonly restart?: Partial<NodeRestart> | undefined;
}

/** A resolved edge is one dependency of a node with its slot and its edge. */
export interface ResolvedEdge {
  /** This name is the slot of the type. An edge `after` has the slot null, because the node gets nothing from it. */
  readonly slot: string | null;
  /** This name is the field of `deps` that has the value. An edge `after` has the name null. */
  readonly name: string | null;
  readonly ref: string;
  readonly edge: EdgeKind;
}

/** A reference is one dependency of a record, before the match with a slot. */
interface Reference {
  readonly path: string;
  readonly name: string | null;
  readonly ref: string;
  readonly edge: EdgeKind | undefined;
}

/** The fields of a node that are not a part of the config of its type. */
const OWN_FIELDS: ReadonlySet<string> = new Set(["id", "type", "dependencies", "run"]);

/** This function gives the config of a node: each field that has a value and that is not `id`, `type`, `dependencies` or `run`. */
export const configOf = (node: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(node).filter(([field, value]) => !OWN_FIELDS.has(field) && value !== undefined));

/** The parts of a check of one node: its problems, and its edges when the slots have no problem. */
interface NodeCheckResult {
  readonly problems: readonly NodeProblem[];
  readonly edges: readonly ResolvedEdge[];
}

/** The place of a node in a check: its record, its id, its type and its pointer. */
export interface NodePlace {
  readonly record: Readonly<Record<string, unknown>>;
  readonly id: string;
  /** The type of the node, or undefined for a type that the registry does not have. */
  readonly type: NodeType | undefined;
  readonly path: string;
}

/** This function reads the references of a record. A wrong reference is a problem, and the function leaves it out. */
const referencesOf = (place: NodePlace, problems: NodeProblem[]): Reference[] => {
  const given = place.record["dependencies"];
  const at = `${place.path}/dependencies`;
  if (given === undefined) return [];
  const list = Array.isArray(given);
  if (!list && !isRecord(given)) {
    problems.push({ code: "record", path: at, node: place.id, problem: "the dependencies are not a list or a map" });
    return [];
  }
  const found: Reference[] = [];
  for (const [key, each] of Object.entries(given)) {
    const path = `${place.path}${pointerText(["dependencies", key])}`;
    const reference: unknown = typeof each === "string" ? { ref: each } : each;
    if (!isRecord(reference) || typeof reference["ref"] !== "string") {
      problems.push({ code: "record", path, node: place.id, problem: "the dependency is not an id or a record with the field ref" });
      continue;
    }
    const edge = reference["edge"];
    if (edge !== undefined && !(EDGE_KINDS as readonly unknown[]).includes(edge)) {
      problems.push({ code: "wrong-edge", path: `${path}/edge`, node: place.id, problem: `the edge ${String(edge)} is not one of ${EDGE_KINDS.join(", ")}` });
      continue;
    }
    found.push({ path, name: list ? null : key, ref: reference["ref"], edge: edge as EdgeKind | undefined });
  }
  return found;
};

const gives = (type: NodeType, slot: SlotSpec): boolean => slot.kind === undefined || (type.provides ?? []).includes(slot.kind);

const own = <T>(record: Readonly<Record<string, T>>, name: string): T | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

/**
 * This function gives each reference of a node its slot. A name of a map is the name of a slot, or a name for the slot `*`.
 * A dependency of a list goes to the first empty slot whose kind its type gives, and then to the slot `*`.
 */
const slotsOf = (place: NodePlace, target: (id: string) => NodePlace | undefined, problems: NodeProblem[]): ResolvedEdge[] => {
  const slots = place.type?.slots ?? {};
  const rest = own(slots, "*");
  const edges: ResolvedEdge[] = [];
  const filled = new Set<string>();
  for (const { path, name, ref, edge } of referencesOf(place, problems)) {
    const to = target(ref);
    if (to === undefined) {
      problems.push({ code: "unknown-node", path, node: place.id, problem: `the node ${JSON.stringify(ref)} is not in the graph` });
      continue;
    }
    if (edge === "after") {
      edges.push({ slot: null, name: null, ref, edge });
      continue;
    }
    // without a type, the type is the problem: the slots tell nothing more
    if (place.type === undefined || to.type === undefined) continue;
    const kinds = to.type.provides ?? [];
    let slot = name ?? Object.keys(slots).find((each) => each !== "*" && !filled.has(each) && slots[each]!.kind !== undefined && gives(to.type!, slots[each]!));
    const field = slot ?? ref;
    if (slot === undefined || (slot !== "*" && own(slots, slot) === undefined)) slot = rest === undefined ? undefined : "*";
    if (slot === undefined || (slot === "*" && name === "*")) {
      const names = Object.keys(slots).filter((each) => each !== "*");
      const has = names.length === 0 ? `the type ${place.type.type} has no slots` : `the type ${place.type.type} has the slots ${names.join(", ")}`;
      const what = name === null ? `no empty slot takes the node ${JSON.stringify(ref)} of the type ${to.type.type}` : `the slot ${JSON.stringify(name)} is unknown`;
      problems.push({ code: "unknown-slot", path, node: place.id, problem: `${what}: ${has}` });
      continue;
    }
    const spec = own(slots, slot)!;
    if (!gives(to.type, spec)) {
      const has = kinds.length === 0 ? "gives no kind" : `gives ${kinds.join(", ")}`;
      problems.push({ code: "wrong-kind", path, node: place.id, problem: `the slot ${field} takes the kind ${spec.kind}, and the node ${JSON.stringify(ref)} of the type ${to.type.type} ${has}` });
      continue;
    }
    if (edge === "soft" && spec.edge !== "soft" && slot !== "*") {
      problems.push({ code: "wrong-edge", path: `${path}/edge`, node: place.id, problem: `the slot ${field} is hard: the node needs its value, thus the edge cannot be soft` });
      continue;
    }
    if (filled.has(field)) {
      problems.push({ code: "unknown-slot", path, node: place.id, problem: `the slot ${field} has two dependencies` });
      continue;
    }
    filled.add(field);
    edges.push({ slot, name: field, ref, edge: edge ?? spec.edge ?? "hard" });
  }
  for (const [name, spec] of Object.entries(slots)) {
    if (name === "*" || filled.has(name) || spec.edge === "soft" || spec.optional === true) continue;
    const at = `${place.path}${pointerText(["dependencies", name])}`;
    // a slot with a wrong dependency has its problem already
    if (problems.some(({ path }) => path === at || path.startsWith(`${at}/`))) continue;
    problems.push({ code: "empty-slot", path: at, node: place.id, problem: `the hard slot ${name}${spec.kind === undefined ? "" : ` of the kind ${spec.kind}`} is empty` });
  }
  return edges;
};

const isTime = (value: unknown): boolean => isQuantity(value) && convertible(value.unit, "ms") && Number.isFinite(valueIn(value, "ms")) && valueIn(value, "ms") > 0;

/** This function gives the problems of the settings of a node for the runner. */
const runProblems = (place: NodePlace): NodeProblem[] => {
  const run = place.record["run"];
  const problems: NodeProblem[] = [];
  const refuse = (path: readonly string[], problem: string): void =>
    void problems.push({ code: "run", path: `${place.path}${pointerText(["run", ...path])}`, node: place.id, problem });
  if (run === undefined) return problems;
  if (!isRecord(run)) {
    refuse([], "the settings of the runner are not a record");
    return problems;
  }
  for (const field of Object.keys(run)) if (field !== "caps" && field !== "restart") refuse([field], `the runner has no setting ${field}`);
  const caps = run["caps"];
  if (caps !== undefined && !isRecord(caps)) refuse(["caps"], "the caps are not a record of steps");
  if (isRecord(caps))
    for (const [step, cap] of Object.entries(caps)) {
      if (!(NODE_STEPS as readonly string[]).includes(step)) refuse(["caps", step], `the step ${step} is not one of ${NODE_STEPS.join(", ")}`);
      else if (!isTime(cap)) refuse(["caps", step], `the cap of ${step} is not a time above zero`);
    }
  const restart = run["restart"];
  if (restart !== undefined && !isRecord(restart)) refuse(["restart"], "the restart is not a record");
  if (isRecord(restart)) {
    for (const field of Object.keys(restart)) if (!["rule", "backoff", "limit"].includes(field)) refuse(["restart", field], `the restart has no setting ${field}`);
    const { rule, backoff, limit } = restart;
    if (rule !== undefined && !(RESTART_RULES as readonly unknown[]).includes(rule)) refuse(["restart", "rule"], `the rule ${String(rule)} is not one of ${RESTART_RULES.join(", ")}`);
    if (backoff !== undefined) {
      if (!isRecord(backoff) || typeof backoff["base"] !== "number") refuse(["restart", "backoff"], "the backoff is not a record with a base in milliseconds");
      else for (const problem of backoffProblems(backoff as unknown as Backoff)) refuse(["restart", "backoff"], problem);
    }
    if (limit !== undefined) {
      if (!isRecord(limit)) refuse(["restart", "limit"], "the limit is not a record");
      else {
        if (!(Number.isInteger(limit["restarts"]) && (limit["restarts"] as number) >= 0)) refuse(["restart", "limit", "restarts"], "the restarts are not a whole number from 0");
        if (!isTime(limit["within"])) refuse(["restart", "limit", "within"], "the window of the limit is not a time above zero");
      }
    }
  }
  return problems;
};

/** This function gives the problems of the config of a node: each field that the schema refuses, and then the rules of the type. */
const configProblems = (place: NodePlace): NodeProblem[] => {
  const { type, id, path } = place;
  if (type === undefined) return [];
  const config = configOf(place.record);
  const read = type.accepts(config);
  if (!isOk(read))
    return read.error.map(({ pointer, expected, found }) => ({ code: "config", path: `${path}${pointer}`, node: id, problem: `the config needs ${expected}, and it has ${found}` }));
  return (type.problems?.(config, id) ?? []).map((problem) => ({ code: "config", path, node: id, problem }));
};

/**
 * This function checks one node: its type, its config, its settings and its slots. `target` gives the place of a node by its
 * id. `handlers` gives the names of the handlers of the program, or undefined for a check with no program.
 */
const checkNode = (place: NodePlace, target: (id: string) => NodePlace | undefined, handlers?: ReadonlySet<string>): NodeCheckResult => {
  const problems: NodeProblem[] = [];
  if (place.type === undefined)
    problems.push({ code: "unknown-type", path: `${place.path}/type`, node: place.id, problem: `the type ${JSON.stringify(place.record["type"])} is not a type of the program` });
  problems.push(...configProblems(place), ...runProblems(place));
  const edges = slotsOf(place, target, problems);
  if (place.type?.handler === true && handlers !== undefined && !handlers.has(place.id))
    problems.push({ code: "no-handler", path: place.path, node: place.id, problem: `the program gives no handler for the node, and the type ${place.type.type} needs one` });
  return { problems, edges };
};

/** The records of a graph after the read: each node that has an id, and the problems of the others. */
interface GraphPlaces {
  readonly places: readonly NodePlace[];
  readonly problems: readonly NodeProblem[];
}

/** This function reads the nodes of a graph from an unknown value. A node with no id, and the second node of an id, are problems. */
const placesOf = (nodes: unknown, types: TypeRegistry): GraphPlaces => {
  const problems: NodeProblem[] = [];
  const places: NodePlace[] = [];
  if (!Array.isArray(nodes)) return { places, problems: [{ code: "record", path: "/nodes", node: null, problem: "the nodes are not a list" }] };
  const seen = new Set<string>();
  nodes.forEach((record: unknown, index) => {
    const path = `/nodes/${index}`;
    if (!isRecord(record)) return void problems.push({ code: "record", path, node: null, problem: "the node is not a record" });
    const { id, type } = record;
    if (typeof id !== "string" || id === "") return void problems.push({ code: "record", path: `${path}/id`, node: null, problem: "the id is not a text with characters" });
    if (seen.has(id)) return void problems.push({ code: "duplicate-id", path: `${path}/id`, node: id, problem: `two nodes have the id ${JSON.stringify(id)}` });
    seen.add(id);
    places.push({ record, id, path, type: typeof type === "string" ? types.get(type) : undefined });
  });
  return { places, problems };
};

/** The options of a check of a graph. */
export interface CheckGraphOptions {
  readonly types: TypeRegistry;
  /** These names are the nodes that the program has a handler for. Without them, the check does not examine the handlers. */
  readonly handlers?: Iterable<string> | undefined;
}

/** The result of a check of the records of a graph: its problems, and each node with its edges. */
export interface GraphCheck {
  readonly name: string;
  readonly problems: readonly NodeProblem[];
  readonly places: readonly NodePlace[];
  /** The edges of each node, by the id of the node. */
  readonly edges: ReadonlyMap<string, readonly ResolvedEdge[]>;
}

/**
 * This function checks the records of a graph against the types: the format, each type, each config, each setting and each
 * slot. It starts nothing, and it does not throw. The graph can come from a file or from a request.
 */
export const checkRecords = (graph: unknown, { types, handlers }: CheckGraphOptions): GraphCheck => {
  if (!isRecord(graph))
    return { name: "", problems: [{ code: "format", path: "", node: null, problem: "the graph is not a record" }], places: [], edges: new Map() };
  const problems: NodeProblem[] = [];
  const name = graph["name"];
  if (graph["format"] !== GRAPH_FORMAT)
    problems.push({ code: "format", path: "/format", node: null, problem: `the format is ${JSON.stringify(graph["format"]) ?? "absent"}, not ${GRAPH_FORMAT}` });
  if (typeof name !== "string" || name === "") problems.push({ code: "record", path: "/name", node: null, problem: "the name is not a text with characters" });
  const read = placesOf(graph["nodes"], types);
  problems.push(...read.problems);
  const byId = new Map(read.places.map((place) => [place.id, place]));
  const given = handlers === undefined ? undefined : new Set(handlers);
  const edges = new Map<string, readonly ResolvedEdge[]>();
  for (const place of read.places) {
    const checked = checkNode(place, (id) => byId.get(id), given);
    problems.push(...checked.problems);
    edges.set(place.id, checked.edges);
  }
  for (const id of given ?? []) if (!byId.has(id)) problems.push({ code: "no-handler", path: "/nodes", node: id, problem: `the program has a handler for ${JSON.stringify(id)}, which is not a node` });
  return { name: typeof name === "string" ? name : "", problems, places: read.places, edges };
};
