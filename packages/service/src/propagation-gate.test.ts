import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { COMMON_CONTEXT_KEYS, contextValue, withContext, withInternalCall } from "@mark1russell7/otel-ts/context";
import { startNodeTelemetry } from "@mark1russell7/otel-ts/node";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, localTransport, propagationGate, type PropagationReport, type PropagationTransport } from "@mark1russell7/rigor-testkit/propagation";
import { context, metrics, ROOT_CONTEXT, SpanKind } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GRPC_CLIENT_STARTING_KNOBS, grpcClient, grpcOperations, nodeGrpc } from "./grpc.ts";
import { HTTP_CLIENT_STARTING_KNOBS, httpClient } from "./http-client.ts";
import { httpTransport, pathOf } from "./http.ts";
import { realClock } from "./clock.ts";
import { callContext } from "./otel.ts";
import { rootScope } from "./scope.ts";
import { detachedLifecycle } from "./testing.ts";

// The propagation gate of rigor-testkit (C11). It runs for each common context key of otel-ts, thus a new common key
// gets its gate with no change of this file. The SDK is the one of otel-ts, as in a service.
//
// - One service: the id goes from a client of this package to a server over the loopback. From there it goes to the span,
//   the log record and the metrics of the handler.
// - Two services: a caller calls `front`, and the handler of `front` calls `back`, over each pair of HTTP and gRPC. Each
//   span and each log record on the way must have the id. The broken copy drops the context of the outgoing call.

/** The common context keys of otel-ts. Each one gets the gate. */
const KEYS = [...COMMON_CONTEXT_KEYS.rules.keys()];

/** The two protocols of this package that carry the context of a call */
const PROTOCOLS = ["http", "grpc"] as const;
type Protocol = (typeof PROTOCOLS)[number];

/** The log line and the counter that each of the two services writes */
const LINE = "a handler runs";
const COUNTER = "gate.service.calls";

/** The capture of rigor-testkit. The SDK of otel-ts exports to it, as in a service. */
const capture = captureTelemetry({ sdk: "external" });

let telemetry: ReturnType<typeof startNodeTelemetry> | undefined;
const server = createServer();
let handler: (() => Promise<void>) | undefined;
/** True while the outgoing call of `front` drops the context: the fault that the gate must find */
let dropsContext = false;

/** The part of grpc-js that the test uses for its server */
interface GrpcJs {
  Server: new () => {
    addService(service: Record<string, unknown>, handlers: Record<string, (call: GrpcCall, callback: (error: Error | null, value?: Buffer) => void) => void>): void;
    bindAsync(port: string, credentials: unknown, callback: (error: Error | null, port: number) => void): void;
    tryShutdown(callback: () => void): void;
  };
  ServerCredentials: { createInsecure(): unknown };
}
/** A unary call on the server side of grpc-js */
interface GrpcCall {
  readonly request: Buffer;
  readonly metadata: { getMap(): Record<string, string | Buffer> };
}

/** The path of each handler on the HTTP server, and its method on the gRPC server */
const BACK = { http: "/gate", grpc: "/rigor.Gate/Run" };
const FRONT = {
  http: { http: "/front/http", grpc: "/front/grpc" },
  grpc: { http: "/rigor.Gate/FrontHttp", grpc: "/rigor.Gate/FrontGrpc" },
};
let grpcServer: InstanceType<GrpcJs["Server"]> | undefined;
let grpcPort = 0;

/** The clients of one service: one of HTTP and one of gRPC. `send` makes one call to a path or a method. */
interface Clients {
  readonly send: Readonly<Record<Protocol, (target: string) => Promise<void>>>;
  close(): Promise<void>;
}
/** The clients of the caller, and those of `front` */
let caller: Clients;
let front: Clients;

