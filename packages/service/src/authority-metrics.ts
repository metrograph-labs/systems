// The telemetry of an arbiter: the records of `openAuthority` as instruments of OpenTelemetry, and a span for each
// append to the log of an arbiter. The entry `/otel` gives these functions, thus only that entry loads the API of OpenTelemetry.
// A lease id can have many values, thus it is an attribute of a span only, not of a metric.

import { type Attributes, type Meter, metrics, SpanKind, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import type { AuthorityLog, AuthorityRecord } from "./authority.ts";

/** This function takes the records of one or more arbiters. Give it to the option `record` of `openAuthority`. */
export interface AuthorityMetrics {
  readonly record: (record: AuthorityRecord) => void;
}

/**
 * This function makes the instruments of the arbiters on a meter. The default meter is the meter `@mark1russell7/service` of
 * the provider that the program registers. Before a registration, each instrument does nothing.
 *
 * - `authority.epochs` counts the new epochs, with `authority.kind` and `authority.reason` (start, restart, promote or elected).
 * - `authority.grants` counts the grants that the log keeps, with `authority.kind`.
 * - `authority.claims` counts the claims and the releases of a job that the log keeps, with `authority.kind` and `authority.action`.
 * - `authority.voters.changes` counts the changes of the voters that the log keeps, with `authority.kind`.
 * - `authority.refusals` counts the refusals, with `authority.kind`, `authority.action` and `error.type` (the kind of the refusal).
 * - `authority.box.changes` counts the changes of the state of a box, with `authority.kind` and `authority.box.state` (the new state).
 */
export const authorityMetrics = (meter: Meter = metrics.getMeter("@mark1russell7/service")): AuthorityMetrics => {
  const epochs = meter.createCounter("authority.epochs", { unit: "{epoch}", description: "The epochs that a process of an arbiter took." });
  const grants = meter.createCounter("authority.grants", { unit: "{grant}", description: "The grants that the log of an arbiter kept." });
  const claims = meter.createCounter("authority.claims", { unit: "{claim}", description: "The claims and the releases of a job that the log of an arbiter kept." });
  const voters = meter.createCounter("authority.voters.changes", { unit: "{change}", description: "The changes of the voters that the log of an arbiter kept." });
  const refusals = meter.createCounter("authority.refusals", { unit: "{refusal}", description: "The actions that an arbiter refused." });
  const changes = meter.createCounter("authority.box.changes", { unit: "{change}", description: "The changes of the state of a box: live, frozen or silent." });
  return {
    record: (record) => {
      const on: Attributes = { "authority.kind": record.arbiter };
      switch (record.kind) {
        case "epoch":
          epochs.add(1, { ...on, "authority.reason": record.reason });
          return;
        case "grant":
          grants.add(1, on);
          return;
        case "claim":
        case "release":
          claims.add(1, { ...on, "authority.action": record.kind });
          return;
        case "voters":
          voters.add(1, on);
          return;
        case "refused":
          refusals.add(1, { ...on, "authority.action": record.action, "error.type": record.refusal.kind });
          return;
        case "box":
          changes.add(1, { ...on, "authority.box.state": record.to });
          return;
      }
    },
  };
};

/** The options of `tracedAuthorityLog`. */
export interface TracedLogOptions {
  /** This tracer makes the spans. The default is the tracer `@mark1russell7/service` of the provider that the program registers. */
  readonly tracer?: Tracer | undefined;
  /** This value is `db.system.name` of each span, for example `sqlite`. Without it, the spans have no such attribute. */
  readonly system?: string | undefined;
  /** This value is `db.collection.name` of each span: the table of the log. The default is `authority`. */
  readonly collection?: string | undefined;
}

/**
 * This function wraps a log of an arbiter. Each append is a client span `append <collection>` in the active trace. The span
 * uses the names of the semantic conventions of a database. The span has the lease, the epoch, the type of the event and the result
 * of the append. A refusal of the log is a result, not an error. A thrown error sets the status of the span to error.
 */
export const tracedAuthorityLog = (log: AuthorityLog, options: TracedLogOptions = {}): AuthorityLog => {
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const collection = options.collection ?? "authority";
  return {
    append: (event, accept) =>
      tracer.startActiveSpan(
        `append ${collection}`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "db.operation.name": "append",
            "db.collection.name": collection,
            ...(options.system === undefined ? {} : { "db.system.name": options.system }),
            "authority.lease": event.lease,
            "authority.epoch": event.epoch,
            "authority.event": event.type,
          },
        },
        (span) => {
          try {
            const appended = log.append(event, accept);
            span.setAttribute("authority.outcome", appended.kind);
            if (appended.kind === "refused" && typeof appended.problem === "object" && appended.problem !== null && "kind" in appended.problem)
              span.setAttribute("authority.refusal", String(appended.problem.kind));
            return appended;
          } catch (error) {
            span.recordException(error instanceof Error ? error : String(error));
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.setAttribute("error.type", error instanceof Error ? error.name : "_OTHER");
            throw error;
          } finally {
            span.end();
          }
        },
      ),
    entries: (options) => log.entries(options),
    head: () => log.head(),
  };
};
