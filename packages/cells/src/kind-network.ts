/**
 * This module opens the networks of the harness as pods of a kind cluster, and holds each case against the law of its
 * network. The same cases operate on containerlab in the harness (`fabric.yml`), thus a network has one code and one
 * law on the two tiers. The labs operate in CI only.
 */
import type { LinkFault, Network, NetworkAnswer, NetworkCaseRecord, NetworkControl, NetworkLab, NetworkLabOptions, NetworkService, RecordCode } from "@mark1russell7/harness";
import { DIAGNOSIS_NETWORK, DIAGNOSIS_SERVICES, FABRIC_TIER_TIMERS, NETWORK_DOMAIN, hostAddresses, networkAskArgv, networkCaseProblems, networkOfTopology, runNetworkCase, withHost } from "@mark1russell7/harness";
import { openKindNetwork } from "@mark1russell7/kind";
import type { Context, Meter, Tracer } from "@opentelemetry/api";
import { SpanStatusCode, context, metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, ServerError, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { codeHere } from "./commit.ts";
import { spanned, withCluster } from "./kind-tiers.ts";

/** A case of a network: one fault, and the answer of the target and of the reference to the client under it. */
export interface NetworkTierCase {
  readonly fault: LinkFault | NetworkControl;
  /** The answers that the client must get, in the order of the URLs: the target, then the reference. */
  readonly answers: readonly [boolean, boolean];
  /** The time in ms that the client asks again after an error. The routes of a fabric move in it. */
  readonly patienceMs: number;
}

/** A network with its programs and its cases. */
export interface NetworkTier {
  readonly name: string;
  readonly network: Network;
  readonly services: Readonly<Record<string, NetworkService>>;
  readonly cases: readonly NetworkTierCase[];
}

/** This network is the fabric of two leaves and two spines, with a second server behind the leaf of the target. That server is the sibling of the target. */
const FABRIC: Network = withHost(networkOfTopology({ name: "fabric", hops: [], fabric: FABRIC_TIER_TIMERS }), "leaf2", { name: "reference", kind: "host" }, "10.3.0.0/24");

/** These are the networks of a call: a line of routers with static routes, and a fabric with BGP and a sibling. */
export const NETWORK_TIERS: readonly NetworkTier[] = [
  {
    name: DIAGNOSIS_NETWORK.name,
    network: DIAGNOSIS_NETWORK,
    services: DIAGNOSIS_SERVICES,
    cases: [
      { fault: { kind: "none" }, answers: [true, true], patienceMs: 0 },
      { fault: { kind: "rst", link: "to-target", at: "r3" }, answers: [false, true], patienceMs: 0 },
      { fault: { kind: "mtu", bytes: 1300, link: "transit", at: "r3" }, answers: [true, true], patienceMs: 0 },
      { fault: { kind: "link-down", link: "transit", at: "r2" }, answers: [false, false], patienceMs: 0 },
    ],
  },
  {
    name: FABRIC.name,
    network: FABRIC,
    services: { target: "https", reference: "https" },
    cases: [{ fault: { kind: "blackhole", link: "leaf1-spine1", at: "leaf1" }, answers: [true, true], patienceMs: 30_000 }],
  },
];

/** This function gives the opener of a network to some work, and closes what the networks share after it. */
export type NetworkWorld = <T>(work: (open: (options: NetworkLabOptions) => Promise<NetworkLab>) => Promise<T>) => Promise<T>;

/** These functions make the cluster of the networks and open its labs. A test gives its own functions. */
export interface NetworkCluster {
  readonly create?: Parameters<typeof withCluster>[2];
  readonly open?: typeof openKindNetwork;
}

/** This function gives a world with a new kind cluster of one node. The world deletes the cluster after the work. */
export const kindNetworks = ({ create, open = openKindNetwork }: NetworkCluster = {}): NetworkWorld => (work) => withCluster("systems-networks", (cluster) => work((options) => open(cluster, options)), create);

/** These options tell where the networks open, and where the telemetry and the records go. */
export interface NetworkTierOptions {
  /** This function gives the opener. The default is `kindNetworks()`, which needs Docker and kind. */
  readonly world?: NetworkWorld;
  /** This function does one case. The default is `runNetworkCase` of the harness. */
  readonly run?: typeof runNetworkCase;
  /** The commit of the code. The default is the commit of this checkout. */
  readonly code?: RecordCode;
  readonly onRecord?: (record: NetworkCaseRecord) => void;
  readonly log?: (line: string) => void;
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

const caseSchema = z.object({
  network: z.string(),
  /** This text is the kind of the fault, with its link and its node. */
  fault: z.string(),
  problems: z.array(z.string()),
  answers: z.array(z.boolean()),
  restoredMs: z.number().nonnegative(),
});
/** This record is the result of one case. A case with no problem has the reach of the law and the answers of its row. */
export type NetworkTierResult = z.infer<typeof caseSchema>;

const faultText = (fault: LinkFault | NetworkControl): string => (fault.kind === "none" ? "none" : `${fault.kind} of ${fault.link} at ${fault.at}`);

/** This function gives the answers of a record of the client, or null when the client printed no list. */
const answersOf = (record: NetworkCaseRecord): boolean[] | null => {
  try {
    return (JSON.parse(record.command.stdout) as NetworkAnswer[]).map((answer) => answer.ok);
  } catch {
    return null;
  }
};

/**
 * This function gives the procedures of the networks on pods.
 *
 * - `lab.network.cases` opens each network of `NETWORK_TIERS`, or one of them, and does its cases. Each result has the
 *   problems of the record against the law of the network (`networkCaseProblems`), and the answers that the client got.
 *
 * The span `lab.network.cases` has a span `lab.network.case` for each case. A case with a problem gives the two spans the status
 * of an error. `lab.network.results` counts the cases, and `lab.network.duration` holds the time of a case. The two have the network, the
 * kind of the fault and if the case agrees with the law.
 */
export const networkProcedures = (options: NetworkTierOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const world = options.world ?? kindNetworks();
  const run = options.run ?? runNetworkCase;
  const log = options.log ?? (() => undefined);
  const resultCount = meter.createCounter("lab.network.results", { unit: "{case}", description: "The cases of a network on pods." });
  const duration = meter.createHistogram("lab.network.duration", {
    unit: "s",
    description: "The time of a case of a network on pods, with the time until the network is whole again.",
    advice: { explicitBucketBoundaries: [1, 2, 5, 10, 20, 30, 60, 120] },
  });
  const resultOf = (tier: NetworkTier, one: NetworkTierCase, lab: NetworkLab, parent: Context): Promise<NetworkTierResult> => {
    const fault = faultText(one.fault);
    return spanned(tracer, "lab.network.case", { "lab.network.name": tier.name, "lab.network.fault": fault }, parent, async (span) => {
      const started = performance.now();
      // a network with a resolver has names, and the client then needs an answer of the resolver too
      const hosts = Object.values(tier.services).includes("dns") ? Object.fromEntries(Object.keys(hostAddresses(tier.network)).map((name) => [name, `${name}.${NETWORK_DOMAIN}`])) : hostAddresses(tier.network);
      const urls = ["target", "reference"].map((name) => `https://${hosts[name]!}/bytes/200000`);
      const record = await run(lab, { fault: one.fault, command: { node: "client", argv: networkAskArgv(one.patienceMs, ...urls), limitMs: 60_000 } });
      options.onRecord?.(record);
      const answers = answersOf(record);
      const problems = [
        ...networkCaseProblems(record),
        ...(JSON.stringify(answers) === JSON.stringify(one.answers) ? [] : [`the client got ${answers === null ? `no list of answers: ${record.command.stderr}` : `the answers ${answers.join(", ")}`}, not ${one.answers.join(", ")}`]),
      ].map((problem) => `${tier.name}, ${fault}: ${problem}`);
      const outcome = { "lab.network.name": tier.name, "lab.network.fault.kind": one.fault.kind, "lab.network.agree": problems.length === 0 };
      span.setAttributes(outcome);
      if (problems.length > 0) span.setStatus({ code: SpanStatusCode.ERROR, message: problems[0]! });
      resultCount.add(1, outcome);
      duration.record((performance.now() - started) / 1000, outcome);
      log(`${tier.name}, ${fault}: ${problems.length === 0 ? "agrees with the law" : problems.join("; ")}, whole again after ${record.restoredMs} ms`);
      return { network: tier.name, fault, problems, answers: answers ?? [], restoredMs: record.restoredMs };
    });
  };
  return [
    defineProcedure({
      path: ["lab", "network", "cases"],
      input: z.object({ network: z.string().min(1).max(100).optional() }),
      output: z.object({ agree: z.boolean(), cases: z.array(caseSchema) }),
      metadata: {
        description: "This procedure opens networks of routers and hosts as pods of a kind cluster, applies faults to their links, and tells if each case has the reach of the law.",
        effects: { reads: [], writes: ["docker"], idempotent: false },
      },
      handler: async (input) => {
        const tiers = NETWORK_TIERS.filter((tier) => input.network === undefined || tier.name === input.network);
        if (tiers.length === 0) throw new ServerError(`no network has the name ${JSON.stringify(input.network)}`, "NOT_FOUND", false);
        const code = options.code ?? codeHere();
        if (code === undefined) throw new ServerError("a record of a case needs the commit of its code, and this folder has no commit", "FAILED_PRECONDITION", false);
        return spanned(tracer, "lab.network.cases", { "lab.network.names": tiers.map((tier) => tier.name) }, context.active(), (span) =>
          world(async (open) => {
            const parent = trace.setSpan(context.active(), span);
            const cases: NetworkTierResult[] = [];
            for (const tier of tiers) {
              const lab = await open({ network: tier.network, services: tier.services, code });
              try {
                for (const one of tier.cases) cases.push(await resultOf(tier, one, lab, parent));
              } finally {
                await lab.close();
              }
            }
            const agree = cases.every((each) => each.problems.length === 0);
            span.setAttribute("lab.network.agree", agree);
            if (!agree) span.setStatus({ code: SpanStatusCode.ERROR, message: "a network does not agree with its law" });
            return { agree, cases };
          }),
        );
      },
    }),
  ];
};

/** This function gives a registry with the procedures of the networks on pods, for a host or for a call in process. */
export const networkRegistry = (options: NetworkTierOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(networkProcedures(options));
  return registry;
};