/** This function makes the clients of one service, with the call context. */
const connect = async (name: string): Promise<Clients> => {
  const http = httpClient(
    name,
    { host: "127.0.0.1", port: (server.address() as AddressInfo).port, system: "systems.component.http", knobs: HTTP_CLIENT_STARTING_KNOBS, pool: { max: 1 }, operations: {} },
    { callContext },
  );
  const grpc = grpcClient(
    name,
    {
      host: "127.0.0.1",
      port: grpcPort,
      system: "systems.component.grpc",
      knobs: GRPC_CLIENT_STARTING_KNOBS,
      keepaliveWithoutCalls: false,
      operations: grpcOperations({ [BACK.grpc]: "IDEMPOTENCY_UNKNOWN", [FRONT.grpc.http]: "IDEMPOTENCY_UNKNOWN", [FRONT.grpc.grpc]: "IDEMPOTENCY_UNKNOWN" }),
    },
    { create: nodeGrpc, callContext },
  );
  await http.handle.connect(new AbortController().signal);
  await grpc.handle.connect(new AbortController().signal);
  const settled = (sent: { readonly outcome: string }): void => {
    if (sent.outcome !== "ok") throw new Error(`the call of the gate failed: ${JSON.stringify(sent)}`);
  };
  return {
    // An internal call: the propagator of otel-ts sends the baggage only on an internal call
    send: {
      http: async (path) => settled(await withInternalCall(() => http.request({ method: "GET", path }))),
      grpc: async (method) => settled(await withInternalCall(() => grpc.call(method, Buffer.from("gate")))),
    },
    close: async () => {
      await http.handle.close();
      await grpc.handle.close();
    },
  };
};

/** This function writes the records of one service. The count gives each common key as an attribute, as a fault of a program does. */
const record = (service: string): void => {
  logs.getLogger(service).emit({ body: LINE });
  const ids = Object.fromEntries(KEYS.map((key) => [key, contextValue(key) ?? "none"]));
  metrics.getMeter(service).createCounter(COUNTER).add(1, { ...ids, service });
};

/** The handler of `back`: it runs the handler of the gate. */
const runBack = async (): Promise<void> => {
  record("gate-back");
  await handler?.();
};

/** The handler of `front`: it calls `back` with one of its clients. */
const runFront = (next: Protocol) => async (): Promise<void> => {
  record("gate-front");
  const send = (): Promise<void> => front.send[next](BACK[next]);
  await (dropsContext ? context.with(ROOT_CONTEXT, send) : send());
};

/** The handlers of the two services, by the path of HTTP or the method of gRPC */
const HANDLERS = new Map<string, () => Promise<void>>([
  ...PROTOCOLS.map((on) => [BACK[on], runBack] as const),
  ...PROTOCOLS.flatMap((on) => PROTOCOLS.map((next) => [FRONT[on][next], runFront(next)] as const)),
]);

beforeAll(async () => {
  telemetry = startNodeTelemetry({ enabled: true, stopOnSignals: false, env: {}, traceExporter: capture.spanExporter, logExporter: capture.logExporter, metricReaders: [capture.metricReader] });
  const transport = httpTransport(
    server,
    { server_idle_close: { value: 5, unit: "s" }, server_idle_sweep_interval: { value: 200, unit: "ms" }, server_retry_after: { value: 1, unit: "s" } },
    // The client is the test itself, so each request is trusted
    { listen: { port: 0, host: "127.0.0.1" }, callContext, trustBaggage: () => true },
  );
  transport.mount(async (req, res) => {
    await HANDLERS.get(pathOf(req.url))?.();
    res.end("ok");
    return true;
  });
  await transport.start(new AbortController().signal, detachedLifecycle());

  // A gRPC server of grpc-js. systems has no gRPC server, so the handler takes the context of the call as a
  // service does: a scope of the call with the trace of its metadata, and callContext.run in that scope.
  const calls = rootScope({ name: "grpc-server", kind: "service", clock: realClock });
  const specifier = "@grpc/grpc-js";
  const grpc = (await import(specifier)) as GrpcJs;
  grpcServer = new grpc.Server();
  const identity = (value: Buffer) => value;
  const methods = [...HANDLERS].filter(([method]) => method.startsWith("/rigor.Gate/"));
  grpcServer.addService(
    Object.fromEntries(
      methods.map(([path]) => [path, { path, requestStream: false, responseStream: false, requestSerialize: identity, requestDeserialize: identity, responseSerialize: identity, responseDeserialize: identity }]),
    ),
    Object.fromEntries(
      methods.map(([path, run]) => [
        path,
        (call: GrpcCall, callback: (error: Error | null, value?: Buffer) => void) => {
          const headers = Object.fromEntries(Object.entries(call.metadata.getMap()).map(([name, value]) => [name, String(value)]));
          // The client is the test itself, so each call is trusted
          const scope = calls.entry("request", path, { trace: callContext.trace(headers, true), identity: undefined, headers });
          void callContext.run(scope, async () => {
            try {
              await run();
              callback(null, call.request);
            } catch (error) {
              callback(error instanceof Error ? error : new Error(String(error)));
            } finally {
              await scope.close();
            }
          });
        },
      ]),
    ),
  );
  grpcPort = await new Promise<number>((resolve, reject) =>
    grpcServer!.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) => (error === null ? resolve(bound) : reject(error))),
  );
  caller = await connect("gate");
  front = await connect("gate-front");
});

