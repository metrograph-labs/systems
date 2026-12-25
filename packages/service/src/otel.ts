// @mark1russell7/service/otel: the trace ids of the active span and the context of a call, from the API of OpenTelemetry.
// This entry is the only entry that loads @opentelemetry/api, an optional peer. A service gives
// `traceIds` to `consoleLogger`, and then each log entry has the `trace_id` and the `span_id` of
// its span. The API does nothing until a program registers an SDK (for example
// `startNodeTelemetry()` of @mark1russell7/otel-ts/node). Before that, `traceIds` gives nothing,
// and each entry stays as it was.
//
// `callContext` takes the context across the network: the HTTP transport (option `callContext`) does each
// handler in the scope of its request, and the HTTP and gRPC clients send the trace and the remaining time of the
// active scope. The propagator that the program registers writes and reads the headers.
//
// The scope functions keep a scope of `@mark1russell7/service/scope` in the context of OpenTelemetry (SYS-134).
// `traceOf` reads the trace of an incoming request for `entry()`, `runScope` makes a scope the active scope, and
// `scopeHeaders` writes the trace and the remaining time of a scope for an outgoing request. The context manager
// that the program registers keeps the scope through `await`: one store for the trace and the scope.
//
// `loopMetrics` gives the records of the loops of `@mark1russell7/service/loop` as metrics (SYS-138).
//
// The spans of the calls and of the rounds use the span helpers of otel-ts (entry `/spans`). `callContext` gives a SERVER
// span to each request of the HTTP transport, and a CLIENT span to each call of the HTTP and gRPC clients. `tracedRound` gives
// each round of a loop a span in a new trace, with a link to its cause. Each job of the round is a child of that span.
//
// The same call context records the metrics of the calls: `http.server.request.duration` for each request,
// `http.client.request.duration` for each HTTP call and `rpc.client.call.duration` for each gRPC call, on the meter `SERVICE_METER`.
//
// `authorityMetrics` gives the records of the arbiters of `@mark1russell7/service/authority` as metrics, and
// `tracedAuthorityLog` makes a span for each append to the log of an arbiter.
//
// `electedMetrics` gives the records of the voters and the owners of `@mark1russell7/service/elected` as metrics, and
// `tracedElected` makes a span for each action.
//
// `diagnosisTelemetry` gives the records of the runners of `@mark1russell7/service/diagnosis` as metrics and spans.
//
// `fallbackTelemetry` gives the messages of `@mark1russell7/service/fallback` as metrics and spans.
//
// `graphTelemetry` gives the changes of a live graph of `@mark1russell7/service/graph-live` as metrics, log entries and spans.
//
// `verdictTelemetry` gives the decisions of the removal guard and the answers of a canary as metrics, log entries and spans.
//
// `graphRunnerTelemetry` gives the sweeps and the steps of `@mark1russell7/service/graph-runner` as spans and metrics.
//
// `threadTelemetry` gives the jobs of a worker thread of `@mark1russell7/service/thread` as metrics and spans.
//
// `readKeepTelemetry` gives the reads of a keep of `@mark1russell7/service/read-keep` as metrics and spans.

import { incomingContext } from "@mark1russell7/otel-ts/context";
import {
  ATTR_ERROR_TYPE,
  ATTR_RPC_METHOD,
  ATTR_RPC_METHOD_ORIGINAL,
  ATTR_RPC_STATUS_CODE,
  ATTR_RPC_SYSTEM_NAME,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ERROR_TYPE_VALUE_OTHER,
} from "@mark1russell7/otel-ts/semconv";
import { captureLink, type LinkSource, redactedUrl, runInLinkedSpan } from "@mark1russell7/otel-ts/spans";
import {
  type Attributes,
  type Context,
  context,
  createContextKey,
  type Histogram,
  isSpanContextValid,
  type Meter,
  type MeterProvider,
  metrics,
  propagation,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
  type Tracer,
} from "@opentelemetry/api";
import type { CallContext, ClientCallFacts, ClientCallOutcome, ClientRpcFacts, ClientRpcOutcome, ClientRpcSpan, ClientSpan, IncomingHeaders, ServerCallFacts, ServerSpan, WorkFacts, WorkOutcome } from "./call-context.ts";
import { roundTraces } from "./diagnosis-telemetry.ts";
import type { TraceIds } from "./logger.ts";
import type { Round, RoundContext } from "./loop.ts";
import { errorTypeOf, type LoopMetrics, loopInstruments } from "./loop-metrics.ts";
import { type Scope, timeoutHeaders } from "./scope.ts";

