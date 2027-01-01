import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, propagation, SpanKind } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tracedCallContext } from "../otel.ts";
import { http } from "./fake.ts";

// These tests are in a file of their own: the capture of telemetry and the context manager are modules of Node, and
// browser.test.ts stays in the browser gate.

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
