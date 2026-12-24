/**
 * The procedures of a service graph (SYS-180). A page lists the node types, checks a graph and plans it before it runs. An
 * operator reads the health of each node, and restarts or drains one node.
 *
 * - `service.types.list`, `service.graph.check` and `service.graph.plan` need no graph that runs.
 * - `service.graph.describe`, `service.nodes.list` and `service.nodes.health` read the graph that runs.
 * - `service.node.restart` and `service.node.drain` change it. Without the rule `mayOperate`, each caller gets `FORBIDDEN`.
 * - `service.graph.change` goes to another graph while the nodes operate, and `service.graph.difference` tells its effect
 *   first. Without the rule `mayChange`, each caller gets `FORBIDDEN`.
 *
 * No answer has the text of a secret: `shownConfig` hides each field that its type marks.
 */
import type { GraphChangeResult, GraphDifference, NodeProblem, NodeReport, NodeType, PlannedNode, RunnableGraph, ServicePlan, TypeRecord } from "@mark1russell7/service/graph-runner";
import type { GraphRun, RestartRule } from "@mark1russell7/service/graph-runner";
import { checkGraph, configOf, graphDifference, GraphError, NODE_ROLES, NODE_STEPS, PLAN_FORMAT, planGraph, RESTART_RULES, shownConfig, touchedNodes, typeRegistry } from "@mark1russell7/service/graph-runner";
import type { Principal, ProcedureContext } from "@procedures/client";
import { ServerError, defineProcedure } from "@procedures/client";
import { z } from "zod";

/** A running graph: its run, which has the graph and the plan of today. */
export interface RunningGraph {
  readonly run: Pick<GraphRun, "graph" | "plan" | "state" | "health" | "drain" | "restart" | "change">;
}

/** The parts of a program that its graph procedures read. */
export interface GraphProcedureOptions {
  /** The node types of the program, for example `builtInTypes()` and its own types. */
  readonly types: readonly NodeType[];
  /** The names of the handlers of the program. Without them, the check of a graph asks for no handler. */
  readonly handlers?: readonly string[] | undefined;
  /** This function gives the graph that runs, or undefined before its start. */
  readonly running?: (() => RunningGraph | undefined) | undefined;
  /** This rule tells if a caller can restart or drain a node. Without it, no caller can. */
  readonly mayOperate?: ((principal: Principal | undefined, node: string) => boolean) | undefined;
  /**
   * This rule tells if a caller can change the graph, and if it can read the difference of a graph. The caller then starts each
   * type of the program with each config. The difference also tells if a config is equal, thus it can confirm a guess of a
   * secret. Without this rule, no caller can.
   */
  readonly mayChange?: ((principal: Principal | undefined) => boolean) | undefined;
  /**
   * These nodes carry the calls of the procedures, for example the HTTP server of the host. A restart or a
   * change that stops one of them waits for its own call. Thus the procedure refuses it with `CONFLICT`.
   */
  readonly carriers?: readonly string[] | undefined;
}

const text = z.string();
const id = z.string().min(1).max(256);
const texts = z.array(text).readonly();
const time = z.number();
const role = z.enum(NODE_ROLES as readonly [(typeof NODE_ROLES)[number]]);
const quantity = z.object({ value: z.number(), unit: text });
const caps = z.object({ create: quantity, start: quantity, open: quantity, close: quantity, drain: quantity, stop: quantity });
const edge = z.object({ slot: text.nullable(), name: text.nullable(), ref: text, edge: z.enum(["hard", "soft", "after"]) });
const restart = z.object({
  rule: z.enum(RESTART_RULES as readonly [RestartRule]),
  // the backoff is a record of the service package, and its shape stays there
  backoff: z.custom<PlannedNode["restart"]["backoff"]>((value) => typeof value === "object" && value !== null),
  limit: z.object({ restarts: z.number(), within: quantity }),
});
const slot = z.object({ kind: text.optional(), edge: z.enum(["hard", "soft"]).optional(), optional: z.boolean().optional(), description: text.optional() });

// Each schema has the type of its record. A new field of a record that the schema does not have is an error of the types.
const typeSchema = z.object({
  type: text,
  role,
  description: text.nullable(),
  config: z.custom<TypeRecord["config"]>((value) => typeof value === "object" || typeof value === "boolean"),
  slots: z.record(text, slot),
  provides: texts,
  handler: z.boolean(),
  steps: z.array(z.enum(NODE_STEPS as readonly [(typeof NODE_STEPS)[number]])).readonly(),
  caps,
}) satisfies z.ZodType<TypeRecord>;

const problemSchema = z.object({
  code: z.custom<NodeProblem["code"]>((value) => typeof value === "string"),
  path: text,
  node: text.nullable(),
  problem: text,
  cycle: texts.optional(),
}) satisfies z.ZodType<NodeProblem>;

const plannedSchema = z.object({ id: text, type: text, role, layer: z.number(), edges: z.array(edge).readonly(), caps, restart }) satisfies z.ZodType<PlannedNode>;