export type { CallContext, ClientCallFacts, ClientCallOutcome, ClientRpcFacts, ClientRpcOutcome, ClientRpcSpan, ClientSpan, IncomingHeaders, ServerCallFacts, ServerSpan, WorkFacts, WorkOutcome } from "./call-context.ts";
export type { TraceIds, TraceIdsSource } from "./logger.ts";
export type { LoopMetrics } from "./loop-metrics.ts";
export { errorTypeOf, LOOP_BOUNDS, loopErrorType } from "./loop-metrics.ts";
export type { PartRestart, PoolJob, PoolReading, RunnerMetrics } from "./runner-metrics.ts";
export { POOL_BOUNDS, runnerInstruments } from "./runner-metrics.ts";
export type { AdmissionMetrics } from "./admission-metrics.ts";
export { admissionMetrics, tracedAdmission } from "./admission-metrics.ts";
export type { AuthorityMetrics, TracedLogOptions } from "./authority-metrics.ts";
export { authorityMetrics, tracedAuthorityLog } from "./authority-metrics.ts";
export type { DiagnosisTelemetry, DiagnosisTelemetryOptions } from "./diagnosis-telemetry.ts";
export { DIAGNOSIS_BOUNDS, DIAGNOSIS_PARK_BOUNDS, diagnosisTelemetry } from "./diagnosis-telemetry.ts";
export type { ElectedMetrics } from "./elected-telemetry.ts";
export { DECISION_BOUNDS, electedMetrics, tracedElected } from "./elected-telemetry.ts";
export type { FallbackTelemetry, FallbackTelemetryOptions } from "./fallback-telemetry.ts";
export { FALLBACK_BOUNDS, fallbackTelemetry } from "./fallback-telemetry.ts";
export type { GraphTelemetry, GraphTelemetryOptions } from "./graph-live-telemetry.ts";
export { graphTelemetry } from "./graph-live-telemetry.ts";
export type { GraphRunnerTelemetryOptions } from "./graph-runner/telemetry.ts";
export { graphRunnerTelemetry, NODE_STEP_BOUNDS } from "./graph-runner/telemetry.ts";
export { READ_KEEP_BOUNDS, readKeepTelemetry } from "./read-keep-telemetry.ts";
export type { ThreadTelemetryOptions } from "./thread-telemetry.ts";
export { THREAD_BOUNDS, threadTelemetry } from "./thread-telemetry.ts";
export type { VerdictTelemetry, VerdictTelemetryOptions } from "./verdict-telemetry.ts";
export { verdictTelemetry } from "./verdict-telemetry.ts";
export { rolloutTelemetry } from "./rollout-telemetry.ts";

/** This function gives the trace id and the span id of the active span, or nothing when no valid span is active. */
export const traceIds = (): TraceIds | undefined => {
  const span = trace.getActiveSpan()?.spanContext();
  return span !== undefined && isSpanContextValid(span) ? { trace_id: span.traceId, span_id: span.spanId } : undefined;
};

/**
 * This function gives the trace of an incoming request: the context of the propagator that the program
 * registers, read from the headers. It starts from the root context, thus the request gets no value of the
 * context that runs the server. A request that is not trusted keeps its trace and loses its baggage.
 * Give the result to the option `trace` of `entry()`.
 *
 * The read is `incomingContext` of otel-ts, the home of the context of a trace. A trusted request has the
 * trust `"all"`, and another request has the trust `"trace"`. A header name in any case reads the same.
 */
