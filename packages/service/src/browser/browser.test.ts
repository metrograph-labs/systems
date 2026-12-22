import { context, propagation, SpanKind } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserHttpOptions, BrowserHttpSpec, BrowserWsOptions, BrowserWsSpec, HttpClient, WsReplies } from "../browser.ts";
import { BEACON_LIMIT, beacon, browserHttpClient, browserWs, browserWsClient, fetchAgent, pageProcess, pageRuns } from "../browser.ts";
import { textOfUtf8 } from "../bytes.ts";
import type { LifecycleEvent, ServiceBuilder } from "../index.ts";
import { tracedCallContext } from "../otel.ts";
import type { Scope } from "../scope.ts";
import { CAPS, exited, rig, run } from "../rig.ts";
import { fakeClock } from "../testing.ts";
import type { FetchAnswer } from "./fake.ts";
import { fakeFetch, fakePage, fakeSockets } from "./fake.ts";

const s = (value: number) => ({ value, unit: "s" });
const ms = (value: number) => ({ value, unit: "ms" });
const forever = () => new Promise<never>(() => {});

const HTTP: BrowserHttpSpec = {
  origin: "https://api.test",
  system: null,
  knobs: { request_timeout: ms(800), close_bound: ms(300) },
  check: { method: "GET", path: "/health" },
};
/** a client over a fake `fetch`. The check answers 200, and `answer` gives each other answer */
const http = (answer: (path: string) => FetchAnswer, spec: Partial<BrowserHttpSpec> = {}, more: Partial<BrowserHttpOptions> = {}) => {
  const clock = fakeClock(1000);
  const events: LifecycleEvent[] = [];
  const fake = fakeFetch(({ url }) => (url.endsWith("/health") ? {} : answer(url.slice(HTTP.origin.length))));
  const create = fetchAgent({ origin: HTTP.origin, fetch: fake.fetch });
  const client = browserHttpClient("api", { ...HTTP, ...spec }, { clock, record: (event) => void events.push(event), create, ...more });
  const stop = new AbortController();
  return { clock, events, client, stop, calls: fake.calls, work: () => fake.calls.filter(({ url }) => !url.endsWith("/health")) };
};

const REPLIES: WsReplies<Uint8Array> = {
  reply: (data) => {
    const { id } = JSON.parse(textOfUtf8(data)) as { id?: string };
    return id === undefined ? null : { id };
  },
};
const WS: BrowserWsSpec = {
  url: "wss://feed.test/live?room=1",
  system: null,
  knobs: { connect_bound: ms(500), request_timeout: ms(800), retry_base: ms(100), retry_cap: ms(400), close_bound: ms(300) },
  protocols: ["feed.v1"],
  replies: REPLIES,
  operations: { read: { idempotent: true }, order: { idempotent: false } },
};
const ws = (spec: Partial<BrowserWsSpec> = {}, fake: { readonly opens?: boolean } = {}, more: Partial<BrowserWsOptions> = {}) => {
  const clock = fakeClock(1000);
  const made = fakeSockets(fake);
  const client = browserWsClient("feed", { ...WS, ...spec }, { clock, random: () => 0, create: browserWs(made.Socket), ...more });
  return { clock, client, stop: new AbortController(), sockets: made.sockets };
};
const text = (id: string) => ({ id, data: JSON.stringify({ id }) });

