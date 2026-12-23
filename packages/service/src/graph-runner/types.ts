// The node types of a service graph (SYS-173). A type is data and steps: its role, the JSON Schema of its config, its
// slots, what it gives to its dependents, its steps and its checks. The runner reads only this shape, thus it names no
// type. This file loads the schema checker of `@mark1russell7/optional`, and no `node:` module.

import { isOk } from "@mark1russell7/optional";
import type { JsonSchema, SchemaChecker } from "@mark1russell7/optional/schema";
import { schemaChecker } from "@mark1russell7/optional/schema";
import type { Quantity } from "@mark1russell7/quantity";
import type { CallContext } from "../call-context.ts";
import type { Clock } from "../clock.ts";
import type { Gate } from "../description.ts";
import type { Logger } from "../logger.ts";
import type { LoopMetrics } from "../loop-metrics.ts";
import type { CheckFn } from "../poller.ts";
import type { Poll } from "../timing.ts";
import type { Scope } from "../scope.ts";

/**
 * A node role tells what a node is for. The role gives the default cap of each step.
 * - `resource`: a client of a server, or a value that other nodes use.
 * - `host`: a server that takes the mounts of other nodes. It listens at `open`, after each mount.
 * - `source`: it brings work: a route, a consumer or a schedule.
 * - `view`: it shows the service: its health, its metrics or its administration.
 * - `policy`: a limiter, a breaker or a lease.
 */
export type NodeRole = "resource" | "host" | "source" | "view" | "policy";

/** These are the roles of a node type. */
export const NODE_ROLES: readonly NodeRole[] = ["resource", "host", "source", "view", "policy"];

/**
 * A node step is one step of the life of a node. The first three come in the sequence of the layers, and the last three in
 * the reverse sequence.
 */
export type NodeStep = "create" | "start" | "open" | "close" | "drain" | "stop";

/** These are the steps of a node, in their sequence. */
export const NODE_STEPS: readonly NodeStep[] = ["create", "start", "open", "close", "drain", "stop"];

/** The caps of a node: the most time of each step. A node uses only its own caps. */
export type NodeCaps = Readonly<Record<NodeStep, Quantity>>;

const seconds = (value: number): Quantity => ({ value, unit: "s" });

/**
 * These caps are the default of each role. They take the place of the fixed stages of `run()`.
 * A source and a host stop their intake at `close`, and their work ends at `drain`. A resource closes at `stop`, after each
 * node that uses it.
 */
export const ROLE_CAPS: Readonly<Record<NodeRole, NodeCaps>> = {
  resource: { create: seconds(1), start: seconds(30), open: seconds(5), close: seconds(1), drain: seconds(5), stop: seconds(5) },
  host: { create: seconds(1), start: seconds(5), open: seconds(5), close: seconds(1), drain: seconds(20), stop: seconds(5) },
  source: { create: seconds(1), start: seconds(5), open: seconds(5), close: seconds(1), drain: seconds(20), stop: seconds(5) },
  view: { create: seconds(1), start: seconds(5), open: seconds(5), close: seconds(1), drain: seconds(1), stop: seconds(5) },
  policy: { create: seconds(1), start: seconds(5), open: seconds(5), close: seconds(1), drain: seconds(1), stop: seconds(5) },
};

/** The health of a node: `ready`, `degraded` (a soft dependency is down) or `down`. */
export type NodeHealth = "ready" | "degraded" | "down";

/** A soft dependency is the value of a soft slot. It has the health of the node behind it, and its value. The value is null when the node is down. */
export interface SoftDependency<Value> {
  readonly state: NodeHealth;
  readonly value: Value | null;
}

declare const VALUE: unique symbol;

/** A slot spec is a place for a dependency of a node, as data. */
export interface SlotSpec {
  /** This name is the kind that the dependency gives, for example `http-host`. Without it, the slot takes each node. */
  readonly kind?: string | undefined;
  /** This edge is the edge of the slot. A soft slot takes a node that can be down. The default is `hard`. */
  readonly edge?: "hard" | "soft" | undefined;
  /** With true, the slot can be empty. A hard slot that is not optional and is empty stops the start. */
  readonly optional?: boolean | undefined;
  /** This text tells what the node does with the dependency. */
  readonly description?: string | undefined;
}

/** A slot is a slot spec with the type of its value. The type has no value at run time. */
export type Slot<Value = unknown, Spec extends SlotSpec = SlotSpec> = Spec & { readonly [VALUE]?: Value };

/** The slots of a type, by name. The name `*` is for each other dependency of the node, by the name that the node gives it. */
export type SlotMap = Readonly<Record<string, SlotSpec>>;