export const traceOf = (headers: IncomingHeaders, trusted: boolean): Context =>
  incomingContext(headers, { trust: trusted ? "all" : "trace" });

/** This key holds the active scope in the context of OpenTelemetry. */
const SCOPE = createContextKey("@mark1russell7/service/scope");

/** This function tells a context of OpenTelemetry from another value of the slot `trace`. */
const isContext = (value: unknown): value is Context =>
  typeof value === "object" && value !== null && typeof (value as Context).getValue === "function" && typeof (value as Context).setValue === "function";

/** This function gives the active scope: the scope of the innermost `runScope`, or `undefined` outside each `runScope`. */
export const currentScope = (): Scope | undefined => context.active().getValue(SCOPE) as Scope | undefined;

/**
 * This function tells if the active context already holds the trace of a scope. That is true when the
 * active scope is the scope or an ancestor of it with the same trace. The active context then also holds
 * each span that started after the start of that scope.
 */
const inLine = (scope: Scope): boolean => {
  const current = currentScope();
  if (current === undefined || current.trace !== scope.trace) return false;
  for (let at: Scope | null = scope; at !== null; at = at.parent) if (at === current) return true;
  return false;
};

/** This function gives the context of OpenTelemetry of a scope: the active context in its line, or else its trace. */
const contextOf = (scope: Scope): Context => (!inLine(scope) && isContext(scope.trace) ? scope.trace : context.active());

/**
 * This function makes a scope the active scope while `fn` operates: `currentScope()` gives it, also after
 * `await` when the program registers a context manager. The active context of OpenTelemetry gets the trace of
 * the scope, thus each span that starts in `fn` is in the trace of the scope. Inside the line of the scope,
 * the active context stays, with each span that started in it. A trace that is not a context of OpenTelemetry
 * keeps the active context.
 */
export const runScope = <T>(scope: Scope, fn: () => T): T => context.with(contextOf(scope).setValue(SCOPE, scope), fn);

/**
 * This function gives the headers of an outgoing request of a scope. They are the trace of the scope, as the
 * registered propagator writes it (for example `traceparent` and `baggage`), and the remaining time in
 * `timeout-ms`.
 */
export const scopeHeaders = (scope: Scope): Record<string, string> => ({ ...traceHeaders(contextOf(scope)), ...timeoutHeaders(scope) });

/** This function gives the trace headers of a context, as the registered propagator writes them. */
const traceHeaders = (from: Context): Record<string, string> => {
  const headers: Record<string, string> = {};
  propagation.inject(from, headers);
  return headers;
};

/** This name is the name of the tracer of the spans of this package. */
export const SERVICE_TRACER = "@mark1russell7/service";

/** This name is the name of the meter of the metrics of this package. */
export const SERVICE_METER = "@mark1russell7/service";

/**
 * This function makes the instruments of the loops on a meter. The default meter is the meter `SERVICE_METER` of the
 * provider that the program registers. Before a registration, each instrument does nothing.
 *
 * - `loop.rounds`, `loop.failures`, `loop.skipped` and `loop.deferred` are counters of rounds. A blocked round (the
 *   overlap `fail` on a busy lane) does not start: it is in `loop.failures` only.
 * - `loop.lateness` and `loop.round.duration` are histograms in seconds.
 * - `loop.inflight` counts the rounds whose scope did not close yet. A round past its timeout stays in it until it
 *   settles. At the stop of a loop, its rounds leave it.
 * - Each metric has the attributes `loop.name` and `loop.lane`. Each failure also has `error.type`.
 *
 * `run()` gives these instruments to each worker loop of the service, with the name of the worker as `loop.name`.
 */
export const loopMetrics = (meter: Meter = metrics.getMeter(SERVICE_METER)): LoopMetrics => loopInstruments(meter);

/**
 * These bounds of the buckets of the histograms of the calls are in seconds. They are the advice of the semantic conventions
 * for `http.server.request.duration`, `http.client.request.duration` and `rpc.client.call.duration`.
 */
