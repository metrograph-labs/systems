// The typed builder of a service graph (SYS-176). It makes the records of a graph from TypeScript, and the compiler checks each
// dependency: its id, its slot and the type of its value. A handler gets `deps` with the types of its own dependencies only.
// The result is data and functions, as a graph that comes from a file.

import { GRAPH_FORMAT } from "../graph.ts";
import type { NodeRun } from "./check.ts";
import type { GraphRun, RunGraphOptions, RunnableGraph } from "./runner.ts";
import { runGraph } from "./runner.ts";
import type { HandlerContext, NodeHandler, NodeType, SlotMap, SlotSpec, SlotValue, SoftDependency } from "./types.ts";

/** The nodes of a builder: the type of the value of each node, by its id. */
export type NodeValues = Readonly<Record<string, unknown>>;

/** The names of the slots that a type states, without the slot `*`. */
export type SlotNames<Slots extends SlotMap> = Exclude<
  keyof { [Name in keyof Slots as string extends Name ? never : number extends Name ? never : Name]: true } & string,
  "*"
>;

/** The names of the slots that a node must fill: a hard slot that is not optional. */
export type NeededSlots<Slots extends SlotMap> = {
  [Name in SlotNames<Slots>]: Slots[Name] extends { readonly edge: "soft" } | { readonly optional: true } ? never : Name;
}[SlotNames<Slots>];

/** The type of the value that a slot takes. */
type TakenBy<Spec extends SlotSpec> =
  SlotValue<Spec> extends infer Value ? (Spec extends { readonly edge: "soft" } ? (Value extends SoftDependency<infer Inner> ? Inner : unknown) : Exclude<Value, undefined>) : never;

/** The ids of the nodes whose value a slot takes. */
export type NodesFor<Nodes extends NodeValues, Value> = { [Id in keyof Nodes & string]: Nodes[Id] extends Value ? Id : never }[keyof Nodes & string];

/** A dependency by the name that the node gives it: the id of a node, or the id with a soft edge. */
export type FreeDependency<Nodes extends NodeValues> = (keyof Nodes & string) | { readonly ref: keyof Nodes & string; readonly edge: "hard" | "soft" };

type HasFree<Slots extends SlotMap> = "*" extends keyof Slots ? (string extends SlotNames<Slots> ? false : true) : false;

/** The dependencies that a node can give, by slot. A type with the slot `*` takes each other name too. */
export type DependenciesFor<Nodes extends NodeValues, Slots extends SlotMap> = {
  readonly [Name in NeededSlots<Slots>]: NodesFor<Nodes, TakenBy<Slots[Name]>>;
} & {
  readonly [Name in Exclude<SlotNames<Slots>, NeededSlots<Slots>>]?: NodesFor<Nodes, TakenBy<Slots[Name]>>;
} & (HasFree<Slots> extends true ? { readonly [name: string]: FreeDependency<Nodes> } : unknown);

/** This type refuses a name that is not a slot of the type. */
type OnlySlots<Slots extends SlotMap, Dependencies> =
  HasFree<Slots> extends true ? unknown : { readonly [Name in Exclude<keyof Dependencies, SlotNames<Slots>>]: never };

type RefOf<Dependency> = Dependency extends { readonly ref: infer Ref } ? Ref : Dependency;

type EdgeOf<Slots extends SlotMap, Name, Dependency> = Dependency extends { readonly edge: "soft" }
  ? "soft"
  : Name extends SlotNames<Slots>
    ? Slots[Name] extends { readonly edge: "soft" }
      ? "soft"
      : "hard"
    : "hard";

/** The dependencies that the handler of a node reads: each one that the node gives, with the type of the value of its node. */
export type DepsGiven<Nodes extends NodeValues, Slots extends SlotMap, Dependencies> = {
  readonly [Name in keyof Dependencies]: RefOf<Dependencies[Name]> extends infer Ref extends keyof Nodes
    ? EdgeOf<Slots, Name, Dependencies[Name]> extends "soft"
      ? SoftDependency<Nodes[Ref]>
      : Nodes[Ref]
    : never;
};

/** The fields of a node that are not its config. */
export type NodeParts<Nodes extends NodeValues, Slots extends SlotMap, Event, Dependencies> = {
  /** These nodes start before this node and stop after it. The node gets nothing from them. */
  readonly after?: ReadonlyArray<keyof Nodes & string> | undefined;
  readonly run?: NodeRun | undefined;
} & ([NeededSlots<Slots>] extends [never]
  ? { readonly deps?: Dependencies & OnlySlots<Slots, Dependencies> }
  : { readonly deps: Dependencies & OnlySlots<Slots, Dependencies> }) &
  ([Event] extends [never]
    ? { readonly handler?: undefined }
    : { readonly handler: (context: Event & HandlerContext<DepsGiven<Nodes, Slots, Dependencies>>) => unknown });

