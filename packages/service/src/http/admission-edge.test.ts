// SYS-185: the admission as an option of the HTTP edge. Each request takes a lease before a handler gets it, and a request
// that gets no lease gets a 503 that tells why. The tests use a fake server and a fake clock: no socket and no wait.

import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, describe, expect, it } from "vitest";
import { type Admission, type AdmissionRecord, openAdmission } from "../admission.ts";
import { fakeClock } from "../fakes.ts";
import type { HttpAdmission, HttpKnobs } from "../http.ts";
import { httpTransport } from "../http.ts";
import { callContext, tracedAdmission } from "../otel.ts";
import { detachedLifecycle } from "../testing.ts";
import { FakeServer } from "./fake-server.ts";

const s = (value: number) => ({ value, unit: "s" });
const KNOBS: HttpKnobs = { server_idle_close: s(65), server_idle_sweep_interval: s(1), server_retry_after: s(2) };

/** This function waits until the callbacks that are ready ran. */
const turns = async (): Promise<void> => {
  for (let at = 0; at < 4; at += 1) await new Promise((resolve) => setImmediate(resolve));
};

interface Held {
  readonly url: string;
  readonly answer: () => void;
}

/** This function starts a transport with an admission of one unit of `loop`. Its handler holds each request until `answer`. */
const edge = async (given: { readonly cost?: HttpAdmission["cost"]; readonly length?: number; readonly traced?: boolean } = {}) => {
  const server = new FakeServer();
  const clock = fakeClock();
  const records: AdmissionRecord[] = [];
  const errors: unknown[] = [];
  const plain = openAdmission({ name: "api", size: { loop: 1 }, queue: { length: given.length ?? 1, wait: 500 }, clock, record: (record) => records.push(record) });
  const admission: Admission = given.traced === true ? tracedAdmission(plain) : plain;
  const transport = httpTransport(server.asServer, KNOBS, {
    listen: { port: 8080 },
    clock,
    admission: { admission, cost: given.cost ?? ((req) => (req.url === "/ready" ? undefined : { loop: 1 })) },
    onError: (error) => errors.push(error),
    ...(given.traced === true ? { callContext } : {}),
  });
  const held: Held[] = [];
  transport.mount(
    (req, res) =>
      new Promise((resolve) => {
        held.push({
          url: req.url!,
          answer: () => {
            res.writeHead(200).end(req.url);
            resolve(true);
          },
        });
      }),
  );
  await transport.start(new AbortController().signal, detachedLifecycle(clock));
  return { server, clock, transport, admission: plain, held, records, errors };
};