export const HTTP_DURATION_BOUNDS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

/** These methods are the methods of the semantic conventions. A metric gives `_OTHER` for each other method. */
const KNOWN_METHODS: ReadonlySet<string> = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE", "QUERY"]);

/** This function gives the value of `http.request.method` of a metric: a known method, or `_OTHER`. The set of values stays small. */
const methodOf = (method: string): string => (KNOWN_METHODS.has(method) ? method : "_OTHER");

/** This name is the system of a gRPC call, and the name of the span of a method that the client does not declare. */
const GRPC_SYSTEM = "grpc";

/** This value is `rpc.method` for a method that the client does not declare. The set of values stays small. */
const OTHER_METHOD = "_OTHER";

/** The histograms of the calls on one meter: two of HTTP and one of gRPC. */
interface CallInstruments {
  readonly server: Histogram;
  readonly client: Histogram;
  readonly rpc: Histogram;
}

/** This function makes the histograms of the calls on a meter. */
const callInstruments = (meter: Meter): CallInstruments => ({
  server: meter.createHistogram("http.server.request.duration", {
    unit: "s",
    description: "The duration of the HTTP requests that the server answered.",
    advice: { explicitBucketBoundaries: [...HTTP_DURATION_BOUNDS] },
  }),
  client: meter.createHistogram("http.client.request.duration", {
    unit: "s",
    description: "The duration of the HTTP calls that the client sent, over each try.",
    advice: { explicitBucketBoundaries: [...HTTP_DURATION_BOUNDS] },
  }),
  rpc: meter.createHistogram("rpc.client.call.duration", {
    unit: "s",
    description: "The duration of the gRPC calls that the client sent, over each try.",
    advice: { explicitBucketBoundaries: [...HTTP_DURATION_BOUNDS] },
  }),
});

/**
 * This function gives the instruments of the calls of a fixed meter, or else of the meter `SERVICE_METER` of the global provider.
 * The global provider can change after the import of this entry, for example at `run()`. Thus the instruments follow it.
 */
const callInstrumentsOf = (meter: Meter | undefined): (() => CallInstruments) => {
  if (meter !== undefined) {
    const fixed = callInstruments(meter);
    return () => fixed;
  }
  let made: { readonly provider: MeterProvider; readonly instruments: CallInstruments } | undefined;
  return () => {
    const provider = metrics.getMeterProvider();
    if (made?.provider !== provider) made = { provider, instruments: callInstruments(provider.getMeter(SERVICE_METER)) };
    return made.instruments;
  };
};

/** This function gives the time in milliseconds of the monotonic clock of the host. */
const hostNow = (): number => globalThis.performance.now();

/** These options change the spans of `tracedCallContext`. */
export interface TracedCallContextOptions {
  /** This tracer makes each span. Without it, the spans come from the global tracer `SERVICE_TRACER`. */
  readonly tracer?: Tracer | undefined;
  /**
   * This function tells if an outgoing call gets the trace headers, for example `traceparent`, and the remaining time in
   * `timeout-ms`. A call that does not get them still has its span. Without it, each call gets them, because each HTTP client names one server of the service.
   */
  readonly propagateTo?: ((call: ClientCallFacts) => boolean) | undefined;
  /**
   * This meter makes the histograms of the calls. Without it, the histograms come from the meter `SERVICE_METER` of the
   * global provider at the time of each call. `false` records no metric.
   */
  readonly meter?: Meter | false | undefined;
  /** This function gives the time in milliseconds for the durations of the metrics. The default is `performance.now()`. */
  readonly now?: (() => number) | undefined;
}

/** This function tells if a reason of an abort is the timeout of a scope. */
const isTimeout = (reason: unknown): boolean => typeof reason === "object" && reason !== null && (reason as { readonly name?: unknown }).name === "TimeoutError";

/** This function sets the status of a span to ERROR, with the attribute `error.type`. */
const failSpan = (span: Span, type: string, message?: string): void => {
  span.setAttribute("error.type", type);
  span.setStatus(message === undefined ? { code: SpanStatusCode.ERROR } : { code: SpanStatusCode.ERROR, message });
};

