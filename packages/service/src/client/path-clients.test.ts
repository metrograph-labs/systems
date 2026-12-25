// The clients of HTTP and WebSocket on a changed path, and the diagnosis of the WebSocket client (SYS-139 part 2).

import type { RequestListener, Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OPTIONS, portOf, verdictOf } from "../diagnosis-rig.ts";
import type { Action, DiagnosisEvent, DiagnosisOptions, DiagnosisPort, DiagnosisRecord, Failure } from "../diagnosis.ts";
import { diagnosis } from "../diagnosis.ts";
import type { HttpClientSpec } from "../http-client.ts";
import { httpClient } from "../http-client.ts";
import { fakeClock } from "../testing.ts";
import type { WsClientSpec, WsConnectOptions } from "../websocket.ts";
import { nodeWs, wsClient } from "../websocket.ts";
import { fakeWsServer } from "../websocket/fake.ts";
import { nodeResolve } from "./path.ts";

const s = (value: number) => ({ value, unit: "s" });
const ms = (value: number) => ({ value, unit: "ms" });
const never = { value: "infinite" as const, unit: "s" };

const HTTP: Omit<HttpClientSpec, "port"> = {
  host: "localhost",
  system: "systems.component.http",
  knobs: {
    connect_bound: s(2),
    request_timeout: s(2),
    pool_idle_expiry: s(4),
    hint_buffer: s(1),
    server_idle_close: s(6),
    keepalive_idle: s(1),
    max_connection_age: never,
    close_bound: s(2),
    retrans_giveup_time: s(924.6),
  },
  pool: { max: 2 },
  operations: {},
};

const WS: WsClientSpec = {
  host: "feed",
  port: 8080,
  path: "/",
  system: "systems.component.websocket",
  knobs: {
    connect_bound: ms(500),
    request_timeout: ms(800),
    heartbeat_interval: s(1),
    heartbeat_timeout: ms(500),
    retry_base: ms(100),
    retry_cap: ms(400),
    keepalive_idle: s(5),
    max_connection_age: never,
    close_bound: ms(300),
    retrans_giveup_time: s(924.6),
  },
  heartbeatMisses: 2,
  replies: { reply: () => null },
  operations: {},
};

const TWO = ["127.0.0.1", "127.0.0.2"];
const resolve = async () => TWO.map((address) => ({ address, family: 4 }));
const servers: Server[] = [];

/** This function starts one server for each address, on one port. */
const pair = async (listener?: RequestListener): Promise<number> => {
  let port = 0;
  for (const host of TWO) {
    const server = createServer(listener);
    servers.push(server);
    await new Promise<void>((done, reject) => server.once("error", reject).listen(port, host, done));
    ({ port } = server.address() as AddressInfo);
  }
  return port;
};

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

describe("change-path on real sockets", () => {
  it("moves the next HTTP request to the next address, and leaves the free socket of the old path alone", async () => {
    const port = await pair((_, res) => res.end("ok"));
    const client = httpClient("api", { ...HTTP, port }, { resolve, dial: async () => {} });
    const get = { method: "GET", path: "/" };
    try {
      await client.handle.connect(new AbortController().signal);
      await client.request(get);
      expect(client.joins.map((join) => join.remoteAddress)).toEqual(["127.0.0.1"]);
      expect(client.transport.actions).toEqual(["change-path"]);
      expect(client.transport.take({ kind: "change-path" })).toBe(true);
      expect(await client.request(get)).toMatchObject({ outcome: "ok" });
      expect(await client.request(get)).toMatchObject({ outcome: "ok" });
      // the second request on the new path uses its free socket again
      expect(client.joins.map((join) => join.remoteAddress)).toEqual(["127.0.0.1", "127.0.0.2"]);
    } finally {
      await client.handle.close();
    }
  });

  it("moves the next WebSocket connection to the next address", async () => {
    const port = await pair();
    const { WebSocketServer } = (await import("ws" as string)) as { WebSocketServer: new (options: { server: Server }) => { readonly clients: Iterable<{ terminate(): void }>; close(): void } };
    const sockets = servers.map((server) => new WebSocketServer({ server }));
    const client = wsClient("feed", { ...WS, host: "localhost", port, knobs: { ...WS.knobs, connect_bound: s(2), close_bound: s(2) } }, { create: nodeWs, resolve, dial: async () => {}, random: () => 0 });
    try {
      await client.handle.connect(new AbortController().signal);
      client.transport.take({ kind: "change-path" });
      for (const one of sockets[0]!.clients) one.terminate();
      await expect.poll(() => client.joins.map((join) => join.remoteAddress), { timeout: 4000 }).toEqual(["127.0.0.1", "127.0.0.2"]);
    } finally {
      await client.handle.close();
      for (const one of sockets) one.close();
    }
  });
});

