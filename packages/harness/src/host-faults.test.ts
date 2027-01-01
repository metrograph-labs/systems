import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Quantity } from "@mark1russell7/quantity";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Cell, Topology } from "./cell.ts";
import { environmentProblems, isSiblingPlace } from "./cell.ts";
import type { HostFault, TimedFault } from "./host-faults.ts";
import {
  clockOffset,
  clockWrite,
  deadAddress,
  faultEdges,
  hostProblems,
  ipv6Address,
  ipv6AddressCommands,
  ipv6HostRoute,
  ipv6Network,
  ipv6RouterRoutes,
  leaseRouter,
  linkUpCommands,
} from "./host-faults.ts";
import { HOST_TOPOLOGIES, HOST_TOPOLOGY_NAMES } from "./host-topologies.ts";

const s = (value: number): Quantity => ({ value, unit: "s" });
const timed = (fault: HostFault, start: number, end: number): TimedFault => ({ fault, start: s(start), end: s(end) });
const GW = HOST_TOPOLOGIES.link.hops[0]!;
const RESOLVER = { name: "dns", side: "target", image: "dns", command: [], ready: "started" } as const;
/** This function gives a topology with each host part. */
const full = (faults: readonly TimedFault[], more: Partial<Topology> = {}): Topology => ({
  name: "t",
  hops: [GW],
  host: { siblings: [RESOLVER, { ...RESOLVER, name: "twin", side: "client" }], dhcp: { lease: s(3600) }, ipv6: true, clock: true },
  faults,
  ...more,
});

describe("the topologies of the host faults", () => {
  it("state each fault that a client can have, with a start and an end, and no problem", () => {
    const kinds = new Set<string>();
    for (const name of HOST_TOPOLOGY_NAMES) {
      const topology = HOST_TOPOLOGIES[name];
      expect(hostProblems(topology), name).toEqual([]);
      expect(JSON.parse(JSON.stringify(topology)), name).toEqual(topology);
      const edges = faultEdges(topology.faults ?? []);
      expect(edges.length, name).toBeGreaterThan(0);
      // each fault ends before the next one starts
      expect(edges.map((edge) => edge.state), name).toEqual(edges.map((_, at) => (at % 2 === 0 ? "on" : "off")));
      for (const { fault } of edges) kinds.add("form" in fault ? `${fault.kind} ${fault.form}` : fault.kind === "radio" ? `radio ${fault.fault.form}` : fault.kind);
    }
    expect([...kinds].sort()).toEqual(["address-conflict", "clock", "ipv6 false-router", "ipv6 no-route", "lease dead-router", "lease no-router", "lease silent", "link-down", "radio busy", "radio refused", "radio weak", "sibling", "sibling-netem"]);
  });
});

