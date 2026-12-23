/**
 * The telemetry of the calls of a host: one span and one duration for each call. The span is a server span of the
 * OpenTelemetry API, in the trace of the caller. Without an SDK, the API records nothing.
 */
import type { Meter } from "@opentelemetry/api";
import { metrics } from "@opentelemetry/api";
import type { Interceptor } from "@procedures/client";
import { tracingInterceptor } from "@procedures/client";

/** The name of the histogram, from the semantic conventions of OpenTelemetry for RPC. */
export const CALL_DURATION = "rpc.server.call.duration";

/** This function gives the interceptor of a host policy that records each call. The default meter is the registered one. */
export const callTelemetry = (meter?: Meter): Interceptor => {
  const duration = (meter ?? metrics.getMeter("@systems/reference")).createHistogram(CALL_DURATION, { unit: "s", description: "The duration of each call of a procedure." });
  return tracingInterceptor({
    onSpan: ({ key, durationMs, status, code }) =>
      duration.record((durationMs ?? 0) / 1000, { "rpc.method": key, ...(status === "error" ? { "error.type": code ?? "_OTHER" } : {}) }),
  });
};