/** This function gives a slot the type of its value: `slot<PgClient>()({ kind: "pg" })`. */
export const slot =
  <Value>() =>
  <const Spec extends SlotSpec>(spec: Spec): Slot<Value, Spec> =>
    spec;

/** The value of a slot, as a node reads it. */
export type SlotValue<Spec extends SlotSpec> = Spec extends { readonly [VALUE]?: infer Value }
  ? Spec extends { readonly edge: "soft" }
    ? SoftDependency<Value>
    : Spec extends { readonly optional: true }
      ? Value | undefined
      : Value
  : unknown;

/** The dependencies of a node, by slot. Each read gives the value of that time: after a restart, it is the new value. */
export type DepsOf<Slots extends SlotMap> = { readonly [Name in keyof Slots as Name extends "*" ? never : Name]: SlotValue<Slots[Name]> };

/** A secret reference names a variable of the environment. The record of a node holds the name, and not the value. */
export interface SecretReference {
  readonly env: string;
}

/** An admission tells if a source can take work at this time. */
export type Admission = { readonly ok: true; readonly state: NodeHealth } | { readonly ok: false; readonly because: readonly NodeReason[] };

/** A node reason is one cause of a node that is not ready, with the path of dependencies to it. */
export interface NodeReason {
  /** This id is the node with the cause. */
  readonly node: string;
  /** This text is the check that fails, or the phase of the node. */
  readonly check: string;
  /** This time is the start of the cause, in milliseconds on the clock of the runner. */
  readonly since: number;
  /** This path goes from the node of the question to the node of the cause, along the dependencies. */
  readonly path: readonly string[];
}

/** A node handler is a function of the program that a source starts for each unit of work. Its argument has the dependencies of the node. */
export type NodeHandler = (context: never) => unknown;

/** The part of the context that each handler gets, beside the facts of its source. */
export interface HandlerContext<Deps = Readonly<Record<string, unknown>>> {
  readonly node: string;
  readonly deps: Deps;
}

/** The context of the step `create`. The dependencies exist, and the step does no input or output. */
export interface NodeContext<Config = unknown, Slots extends SlotMap = SlotMap, Event = never> {
  readonly id: string;
  readonly type: string;
  readonly config: Config;
  /** The dependencies by slot. A dependency of the slot `*` has the name that the node gives it. */
  readonly deps: DepsOf<Slots>;
  readonly clock: Clock;
  readonly random: () => number;
  readonly logger: Logger;
  /** This scope is the scope of the work of this start of the node. It closes at the end of the step `stop`. */
  readonly scope: Scope;
  /** These instruments take the records of a loop of the node, when the program has telemetry. */
  readonly loopMetrics: LoopMetrics | undefined;
  /** This call context gives the spans, the metrics and the trace of each call of the node, when the program has telemetry. */
  readonly callContext: CallContext | undefined;
  /** This function gives a value with each secret reference in it as the value of its variable. It throws for a variable that is not set. */
  secrets<T>(value: T): T;
  /** This function starts the handler of the node with the facts of one unit of work and the dependencies of the node. */
  handle(event: Event): Promise<unknown>;
  /** This function tells if the node can take work: its own checks pass, and each hard dependency is ready. */
  admit(): Admission;
  /** This function adds a listener of the admission, and gives the function that removes it. */
  onAdmission(listener: (admission: Admission) => void): () => void;
  /** This function gives the health of a node and the reasons, for a view. It gives null for an id that is not in the graph. */
  health(id: string): NodeReport | null;
  /** This function gives the ids of the nodes, for a view. */
  readonly nodes: readonly string[];
  /** This function tells the runner that the node failed. The restart rule of the node then applies. */
  fail(error: unknown): void;
}

/** The context of each later step: the value of `create`, and the signal and the deadline of the step. */
export interface StepContext<Config = unknown, Value = unknown, Slots extends SlotMap = SlotMap, Event = never> extends NodeContext<Config, Slots, Event> {
  readonly value: Value;
  /** This signal aborts at the cap of the step. In `drain`, it aborts a short time before the cap: work in flight then ends itself. */
  readonly signal: AbortSignal;
  /** This time is the cap of the step, in milliseconds on the clock. */
  readonly deadline: number;
}