describe("the agent over fetch", () => {
  it("sends the request to its origin, joins the body, and leaves out the headers that a browser holds", async () => {
    const { client, stop, work } = http(() => ({ status: 201, headers: { "X-Id": "7" }, parts: ["h", "éllo"] }));
    await client.handle.connect(stop.signal);
    const sent = await client.request({ method: "POST", path: "/orders", body: "{}", headers: { host: "evil", accept: "text/plain" } });
    expect(sent).toMatchObject({ outcome: "ok", value: { status: 201, headers: { "x-id": "7" } }, attempts: 1 });
    if (sent.outcome === "ok") expect(textOfUtf8(sent.value.body)).toBe("héllo");
    const [call] = work();
    expect(call?.url).toBe("https://api.test/orders");
    expect(Object.keys(call!.init.headers).map((name) => name.toLowerCase())).not.toEqual(expect.arrayContaining(["host"]));
    expect(Object.keys(call!.init.headers).map((name) => name.toLowerCase())).not.toEqual(expect.arrayContaining(["content-length"]));
    expect(call?.init.headers["accept"]).toBe("text/plain");
    await client.handle.close();
  });

  it("sends no request to another origin, for each path (property)", async () => {
    const path = fc.oneof(fc.webUrl(), fc.string(), fc.string().map((rest) => `/${rest}`), fc.string().map((rest) => `//${rest}`));
    await fc.assert(
      fc.asyncProperty(path, async (each) => {
        const { fetch, calls } = fakeFetch(() => ({}));
        const agent = await fetchAgent({ origin: "https://api.test", fetch })({ keepAlive: true, host: "api.test", port: 443 } as never);
        const given = agent.request({ method: "GET", path: each, headers: {} } as never, { sent() {}, left() {} } as never);
        await given.response.catch(() => {});
        for (const { url } of calls) expect(new URL(url).origin).toBe("https://api.test");
        expect(calls).toHaveLength(each.startsWith("/") && !each.startsWith("//") ? 1 : 0);
      }),
      { numRuns: 100 },
    );
  });

  it("ends a silent call at request_timeout with a TimeoutError, as indeterminate, with no try past its bound", async () => {
    const { client, clock, stop, work } = http(() => "silent");
    await client.handle.connect(stop.signal);
    const post = client.request({ method: "POST", path: "/orders" });
    await clock.advance(800);
    expect(await post).toMatchObject({ outcome: "indeterminate", attempts: 1 });
    expect(work()).toHaveLength(1);
    expect(work()[0]?.init.signal.reason).toMatchObject({ name: "TimeoutError" });
    const get = client.request({ method: "GET", path: "/items" });
    await clock.advance(800);
    expect((await get).outcome).toBe("indeterminate");
    // the first try used the whole bound of the call, thus no time is left for a second one
    expect(work()).toHaveLength(2);
    await client.handle.close();
  });

  it("closes the reader of a body one time, at the abort", async () => {
    const { client, clock, stop, work } = http(() => ({ parts: ["part"], open: true }));
    await client.handle.connect(stop.signal);
    const post = client.request({ method: "POST", path: "/stream" });
    await clock.advance(800);
    expect((await post).outcome).toBe("indeterminate");
    stop.abort();
    await client.handle.close();
    expect(work()[0]?.cancels).toBe(1);
  });

  it("aborts each fetch in the task of the abort of the page, and then sends nothing", async () => {
    const { client, clock, stop, work } = http(() => "silent");
    await client.handle.connect(stop.signal);
    const post = client.request({ method: "POST", path: "/orders" });
    await clock.advance(0);
    expect(work()).toHaveLength(1);
    stop.abort();
    // no await between the abort and this line: a page has no later task
    expect(work()[0]?.init.signal.aborted).toBe(true);
    expect((await post).outcome).toBe("indeterminate");
    // a GET is idempotent, but the page starts no second try and no new call
    const late = client.request({ method: "GET", path: "/items" });
    await clock.advance(5000);
    expect((await late).outcome).not.toBe("ok");
    expect(work()).toHaveLength(1);
  });
});

