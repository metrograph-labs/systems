import type { Span, Tracer } from "@opentelemetry/api";
import { SpanStatusCode } from "@opentelemetry/api";

/** This record is the result of work in a lab: the answer, and the count of the breaks of each check. */
export interface LabWork<Answer, Check extends string> {
  readonly answer: Answer;
  readonly counts: Readonly<Record<Check, number>>;
}

/** This function puts the counts of the work on its span, and gives the answer. */
const settle = <Answer, Check extends string>(span: Span, lab: string, checks: readonly Check[], message: string, { answer, counts }: LabWork<Answer, Check>): Answer => {
  for (const check of checks) span.setAttribute(`${lab}.broken.${check}`, counts[check]);
  if (checks.some((check) => counts[check] > 0)) span.setStatus({ code: SpanStatusCode.ERROR, message });
  return answer;
};

/** This function puts an error of the work on its span, and throws it again. */
const fail = (span: Span, error: unknown): never => {
  span.recordException(error instanceof Error ? error : String(error));
  span.setStatus({ code: SpanStatusCode.ERROR });
  throw error;
};

/**
 * This function gives a function that does the work of a lab in a span. The span has the count of each check in
 * `<lab>.broken.<check>`. One or more breaks give it the status of an error, with `message`.
 */
export const labSpans =
  <Check extends string>(tracer: Tracer, lab: string, checks: readonly Check[], message: string) =>
  <Answer>(title: string, work: (span: Span) => LabWork<Answer, Check>): Answer =>
    tracer.startActiveSpan(title, (span) => {
      try {
        return settle(span, lab, checks, message, work(span));
      } catch (error) {
        return fail(span, error);
      } finally {
        span.end();
      }
    });

/** This function is `labSpans` for work that gives a promise. The span ends when the work ends. */
export const asyncLabSpans =
  <Check extends string>(tracer: Tracer, lab: string, checks: readonly Check[], message: string) =>
  <Answer>(title: string, work: (span: Span) => Promise<LabWork<Answer, Check>>): Promise<Answer> =>
    tracer.startActiveSpan(title, async (span) => {
      try {
        return settle(span, lab, checks, message, await work(span));
      } catch (error) {
        return fail(span, error);
      } finally {
        span.end();
      }
    });

/** This function counts the findings of each check. */
export const countsOf = <Check extends string>(checks: readonly Check[], findings: readonly { readonly check: Check }[]): Readonly<Record<Check, number>> =>
  Object.fromEntries(checks.map((check) => [check, findings.filter((finding) => finding.check === check).length])) as Record<Check, number>;