describe("the problems of the host faults", () => {
  it("names each fault whose part the topology does not have", () => {
    const none = (fault: HostFault) => hostProblems({ name: "t", hops: [GW], faults: [timed(fault, 1, 2)] });
    expect(none({ kind: "link-down" })).toEqual([]);
    expect(none({ kind: "address-conflict", sibling: "twin" })).toEqual(["address-conflict: the topology has no sibling twin"]);
    expect(none({ kind: "sibling", sibling: "dns", fault: "blackhole" })).toEqual(["sibling: the topology has no sibling dns"]);
    expect(none({ kind: "lease", form: "silent" })).toEqual(["lease: the topology has no DHCP server (host.dhcp)"]);
    expect(none({ kind: "ipv6", form: "no-route" })).toEqual(["ipv6: the topology has no IPv6 (host.ipv6)"]);
    expect(none({ kind: "clock", offset: s(9) })).toEqual(["clock: the topology has no false clock (host.clock)"]);
  });

  it("names a fault that cannot act where the topology puts it", () => {
    const one = (fault: HostFault, more: Partial<Topology> = {}) => hostProblems(full([timed(fault, 1, 2)], more));
    expect(one({ kind: "address-conflict", sibling: "dns" })).toEqual(["address-conflict: the sibling dns is not on the network of the client"]);
    // with no hop, the two ends are on one network
    expect(one({ kind: "address-conflict", sibling: "dns" }, { hops: [] })).toEqual([]);
    expect(one({ kind: "sibling-netem", sibling: "dns", netem: " " })).toEqual(["sibling-netem: the setting of netem is empty"]);
    expect(one({ kind: "lease", form: "dead-router" }, { hops: [] })).toEqual([expect.stringContaining("the form dead-router needs a hop")]);
    expect(one({ kind: "lease", form: "silent" }, { hops: [] })).toEqual([]);
    expect(one({ kind: "ipv6", form: "false-router" }, { hops: [] })).toEqual([expect.stringContaining("a false router needs a hop")]);
    expect(one({ kind: "clock", offset: s(0) })).toEqual(["clock: the offset is not a time other than 0"]);
    expect(one({ kind: "clock", offset: { value: 1, unit: "B" } as unknown as Quantity })).toEqual(["clock: the offset is not a time other than 0"]);
  });

  it("names siblings of one name, a short lease, a proxy with IPv6, a fabric, and a false sequence of times", () => {
    const twice = { ...full([]), host: { siblings: [RESOLVER, RESOLVER], dhcp: { lease: s(60) } } };
    expect(hostProblems(twice)).toEqual(["two siblings have the same name", expect.stringContaining("shorter than 120 s")]);
    const proxy = { name: "tox", kind: "proxy" } as unknown as Topology["hops"][number];
    expect(hostProblems(full([], { hops: [proxy] }))).toEqual(["the hop tox is a proxy, and IPv6 needs routers"]);
    expect(hostProblems({ name: "t", hops: [], fabric: {} as NonNullable<Topology["fabric"]>, faults: [timed({ kind: "link-down" }, 1, 2)] })).toEqual([expect.stringContaining("a fabric has no host parts")]);
    const late = "the start and the end are not two times in sequence";
    expect(hostProblems(full([timed({ kind: "link-down" }, 2, 2)]))).toEqual([`link-down: ${late}`]);
    expect(hostProblems(full([timed({ kind: "link-down" }, -1, 2)]))).toEqual([`link-down: ${late}`]);
  });

  it("names two faults that change one part at the same time, and takes two parts at the same time", () => {
    const down: HostFault = { kind: "link-down" };
    const lease: HostFault = { kind: "lease", form: "silent" };
    expect(hostProblems(full([timed(down, 1, 5), timed(lease, 4, 6)]))).toEqual(["link-down and lease change the network of the client at the same time"]);
    expect(hostProblems(full([timed(down, 1, 5), timed(lease, 5, 6)]))).toEqual([]);
    // the client cannot tell its neighbors of its address through a link that is down
    expect(hostProblems(full([timed(down, 1, 5), timed({ kind: "address-conflict", sibling: "twin" }, 2, 4)]))).toEqual(["link-down and address-conflict change the network of the client at the same time"]);
    expect(hostProblems(full([timed(down, 1, 5), timed({ kind: "sibling", sibling: "dns", fault: "silence" }, 1, 5), timed({ kind: "clock", offset: s(9) }, 1, 5)]))).toEqual([]);
  });

  it("names the part of two faults that overlap, for each part of a host", () => {
    const both = (first: HostFault, second: HostFault) => hostProblems(full([timed(first, 1, 5), timed(second, 4, 6)], { host: { ...full([]).host, radio: { ssid: "lab", passphrase: "lab-passphrase", signal: -50 } } }));
    const silence = (sibling: string): HostFault => ({ kind: "sibling", sibling, fault: "silence" });
    const slow: HostFault = { kind: "sibling-netem", sibling: "dns", netem: "delay 1ms" };
    const clock: HostFault = { kind: "clock", offset: s(9) };
    const radio: HostFault = { kind: "radio", fault: { form: "refused" } };
    const overlap = (first: string, second: string, part: string) => [`${first} and ${second} change ${part} at the same time`];
    expect(both({ kind: "ipv6", form: "no-route" }, { kind: "link-down" })).toEqual(overlap("ipv6", "link-down", "the network of the client"));
    expect(both(silence("dns"), silence("dns"))).toEqual(overlap("sibling", "sibling", "the sibling dns (sibling)"));
    expect(both(slow, slow)).toEqual(overlap("sibling-netem", "sibling-netem", "the sibling dns (sibling-netem)"));
    expect(both(clock, clock)).toEqual(overlap("clock", "clock", "the clock of the client"));
    expect(both(radio, radio)).toEqual(overlap("radio", "radio", "the radio of the client"));
    for (const [first, second] of [[silence("dns"), silence("twin")], [silence("dns"), slow], [clock, radio]] as const) expect(both(first, second)).toEqual([]);
    // the sequence of the list has no effect: the second fault here ends when the first one starts
    expect(hostProblems(full([timed(clock, 5, 6), timed(clock, 1, 5)]))).toEqual([]);
  });

  it("takes each value at the limit of its range, and refuses the next value", () => {
    const radio = (more: object) => hostProblems({ name: "t", hops: [GW], host: { radio: { ssid: "lab", passphrase: "lab-passphrase", signal: -50, ...more } } });
    for (const good of [{ signal: -1 }, { signal: -100 }, { ssid: "a" }, { ssid: "a".repeat(32) }, { passphrase: "a".repeat(8) }, { passphrase: "~".repeat(63) }]) expect(radio(good), JSON.stringify(good)).toEqual([]);
    for (const signal of [0, 1, -101, -50.5]) expect(radio({ signal }), String(signal)).toEqual(["the signal of the access point is not a whole number from -100 to -1 dBm"]);
    for (const ssid of ["", "a".repeat(33), "a b", " ab", "ab "]) expect(radio({ ssid }), ssid).toEqual(["the name of the access point is not 1 to 32 letters, digits, dots or lines"]);
    for (const passphrase of ["a".repeat(7), "a".repeat(64), ' "abcdefgh', 'abcdefgh"']) expect(radio({ passphrase }), passphrase).toEqual(["the passphrase of the access point is not 8 to 63 characters with no space and no quote"]);
    // the least lease of dnsmasq, and a fault from the start of the play
    expect(hostProblems({ name: "t", hops: [GW], host: { dhcp: { lease: s(120) } }, faults: [timed({ kind: "link-down" }, 0, 1)] })).toEqual([]);
  });

  it("gives no problem for a topology that does not use the part of a rule", () => {
    const proxy = { name: "tox", kind: "proxy" } as unknown as Topology["hops"][number];
    expect(hostProblems({ name: "t", hops: [proxy] })).toEqual([]);
    expect(hostProblems(full([timed({ kind: "ipv6", form: "no-route" }, 1, 2)], { hops: [] }))).toEqual([]);
    const fabric = {} as NonNullable<Topology["fabric"]>;
    expect(hostProblems({ name: "t", hops: [], fabric })).toEqual([]);
    expect(hostProblems({ name: "t", hops: [], fabric, host: {} })).toEqual([expect.stringContaining("a fabric has no host parts")]);
  });

  it("refuses a cell whose topology has timed faults or a problem of a host part", () => {
    const cell = (topology: Topology) => ({ name: "one", target: {}, sysctls: {}, probe: {}, topology }) as unknown as Cell;
    expect(environmentProblems(cell(HOST_TOPOLOGIES.link))).toEqual(["one: a cell applies its own fault, and playFaults applies the host faults of a topology"]);
    expect(environmentProblems(cell({ name: "t", hops: [GW], host: { dhcp: { lease: s(1) } } }))).toEqual([expect.stringContaining("one: the topology: the lease of the DHCP server")]);
    expect(environmentProblems(cell({ name: "t", hops: [GW], host: { ipv6: true } }))).toEqual([]);
  });

  it("knows the place of a sibling", () => {
    expect([{ sibling: "dns" }, { hop: "gw", toward: "client" } as const, "client" as const, undefined].map(isSiblingPlace)).toEqual([true, false, false, false]);
  });
});

