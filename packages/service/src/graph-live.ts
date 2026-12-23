// @mark1russell7/service/graph-live: a graph of nodes that operates, and the live change to another graph.
// The change stops the nodes that left, starts the nodes that came, and starts the nodes with another config again,
// with each node that holds one of them. Each other node keeps its work.

import { buildLeveledDAG } from "@mark1russell7/collections/dag";
import { stronglyConnectedComponents } from "@mark1russell7/collections/graph";
import { canonicalJson } from "@mark1russell7/rigor-generators";
import { errorMessage } from "@mark1russell7/text";
import { type Clock, realClock } from "./clock.ts";
import { codeOf } from "./error-code.ts";
import { type NodeEdge, type ServiceNode, edgesOf } from "./graph.ts";

/** A running node is what the start of a node gives: the value that its dependents get, and its stop. */
export interface RunningNode {
  /** This value goes to each node with a hard or a soft edge to this node. */
  readonly value?: unknown;
  /** This method ends the work of the node. The signal aborts when the time of the stop is over. */
  readonly stop?: ((signal: AbortSignal) => void | Promise<void>) | undefined;
}

/** A node start is what a type gets to start one node. */
export interface NodeStart {
  readonly node: ServiceNode;
  /**
   * These are the values of the dependencies: by slot for a map, and by id for a list. An `after` edge gives no value. A
   * soft dependency that does not operate has no key here.
   */
  readonly deps: Readonly<Record<string, unknown>>;
  /** This signal aborts when the time of the start is over. */
  readonly signal: AbortSignal;
}

/** A node type gives the work of each node with its name. */
export interface NodeType {
  readonly start: (given: NodeStart) => RunningNode | Promise<RunningNode>;
  /** This method gives the problems of the config of a node. A change with a problem is refused before any stop. */
  readonly problems?: ((node: ServiceNode) => readonly string[]) | undefined;
}

/** A graph change is the difference of two lists of nodes, as data. Each id is in one of the five lists. */
export interface GraphChange {
  /** These nodes are only in the old graph. */
  readonly left: readonly string[];
  /** These nodes are only in the new graph. */
  readonly came: readonly string[];
  /** These nodes have another type, another config or other dependencies. */
  readonly changed: readonly string[];
  /** These nodes did not change, but they hold the value of a node that starts. Thus they start again. */
  readonly dependents: readonly string[];
  /** These nodes keep their work. */
  readonly kept: readonly string[];
  /** These are the nodes to stop, in layers: the dependents come first. */
  readonly stop: readonly (readonly string[])[];
  /** These are the nodes to start, in layers: the dependencies come first. */
  readonly start: readonly (readonly string[])[];
}

/** This function gives the cycle through a node, from the node back to it. The members are one component of the graph. */
const cycleOf = (members: readonly string[], edges: ReadonlyMap<string, readonly NodeEdge[]>): string[] => {
  const inside = new Set(members);
  const seen: string[] = [];
  let at = members[0]!;
  while (!seen.includes(at)) {
    seen.push(at);
    // each member of a component has an edge to a member of it
    at = edges.get(at)!.find(({ ref }) => inside.has(ref))!.ref;
  }
  return [...seen.slice(seen.indexOf(at)), at];
};

/**
 * This function gives the problems of a list of nodes, as data. They are two nodes with one id, an edge to an unknown id,
 * and a cycle with its path. A config that is not JSON is a problem too: the function cannot compare two of them.
 */
