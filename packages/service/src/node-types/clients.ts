// The node type of each client of the package (SYS-173). The config of a node is the spec of its client as data, with its
// checks. One adapter makes each type, because each client has the one shape of `client/core.ts`. A driver loads when its
// client connects, thus a program that uses one type loads one driver.

import type { JsonSchema } from "@mark1russell7/optional/schema";
import type { CallContext } from "../call-context.ts";
import type { CheckOptions, Client, ClientJoin, ClientKnobs, ClientSpec } from "../client/core.ts";
import type { Clock } from "../clock.ts";
import type { Gate, Step } from "../description.ts";
import type { GrpcClient, GrpcClientOptions, GrpcClientSpec, GrpcKnobs } from "../grpc/client.ts";
import { grpcClient, specProblems as grpcProblems } from "../grpc/client.ts";
import type { HttpClient, HttpClientKnobs, HttpClientOptions, HttpClientSpec } from "../http-client/client.ts";
import { httpClient, specProblems as httpProblems } from "../http-client/client.ts";
import type { MongoClient, MongoClientOptions, MongoClientSpec, MongoKnobs } from "../mongodb/client.ts";
import { mongoClient, specProblems as mongoProblems } from "../mongodb/client.ts";
import type { PgClient, PgClientOptions, PgClientSpec, PgKnobs } from "../pg/client.ts";
import { pgClient, specProblems as pgProblems } from "../pg/client.ts";
import type { RabbitClient, RabbitClientOptions, RabbitClientSpec, RabbitKnobs } from "../rabbitmq/client.ts";
import { rabbitClient, specProblems as rabbitProblems } from "../rabbitmq/client.ts";
import type { RedisClient, RedisClientOptions, RedisClientSpec, RedisKnobs } from "../redis/client.ts";
import { redisClient, specProblems as redisProblems } from "../redis/client.ts";
import type { WsClient, WsClientOptions, WsClientSpec, WsKnobs } from "../websocket/client.ts";
import { specProblems as wsProblems, wsClient } from "../websocket/client.ts";
import type { NodeCheck, NodeType, SecretReference, SlotSpec } from "../graph-runner/types.ts";
import { defineType, EXTENT_SCHEMA, QUANTITY_SCHEMA, SECRET_SCHEMA } from "../graph-runner/types.ts";

/** The checks of a client node: the options of `client.checks()`, with the counts that trip and recover a check. */
export interface ClientChecks extends CheckOptions<Step> {
  /** The count of failures in sequence that trip a check. The default is 3. */
  readonly failAfter?: number | undefined;
  /** The count of passes in sequence that recover a check. The default is 1. */
  readonly recoverAfter?: number | undefined;
}

/** A text of a config that can be a secret reference: the name of a variable of the environment. */
export type SecretText = string | SecretReference;

/** The config of a client node: the spec of the client as data, and its checks. `host` and each secret can name a variable. */
export type ClientConfig<Spec extends ClientSpec> = Omit<Spec, "host" | "password" | "system" | "replies" | "username" | "user"> & {
  readonly host: SecretText;
  readonly password?: SecretText | undefined;
  readonly username?: SecretText | undefined;
  readonly user?: SecretText | undefined;
  readonly system?: string | null | undefined;
  readonly checks: ClientChecks;
};

/** A client node type gives a client of the package to its dependents. */
export type ClientNodeType<Spec extends ClientSpec, Value> = NodeType<ClientConfig<Spec>, Value, Readonly<Record<never, SlotSpec>>>;

/** The kind of the value of a knob: `time` has a bound, and `extent` can be "infinite". */
type KnobKind = "time" | "extent";

const POLL_SCHEMA: JsonSchema = {
  type: "object",
  properties: { interval: QUANTITY_SCHEMA, jitter: { type: "number", minimum: 0, exclusiveMaximum: 1 }, timeout: QUANTITY_SCHEMA },
  required: ["interval", "jitter", "timeout"],
  additionalProperties: false,
};

const GATE_SCHEMA: JsonSchema = { enum: ["readiness", "liveness", null] satisfies ReadonlyArray<Gate | null> as unknown[] };

