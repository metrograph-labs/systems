import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FABRIC_TIER_TIMERS } from "./fabric-tier.ts";
import { ROUTERS, frrConf } from "./fabric.ts";
import {
  DIAGNOSIS_NETWORK,
  LINK_FAULTS,
  NETWORK_FORMAT,
  hostCommands,
  idleFault,
  linkCounters,
  linkFaultCommands,
  linkFaultNodes,
  linkFaultProblems,
  networkFrrConf,
  networkOfTopology,
  networkPaths,
  networkProblems,
  networkReach,
  networkRoute,
  networkTopology,
  routerOf,
  staticRoutes,
  withHost,
  type LinkCounters,
  type LinkFault,
  type Network,
  type NetworkLink,
  type NetworkNode,
} from "./network.ts";

const FABRIC = networkOfTopology({ name: "E3", hops: [], fabric: FABRIC_TIER_TIMERS });
const pairs = (reach: Readonly<Record<string, readonly string[]>>): number => Object.values(reach).reduce((sum, names) => sum + names.length, 0);

describe("the fabric as a network", () => {
  it("has the two paths of the fabric, and no problem", () => {
    expect(networkProblems(FABRIC)).toEqual([]);
    expect(networkPaths(FABRIC, "client", "target")).toEqual([
      ["leaf1-client", "leaf1-spine1", "leaf2-spine1", "leaf2-target"],
      ["leaf1-client", "leaf1-spine2", "leaf2-spine2", "leaf2-target"],
    ]);
  });
  it("gives each router the configuration that the fabric has now", () => {
    for (const router of ROUTERS) {
      const { remote: _, ...plain } = router;
      const drawn = routerOf(FABRIC, router.name);
      expect({ ...drawn, neighbors: [...drawn.neighbors].sort((a, b) => a.address.localeCompare(b.address)) }).toEqual(plain);
      expect(networkFrrConf(FABRIC, router.name)).toBe(frrConf(router, FABRIC_TIER_TIMERS));
    }
  });
  it("reaches the target again when the routers leave the failed link", () => {
    const fault: LinkFault = { kind: "link-down", link: "leaf1-spine1", at: "leaf1" };
    expect(networkReach(FABRIC, fault)).toEqual({ client: [], target: [] });
    expect(networkReach(FABRIC, fault, { moved: true })).toEqual({ client: ["target"], target: ["client"] });
    expect(networkReach(FABRIC, { kind: "blackhole", link: "leaf1-client", at: "leaf1" }, { moved: true })).toEqual({ client: [], target: [] });
  });
  it("takes a sibling behind a leaf, and the leaf advertises its network", () => {
    const more = withHost(withHost(FABRIC, "leaf2", { name: "reference", kind: "host" }, "10.3.0.0/24"), "leaf2", { name: "resolver", kind: "host" }, "10.4.0.0/24");
    expect(networkProblems(more)).toEqual([]);
    expect(networkPaths(more, "client", "resolver")).toHaveLength(2);
    expect(networkReach(more, { kind: "blackhole", link: "leaf2-target", at: "leaf2" })["client"]).toEqual(["reference", "resolver"]);
    expect(networkFrrConf(more, "leaf2")).toContain("  network 10.2.0.0/24\n  network 10.3.0.0/24\n  network 10.4.0.0/24\n");
  });
});

describe("a chain as a network", () => {
  it("has one path through its routers", () => {
    const chain = networkOfTopology({ name: "T07", hops: [{ name: "nat", kind: "router", form: "none", idle: { value: 1, unit: "s" } }] });
    expect(networkProblems(chain)).toEqual([]);
    expect(networkPaths(chain, "client", "target")).toEqual([["link-0", "link-1"]]);
  });
  it("has no path of packets through a proxy, because a proxy ends each connection", () => {
    const chain = networkOfTopology({ name: "T09", hops: [{ name: "proxy", kind: "proxy", image: "haproxy", port: 6379 }] });
    expect(networkPaths(chain, "client", "target")).toEqual([]);
    expect(networkPaths(chain, "client", "proxy")).toEqual([["link-0"]]);
  });
  it("is one link with no topology", () => {
    expect(networkPaths(networkOfTopology(), "client", "target")).toEqual([["link-0"]]);
  });
});

