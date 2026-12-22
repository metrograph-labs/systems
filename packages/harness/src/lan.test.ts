import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LAN_FAULTS,
  LAN_ROUTER,
  SAMPLE_LAN,
  lanFaultCommands,
  lanFaultProblems,
  lanHosts,
  lanProblems,
  lanReach,
  lanReachProblems,
  lanRecordProblems,
  lanScripts,
  lanTopology,
  openLanLab,
  runLanFault,
  type Lan,
  type LanFault,
  type LanFaultKind,
  type LanLab,
  type LanReach,
} from "./lan.ts";

const code = { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false };

/** This function gives the sample with one guest changed. */
const withGuest = (name: string, change: Partial<Lan["guests"][number]>): Lan => ({
  ...SAMPLE_LAN,
  guests: SAMPLE_LAN.guests.map((guest) => (guest.name === name ? { ...guest, ...change } : guest)),
});

describe("the problems of a site", () => {
  it("takes the sample", () => {
    expect(lanProblems(SAMPLE_LAN)).toEqual([]);
    expect(lanHosts(SAMPLE_LAN)).toEqual(["alpha", "beta", "desk"]);
  });

  it.each<readonly [string, Lan, string]>([
    ["a guest outside its network", withGuest("web", { address: "192.0.2.12" }), "the address 192.0.2.12 of web is not in the network servers"],
    ["the broadcast address", withGuest("web", { address: "198.51.100.255" }), "the address 198.51.100.255 of web is not in the network servers"],
    ["a text that is not an address", withGuest("web", { address: "198.51.100.012" }), "the guest web has the address 198.51.100.012, not an IPv4 address"],
    ["the address of the router", withGuest("web", { address: "198.51.100.1" }), "two parts have the address 198.51.100.1"],
    ["an unknown network", withGuest("web", { network: "guests" }), "the guest web is in the unknown network guests"],
    ["a guest with the name of a host", withGuest("web", { name: "alpha" }), "two parts have the name alpha"],
    ["a guest with the name of a part of the lab", withGuest("web", { name: "switch" }), "the name switch belongs to a part of the lab"],
    ["a name that a shell reads", withGuest("web", { name: "web; reboot" }), 'the name "web; reboot" is not lower-case letters, digits and hyphens'],
    ["a rule with an unknown network", { ...SAMPLE_LAN, allow: [{ from: "home", to: "away" }] }, "a rule names the unknown network away"],
    ["one guest", { ...SAMPLE_LAN, guests: SAMPLE_LAN.guests.slice(0, 1) }, "a site has two guests or more"],
    ["one VLAN for two networks", { ...SAMPLE_LAN, networks: SAMPLE_LAN.networks.map((each) => ({ ...each, vlan: each.name === "jobs" ? 20 : each.vlan })) }, "two networks have the VLAN 20"],
    ["a VLAN above the limit", { ...SAMPLE_LAN, networks: SAMPLE_LAN.networks.map((each) => ({ ...each, vlan: each.name === "jobs" ? 4095 : each.vlan })) }, "the network jobs has the VLAN 4095, not 1 to 4094"],
    ["a router with no prefix", { ...SAMPLE_LAN, networks: SAMPLE_LAN.networks.map((each) => ({ ...each, router: each.name === "jobs" ? "203.0.113.1" : each.router })) }, "the network jobs has the router 203.0.113.1, not an address of a machine with a prefix from 8 to 30"],
    [
      "two networks that overlap",
      { ...SAMPLE_LAN, networks: [...SAMPLE_LAN.networks, { name: "wide", vlan: 40, router: "192.0.0.9/16" }] },
      "the networks home and wide overlap",
    ],
  ])("refuses %s", (_, lan, problem) => {
    expect(lanProblems(lan)).toContain(problem);
  });

  it("refuses to open a site with a problem before it builds an image", async () => {
    await expect(openLanLab({ lan: withGuest("web", { network: "guests" }), code })).rejects.toThrow(RangeError);
  });
});

