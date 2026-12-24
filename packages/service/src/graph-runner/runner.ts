// The runner of a service graph (SYS-175). The edges give the sequence: `create`, `start` and `open` go up the layers, and
// `close`, `drain` and `stop` come back down. The nodes of one layer go at one time, and each step has the cap of its own
// node. The runner reads the shape of a node type only, thus it names no type. This file loads no `node:` module.

import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import { backoffDelay } from "../backoff.ts";
import type { CallContext } from "../call-context.ts";
import type { Cancel, Clock } from "../clock.ts";
import { realClock } from "../clock.ts";
import type { ServiceDescription } from "../description.ts";
import type { ServiceGraph } from "../graph.ts";
import type { Logger } from "../logger.ts";
import { consoleLogger } from "../logger.ts";
import type { LoopMetrics } from "../loop-metrics.ts";
import type { ExitSignal, ProcessPort } from "../process.ts";
import { EXIT_SIGNALS, nodeProcess } from "../process.ts";
import { useRunnerMetrics } from "../runner-metrics.ts";
import type { Scope } from "../scope.ts";
import { rootScope } from "../scope.ts";
import type { StartedTelemetry, TelemetryOptions } from "../telemetry.ts";
import { nodeLoad, runnerCallContext, runnerLoopMetrics, runnerPoolMetrics, startTelemetry } from "../telemetry.ts";
import { settleWithin } from "../units.ts";
import type { NodeChecks } from "./checks.ts";
import { nodeChecks } from "./checks.ts";
import type { GraphChangeResult } from "./change.ts";
import { graphDifference } from "./change.ts";
import type { NodeProblem, RestartRule } from "./check.ts";
import { configOf } from "./check.ts";
import type { PlannedNode, ServicePlan } from "./plan.ts";
import { planGraph, touchedNodes } from "./plan.ts";
import type { NodeReadiness, OwnReason } from "./readiness.ts";
import { readinessOf } from "./readiness.ts";
import type { GraphRecord, GraphState, GraphTelemetry, StepEnd, SweepName } from "./records.ts";
import { mapSecrets } from "./secret-fields.ts";
import type { Admission, NodeHandler, NodePhase, NodeReport, NodeStep, NodeType, StepContext, TypeRegistry } from "./types.ts";
import { typeRegistry } from "./types.ts";

/** A graph to start: the format, the name and the nodes. Without a shutdown, the runner has the defaults of `RunGraphOptions`. */
export type RunnableGraph = Pick<ServiceGraph, "format" | "name" | "nodes"> & { readonly shutdown?: Partial<ServiceDescription["shutdown"]> | undefined };

/** The options of `runGraph`. */
export interface RunGraphOptions {
  /** These types are the types of the nodes: a registry, or a list. */
  readonly types: TypeRegistry | readonly NodeType[];
  /** These functions of the program are the handlers, by the id of the node. */
  readonly handlers?: Readonly<Record<string, NodeHandler>> | undefined;
  /** This environment has the variables of the secret references. The default is `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly clock?: Clock | undefined;
  readonly random?: (() => number) | undefined;
  readonly logger?: Logger | undefined;
  /** This port gives the exit signals and takes the exit code. The default is the process of Node. `embeddedProcess()` is for a graph in the process of another part. */
  readonly process?: ProcessPort | undefined;
  /** These options are the options of the telemetry of `run()`. The value `false` turns the telemetry off. */
  readonly telemetry?: false | TelemetryOptions | undefined;
  /** This telemetry takes the spans, the metrics and the records of the graph. The default is `graphRunnerTelemetry()` of the entry `/otel`, when the program has telemetry. */
  readonly graphTelemetry?: GraphTelemetry | undefined;
  /** This function gets each record of the runner. */
  readonly onRecord?: ((record: GraphRecord) => void) | undefined;
}

/** The parts of the program that a live change brings. A part that the change does not give stays. */
export interface ChangeGraphOptions {
  /** These types replace the types of the run. A node that keeps its work also keeps its type. */
  readonly types?: RunGraphOptions["types"] | undefined;
  /** These handlers add to the handlers of the run, by the id of the node. A node that keeps its work also keeps its handler. */
  readonly handlers?: RunGraphOptions["handlers"];
}

