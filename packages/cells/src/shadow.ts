/**
 * The agreement test of Shadow (SYS-89). Shadow operates the programs of Linux on its own kernel and
 * its own TCP. This module compares one etcd and one client on Shadow and on the kernel of a runner.
 * Its answer is the set of claims that Shadow can make.
 *
 * The subject is the end of a lease of etcd with no client that renews it. Its time comes from two
 * timers of the application: the TTL, and the expiry loop of 500 ms. `bandOf` of the lease cells
 * (SYS-73) gives the law, and no term of it comes from a kernel.
 */
import { bootstrapTwo, median } from "@mark1russell7/rigor-statistics";
import { type Meter, SpanStatusCode, type Tracer, metrics, trace } from "@opentelemetry/api";
import { defineProcedure } from "@procedures/client";
import { z } from "zod";
import { LOOP, SLACK, bandOf, grantedOf } from "./etcd-lease.ts";

/** This number is the TTL that the client asks for, in s. It is below the floor, thus the floor is a term. */
export const ASKED = 1;

/** This count is the leases of each arm. */
export const LEASES = 60;

/** This time is the longest gap between two reads of the client: a sleep of 10 ms and one request. It is in ms. */
const READ = 30;

/**
 * This margin is the largest difference of the two medians that is an agreement, in ms. It is half of
 * the expiry loop. The start of a lease in the loop moves an end by up to the whole loop.
 */
export const MARGIN = LOOP / 2;

/** This record is one lease of an arm. Each time is in ms on the clock of the arm. */
export interface LeaseEnd {
  readonly ttl: number;
  readonly request: number;
  readonly end: number;
}

/** This record is the lines of the three arms. The two arms of Shadow have the same seed. */
export interface ShadowArms {
  readonly linux: string;
  readonly shadow: string;
  readonly again: string;
}

const leaseSchema = z.object({ ev: z.literal("lease"), i: z.number().int(), ttl: z.number(), request: z.number(), end: z.number() });

/** This function gives the leases of an arm. It throws for an arm that did not do each lease: a short arm agrees with nothing. */
export const leasesOf = (lines: string, count: number = LEASES): readonly LeaseEnd[] => {
  const events = lines.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { readonly ev?: unknown });
  const leases = events.filter((event) => event.ev === "lease").map((event) => leaseSchema.parse(event));
  if (leases.length !== count || !events.some((event) => event.ev === "done")) throw new RangeError(`the arm has ${leases.length} leases, wanted ${count} and the line done`);
  return leases.map(({ ttl, request, end }) => ({ ttl, request, end }));
};

/** This record is one claim on Shadow, with the numbers that it stands on. */
export interface ShadowClaim {
  readonly claim: "law" | "timers" | "replay";
  readonly holds: boolean;
  readonly why: string;
}

/** This record is the answer of the agreement test. */
export interface ShadowAgreement {
  readonly claims: readonly ShadowClaim[];
  /** These numbers are the median times of a grant, in ms. They have no claim: Shadow has no cost of a CPU or a disk. */
  readonly request: { readonly linux: number; readonly shadow: number };
}

/**
 * This function compares the arms. It judges three claims:
 *
 * - `law`: each lease of each arm has the TTL of the floor, and ends in the band of the law.
 * - `timers`: the 95 % interval of the difference of the two median ends is in `MARGIN`.
 * - `replay`: the two arms of Shadow with one seed are the same, byte for byte.
 */
export const shadowAgreement = (arms: ShadowArms, count: number = LEASES): ShadowAgreement => {
  const [linux, shadow] = [leasesOf(arms.linux, count), leasesOf(arms.shadow, count)];
  leasesOf(arms.again, count);
  const band = bandOf({ kind: "bare", ttl: ASKED, restart: null });
  const outside = (leases: readonly LeaseEnd[]): number =>
    leases.filter(({ ttl, end }) => ttl !== grantedOf(ASKED) || end < band.low || end > band.high + READ).length;
  const breaks = { linux: outside(linux), shadow: outside(shadow) };
  const ends = (leases: readonly LeaseEnd[]) => leases.map((lease) => lease.end);
  const apart = bootstrapTwo(ends(shadow), ends(linux), (a, b) => median(a) - median(b), { seed: "shadow-agreement" });
  const [low, high] = [apart.low, apart.high];
  const requests = (leases: readonly LeaseEnd[]) => median(leases.map((lease) => lease.request));
  return {
    claims: [
      {
        claim: "law",
        holds: breaks.linux + breaks.shadow === 0,
        why: `${breaks.linux} of ${count} leases on Linux and ${breaks.shadow} of ${count} on Shadow are outside a TTL of ${grantedOf(ASKED)} s or the band of ${band.low} to ${band.high + READ} ms`,
      },
      {
        claim: "timers",
        holds: low >= -MARGIN && high <= MARGIN,
        why: `the median end on Shadow is ${low.toFixed(1)} to ${high.toFixed(1)} ms after the one on Linux, with a margin of ${MARGIN} ms`,
      },
      { claim: "replay", holds: arms.shadow === arms.again, why: `two runs on Shadow with one seed are ${arms.shadow === arms.again ? "the same" : "different"}` },
    ],
    request: { linux: requests(linux), shadow: requests(shadow) },
  };
};

/** These options tell where the telemetry goes. The default is the registered provider. */
export interface ShadowTelemetryOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedure `lab.shadow.agree`: the lines of the three arms in, and the claims out.
 * `lab.shadow.claims` counts each claim with `lab.shadow.claim` and `lab.shadow.holds`. A claim that does not hold gives
 * the span the status of an error.
 */
export const shadowProcedures = (options: ShadowTelemetryOptions = {}) => {
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const claims = (options.meter ?? metrics.getMeter("@systems/cells")).createCounter("lab.shadow.claims", { unit: "{claim}", description: "The claims on Shadow that the agreement test judged." });
  return [
    defineProcedure({
      path: ["lab", "shadow", "agree"],
      input: z.object({ linux: z.string(), shadow: z.string(), again: z.string() }),
      output: z.object({
        claims: z.array(z.object({ claim: z.enum(["law", "timers", "replay"]), holds: z.boolean(), why: z.string() })),
        request: z.object({ linux: z.number(), shadow: z.number() }),
      }),
      metadata: { description: "This procedure compares the leases of etcd on Shadow and on Linux, and gives the claims that hold.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async (input) =>
        tracer.startActiveSpan("lab.shadow.agree", (span) => {
          try {
            const answer = shadowAgreement(input);
            for (const { claim, holds } of answer.claims) {
              span.setAttribute(`lab.shadow.holds.${claim}`, holds);
              claims.add(1, { "lab.shadow.claim": claim, "lab.shadow.holds": holds });
            }
            if (answer.claims.some((each) => !each.holds)) span.setStatus({ code: SpanStatusCode.ERROR, message: "a claim on Shadow does not hold" });
            return { claims: [...answer.claims], request: answer.request };
          } catch (error) {
            span.recordException(error instanceof Error ? error : String(error));
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw error;
          } finally {
            span.end();
          }
        }),
    }),
  ];
};

/** This time is the largest end that the band permits, in ms. The text of the roadmap has the same number. */
export const LAST_END = grantedOf(ASKED) * 1_000 + LOOP + SLACK + READ;