describe("the network of a diagnosis", () => {
  it("has seven nodes and six links, and each host reaches each host", () => {
    expect(networkProblems(DIAGNOSIS_NETWORK)).toEqual([]);
    expect(DIAGNOSIS_NETWORK.nodes).toHaveLength(7);
    expect(DIAGNOSIS_NETWORK.links).toHaveLength(6);
    expect(pairs(networkReach(DIAGNOSIS_NETWORK))).toBe(4 * 3);
  });
  it("takes the routers in a line", () => {
    expect(networkRoute(DIAGNOSIS_NETWORK, "client", "target")).toEqual(["access", "provider", "transit", "to-target"]);
    expect(networkRoute(DIAGNOSIS_NETWORK, "resolver", "target")).toEqual(["to-resolver", "to-target"]);
    expect(staticRoutes(DIAGNOSIS_NETWORK, "r1")).toEqual(["198.18.3.0/30", "198.18.4.0/30", "198.18.5.0/30", "198.18.6.0/30"].map((prefix) => ({ prefix, via: "198.18.2.2", device: "eth2" })));
    expect(networkFrrConf(DIAGNOSIS_NETWORK, "r3")).toContain("ip route 198.18.1.0/30 198.18.3.1");
  });
  it("loses only the hosts behind the faulted link", () => {
    const target: LinkFault = { kind: "blackhole", link: "to-target", at: "r3" };
    expect(networkReach(DIAGNOSIS_NETWORK, target)["client"]).toEqual(["reference", "resolver"]);
    expect(networkReach(DIAGNOSIS_NETWORK, { kind: "blackhole", link: "transit", at: "r3" })["client"]).toEqual([]);
    // the far end of the link is a different fault with the same reach: the reply needs the other direction
    expect(networkReach(DIAGNOSIS_NETWORK, { kind: "blackhole", link: "to-target", at: "target" })).toEqual(networkReach(DIAGNOSIS_NETWORK, target));
  });
  it("keeps its reach under a fault that lets packets through", () => {
    for (const fault of [
      { kind: "loss", percent: 5, link: "transit", at: "r2" },
      { kind: "delay", ms: 100, jitterMs: 20, link: "transit", at: "r2" },
      { kind: "mtu", bytes: 1300, link: "transit", at: "r2" },
      { kind: "rst", link: "transit", at: "r2" },
    ] as const)
      expect(networkReach(DIAGNOSIS_NETWORK, fault)).toEqual(networkReach(DIAGNOSIS_NETWORK));
  });
});

/** A random tree of routers with one or more links more, and a host behind each router. */
const networks = fc
  .record({ parents: fc.array(fc.nat(), { minLength: 1, maxLength: 7 }), more: fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 4 }) })
  .map(({ parents, more }): Network => {
    const count = parents.length + 1;
    const joins = [...parents.map((parent, at) => [parent % (at + 1), at + 1] as const), ...more.map(([a, b]) => [a % count, b % count] as const).filter(([a, b]) => a !== b)];
    const ports = new Map<string, number>();
    const port = (node: string): string => {
      ports.set(node, (ports.get(node) ?? 0) + 1);
      return `eth${ports.get(node)}`;
    };
    const link = (name: string, a: string, b: string, at: number): NetworkLink => ({ name, ends: [{ node: a, device: port(a), address: `198.18.${at}.1/30` }, { node: b, device: port(b), address: `198.18.${at}.2/30` }] });
    const routers = Array.from({ length: count }, (_, at): NetworkNode => ({ name: `r${at}`, kind: "router" }));
    return {
      format: NETWORK_FORMAT,
      name: "drawn",
      nodes: [...routers, ...routers.map((_, at): NetworkNode => ({ name: `h${at}`, kind: "host" }))],
      links: [...joins.map(([a, b], at) => link(`l${at}`, `r${a}`, `r${b}`, at)), ...routers.map((_, at) => link(`s${at}`, `r${at}`, `h${at}`, 100 + at))],
      routing: { protocol: "static" },
    };
  });

describe("a drawn network", () => {
  it("has a static route for each pair of hosts, and the route is one of its shortest paths", () => {
    fc.assert(
      fc.property(networks, (network) => {
        expect(networkProblems(network)).toEqual([]);
        const hosts = network.nodes.filter((node) => node.kind === "host").map((node) => node.name);
        for (const from of hosts)
          for (const to of hosts) {
            if (from === to) continue;
            const route = networkRoute(network, from, to);
            const paths = networkPaths(network, from, to);
            expect(paths).toContainEqual(route);
            expect(route).toHaveLength(paths[0]!.length);
          }
      }),
      { numRuns: 60 },
    );
  });
  it("loses a pair under a dead link only when its route goes through that link", () => {
    fc.assert(
      fc.property(networks, fc.nat(), (network, pick) => {
        const link = network.links[pick % network.links.length]!;
        const reach = networkReach(network, { kind: "link-down", link: link.name, at: link.ends[0].node });
        for (const [from, names] of Object.entries(reach))
          for (const to of Object.keys(reach)) {
            if (from === to) continue;
            const uses = networkRoute(network, from, to)!.includes(link.name) || networkRoute(network, to, from)!.includes(link.name);
            expect(names.includes(to)).toBe(!uses);
          }
      }),
      { numRuns: 60 },
    );
  });
});