afterAll(async () => {
  await caller?.close();
  await front?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => (grpcServer === undefined ? resolve() : grpcServer.tryShutdown(() => resolve())));
  await telemetry?.shutdown();
});

/** This function runs `send` with `run` as the handler of the gate. */
const withHandler = async (run: () => Promise<void>, send: () => Promise<void>): Promise<void> => {
  handler = run;
  try {
    await send();
  } finally {
    handler = undefined;
  }
};

/** The transport `service-<protocol>`: one call of a client with the call context, to `back` */
const oneHop = (on: Protocol): PropagationTransport => ({ name: `service-${on}`, call: (run) => withHandler(run, () => caller.send[on](BACK[on])) });

/** The spans of a call through `front`, in the sequence of the call. The gRPC server of the test is not a part of this package, and it makes no span. */
const spansOf = (on: Protocol, next: Protocol): (readonly [SpanKind, string])[] => [
  [SpanKind.CLIENT, FRONT[on][next]],
  ...(on === "http" ? ([[SpanKind.SERVER, FRONT.http[next]]] as const) : []),
  [SpanKind.CLIENT, BACK[next]],
  ...(next === "http" ? ([[SpanKind.SERVER, BACK.http]] as const) : []),
];

/** This function gives the path of a span: an HTTP client has it in `url.full`, an HTTP server in `url.path`, and a gRPC client in `rpc.method`. */
const pathOfSpan = (attributes: Readonly<Record<string, unknown>>): string => {
  if (attributes["rpc.method"] !== undefined) return `/${String(attributes["rpc.method"])}`;
  return String(attributes["url.path"] ?? (attributes["url.full"] === undefined ? "" : new URL(String(attributes["url.full"])).pathname));
};

/**
 * This function gives the faults of the records of the two services: each span and each log line must have `key=value`.
 * Each span after the first must be a child of the span before it. Thus the trace names each hop, and no hop is missing.
 */
const hopFaults = async (on: Protocol, next: Protocol, key: string, value: string | undefined): Promise<string[]> => {
  const expected = spansOf(on, next);
  const callSpans = async () => (await capture.spans()).filter((span) => "http.request.method" in span.attributes || "rpc.system.name" in span.attributes);
  // The server ends its span when the response closes, thus the span can come after the answer
  const spans = await vi.waitFor(async () => {
    const found = await callSpans();
    if (found.length < expected.length) throw new Error(`${found.length} spans of the calls, not ${expected.length}`);
    return found;
  });
  let parent: string | undefined;
  const faults = expected.flatMap(([kind, path], index) => {
    const found = spans.filter((span) => span.kind === kind && pathOfSpan(span.attributes) === path);
    if (found.length !== 1) return [`${found.length} ${SpanKind[kind]} spans of ${path}, not 1`];
    const span = found[0]!;
    const seen = span.attributes[key];
    const joined = index === 0 || (parent !== undefined && span.parentSpanContext?.spanId === parent);
    parent = span.spanContext().spanId;
    return [
      ...(seen === value ? [] : [`the ${SpanKind[kind]} span of ${path} has ${key}=${String(seen)}`]),
      ...(joined ? [] : [`the ${SpanKind[kind]} span of ${path} is not a child of the span before it`]),
    ];
  });
  const lines = (await capture.logRecords()).filter((line) => line.body === LINE);
  if (lines.length !== 2) faults.push(`${lines.length} log lines of the services, not 2`);
  for (const line of lines) {
    if (line.attributes[key] !== value) faults.push(`the log line of ${line.instrumentationScope.name} has ${key}=${String(line.attributes[key])}`);
  }
  return faults;
};

/** The transport `<on> to <next>`: a call to `front` over `on`, and from there a call to `back` over `next` */
const twoHops = (on: Protocol, next: Protocol, key: string): PropagationTransport => ({
  name: `${on} to ${next}`,
  call: async (run) => {
    const value = contextValue(key);
    await withHandler(run, () => caller.send[on](FRONT[on][next]));
    const faults = await hopFaults(on, next, key, value);
    if (faults.length > 0) throw new Error(faults.join(", "));
  },
});

/** Each pair of the protocols of the two calls */
const pairs = (key: string): PropagationTransport[] => PROTOCOLS.flatMap((on) => PROTOCOLS.map((next) => twoHops(on, next, key)));