describe("the admission of the HTTP edge", () => {
  it("holds a request until its lease, and gives the lease back when the response closed", async () => {
    const { server, admission, held } = await edge();
    const first = server.request("/a");
    const second = server.request("/b");
    await turns();
    expect(held.map((one) => one.url)).toEqual(["/a"]);
    expect(admission.reading()).toMatchObject({ leases: 1, waiting: 1, used: { loop: 1 } });
    held[0]!.answer();
    expect((await first).status).toBe(200);
    await turns();
    expect(held.map((one) => one.url)).toEqual(["/a", "/b"]);
    held[1]!.answer();
    expect((await second).body).toBe("/b");
    await turns();
    expect(admission.reading()).toMatchObject({ leases: 0, waiting: 0, used: { loop: 0 } });
  });

  it("answers 503 with Retry-After and the reason when the queue is full, and the handler does not get the request", async () => {
    const { server, held } = await edge({ length: 0 });
    void server.request("/a");
    await turns();
    const refused = await server.request("/b");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("2");
    expect(refused.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(JSON.parse(refused.body)).toEqual({ end: "refused", delivered: 0, retryable: true, cause: "queue-full", resource: "loop" });
    expect(held.map((one) => one.url)).toEqual(["/a"]);
  });

  it("answers 503 at the end of the longest wait, and 500 with no Retry-After for a cost that cannot fit", async () => {
    const { server, clock } = await edge({ cost: (req) => ({ loop: req.url === "/large" ? 2 : 1 }) });
    void server.request("/a");
    const late = server.request("/b");
    await turns();
    await clock.advance(500);
    expect(JSON.parse((await late).body)).toMatchObject({ cause: "timeout", resource: "loop", retryable: true });
    const large = await server.request("/large");
    expect([large.status, large.headers.get("retry-after")]).toEqual([500, undefined]);
    expect(JSON.parse(large.body)).toMatchObject({ cause: "too-large", resource: "loop", retryable: false });
  });

  it("gives a request with no cost to its handler at once, also when the service is full: a probe does not wait", async () => {
    const { server, held, records } = await edge({ length: 0 });
    void server.request("/a");
    await turns();
    const probe = server.request("/ready");
    await turns();
    expect(held.map((one) => one.url)).toEqual(["/a", "/ready"]);
    held[1]!.answer();
    expect((await probe).status).toBe(200);
    expect(records.map((record) => record.kind)).toEqual(["admitted"]);
  });

  it("takes a request out of the queue when its client leaves, and no handler gets it", async () => {
    const { server, admission, held, records } = await edge();
    const first = server.request("/a");
    const connection = server.connect();
    const second = connection.request("/b");
    await turns();
    expect(admission.reading().waiting).toBe(1);
    connection.socket.destroy();
    await expect(second).rejects.toThrow(/ECONNRESET/);
    await turns();
    expect(admission.reading().waiting).toBe(0);
    expect(records.at(-1)).toMatchObject({ kind: "shed", reason: "aborted" });
    held[0]!.answer();
    await first;
    await turns();
    expect(held.map((one) => one.url)).toEqual(["/a"]);
  });

  it("keeps the lease of a stream until its last byte, also when its handler ended before", async () => {
    const { admission } = await edge();
    const other = new FakeServer();
    const streams = httpTransport(other.asServer, KNOBS, { listen: { port: 1 }, admission: { admission, cost: () => ({ loop: 1 }) } });
    streams.mount((_req, res) => {
      res.write("first");
      return true;
    });
    await streams.start(new AbortController().signal, detachedLifecycle());
    const connection = other.connect();
    const answer = connection.request("/rows");
    await turns();
    expect(admission.reading().leases).toBe(1);
    connection.response!.end("last");
    expect((await answer).body).toBe("firstlast");
    await turns();
    expect(admission.reading().leases).toBe(0);
  });

  it("keeps the lease of a handler that operates after its client left, and gives it back at the end of the handler", async () => {
    const { server, admission, held } = await edge();
    const connection = server.connect();
    const lost = connection.request("/a");
    await turns();
    connection.socket.destroy();
    await expect(lost).rejects.toThrow(/ECONNRESET/);
    await turns();
    expect(admission.reading().leases).toBe(1);
    held[0]!.answer();
    await turns();
    expect(admission.reading().leases).toBe(0);
  });

  it("gives the lease back after a handler that throws, and after a request that no handler takes", async () => {
    const { admission, errors } = await edge();
    const other = new FakeServer();
    const thrower = httpTransport(other.asServer, KNOBS, { listen: { port: 1 }, admission: { admission, cost: () => ({ loop: 1 }) }, onError: (error) => errors.push(error) });
    thrower.mount((req) => {
      if (req.url === "/throw") throw new Error("broken");
      return false;
    });
    await thrower.start(new AbortController().signal, detachedLifecycle());
    expect((await other.request("/throw")).status).toBe(500);
    expect((await other.request("/none")).status).toBe(404);
    await turns();
    expect(admission.reading().leases).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it("answers 500 for a cost that is not whole and for a cost function that throws, and gives the error to onError", async () => {
    const { server, held, errors } = await edge({
      cost: (req) => {
        if (req.url === "/throw") throw new Error("no law for this path");
        return { loop: 0.5 };
      },
    });
    expect((await server.request("/half")).status).toBe(500);
    expect((await server.request("/throw")).status).toBe(500);
    expect(errors.map(String)).toEqual([expect.stringMatching(/a whole amount of loop/), "Error: no law for this path"]);
    expect(held).toEqual([]);
  });

  it("refuses the requests that wait at the cooperative abort of the drain", async () => {
    const { server, transport, held } = await edge();
    void server.request("/a");
    const second = server.request("/b");
    await turns();
    transport.stopIntake();
    const cut = new AbortController();
    const drained = transport.drain(Number.POSITIVE_INFINITY, cut.signal);
    cut.abort(new Error("cooperative"));
    expect(JSON.parse((await second).body)).toMatchObject({ cause: "aborted" });
    held[0]!.answer();
    await drained;
    expect(transport.inFlight()).toBe(0);
  });
});

describe("the telemetry of the admission of the HTTP edge", () => {
  let telemetry: OwnSdkTelemetryCapture | undefined;
  afterEach(async () => {
    await telemetry?.shutdown();
    telemetry = undefined;
    trace.disable();
    context.disable();
  });

  it("puts the span of the lease under the span of the request, and the refusal has the status 503 and the reason", async () => {
    telemetry = captureTelemetry();
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(telemetry.tracerProvider);
    const { server, held } = await edge({ length: 0, traced: true });
    const first = server.request("/a");
    await turns();
    expect((await server.request("/b")).status).toBe(503);
    held[0]!.answer();
    await first;
    await turns();
    const spans = await telemetry.spans();
    const leases = spans.filter((span) => span.name === "admission api");
    expect(leases.map((span) => [span.attributes["admission.outcome"], span.attributes["error.type"]])).toEqual([
      ["admitted", undefined],
      ["shed", "queue-full"],
    ]);
    for (const [lease, status] of [[leases[0]!, 200], [leases[1]!, 503]] as const) {
      const parent = spans.find((span) => span.spanContext().spanId === lease.parentSpanContext?.spanId);
      expect(parent?.attributes["http.response.status_code"]).toBe(status);
    }
  });
});
