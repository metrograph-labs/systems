import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { chooseRoute, inPrefix, readAddress } from "./address.ts";
import {
  chainsAt,
  netfilterPath,
  storedChanges,
  walkHook,
  type NetfilterChain,
  type NetfilterHook,
  type NetfilterHost,
  type NetfilterPacket,
  type NetfilterRule,
  type NetfilterStatement,
  type NetfilterVerdict,
} from "./netfilter.ts";

const PACKET: NetfilterPacket = { protocol: "tcp", source: "192.0.2.7", destination: "10.0.0.1", sourcePort: 40000, destinationPort: 22, state: "new", in: "eth0" };
const say = (verdict: NetfilterVerdict): NetfilterStatement => ({ kind: "verdict", verdict });
const accept = say({ kind: "accept" });
const drop = say({ kind: "drop" });
const port = (value: number): NetfilterStatement => ({ kind: "match", fields: ["destination-port"], op: "==", pattern: value });
const rule = (...statements: NetfilterStatement[]): NetfilterRule => ({ statements });
const base = (name: string, hook: NetfilterHook, priority: number, rules: NetfilterRule[], more: { type?: "filter" | "nat"; policy?: "accept" | "drop" } = {}): NetfilterChain => ({
  family: "inet",
  table: "t",
  name,
  base: { type: more.type ?? "filter", hook, priority, policy: more.policy ?? "accept" },
  rules,
});
const chain = (name: string, ...rules: NetfilterRule[]): NetfilterChain => ({ family: "inet", table: "t", name, rules });
const walk = (chains: NetfilterChain[], packet: Partial<NetfilterPacket> = {}, hook: NetfilterHook = "input"): ReturnType<typeof walkHook> => walkHook(chains, hook, { ...PACKET, ...packet }, "10.0.0.1");
/** The rules that the packet met, as `chain:rule`. */
const met = (result: ReturnType<typeof walkHook>): string[] => result.visits.map((visit) => `${visit.chain.name}:${visit.rule ?? "policy"}`);

describe("an address", () => {
  it("reads the two families, and refuses other text", () => {
    expect(readAddress("10.0.0.1")).toEqual({ bits: 32, value: 167_772_161n });
    expect(readAddress("::1")).toEqual({ bits: 128, value: 1n });
    expect(readAddress("2001:db8::")?.value).toBe(0x20010db8n << 96n);
    expect(readAddress("::ffff:192.0.2.1")?.value).toBe(0xffffc0000201n);
    for (const text of ["", "10.0.0", "10.0.0.256", "10.0.0.01", "1:2:3", "::1::", "1:2:3:4:5:6:7:8:9", "g::", "eth0"]) expect(readAddress(text)).toBeNull();
  });

  it("is in the prefix that keeps its first bits", () => {
    fc.assert(
      fc.property(fc.ipV4(), fc.nat(32), (address, length) => {
        expect(inPrefix(address, address, length)).toBe(true);
        const { value } = readAddress(address)!;
        if (length === 0) return;
        // one other bit at the end of the prefix is a different prefix
        const other = value ^ (1n << BigInt(32 - length));
        const text = [24n, 16n, 8n, 0n].map((shift) => (other >> shift) & 255n).join(".");
        expect(inPrefix(text, address, length)).toBe(false);
      }),
      { seed: 159 },
    );
    expect(inPrefix("::1", "0.0.0.0", 0)).toBe(false);
    expect(() => inPrefix("10.0.0.1", "10.0.0.0", 33)).toThrow(RangeError);
    expect(() => inPrefix("10.0.0.1", "ten", 8)).toThrow(RangeError);
  });

  it("gets the route with the longest prefix, and then the smallest metric", () => {
    const routes = [
      { prefix: "0.0.0.0", length: 0, device: "eth0", via: "10.0.0.254" },
      { prefix: "10.0.0.0", length: 24, device: "eth1", metric: 200 },
      { prefix: "10.0.0.0", length: 24, device: "eth2", metric: 100 },
    ];
    expect(chooseRoute(routes, "10.0.0.9")?.device).toBe("eth2");
    expect(chooseRoute(routes, "10.0.1.9")?.device).toBe("eth0");
    expect(chooseRoute(routes, "2001:db8::1")).toBeNull();
    expect(chooseRoute([], "10.0.0.9")).toBeNull();
  });
});