describe("the HTTP client of a page: its declaration", () => {
  it("declares only the two knobs that a page obeys", () => {
    expect(Object.keys(http(() => ({})).client.declaration.knobs).sort()).toEqual(["close_bound", "request_timeout"]);
  });

  it("refuses a knob that the browser holds, an origin that is not HTTP, and a zero bound", () => {
    const knobs = { ...HTTP.knobs, pool_idle_expiry: s(4) } as BrowserHttpSpec["knobs"];
    expect(() => http(() => ({}), { knobs })).toThrow("api's pool_idle_expiry is a knob that a browser holds: a page cannot set it");
    expect(() => http(() => ({}), { origin: "ftp://x" })).toThrow("does not start with http:// or https://");
    expect(() => http(() => ({}), { origin: "https://u:p@x" })).toThrow("a user or a password");
    expect(() => http(() => ({}), { origin: "x" })).toThrow("is not a URL");
    expect(() => http(() => ({}), { knobs: { ...HTTP.knobs, request_timeout: ms(0) } })).toThrow("request_timeout");
    expect(() => http(() => ({}), { check: { method: "OPTIONS", path: "*" } })).toThrow('only a path that starts with "/"');
  });

  it("refuses a dial, because a page opens no socket", () => {
    const { client } = http(() => ({}));
    const poll = { interval: s(5), jitter: 0.2, timeout: s(1) };
    expect(() => client.checks({ poll, steps: { dial: "readiness" } })).toThrow("a browser has no check for dial");
    expect(client.checks({ poll, steps: { "round-trip": "readiness" } })).toHaveLength(1);
  });

  it("tells a detector for each manifestation, and each one is of a call in flight", () => {
    const { client } = http(() => ({}));
    expect(client.meets.length).toBeGreaterThan(0);
    for (const meeting of client.meets) expect(meeting.detectors.every((each) => each.situation === "in flight"), meeting.manifestation).toBe(true);
  });
});

describe("the telemetry of the HTTP client of a page", () => {
  const capture = captureTelemetry();

  beforeEach(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });
  afterEach(() => {
    context.disable();
    propagation.disable();
  });

  it("has a CLIENT span for each call, sends its traceparent through fetch, and marks a failure", async () => {
    const tracer = capture.tracerProvider.getTracer("test");
    const { client, stop, work } = http((path) => (path === "/bad" ? new TypeError("Failed to fetch") : {}), {}, { callContext: tracedCallContext({ tracer }) });
    await client.handle.connect(stop.signal);
    await capture.reset();
    await tracer.startActiveSpan("click", async (click) => {
      await client.request({ method: "GET", path: "/items" });
      click.end();
    });
    await client.request({ method: "POST", path: "/bad" });
    const spans = await capture.spans();
    const get = spans.find((span) => span.name === "GET")!;
    expect(get.kind).toBe(SpanKind.CLIENT);
    expect(get.attributes).toMatchObject({ "server.address": "api.test", "server.port": 443, "http.response.status_code": 200 });
    expect(work()[0]?.init.headers["traceparent"]).toBe(`00-${get.spanContext().traceId}-${get.spanContext().spanId}-01`);
    expect(spans.find((span) => span.name === "POST")?.attributes["error.type"]).toBeDefined();
    await client.handle.close();
  });
});

