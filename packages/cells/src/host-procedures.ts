import {
  HOST_CLIENT,
  HOST_TOPOLOGIES,
  HOST_TOPOLOGY_NAMES,
  IPV6_FAULTS,
  LEASE_FAULTS,
  NETWORK_FAULTS,
  faultEdges,
  hostProblems,
  openLab,
  playFaults,
  type HostActs,
  type HostFault,
  type OpenLab,
  type Probe,
  type Target,
  type Topology,
} from "@mark1russell7/harness";
import type { Meter, Span, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { asyncLabSpans, labSpans, type LabWork } from "./lab-span.ts";

const effects = { reads: [], writes: [], idempotent: true };
const quantity = z.object({ value: z.number(), unit: z.string() });
const sibling = z.string().max(64);

/** The host faults, as `HostFault` states them. The options of a network fault pass with no check of their shape. */
const faultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("link-down") }),
  z.object({ kind: z.literal("address-conflict"), sibling }),
  z.object({ kind: z.literal("sibling"), sibling, fault: z.enum(NETWORK_FAULTS), options: z.looseObject({}).optional() }),
  z.object({ kind: z.literal("sibling-netem"), sibling, netem: z.string().max(256) }),
  z.object({ kind: z.literal("lease"), form: z.enum(LEASE_FAULTS) }),
  z.object({ kind: z.literal("ipv6"), form: z.enum(IPV6_FAULTS) }),
  z.object({ kind: z.literal("clock"), offset: quantity }),
  z.object({
    kind: z.literal("radio"),
    fault: z.discriminatedUnion("form", [z.object({ form: z.literal("weak"), signal: z.number() }), z.object({ form: z.literal("busy"), use: z.number() }), z.object({ form: z.literal("refused") })]),
  }),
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
      radio: z.object({ ssid: z.string().max(32), passphrase: z.string().max(63), signal: z.number() }).optional(),
    })
    .optional(),
  faults: z.array(z.object({ fault: faultSchema, start: quantity, end: quantity })).max(64).optional(),
});

/** The target of a play: a server from an image. */
const targetSchema = z.object({
  image: z.string().max(512),
  port: z.number().int().min(1).max(65_535),
  ready: z.string().max(512),
  command: z.array(z.string()).max(64).optional(),
  files: z.record(z.string(), z.string()).optional(),
});
const edgeSchema = z.object({ at: z.number(), state: z.enum(["on", "off"]), fault: faultSchema });
type EdgeData = z.output<typeof edgeSchema>;
const playedSchema = edgeSchema.extend({ t0: z.number(), t1: z.number(), output: z.string() });

/** These options tell where the telemetry of the procedures goes, and what opens the lab of a play. The defaults are the registered providers and Docker. */
export interface HostLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
  readonly open?: OpenLab;
}

/** This function starts a tool in the client, and gives its text for each exit code: a tool that fails is also a reading. */
const readTool = (probe: Probe, argv: readonly string[]): Promise<string> => probe.exec(["sh", "-c", '"$@" 2>&1; true', "sh", ...argv]);

/**
 * This function gives the procedures of the host faults of the harness (`HostFault`).
 *
 * - `lab.host.topology` gives the topology of a part of a host, with its faults as data.
 * - `lab.host.plan` gives the problems of a topology, and the starts and the ends of its faults in sequence.
 * - `lab.host.play` opens a lab with a topology and plays its faults. It starts a tool in the client before the
 *   faults and after each act, and gives each text.
 *
 * `lab.host.plans` counts the plans with `lab.host.held`. A plan with a problem has a span with the status of an error.
 * `lab.host.acts` counts the acts of a play with their fault and their state. Each act has a span `lab.host.act`.
 * `lab.host.duration` holds the time of each handler with its procedure, and `error.type` for a handler that throws.
 */