const OPERATIONS_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: {
    type: "object",
    properties: {
      idempotent: {
        anyOf: [
          { type: "boolean" },
          { type: "object", properties: { key: { type: "string", minLength: 1 }, window: EXTENT_SCHEMA }, required: ["key", "window"], additionalProperties: false },
        ],
      },
    },
    required: ["idempotent"],
    additionalProperties: false,
  },
};

const SEEDS_SCHEMA: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: { host: { type: "string", minLength: 1 }, port: { type: "integer", minimum: 1, maximum: 65_535 } },
    required: ["host", "port"],
    additionalProperties: false,
  },
};

const TEXTS_SCHEMA: JsonSchema = { type: "object", additionalProperties: SECRET_SCHEMA };
const TEXT: JsonSchema = { type: "string", minLength: 1 };
const COUNT: JsonSchema = { type: "integer", minimum: 1 };

const poolSchema = (min: boolean): JsonSchema => ({
  type: "object",
  properties: { max: COUNT, ...(min ? { min: { type: "integer", minimum: 0 } } : {}) },
  required: min ? ["max", "min"] : ["max"],
  additionalProperties: false,
});

const checksSchema = (steps: readonly Step[]): JsonSchema => ({
  type: "object",
  properties: {
    poll: POLL_SCHEMA,
    steps: { type: "object", properties: Object.fromEntries(steps.map((step) => [step, GATE_SCHEMA])), additionalProperties: false },
    catalog: { anyOf: [{ const: true }, POLL_SCHEMA] },
    failAfter: COUNT,
    recoverAfter: COUNT,
  },
  required: ["poll", "steps"],
  additionalProperties: false,
});

/** This function gives the schema of the config of a client: the fields of each client, its knobs, and its own fields. */
const configSchema = (
  knobs: Readonly<Record<string, KnobKind>>,
  steps: readonly Step[],
  more: Readonly<Record<string, JsonSchema>>,
  required: readonly string[],
): JsonSchema => ({
  type: "object",
  properties: {
    host: SECRET_SCHEMA,
    port: { type: "integer", minimum: 1, maximum: 65_535 },
    password: SECRET_SCHEMA,
    system: { type: ["string", "null"] },
    knobs: {
      type: "object",
      properties: Object.fromEntries(Object.entries(knobs).map(([name, kind]) => [name, kind === "time" ? QUANTITY_SCHEMA : EXTENT_SCHEMA])),
      required: Object.keys(knobs),
      additionalProperties: false,
    },
    operations: OPERATIONS_SCHEMA,
    checks: checksSchema(steps),
    ...more,
  },
  required: ["host", "port", "knobs", "checks", ...required],
  additionalProperties: false,
});

const isReference = (value: unknown): value is SecretReference =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 1 && typeof (value as { env?: unknown }).env === "string";

/** This function gives a config with a mark in place of each secret reference, for the rules of the spec: a rule reads no secret. */
const unresolved = (value: unknown): unknown => {
  if (isReference(value)) return "secret";
  if (Array.isArray(value)) return value.map(unresolved);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, unresolved(each)]));
  return value;
};

/** This function gives the spec of a client from its config with the values of its secrets. */
const specOf = <Spec>(config: { readonly system?: string | null | undefined; readonly checks: ClientChecks }): Spec => {
  const { checks: _checks, system, ...spec } = config;
  return { ...spec, system: system ?? null } as unknown as Spec;
};

/** The parts that the types of two clients do not share. */
interface ClientParts<Spec extends ClientSpec, Value> {
  readonly type: string;
  readonly kind: string;
  readonly description: string;
  readonly knobs: Readonly<Record<keyof Spec["knobs"] & string, KnobKind>>;
  readonly steps?: readonly Step[] | undefined;
  readonly fields: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[] | undefined;
  problems(name: string, spec: Spec): string[];
  make(name: string, spec: Spec, on: { readonly clock: Clock; readonly random: () => number }): Value;
}

const CLIENT_STEPS: readonly Step[] = ["dial", "round-trip", "local-state"];