/** This function gives a function that operates one time only. A second call does nothing. */
const once = <A extends unknown[]>(fn: (...args: A) => void): ((...args: A) => void) => {
  let done = false;
  return (...args) => {
    if (done) return;
    done = true;
    fn(...args);
  };
};

/** This function gives the attributes of the span of a unit of work: the names of the loop metrics and of the pool metrics. */
const workAttributes = (facts: WorkFacts): Attributes =>
  facts.kind === "round"
    ? { "loop.name": facts.name, "loop.lane": facts.lane, "loop.round": facts.round }
    : facts.kind === "job"
      ? { "pool.name": facts.name, ...(Number.isFinite(facts.delivery) ? { "pool.job.delivery": facts.delivery } : {}) }
      : {};

/** This function sets the end of a unit of work on its span. */
const endWork = (span: Span | undefined, facts: WorkFacts, outcome: WorkOutcome): void => {
  if (facts.kind === "job") span?.setAttribute("pool.job.outcome", outcome.kind);
  if (span === undefined || outcome.kind === "done" || outcome.kind === "cut") return;
  if (outcome.kind === "refused") failSpan(span, "refused");
  else failSpan(span, isTimeout(outcome.error) ? "timeout" : errorTypeOf(outcome.error), outcome.error instanceof Error ? outcome.error.message : undefined);
};

/**
 * This function gives a call context that uses the propagator and the context manager that the program registers.
 * The trace of an incoming call starts from the root context, thus it gets no value of the context that runs the
 * server. A call that is not trusted loses its baggage. The headers of an outgoing call come from its scope, or else
 * from the active context.
 *
 * - Each request of the HTTP transport gets a SERVER span, a child of the span of the caller. The span has the name
 *   of the method and of the route that its handler named, and the HTTP attributes of the semantic conventions. A status of 500 or more is an error.
 * - Each call of the HTTP client gets a CLIENT span over each try, a child of the active span. Its `traceparent` names
 *   that span. A status of 400 or more, or a call with no response, is an error.
 * - Each call of the gRPC client gets a CLIENT span over each try, in the same way. The span has the name of the
 *   method, for example `kv.KV/Get`, and the RPC attributes of the semantic conventions. Each status other than OK is an error.
 *   A method that the operations of the client do not name gives `_OTHER`, and the span has its name in `rpc.method_original`.
 * - Each round of a worker and each job of a consumer gets a span in a new trace, with a link to its cause. The cause of a
 *   round is the start of the service. The cause of a job is the trace of its message, or else the start of the service.
 * - With no SDK, the spans do not record, and the headers name the span of the caller, as before.
 * - Each request of the transport also goes into the histogram `http.server.request.duration`, and each call of the
 *   client into `http.client.request.duration`. The unit is seconds. The attributes are those of the semantic
 *   conventions with a small set of values. They are the method, the route, the status, `error.type` and the server of a call. The path
 *   is not an attribute of a metric.
 * - Each call of the gRPC client goes into `rpc.client.call.duration`. The attributes are the system, the method, the server, the status code and `error.type`.
 */