export const graphProblems = (nodes: readonly ServiceNode[]): string[] => {
  const edges = new Map<string, readonly NodeEdge[]>();
  const problems: string[] = [];
  for (const node of nodes) {
    if (edges.has(node.id)) problems.push(`two nodes have the id ${node.id}`);
    edges.set(node.id, edgesOf(node));
    try {
      canonicalJson(node);
    } catch (error) {
      problems.push(`the config of ${node.id} is not JSON: ${errorMessage(error)}`);
    }
  }
  for (const [id, own] of edges) for (const { ref } of own) if (!edges.has(ref)) problems.push(`${id} depends on ${ref}, which is not a node`);
  for (const members of stronglyConnectedComponents(edges.keys(), (id) => edges.get(id)!.map(({ ref }) => ref)))
    if (members.length > 1 || edges.get(members[0]!)!.some(({ ref }) => ref === members[0]))
      problems.push(`a cycle of dependencies: ${cycleOf(members, edges).join(" -> ")}`);
  return problems;
};

/**
 * This function gives the layers of a list of nodes. Each edge goes from a layer to a lower one, also an `after` edge.
 * Thus the nodes of one layer can start together. It throws an error on a cycle.
 */
export const graphLayers = (nodes: readonly ServiceNode[]): string[][] =>
  buildLeveledDAG(new Map(nodes.map((node) => [node.id, { id: node.id, dependencies: edgesOf(node).map(({ ref }) => ref) }]))).levels.map((level) =>
    level.map(({ id }) => id),
  );

/** This function gives the text of a node for a comparison. The sequence of its fields and the short form of an edge have no effect. */
const comparableNode = (node: ServiceNode): string => {
  const { dependencies: _dependencies, ...config } = node;
  const edges = edgesOf(node);
  // the slots of a map have no sequence
  return canonicalJson({ config, edges: edges.some(({ slot }) => slot !== null) ? edges.sort((a, b) => (a.slot! < b.slot! ? -1 : 1)) : edges });
};

/**
 * This function gives the difference of two lists of nodes. A node starts again when it changed. It also starts again
 * when it has a path of hard and soft edges to a node that starts: it then holds an old value. An `after` edge gives no
 * value, thus it starts nothing again. The lists have the sequence of the graphs.
 *
 * The two lists have no problems (`graphProblems`). The old list can have edges to nodes that it does not have: a node
 * that failed to start is an example.
 */
export const graphChange = (from: readonly ServiceNode[], to: readonly ServiceNode[]): GraphChange => {
  const before = new Map(from.map((node) => [node.id, node]));
  const after = new Map(to.map((node) => [node.id, node]));
  const left = from.filter(({ id }) => !after.has(id)).map(({ id }) => id);
  const came = to.filter(({ id }) => !before.has(id)).map(({ id }) => id);
  const changed = to.filter((node) => before.has(node.id) && comparableNode(before.get(node.id)!) !== comparableNode(node)).map(({ id }) => id);
  const starts = new Set([...came, ...changed]);
  const layers = graphLayers(to);
  // a dependency is in a lower layer than its dependents, thus one pass over the layers finds each path
  for (const id of layers.flat()) if (edgesOf(after.get(id)!).some(({ ref, edge }) => edge !== "after" && starts.has(ref))) starts.add(id);
  const direct = new Set([...came, ...changed]);
  const dependents = to.filter(({ id }) => starts.has(id) && !direct.has(id)).map(({ id }) => id);
  const stops = new Set([...left, ...changed, ...dependents]);
  const only = (ids: ReadonlySet<string>) => (layer: readonly string[]) => layer.filter((id) => ids.has(id));
  const some = (layer: readonly string[]) => layer.length > 0;
  return {
    left,
    came,
    changed,
    dependents,
    kept: to.filter(({ id }) => !starts.has(id)).map(({ id }) => id),
    stop: graphLayers(from).reverse().map(only(stops)).filter(some),
    start: layers.map(only(starts)).filter(some),
  };
};

/**
 * A step result tells the end of one step: `done`, `failed`, `timeout`, or `blocked`. A blocked node did not start,
 * because a hard dependency of it does not operate.
 */
export type StepResult = "done" | "failed" | "timeout" | "blocked";