describe("the law of a site", () => {
  it("gives each network its own guests, and the rules one direction", () => {
    expect(lanReach(SAMPLE_LAN)).toEqual({
      store: ["database", "web"],
      database: ["store", "web"],
      "job-one": ["job-two"],
      web: ["store", "database"],
      "job-two": ["job-one"],
      laptop: ["store", "database", "job-one", "web", "job-two"],
    });
  });

  it("keeps the network inside a host when its cable is cut, and not when the host is lost", () => {
    const cut = lanReach(SAMPLE_LAN, { kind: "partition", host: "alpha" });
    expect(cut).toEqual({ store: ["database"], database: ["store"], "job-one": [], web: [], "job-two": [], laptop: ["web", "job-two"] });
    expect(lanReach(SAMPLE_LAN, { kind: "host-cut", host: "alpha" })).toEqual({ ...cut, store: [], database: [] });
  });

  it("keeps each network when the router is lost, and no pair of networks", () => {
    for (const kind of LAN_FAULTS) expect(lanReach(SAMPLE_LAN, { kind, host: LAN_ROUTER })).toEqual({ ...lanReach(SAMPLE_LAN), laptop: [] });
  });

  // Two properties of each site: a fault adds no pair, and a lost host has no more pairs than its cut cable.
  it("gives no pair that the whole site does not have, for each fault of each host", () => {
    const pairs = (reach: LanReach): string[] => Object.entries(reach).flatMap(([from, names]) => names.map((to) => `${from} ${to}`));
    const all = new Set(pairs(lanReach(SAMPLE_LAN)));
    for (const host of [...lanHosts(SAMPLE_LAN), LAN_ROUTER]) {
      const cut = new Set(pairs(lanReach(SAMPLE_LAN, { kind: "partition", host })));
      const lost = pairs(lanReach(SAMPLE_LAN, { kind: "host-cut", host }));
      expect(cut.size).toBeLessThan(all.size);
      expect([...cut].filter((pair) => !all.has(pair))).toEqual([]);
      expect(lost.filter((pair) => !cut.has(pair))).toEqual([]);
    }
  });

  it("names each difference between the law and the lab, in the two directions", () => {
    const law = lanReach(SAMPLE_LAN);
    expect(lanReachProblems(law, law)).toEqual([]);
    expect(lanReachProblems(law, { ...law, store: ["web", "laptop"] })).toEqual(["store does not reach database", "store reaches laptop"]);
    expect(lanReachProblems({ store: [] }, {})).toEqual(["the lab has no measure from store"]);
  });
});

describe("the parts of the lab", () => {
  const scripts = lanScripts(SAMPLE_LAN);

  it("has a script for the switch, the router, each host and each guest", () => {
    expect(Object.keys(scripts)).toEqual(["switch", "router", "alpha", "beta", "desk", ...SAMPLE_LAN.guests.map((guest) => guest.name)]);
  });

  it.each(Object.keys(scripts))("the script of %s parses", (name) => {
    expect(() => execFileSync("sh", ["-n"], { input: scripts[name], stdio: ["pipe", "pipe", "pipe"] })).not.toThrow();
  });

  it("puts only the VLANs of a host on its trunk", () => {
    expect(scripts["switch"]).toContain("bridge vlan add dev eth2 vid 20\nbridge vlan add dev eth2 vid 30\n");
    expect(scripts["switch"]).toContain("ip link set eth4 master br0\nbridge vlan add dev eth4 vid 10\nip link set eth4 up\n");
    expect(scripts["desk"]).toContain("bridge vlan add dev eth2 vid 10 pvid untagged\n");
  });

  it("gives the router a rule for each permitted pair, and it refuses each other pair", () => {
    const lines = scripts["router"]!.split("\n");
    expect(lines).toContain("iptables -P FORWARD DROP");
    expect(lines.filter((line) => line.includes("--ctstate NEW"))).toEqual([
      "iptables -A FORWARD -i lan10 -o lan20 -m conntrack --ctstate NEW -j ACCEPT",
      "iptables -A FORWARD -i lan10 -o lan30 -m conntrack --ctstate NEW -j ACCEPT",
    ]);
    expect(lines.indexOf("iptables -P FORWARD DROP")).toBeLessThan(lines.indexOf("ip link set eth1 up"));
  });

  it("gives containerlab a cable for each port that a script uses, one time", () => {
    const yaml = lanTopology("lan-1", "/tmp/lan", "loom-harness:0123456789ab", SAMPLE_LAN);
    const ends = [...yaml.matchAll(/endpoints: \["([^"]+)", "([^"]+)"\]/g)].flatMap((found) => [found[1]!, found[2]!]);
    expect(new Set(ends).size).toBe(ends.length);
    const used = Object.entries(scripts).flatMap(([name, text]) => [...new Set([...text.matchAll(/\beth\d+\b/g)].map((found) => `${name}:${found[0]}`))]);
    expect([...ends].sort()).toEqual(used.sort());
    expect(yaml).toContain("        - /tmp/lan/router.sh:/lan/setup.sh:ro\n      sysctls:\n        net.ipv4.ip_forward: 1\n");
  });
});