export const tracedCallContext = (options: TracedCallContextOptions = {}): CallContext => {
  const tracer = (): Tracer => options.tracer ?? trace.getTracer(SERVICE_TRACER);
  const instruments = options.meter === false ? undefined : callInstrumentsOf(options.meter);
  const now = options.now ?? hostNow;
  const serve = (incoming: unknown, facts: ServerCallFacts): ServerSpan => {
    const parent = isContext(incoming) ? incoming : ROOT_CONTEXT;
    const attributes: Attributes = { "http.request.method": facts.method, "url.path": facts.path, "url.scheme": "http" };
    if (facts.protocol !== undefined) attributes["network.protocol.version"] = facts.protocol;
    const span = tracer().startSpan(facts.method, { kind: SpanKind.SERVER, attributes }, parent);
    const began = now();
    return {
      trace: trace.setSpan(parent, span),
      end: once((status: number | undefined, route?: string) => {
        const measured: Attributes = { "http.request.method": methodOf(facts.method), "url.scheme": "http" };
        if (facts.protocol !== undefined) measured["network.protocol.version"] = facts.protocol;
        if (route !== undefined) {
          measured["http.route"] = route;
          span.setAttribute("http.route", route);
          span.updateName(`${facts.method} ${route}`);
        }
        if (status !== undefined) {
          span.setAttribute("http.response.status_code", status);
          measured["http.response.status_code"] = status;
          if (status >= 500) {
            failSpan(span, String(status));
            measured["error.type"] = String(status);
          }
        }
        span.end();
        instruments?.().server.record(Math.max(0, now() - began) / 1000, measured);
      }),
    };
  };
  const call = (scope: Scope | undefined, facts: ClientCallFacts): ClientSpan => {
    const parent = scope === undefined ? context.active() : contextOf(scope);
    const url = new URL(`http://${facts.host}:${facts.port}${facts.path.startsWith("/") ? facts.path : `/${facts.path}`}`);
    const span = tracer().startSpan(
      facts.method,
      { kind: SpanKind.CLIENT, attributes: { "http.request.method": facts.method, "server.address": facts.host, "server.port": facts.port, "url.full": redactedUrl(url) } },
      parent,
    );
    const permitted = options.propagateTo === undefined || options.propagateTo(facts);
    const began = now();
    return {
      headers: permitted ? traceHeaders(trace.setSpan(parent, span)) : {},
      end: once((outcome: ClientCallOutcome) => {
        const measured: Attributes = { "http.request.method": methodOf(facts.method), "server.address": facts.host, "server.port": facts.port, "url.scheme": "http" };
        if (outcome.attempts > 1) span.setAttribute("http.request.resend_count", outcome.attempts - 1);
        if (outcome.status !== undefined) {
          span.setAttribute("http.response.status_code", outcome.status);
          measured["http.response.status_code"] = outcome.status;
          if (outcome.status >= 400) {
            failSpan(span, String(outcome.status));
            measured["error.type"] = String(outcome.status);
          }
        } else {
          failSpan(span, outcome.errorType ?? "_OTHER", outcome.error);
          measured["error.type"] = outcome.errorType ?? "_OTHER";
        }
        span.end();
        instruments?.().client.record(Math.max(0, now() - began) / 1000, measured);
      }),
    };
  };
  const rpc = (scope: Scope | undefined, facts: ClientRpcFacts): ClientRpcSpan => {
    const parent = scope === undefined ? context.active() : contextOf(scope);
    const method = facts.path.replace(/^\//, "");
    const attributes: Attributes = {
      [ATTR_RPC_SYSTEM_NAME]: GRPC_SYSTEM,
      [ATTR_RPC_METHOD]: facts.declared ? method : OTHER_METHOD,
      [ATTR_SERVER_ADDRESS]: facts.host,
      [ATTR_SERVER_PORT]: facts.port,
    };
    const span = tracer().startSpan(
      facts.declared ? method : GRPC_SYSTEM,
      { kind: SpanKind.CLIENT, attributes: facts.declared ? attributes : { ...attributes, [ATTR_RPC_METHOD_ORIGINAL]: method } },
      parent,
    );
    const permitted = options.propagateTo === undefined || options.propagateTo(facts);
    const began = now();
    return {
      headers: permitted ? traceHeaders(trace.setSpan(parent, span)) : {},
      end: once((outcome: ClientRpcOutcome) => {
        const measured: Attributes = { ...attributes };
        if (outcome.code !== undefined) {
          span.setAttribute(ATTR_RPC_STATUS_CODE, outcome.code);
          measured[ATTR_RPC_STATUS_CODE] = outcome.code;
        }
        if (outcome.code !== "OK") {
          const type = outcome.code ?? outcome.errorType ?? ERROR_TYPE_VALUE_OTHER;
          failSpan(span, type, outcome.error);
          measured[ATTR_ERROR_TYPE] = type;
        }
        span.end();
        instruments?.().rpc.record(Math.max(0, now() - began) / 1000, measured);
      }),
    };
  };
  const work = <T>(cause: unknown, facts: WorkFacts, fn: (trace: unknown, end: (outcome: WorkOutcome) => void) => Promise<T>): Promise<T> => {
    // the unit keeps the baggage of its cause, and its span starts a new trace
    const from = isContext(cause) ? cause : context.active();
    return context.with(from, () =>
      runInLinkedSpan(
        `${facts.name} ${facts.kind}`,
        [captureLink(from)],
        () => {
          // the end can come from a different context, thus the span is read here
          const span = trace.getActiveSpan();
          return fn(context.active(), once((outcome) => endWork(span, facts, outcome)));
        },
        { kind: facts.kind === "job" ? SpanKind.CONSUMER : SpanKind.INTERNAL, attributes: workAttributes(facts), tracer: tracer() },
      ),
    );
  };
  return {
    trace: traceOf,
    run: runScope,
    current: currentScope,
    headers: (scope) => traceHeaders(scope === undefined ? context.active() : contextOf(scope)),
    serve,
    call,
    rpc,
    work,
    ...(options.propagateTo === undefined ? {} : { sendsTo: options.propagateTo }),
  };
};

/**
 * This call context is `tracedCallContext()` with the global tracer. Each request of the HTTP transport gets its span,
 * and so does each call of the HTTP and gRPC clients.
 */
export const callContext: CallContext = tracedCallContext();

/** These options change the spans of `tracedRound`. */
export interface TracedRoundOptions {
  /** This tracer makes each span. Without it, the spans come from the global tracer `SERVICE_TRACER`. */
  readonly tracer?: Tracer | undefined;
  /**
   * These causes are the links of the span of each round. Without them, the link is the active span at the call of
   * `tracedRound`, for example the span of the start of the service.
   */
  readonly causes?: readonly (LinkSource | undefined)[] | undefined;
}

/**
 * This function gives a round that operates in a span, for `loop()`. A round of a loop is not a part of its cause.
 * Thus its span starts a new trace, with a link to each cause (`runInLinkedSpan` of otel-ts).
 *
 * - The span has the name `<name> round`, and the attributes `loop.name`, `loop.lane` and `loop.round`.
 * - The round operates with its scope as the active scope, and the span as the active span. Thus each span of its
 *   work is a child of the span, and each HTTP call of its work sends the trace of the span.
 * - A round that throws or rejects sets the status ERROR, with `error.type`. So does a round that ends after its timeout.
 */
export const tracedRound = (name: string, round: Round, options: TracedRoundOptions = {}): Round => {
  const causes = options.causes ?? [captureLink()];
  return (rc: RoundContext) =>
    runInLinkedSpan(
      `${name} round`,
      causes,
      () => {
        const span = trace.getActiveSpan();
        // the diagnosis of a failed round reads its trace here
        roundTraces.set(rc.scope, context.active());
        const settle = <T>(value: T): T => {
          if (span !== undefined && rc.signal.aborted && isTimeout(rc.signal.reason)) failSpan(span, "timeout");
          return value;
        };
        const fail = (error: unknown): never => {
          if (span !== undefined) span.setAttribute("error.type", isTimeout(error) ? "timeout" : errorTypeOf(error));
          throw error;
        };
        let result: ReturnType<Round>;
        try {
          result = runScope(rc.scope, () => round(rc));
        } catch (error) {
          return fail(error);
        }
        if (result !== undefined && typeof (result as PromiseLike<unknown>).then === "function") {
          return Promise.resolve(result).then(settle, fail);
        }
        return settle(result);
      },
      { kind: SpanKind.INTERNAL, attributes: { "loop.name": name, "loop.lane": rc.lane, "loop.round": rc.round }, tracer: options.tracer ?? trace.getTracer(SERVICE_TRACER) },
    );
};