/** The rest of the arguments of `node`: a node with no necessary part can leave them out. */
type PartsArgument<Nodes extends NodeValues, Slots extends SlotMap, Event, Dependencies> =
  Record<never, never> extends NodeParts<Nodes, Slots, Event, Dependencies>
    ? [parts?: NodeParts<Nodes, Slots, Event, Dependencies>]
    : [parts: NodeParts<Nodes, Slots, Event, Dependencies>];

/** A built graph has the graph as data, the types and the handlers: the arguments of `runGraph`. */
export interface BuiltGraph {
  readonly graph: RunnableGraph;
  readonly types: readonly NodeType[];
  readonly handlers: Readonly<Record<string, NodeHandler>>;
}

/** A graph builder adds one node at a time. Each call gives a new builder, and the builder before it does not change. */
export interface GraphBuilder<Nodes extends NodeValues> {
  /**
   * This method adds a node. A dependency names a node that is in the builder already, thus a built graph has no cycle. The
   * compiler refuses a slot that the type does not have, an empty hard slot and a node with a wrong value.
   */
  node<const Id extends string, Config, Value, Slots extends SlotMap, Event, const Dependencies extends DependenciesFor<Nodes, Slots> = DependenciesFor<Nodes, Slots>>(
    id: Id extends keyof Nodes ? never : Id,
    type: NodeType<Config, Value, Slots, Event>,
    config: NoInfer<Config>,
    ...parts: PartsArgument<Nodes, Slots, Event, Dependencies>
  ): GraphBuilder<Nodes & Readonly<Record<Id, Value>>>;
  /** This method gives the graph as data, with its types and its handlers. */
  build(): BuiltGraph;
  /** This method starts the graph, as `runGraph` does. */
  run(options?: Omit<RunGraphOptions, "types" | "handlers">): GraphRun;
}

/** The settings of a built graph: the rules of its shutdown. */
export type BuiltGraphSettings = Pick<RunnableGraph, "shutdown">;

const builder = (name: string, settings: BuiltGraphSettings, built: Omit<BuiltGraph, "graph">, nodes: RunnableGraph["nodes"]): GraphBuilder<NodeValues> => {
  const build = (): BuiltGraph => ({ graph: { format: GRAPH_FORMAT, name, ...settings, nodes }, ...built });
  return {
    node(id, type, config, ...[parts]) {
      const { deps, after, run, handler } = (parts ?? {}) as {
        readonly deps?: Readonly<Record<string, unknown>>;
        readonly after?: readonly string[];
        readonly run?: NodeRun;
        readonly handler?: NodeHandler;
      };
      const erased = type as unknown as NodeType;
      const known = built.types.find((each) => each.type === type.type);
      if (known !== undefined && known !== erased) throw new Error(`the graph ${name} has two node types with the name ${JSON.stringify(type.type)}: make the type one time and use it for each node`);
      // an edge `after` gives no value, thus its name in the map is only a label
      const before = Object.fromEntries((after ?? []).map((ref) => [`after ${ref}`, { ref, edge: "after" }]));
      const record = { ...config, id, type: type.type, dependencies: { ...deps, ...before }, ...(run === undefined ? {} : { run }) };
      return builder(
        name,
        settings,
        {
          types: known === undefined ? [...built.types, erased] : built.types,
          handlers: handler === undefined ? built.handlers : { ...built.handlers, [id]: handler },
        },
        [...nodes, record as unknown as RunnableGraph["nodes"][number]],
      ) as never;
    },
    build,
    run: (options = {}) => {
      const { graph, ...rest } = build();
      return runGraph(graph, { ...options, ...rest });
    },
  };
};

/**
 * This function starts a typed service graph: `serviceGraph("shop").node("db", mongo, config).node("orders", route, config, { deps, handler })`.
 * `build()` gives the graph as data, and `run()` starts it.
 */
export const serviceGraph = (name: string, settings: BuiltGraphSettings = {}): GraphBuilder<Readonly<Record<never, unknown>>> =>
  builder(name, settings, { types: [], handlers: {} }, []) as unknown as GraphBuilder<Readonly<Record<never, unknown>>>;