/** This function makes the node type of a client: `start` connects it, `stop` closes it, and its checks are the checks of the client. */
const clientType = <Spec extends ClientSpec<ClientKnobs>, Value extends Client<never, ClientJoin>>(parts: ClientParts<Spec, Value>): ClientNodeType<Spec, Value> =>
  defineType<ClientConfig<Spec>, Value>({
    type: parts.type,
    role: "resource",
    description: parts.description,
    provides: [parts.kind],
    config: configSchema(parts.knobs, parts.steps ?? CLIENT_STEPS, parts.fields, parts.required ?? []),
    problems: (config, id) => parts.problems(id, specOf<Spec>(unresolved(config) as ClientConfig<Spec>)),
    create: ({ id, config, clock, random, secrets }) => parts.make(id, specOf<Spec>(secrets(config)), { clock, random }),
    start: ({ id, value, signal, callContext }) => value.handle.connect(signal, { name: id, callContext }),
    stop: ({ value }) => value.handle.close(),
    checks: ({ config, value }) => {
      const { failAfter, recoverAfter, ...options } = config.checks;
      return value.checks(options as CheckOptions<never>).map(
        ([check, run]): NodeCheck => ({ name: check.step, gates: check.gates, poll: check.poll, failAfter, recoverAfter, run: async (signal) => run(signal) }),
      );
    },
  });

/** The options of a client type: the options of its client, but the clock and the call context, which come from the runner. */
export type ClientTypeOptions<Options extends { readonly clock?: Clock | undefined }> = Omit<Options, "clock" | "callContext"> & {
  /** The value `false` gives the client no call context. Without it, the client gets the call context of the runner at its start. */
  readonly callContext?: CallContext | false | undefined;
};

const BASE = { connect_bound: "time", request_timeout: "time", keepalive_idle: "extent", max_connection_age: "extent", close_bound: "time", retrans_giveup_time: "extent" } as const;
const RETRY = { retry_base: "time", retry_cap: "time" } as const;

/** This function makes the type `redis-client`. A node of the type gives a `RedisClient` of the entry `/redis`, of the kind `redis`. */
export const redisClientType = (options: ClientTypeOptions<RedisClientOptions> = {}): ClientNodeType<RedisClientSpec, RedisClient> =>
  clientType<RedisClientSpec, RedisClient>({
    type: "redis-client",
    kind: "redis",
    description: "A client of a Redis server.",
    knobs: { ...BASE, ...RETRY, driver_writeoff_time: "extent", heartbeat_interval: "extent", heartbeat_timeout: "time", client_retry_window: "extent" } satisfies Record<keyof RedisKnobs, KnobKind>,
    fields: { db: { type: "integer", minimum: 0 }, username: SECRET_SCHEMA, heartbeatMisses: COUNT },
    required: ["heartbeatMisses"],
    problems: redisProblems,
    make: (name, spec, on) => redisClient(name, spec, { ...on, ...options }),
  });

/** This function makes the type `pg-client`. A node of the type gives a `PgClient` of the entry `/pg`, of the kind `pg`. */
export const pgClientType = (options: ClientTypeOptions<PgClientOptions> = {}): ClientNodeType<PgClientSpec, PgClient> =>
  clientType<PgClientSpec, PgClient>({
    type: "pg-client",
    kind: "pg",
    description: "A pool of connections to a PostgreSQL server.",
    knobs: { ...BASE, statement_timeout: "extent", pool_idle_expiry: "extent" } satisfies Record<keyof PgKnobs, KnobKind>,
    steps: [...CLIENT_STEPS, "checkout"],
    fields: { database: TEXT, user: SECRET_SCHEMA, pool: poolSchema(true) },
    required: ["pool"],
    problems: pgProblems,
    make: (name, spec, { clock }) => pgClient(name, spec, { clock, ...options }),
  });

/** This function makes the type `mongodb-client`. A node of the type gives a `MongoClient` of the entry `/mongodb`, of the kind `mongodb`. */
export const mongoClientType = (options: ClientTypeOptions<MongoClientOptions> = {}): ClientNodeType<MongoClientSpec, MongoClient> =>
  clientType<MongoClientSpec, MongoClient>({
    type: "mongodb-client",
    kind: "mongodb",
    description: "A client of a MongoDB server or of a replica set.",
    knobs: {
      ...BASE,
      statement_timeout: "extent",
      heartbeat_interval: "time",
      client_retry_window: "time",
      checkout_timeout: "extent",
      pool_idle_expiry: "extent",
    } satisfies Record<keyof MongoKnobs, KnobKind>,
    fields: { database: TEXT, username: SECRET_SCHEMA, authSource: TEXT, replicaSet: TEXT, seeds: SEEDS_SCHEMA, pool: poolSchema(true) },
    required: ["database", "pool"],
    problems: mongoProblems,
    make: (name, spec, { clock }) => mongoClient(name, spec, { clock, ...options }),
  });