export const hostProcedures = (options: HostLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const plans = meter.createCounter("lab.host.plans", { unit: "{plan}", description: "The topologies whose host faults got a check." });
  const duration = meter.createHistogram("lab.host.duration", {
    unit: "s",
    description: "The time of a call of a procedure of the host faults.",
    advice: { explicitBucketBoundaries: [0.0001, 0.001, 0.01, 0.1, 1, 10, 30, 100, 300] },
  });
  const acts = meter.createCounter("lab.host.acts", { unit: "{act}", description: "The starts and the ends of the host faults that a play applied." });
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const broken = "a lab cannot play the host faults of the topology";
  const inSpan = labSpans(tracer, "lab.host", ["plan"], broken);
  const inAsyncSpan = asyncLabSpans(tracer, "lab.host", ["plan"], broken);
  /** This function gives the function that records the time of a procedure and the type of its error. The time starts at this call. */
  const timer = (title: string) => {
    const started = performance.now();
    return (error: { readonly "error.type"?: string }): void => duration.record((performance.now() - started) / 1000, { "lab.host.procedure": title, ...error });
  };
  /** This function puts each act of a lab in a span with its fault and its state, and counts it. */
  const observed = (lab: HostActs): HostActs => {
    const act = (state: "on" | "off", fault: HostFault) =>
      inAsyncSpan("lab.host.act", async (span) => {
        span.setAttributes({ "lab.host.fault": fault.kind, "lab.host.state": state });
        const stamp = await (state === "on" ? lab.applyFault(fault) : lab.liftFault(fault));
        acts.add(1, { "lab.host.fault": fault.kind, "lab.host.state": state });
        return { answer: stamp, counts: { plan: 0 } };
      });
    return { applyFault: (fault) => act("on", fault), liftFault: (fault) => act("off", fault) };
  };
  /** This function does the work of a procedure in its span, and records its time inside the span. */
  const spanned = <Answer>(title: string, work: (span: Span) => LabWork<Answer, "plan">): Answer =>
    inSpan(title, (span) => {
      const record = timer(title);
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
      output: z.object({ problems: z.array(z.string()), edges: z.array(edgeSchema) }),
      metadata: { description: "This procedure gives each problem of the host faults of a topology, and their starts and ends in sequence. A topology with a problem has no sequence.", effects },
      handler: async ({ topology }) =>
        spanned("lab.host.plan", (span) => {
          const checked = topology as unknown as Topology;
          const problems = hostProblems(checked);
          span.setAttributes({ "lab.host.faults": topology.faults?.length ?? 0 });
          plans.add(1, { "lab.host.held": problems.length === 0 });
          const edges = problems.length > 0 ? [] : faultEdges(checked.faults ?? []);
          return { answer: { problems, edges: structuredClone(edges) as unknown as EdgeData[] }, counts: { plan: problems.length } };
        }),
    }),
    defineProcedure({
      path: ["lab", "host", "play"],
      input: z.object({ part: z.enum(HOST_TOPOLOGY_NAMES), target: targetSchema, read: z.array(z.string().max(1024)).min(1).max(32) }),
      output: z.object({ before: z.string(), played: z.array(playedSchema) }),
      metadata: {
        description: "This procedure opens a lab on Docker, plays the faults of one part of a host, and gives the text of a tool in the client before the faults and after each act.",
        effects: { reads: [], writes: ["docker"], idempotent: false },
      },
      handler: async ({ part, target, read }) =>
        inAsyncSpan("lab.host.play", async (span) => {
          span.setAttribute("lab.host.part", part);
          const record = timer("lab.host.play");
          try {
            const topology = HOST_TOPOLOGIES[part];
            const lab = await (options.open ?? openLab)(target as Target, HOST_CLIENT, topology, [], { prober: false });
            const played: Array<z.output<typeof playedSchema>> = [];
            let before: string;
            try {
              const probe = await lab.probe([]);
              before = await readTool(probe, read);
              await playFaults(observed(lab), topology.faults ?? [], async (edge) => {
                played.push({ ...(structuredClone(edge) as unknown as EdgeData & { t0: number; t1: number }), output: await readTool(probe, read) });
              });
            } finally {
              await lab.close();
            }
            // a close that throws is an error of the play, thus the duration comes after it
            record({});
            return { answer: { before, played }, counts: { plan: 0 } };
          } catch (error) {
            record({ "error.type": error instanceof Error ? error.name : "_OTHER" });
            throw error;
          }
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