describe("the sequence of the starts and the ends", () => {
  it("is in time order, with each end after its start and before a start at the same instant", () => {
    const times = fc.array(fc.tuple(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 1, max: 20 })), { maxLength: 8 });
    fc.assert(
      fc.property(times, (pairs) => {
        const faults = pairs.map(([start, length], at) => timed({ kind: "sibling", sibling: String(at), fault: "blackhole" }, start, start + length));
        const edges = faultEdges(faults);
        expect(edges.length).toBe(2 * faults.length);
        for (const [at, edge] of edges.entries()) {
          const next = edges[at + 1];
          if (next !== undefined) expect(edge.at < next.at || (edge.at === next.at && !(edge.state === "on" && next.state === "off"))).toBe(true);
        }
        for (const { fault } of faults) expect(edges.filter((edge) => edge.fault === fault).map((edge) => edge.state)).toEqual(["on", "off"]);
      }),
      { seed: 185, numRuns: 200 },
    );
  });
});

describe("the sequence of faults at one instant", () => {
  it("keeps the sequence of the list, and gives no number for a time that is not a time", () => {
    const faults = ["a", "b", "c"].map((sibling) => timed({ kind: "sibling", sibling, fault: "blackhole" }, 1, 2));
    expect(faultEdges(faults).map(({ state, fault }) => `${"sibling" in fault && fault.sibling} ${state}`)).toEqual(["a on", "b on", "c on", "a off", "b off", "c off"]);
    const weight = { value: 1, unit: "B" } as unknown as Quantity;
    expect(faultEdges([{ fault: { kind: "link-down" }, start: weight, end: weight }]).map(({ at }) => at)).toEqual([Number.NaN, Number.NaN]);
  });
});

