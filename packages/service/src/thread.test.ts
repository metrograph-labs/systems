import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { startNodeContext } from "@mark1russell7/otel-ts/node/context";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, describe, expect, it } from "vitest";
import { threadTelemetry } from "./otel.ts";
import { type ErrorRecord, errorOfRecord, errorRecord, JobThread, type JobThreadOptions, MOST_FAILS, serveThread, threadLog, type ThreadLogLevel, ThreadUnavailableError } from "./thread.ts";

interface Answer {
  readonly notes: number;
  readonly data: unknown;
  readonly thread: number;
  readonly trace: string | undefined;
}

/** An error class of a program. A clone loses it, and `errorOf` gives it again. */
class RefusedError extends Error {}

const errorOf = (record: ErrorRecord): Error => (record.name === "RefusedError" ? Object.assign(new RefusedError(record.message), record.fields, { name: record.name }) : errorOfRecord(record));

const threads: JobThread[] = [];
afterEach(async () => {
  await Promise.all(threads.splice(0).map((thread) => thread.stop()));
});

const echo = (options: Partial<JobThreadOptions> = {}) => {
  const lines: string[] = [];
  const levels: (ThreadLogLevel | undefined)[] = [];
  const thread = new JobThread({
    name: "echo",
    module: new URL("../test/thread/echo.ts", import.meta.url),
    data: () => "start data",
    log: (line, level) => {
      lines.push(line);
      levels.push(level);
    },
    errorOf,
    ...options,
  });
  threads.push(thread);
  return { thread, lines, levels, ask: async (job: object, signal?: AbortSignal) => (await thread.call("echo", job, signal)) as Answer };
};

/** This function starts the context of otel-ts as a service does: its context manager and its propagator, with the capture as its export. */
const startTelemetry = () => {
  const capture = captureTelemetry({ sdk: "external" });
  const telemetry = startNodeContext({ spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }) });
  return { capture, end: () => telemetry.shutdown() };
};