describe("the problems of a network", () => {
  it("names each bad part", () => {
    const [access, ...rest] = DIAGNOSIS_NETWORK.links;
    const bad = (links: readonly NetworkLink[]): string => networkProblems({ ...DIAGNOSIS_NETWORK, links }).join("\n");
    expect(bad(rest)).toContain("no path joins");
    expect(bad([access!, access!, ...rest])).toContain("two links have the name access");
    expect(bad([{ ...access!, ends: [access!.ends[0], { ...access!.ends[1], node: "r9" }] }, ...rest])).toContain("names the unknown node r9");
    expect(bad([{ ...access!, ends: [access!.ends[0], { ...access!.ends[1], address: "198.18.9.2/30" }] }, ...rest])).toContain("not in one subnet");
    expect(bad([{ ...access!, ends: [access!.ends[0], { ...access!.ends[1], address: "198.18.1.2" }] }, ...rest])).toContain("not two IPv4 addresses");
    expect(networkProblems({ ...DIAGNOSIS_NETWORK, name: "a b; rm" })[0]).toContain("is not lower-case letters");
  });
  it("refuses a fault that the network cannot have", () => {
    const refused = (fault: LinkFault): string => linkFaultProblems(DIAGNOSIS_NETWORK, fault).join("\n");
    expect(refused({ kind: "blackhole", link: "nothing", at: "r1" })).toContain("no link nothing");
    expect(refused({ kind: "blackhole", link: "transit", at: "client" })).toContain("no end at client");
    expect(refused({ kind: "loss", percent: 0, link: "transit", at: "r2" })).toContain("loss is 0 %");
    expect(refused({ kind: "delay", ms: 10, jitterMs: 20, link: "transit", at: "r2" })).toContain("jitter of 20 ms");
    expect(refused({ kind: "mtu", bytes: 1500, link: "transit", at: "r2" })).toContain("MTU is 1500");
    expect(refused({ kind: "burn" as "rst", link: "transit", at: "r2" })).toContain("does not apply the kind burn");
    expect(linkFaultProblems(DIAGNOSIS_NETWORK, { kind: "none" })).toEqual([]);
  });
});

describe("the commands of a lab", () => {
  it("applies each fault on the device of the named end, and clears it", () => {
    const at = { link: "transit", at: "r2" } as const;
    const on = (fault: LinkFault): string[] => linkFaultCommands(DIAGNOSIS_NETWORK, fault, "on").map((argv) => argv.join(" "));
    expect(on({ ...at, kind: "loss", percent: 5 })).toEqual(["tc qdisc replace dev eth2 root netem loss 5%"]);
    expect(on({ ...at, kind: "delay", ms: 100, jitterMs: 20 })).toEqual(["tc qdisc replace dev eth2 root netem delay 100ms 20ms"]);
    expect(on({ ...at, kind: "mtu", bytes: 1300 })).toEqual(["ip link set eth2 mtu 1300"]);
    expect(on({ ...at, kind: "rst" })).toEqual(["iptables -I FORWARD -o eth2 -p tcp -j REJECT --reject-with tcp-reset"]);
    expect(on({ kind: "reject", link: "access", at: "client" })).toEqual(["iptables -I OUTPUT -o eth1 -j REJECT"]);
    for (const kind of LINK_FAULTS) {
      const fault = { ...at, kind, percent: 1, ms: 1, jitterMs: 0, bytes: 1300 } as LinkFault;
      expect(linkFaultCommands(DIAGNOSIS_NETWORK, fault, "on")).toHaveLength(1);
      expect(linkFaultCommands(DIAGNOSIS_NETWORK, fault, "off")).toHaveLength(1);
    }
  });
  it("gives an MTU to the two ends of its link, because a device drops a longer packet with no answer", () => {
    const nodes = (kind: LinkFault["kind"], at: string): string[] => linkFaultNodes(DIAGNOSIS_NETWORK, { kind, link: "transit", at, percent: 1, ms: 1, jitterMs: 0, bytes: 1300 } as LinkFault);
    expect(nodes("mtu", "r3")).toEqual(["r3", "r2"]);
    expect(nodes("mtu", "r2")).toEqual(["r2", "r3"]);
    for (const kind of LINK_FAULTS.filter((each) => each !== "mtu")) expect(nodes(kind, "r3")).toEqual(["r3"]);
  });
  it("sets the routes of a host again after its device was down", () => {
    const off = linkFaultCommands(DIAGNOSIS_NETWORK, { kind: "link-down", link: "access", at: "client" }, "off");
    expect(off).toEqual(hostCommands(DIAGNOSIS_NETWORK, "client"));
    expect(off.at(-1)).toEqual(["ip", "route", "replace", "198.18.6.0/30", "via", "198.18.1.2", "dev", "eth1"]);
  });
  it("gives containerlab each node and each link", () => {
    const text = networkTopology("lab-1", DIAGNOSIS_NETWORK, { dir: "/tmp/x", host: { image: "node:24" } });
    expect(text.match(/kind: linux/g)).toHaveLength(7);
    expect(text.match(/endpoints:/g)).toHaveLength(6);
    expect(text).toContain('- endpoints: ["r2:eth2", "r3:eth1"]');
    expect(text).toContain("/tmp/x/r2.conf:/etc/frr/frr.conf");
  });
});