describe("the commands of the host faults", () => {
  it("write the offset of the clock as 8 bytes, and the file keeps its length", () => {
    expect(clockOffset({ value: -3, unit: "s" })).toBe(-3_000_000_000n);
    const dir = mkdtempSync(join(tmpdir(), "harness-clock-"));
    try {
      const path = join(dir, "clock");
      writeFileSync(path, Buffer.alloc(8, 255));
      // the bytes 0, 10, 37 (%) and 92 (\) have a meaning for a shell or for printf
      for (const offset of [0n, -1n, 0x0a25_5c00_2700_0a25n, -259_200_000_000_000n]) {
        const [program, ...args] = clockWrite(path, offset);
        execFileSync(program!, args);
        const bytes = readFileSync(path);
        expect([bytes.length, bytes.readBigInt64LE()]).toEqual([8, offset]);
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("bring a link back with the routes that a command set, and leave the routes of the kernel to the kernel", () => {
    const state = {
      routes: "default via 10.0.0.2 \n10.0.0.0/16 proto kernel scope link src 10.0.0.3 \n10.9.0.0/16 via 10.0.0.4 linkdown ",
      addresses6: "7: eth0    inet6 fd5e:a6b1:0:0::1/64 scope global nodad \\       valid_lft forever preferred_lft forever",
      routes6: "fd5e:a6b1::/64 proto kernel metric 256 pref medium\ndefault via fe80::1 proto ra metric 1024 expires 598sec\ndefault via fd5e:a6b1:0:0::2 metric 2048 pref medium",
    };
    expect(linkUpCommands("eth0", state).map((command) => command.join(" "))).toEqual([
      "ip link set dev eth0 up",
      "ip -4 route replace default via 10.0.0.2 dev eth0",
      "ip -4 route replace 10.9.0.0/16 via 10.0.0.4 dev eth0",
      "ip -6 addr replace fd5e:a6b1:0:0::1/64 dev eth0 nodad",
      "ip -6 route replace default via fd5e:a6b1:0:0::2 metric 2048 pref medium dev eth0",
    ]);
    expect(linkUpCommands("eth0", { routes: "", addresses6: "", routes6: "" })).toEqual([["ip", "link", "set", "dev", "eth0", "up"]]);
  });

  it("give each network of a chain a prefix, and each router a route to each network that it is not on", () => {
    expect([ipv6Network(0), ipv6Address(0, "near"), ipv6Address(1, "far"), ipv6Address(1, 0)]).toEqual(["fd5e:a6b1:0:0::/64", "fd5e:a6b1:0:0::1", "fd5e:a6b1:0:1::2", "fd5e:a6b1:0:1::10"]);
    expect(ipv6AddressCommands("eth0", "fd00::1").map((command) => command.join(" "))).toEqual([
      "sysctl -q -w net.ipv6.conf.all.disable_ipv6=0 net.ipv6.conf.eth0.disable_ipv6=0",
      "ip -6 addr replace fd00::1/64 dev eth0 nodad",
    ]);
    expect(ipv6HostRoute("eth0", "fd00::2").join(" ")).toBe("default via fd00::2 dev eth0 metric 2048");
    expect(ipv6RouterRoutes(0, 2)).toEqual([]);
    // the middle router of three has one network on each side that it does not join
    expect(ipv6RouterRoutes(1, 4).map((command) => command.join(" "))).toEqual([
      "ip -6 route replace fd5e:a6b1:0:0::/64 via fd5e:a6b1:0:1::1",
      "ip -6 route replace fd5e:a6b1:0:3::/64 via fd5e:a6b1:0:2::2",
    ]);
  });

  it("give the router of a lease, and an address that no host has", () => {
    expect((["good", "no-router", "dead-router"] as const).map((form) => leaseRouter(form, "10.0.0.2", "10.0.0.9"))).toEqual(["10.0.0.2", "none", "10.0.0.9"]);
    expect([deadAddress("172.18.0.0/16"), deadAddress("192.168.16.0/20"), deadAddress("10.0.0.16/28")]).toEqual(["172.18.255.254", "192.168.31.254", "10.0.0.30"]);
    expect([deadAddress("10.255.0.0/16"), deadAddress("128.0.0.0/1")]).toEqual(["10.255.255.254", "255.255.255.254"]);
    for (const wrong of ["fd00::/64", "10.0.0.0/30", "10.0.0.0", "10.0.0.300/24", "10.0.0/24", "10.0.0.0.0/24", "10.0.x.0/24", "10.0.-1.0/24", "10.0.0.5.5/24", "0.0.0.0/0", "10.0.0.0/8.5"])
      expect(() => deadAddress(wrong), wrong).toThrow(new RangeError(`deadAddress: ${wrong} is not a subnet of IPv4 with 14 hosts or more.`));
  });
});