describe("the chains of one hook", () => {
  it("operate in the sequence of their priorities, and an accept ends one chain only", () => {
    const chains = [base("late", "input", 10, [rule(port(22), drop)]), base("early", "input", -10, [rule(accept), rule(drop)])];
    const result = walk(chains);
    expect(result.result).toBe("drop");
    expect(met(result)).toEqual(["early:0", "late:0"]);
    expect(met(walk(chains, { destinationPort: 80 }))).toEqual(["early:0", "late:0", "late:policy"]);
  });

  it("end the walk at a drop, a reject and a policy of drop", () => {
    const after = base("after", "input", 1, []);
    expect(met(walk([base("a", "input", 0, [rule(drop)]), after]))).toEqual(["a:0"]);
    expect(walk([base("a", "input", 0, [rule(say({ kind: "reject" }))]), after]).result).toBe("drop");
    const policy = walk([base("a", "input", 0, [rule(port(80), accept)], { policy: "drop" }), after]);
    expect([policy.result, met(policy)]).toEqual(["drop", ["a:0", "a:policy"]]);
  });

  it("come back from a jump, and do not come back from a goto", () => {
    const side = chain("side", rule(port(80), accept));
    const jump = walk([base("a", "input", 0, [rule(say({ kind: "jump", chain: "side" })), rule(drop)]), side]);
    expect([jump.result, met(jump)]).toEqual(["drop", ["a:0", "side:0", "a:1"]]);
    const goto = walk([base("a", "input", 0, [rule(say({ kind: "goto", chain: "side" })), rule(drop)]), side]);
    expect([goto.result, met(goto)]).toEqual(["accept", ["a:0", "side:0", "a:policy"]]);
    const back = walk([base("a", "input", 0, [rule(say({ kind: "jump", chain: "side" })), rule(accept)]), chain("side", rule(say({ kind: "return" })), rule(drop))]);
    expect([back.result, met(back)]).toEqual(["accept", ["a:0", "side:0", "a:1"]]);
  });

  it("refuse an absent chain and a circle of jumps", () => {
    const to = (name: string): NetfilterRule => rule(say({ kind: "jump", chain: name }));
    expect(() => walk([base("a", "input", 0, [to("no")])])).toThrow("the table t has no chain no");
    expect(() => walk([base("a", "input", 0, [to("b")]), chain("b", to("b"))])).toThrow("in a circle");
  });

  it("hold the family of the packet only", () => {
    const only = (family: NetfilterChain["family"]): NetfilterChain => ({ ...base(family, "input", 0, []), family });
    const all = [only("ip"), only("ip6"), only("inet"), only("bridge")];
    expect(chainsAt(all, "input", PACKET).map((each) => each.name)).toEqual(["ip", "inet"]);
    expect(chainsAt(all, "input", { ...PACKET, destination: "::1" }).map((each) => each.name)).toEqual(["ip6", "inet"]);
  });

  it("give the result of the first rule that matches, for random rules", () => {
    const entry = fc.record({ port: fc.integer({ min: 1, max: 6 }), kind: fc.constantFrom("accept" as const, "drop" as const, "continue" as const) });
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 12 }), fc.integer({ min: 1, max: 6 }), fc.constantFrom("accept" as const, "drop" as const), (entries, destinationPort, policy) => {
        const result = walk([base("a", "input", 0, entries.map((each) => rule(port(each.port), say({ kind: each.kind }))), { policy })], { destinationPort });
        const first = entries.findIndex((each) => each.port === destinationPort && each.kind !== "continue");
        expect(result.result).toBe(first < 0 ? policy : entries[first]!.kind);
        expect(result.visits).toHaveLength((first < 0 ? entries.length : first) + 1);
      }),
      { seed: 160 },
    );
  });
});