/** This function makes the type `rabbitmq-client`. A node of the type gives a `RabbitClient` of the entry `/rabbitmq`, of the kind `rabbitmq`. */
export const rabbitClientType = (options: ClientTypeOptions<RabbitClientOptions> = {}): ClientNodeType<RabbitClientSpec, RabbitClient> =>
  clientType<RabbitClientSpec, RabbitClient>({
    type: "rabbitmq-client",
    kind: "rabbitmq",
    description: "A client of a RabbitMQ broker, with one connection and its channel.",
    knobs: { ...BASE, ...RETRY, heartbeat_interval: "extent" } satisfies Record<keyof RabbitKnobs, KnobKind>,
    fields: { vhost: TEXT, username: SECRET_SCHEMA, seeds: SEEDS_SCHEMA },
    problems: rabbitProblems,
    make: (name, spec, on) => rabbitClient(name, spec, { ...on, ...options }),
  });

/** This function makes the type `http-client`. A node of the type gives an `HttpClient` of the entry `/http-client`, of the kind `http`. */
export const httpClientType = (options: ClientTypeOptions<HttpClientOptions> = {}): ClientNodeType<HttpClientSpec, HttpClient> =>
  clientType<HttpClientSpec, HttpClient>({
    type: "http-client",
    kind: "http",
    description: "A pool of connections to an HTTP server.",
    knobs: { ...BASE, pool_idle_expiry: "extent", hint_buffer: "time", server_idle_close: "extent" } satisfies Record<keyof HttpClientKnobs, KnobKind>,
    fields: {
      pool: poolSchema(false),
      check: { type: "object", properties: { method: TEXT, path: TEXT }, required: ["method", "path"], additionalProperties: false },
    },
    required: ["pool"],
    problems: httpProblems,
    make: (name, spec, { clock }) => httpClient(name, spec, { clock, ...options }),
  });

/**
 * This function makes the type `websocket-client`. A node of the type gives a `WsClient` of the entry `/websocket`, of the
 * kind `websocket`. The functions that match a reply to its request are not data, thus they are the option `replies`.
 */
export const wsClientType = (options: ClientTypeOptions<WsClientOptions> & Pick<WsClientSpec, "replies"> = {}): ClientNodeType<WsClientSpec, WsClient> => {
  const { replies, ...rest } = options;
  return clientType<WsClientSpec, WsClient>({
    type: "websocket-client",
    kind: "websocket",
    description: "A client of a WebSocket server, with one connection.",
    knobs: { ...BASE, ...RETRY, heartbeat_interval: "extent", heartbeat_timeout: "time" } satisfies Record<keyof WsKnobs, KnobKind>,
    fields: { path: TEXT, protocols: { type: "array", items: TEXT }, headers: TEXTS_SCHEMA, heartbeatMisses: COUNT },
    required: ["heartbeatMisses"],
    problems: wsProblems,
    make: (name, spec, on) => wsClient(name, replies === undefined ? spec : { ...spec, replies }, { ...on, ...rest }),
  });
};

/** This function makes the type `grpc-client`. A node of the type gives a `GrpcClient` of the entry `/grpc`, of the kind `grpc`. */
export const grpcClientType = (options: ClientTypeOptions<GrpcClientOptions> = {}): ClientNodeType<GrpcClientSpec, GrpcClient> =>
  clientType<GrpcClientSpec, GrpcClient>({
    type: "grpc-client",
    kind: "grpc",
    description: "A client of a gRPC server, with one channel.",
    knobs: {
      ...BASE,
      ...RETRY,
      keepalive_time: "extent",
      keepalive_timeout: "time",
      client_idle_timeout: "time",
      server_keepalive_min_time: "time",
      server_idle_close: "extent",
    } satisfies Record<keyof GrpcKnobs, KnobKind>,
    fields: { keepaliveWithoutCalls: { type: "boolean" }, metadata: TEXTS_SCHEMA, healthService: { type: "string" } },
    required: ["keepaliveWithoutCalls"],
    problems: grpcProblems,
    make: (name, spec, { clock }) => grpcClient(name, spec, { clock, ...options }),
  });