/** A node check is one check of a node. The runner polls it from the end of the step `open`. */
export interface NodeCheck {
  /** This name is unique in the node, for example `round-trip`. */
  readonly name: string;
  /** With `readiness`, a failure makes the node down. With `liveness`, it restarts the node. With null, it only reports. */
  readonly gates: Gate | null;
  readonly poll: Poll;
  /** The count of failures in sequence that trip the check. The default is 3. */
  readonly failAfter?: number | undefined;
  /** The count of passes in sequence that recover it. The default is 1. */
  readonly recoverAfter?: number | undefined;
  /** This function passes with no value or `ok`. It fails with another outcome, a throw or no answer in the timeout of the poll. */
  run(signal: AbortSignal): ReturnType<CheckFn>;
}

/** The spec of a node type. `defineType` makes the type. */
export interface NodeTypeSpec<Config = unknown, Value = unknown, Slots extends SlotMap = SlotMap, Event = never> {
  /** This name is the `type` of the nodes, for example `redis-client`. */
  readonly type: string;
  readonly role: NodeRole;
  /** This text tells what a node of the type does. */
  readonly description?: string | undefined;
  /** This JSON Schema of draft 2020-12 accepts the config: each field of the node but `id`, `type`, `dependencies` and `run`. */
  readonly config: JsonSchema;
  readonly slots?: Slots | undefined;
  /** These kinds are what the value is for a slot, for example `http-host`. */
  readonly provides?: readonly string[] | undefined;
  /** With true, each node of the type needs a handler of the program. */
  readonly handler?: boolean | undefined;
  /** These caps change the caps of the role. */
  readonly caps?: Partial<NodeCaps> | undefined;
  /** This method gives the problems of a config that the schema cannot tell, for example a bound that is longer than another. */
  problems?(config: Config, id: string): readonly string[];
  /** This step makes the value of the node, with no input or output. Each later step and each dependent gets the value. */
  create(context: NodeContext<Config, Slots, Event>): Value | Promise<Value>;
  /** This step connects the node. */
  start?(context: StepContext<Config, Value, Slots, Event>): Promise<void> | void;
  /** This step lets work in. It comes after the start of each node. */
  open?(context: StepContext<Config, Value, Slots, Event>): Promise<void> | void;
  /** This step stops new work. */
  close?(context: StepContext<Config, Value, Slots, Event>): Promise<void> | void;
  /** This step waits for the work in flight. */
  drain?(context: StepContext<Config, Value, Slots, Event>): Promise<void> | void;
  /** This step gives the resources back. It comes after each start of the node, also after a start that failed. */
  stop?(context: StepContext<Config, Value, Slots, Event>): Promise<void> | void;
  /** This method gives the checks of a node. */
  checks?(context: NodeContext<Config, Slots, Event> & { readonly value: Value }): readonly NodeCheck[];
}

/** A node type is a checked spec with the checker of its config. */
export interface NodeType<Config = unknown, Value = unknown, Slots extends SlotMap = SlotMap, Event = never> extends NodeTypeSpec<Config, Value, Slots, Event> {
  readonly accepts: SchemaChecker<Config>;
}

/** A type record is a node type as data, for a list of the types. */
export interface TypeRecord {
  readonly type: string;
  readonly role: NodeRole;
  readonly description: string | null;
  readonly config: JsonSchema;
  readonly slots: Readonly<Record<string, SlotSpec>>;
  readonly provides: readonly string[];
  readonly handler: boolean;
  /** These are the steps that the type has. */
  readonly steps: readonly NodeStep[];
  readonly caps: NodeCaps;
}

/** The report of one node for a view and for a procedure. */
export interface NodeReport {
  readonly node: string;
  readonly type: string;
  readonly role: NodeRole;
  readonly phase: NodePhase;
  readonly health: NodeHealth;
  /** This flag is false for a node that is down. A degraded node is ready. */
  readonly ready: boolean;
  /** This flag is false when a liveness check of the node trips. */
  readonly alive: boolean;
  readonly because: readonly NodeReason[];
  /** The restarts of the node from the start of the service. */
  readonly restarts: number;
  readonly checks: readonly NodeCheckReport[];
}

/** The report of one check of a node. */
export interface NodeCheckReport {
  readonly name: string;
  readonly gates: Gate | null;
  /** The state of the check: `pending` has no answer yet. */
  readonly state: "pending" | "passing" | "failing";
  readonly since: number;
  readonly cause: string | null;
}

/**
 * The phase of a node. `waiting` is a node that a dependency holds down. `backoff` is a failed node before its next start.
 * `held` is a node that an operator drained.
 */
export type NodePhase = "idle" | "creating" | "created" | "starting" | "started" | "opening" | "running" | "closing" | "draining" | "stopping" | "stopped" | "waiting" | "backoff" | "held";

