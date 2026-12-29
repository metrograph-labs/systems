import { HOST_TOPOLOGIES, HOST_TOPOLOGY_NAMES, IPV6_FAULTS, LEASE_FAULTS, faultEdges, hostProblems, type NetworkFault, type Topology } from "@mark1russell7/harness";
import type { Meter, Span, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { labSpans, type LabWork } from "./lab-span.ts";

const effects = { reads: [], writes: [], idempotent: true };
const quantity = z.object({ value: z.number(), unit: z.string() });
const sibling = z.string().max(64);
/** The network faults that `Lab.fault` applies at a sibling. */
const NETWORK_FAULTS = ["blackhole", "rst", "reject", "mtu", "fin-ack", "silence"] as const satisfies readonly NetworkFault[];

/** The host faults, as `HostFault` states them. The options of a network fault pass with no check of their shape. */
const faultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("link-down") }),
  z.object({ kind: z.literal("address-conflict"), sibling }),
  z.object({ kind: z.literal("sibling"), sibling, fault: z.enum(NETWORK_FAULTS), options: z.looseObject({}).optional() }),
  z.object({ kind: z.literal("sibling-netem"), sibling, netem: z.string().max(256) }),
  z.object({ kind: z.literal("lease"), form: z.enum(LEASE_FAULTS) }),
  z.object({ kind: z.literal("ipv6"), form: z.enum(IPV6_FAULTS) }),
  z.object({ kind: z.literal("clock"), offset: quantity }),
]);

/** The parts of a topology that the check of the host faults reads. The other parts pass with no check of their shape. */
const topologySchema = z.looseObject({
  name: z.string().max(64),
  hops: z.array(z.looseObject({ name: z.string(), kind: z.enum(["router", "proxy"]) })).max(16),
  host: z
    .looseObject({
      siblings: z.array(z.looseObject({ name: sibling, side: z.enum(["client", "target"]) })).max(32).optional(),
      dhcp: z.object({ lease: quantity }).optional(),
      ipv6: z.literal(true).optional(),
      clock: z.literal(true).optional(),
    })
    .optional(),
  faults: z.array(z.object({ fault: faultSchema, start: quantity, end: quantity })).max(64).optional(),
});

/** These options tell where the telemetry of the procedures goes. The default is the registered provider. */
export interface HostLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the host faults of the harness (`HostFault`).
 *
 * - `lab.host.topology` gives the topology of a part of a host, with its faults as data.
 * - `lab.host.plan` gives the problems of a topology, and the starts and the ends of its faults in sequence.
 *
 * `lab.host.plans` counts the plans with `lab.host.held`. A plan with a problem has a span with the status of an error.
 * `lab.host.duration` holds the time of each handler with its procedure, and `error.type` for a handler that throws.
 */
export const hostProcedures = (options: HostLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const plans = meter.createCounter("lab.host.plans", { unit: "{plan}", description: "The topologies whose host faults got a check." });
  const duration = meter.createHistogram("lab.host.duration", {
    unit: "s",
    description: "The time of a call of a procedure of the host faults.",
    advice: { explicitBucketBoundaries: [0.0001, 0.0003, 0.001, 0.003, 0.01, 0.03, 0.1] },
  });
  const inSpan = labSpans(options.tracer ?? trace.getTracer("@systems/cells"), "lab.host", ["plan"], "a lab cannot play the host faults of the topology");
  /** This function does the work of a procedure in its span, and records its time inside the span. */
  const spanned = <Answer>(title: string, work: (span: Span) => LabWork<Answer, "plan">): Answer =>
    inSpan(title, (span) => {
      const started = performance.now();
      const record = (error: { readonly "error.type"?: string }): void => duration.record((performance.now() - started) / 1000, { "lab.host.procedure": title, ...error });
      try {
        const done = work(span);
        record({});
        return done;
      } catch (error) {
        record({ "error.type": error instanceof Error ? error.name : "_OTHER" });
        throw error;
      }
    });
  return [
    defineProcedure({
      path: ["lab", "host", "topology"],
      input: z.object({ part: z.enum(HOST_TOPOLOGY_NAMES) }),
      output: topologySchema,
      metadata: { description: "This procedure gives the topology that puts faults on one part of a host, with the start and the end of each fault.", effects },
      handler: async ({ part }) =>
        spanned("lab.host.topology", (span) => {
          span.setAttribute("lab.host.part", part);
          return { answer: structuredClone(HOST_TOPOLOGIES[part]) as unknown as z.output<typeof topologySchema>, counts: { plan: 0 } };
        }),
    }),
    defineProcedure({
      path: ["lab", "host", "plan"],
      input: z.object({ topology: topologySchema }),
      output: z.object({ problems: z.array(z.string()), edges: z.array(z.object({ at: z.number(), state: z.enum(["on", "off"]), fault: faultSchema })) }),
      metadata: { description: "This procedure gives each problem of the host faults of a topology, and their starts and ends in sequence. A topology with a problem has no sequence.", effects },
      handler: async ({ topology }) =>
        spanned("lab.host.plan", (span) => {
          const checked = topology as unknown as Topology;
          const problems = hostProblems(checked);
          span.setAttributes({ "lab.host.faults": topology.faults?.length ?? 0 });
          plans.add(1, { "lab.host.held": problems.length === 0 });
          const edges = problems.length > 0 ? [] : faultEdges(checked.faults ?? []);
          return { answer: { problems, edges: structuredClone(edges) as unknown as Array<{ at: number; state: "on" | "off"; fault: z.output<typeof faultSchema> }> }, counts: { plan: problems.length } };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the host faults, for a host or for a call in process. */
export const hostRegistry = (options: HostLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(hostProcedures(options));
  return registry;
};