describe("a fault of a LAN lab", () => {
  it("names each other kind and each unknown host", () => {
    expect(lanFaultProblems(SAMPLE_LAN, { kind: "none" })).toEqual([]);
    expect(lanFaultProblems(SAMPLE_LAN, { kind: "host-cut", host: LAN_ROUTER })).toEqual([]);
    expect(lanFaultProblems(SAMPLE_LAN, { kind: "partition", host: "gamma" })).toEqual(["the site has no host gamma"]);
    expect(lanFaultProblems(SAMPLE_LAN, { kind: "delay", host: "alpha" } as unknown as LanFault)).toEqual(["a LAN lab does not apply the kind delay. It applies host-cut, partition and the control none."]);
  });

  it("takes the port of the switch down for a cut cable, and each port of the host for a lost host", () => {
    const text = (fault: LanFault, state: "down" | "up") => lanFaultCommands(SAMPLE_LAN, fault, state).map((each) => `${each.part}: ${each.argv.join(" ")}`);
    expect(text({ kind: "partition", host: "beta" }, "down")).toEqual(["switch: ip link set eth3 down"]);
    expect(text({ kind: "host-cut", host: "beta" }, "down")).toEqual(["beta: ip link set eth1 down", "beta: ip link set eth2 down", "beta: ip link set eth3 down"]);
    expect(text({ kind: "host-cut", host: "beta" }, "up")).toEqual(["beta: ip link set eth1 up", "beta: ip link set eth2 up", "beta: ip link set eth3 up"]);
    expect(text({ kind: "host-cut", host: LAN_ROUTER }, "down")).toEqual(["switch: ip link set eth1 down"]);
  });

  /** This function gives a lab with no container. It answers with the law of the fault that its commands applied. */
  const falseLab = (applies: boolean, fault: LanFault, commands: string[]): LanLab => {
    let down = false;
    return {
      lan: SAMPLE_LAN,
      code,
      image: { tag: "loom-harness:0123456789ab" },
      containerlab: "0.82.0",
      substrate: {} as LanLab["substrate"],
      run: async ({ part, argv }) => {
        commands.push(`${part} ${argv.join(" ")}`);
        down = applies && argv.at(-1) === "down";
        return "";
      },
      reach: async () => lanReach(SAMPLE_LAN, down ? fault : { kind: "none" }),
      close: async () => undefined,
    };
  };
  const pinned = { image: { tag: `alpine:3.23@sha256:${"a".repeat(64)}` } };

  it("applies the fault, measures, clears it and waits for the whole site", async () => {
    const fault: LanFault = { kind: "partition", host: "alpha" };
    const commands: string[] = [];
    const record = await runLanFault(falseLab(true, fault, commands), fault);
    expect(commands).toEqual(["switch ip link set eth2 down", "switch ip link set eth2 up"]);
    expect(record.measured).toEqual(lanReach(SAMPLE_LAN, fault));
    expect(lanRecordProblems({ ...record, ...pinned })).toEqual([]);
  });

  it.each(LAN_FAULTS)("gives a record with problems for a %s that does nothing", async (kind) => {
    const fault: LanFault = { kind, host: "alpha" };
    const record = await runLanFault(falseLab(false, fault, []), fault);
    expect(lanRecordProblems({ ...record, ...pinned })).toContain("store reaches web");
  });

  it("clears the fault when the measure fails", async () => {
    const fault: LanFault = { kind: "partition", host: "beta" };
    const commands: string[] = [];
    const lab: LanLab = { ...falseLab(true, fault, commands), reach: () => Promise.reject(new Error("no echo")) };
    await expect(runLanFault(lab, fault)).rejects.toThrow("no echo");
    expect(commands.at(-1)).toBe("switch ip link set eth3 up");
  });

  it("refuses a fault with a problem before a command starts", async () => {
    const commands: string[] = [];
    const fault: LanFault = { kind: "partition", host: "gamma" };
    await expect(runLanFault(falseLab(true, fault, commands), fault)).rejects.toThrow(RangeError);
    expect(commands).toEqual([]);
  });

  it("refuses a record with no pin", () => {
    const law = lanReach(SAMPLE_LAN);
    expect(lanRecordProblems({ code: { ...code, dirty: true }, image: { tag: "loom-harness:latest" }, expected: law, measured: law })).toHaveLength(2);
  });
});

describe("the rig record", () => {
  it("the rig systems.lan of docs/rigs.json names the fault of the map for the kinds of the lab", () => {
    const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
    const rig = (JSON.parse(text) as { readonly rigs: readonly { readonly id: string; readonly runs?: readonly string[]; readonly cells: readonly { readonly fault: readonly string[] }[] }[] }).rigs.find((each) => each.id === "systems.lan");
    expect(rig?.runs).toEqual(["ci:fabric.yml"]);
    // The map of the rigs has no node loss in a fabric, because no node loses its power. Each kind of the lab is a partition there.
    const named: Readonly<Record<LanFaultKind, string>> = { "host-cut": "partition", partition: "partition" };
    expect(rig?.cells.flatMap((cell) => cell.fault)).toEqual([...new Set(LAN_FAULTS.map((kind) => named[kind]))]);
  });
});