describe("a rule", () => {
  const passes = (statement: NetfilterStatement, packet: Partial<NetfilterPacket> = {}, hook: NetfilterHook = "input"): boolean => walk([base("a", hook, 0, [rule(statement, drop)])], packet, hook).result === "drop";
  const match = (fields: Array<"source" | "destination-port" | "state" | "in" | "out" | "mark" | "family" | "protocol">, op: "==" | "!=" | "<" | ">" | "<=" | ">=", pattern: (NetfilterStatement & { kind: "match" })["pattern"]): NetfilterStatement => ({ kind: "match", fields, op, pattern });

  it("reads a value, a set, a range, a prefix and a name with a star", () => {
    expect(passes(match(["source"], "==", { prefix: "192.0.2.0", length: 24 }))).toBe(true);
    expect(passes(match(["source"], "==", { prefix: "198.51.100.0", length: 24 }))).toBe(false);
    expect(passes(match(["source"], "==", { from: "192.0.2.1", to: "192.0.2.7" }))).toBe(true);
    expect(passes(match(["source"], "==", { from: "192.0.2.1", to: "192.0.2.6" }))).toBe(false);
    expect(passes(match(["destination-port"], "==", { from: 20, to: 25 }))).toBe(true);
    expect(passes(match(["destination-port"], "==", { any: [80, 22] }))).toBe(true);
    expect(passes(match(["in"], "==", "eth*"))).toBe(true);
    expect(passes(match(["in"], "==", "lo"))).toBe(false);
    expect(passes(match(["in", "destination-port"], "==", { all: ["eth0", 22] }))).toBe(true);
    expect(passes(match(["in", "destination-port"], "==", { all: ["eth0", 23] }))).toBe(false);
    expect(passes(match(["family"], "==", "ipv4"))).toBe(true);
    expect(passes(match(["protocol"], "!=", "udp"))).toBe(true);
    expect([passes(match(["mark"], "==", 0)), passes(match(["mark"], ">=", 1), { mark: 1 })]).toEqual([true, true]);
  });

  it("orders ports, and does not match a packet with no port", () => {
    expect((["<", ">", "<=", ">="] as const).map((op) => passes(match(["destination-port"], op, 22)))).toEqual([false, false, true, true]);
    const { destinationPort: _port, ...icmp } = { ...PACKET, protocol: "icmp" };
    for (const op of ["==", "!="] as const) expect(walkHook([base("a", "input", 0, [rule(match(["destination-port"], op, 22), drop)])], "input", icmp, "10.0.0.1").result).toBe("accept");
  });

  it("does not compare the addresses of two families", () => {
    const v6 = { source: "2001:db8::7", destination: "2001:db8::1" };
    expect(passes(match(["source"], "!=", "10.0.0.9"))).toBe(true);
    expect(passes(match(["source"], "!=", "10.0.0.9"), v6)).toBe(false);
    expect(passes(match(["source"], "==", { prefix: "0.0.0.0", length: 0 }), v6)).toBe(false);
  });

  it("sees an empty name for a device that the hook does not have", () => {
    expect(passes(match(["out"], "!=", "eth0"))).toBe(true);
    expect(passes(match(["out"], "==", "eth0"))).toBe(false);
  });

  it("does not see the state before conntrack", () => {
    const isNew = match(["state"], "==", "new");
    const at = (hook: NetfilterHook, priority: number): string => walk([base("a", hook, priority, [rule(isNew, drop)])], {}, hook).result;
    expect([at("prerouting", -300), at("prerouting", -200), at("output", -300), at("input", -300)]).toEqual(["accept", "drop", "accept", "drop"]);
    const untracked = walk([base("raw", "prerouting", -300, [rule({ kind: "notrack" })]), base("a", "prerouting", 0, [rule(match(["state"], "==", "untracked"), drop)])], {}, "prerouting");
    expect(untracked.result).toBe("drop");
  });

  it("chooses with a verdict map, also at random", () => {
    const map: NetfilterStatement = {
      kind: "map",
      fields: ["draw"],
      buckets: 2,
      entries: [
        [0, { kind: "accept" }],
        [1, { kind: "drop" }],
      ],
    };
    expect([0, 0.49, 0.5, 1].map((draw) => walk([base("a", "input", 0, [rule(map)])], { draw }).result)).toEqual(["accept", "accept", "drop", "drop"]);
    const absent: NetfilterStatement = { kind: "map", fields: ["destination-port"], entries: [[80, { kind: "drop" }]] };
    expect(met(walk([base("a", "input", 0, [rule(absent)])]))).toEqual(["a:0", "a:policy"]);
  });

  it("keeps its mark for a later chain", () => {
    const mark: NetfilterStatement = { kind: "mark", value: 5 };
    expect(walk([base("a", "input", 0, [rule(mark)]), base("b", "input", 1, [rule(match(["mark"], "==", 5), drop)])]).result).toBe("drop");
    // one bit goes on, and the other bits stay
    const bit: NetfilterStatement = { kind: "mark", value: 0x4000, keep: ~0x4000 };
    const flip: NetfilterStatement = { kind: "mark", value: 0x80000001, keep: 0xffffffff };
    expect(walk([base("a", "input", 0, [rule(bit)])], { mark: 0x4003 }).packet.mark).toBe(0x4003);
    expect(walk([base("a", "input", 0, [rule(bit), rule(flip)])], { mark: 3 }).packet.mark).toBe(0x80004002);
    const masked: NetfilterStatement = { kind: "match", fields: ["mark"], op: "==", mask: 0x4000, pattern: 0x4000 };
    expect([passes(masked, { mark: 0x4001 }), passes(masked, { mark: 1 })]).toEqual([true, false]);
  });
});

