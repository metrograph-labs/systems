import type { NetworkCase, NetworkCaseRecord, NetworkLab } from "@mark1russell7/harness";
import { linkFaultProblems, networkReach } from "@mark1russell7/harness";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { kindNetworkProblems, type Cluster } from "@mark1russell7/kind";
import { NETWORK_TIERS, kindNetworks, networkRegistry } from "./kind-network.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

const CODE = { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false };
const caseOf = (fault: unknown) => NETWORK_TIERS.flatMap((tier) => tier.cases).find((each) => JSON.stringify(each.fault) === JSON.stringify(fault))!;

/** This function gives the procedures on a false world, where each case has the reach of the law and the answers of its row. A change makes one record differ. */
const lab = (change: (record: NetworkCaseRecord) => NetworkCaseRecord = (record) => record) => {
  const capture = captureTelemetry();
  captures.push(capture);
  const seen: string[] = [];
  const urls: string[][] = [];
  const registry = networkRegistry({
    meter: capture.meterProvider.getMeter("test"),
    tracer: capture.tracerProvider.getTracer("test"),
    code: CODE,
    world: async (work) => {
      try {
        return await work(async ({ network }) => {
          seen.push(`open ${network.name}`);
          return { network, close: async () => void seen.push(`close ${network.name}`) } as unknown as NetworkLab;
        });
      } finally {
        seen.push("deleted");
      }
    },
    run: async ({ network }, { fault, command }: NetworkCase) => {
      urls.push(command.argv.slice(-2) as string[]);
      const law = networkReach(network, fault, { moved: true });
      const stdout = JSON.stringify(caseOf(fault).answers.map((ok) => ({ ok, ms: 1, asks: 1 })));
      return change({ fault, code: CODE, image: { tag: "x" }, idle: null, expected: law, measured: law, restoredMs: 5, command: { node: "client", argv: [], stdout, stderr: "", code: 0 } } as unknown as NetworkCaseRecord);
    },
    onRecord: ({ fault }) => seen.push(fault.kind),
  });
  const cases = async (input: unknown = {}) => (await outputValue(await invokePath(["lab", "network", "cases"], input, { registry }))) as { agree: boolean; cases: { fault: string; problems: string[]; answers: boolean[] }[] };
  return { capture, seen, urls, cases };
};
/** The false image has no pin, thus each record has that problem and no other. */
const others = (problems: readonly string[]): string[] => problems.filter((problem) => !problem.includes("the image of the harness"));

describe("the networks on pods", () => {
  it("are networks that a cluster can open, and each fault is a fault of its network", () => {
    expect(NETWORK_TIERS.map((tier) => tier.name)).toEqual(["diagnosis", "fabric"]);
    for (const tier of NETWORK_TIERS) {
      expect(kindNetworkProblems(tier.network, tier.services)).toEqual([]);
      for (const one of tier.cases) expect(linkFaultProblems(tier.network, one.fault)).toEqual([]);
    }
  });

  it("have the answers of the law: a host that does not reach the client gives none", () => {
    for (const { network, cases } of NETWORK_TIERS)
      for (const { fault, answers } of cases) {
        // an echo is not TCP, thus the law of the reach does not hold a reset
        if (fault.kind === "rst") continue;
        const reach = networkReach(network, fault, { moved: true })["client"]!;
        expect(answers).toEqual([reach.includes("target"), reach.includes("reference")]);
      }
  });

  it("open one after the other, with each case in a span of its own, and close", async () => {
    const { capture, seen, urls, cases } = lab();
    const answer = await cases();
    expect(answer.cases.map((each) => each.fault)).toEqual(["none", "rst of to-target at r3", "mtu of transit at r3", "link-down of transit at r2", "blackhole of leaf1-spine1 at leaf1"]);
    expect(answer.cases.flatMap((each) => others(each.problems))).toEqual([]);
    expect(seen).toEqual(["open diagnosis", "none", "rst", "mtu", "link-down", "close diagnosis", "open fabric", "blackhole", "close fabric", "deleted"]);
    // a network with a resolver has names, and a network with none has addresses
    expect(urls[0]).toEqual(["https://target.test/bytes/200000", "https://reference.test/bytes/200000"]);
    expect(urls[4]).toEqual(["https://10.2.0.2/bytes/200000", "https://10.3.0.2/bytes/200000"]);
    const spans = await capture.spans();
    const whole = spans.find((span) => span.name === "lab.network.cases")!;
    const each = spans.filter((span) => span.name === "lab.network.case");
    expect(each.map((span) => span.attributes["lab.network.fault.kind"])).toEqual(["none", "rst", "mtu", "link-down", "blackhole"]);
    for (const span of each) expect(span.parentSpanContext?.spanId).toBe(whole.spanContext().spanId);
  });

  it("tell a reach that is not the reach of the law, and answers that are not the answers of the row", async () => {
    const wrong = lab((record) => ({ ...record, measured: { ...record.measured, client: [] }, command: { ...record.command, stdout: '[{"ok":false}]' } }));
    const answer = await wrong.cases({ network: "fabric" });
    expect(answer.agree).toBe(false);
    expect(others(answer.cases[0]!.problems).map((problem) => problem.split(": ")[1])).toEqual(["client does not reach target", "client does not reach reference", "the client got the answers false, not true, true"]);
    const spans = await wrong.capture.spans();
    for (const name of ["lab.network.case", "lab.network.cases"]) expect(spans.find((span) => span.name === name)!.status.code).toBe(SpanStatusCode.ERROR);
    const silent = lab((record) => ({ ...record, command: { ...record.command, stdout: "", stderr: "no node" } }));
    expect(others((await silent.cases({ network: "fabric" })).cases[0]!.problems)).toEqual(["fabric, blackhole of leaf1-spine1 at leaf1: the client got no list of answers: no node, not true, true"]);
  });

  it("close the network and the world after an error", async () => {
    const broken = lab(() => {
      throw new Error("the device has no counters");
    });
    await expect(broken.cases()).rejects.toThrow("the device has no counters");
    expect(broken.seen).toEqual(["open diagnosis", "close diagnosis", "deleted"]);
    const failed = (await broken.capture.spans()).filter((span) => span.status.code === SpanStatusCode.ERROR && span.name.startsWith("lab.network"));
    expect(failed.map((span) => span.name)).toEqual(["lab.network.case", "lab.network.cases"]);
  });

  it("open in a new cluster of one node, and delete it after the work", async () => {
    const seen: string[] = [];
    const cluster = { delete: async () => void seen.push("deleted") } as unknown as Cluster;
    const world = kindNetworks({
      create: async (made) => {
        seen.push(`${made.name} with ${made.workers} workers`);
        return cluster;
      },
      open: async (at, { network }) => {
        seen.push(`open ${String(at === cluster)} ${network.name}`);
        return {} as NetworkLab;
      },
    });
    const { network, services } = NETWORK_TIERS[0]!;
    await world(async (open) => void (await open({ network, services, code: CODE })));
    expect(seen).toEqual(["systems-networks with 0 workers", `open true ${network.name}`, "deleted"]);
  });

  it("refuse a name that no network has", async () => {
    await expect(lab().cases({ network: "other" })).rejects.toThrow('no network has the name "other"');
  });
});
