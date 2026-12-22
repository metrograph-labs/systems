import type { Span, Tracer } from "@opentelemetry/api";
import { SpanStatusCode } from "@opentelemetry/api";

/** This record is the result of work in a lab: the answer, and the count of the breaks of each check. */
export interface LabWork<Answer, Check extends string> {
  readonly answer: Answer;
  readonly counts: Readonly<Record<Check, number>>;
}

/**
 * This function gives a function that does the work of a lab in a span. The span has the count of each check in
 * `<lab>.broken.<check>`. One or more breaks give it the status of an error, with `message`.
 */
export const labSpans =
  <Check extends string>(tracer: Tracer, lab: string, checks: readonly Check[], message: string) =>
  <Answer>(title: string, work: (span: Span) => LabWork<Answer, Check>): Answer =>
    tracer.startActiveSpan(title, (span) => {
      try {
        const { answer, counts } = work(span);
        for (const check of checks) span.setAttribute(`${lab}.broken.${check}`, counts[check]);
        if (checks.some((check) => counts[check] > 0)) span.setStatus({ code: SpanStatusCode.ERROR, message });
        return answer;
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });

/** This function counts the findings of each check. */
export const countsOf = <Check extends string>(checks: readonly Check[], findings: readonly { readonly check: Check }[]): Readonly<Record<Check, number>> =>
  Object.fromEntries(checks.map((check) => [check, findings.filter((finding) => finding.check === check).length])) as Record<Check, number>;