describe("the WebSocket client of a page", () => {
  it("connects to its URL with its subprotocols, matches a reply, and gives each other message as bytes", async () => {
    const { client, clock, stop, sockets } = ws();
    await client.handle.connect(stop.signal);
    expect(client.status).toBe("ready");
    const [socket] = sockets;
    expect(socket).toMatchObject({ url: WS.url, protocols: ["feed.v1"], binaryType: "arraybuffer" });
    const events: unknown[] = [];
    client.onMessage((data, binary) => void events.push([data, binary]));
    const reply = client.request("read", text("1"));
    expect(socket?.sent).toEqual([JSON.stringify({ id: "1" })]);
    socket?.emit("message", { data: JSON.stringify({ id: "1" }) });
    await clock.advance(1);
    expect(await reply).toMatchObject({ outcome: "ok", attempts: 1 });
    socket?.emit("message", { data: JSON.stringify({ price: 7 }) });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual([expect.any(Uint8Array), false]);
    stop.abort();
  });

  it("sends one close frame in the task of the abort, starts no retry, and a later close adds no frame", async () => {
    const { client, clock, stop, sockets } = ws();
    await client.handle.connect(stop.signal);
    const order = client.request("order", text("1"));
    stop.abort();
    expect(sockets[0]?.closes).toEqual([{ code: 1000, reason: "the client closed" }]);
    expect((await order).outcome).toBe("indeterminate");
    await client.handle.close();
    sockets[0]?.emit("close", { code: 1000 });
    await clock.advance(10_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.closes).toHaveLength(1);
  });

  it("connects again after a loss, in its backoff", async () => {
    const { client, clock, stop, sockets } = ws();
    await client.handle.connect(stop.signal);
    sockets[0]?.emit("close", { code: 1006 });
    expect(client.status).not.toBe("ready");
    await clock.advance(1000);
    expect(sockets).toHaveLength(2);
    expect(client.status).toBe("ready");
    stop.abort();
  });

  it("starts no socket after an abort in the backoff", async () => {
    const { client, clock, stop, sockets } = ws();
    await client.handle.connect(stop.signal);
    sockets[0]?.emit("close", { code: 1006 });
    stop.abort();
    await clock.advance(10_000);
    expect(sockets).toHaveLength(1);
  });

  it("refuses what a browser cannot do", () => {
    const { client } = ws();
    expect(client).not.toHaveProperty("ping");
    expect(() => ws({ knobs: { ...WS.knobs, heartbeat_interval: s(1) } as BrowserWsSpec["knobs"] })).toThrow("feed's heartbeat_interval is a knob that a browser holds");
    expect(() => ws({ headers: { authorization: "x" } } as Partial<BrowserWsSpec>)).toThrow("feed takes no headers");
    expect(() => ws({ url: "https://feed.test" })).toThrow("does not start with ws:// or wss://");
    expect(() => ws({ url: "wss://feed.test/#x" })).toThrow("a fragment");
    const poll = { interval: s(5), jitter: 0.2, timeout: s(1) };
    expect(() => client.checks({ poll, steps: { "round-trip": "readiness" } })).toThrow("a browser has no check for round-trip");
  });

  it("gives an error to the send of a socket that is closing", async () => {
    const { Socket, sockets } = fakeSockets();
    const connection = await browserWs(Socket)({ url: WS.url, protocols: [] } as never);
    await Promise.resolve();
    sockets[0]?.close();
    const error = await new Promise<Error | undefined>((resolve) => connection.send("x", (given) => resolve(given ?? undefined)));
    expect(error?.message).toBe("the WebSocket is closed");
    expect(() => connection.ping(new Uint8Array())).toThrow("cannot send a ping frame");
  });
});

describe("the process of a page", () => {
  it.each(["terminated", "frozen"])("sends one SIGTERM at %s, and removes its listener", (state) => {
    const page = fakePage();
    let count = 0;
    const port = pageProcess(page);
    const off = port.on("SIGTERM", () => void (count += 1));
    page.move("hidden");
    expect(count).toBe(0);
    page.move(state);
    page.move("terminated");
    expect(count).toBe(1);
    off();
    expect(page.listeners.lifecycle).toBe(0);
  });

  it("stops a run that starts in a page that already stopped, and registers no other trigger", async () => {
    const page = fakePage("terminated");
    let count = 0;
    const port = pageProcess(page);
    port.on("SIGTERM", () => void (count += 1));
    port.on("SIGINT", () => void (count += 1));
    await Promise.resolve();
    expect(count).toBe(1);
  });

  it("gives the errors that no code caught to `uncaught`", async () => {
    const page = fakePage();
    const rigged = rig();
    const life = await run(rigged, () => {}, { process: pageProcess(page, { window: page.window }), uncaught: { exitCode: 3 } });
    expect(page.listeners.window).toBe(2);
    page.fire("unhandledrejection", { reason: new Error("lost") });
    expect(await exited(rigged, life)).toBe(3);
    expect(life.errors.join()).toContain("lost");
    expect(page.listeners).toEqual({ lifecycle: 0, window: 0 });
  });
});