/** This function makes a WebSocket client on a fake server, with a port that gives its verdicts. */
const diagnosed = async (diagnose: DiagnosisPort["diagnose"], options: Partial<DiagnosisOptions> = {}, recovered: DiagnosisPort["recovered"] = async () => true) => {
  const clock = fakeClock(0);
  const server = fakeWsServer(clock);
  const failures: Failure[] = [];
  const records: DiagnosisRecord[] = [];
  const events: DiagnosisEvent[] = [];
  const given: WsConnectOptions[] = [];
  const port: DiagnosisPort = {
    ...portOf((failure, budget) => {
      failures.push(failure);
      return diagnose(failure, budget);
    }),
    recovered,
  };
  const client = wsClient("feed", WS, {
    clock,
    random: () => 0,
    turn: () => Promise.resolve(),
    dial: async () => {},
    resolve,
    create: (one) => {
      given.push(one);
      return server.create(one);
    },
    diagnosis: diagnosis(port, { ...OPTIONS, clock, random: () => 0, record: (record) => records.push(record), event: (event) => events.push(event), ...options }),
  });
  await client.handle.connect(new AbortController().signal);
  return { clock, server, client, failures, records, events, given };
};

const always = (action: Action): DiagnosisPort["diagnose"] => async () => verdictOf(action, { until: 1_000_000 });

describe("the diagnosis of a WebSocket client", () => {
  it("gives a lost connection to the port, with its target, its code and its time", async () => {
    const { clock, server, client, failures, records } = await diagnosed(always({ kind: "retry" }));
    await clock.advance(700);
    server.mode = "refuse";
    server.latest().reset();
    await clock.advance(0);
    expect(failures[0]).toMatchObject({ source: { kind: "connection", name: "feed" }, target: { scheme: "ws", host: "feed", port: 8080 }, code: "ECONNRESET", timedOut: false, took: ms(700), sequence: 1 });
    expect(records[0]).toMatchObject({ taken: "retry", reason: null });
    await client.handle.close();
  });

  it("connects at once for a retry, and waits at least the time of a back-off", async () => {
    const quick = await diagnosed(always({ kind: "retry" }));
    quick.server.latest().reset();
    await quick.clock.advance(1);
    expect(quick.client.joins).toHaveLength(2);
    expect(quick.client.joins[1]!.at).toBe(0);
    await quick.client.handle.close();

    const slow = await diagnosed(always({ kind: "back-off", least: s(3) }));
    slow.server.latest().reset();
    await slow.clock.advance(2999);
    expect(slow.client.joins).toHaveLength(1);
    await slow.clock.advance(1);
    expect(slow.client.joins).toHaveLength(2);
    await slow.client.handle.close();
  });

  it("gives the driver a lookup only after a change of the path", async () => {
    const { clock, server, client, given } = await diagnosed(always({ kind: "change-path" }));
    server.latest().reset();
    await clock.advance(1000);
    expect(client.joins).toHaveLength(2);
    expect(given[0]!.options).not.toHaveProperty("lookup");
    expect(given[1]!.options.lookup).toBeTypeOf("function");
    await client.handle.close();
  });

  it("parks the connect for a network that is away, and connects after the first good probe", async () => {
    let away = true;
    const { clock, server, client, events } = await diagnosed(always({ kind: "wait-network", key: "k" }), {}, async () => !away);
    server.latest().reset();
    await clock.advance(1000);
    expect(client.joins).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "parked", action: "wait-network" });
    away = false;
    await clock.advance(1000);
    expect(client.joins).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({ kind: "unparked", by: "resume" }));
    await client.handle.close();
  });

  it("ends the park at the close, and connects no more", async () => {
    const { clock, server, client, events } = await diagnosed(always({ kind: "stop", until: null }));
    server.latest().reset();
    await clock.advance(1000);
    expect(client.joins).toHaveLength(1);
    const closed = client.handle.close();
    await clock.advance(120_000);
    await closed;
    expect(client.joins).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ kind: "unparked", by: "stop" });
    expect(client.status).toBe("end");
  });

  it("tells a time-out for a connect with no answer", async () => {
    const { clock, server, client, records } = await diagnosed(always({ kind: "back-off", least: ms(1) }));
    server.mode = "silent";
    server.latest().reset();
    await clock.advance(5000);
    expect(records.some(({ failure }) => failure.timedOut && failure.cause === "no open connection in connect_bound")).toBe(true);
    await client.handle.close();
  });
});

// this test is not in path.test.ts, because a browser operates that file and has no resolver
describe("the resolver of the platform", () => {
  it("reads the addresses of a host", async () => {
    expect((await nodeResolve("localhost")).map((one) => one.address)).toEqual(expect.arrayContaining([expect.stringMatching(/^(127\.0\.0\.1|::1)$/)]));
  });
});
