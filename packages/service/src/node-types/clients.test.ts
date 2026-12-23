import { isOk } from "@mark1russell7/optional";
import { describe, expect, it } from "vitest";
import { STARTING_POLL } from "../client/core.ts";
import { fakeClock } from "../testing.ts";
import { configOf } from "../graph-runner/check.ts";
import type { NodeContext, NodeType } from "../graph-runner/types.ts";
import { GRPC_CLIENT_STARTING_KNOBS } from "../grpc/starting.ts";
import { HTTP_CLIENT_STARTING_KNOBS } from "../http-client/starting.ts";
import { MONGO_STARTING_KNOBS } from "../mongodb/starting.ts";
import { builtInTypes } from "../node-types.ts";
import { PG_STARTING_KNOBS } from "../pg/starting.ts";
import { RABBIT_STARTING_KNOBS } from "../rabbitmq/starting.ts";
import { WS_CLIENT_STARTING_KNOBS } from "../websocket/starting.ts";

const REDIS_KNOBS = {
  connect_bound: { value: 5, unit: "s" },
  request_timeout: { value: 9.5, unit: "s" },
  driver_writeoff_time: { value: "infinite", unit: "s" },
  heartbeat_interval: { value: 4, unit: "s" },
  heartbeat_timeout: { value: 3, unit: "s" },
  client_retry_window: { value: "infinite", unit: "s" },
  retry_base: { value: 0.5, unit: "s" },
  retry_cap: { value: 4, unit: "s" },
  keepalive_idle: { value: 30, unit: "s" },
  max_connection_age: { value: "infinite", unit: "s" },
  close_bound: { value: 2, unit: "s" },
  retrans_giveup_time: { value: 924.6, unit: "s" },
};

/** One valid config for each client type. The configs are data: they come from JSON. */
const CONFIGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = JSON.parse(
  JSON.stringify({
    "redis-client": { port: 6379, knobs: REDIS_KNOBS, heartbeatMisses: 1, username: { env: "USER_NAME" }, password: { env: "SECRET" } },
    "pg-client": { port: 5432, knobs: PG_STARTING_KNOBS, pool: { max: 4, min: 0 }, user: { env: "USER_NAME" }, password: { env: "SECRET" } },
    "mongodb-client": { port: 27017, database: "shop", knobs: MONGO_STARTING_KNOBS, pool: { max: 4, min: 0 }, seeds: [{ host: "b", port: 27017 }] },
    "rabbitmq-client": { port: 5672, knobs: RABBIT_STARTING_KNOBS, operations: { "publish x": { idempotent: { key: "message-id", window: { value: 1, unit: "h" } } } } },
    "http-client": { port: 80, knobs: HTTP_CLIENT_STARTING_KNOBS, pool: { max: 4 }, check: { method: "GET", path: "/health" } },
    "websocket-client": { port: 80, knobs: WS_CLIENT_STARTING_KNOBS, heartbeatMisses: 1, headers: { authorization: { env: "SECRET" } } },
    "grpc-client": { port: 50051, knobs: GRPC_CLIENT_STARTING_KNOBS, keepaliveWithoutCalls: false, metadata: { authorization: { env: "SECRET" } } },
  }),
);

const ENV: Readonly<Record<string, string>> = { HOST: "db.test", SECRET: "s3cret", USER_NAME: "shop" };

/** This function gives the values of the references, as the runner does. */
const secrets = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (_key, each: unknown) =>
    typeof each === "object" && each !== null && "env" in each && Object.keys(each).length === 1 ? ENV[(each as { env: string }).env] : each,
  ) as T;

const types = new Map(builtInTypes().map((type) => [type.type, type]));
const nodeOf = (name: string): Record<string, unknown> => ({
  id: "x",
  type: name,
  host: { env: "HOST" },
  checks: { poll: STARTING_POLL, steps: { "round-trip": "readiness", dial: null }, failAfter: 2 },
  ...CONFIGS[name],
});

describe("the type of each client of the package (SYS-173)", () => {
  it.each(Object.keys(CONFIGS))("%s accepts its config as JSON, makes its client with no input or output, and gives its checks", (name) => {
    const type = types.get(name) as NodeType;
    const config = configOf(nodeOf(name));
    const read = type.accepts(config);
    expect(isOk(read) ? [] : read.error).toEqual([]);
    expect(type.problems?.(config, "x")).toEqual([]);
    const context = { id: "x", type: name, config, clock: fakeClock(), random: () => 0.5, secrets } as unknown as NodeContext;
    const value = type.create(context) as { readonly name: string; readonly declaration: unknown; readonly joins: readonly unknown[] };
    expect(value.name).toBe("x");
    expect(value.joins).toEqual([]);
    // the declaration of the client holds no secret
    expect(JSON.stringify(value.declaration)).not.toContain("s3cret");
    const checks = type.checks!({ ...context, value } as never);
    expect(checks.map(({ name: check, gates, failAfter }) => ({ check, gates, failAfter }))).toEqual(
      expect.arrayContaining([
        { check: "dial", gates: null, failAfter: 2 },
        { check: "round-trip", gates: "readiness", failAfter: 2 },
      ]),
    );
    expect(checks).toHaveLength(2);
  });

  it.each(Object.keys(CONFIGS))("%s refuses a config with no knob, and names the knob", (name) => {
    const config = configOf(nodeOf(name)) as { knobs: Record<string, unknown> };
    for (const knob of Object.keys(config.knobs)) {
      const { [knob]: _gone, ...knobs } = config.knobs;
      const read = (types.get(name) as NodeType).accepts({ ...config, knobs });
      expect(isOk(read) ? [] : read.error.map(({ pointer }) => pointer), knob).toEqual([`/knobs/${knob}`]);
    }
  });
});