describe("an expression that is not known", () => {
  const unknown: NetfilterStatement = { kind: "unknown", text: "limit rate 5/second" };

  it("stops the walk only when the verdict needs it", () => {
    const with_ = (...statements: NetfilterStatement[]): string => walk([base("a", "input", 0, [rule(...statements)], { policy: "drop" })]).result;
    expect(with_(unknown, accept)).toBe("uncertain");
    expect(with_(unknown, { kind: "mark", value: 1 })).toBe("uncertain");
    expect(with_(say({ kind: "unknown", text: "tproxy" }))).toBe("uncertain");
    // the port decides, or the rule has no verdict
    expect(with_(unknown, port(80), accept)).toBe("drop");
    expect(with_(unknown, { kind: "note", text: "counter" })).toBe("drop");
  });
});

const SERVICE = "10.96.0.10";
const NAT: NetfilterChain[] = [
  base("dst", "prerouting", -100, [rule({ kind: "match", fields: ["destination"], op: "==", pattern: SERVICE }, say({ kind: "dnat", address: "10.244.1.5", port: 8080 }))], { type: "nat" }),
  base("dst2", "prerouting", -90, [rule(say({ kind: "dnat", address: "10.244.9.9" }))], { type: "nat" }),
  base("src", "postrouting", 100, [rule(say({ kind: "masquerade" }))], { type: "nat" }),
  base("filter", "forward", 0, [rule({ kind: "match", fields: ["destination-port"], op: "==", pattern: 8080 }, accept)], { policy: "drop" }),
];
const HOST: NetfilterHost = { from: "wire", routes: [{ prefix: "10.244.1.0", length: 24, device: "eth1" }], addresses: ["10.0.0.1", "2001:db8::1"] };
const path = (packet: Partial<NetfilterPacket>, host: Partial<NetfilterHost> = {}, chains = NAT): ReturnType<typeof netfilterPath> => netfilterPath(chains, { ...PACKET, ...packet }, { ...HOST, ...host });
const hooks = (result: ReturnType<typeof netfilterPath>): string[] => result.hooks.map((each) => each.hook);

