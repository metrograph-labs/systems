import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CATALOG } from "./catalog.ts";
import { CONNECT_DEFAULTS, CONNECT_PRESETS, connectOf, type ConnectSettings } from "./connect.ts";
import { HOSTS, KERNEL_DEFAULTS, KERNEL_PRESETS, hostById, kernelOf, kernelPath, ruleRows, type KernelHost, type KernelSettings } from "./kernel.ts";
import { sceneProblems } from "./scene.ts";
import { storyProblems } from "./story.ts";

const preset = (id: string): KernelSettings => ({ ...KERNEL_DEFAULTS, ...KERNEL_PRESETS.find((each) => each.id === id)!.settings });
const headline = (settings: KernelSettings): string => kernelOf(settings).story.headline;

const settings: fc.Arbitrary<KernelSettings> = fc.constantFrom(...HOSTS).chain((host) =>
  fc.record({
    host: fc.constant(host.id),
    from: fc.constantFrom("wire" as const, "program" as const),
    source: fc.constantFrom(...host.addresses, ...host.peers.map((peer) => peer.address)),
    destination: fc.constantFrom(...host.addresses, ...host.peers.map((peer) => peer.address)),
    protocol: fc.constantFrom("tcp" as const, "udp" as const, "icmp" as const),
    port: fc.constantFrom(22, 53, 80, 443, 5432, 8443),
    state: fc.constantFrom("new" as const, "established" as const),
    draw: fc.constantFrom(0, 0.5, 0.99),
  }),
);

describe("one packet in the kernel", () => {
  it("has a scene and a story with no problem, and one step for each rule that it meets", () => {
    fc.assert(
      fc.property(settings, (each) => {
        const { scene, story, path } = kernelOf(each);
        expect(sceneProblems(scene, CATALOG)).toEqual([]);
        expect(storyProblems(story, scene)).toEqual([]);
        const visits = path.hooks.flatMap((hook) => hook.visits);
        expect(story.hops.filter((hop) => hop.from === hop.to)).toHaveLength(visits.length);
        // the samples have no expression that the reader does not know
        expect(path.end).not.toBe("uncertain");
      }),
      { seed: 159, numRuns: 500 },
    );
  });

  it("gets to the program of a server only through a rule that accepts it", () => {
    expect(headline(preset("accept"))).toMatch(/It gets to the program\.$/);
    expect(headline(preset("policy"))).toContain("The policy of the chain input drops it in the hook input.");
    expect(headline(preset("blocked"))).toContain("A rule of the chain input drops it in the hook input.");
    const dropped = kernelOf(preset("policy"));
    expect(dropped.scene.nodes.find((node) => node.id === "input")?.state).toBe("drop");
    expect(dropped.story.hops.some((hop) => hop.to === "tcp")).toBe(false);
    // a later packet of the same port goes on
    expect(headline({ ...preset("policy"), state: "established" })).toContain("It gets to the program.");
  });

  it("hides a host behind the router, and sends a port to a host inside", () => {
    expect(headline(preset("masquerade"))).toContain("It leaves on wan0 to 198.51.100.9, port 443, from 203.0.113.2.");
    expect(headline(preset("forward"))).toContain("It leaves on lan0 to 192.168.1.10, port 443, from 198.51.100.9.");
    const nat = kernelOf(preset("forward")).story.hops.filter((hop) => hop.to === "nat");
    expect(nat.map((hop) => hop.label)).toEqual(["NAT writes a new destination: 192.168.1.10, port 443."]);
  });

  it("sends a Service to one of its pods, and a later packet to the same pod with no rule of NAT", () => {
    expect(headline(preset("service"))).toContain("It leaves on cni0 to 10.244.0.5, port 8080, from 10.0.0.1.");
    expect(headline({ ...preset("service"), draw: 0.5 })).toContain("It leaves on eth0 to 10.244.1.7, port 8080, from 10.0.0.1.");
    const later = kernelOf(preset("later"));
    expect(later.path.packet).toMatchObject({ source: "10.0.0.1", destination: "10.244.0.5", destinationPort: 8080 });
    expect(later.story.hops.filter((hop) => hop.to === "nat").map((hop) => hop.label.split(":")[0])).toEqual(["Conntrack writes a new destination", "Conntrack writes a new source"]);
    expect(later.path.hooks.flatMap((hook) => hook.visits).some((visit) => visit.chain.base?.type === "nat")).toBe(false);
    // a pod keeps its own address
    expect(kernelPath({ ...preset("service"), source: "10.244.0.9" }).packet.source).toBe("10.244.0.9");
    // the kernel looks for a route again after NAT of a packet of a program
    const own = kernelOf({ ...preset("service"), from: "program", source: "10.0.0.1" });
    expect(own.story.hops.map((hop) => hop.label)).toContain("The destination is new, thus the kernel looks for a route again.");
    expect(headline({ ...preset("service"), destination: "10.96.0.90" })).toContain("A rule of the chain no-endpoint drops it in the hook forward.");
  });

  it("stops at a destination with no route", () => {
    for (const from of ["wire", "program"] as const) {
      const { story, scene } = kernelOf({ ...KERNEL_DEFAULTS, host: "plain", from, destination: "203.0.113.7" });
      expect(story.headline).toContain("The kernel has no route to 203.0.113.7.");
      expect(scene.nodes.find((node) => node.id === "routes")?.state).toBe("none");
    }
  });

  it("asks conntrack before the first chain after it, also with no chain", () => {
    const labels = (each: KernelSettings): string[] => kernelOf(each).story.hops.map((hop) => hop.to);
    expect(labels({ ...KERNEL_DEFAULTS, host: "plain" }).filter((to) => to === "conntrack")).toHaveLength(1);
    const service = labels(preset("service"));
    expect(service.indexOf("conntrack")).toBe(5);
  });

  it("tells that the end is not known when a rule is not known", () => {
    const unknown = { statements: [{ kind: "unknown" as const, text: "limit" }, { kind: "verdict" as const, verdict: { kind: "accept" as const } }] };
    const host: KernelHost = { ...hostById("plain"), rules: { unknown: ["limit"], chains: [{ family: "inet", table: "t", name: "in", base: { type: "filter", hook: "input", priority: 0, policy: "drop" }, rules: [unknown] }] } };
    const { story, scene, path } = kernelOf({ ...KERNEL_DEFAULTS, host: "plain" }, host);
    expect(story.headline).toContain("has an expression that this page does not know");
    expect(scene.nodes.find((node) => node.id === "input")?.state).toBe("uncertain");
    expect(ruleRows(host.rules.chains, path)[0]!.rows.map((row) => row.result)).toEqual(["not known", null]);
  });

  it("gives the result of each rule of the table", () => {
    const rows = ruleRows(hostById("server").rules.chains, kernelPath(preset("accept")));
    expect(rows[0]!.title).toBe("filter, input: the hook input, priority 0");
    expect(rows[0]!.rows.map((row) => row.result)).toEqual(["no match", "no match", "no match", "no match", "no match", "accept", null, null, null]);
    expect(rows[1]!.rows).toEqual([{ text: "the policy: drop", result: null }]);
    expect(() => hostById("no")).toThrow(RangeError);
  });
});

