// @mark1russell7/service/graph-runner: the runner of a service graph. A node type is data and steps, and a graph is a list
// of nodes. The check gives each problem of a graph with the path of the bad field, before a start. This entry names no type:
// the types of the clients and of the HTTP server are in the entry `/node-types`. It loads no `node:` module, thus a page can
// check and plan a graph.

export type {
  Admission,
  DepsOf,
  HandlerContext,
  NodeCaps,
  NodeCheck,
  NodeCheckReport,
  NodeContext,
  NodeHandler,
  NodeHealth,
  NodePhase,
  NodeReason,
  NodeReport,
  NodeRole,
  NodeStep,
  NodeType,
  NodeTypeSpec,
  SecretReference,
  Slot,
  SlotMap,
  SlotSpec,
  SlotValue,
  SoftDependency,
  StepContext,
  TypeRecord,
  TypeRegistry,
} from "./graph-runner/types.ts";
export { capsOf, defineType, EXTENT_SCHEMA, NODE_ROLES, NODE_STEPS, QUANTITY_SCHEMA, ROLE_CAPS, SECRET_SCHEMA, slot, typeRecord, typeRegistry } from "./graph-runner/types.ts";
export type {
  CheckGraphOptions,
  GraphCheck,
  NodePlace,
  NodeProblem,
  NodeProblemCode,
  NodeRestart,
  NodeRun,
  ResolvedEdge,
  RestartRule,
} from "./graph-runner/check.ts";
export { checkRecords, configOf, RESTART_RULES } from "./graph-runner/check.ts";
export type { PlannedNode, PlanResult, ServicePlan } from "./graph-runner/plan.ts";
export { checkGraph, NODE_RESTART, PLAN_FORMAT, planGraph } from "./graph-runner/plan.ts";
