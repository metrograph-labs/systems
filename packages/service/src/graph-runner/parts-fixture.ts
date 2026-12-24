// The rig of the tests of a graph runner: a graph of parts that write each step in a log, on a clock and a process of the test.

import fc from "fast-check";
import { GRAPH_FORMAT } from "../graph.ts";
import type { FakeClock } from "../testing.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import type { RestartRule } from "./check.ts";
import type { GraphRecord } from "./records.ts";
import type { GraphRun, RunGraphOptions, RunnableGraph } from "./runner.ts";
import { runGraph } from "./runner.ts";
import type { NodeStep, NodeType } from "./types.ts";
import { defineType, slot } from "./types.ts";

export type Edge = "hard" | "soft" | "after";

/** One node of a graph of parts, in short. */
export interface Row {
  readonly id: string;
  readonly deps: ReadonlyArray<readonly [ref: string, edge: Edge]>;
  readonly run?: object;
  /** This number is the config of the part. */
  readonly size?: number;
}

/** Random graphs: each node depends only on nodes before it, thus no graph has a cycle. */
export const rows: fc.Arbitrary<Row[]> = fc
  .array(fc.array(fc.tuple(fc.nat(40), fc.constantFrom<Edge>("hard", "hard", "soft", "after")), { maxLength: 3 }), { minLength: 1, maxLength: 10 })
  .map((all) => all.map((deps, at) => ({ id: `n${at}`, deps: at === 0 ? [] : deps.map(([to, edge]) => [`n${to % at}`, edge] as const) })));

/** This function gives a time in seconds. */
export const s = (value: number): { readonly value: number; readonly unit: "s" } => ({ value: value, unit: "s" });
/** A rule with a fixed delay of 1 s. */
export const rule = (name: RestartRule, restarts = 5): object => ({ restart: { rule: name, backoff: { base: 1000, factor: 1, jitter: { kind: "none" } }, limit: { restarts, within: s(60) } } });

/** The value of a node of the rig. */
export interface Part {
  readonly id: string;
  /** The number of the life of the node: a handle of an old life has an old number. */
  readonly life: number;
  readonly size: number | undefined;
  readonly deps: Readonly<Record<string, unknown>>;
  /** The ids of the graph of today, by the list of the context. */
  readonly nodes: readonly string[];
  fail(error: unknown): void;
}

/** The nodes of a graph from its short form. A dependency `at` has the slot `d<at>`. */
export const nodesOf = (graph: readonly Row[]): RunnableGraph["nodes"] =>
  graph.map(({ id, deps, run, size }) => ({
    id,
    type: "part",
    dependencies: Object.fromEntries(deps.map(([ref, edge], at) => [`d${at}`, { ref, edge }])),
    ...(run === undefined ? {} : { run }),
    ...(size === undefined ? {} : { size }),
  })) as unknown as RunnableGraph["nodes"];

/** The options of the rig. `refuse` tells which step of a node throws, by the number of its life. */
export type RigOptions = Partial<RunGraphOptions> & { readonly refuse?: (id: string, step: NodeStep, life: number) => boolean };

/** A graph of parts that runs, with its log. */
export interface Rig {
  readonly run: GraphRun;
  readonly clock: FakeClock;
  readonly port: ReturnType<typeof fakeProcess>;
  readonly log: string[];
  readonly records: GraphRecord[];
  readonly type: NodeType;
  part(id: string): Part;
  /** This method gives the phase of each node of the graph of today. */
  phases(): Record<string, string>;
}

/** This function starts a graph of parts. */
export const rig = (graph: readonly Row[], options: RigOptions = {}): Rig => {
  const clock = fakeClock();
  const port = fakeProcess();
  const log: string[] = [];
  const records: GraphRecord[] = [];
  const lives = new Map<string, number>();
  const { refuse, ...more } = options;
  const step = (name: NodeStep) => ({ id }: { readonly id: string }): void => {
    log.push(`${name} ${id}`);
    if (refuse?.(id, name, lives.get(id) ?? 1) === true) throw new Error(`${id} refused`);
  };
  const type = defineType({
    type: "part",
    role: "resource",
    config: { type: "object" },
    slots: { "*": slot<unknown>()({ edge: "hard" }) },
    create: (context): Part => {
      lives.set(context.id, (lives.get(context.id) ?? 0) + 1);
      step("create")(context);
      return { id: context.id, life: lives.get(context.id)!, size: (context.config as { size?: number }).size, nodes: context.nodes, deps: context.deps as Part["deps"], fail: context.fail };
    },
    start: step("start"),
    open: step("open"),
    close: step("close"),
    drain: step("drain"),
    stop: step("stop"),
  }) as unknown as NodeType;
  const run = runGraph({ format: GRAPH_FORMAT, name: "random", nodes: nodesOf(graph) }, {
    types: [type],
    clock,
    random: () => 0,
    process: port,
    logger: testLogger(),
    telemetry: false,
    onRecord: (record) => records.push(record),
    ...more,
  });
  return { run, clock, port, log, records, type, part: (id) => run.value(id) as Part, phases: () => Object.fromEntries(run.graph.nodes.map(({ id }) => [id, run.health(id)!.phase])) };
};

/** This function moves the clock in steps of 100 ms, and lets the runner work after each one. */
export const pass = async (clock: FakeClock, time: number): Promise<void> => {
  for (let at = 0; at < time; at += 100) await clock.advance(100);
};

/** This function breaks a node that is open. */
export const crash = (run: GraphRun, id: string): void => (run.value(id) as Part).fail(new Error(`${id} broke`));