/** A graph run is a graph that starts, operates or stops. */
export interface GraphRun {
  /** This plan is the plan of the graph of today. A live change gives another one. */
  readonly plan: ServicePlan;
  /** This value is the graph of today: the graph of the start, or the graph of the last live change. */
  readonly graph: RunnableGraph;
  readonly state: GraphState;
  /**
   * This promise ends when each node is open. It rejects when a node does not start. A node that others use only through soft
   * dependencies does not stop the start: it starts again by its restart rule.
   */
  readonly started: Promise<void>;
  /** This promise gives the exit code after the stop: 1 after a failure, or 0. */
  readonly done: Promise<number>;
  /** This method gives the value of a node, or null for a node that is down. */
  value(id: string): unknown;
  /** This method gives the health of a node with each cause, or null for an id that is not in the graph. */
  health(id: string): NodeReport | null;
  /**
   * This method stops a node and each node that needs it, with their `close`, `drain` and `stop`. They stay down until
   * `restart(id)`. The other nodes go on. The promise rejects for an unknown id and for a graph that stops.
   */
  drain(id: string): Promise<void>;
  /**
   * This method restarts a node by its restart rule, with no delay. The restart does not count for the limit. The promise ends
   * when the node is open. It rejects when the node does not start, for an unknown id and for a graph that stops.
   */
  restart(id: string): Promise<void>;
  /**
   * This method goes to another graph while the nodes operate. It stops the nodes that left, starts the nodes that came, and
   * restarts each changed node with the nodes that need it. Each other node keeps its work. Only the nodes come from the new
   * graph: the name and the shutdown of the run stay.
   *
   * The promise rejects with a `GraphError` for a graph with a problem, and the change then touches no node. A node that does
   * not start gives the outcome `partial`, and its restart rule applies: past the limit of that rule, the process stops. To go
   * back, give the graph of before. A node that an operator holds stays down.
   */
  change(graph: Pick<RunnableGraph, "nodes">, options?: ChangeGraphOptions): Promise<GraphChangeResult>;
  /** This method stops the graph in reverse layers, as an exit signal does. A second call gives the same promise. */
  stop(cause?: string): Promise<number>;
}

/** The error of a graph that cannot start, or of a live change that the runner refused. It has each problem and its path. */
export class GraphError extends Error {
  override readonly name = "GraphError";
  readonly problems: readonly NodeProblem[];
  constructor(name: string, problems: readonly NodeProblem[], act = "cannot start") {
    super(`the graph ${name} ${act}: ${problems.map(({ path, problem }) => `${path}: ${problem}`).join("; ")}`);
    this.problems = problems;
  }
}

