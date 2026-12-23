import { describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import { PG_STARTING_KNOBS } from "../pg/starting.ts";
import { STARTING_POLL } from "../client/core.ts";
import { builtInTypes } from "../node-types.ts";
import { checkRecords } from "./check.ts";
import { capsOf, defineType, slot, typeRecord, typeRegistry } from "./types.ts";

const types = typeRegistry(builtInTypes());

const KNOBS = {
  server_idle_close: { value: 6, unit: "s" },
  server_idle_sweep_interval: { value: 1, unit: "s" },
  server_retry_after: { value: 1, unit: "s" },
};
const DB = {
  id: "db",
  type: "pg-client",
  host: { env: "DB_HOST" },
  port: 5432,
  password: { env: "DB_PASSWORD" },
  pool: { max: 4, min: 0 },
  knobs: PG_STARTING_KNOBS,
  checks: { poll: STARTING_POLL, steps: { "round-trip": "readiness", checkout: null } },
};
const HTTP = { id: "http", type: "http-server", port: 0, knobs: KNOBS };
const ROUTE = { id: "orders", type: "http-route", method: "GET", path: "/orders/:id", dependencies: { host: "http", db: "db" } };

const graph = (...nodes: readonly unknown[]): unknown => ({ format: GRAPH_FORMAT, name: "shop", nodes });
const problemsOf = (value: unknown, handlers?: readonly string[]): string[] =>
  checkRecords(value, { types, handlers }).problems.map(({ code, path, problem }) => `${code} ${path} ${problem}`);

describe("the check of the records of a graph (SYS-173)", () => {
  it("accepts a graph of built-in types, and gives each edge its slot", () => {
    const check = checkRecords(graph(DB, HTTP, ROUTE), { types, handlers: ["orders"] });
    expect(check.problems).toEqual([]);
    expect(check.edges.get("orders")).toEqual([
      { slot: "host", name: "host", ref: "http", edge: "hard" },
      { slot: "*", name: "db", ref: "db", edge: "hard" },
    ]);
  });

  it("puts a dependency of a list in the slot of its kind, and then in the free slot by its id", () => {
    const check = checkRecords(graph(DB, HTTP, { ...ROUTE, dependencies: ["db", "http"] }), { types });
    expect(check.problems).toEqual([]);
    expect(check.edges.get("orders")).toEqual([
      { slot: "*", name: "db", ref: "db", edge: "hard" },
      { slot: "host", name: "host", ref: "http", edge: "hard" },
    ]);
  });

  it("refuses an unknown type with the path of the type", () => {
    expect(problemsOf(graph({ id: "db", type: "oracle-client" }))).toEqual(['unknown-type /nodes/0/type the type "oracle-client" is not a type of the program']);
  });

  it("refuses a config that fails its schema with the path of the bad field", () => {
    const wrong = { ...DB, port: "5432", knobs: { ...DB.knobs, connect_bound: { value: "infinite", unit: "s" } } };
    const paths = checkRecords(graph(wrong), { types }).problems.map(({ code, path }) => `${code} ${path}`);
    expect(paths).toContain("config /nodes/0/port");
    expect(paths).toContain("config /nodes/0/knobs/connect_bound/value");
    expect(paths).toHaveLength(2);
    // a field that no schema names is a problem too, thus a typing error in a name is not silent
    expect(problemsOf(graph({ ...DB, poool: 1 }))[0]).toMatch(/^config \/nodes\/0\/poool /);
  });

  it("refuses a config that breaks a rule of its client, and the rule reads no secret", () => {
    expect(problemsOf(graph({ ...DB, pool: { max: 1, min: 2 } }))).toEqual(["config /nodes/0 db's pool has a min of 2, not a whole number from 0 to its max"]);
  });

  it("refuses a wrong slot, a wrong kind, an empty hard slot and an unknown node, each with its path", () => {
    expect(problemsOf(graph(DB, HTTP, { ...HTTP, id: "other", dependencies: { db: "db" } }))).toEqual([
      'unknown-slot /nodes/2/dependencies/db the slot "db" is unknown: the type http-server has no slots',
    ]);
    expect(problemsOf(graph(DB, { ...ROUTE, dependencies: { host: "db" } }))).toEqual([
      'wrong-kind /nodes/1/dependencies/host the slot host takes the kind http-host, and the node "db" of the type pg-client gives pg',
    ]);
    expect(problemsOf(graph(DB, { ...ROUTE, dependencies: { db: "db" } }))).toEqual(["empty-slot /nodes/1/dependencies/host the hard slot host of the kind http-host is empty"]);
    expect(problemsOf(graph(HTTP, { ...ROUTE, dependencies: { host: "http", db: "db" } }))).toEqual(['unknown-node /nodes/1/dependencies/db the node "db" is not in the graph']);
  });

  it("refuses a soft edge on a hard slot, and takes it on a free slot", () => {
    expect(problemsOf(graph(HTTP, { ...ROUTE, dependencies: { host: { ref: "http", edge: "soft" } } }))).toEqual([
      "wrong-edge /nodes/1/dependencies/host/edge the slot host is hard: the node needs its value, thus the edge cannot be soft",
    ]);
    expect(problemsOf(graph(DB, HTTP, { ...ROUTE, dependencies: { host: "http", cache: { ref: "db", edge: "soft" } } }))).toEqual([]);
  });

  it("refuses two nodes with one id, a record that is not a node, a wrong format and a value that is not a graph", () => {
    expect(problemsOf(graph(HTTP, HTTP))).toEqual(['duplicate-id /nodes/1/id two nodes have the id "http"']);
    expect(problemsOf(graph(null, { type: "http-server" }))).toEqual(["record /nodes/0 the node is not a record", "record /nodes/1/id the id is not a text with characters"]);
    expect(problemsOf({ format: "x", name: "", nodes: {} })).toEqual([
      `format /format the format is "x", not ${GRAPH_FORMAT}`,
      "record /name the name is not a text with characters",
      "record /nodes the nodes are not a list",
    ]);
    for (const value of [null, undefined, 1, "x", []]) expect(problemsOf(value)).toEqual(["format  the graph is not a record"]);
  });

  it("refuses a source with no handler, and a handler of no node", () => {
    expect(problemsOf(graph(HTTP, { ...ROUTE, dependencies: { host: "http" } }), ["order"])).toEqual([
      "no-handler /nodes/1 the program gives no handler for the node, and the type http-route needs one",
      'no-handler /nodes the program has a handler for "order", which is not a node',
    ]);
  });

  it("refuses each wrong setting of the runner in the field run", () => {
    const run = { caps: { start: { value: 0, unit: "s" }, begin: 1 }, restart: { rule: "some", limit: { restarts: -1, within: 5 }, backoff: { base: "1" } }, retry: 1 };
    expect(checkRecords(graph({ ...HTTP, run }), { types }).problems.map(({ code, path }) => `${code} ${path}`)).toEqual([
      "run /nodes/0/run/retry",
      "run /nodes/0/run/caps/start",
      "run /nodes/0/run/caps/begin",
      "run /nodes/0/run/restart/rule",
      "run /nodes/0/run/restart/backoff",
      "run /nodes/0/run/restart/limit/restarts",
      "run /nodes/0/run/restart/limit/within",
    ]);
  });

  it("writes the pointer of a name with a slash as RFC 6901 does", () => {
    expect(problemsOf(graph(HTTP, { ...ROUTE, dependencies: { host: "http", "a/b": "db" } }))).toEqual(['unknown-node /nodes/1/dependencies/a~1b the node "db" is not in the graph']);
  });
});

describe("defineType and the registry (SYS-173)", () => {
  const create = (): null => null;

  it("refuses a type with a wrong name, a wrong role, a wrong slot or a wrong schema when the program loads", () => {
    expect(() => defineType({ type: "1 x", role: "thing" as "view", config: {}, slots: { a: { edge: "after" as "hard" } }, create })).toThrow(
      /the name "1 x" is not .*; the role thing is not one of .*; the slot a has the edge after/,
    );
    expect(() => defineType({ type: "x", role: "view", config: { type: "nothing" } as never, create })).toThrow(/the schema of the config at/);
  });

  it("refuses two types with one name", () => {
    const type = defineType({ type: "x", role: "view", config: {}, create });
    expect(() => typeRegistry([type, type])).toThrow('two node types have the name "x"');
  });

  it("gives each type as data, in the sequence of the names", () => {
    const list = types.list();
    expect(list.map(({ type, role, provides }) => `${type} ${role} ${provides.join(",")}`)).toEqual([
      "graph-health view ",
      "grpc-client resource grpc",
      "http-client resource http",
      "http-route source ",
      "http-server host http-host",
      "mongodb-client resource mongodb",
      "pg-client resource pg",
      "rabbitmq-client resource rabbitmq",
      "rabbitmq-consumer source ",
      "redis-client resource redis",
      "schedule source ",
      "websocket-client resource websocket",
    ]);
    // the list is data: it goes over a wire with no loss
    expect(JSON.parse(JSON.stringify(list))).toEqual(list);
    expect(list.find(({ type }) => type === "http-route")).toMatchObject({ handler: true, steps: ["create", "start", "close", "drain", "stop"], slots: { host: { kind: "http-host" } } });
  });

  it("takes the caps of the role, and the type can change one", () => {
    const type = defineType({ type: "x", role: "resource", config: {}, caps: { start: { value: 90, unit: "s" } }, slots: { a: slot<number>()({ kind: "k" }) }, create });
    expect(capsOf(type)).toMatchObject({ start: { value: 90, unit: "s" }, stop: { value: 5, unit: "s" } });
    expect(typeRecord(type).caps).toEqual(capsOf(type));
  });
});
