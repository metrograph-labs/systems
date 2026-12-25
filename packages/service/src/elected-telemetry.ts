// The telemetry of an elected arbiter: the records of a voter and of an owner of claims as instruments, and a span for each
// action. The entry `/otel` gives these functions, thus only that entry loads the API of OpenTelemetry. A process, a job and
// an owner can have many values, thus each is an attribute of a span only.

import { type Attributes, type Meter, metrics, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import type { AuthorityResult } from "./authority.ts";
import type { HolderRecord } from "./claim-holder.ts";
import type { Elected } from "./elected.ts";
import type { VoterRecord } from "./voter.ts";

/** The bounds of the histogram of a decision, in seconds: from a round trip in one rack to the longest wait. */
export const DECISION_BOUNDS: readonly number[] = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5];

/** These functions take the records of the voters and of the owners of a process. */
export interface ElectedMetrics {
  /** Give this function to the option `recordVoter` of `openElected`, or to the option `record` of `openVoter`. */
  readonly recordVoter: (record: VoterRecord) => void;
  /** Give this function to the option `record` of `claimHolder`. */
  readonly recordHolder: (record: HolderRecord) => void;
}

/**
 * This function makes the instruments of the voters and of the owners on a meter. The default meter is the meter
 * `@mark1russell7/service` of the provider that the program registers.
 *
 * - `authority.voter.changes` counts the changes of the role, with `authority.voter.role` (the new role). The role `leader` counts the elections.
 * - `authority.voter.decision.duration` is the time from a proposal to its end, with `authority.outcome` (kept, lost or open).
 * - `authority.voter.dropped` counts the messages of another group, of another seed or of a stranger, with `error.type`. The
 *   value `snapshot` is a voter whose disk takes no snapshot.
 * - `authority.voter.compactions` counts the compactions of the log, with `authority.outcome` (ok or failed).
 * - `authority.voter.snapshots` counts the snapshots between two voters, with `authority.snapshot.way` (sent or installed).
 * - `authority.voter.snapshot.entries` is the count of the events in the last snapshot of this process. It grows with the jobs that have an owner.
 * - `authority.voter.count` is the count of the voters after the last change that this process knows. Before a change, it has no value.
 * - `authority.holder.renewals` counts the renewals of an owner, with `authority.outcome` (ok or failed).
 * - `authority.holder.stops` counts the jobs that an owner stopped, with `error.type` (silence or lost).
 */
export const electedMetrics = (meter: Meter = metrics.getMeter("@mark1russell7/service")): ElectedMetrics => {
  const changes = meter.createCounter("authority.voter.changes", { unit: "{change}", description: "The changes of the role of a voter." });
  const decisions = meter.createHistogram("authority.voter.decision.duration", {
    unit: "s",
    description: "The time from a proposal of the leader to its end.",
    advice: { explicitBucketBoundaries: [...DECISION_BOUNDS] },
  });
  const dropped = meter.createCounter("authority.voter.dropped", { unit: "{message}", description: "The messages that a voter did not accept." });
  const voters = meter.createGauge("authority.voter.count", { unit: "{voter}", description: "The voters of a group after the last change of them." });
  const compactions = meter.createCounter("authority.voter.compactions", { unit: "{compaction}", description: "The compactions of the log of a voter." });
  const snapshots = meter.createCounter("authority.voter.snapshots", { unit: "{snapshot}", description: "The snapshots that a leader sent and that a voter installed." });
  const entries = meter.createGauge("authority.voter.snapshot.entries", { unit: "{event}", description: "The events in the last snapshot of a voter." });
  const renewals = meter.createCounter("authority.holder.renewals", { unit: "{renewal}", description: "The renewals of the claims of an owner." });
  const stops = meter.createCounter("authority.holder.stops", { unit: "{job}", description: "The jobs that an owner stopped, because it had no claim." });
  return {
    recordVoter: (record) => {
      if (record.kind === "role") changes.add(1, { "authority.voter.role": record.to });
      else if (record.kind === "settled") decisions.record(record.ms / 1_000, { "authority.outcome": record.outcome });
      else if (record.kind === "voters") voters.record(record.voters.length);
      else if (record.kind === "compacted") {
        compactions.add(1, { "authority.outcome": record.ok ? "ok" : "failed" });
        if (record.ok) entries.record(record.entries);
      } else if (record.kind === "snapshot") snapshots.add(1, { "authority.snapshot.way": record.way });
      else dropped.add(1, { "error.type": record.why });
    },
    recordHolder: (record) => {
      if (record.kind === "renewal") renewals.add(1, { "authority.outcome": record.ok ? "ok" : "failed" });
      else stops.add(1, { "error.type": record.reason });
    },
  };
};

/**
 * This function wraps a process of an elected arbiter. Each action is a span `authority <action>` in the active trace, with the
 * lease, the process, the epoch and the outcome. A refusal is an answer, not an error. The refusal `open` sets the status of
 * an error, because the caller does not know if its event counts.
 */
export const tracedElected = (elected: Elected, options: { readonly tracer?: Tracer | undefined } = {}): Elected => {
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const spanned = <T>(action: string, attributes: Attributes, run: () => Promise<T>, tell: (answer: T) => { readonly outcome: string; readonly epoch?: number | undefined }): Promise<T> =>
    tracer.startActiveSpan(`authority ${action}`, { attributes: { "authority.lease": elected.lease, "authority.process": elected.process, "authority.action": action, ...attributes } }, async (span) => {
      try {
        const answer = await run();
        const { outcome, epoch } = tell(answer);
        span.setAttribute("authority.outcome", outcome);
        if (epoch !== undefined) span.setAttribute("authority.epoch", epoch);
        if (outcome === "open") span.setStatus({ code: SpanStatusCode.ERROR, message: "no majority told in time if the event counts" });
        return answer;
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  const ofResult = (result: AuthorityResult<object>) => (result.ok ? { outcome: "kept", epoch: result.epoch } : { outcome: result.refusal.kind });
  return {
    ...elected,
    grant: (split, child, size) => spanned("grant", { "authority.split": split, "authority.child": child }, () => elected.grant(split, child, size), ofResult),
    claim: (job, owner) => spanned("claim", { "authority.job": job, "authority.owner": owner }, () => elected.claim(job, owner), ofResult),
    release: (job, owner, seq) => spanned("release", { "authority.job": job, "authority.owner": owner }, () => elected.release(job, owner, seq), ofResult),
    renew: (owner) => spanned("renew", { "authority.owner": owner }, () => elected.renew(owner), (jobs) => ({ outcome: jobs === undefined ? "no-epoch" : "kept", epoch: elected.epoch() })),
    changeVoters: (voters) => spanned("change-voters", { "authority.voters": [...voters] }, () => elected.changeVoters(voters), ofResult),
    takeBack: (owner) => spanned("take-back", { "authority.owner": owner }, () => elected.takeBack(owner), ofResult),
  };
};
