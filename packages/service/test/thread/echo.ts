// The worker of src/thread.test.ts. It answers, throws, blocks and stops as its job tells. Node strips the types of the
// source of the service, thus the worker needs no build.

import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { setTimeout as wait } from "node:timers/promises";
import { threadId, workerData } from "node:worker_threads";
import { serveThread, threadLog } from "../../src/thread.ts";
import { threadTelemetry } from "../../src/thread-telemetry.ts";

// a real service starts its SDK in the worker; the test needs only the context manager and the propagator of it
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

let notes = 0;

/** This function blocks the event loop of the thread. */
const block = (ms: number): void => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

serveThread(
  {
    call: async (given) => {
      const { kind, ms = 0 } = given as { kind: string; ms?: number };
      if (kind === "block") block(ms);
      if (kind === "wait") await wait(ms);
      if (kind === "refused") throw Object.assign(new Error("invalid_argument: The document is refused."), { name: "RefusedError", code: "invalid_argument", retryable: false });
      if (kind === "missing") throw Object.assign(new Error("There is no such procedure."), { name: "MissingError", code: "NOT_FOUND", path: ["site", "none"], cause: { not: "plain" } });
      if (kind === "function") return () => undefined;
      if (kind === "exit") process.exit(3);
      if (kind === "log") threadLog("a line of the thread", "warn");
      return { notes, data: workerData as unknown, thread: threadId, trace: trace.getActiveSpan()?.spanContext().traceId };
    },
    tell: () => void (notes += 1),
  },
  { telemetry: threadTelemetry() },
);
