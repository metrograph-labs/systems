/**
 * The signals of the page "The service in a page": traces, metrics and logs, through `@mark1russell7/otel-ts`. The page sends them only
 * when the reader names a collector, and only to a collector on the computer of the reader or on the site itself.
 * The page gets this module with a dynamic import, thus a page with no collector does not load it.
 */
import { init } from "@mark1russell7/otel-ts/core";
import { metrics } from "@opentelemetry/api";

/** The name of the service in each signal. */
export const PAGE_SERVICE = "systems-page";

/** The signals of a page that operates. A close of the page stops them too. */
export interface PageSignals {
  shutdown(): Promise<void>;
}

/** This function starts the signals, and they go to the OTLP collector at `endpoint`. */
export const startSignals = (endpoint: string): PageSignals => {
  const telemetry = init({
    endpoint,
    serviceName: PAGE_SERVICE,
    // the client of the service makes a span for each call, thus a second span from `fetch` tells nothing new
    instrumentFetch: false,
    instrumentXhr: false,
    instrumentUserInteraction: false,
    // a counter of a page that closes gets no second export, thus each export has the change since the last one
    metricsTemporality: "delta",
    faro: false,
    sessionTracking: false,
  });
  // `init` registers the traces and the logs, and it registers no meter provider. The service reads the global one.
  metrics.setGlobalMeterProvider({ getMeter: (name) => telemetry.getMeter(name) });
  return {
    async shutdown() {
      await telemetry.shutdown();
      metrics.disable();
    },
  };
};