// the start of a thread takes some hundred milliseconds, and more on a busy runner
describe("JobThread", { timeout: 20_000 }, () => {
  it("does each job in the thread, after the notes that came before it, and the event loop of the caller goes on", async () => {
    const { thread, ask, lines, levels } = echo();
    // a note before the start gets lost: the start data has the state of that time
    thread.tell("before the start");
    expect(await ask({ kind: "log" })).toMatchObject({ notes: 0, data: "start data" });
    thread.tell("one");
    thread.tell("two");
    expect((await ask({ kind: "read" })).notes).toBe(2);
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    await ask({ kind: "block", ms: 200 });
    clearInterval(timer);
    // a job on this thread gives no tick; a busy computer gives fewer ticks than 40, but not zero
    expect(ticks).toBeGreaterThan(5);
    expect(lines).toEqual(["a line of the thread"]);
    expect(levels).toEqual(["warn"]);
    expect(thread.pending).toBe(0);
  });

  it("gives the errors of a job with their class and their code", async () => {
    const { ask } = echo();
    const refused = await ask({ kind: "refused" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RefusedError);
    expect(refused).toMatchObject({ name: "RefusedError", code: "invalid_argument", retryable: false, message: "invalid_argument: The document is refused." });
    // with no class of the program, the error keeps its name and its plain fields
    const missing = await ask({ kind: "missing" }).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(Error);
    expect(missing).toMatchObject({ name: "MissingError", code: "NOT_FOUND", path: ["site", "none"] });
    expect(missing).not.toHaveProperty("cause");
    // an answer that has no clone is an error of the job, and the thread goes on
    await expect(ask({ kind: "function" })).rejects.toThrow(/could not be cloned/);
    expect((await ask({ kind: "read" })).data).toBe("start data");
    expect(errorOfRecord(errorRecord("text")).message).toBe("text");
  });

  it("stops the thread at the time limit of a job, gives each waiting job the retryable error, and starts again with the next job", async () => {
    const { ask, lines, levels } = echo({ limitMs: 2000 });
    const first = (await ask({ kind: "read" })).thread;
    const jobs = await Promise.allSettled([ask({ kind: "block", ms: 60_000 }), ask({ kind: "read" })]);
    expect(jobs.map((job) => (job.status === "rejected" ? (job.reason as ThreadUnavailableError).code : "ok"))).toEqual(["unavailable", "unavailable"]);
    expect(lines).toEqual(['The thread echo of the service stopped: the job echo passed its limit of 2 s. 2 of its jobs get the error "unavailable". It starts again with the next job.']);
    expect(levels).toEqual(["error"]);
    expect((await ask({ kind: "read" })).thread).not.toBe(first);
  });

  it("rests after some stops in sequence, so the caller does the job", async () => {
    const { thread, ask, lines } = echo({ restMs: 150 });
    for (let stop = 1; stop <= MOST_FAILS; stop += 1) {
      expect(thread.up).toBe(true);
      await expect(ask({ kind: "exit" })).rejects.toMatchObject({ code: "unavailable", retryable: true });
    }
    expect(thread.up).toBe(false);
    await expect(ask({ kind: "read" })).rejects.toBeInstanceOf(ThreadUnavailableError);
    expect(lines.at(-1)).toMatch(/It rests/);
    await expect.poll(() => thread.up, { timeout: 2000 }).toBe(true);
    expect((await ask({ kind: "read" })).data).toBe("start data");
  });

  it("ends the wait of an aborted call, and the stop ends each waiting job", async () => {
    const { thread, ask } = echo();
    const abort = new AbortController();
    const call = ask({ kind: "wait", ms: 60_000 }, abort.signal);
    abort.abort();
    await expect(call).rejects.toThrow(/aborted/);
    await expect(ask({ kind: "read" }, abort.signal)).rejects.toThrow("The call of echo was aborted.");
    const last = expect(ask({ kind: "wait", ms: 60_000 })).rejects.toMatchObject({ code: "unavailable" });
    await thread.stop();
    await last;
    expect(thread.up).toBe(false);
    // a second stop changes nothing
    await thread.stop();
  });

  it("gives each job a span and a duration, and counts the stops and the jobs of the main thread", async () => {
    const { capture, end } = startTelemetry();
    try {
      const { thread, ask } = echo({ telemetry: threadTelemetry() });
      const parent = trace.getTracer("test").startSpan("caller");
      const answer = await context.with(trace.setSpan(context.active(), parent), () => ask({ kind: "read" }));
      parent.end();
      // the job of the worker runs in the trace of its caller
      expect(answer.trace).toBe(parent.spanContext().traceId);
      await ask({ kind: "refused" }).catch(() => undefined);
      await ask({ kind: "exit" }).catch(() => undefined);
      thread.fellBack("echo");
      const spans = (await capture.spans()).filter((span) => span.name === "job_thread.call");
      expect(spans.map((span) => [span.attributes["job_thread.outcome"], span.status.code])).toEqual([
        ["ok", SpanStatusCode.UNSET],
        ["error", SpanStatusCode.ERROR],
        ["error", SpanStatusCode.ERROR],
      ]);
      expect(spans[0]?.spanContext().traceId).toBe(parent.spanContext().traceId);
      const { resourceMetrics } = await capture.metricReader.collect();
      const points = Object.fromEntries(
        resourceMetrics.scopeMetrics
          .flatMap((scope) => scope.metrics)
          .map((metric) => [metric.descriptor.name, metric.dataPoints.map((point) => [point.attributes, (point.value as { count?: number }).count ?? point.value])]),
      );
      const labels = { "job_thread.name": "echo", "job_thread.job": "echo" };
      expect(points["job_thread.call.duration"]).toEqual([
        [{ ...labels, "job_thread.outcome": "ok" }, 1],
        [{ ...labels, "job_thread.outcome": "error" }, 2],
      ]);
      expect(points["job_thread.stops"]).toEqual([[{ "job_thread.name": "echo", "job_thread.reason": "exit" }, 1]]);
      expect(points["job_thread.fallbacks"]).toEqual([[labels, 1]]);
    } finally {
      await end();
    }
  });

  it("takes the names of the telemetry, the noun of the program and the error of a job from its options", async () => {
    const { capture, end } = startTelemetry();
    try {
      class BusyError extends Error {}
      const telemetry = threadTelemetry({ scope: "shop", prefix: "shop.thread" });
      const { thread, ask, lines } = echo({ telemetry, owner: "shop", workerName: "shop-echo", unavailable: (message) => new BusyError(message) });
      thread.start();
      await expect(ask({ kind: "exit" })).rejects.toBeInstanceOf(BusyError);
      expect(lines).toEqual(['The thread echo of the shop stopped: it ended with the code 3. 1 of its jobs get the error "unavailable". It starts again with the next job.']);
      const [span] = await capture.spans();
      expect(span?.name).toBe("shop.thread.call");
      expect(span?.attributes).toEqual({ "shop.thread.name": "echo", "shop.thread.job": "echo", "shop.thread.outcome": "error" });
      expect(span?.instrumentationScope.name).toBe("shop");
    } finally {
      await end();
    }
  });

  it("refuses a job that has no clone, and the job does not stay in the list", async () => {
    const { thread, ask } = echo();
    await expect(ask({ kind: "read", ms: () => undefined })).rejects.toThrow(/could not be cloned/);
    expect(thread.pending).toBe(0);
  });

  it("tells when the module of the thread does not start", async () => {
    const { ask, lines } = echo({ module: new URL("../test/thread/none.ts", import.meta.url) });
    await expect(ask({ kind: "read" })).rejects.toMatchObject({ code: "unavailable" });
    expect(lines.join()).toMatch(/^The thread echo of the service stopped: Cannot find module/);
  });

  it("gives the worker side no work on the main thread", () => {
    expect(() => serveThread({ call: () => undefined })).toThrow("serveThread runs only in a worker thread.");
    expect(threadLog("no thread")).toBeUndefined();
  });
});