const planSchema = z.object({
  format: z.literal(PLAN_FORMAT),
  name: text,
  layers: z.array(texts).readonly(),
  nodes: z.array(plannedSchema).readonly(),
  budget: z.object({ start: quantity, stop: quantity }),
}) satisfies z.ZodType<ServicePlan>;

const health = z.enum(["ready", "degraded", "down"]);
const phase = z.custom<NodeReport["phase"]>((value) => typeof value === "string");
const gates = z.enum(["readiness", "liveness"]).nullable();
const reportSchema = z.object({
  node: text,
  type: text,
  role,
  phase,
  health,
  ready: z.boolean(),
  alive: z.boolean(),
  because: z.array(z.object({ node: text, check: text, since: time, path: texts })).readonly(),
  restarts: z.number(),
  checks: z.array(z.object({ name: text, gates, state: z.enum(["pending", "passing", "failing"]), since: time, cause: text.nullable() })).readonly(),
}) satisfies z.ZodType<NodeReport>;

/** The input of a check: a graph from outside. The check reads it as an unknown value and gives its problems. */
const graphInput = z.object({ graph: z.unknown() });
const nodeInput = z.object({ node: id });
const differenceSchema = z.object({ left: texts, came: texts, changed: texts, dependents: texts, kept: texts }) satisfies z.ZodType<GraphDifference>;
const changeSchema = z.object({
  outcome: z.enum(["done", "partial", "refused"]),
  difference: differenceSchema.nullable(),
  down: texts,
  problems: z.array(problemSchema).readonly(),
});
const operated = z.object({ report: reportSchema, touched: texts });

const reads = (...of: string[]) => ({ reads: of, writes: [], idempotent: true });