const NAME = /^[A-Za-z][A-Za-z0-9._-]*$/;

/** This function gives the caps of a type: the caps of its role with its own changes. */
export const capsOf = (type: Pick<NodeTypeSpec, "role" | "caps">): NodeCaps => ({ ...ROLE_CAPS[type.role], ...type.caps });

/** This function gives the problems of the name, the role and the slots of a spec. */
const specProblems = (spec: Pick<NodeTypeSpec, "type" | "role" | "slots">): string[] => {
  const problems: string[] = [];
  if (!NAME.test(spec.type)) problems.push(`the name ${JSON.stringify(spec.type)} is not a letter and then letters, digits, ".", "_" or "-"`);
  if (!NODE_ROLES.includes(spec.role)) problems.push(`the role ${String(spec.role)} is not one of ${NODE_ROLES.join(", ")}`);
  for (const [name, { edge }] of Object.entries(spec.slots ?? {}))
    if (edge !== undefined && edge !== "hard" && edge !== "soft") problems.push(`the slot ${name} has the edge ${String(edge)}: a slot is hard or soft`);
  return problems;
};

/**
 * This function makes a node type. It reads the schema of the config one time. It throws for a schema with a problem, a
 * wrong name and a wrong slot. Thus a bad type fails when the program loads, not when a graph uses it.
 */
export const defineType = <Config, Value, const Slots extends SlotMap = Readonly<Record<never, SlotSpec>>, Event = never>(
  spec: NodeTypeSpec<Config, Value, Slots, Event>,
): NodeType<Config, Value, Slots, Event> => {
  const checker = schemaChecker<Config>(spec.config);
  const problems = [
    ...specProblems(spec),
    ...(isOk(checker) ? [] : checker.error.map(({ pointer, problem }) => `the schema of the config at ${pointer === "" ? "the root" : pointer}: ${problem}`)),
  ];
  if (problems.length > 0 || !isOk(checker)) throw new Error(`the node type ${JSON.stringify(spec.type)} has problems: ${problems.join("; ")}`);
  // the steps are methods of the spec, thus the type keeps them as own fields
  return { ...spec, accepts: checker.value };
};

/** A type registry holds the node types of a program by their names. */
export interface TypeRegistry {
  get(type: string): NodeType | undefined;
  /** This method gives each type as data, in the sequence of the names. */
  list(): readonly TypeRecord[];
}

/** This function gives a type as data. */
export const typeRecord = (type: NodeType): TypeRecord => ({
  type: type.type,
  role: type.role,
  description: type.description ?? null,
  config: type.config,
  slots: Object.fromEntries(Object.entries(type.slots ?? {}).map(([name, spec]) => [name, { ...spec }])),
  provides: type.provides ?? [],
  handler: type.handler === true,
  steps: NODE_STEPS.filter((step) => typeof type[step] === "function"),
  caps: capsOf(type),
});

/** This function makes a registry of node types. It throws for two types with one name. */
export const typeRegistry = (types: readonly NodeType[]): TypeRegistry => {
  const byName = new Map<string, NodeType>();
  for (const type of types) {
    if (byName.has(type.type)) throw new Error(`two node types have the name ${JSON.stringify(type.type)}`);
    byName.set(type.type, type);
  }
  return {
    get: (type) => byName.get(type),
    list: () => [...byName.keys()].sort().map((name) => typeRecord(byName.get(name)!)),
  };
};

const NUMBER_OR_INFINITE = { anyOf: [{ type: "number" }, { const: "infinite" }] };

/** The JSON Schema of an amount with a unit, for the config of a type. */
export const QUANTITY_SCHEMA: JsonSchema = {
  type: "object",
  properties: { value: { type: "number" }, unit: { type: "string", minLength: 1 } },
  required: ["value", "unit"],
  additionalProperties: false,
};

/** The JSON Schema of an amount that can have no bound, for the config of a type. */
export const EXTENT_SCHEMA: JsonSchema = {
  type: "object",
  properties: { value: NUMBER_OR_INFINITE, unit: { type: "string", minLength: 1 } },
  required: ["value", "unit"],
  additionalProperties: false,
};

/**
 * The JSON Schema of a text that can be a secret reference: `{ "env": "REDIS_PASSWORD" }`. The mark `writeOnly` tells a view
 * to hide the text: `shownConfig` obeys it.
 */
export const SECRET_SCHEMA: JsonSchema = {
  writeOnly: true,
  anyOf: [{ type: "string" }, { type: "object", properties: { env: { type: "string", minLength: 1 } }, required: ["env"], additionalProperties: false }],
};