/** The error of a node whose step failed, with the error of the step as its cause. */
export class NodeError extends Error {
  override readonly name = "NodeError";
  readonly node: string;
  readonly step: NodeStep;
  constructor(node: string, step: NodeStep, cause: unknown) {
    super(`the step ${step} of the node ${node} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.node = node;
    this.step = step;
  }
}

/** The phase of a node in a step, and after the step. */
const PHASES: Readonly<Record<NodeStep, readonly [during: NodePhase, after: NodePhase]>> = {
  create: ["creating", "created"],
  start: ["starting", "started"],
  open: ["opening", "running"],
  close: ["closing", "closing"],
  drain: ["draining", "draining"],
  stop: ["stopping", "stopped"],
};

const UP: readonly NodeStep[] = ["create", "start", "open"];
const DOWN: readonly NodeStep[] = ["close", "drain", "stop"];

/** One life of a node: from `create` to the end of `stop`. A node that starts again gets a new life with a new value. */
interface Life {
  readonly scope: Scope;
  readonly context: Omit<StepContext, "value" | "signal" | "deadline">;
  value: unknown;
  /** This flag is true after `create`: the dependents can read the value. */
  made: boolean;
  /** This flag is true from the step `start`: `stop` then gives the resources back, also after a start that failed. */
  started: boolean;
  /** The checks of this life, from the end of `open` to the start of `close`. */
  checks: NodeChecks | null;
  /** This time is the time of a failure of this life, or null. The runner stops a life that failed. */
  failed: number | null;
}

interface Unit {
  /** This node is the node of the plan of today. A live change can move it to another layer. */
  node: PlannedNode;
  readonly type: NodeType;
  readonly config: unknown;
  readonly listeners: Set<(admission: Admission) => void>;
  phase: NodePhase;
  since: number;
  life: Life | null;
  /** The count of the lives of the node. */
  lives: number;
  /** The times of the failures in the window of the limit. */
  failures: number[];
  /** The node does not start before this time: it is the end of its backoff. */
  notBefore: number;
  timer: Cancel | null;
  /** This flag is true from `drain` to `restart`. */
  held: boolean;
}

const environment = (): Readonly<Record<string, string | undefined>> => (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

/** This function loads `graphRunnerTelemetry` of the entry `/otel` by its name, because this entry imports no package of OpenTelemetry. */
const loadedTelemetry = (): GraphTelemetry | undefined => {
  try {
    return (nodeLoad()?.("@mark1russell7/service/otel") as { readonly graphRunnerTelemetry?: () => GraphTelemetry } | undefined)?.graphRunnerTelemetry?.();
  } catch {
    // telemetry is not a cause to stop the start of a service
    return undefined;
  }
};

/** The telemetry of a run: the parts that each node gets, and the end of them. */
interface RunTelemetry {
  readonly graph: GraphTelemetry | undefined;
  readonly loopMetrics: LoopMetrics | undefined;
  readonly callContext: CallContext | undefined;
  end(): Promise<void>;
}

const openTelemetry = (name: string, options: RunGraphOptions): RunTelemetry => {
  const started = startTelemetry(name, options.telemetry);
  const own: StartedTelemetry | undefined = typeof started === "object" ? started : undefined;
  const pools = runnerPoolMetrics(started);
  const endPools = pools === undefined ? () => {} : useRunnerMetrics(pools);
  return {
    graph: options.graphTelemetry ?? (started === "off" || started === "no otel-ts" ? undefined : loadedTelemetry()),
    loopMetrics: runnerLoopMetrics(started),
    callContext: runnerCallContext(started, undefined, options.telemetry === false ? undefined : options.telemetry?.propagateTo),
    async end() {
      endPools();
      await own?.shutdown();
    },
  };
};

/** The runner of one graph. `runGraph` makes it. */
class GraphRunner implements GraphRun {
  plan: ServicePlan;
  graph: RunnableGraph;
  readonly started: Promise<void>;
  readonly done: Promise<number>;
  state: GraphState = "starting";
  private readonly units = new Map<string, Unit>();
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly port: ProcessPort;
  private readonly telemetry: RunTelemetry;
  /** The signal of the steps that go up: the stop aborts them. */
  private readonly rise = new AbortController();
  private readonly releases: Array<() => void> = [];
  private ready: ReadonlyMap<string, NodeReadiness> = new Map();
  private tail: Promise<unknown> = Promise.resolve();
  /** The time of the request of the stop, or null before it. */
  private stopping: number | null = null;
  private code = 0;
  private finish: (code: number) => void = () => {};
  private readonly options: RunGraphOptions;
  private types: TypeRegistry;
  private handlers: NonNullable<RunGraphOptions["handlers"]>;
  /** The ids of the nodes of today. Each node type reads this one list, thus a live change changes the list in its place. */
  private readonly ids: string[] = [];

  constructor(plan: ServicePlan, graph: RunnableGraph, types: TypeRegistry, options: RunGraphOptions) {
    this.plan = plan;
    this.graph = graph;
    this.options = options;
    this.types = types;
    this.handlers = options.handlers ?? {};
    this.clock = options.clock ?? realClock;
    this.logger = options.logger ?? consoleLogger();
    this.port = options.process ?? nodeProcess;
    this.telemetry = openTelemetry(plan.name, options);
    for (const node of plan.nodes) this.units.set(node.id, this.unit(node));
    this.ids.push(...this.units.keys());
    this.changed();
    this.done = new Promise((resolve) => (this.finish = resolve));
    this.releases.push(this.port.hold?.() ?? (() => {}));
    for (const signal of EXIT_SIGNALS) this.releases.push(this.port.on(signal, () => this.signalled(signal)));
    this.started = this.serial(() => this.begin());
    // a caller that reads only `done` gets the failure as the exit code
    this.started.catch(() => {});
  }

  /** This method makes the unit of a node of the plan of today, before its first life. */
  private unit(node: PlannedNode): Unit {
    return {
      node,
      type: this.types.get(node.type)!,
      config: configOf(this.graph.nodes.find(({ id }) => id === node.id)!),
      listeners: new Set(),
      phase: "idle",
      since: this.clock.now(),
      life: null,
      lives: 0,
      failures: [],
      notBefore: 0,
      timer: null,
      held: false,
    };
  }

  value(id: string): unknown {
    const life = this.units.get(id)?.life;
    return life?.made === true ? life.value : null;
  }

  health(id: string): NodeReport | null {
    const unit = this.units.get(id);
    if (unit === undefined) return null;
    const { health, because } = this.shown(id);
    const checks = unit.life?.checks;
    return { node: id, type: unit.node.type, role: unit.node.role, phase: unit.phase, health, ready: health !== "down", alive: checks?.alive ?? true, because, restarts: Math.max(0, unit.lives - 1), checks: checks?.reports() ?? [] };
  }

  stop(cause = "stop"): Promise<number> {
    if (this.state === "starting" || this.state === "running") {
      const open = this.state === "running";
      this.enter("stopping", cause);
      this.rise.abort(new DOMException(`the graph stops: ${cause}`, "AbortError"));
      for (const unit of this.units.values()) unit.timer?.();
      void this.serial(async () => {
        if (open) await this.hold();
        await this.end();
      });
    }
    return this.done;
  }

  /** This method does the pieces of work of the runner one after the other: two sweeps do not cross. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => {});
    return next;
  }

  private signalled(signal: ExitSignal): void {
    if (this.state === "stopping" && this.graph.shutdown?.onRepeatSignal === "exit") return this.port.exit(1);
    void this.stop(signal);
  }

  private record(record: GraphRecord): void {
    this.telemetry.graph?.record(record);
    this.options.onRecord?.(record);
  }

  private enter(to: GraphState, cause: string): void {
    const from = this.state;
    this.state = to;
    const at = this.clock.now();
    if (to === "stopping") this.stopping = at;
    this.record({ kind: "state", at, from, to, cause });
    this.logger.log("info", `the graph ${this.plan.name} is ${to}`, { graph: this.plan.name, from, to, cause });
  }

  private move(unit: Unit, to: NodePhase): void {
    const from = unit.phase;
    if (from === to) return;
    unit.phase = to;
    unit.since = this.clock.now();
    this.record({ kind: "phase", at: unit.since, node: unit.node.id, from, to });
    this.changed();
  }

  /** The causes of a node itself: its phase, or its readiness checks. */
  private own(unit: Unit): readonly OwnReason[] {
    if (unit.phase !== "running") return [{ check: unit.phase, since: unit.since }];
    const life = unit.life;
    return typeof life?.failed === "number" ? [{ check: "failed", since: life.failed }] : (life?.checks?.own() ?? []);
  }

  /** This method makes the checks of a node that is open, and starts them. The node has its checks before it is ready. */
  private watch(unit: Unit, life: Life): void {
    const id = unit.node.id;
    const checks = unit.type.checks?.({ ...life.context, value: life.value } as never) ?? [];
    if (checks.length === 0) return;
    life.checks = nodeChecks(checks, {
      node: id,
      clock: this.clock,
      random: this.options.random ?? Math.random,
      changed: ({ name, state, cause }) => {
        this.record({ kind: "check", at: this.clock.now(), node: id, check: name, state, cause });
        this.changed();
      },
      tripped: (error) => life.context.fail(error),
    });
    life.checks.start();
  }

  /** This method computes the readiness again after a change of a cause, and tells each node whose admission changed. */
  private changed(): void {
    const before = this.ready;
    this.ready = readinessOf(this.plan.nodes, (id) => this.own(this.units.get(id)!));
    const calls: Array<() => void> = [];
    for (const [id, now] of this.ready) {
      const was = before.get(id)?.health ?? "down";
      if (was === now.health) continue;
      this.record({ kind: "health", at: this.clock.now(), node: id, from: was, to: now.health, because: now.because });
      // at the start and at the stop, the health of each node changes, and the state of the graph tells it
      if (this.state === "running")
        this.logger.log(now.health === "ready" ? "info" : "warn", `the node ${id} is ${now.health}`, { graph: this.plan.name, node: id, from: was, because: now.because });
      if ((was === "down") === (now.health === "down")) continue;
      for (const listener of this.units.get(id)!.listeners) calls.push(() => listener(this.admission(id)));
    }
    // a listener can change the graph, thus the listeners come after the walk
    for (const call of calls) call();
  }

  /**
   * The readiness of a node for a view. A graph that stops shows each node as down. A source still admits work until its
   * `close`, because a balancer needs time to see the probe.
   */
  private shown(id: string): NodeReadiness {
    const ready = this.ready.get(id)!;
    if (this.stopping === null) return ready;
    const stops = { node: id, check: "the graph stops", since: this.stopping, path: [id] };
    return { health: "down", because: ready.health === "down" ? [stops, ...ready.because] : [stops] };
  }

  private admission(id: string): Admission {
    const { health, because } = this.ready.get(id)!;
    return health === "down" ? { ok: false, because } : { ok: true, state: health };
  }

  /** This method makes the context of a new life of a node. Each read of a dependency gives the value of that time. */
  private live(unit: Unit): Life {
    const { id, type, edges } = unit.node;
    const deps: Record<string, unknown> = {};
    for (const { name, ref, edge, slot } of edges) {
      if (name === null || slot === null) continue;
      const read = (): unknown => {
        if (unit.type.slots?.[slot]?.edge !== "soft" && edge === "hard") return this.value(ref);
        return { state: this.ready.get(ref)!.health, value: this.value(ref) };
      };
      Object.defineProperty(deps, name, { enumerable: true, get: read });
    }
    const scope = rootScope({ name: `${this.plan.name}/${id}`, kind: "service", clock: this.clock });
    const env = this.options.env ?? environment();
    const handler = this.handlers[id] as ((context: unknown) => unknown) | undefined;
    unit.lives += 1;
    const life: Life = {
      scope,
      value: undefined,
      made: false,
      started: false,
      checks: null,
      failed: null,
      context: {
        id,
        type,
        config: unit.config,
        deps,
        clock: this.clock,
        random: this.options.random ?? Math.random,
        logger: this.logger,
        scope,
        loopMetrics: this.telemetry.loopMetrics,
        callContext: this.telemetry.callContext,
        secrets: (value) =>
          mapSecrets(value, (variable) => {
            const text = env[variable];
            if (text === undefined) throw new Error(`the variable ${variable} of the node ${id} is not set`);
            return text;
          }),
        handle: async (event: unknown) => {
          if (handler === undefined) throw new Error(`the node ${id} has no handler`);
          return handler({ ...(event as object), node: id, deps });
        },
        admit: () => this.admission(id),
        onAdmission: (listener) => {
          unit.listeners.add(listener);
          scope.defer(() => void unit.listeners.delete(listener));
          return () => void unit.listeners.delete(listener);
        },
        health: (other) => this.health(other),
        nodes: this.ids,
        fail: (error) => {
          if (unit.life !== life || life.failed !== null) return;
          life.failed = this.clock.now();
          this.changed();
          this.failed(unit, error);
        },
      },
    };
    return life;
  }

  /** The nodes that a restart of a node stops: the node, each node that needs it through hard edges, or the graph. */
  private touched(id: string, rule: RestartRule): ReadonlySet<string> {
    return new Set(touchedNodes(this.plan.nodes, id, rule));
  }

  /**
   * This method applies the restart rule of a node that failed. Past the limit, the failure goes to the next level: the process
   * stops with the exit code 1. A supervisor of the host then applies its own rule.
   */
  private failed(unit: Unit, error: unknown): void {
    if (this.stopping !== null) return;
    const { id, restart } = unit.node;
    const at = this.clock.now();
    const within = valueIn(restart.limit.within as Quantity, "ms");
    unit.failures = unit.failures.filter((time) => at - time < within);
    const restarts = unit.failures.length;
    if (restarts >= restart.limit.restarts) {
      this.code = 1;
      this.record({ kind: "escalation", at, node: id, to: "process", restarts, within, error });
      this.logger.log("error", `the node ${id} failed past its limit of restarts`, { graph: this.plan.name, node: id, restarts, within, error });
      void this.stop(`the node ${id} failed after ${restarts} restarts in ${within} ms`);
      return;
    }
    unit.failures.push(at);
    const delay = backoffDelay(restart.backoff, restarts + 1, this.options.random ?? Math.random);
    const touched = this.touched(id, restart.rule);
    unit.notBefore = at + delay;
    this.record({ kind: "restart", at, node: id, rule: restart.rule, touched: this.sorted(touched), attempt: restarts + 1, delay, error });
    this.logger.log("warn", `the node ${id} failed and restarts`, { graph: this.plan.name, node: id, rule: restart.rule, attempt: restarts + 1, delay, error });
    // a live change before this work can replace the node, and it can bring other dependents
    void this.serial(async () => (this.units.get(id) === unit ? this.park(this.touched(id, restart.rule)) : undefined));
    unit.timer?.();
    unit.timer = this.clock.after(delay, () => void this.serial(() => this.revive()));
  }

  private sorted(ids: ReadonlySet<string>): string[] {
    return this.plan.nodes.map(({ id }) => id).filter((id) => ids.has(id));
  }

  /** This method stops a part of the graph in reverse layers. Each node of it then waits for its next start. */
  private async park(ids: ReadonlySet<string>): Promise<void> {
    if (this.stopping !== null) return;
    if ([...ids].some((id) => this.units.get(id)!.life !== null)) await this.sweep("drain", () => this.lower(ids));
    for (const id of ids) this.rest(this.units.get(id)!);
  }

  /** This method gives a node that is down the phase of its cause: an operator, its backoff or a dependency. */
  private rest(unit: Unit): void {
    if (unit.life === null) this.move(unit, unit.held ? "held" : unit.notBefore > this.clock.now() ? "backoff" : "waiting");
  }

  /** This method starts each node that is down and that can start: no operator holds it, its backoff is over and its hard dependencies start. */
  private async revive(sweep: <T>(run: () => Promise<T>) => Promise<T> = (run) => this.sweep("restart", run)): Promise<void> {
    if (this.stopping !== null) return;
    const ids = new Set<string>();
    for (const { id, edges } of this.plan.nodes) {
      const unit = this.units.get(id)!;
      if (unit.life !== null || unit.held || unit.notBefore > this.clock.now()) continue;
      if (edges.every(({ ref, edge }) => edge !== "hard" || ids.has(ref) || this.units.get(ref)!.phase === "running")) ids.add(id);
    }
    if (ids.size === 0) return;
    try {
      await sweep(() => this.raise(ids, () => false));
    } catch (error) {
      // the stop of the graph ends a restart, and its sweep then stops each node
      if (!this.rise.signal.aborted) throw error;
    }
  }

  private known(id: string): Unit {
    const unit = this.units.get(id);
    if (unit === undefined) throw new Error(`the node ${JSON.stringify(id)} is not in the graph ${this.plan.name}`);
    if (this.stopping !== null) throw new Error(`the graph ${this.plan.name} stops`);
    return unit;
  }

  async drain(id: string): Promise<void> {
    this.known(id);
    await this.serial(async () => {
      const unit = this.known(id);
      unit.held = true;
      unit.timer?.();
      this.logger.log("info", `an operator drains the node ${id}`, { graph: this.plan.name, node: id });
      await this.park(this.touched(id, "dependents"));
    });
  }

  async restart(id: string): Promise<void> {
    this.known(id);
    await this.serial(async () => {
      const unit = this.known(id);
      unit.held = false;
      unit.timer?.();
      unit.notBefore = 0;
      this.logger.log("info", `an operator restarts the node ${id}`, { graph: this.plan.name, node: id });
      await this.park(this.touched(id, unit.node.restart.rule));
      await this.revive();
    });
    const { phase, because } = this.health(id)!;
    if (phase !== "running") throw new Error(`the node ${id} did not start: ${because.map(({ node, check }) => `${node} is ${check}`).join(", ")}`);
  }

  private operates(): void {
    if (this.stopping !== null) throw new Error(`the graph ${this.plan.name} stops`);
  }

  async change({ nodes }: Pick<RunnableGraph, "nodes">, options: ChangeGraphOptions = {}): Promise<GraphChangeResult> {
    this.operates();
    return this.serial(async () => {
      this.operates();
      const begin = this.clock.now();
      const { name } = this.plan;
      const next: RunnableGraph = { ...this.graph, nodes };
      const types = options.types === undefined ? this.types : registryOf(options.types);
      const handlers = { ...this.handlers, ...options.handlers };
      const result = planGraph(next, { types, handlers: Object.keys(handlers) });
      if (!result.ok) {
        const error = new GraphError(name, result.problems, "cannot change");
        this.record({ kind: "change", at: begin, graph: name, outcome: "refused", difference: null, down: [], problems: result.problems.map(({ path, problem }) => `${path}: ${problem}`), took: this.clock.now() - begin });
        this.logger.log("warn", `the graph ${name} refused a change`, { graph: name, error });
        throw error;
      }
      return this.sweep("change", async () => {
        const difference = graphDifference(this.graph.nodes, next.nodes, result.plan);
        const { left, came, changed, dependents } = difference;
        this.logger.log("info", `the graph ${name} changes`, { graph: name, left, came, changed, dependents });
        await this.lower(new Set([...left, ...changed, ...dependents]));
        this.take(next, result.plan, types, handlers, new Set([...left, ...changed]));
        await this.revive((run) => run());
        this.operates();
        const down = this.ids.filter((id) => this.units.get(id)!.phase !== "running");
        const outcome = down.length === 0 ? "done" : "partial";
        const took = this.clock.now() - begin;
        this.record({ kind: "change", at: this.clock.now(), graph: name, outcome, difference, down, problems: [], took });
        this.logger.log(outcome === "done" ? "info" : "warn", `the change of the graph ${name} is ${outcome}`, { graph: name, down, took });
        return { outcome, difference, down };
      });
    });
  }

  /** This method makes a new graph the graph of today. The nodes of `gone` are down: each one that is in the new graph gets a new unit. */
  private take(graph: RunnableGraph, plan: ServicePlan, types: TypeRegistry, handlers: NonNullable<RunGraphOptions["handlers"]>, gone: ReadonlySet<string>): void {
    this.graph = graph;
    this.plan = plan;
    this.types = types;
    this.handlers = handlers;
    const before = new Map(this.units);
    for (const id of gone) before.get(id)!.timer?.();
    this.units.clear();
    for (const node of plan.nodes) {
      const old = before.get(node.id);
      if (old === undefined) this.units.set(node.id, this.unit(node));
      // a changed node starts with no failure of its old config, and an operator still holds it
      else if (gone.has(node.id)) this.units.set(node.id, { ...this.unit(node), lives: old.lives, held: old.held });
      else this.units.set(node.id, Object.assign(old, { node }));
    }
    this.ids.splice(0, this.ids.length, ...this.units.keys());
    this.changed();
    for (const unit of this.units.values()) this.rest(unit);
  }

  /** The time of the abort in a step. In `drain`, the work in flight gets it before the cap, as in the drain of `run()`. */
  private abortTime(step: NodeStep, cap: number): number {
    if (step !== "drain") return cap;
    const window = this.graph.shutdown?.cooperativeWindow;
    const before = window === undefined ? cap / 10 : window.value === "infinite" ? cap : valueIn({ value: window.value, unit: window.unit }, "ms");
    return Math.max(cap / 2, cap - before);
  }

  /** This method does one step of one node in the cap of the node. It gives the end of the step, and it does not throw. */
  private async step(unit: Unit, step: NodeStep): Promise<StepEnd> {
    const life = unit.life!;
    const { node, type } = unit;
    this.move(unit, PHASES[step][0]);
    if (step === "start") life.started = true;
    if (step === "close") {
      life.checks?.stop();
      life.failed ??= this.clock.now();
    }
    let end: StepEnd = { outcome: "done" };
    if (type[step] !== undefined) {
      const started = this.clock.now();
      const work = async (): Promise<StepEnd> => {
        const cap = valueIn(node.caps[step], "ms");
        const late = new DOMException(`no end in the cap of ${cap} ms`, "TimeoutError");
        const abort = new AbortController();
        const cancel: Cancel = this.clock.after(this.abortTime(step, cap), () => abort.abort(late));
        const signal = UP.includes(step) ? AbortSignal.any([abort.signal, this.rise.signal]) : abort.signal;
        const context = { ...life.context, signal, deadline: started + cap, value: life.value } as StepContext as never;
        const call = async (): Promise<void> => {
          if (step === "create") life.value = await type.create(context);
          else await type[step]!(context);
        };
        const settled = await settleWithin(this.clock, cap, call());
        cancel();
        if (settled.kind === "done") return { outcome: "done" };
        if (settled.kind === "bound") abort.abort(late);
        return settled.kind === "bound" || settled.error === late ? { outcome: "late", error: late } : { outcome: "failed", error: settled.error };
      };
      end = await (this.telemetry.graph === undefined ? work() : this.telemetry.graph.step(node, step, work));
      this.record({ kind: "step", at: this.clock.now(), node: node.id, step, took: this.clock.now() - started, ...end });
      if (end.outcome !== "done")
        this.logger.log("error", `the step ${step} of the node ${node.id} ${end.outcome === "late" ? "is late" : "failed"}`, { graph: this.plan.name, node: node.id, step, error: end.error });
    }
    if (step === "create" && end.outcome === "done") life.made = true;
    if (step === "open" && end.outcome === "done") this.watch(unit, life);
    if (end.outcome === "done" || DOWN.includes(step)) this.move(unit, PHASES[step][1]);
    return end;
  }

  /** This method ends the life of a node: its step `stop` when it started, and its scope. */
  private async bury(unit: Unit): Promise<boolean> {
    const life = unit.life;
    if (life === null) return true;
    const from = this.clock.now();
    const cap = valueIn(unit.node.caps.stop, "ms");
    life.checks?.stop();
    const end: StepEnd = life.started ? await this.step(unit, "stop") : { outcome: "done" };
    const shut = await settleWithin(this.clock, Math.max(1, cap - (this.clock.now() - from)), life.scope.close());
    if (shut.kind !== "done") this.logger.log("error", `the scope of the node ${unit.node.id} did not close`, { graph: this.plan.name, node: unit.node.id, error: shut.kind === "failed" ? shut.error : "late" });
    unit.life = null;
    this.move(unit, "stopped");
    return end.outcome === "done" && shut.kind === "done";
  }

  /**
   * This method starts nodes: each step goes over the layers, from the first to the last. A fatal failure stops the walk. After
   * another failure, the node and each node that needs it stop again, and the restart rule of the node applies.
   */
  private async raise(ids: ReadonlySet<string>, fatal: (id: string) => boolean): Promise<void> {
    const failures = new Map<string, NodeError>();
    const down = new Set<string>();
    for (const step of UP)
      for (const layer of this.plan.layers) {
        await Promise.all(
          layer.map(async (id) => {
            const unit = this.units.get(id)!;
            if (!ids.has(id) || down.has(id) || this.rise.signal.aborted) return;
            // a hard dependency did not start in this walk: the node waits for it
            if (unit.node.edges.some(({ ref, edge }) => edge === "hard" && down.has(ref))) return void down.add(id);
            if (step === "create") unit.life = this.live(unit);
            const { outcome, error } = await this.step(unit, step);
            if (outcome === "done") return;
            down.add(id);
            failures.set(id, new NodeError(id, step, error));
          }),
        );
        if (this.rise.signal.aborted) throw this.rise.signal.reason;
        for (const [id, error] of failures) if (fatal(id)) throw error;
      }
    if (down.size === 0) return;
    await this.lower(down);
    for (const [id, error] of failures) this.failed(this.units.get(id)!, error);
    for (const id of down) this.rest(this.units.get(id)!);
  }

  /** A node is optional when other nodes use it, and each of them can operate without it. */
  private optional(id: string): boolean {
    const uses = this.plan.nodes.flatMap(({ edges }) => edges.filter(({ ref, edge }) => ref === id && edge !== "after"));
    return uses.length > 0 && uses.every(({ edge }) => edge === "soft");
  }

  /** This method stops nodes: each step goes over the layers, from the last to the first. A failure does not stop the walk. */
  private async lower(ids: ReadonlySet<string>): Promise<boolean> {
    let clean = true;
    for (const step of DOWN)
      for (const layer of [...this.plan.layers].reverse())
        await Promise.all(
          layer.map(async (id) => {
            const unit = this.units.get(id)!;
            if (!ids.has(id) || unit.life === null) return;
            const good = step === "stop" ? await this.bury(unit) : !unit.life.started || (await this.step(unit, step)).outcome === "done";
            if (!good) clean = false;
          }),
        );
    return clean;
  }

  private sweep<T>(name: SweepName, run: () => Promise<T>): Promise<T> {
    return this.telemetry.graph === undefined ? run() : this.telemetry.graph.sweep(name, this.plan.name, run);
  }

  private async begin(): Promise<void> {
    try {
      await this.sweep("start", () => this.raise(new Set(this.units.keys()), (id) => !this.optional(id)));
      this.enter("running", [...this.units.values()].every(({ phase }) => phase === "running") ? "each node is open" : "each necessary node is open");
    } catch (error) {
      if (this.state === "starting") {
        this.code = 1;
        this.enter("stopping", error instanceof Error ? error.message : String(error));
        this.rise.abort(error);
        void this.serial(() => this.end());
      }
      throw error;
    }
  }

  /** This method waits after the readiness goes false: a balancer then sends no new work before the first `close`. */
  private hold(): Promise<void> {
    const cap = this.graph.shutdown?.phases?.find(({ name }) => name === "fail readiness")?.cap;
    if (cap === undefined) return Promise.resolve();
    return new Promise((resolve) => void this.clock.after(valueIn(cap, "ms"), resolve));
  }

  private async end(): Promise<void> {
    const clean = await this.sweep("stop", () => this.lower(new Set(this.units.keys())));
    if (!clean) this.code = 1;
    this.enter("stopped", clean ? "each node is stopped" : "a node did not stop");
    try {
      await this.telemetry.end();
    } catch (error) {
      this.logger.log("error", "the telemetry did not end", { graph: this.plan.name, error });
    }
    await this.port.flush?.();
    for (const release of this.releases) release();
    this.finish(this.code);
    this.port.exit(this.code);
  }
}

const registryOf = (types: RunGraphOptions["types"]): TypeRegistry => ("get" in types ? types : typeRegistry(types));

/**
 * This function starts a service graph. It throws a `GraphError` with each problem of the graph before it starts a node.
 *
 * The runner does `create` for each node, then `start`, and then `open`, layer by layer. The stop is the reverse: `close`,
 * `drain` and `stop`, from the last layer to the first. A step that does not end in the cap of its node counts as a failure.
 */
export const runGraph = (graph: RunnableGraph, options: RunGraphOptions): GraphRun => {
  const types = registryOf(options.types);
  const result = planGraph(graph, { types, handlers: Object.keys(options.handlers ?? {}) });
  if (!result.ok) throw new GraphError(typeof graph?.name === "string" ? graph.name : "", result.problems);
  return new GraphRunner(result.plan, graph, types, options);
};