/** This function gives the procedures of a service graph, for a registry of `@procedures/client`. */
export const graphProcedures = (options: GraphProcedureOptions) => {
  const types = typeRegistry(options.types);
  const checks = { types, handlers: options.handlers };

  const running = (): RunningGraph => {
    const found = options.running?.();
    if (found === undefined) throw new ServerError("no graph runs in this service at this time", "UNAVAILABLE", true);
    return found;
  };
  const reportOf = ({ run }: RunningGraph, node: string): NodeReport => {
    const report = run.health(node);
    if (report === null) throw new ServerError(`the graph has no node ${JSON.stringify(node)}`, "NOT_FOUND", false);
    return report;
  };
  /** This function does one change of a node, after the check of the caller and of the nodes that the change stops. */
  const operate = async (act: "restart" | "drain", node: string, ctx: ProcedureContext) => {
    // the rule comes first: a caller with no right learns nothing about the graph
    if (options.mayOperate?.(ctx.principal, node) !== true) throw new ServerError(`the caller cannot ${act} the node ${JSON.stringify(node)}`, "FORBIDDEN", false);
    const found = running();
    reportOf(found, node);
    const { nodes } = found.run.plan;
    const rule = act === "drain" ? "dependents" : nodes.find((each) => each.id === node)!.restart.rule;
    const touched = touchedNodes(nodes, node, rule);
    const carrier = options.carriers?.find((each) => touched.includes(each));
    if (carrier !== undefined)
      throw new ServerError(`a ${act} of the node ${JSON.stringify(node)} stops ${JSON.stringify(carrier)}, which carries this call`, "CONFLICT", false);
    await found.run[act](node);
    return { report: reportOf(found, node), touched };
  };

  /** This function examines the caller and the new graph. It gives the difference to the graph of today, or the problems. */
  const compare = (graph: unknown, ctx: ProcedureContext) => {
    if (options.mayChange?.(ctx.principal) !== true) throw new ServerError("the caller cannot change the graph", "FORBIDDEN", false);
    const { run } = running();
    const planned = planGraph(graph, checks);
    if (!planned.ok) return { run, nodes: null, difference: null, problems: planned.problems };
    if (planned.plan.name !== run.plan.name)
      throw new ServerError(`the graph ${JSON.stringify(planned.plan.name)} is not a graph of ${JSON.stringify(run.plan.name)}`, "CONFLICT", false);
    // the plan is good, thus the value has the shape of a graph
    const { nodes } = graph as RunnableGraph;
    return { run, nodes, difference: graphDifference(run.graph.nodes, nodes, planned.plan), problems: [] };
  };

  return [
    defineProcedure({
      path: ["service", "types", "list"],
      input: z.object({ role: role.optional() }),
      output: z.object({ types: z.array(typeSchema) }),
      metadata: { description: "This procedure gives each node type of the program, with the JSON Schema of its config and its slots.", effects: reads() },
      handler: async (input) => ({ types: types.list().filter((type) => input.role === undefined || type.role === input.role) }),
    }),
    defineProcedure({
      path: ["service", "graph", "check"],
      input: graphInput,
      output: z.object({ ok: z.boolean(), problems: z.array(problemSchema).readonly() }),
      metadata: { description: "This procedure gives each problem of a graph with the path of the bad field, and it starts nothing.", effects: reads() },
      handler: async (input) => {
        const problems = checkGraph(input.graph, checks);
        return { ok: problems.length === 0, problems };
      },
    }),
    defineProcedure({
      path: ["service", "graph", "plan"],
      input: graphInput,
      output: z.object({ plan: planSchema.nullable(), problems: z.array(problemSchema).readonly() }),
      metadata: { description: "This procedure gives the layers, the caps and the restart rules of a graph, or its problems. It starts nothing.", effects: reads() },
      handler: async (input) => {
        const result = planGraph(input.graph, checks);
        return result.ok ? { plan: result.plan, problems: [] } : { plan: null, problems: result.problems };
      },
    }),
    defineProcedure({
      path: ["service", "graph", "difference"],
      input: graphInput,
      output: changeSchema.pick({ difference: true, problems: true }),
      metadata: { description: "This procedure tells which nodes a change to a graph stops, starts and keeps. It changes nothing.", effects: reads("service.graph") },
      handler: async (input, ctx) => {
        const { difference, problems } = compare(input.graph, ctx);
        return { difference, problems };
      },
    }),
    defineProcedure({
      path: ["service", "graph", "change"],
      input: graphInput,
      output: changeSchema,
      metadata: {
        description: "This procedure goes to another graph while the nodes operate. Only the changed nodes, and the nodes that need them, start again.",
        effects: { reads: ["service.graph"], writes: ["service.graph"], idempotent: true },
      },
      handler: async (input, ctx): Promise<z.infer<typeof changeSchema>> => {
        const { run, nodes, difference, problems } = compare(input.graph, ctx);
        if (difference === null) return { outcome: "refused", difference, down: [], problems };
        const stops = [...difference.left, ...difference.changed, ...difference.dependents];
        const carrier = options.carriers?.find((each) => stops.includes(each));
        if (carrier !== undefined) throw new ServerError(`the change stops ${JSON.stringify(carrier)}, which carries this call`, "CONFLICT", false);
        try {
          const result: GraphChangeResult = await run.change({ nodes });
          return { ...result, problems: [] };
        } catch (error) {
          // the run has its own types and handlers, thus it can find a problem that this registry does not see
          if (error instanceof GraphError) return { outcome: "refused", difference: null, down: [], problems: error.problems };
          throw error;
        }
      },
    }),
    defineProcedure({
      path: ["service", "graph", "describe"],
      input: z.object({}),
      output: z.object({
        name: text,
        state: z.custom<GraphRun["state"]>((value) => typeof value === "string"),
        budget: planSchema.shape.budget,
        nodes: z.array(plannedSchema.extend({ description: text.nullable(), config: z.unknown() })),
      }),
      metadata: { description: "This procedure gives the graph that runs: each node with its config, its edges and its caps. It hides each secret.", effects: reads("service.graph") },
      handler: async () => {
        const { run } = running();
        const records = new Map(run.graph.nodes.map((node) => [node.id, node]));
        return {
          name: run.plan.name,
          state: run.state,
          budget: run.plan.budget,
          nodes: run.plan.nodes.map((node) => {
            const type = types.get(node.type);
            const record = { ...records.get(node.id) };
            // a graph with a type that the registry does not have shows no config: only a schema tells which field is a secret
            return { ...node, description: type?.description ?? null, config: type === undefined ? null : shownConfig(type.config, configOf(record)) };
          }),
        };
      },
    }),
    defineProcedure({
      path: ["service", "nodes", "list"],
      input: z.object({}),
      output: z.object({ nodes: z.array(z.object({ node: text, type: text, role, phase, health, restarts: z.number() })) }),
      metadata: { description: "This procedure gives the phase and the health of each node, in the sequence of the layers.", effects: reads("service.graph") },
      handler: async () => {
        const found = running();
        return {
          nodes: found.run.plan.nodes.map((node) => {
            const { type, role, phase, health, restarts } = reportOf(found, node.id);
            return { node: node.id, type, role, phase, health, restarts };
          }),
        };
      },
    }),
    defineProcedure({
      path: ["service", "nodes", "health"],
      input: nodeInput,
      output: reportSchema,
      metadata: { description: "This procedure gives the health of one node, with each cause and the path of dependencies to it.", effects: reads("service.graph") },
      handler: async (input) => reportOf(running(), input.node),
    }),
    defineProcedure({
      path: ["service", "node", "restart"],
      input: nodeInput,
      output: operated,
      metadata: {
        description: "This procedure restarts a node by its restart rule, and gives the nodes that it stopped. It ends when the node is open.",
        effects: { reads: ["service.graph"], writes: ["service.graph"] },
      },
      handler: async (input, ctx) => operate("restart", input.node, ctx),
    }),
    defineProcedure({
      path: ["service", "node", "drain"],
      input: nodeInput,
      output: operated,
      metadata: {
        description: "This procedure stops a node and each node that needs it. They stay down until a restart.",
        effects: { reads: ["service.graph"], writes: ["service.graph"], idempotent: true },
      },
      handler: async (input, ctx) => operate("drain", input.node, ctx),
    }),
  ];
};