describe("one connect", () => {
  const of = (id: string): ReturnType<typeof connectOf> => connectOf({ ...CONNECT_DEFAULTS, ...CONNECT_PRESETS.find((each) => each.id === id)!.settings });

  it("stops where its preset tells", () => {
    expect(["accepted", "ports", "syn", "ack", "abort"].map((id) => of(id).end)).toEqual(["accepted", "no port", "syn dropped", "ack dropped", "reset"]);
    expect(of("ports").story.hops).toHaveLength(1);
    expect(of("ports").story.headline).toContain("EADDRNOTAVAIL");
  });

  it("holds the limit plus one, with the smaller of the two limits", () => {
    const at = (more: Partial<ConnectSettings>): string => connectOf({ ...CONNECT_DEFAULTS, ...more }).end;
    expect([at({ waiting: 128 }), at({ waiting: 129 })]).toEqual(["accepted", "syn dropped"]);
    expect([at({ somaxconn: 16, waiting: 16 }), at({ somaxconn: 16, waiting: 17 })]).toEqual(["accepted", "syn dropped"]);
  });

  it("has a scene and a story with no problem for all settings", () => {
    const each: fc.Arbitrary<ConnectSettings> = fc.record({ ports: fc.integer({ min: 1, max: 20 }), used: fc.nat(20), backlog: fc.nat(8), somaxconn: fc.nat(8), waiting: fc.nat(10), joined: fc.nat(4), abort: fc.boolean() });
    fc.assert(
      fc.property(each, (one) => {
        const { scene, story } = connectOf(one);
        expect(sceneProblems(scene, CATALOG)).toEqual([]);
        expect(storyProblems(story, scene)).toEqual([]);
      }),
      { seed: 120 },
    );
  });
});