const SNMP = (fails: number): string => `Ip: Forwarding DefaultTTL FragFails FragCreates\nIp: 1 64 ${fails} 0\nIcmp: InMsgs\nIcmp: 0\n`;
const read = (over: { readonly flags?: string[]; readonly mtu?: number; readonly sent?: number; readonly qdisc?: object; readonly rules?: string; readonly fails?: number } = {}): LinkCounters =>
  linkCounters({
    link: JSON.stringify([{ ifname: "eth2", flags: over.flags ?? ["BROADCAST", "UP", "LOWER_UP"], mtu: over.mtu ?? 1500, stats64: { tx: { packets: over.sent ?? 10 } } }]),
    qdisc: JSON.stringify([over.qdisc ?? { kind: "noqueue", root: true }]),
    rules: over.rules ?? "*filter\n:FORWARD ACCEPT [0:0]\nCOMMIT\n",
    snmp: SNMP(over.fails ?? 0),
  });

describe("a fault that did not act", () => {
  const at = { link: "transit", at: "r2" } as const;
  const idle = (fault: LinkFault, after: LinkCounters): string | null => idleFault(DIAGNOSIS_NETWORK, fault, read(), after);
  it("gives a reason, and a fault that acted gives none", () => {
    expect(idle({ ...at, kind: "blackhole" }, read({ qdisc: { kind: "netem", packets: 0, drops: 0 } }))).toContain("dropped no packet");
    expect(idle({ ...at, kind: "blackhole" }, read({ qdisc: { kind: "netem", packets: 0, drops: 3 } }))).toBeNull();
    expect(idle({ ...at, kind: "delay", ms: 1, jitterMs: 0 }, read())).toContain("held no packet");
    expect(idle({ ...at, kind: "delay", ms: 1, jitterMs: 0 }, read({ qdisc: { kind: "netem", packets: 2, drops: 0 } }))).toBeNull();
    expect(idle({ ...at, kind: "link-down" }, read())).toContain("is up");
    expect(idle({ ...at, kind: "link-down" }, read({ flags: ["BROADCAST"] }))).toBeNull();
    expect(idle({ ...at, kind: "rst" }, read())).toContain("answered no packet");
    expect(idle({ ...at, kind: "rst" }, read({ rules: "[4:240] -A FORWARD -o eth2 -p tcp -j REJECT --reject-with tcp-reset" }))).toBeNull();
    expect(idle({ ...at, kind: "mtu", bytes: 1300 }, read())).toContain("the MTU at r2 is 1500");
    expect(idle({ ...at, kind: "mtu", bytes: 1300 }, read({ mtu: 1300 }))).toContain("was longer than 1300 bytes");
    expect(idle({ ...at, kind: "mtu", bytes: 1300 }, read({ mtu: 1300, fails: 1 }))).toBeNull();
    expect(idle({ kind: "mtu", bytes: 1300, link: "access", at: "client" }, read({ mtu: 1300, sent: 11 }))).toBeNull();
  });
  it("refuses an output with no counters", () => {
    expect(() => linkCounters({ link: "[]", qdisc: "[]", rules: "", snmp: SNMP(0) })).toThrow(/no counters/);
    expect(() => linkCounters({ link: '[{"mtu":1500,"stats64":{"tx":{"packets":1}}}]', qdisc: "[]", rules: "", snmp: "" })).toThrow(/FragFails/);
  });
});