/** A graph step is the stop or the start of one node in a change. */
export interface GraphStep {
  readonly id: string;
  readonly type: string;
  readonly step: "stop" | "start";
  readonly result: StepResult;
  /** These times are in milliseconds from the start of the change. */
  readonly from: number;
  readonly to: number;
  /** This text is the reason of a step that is not done. */
  readonly why?: string;
}

/** The record of a change tells what a live graph did with one new graph. */
export interface GraphChangeRecord {
  /** This text is the name of the live graph. */
  readonly name: string;
  /**
   * - `done`: the nodes that operate are the nodes of the new graph.
   * - `partial`: one or more steps failed. The next change tries the nodes again that do not operate.
   * - `refused`: the new graph has problems, and the change touched no node.
   */
  readonly outcome: "done" | "partial" | "refused";
  /** These texts are the problems of a refused graph. */
  readonly problems: readonly string[];
  /** This difference is from the nodes that operated, or null for a refused graph. */
  readonly change: GraphChange | null;
  readonly steps: readonly GraphStep[];
  /** This time is the length of the change, in milliseconds. */
  readonly took: number;
}

/** These options make a live graph. */
export interface LiveGraphOptions {
  /** This text is the name of the live graph in its records. */
  readonly name: string;
  /** These are the types of the nodes by their names. */
  readonly types: Readonly<Record<string, NodeType>>;
  readonly clock?: Clock | undefined;
  /** This is the longest time of one start, in milliseconds. The default is 30 s. */
  readonly startLimit?: number | undefined;
  /** This is the longest time of one stop, in milliseconds. The default is 10 s. */
  readonly stopLimit?: number | undefined;
  /** This function gets the record of each change. `graphTelemetry` of the entry `/otel` gives one. */
  readonly record?: ((record: GraphChangeRecord) => void) | undefined;
}

/** A live graph operates the nodes of a graph, and it goes to another graph while they operate. */
export interface LiveGraph {
  readonly name: string;
  /** This method goes to a new graph. Two changes do not overlap: the second one waits for the end of the first one. */
  apply(graph: { readonly nodes: readonly ServiceNode[] }): Promise<GraphChangeRecord>;
  /** This method gives the nodes that operate, in the sequence of their starts. */
  nodes(): readonly ServiceNode[];
  /** This method gives the value of a node that operates, or undefined. */
  value(id: string): unknown;
  /** This method stops each node, in the reverse sequence of the layers. It is the change to a graph with no nodes. */
  stop(): Promise<GraphChangeRecord>;
}

/** The code of the error of a step whose time is over. A code also operates with two copies of this package, and a class does not. */
const STEP_LIMIT = "ERR_STEP_LIMIT";

/**
 * This function makes a live graph with no nodes. `apply` starts the first graph, and each later one changes it.
 *
 * - The stops come before the starts. The stops go from the dependents to the dependencies, and the starts go the other
 *   way. The nodes of one layer go together, and each step has its own time limit.
 * - A step that fails does not end the change. A node that failed to start does not operate, and each node with a hard edge
 *   to it is blocked. The next `apply` tries these nodes again, also with the same graph.
 * - A stop that fails or takes too long is in the record, and the node counts as stopped.
 * - A start that gives its node after its limit gets the stop of that node at once.
 */
