// The telemetry that `run()` starts: the context of OpenTelemetry for the service, from @mark1russell7/otel-ts.
// otel-ts is an optional peer. This file loads it only when `run()` calls `startTelemetry`, with `require`
// from `process.getBuiltinModule`. Thus the root entry loads no package and no `node:` module at its import,
// and a program with no otel-ts starts as before.
//
// `runnerLoopMetrics` gives the instruments of the loops of the service, on the meter of the API that the program
// registers. `run()` gives them to each worker loop, thus each app on the runner gets the metrics of its loops.
// `runnerPoolMetrics` does the same for the worker pools and the restarts, and `runnerCallContext` for the HTTP calls.

import type { Meter } from "@opentelemetry/api";
import type { CallContext, ClientCallFacts } from "./call-context.ts";
import { type LoopMetrics, loopInstruments } from "./loop-metrics.ts";
import { runnerInstruments, type RunnerMetrics } from "./runner-metrics.ts";

/** These options set the telemetry of a service. `run()` starts it by default, and `false` turns it off. */
export interface TelemetryOptions {
  /**
   * This environment gives `OTEL_EXPORTER_OTLP_ENDPOINT` and the variables of the exporters. The default is
   * `process.env`. Without an endpoint, no span, no metric and no log record leaves the process, and the exporters do not load.
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** This text is the version of the service: the resource attribute `service.version`. */
  readonly version?: string | undefined;
  /**
   * This function is the allow-list of the trace. It tells if a call of a client goes to a host that gets `traceparent`,
   * the baggage and `timeout-ms`. It is for each client with no `callContext` of its own. Without it, no such call sends
   * them, thus no server outside gets a header that the app did not ask for. Each call still has its span and its metric.
   */
  readonly propagateTo?: ((call: ClientCallFacts) => boolean) | undefined;
}

/** The telemetry that `startTelemetry` started: the lifecycle stops it in the phase `flush the output`. */
export interface StartedTelemetry {
  /** This method flushes the spans, the metrics and the log records, and removes the registration of the context. A second call does nothing. */
  shutdown(): Promise<void>;
}

/** The reason that `startTelemetry` started nothing */
export type NoTelemetry = "off" | "no otel-ts" | "owned";

/** This function loads a package, as `require` does. */
export type Load = (specifier: string) => unknown;

interface ContextEntry {
  readonly contextOwner?: () => string | undefined;
}

interface NodeContextEntry {
  readonly startNodeContext: (options: {
    readonly serviceName: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly spanProcessors: readonly unknown[];
    readonly resourceAttributes?: Readonly<Record<string, string>>;
    readonly meterProvider?: unknown;
    readonly loggerProvider?: unknown;
  }) => StartedTelemetry;
}

interface ExportEntry {
  readonly exportSpanProcessors: (options: { readonly env: Readonly<Record<string, string | undefined>> }) => readonly unknown[];
  /** otel-ts 0.11.2 and later: the factory of the meter provider, or undefined when no metric exporter is set */
  readonly exportMeterProvider?: (options: { readonly env: Readonly<Record<string, string | undefined>> }) => unknown;
  /** otel-ts 0.12.1 and later: the factory of the logger provider, or undefined when no log exporter is set */
  readonly exportLoggerProvider?: (options: { readonly env: Readonly<Record<string, string | undefined>> }) => unknown;
}

/** The entry `/node/env` of otel-ts 0.12.4 and later: its function starts the metrics of the Node runtime. */
interface EnvEntry {
  readonly startRuntimeMetrics?: () => Promise<{ stop(): void } | undefined>;
}

interface ApiEntry {
  readonly metrics: { getMeter?(name: string, version?: string): Meter };
}

/** This name is the name of the meter of the metrics of the runner. It is `SERVICE_METER` of the entry `/otel`. */
const RUNNER_METER = "@mark1russell7/service";

/** The package that otel-ts loads for the metrics of the Node runtime. It records the event loop and the collections of the heap. */
export const RUNTIME_METRICS = "@opentelemetry/instrumentation-runtime-node";

/** This function tells an error of a package that is not installed. */
const notFound = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
};

interface NodeProcess {
  readonly getBuiltinModule?: (id: string) => unknown;
}

/** This function gives the `require` of this file, or undefined outside Node (a process with no `getBuiltinModule`). */
export const nodeLoad = (node: NodeProcess | undefined = (globalThis as { process?: NodeProcess }).process): Load | undefined => {
  const module = node?.getBuiltinModule?.("node:module") as { createRequire(url: string): Load } | undefined;
  return module?.createRequire(import.meta.url);
};

/**
 * This function starts the context of OpenTelemetry for a service, with `startNodeContext()` of otel-ts. It
 * starts nothing, and gives the reason, when:
 * - the options are `false` (`"off"`).
 * - otel-ts, or a package of its entry `/node/context`, is not installed, or its version has no `contextOwner()`
 *   (`"no otel-ts"`).
 * - a part of the program registered the context first, for example the program itself or the capture of a test
 *   (`"owned"`). The service then uses that context.
 *
 * With `OTEL_EXPORTER_OTLP_ENDPOINT`, the spans go to the exporters of `exportSpanProcessors()` of otel-ts. The
 * metrics go to the meter provider of `exportMeterProvider()` of otel-ts 0.11.2 and later. The log records of the API
 * go to the logger provider of `exportLoggerProvider()` of otel-ts 0.12.1 and later. Each record has the trace id
 * and the span id of the active span. For example, `diagnostics()` of otel-ts writes to that provider. With that meter provider
 * and otel-ts 0.12.4 or later, the service also records the metrics of the Node runtime, for example
 * `nodejs.eventloop.delay.p99`. It uses `startRuntimeMetrics()` of the entry `/node/env` of otel-ts. That function is
 * async, so the metrics start in the next ticks, and not in the call. The shutdown waits for that start. It stops the
 * metrics before it flushes the meter provider. When the start of the metrics failed, the shutdown stops the context and
 * then throws that error.
 */