/** The broken copy of a transport: the outgoing call of `front` drops the context. */
const droppingHop = (transport: PropagationTransport): PropagationTransport => ({
  name: `${transport.name} (the outgoing call drops the context)`,
  call: async (run) => {
    dropsContext = true;
    try {
      await transport.call!(run);
    } finally {
      dropsContext = false;
    }
  },
});

/** This function runs the gate with the context of otel-ts. With no `flip`, the broken copy is the one of rigor-testkit. */
const runGate = (key: string, transports: readonly PropagationTransport[], flip?: false | ((transport: PropagationTransport) => PropagationTransport)): Promise<PropagationReport> =>
  propagationGate({
    key,
    transports,
    capture,
    ...(flip === undefined ? {} : { flip }),
    withValue: (name, value, fn) => withContext({ [name]: value }, fn),
    readValue: (name) => contextValue(name),
  });

/** This function writes a report to the summary of the CI job, also when the gate fails. It gives the text. */
const publish = (report: PropagationReport): string => {
  const text = formatPropagationReport(report);
  if (process.env["GITHUB_STEP_SUMMARY"]) appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${text}\n\n`);
  return text;
};

const verdicts = (report: PropagationReport): unknown[] => report.lines.map((line) => [line.transport, line.verdict, line.faults]);

describe("the propagation gate (C11, C12)", () => {
  it("examines the common context keys of otel-ts", () => {
    expect(KEYS).toEqual(expect.arrayContaining(["enduser.id", "session.id", "request.id"]));
  });

  it.each(KEYS)("takes %s from the HTTP and gRPC clients to their servers, and into each span, log record and metric", async (key) => {
    const report = await runGate(key, [localTransport(withInternalCall), oneHop("http"), oneHop("grpc")]);
    expect(publish(report)).not.toMatch(/\| fail \|/);
    expect(verdicts(report)).toEqual([
      ["local", "pass", []],
      ["service-http", "pass", []],
      ["service-grpc", "pass", []],
    ]);
    expect(report.ok).toBe(true);
  });
});

describe("the propagation gate over two services", () => {
  it.each(KEYS)("takes %s to each span, log record and outgoing call of the two services", async (key) => {
    const report = await runGate(key, pairs(key), droppingHop);
    publish(report);
    expect(verdicts(report)).toEqual([
      ["http to http", "pass", []],
      ["http to grpc", "pass", []],
      ["grpc to http", "pass", []],
      ["grpc to grpc", "pass", []],
    ]);
    expect(report.ok).toBe(true);
  });

  it("gives no metric point a common context key", async () => {
    for (const on of PROTOCOLS) {
      for (const next of PROTOCOLS) {
        await capture.reset();
        const ids = Object.fromEntries(KEYS.map((key) => [key, `id-of-${key}`]));
        await withContext(ids, async () => {
          await caller.send[on](FRONT[on][next]);
          for (const key of KEYS) expect(await hopFaults(on, next, key, ids[key])).toEqual([]);
        });
        const points = await capture.metricPoints();
        // The two services counted, and the clients and the HTTP servers recorded their durations, thus the check is not empty
        expect(points.filter((point) => point.name === COUNTER).map((point) => point.attributes["service"]).sort()).toEqual(["gate-back", "gate-front"]);
        expect(points.some((point) => point.name === "http.server.request.duration")).toBe(on === "http" || next === "http");
        expect(points.some((point) => point.name === "rpc.client.call.duration")).toBe(on === "grpc" || next === "grpc");
        expect(points.filter((point) => KEYS.some((key) => key in point.attributes))).toEqual([]);
      }
    }
  });

  it.each(KEYS)("fails for %s, and names the hop, when an outgoing call drops the context", async (key) => {
    const report = await runGate(key, pairs(key).map(droppingHop), false);
    expect(report.ok).toBe(false);
    expect(report.lines).toHaveLength(4);
    for (const line of report.lines) {
      const faults = line.faults.join();
      expect(line.verdict).toBe("fail");
      // The records of `front` keep the id. The outgoing call and `back` lose it.
      expect(faults).toContain(`the log line of gate-back has ${key}=undefined`);
      expect(faults).not.toContain("gate-front");
      expect(faults).not.toContain("/front/");
      const next = line.transport.includes("to http") ? "http" : "grpc";
      expect(faults).toContain(`the CLIENT span of ${BACK[next]} has ${key}=undefined`);
      expect(faults).toContain(`the CLIENT span of ${BACK[next]} is not a child of the span before it`);
      if (next === "http") expect(faults).toContain(`the SERVER span of ${BACK.http} has ${key}=undefined`);
    }
  });
});