export const liveGraph = (options: LiveGraphOptions): LiveGraph => {
  const { name, types } = options;
  const clock = options.clock ?? realClock;
  const running = new Map<string, { readonly node: ServiceNode; readonly live: RunningNode }>();
  let last: Promise<unknown> = Promise.resolve();

  /** This function does one step with its limit. The signal of the step aborts at the limit. */
  const within = async <T>(limit: number, work: (signal: AbortSignal) => T | Promise<T>, late: (value: T) => void): Promise<T> => {
    const controller = new AbortController();
    let over = false;
    const { promise, reject } = Promise.withResolvers<never>();
    const cancel = clock.after(limit, () => {
      over = true;
      const error = Object.assign(new Error(`it took longer than ${limit} ms`), { code: STEP_LIMIT });
      controller.abort(error);
      reject(error);
    });
    const done = (async () => work(controller.signal))();
    // the race takes the first end. A later value goes to `late`, and a later error has no reader
    done.then((value) => (over ? late(value) : undefined), () => {});
    try {
      return await Promise.race([done, promise]);
    } finally {
      cancel();
    }
  };

  const stopOf = (live: RunningNode, late: () => void = () => {}): Promise<void> => within(options.stopLimit ?? 10_000, (signal) => live.stop?.(signal), late);

  const change = async (nodes: readonly ServiceNode[]): Promise<GraphChangeRecord> => {
    const begin = clock.now();
    const problems = [
      ...graphProblems(nodes),
      ...nodes.flatMap((node) => {
        const type = Object.hasOwn(types, node.type) ? types[node.type] : undefined;
        return type === undefined ? [`${node.id} has the unknown type ${node.type}`] : (type.problems?.(node) ?? []).map((problem) => `${node.id}: ${problem}`);
      }),
    ];
    if (problems.length > 0) return { name, outcome: "refused", problems, change: null, steps: [], took: clock.now() - begin };

    const plan = graphChange([...running.values()].map(({ node }) => node), nodes);
    const next = new Map(nodes.map((node) => [node.id, node]));
    const steps: GraphStep[] = [];
    const step = async (node: ServiceNode, kind: GraphStep["step"], work: () => Promise<void>): Promise<void> => {
      const from = clock.now() - begin;
      let result: StepResult = "done";
      let why: string | undefined;
      try {
        await work();
      } catch (error) {
        result = codeOf(error) === STEP_LIMIT ? "timeout" : "failed";
        why = errorMessage(error);
      }
      steps.push({ id: node.id, type: node.type, step: kind, result, from, to: clock.now() - begin, ...(why === undefined ? {} : { why }) });
    };

    for (const layer of plan.stop)
      await Promise.all(
        layer.map((id) => {
          const { node, live } = running.get(id)!;
          return step(node, "stop", () => stopOf(live).finally(() => running.delete(id)));
        }),
      );
    for (const layer of plan.start)
      await Promise.all(
        layer.map(async (id) => {
          const node = next.get(id)!;
          const edges = edgesOf(node).filter(({ edge }) => edge !== "after");
          const gone = edges.filter(({ ref, edge }) => edge === "hard" && !running.has(ref)).map(({ ref }) => ref);
          if (gone.length > 0) {
            const at = clock.now() - begin;
            steps.push({ id, type: node.type, step: "start", result: "blocked", from: at, to: at, why: `it needs ${gone.join(", ")}` });
            return;
          }
          const deps = Object.fromEntries(edges.filter(({ ref }) => running.has(ref)).map(({ slot, ref }) => [slot ?? ref, running.get(ref)!.live.value]));
          await step(node, "start", async () => {
            const live = await within(
              options.startLimit ?? 30_000,
              (signal) => types[node.type]!.start({ node, deps, signal }),
              // nobody waits for this node now, thus the error of its stop has no reader
              (value) => void stopOf(value).catch(() => {}),
            );
            running.set(id, { node, live });
          });
        }),
      );
    // the kept nodes have the record of the new graph, because its short forms can differ
    for (const id of plan.kept) running.set(id, { node: next.get(id)!, live: running.get(id)!.live });
    return { name, outcome: steps.every(({ result }) => result === "done") ? "done" : "partial", problems: [], change: plan, steps, took: clock.now() - begin };
  };

  const apply: LiveGraph["apply"] = ({ nodes }) => {
    const given = [...nodes];
    const mine = last.then(async () => {
      const record = await change(given);
      options.record?.(record);
      return record;
    });
    last = mine.catch(() => {});
    return mine;
  };
  return {
    name,
    apply,
    nodes: () => [...running.values()].map(({ node }) => node),
    value: (id) => running.get(id)?.live.value,
    stop: () => apply({ nodes: [] }),
  };
};