export const startTelemetry = (
  serviceName: string,
  options: false | TelemetryOptions | undefined,
  // null, not undefined, is "no loader": undefined selects this default
  load: Load | null = nodeLoad() ?? null,
): StartedTelemetry | NoTelemetry => {
  if (options === false) return "off";
  if (load === null) return "no otel-ts";
  let owner: ContextEntry;
  let node: NodeContextEntry;
  try {
    owner = load("@mark1russell7/otel-ts/context") as ContextEntry;
    if (typeof owner.contextOwner !== "function") return "no otel-ts";
    if (owner.contextOwner() !== undefined) return "owned";
    node = load("@mark1russell7/otel-ts/node/context") as NodeContextEntry;
  } catch (error) {
    if (notFound(error)) return "no otel-ts";
    throw error;
  }
  const env = options?.env ?? (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  // the exporters load only with an endpoint: without it, nothing leaves the process
  const exporting = env["OTEL_EXPORTER_OTLP_ENDPOINT"] ? (load("@mark1russell7/otel-ts/node/export") as ExportEntry) : undefined;
  const meterProvider = exporting?.exportMeterProvider?.({ env });
  const loggerProvider = exporting?.exportLoggerProvider?.({ env });
  const started = node.startNodeContext({
    serviceName,
    env,
    spanProcessors: exporting?.exportSpanProcessors({ env }) ?? [],
    ...(meterProvider === undefined ? {} : { meterProvider }),
    ...(loggerProvider === undefined ? {} : { loggerProvider }),
    ...(options?.version === undefined ? {} : { resourceAttributes: { "service.version": options.version } }),
  });
  if (meterProvider === undefined) return started;
  let entry: EnvEntry;
  try {
    entry = load("@mark1russell7/otel-ts/node/env") as EnvEntry;
  } catch (error) {
    if (notFound(error)) return started;
    void started.shutdown();
    throw error;
  }
  if (typeof entry.startRuntimeMetrics !== "function") return started;
  // `startRuntimeMetrics()` is async, and `run()` starts the telemetry in a sync call. The metrics start in the
  // next ticks, with the global meter provider that the start above set. A failure waits for the shutdown.
  const failure: { error?: unknown } = {};
  const runtime = entry.startRuntimeMetrics().catch((error: unknown) => {
    failure.error = error;
    return undefined;
  });
  let stopping: Promise<void> | undefined;
  return {
    shutdown: () =>
      (stopping ??= (async () => {
        (await runtime)?.stop();
        await started.shutdown();
        if ("error" in failure) throw failure.error;
      })()),
  };
};

/** This function gives the meter `@mark1russell7/service` of the API, or undefined with no telemetry. It does not throw. */
const runnerMeter = (started: StartedTelemetry | NoTelemetry, load: Load | null): Meter | undefined => {
  if (started === "off" || started === "no otel-ts" || load === null) return undefined;
  try {
    return (load("@opentelemetry/api") as ApiEntry).metrics.getMeter?.(RUNNER_METER);
  } catch {
    // a metric is not a cause to stop the start of a service
    return undefined;
  }
};

/**
 * This function gives the instruments of the loops of a service, on the meter `@mark1russell7/service` of the provider
 * that the program registers. `run()` gives them to each worker loop. It gives nothing when the telemetry is off, when
 * otel-ts is not installed, or when the API of OpenTelemetry does not load. It does not throw. With no meter provider,
 * the instruments do nothing.
 */
export const runnerLoopMetrics = (
  started: StartedTelemetry | NoTelemetry,
  // null, not undefined, is "no loader": undefined selects this default
  load: Load | null = nodeLoad() ?? null,
): LoopMetrics | undefined => {
  const meter = runnerMeter(started, load);
  return meter === undefined ? undefined : loopInstruments(meter);
};

/**
 * This function gives the instruments of the worker pools and of the restarts, on the same meter and with the same rules as
 * `runnerLoopMetrics`.
 */
export const runnerPoolMetrics = (started: StartedTelemetry | NoTelemetry, load: Load | null = nodeLoad() ?? null): RunnerMetrics | undefined => {
  const meter = runnerMeter(started, load);
  return meter === undefined ? undefined : runnerInstruments(meter);
};

/** The entry `/otel` of this package. `run()` loads it by its name, because the root entry imports no package of OpenTelemetry. */
interface OtelEntry {
  readonly tracedCallContext?: (options: { readonly propagateTo: (call: ClientCallFacts) => boolean }) => CallContext;
}

/** This function refuses each host: the default of `telemetry.propagateTo`. */
const noHost = (): boolean => false;

/**
 * This function gives a call context of the entry `/otel`: the spans, the metrics and the trace of each HTTP and gRPC call. Its
 * clients send the trace only to the hosts of `propagateTo`. `run()`
 * gives it to each transport and to each dependency, thus an app gets them with no code. It gives nothing by the rules of
 * `runnerLoopMetrics`, and when the entry does not load, for example in a bundle of one file. It does not throw.
 */
export const runnerCallContext = (
  started: StartedTelemetry | NoTelemetry,
  load: Load | null = nodeLoad() ?? null,
  propagateTo: (call: ClientCallFacts) => boolean = noHost,
): CallContext | undefined => {
  if (started === "off" || started === "no otel-ts" || load === null) return undefined;
  try {
    return (load("@mark1russell7/service/otel") as OtelEntry).tracedCallContext?.({ propagateTo });
  } catch {
    return undefined;
  }
};