/** This function starts the rig in a page, with two resources in the service scope, and gives the closes. */
const pageService = async (caps: typeof CAPS = CAPS) => {
  const page = fakePage();
  const rigged = rig({ caps });
  const codes: number[] = [];
  const life = await run(rigged, () => {}, { process: pageProcess(page, { window: page.window, onExit: (code) => void codes.push(code) }) });
  const closes: string[] = [];
  await life.scope.use(() => "first", (name) => void closes.push(name));
  await life.scope.use(() => "second", (name) => void closes.push(name));
  return { page, rigged, life, closes, codes };
};

describe("the stop of a service in a page", () => {
  it("cuts each request and aborts each scope in the task of the trigger", async () => {
    const { page, life } = await pageService();
    let signal: AbortSignal | undefined;
    const get = life.request("api", "GET /things", (given) => ((signal = given), forever())).collect();
    await Promise.resolve();
    expect(life.inFlight()).toBe(1);
    page.move("terminated");
    // no await before these lines: a page that closes has no later task
    expect(life.signal.aborted).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(life.inFlight()).toBe(0);
    await get;
  });

  it("closes its resources one time, in the reverse order, with microtasks only: no timer", async () => {
    const { page, closes, rigged, life, codes } = await pageService();
    page.move("frozen");
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    // the clock did not move
    expect(closes).toEqual(["second", "first"]);
    await exited(rigged, life);
    expect(closes).toEqual(["second", "first"]);
    expect(codes).toEqual([0]);
  });

  it("keeps the staged drain for a process that is not immediate (the negative control)", async () => {
    const rigged = rig();
    const life = await run(rigged);
    rigged.process.signal("SIGTERM");
    await Promise.resolve();
    expect(life.signal.aborted).toBe(false);
    expect(await exited(rigged, life)).toBe(0);
  });
});

describe("the runs of a page", () => {
  it("start again after a return from the back/forward cache, each with a new service, and not after a hidden page", async () => {
    const page = fakePage();
    const scopes: Scope[] = [];
    const runs = pageRuns(page, async () => {
      const life = await run(rig(), () => {}, { process: pageProcess(page, { window: page.window }) });
      scopes.push(life.scope);
      return life;
    });
    const first = await runs.current;
    page.move("hidden");
    page.move("active");
    expect(runs.count).toBe(1);
    page.move("frozen");
    expect(first?.signal.aborted).toBe(true);
    page.move("passive");
    const second = await runs.current;
    expect(runs.count).toBe(2);
    expect(scopes[0]).not.toBe(scopes[1]);
    expect(second?.signal.aborted).toBe(false);
    runs.stop();
    page.move("frozen");
    page.move("active");
    expect(runs.count).toBe(2);
  });

  it("start no run in a page that is frozen, and show a start that throws", async () => {
    const page = fakePage("frozen");
    const runs = pageRuns(page, () => {
      throw new Error("no service");
    });
    expect(runs.current).toBeNull();
    page.move("active");
    await expect(runs.current).rejects.toThrow("no service");
  });
});

describe("the beacon", () => {
  it("sends a record at the limit, and throws past it, by its bytes", () => {
    const sent: unknown[] = [];
    const send = (url: string, data: string | Uint8Array) => sent.push([url, data.length]) > 0;
    beacon("/end", "x".repeat(BEACON_LIMIT), { send });
    expect(sent).toEqual([["/end", BEACON_LIMIT]]);
    expect(() => beacon("/end", "é".repeat(BEACON_LIMIT / 2 + 1), { send })).toThrow(RangeError);
    expect(() => beacon("/end", new Uint8Array(BEACON_LIMIT + 1), { send })).toThrow(RangeError);
    expect(sent).toHaveLength(1);
  });

  it("throws when the browser does not take it", () => {
    expect(() => beacon("/end", "x", { send: () => false })).toThrow("the browser did not take the beacon of 1 bytes");
  });
});

// the types: a service takes the two clients of a page as its dependencies
export const _types = (svc: ServiceBuilder, api: HttpClient<Uint8Array>, feed: ReturnType<typeof browserWsClient>): unknown =>
  svc.dependency("api", api.declaration, api.handle).dependency("feed", feed.declaration, feed.handle);