describe("the way through a host", () => {
  it("goes to a program, or on to the next host", () => {
    const local = path({}, {}, []);
    expect([local.end, hooks(local)]).toEqual(["program", ["prerouting", "input"]]);
    const forward = path({ destination: "10.244.1.7" }, {}, []);
    expect([forward.end, hooks(forward), forward.packet.out]).toEqual(["wire", ["prerouting", "forward", "postrouting"], "eth1"]);
    const out = path({ destination: "10.244.1.7" }, { from: "program" }, []);
    expect([out.end, hooks(out)]).toEqual(["wire", ["output", "postrouting"]]);
    expect(path({ destination: "10.0.0.1" }, { from: "program" }, []).end).toBe("program");
    expect(path({ destination: "198.51.100.1" }, {}, []).end).toBe("no route");
    expect(path({ destination: "198.51.100.1" }, { from: "program" }, []).end).toBe("no route");
  });

  it("changes its route after the destination changes, and the first change ends the NAT chains of the hook", () => {
    const first = path({ destination: SERVICE, destinationPort: 80 });
    expect([first.end, hooks(first)]).toEqual(["wire", ["prerouting", "forward", "postrouting"]]);
    expect(first.packet).toMatchObject({ source: "10.0.0.1", destination: "10.244.1.5", destinationPort: 8080, out: "eth1" });
    expect(first.hooks[0]!.visits.map((visit) => visit.chain.name)).toEqual(["dst"]);
  });

  it("gives the same change to a later packet with no walk of the NAT chains", () => {
    const packet = { destination: SERVICE, destinationPort: 80 };
    const first = path(packet);
    const stored = storedChanges({ ...PACKET, ...packet }, first);
    expect(stored).toEqual({ prerouting: { destination: "10.244.1.5", destinationPort: 8080 }, postrouting: { source: "10.0.0.1" } });
    const later = path({ ...packet, state: "established" }, { stored });
    expect(later.packet).toMatchObject({ source: "10.0.0.1", destination: "10.244.1.5", destinationPort: 8080 });
    expect(later.hooks.flatMap((each) => each.visits).filter((visit) => visit.chain.base?.type === "nat")).toEqual([]);
    // with no stored change, the packet has no route
    expect(path({ ...packet, state: "established" }).end).toBe("no route");
  });

  it("changes a later packet before a filter chain of the same hook that comes after NAT", () => {
    const see = base("see", "prerouting", 0, [rule({ kind: "match", fields: ["destination-port"], op: "==", pattern: 8080 }, drop)]);
    const early = base("see", "prerouting", -150, [rule({ kind: "match", fields: ["destination-port"], op: "==", pattern: 8080 }, drop)]);
    const at = (each: NetfilterChain): string => walkHook([each], "prerouting", { ...PACKET, state: "established" }, "10.0.0.1", { destinationPort: 8080 }).result;
    expect([at(see), at(early)]).toEqual(["drop", "accept"]);
  });

  it("stops in each hook at a drop and at an uncertain verdict", () => {
    const stop = (hook: NetfilterHook, statement: NetfilterStatement): NetfilterChain[] => [base("stop", hook, 0, [rule(statement)])];
    for (const [hook, packet, from] of [
      ["prerouting", {}, "wire"],
      ["input", {}, "wire"],
      ["forward", { destination: "10.244.1.7" }, "wire"],
      ["postrouting", { destination: "10.244.1.7" }, "wire"],
      ["output", { destination: "10.244.1.7" }, "program"],
    ] as const) {
      expect(path(packet, { from }, stop(hook, drop)).end).toBe("drop");
      const unsure = path(packet, { from }, stop(hook, say({ kind: "unknown", text: "?" })));
      expect([unsure.end, hooks(unsure).at(-1)]).toEqual(["uncertain", hook]);
    }
  });

  it("writes an address of the host with redirect, and a fixed one with snat", () => {
    const redirect = base("r", "prerouting", -100, [rule(say({ kind: "redirect", port: 3128 }))], { type: "nat" });
    const local = path({ destination: "198.51.100.1" }, {}, [redirect]);
    expect([local.end, local.packet.destination, local.packet.destinationPort]).toEqual(["program", "10.0.0.1", 3128]);
    const snat = base("s", "postrouting", 100, [rule(say({ kind: "snat", address: "203.0.113.9", port: 1024 }))], { type: "nat" });
    const packet = { destination: "10.244.1.7" };
    const out = path(packet, { from: "program" }, [snat]);
    expect(out.packet).toMatchObject({ source: "203.0.113.9", sourcePort: 1024 });
    expect(storedChanges({ ...PACKET, ...packet }, out)).toEqual({ postrouting: { source: "203.0.113.9", sourcePort: 1024 } });
  });
});
