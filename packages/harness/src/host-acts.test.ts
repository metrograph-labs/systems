import { describe, expect, it } from "vitest";
import type { LabParts } from "./acts.ts";
import { labActs } from "./acts.ts";
import type { HostPlaces } from "./host-acts.ts";
import { leaseOf, playFaults, takeLease } from "./host-acts.ts";
import type { HostFault, TimedFault } from "./host-faults.ts";

const INJECT = "/opt/harness/inject";
const SERVICE = "/opt/services/service.sh";

/** This function gives the acts of a lab with each host part, and the log of each command with its place. The clock of its kernel goes up by 1 at each read. */
const labOf = ({ lease = "lease ip=10.0.0.3 router=10.0.0.2 dns=none", host = true, clock = "" } = {}) => {
  const log: string[] = [];
  let now = 0;
  const exec = (place: string) => async (argv: readonly string[]) => {
    if (argv[0] === "awk") return clock === "" ? String((now += 1)) : clock;
    log.push(`${place}: ${argv.join(" ")}`);
    if (argv[0] === INJECT) return '{"t0":5,"t1":9}';
    if (argv[0] === SERVICE && argv[1] === "lease") return lease;
    if (argv.includes("route") && argv.includes("show")) return argv[1] === "-4" ? "default via 10.0.0.2" : "default via fd00::2 metric 2048";
    return argv.includes("addr") && argv.includes("show") ? "7: eth0 inet6 fd00::1/64 scope global" : "";
  };
  const offsets: bigint[] = [];
  const places: HostPlaces = {
    clientIp: "10.0.0.3",
    async sibling(name) {
      if (name !== "twin") throw new Error(`the lab has no sibling ${name}`);
      return { exec: exec("twin"), device: "eth7", peer: "10.0.0.3" };
    },
    services: exec("services"),
    dhcp: { exec: exec("dhcp"), router: "10.0.0.2", dead: "10.0.255.254", lease: 3600 },
    notices: exec("notices"),
    route6: ["default", "via", "fd00::2", "dev", "eth0", "metric", "2048"],
    async clock(offset) {
      offsets.push(offset);
    },
  };
  const parts: LabParts = {
    target: { image: "t", port: 1, ready: "" },
    server: exec("server"),
    client: exec("client"),
    injector: exec("injector"),
    targetAdmin: async () => exec("admin"),
    targetIp: "10.0.1.2",
    targetPeer: "10.0.1.3",
    devices: { client: "eth0", target: "eth9" },
    hops: [],
    ...(host ? { host: places } : {}),
  };
  return { acts: labActs(parts), log, offsets, places };
};

/** This function applies a fault, and gives the commands of its start and of its end. */
const commandsOf = async (fault: HostFault): Promise<{ on: string[]; off: string[] }> => {
  const { acts, log } = labOf();
  await acts.applyFault(fault);
  const on = log.splice(0);
  await acts.liftFault(fault);
  return { on, off: log };
};

describe("the acts of the host faults", () => {
  it("takes the link of the client down, and brings back the addresses and the routes that it read", async () => {
    expect(await commandsOf({ kind: "link-down" })).toEqual({
      on: ["client: ip -4 route show dev eth0", "client: ip -6 -o addr show dev eth0 scope global", "client: ip -6 route show dev eth0", "client: ip link set dev eth0 down"],
      off: ["client: ip link set dev eth0 up", "client: ip -4 route replace default via 10.0.0.2 dev eth0", "client: ip -6 addr replace fd00::1/64 dev eth0 nodad", "client: ip -6 route replace default via fd00::2 metric 2048 dev eth0"],
    });
  });

  it("refuses a second start and a second end of a link that is down", async () => {
    const { acts } = labOf();
    await expect(acts.liftFault({ kind: "link-down" })).rejects.toThrow("is not down");
    await acts.applyFault({ kind: "link-down" });
    await expect(acts.applyFault({ kind: "link-down" })).rejects.toThrow("is down already");
    await acts.liftFault({ kind: "link-down" });
    await acts.applyFault({ kind: "link-down" });
  });

  it("gives a sibling the address of the client, and the owner of the address tells its neighbors", async () => {
    expect(await commandsOf({ kind: "address-conflict", sibling: "twin" })).toEqual({
      on: ["twin: ip addr replace 10.0.0.3/32 dev eth7", "twin: arping -U -c 1 -I eth7 10.0.0.3"],
      off: ["twin: ip addr del 10.0.0.3/32 dev eth7", "client: arping -U -c 1 -I eth0 10.0.0.3"],
    });
  });

  it("puts a network fault, a silence and netem at a sibling, and at no other place", async () => {
    expect(await commandsOf({ kind: "sibling", sibling: "twin", fault: "blackhole" })).toEqual({ on: [`twin: ${INJECT} blackhole 10.0.0.3`], off: [`twin: ${INJECT} clear 10.0.0.3`] });
    expect(await commandsOf({ kind: "sibling", sibling: "twin", fault: "silence" })).toEqual({ on: [`twin: ${INJECT} silence`], off: [`twin: ${INJECT} clear-silence`] });
    expect(await commandsOf({ kind: "sibling-netem", sibling: "twin", netem: "delay 500ms" })).toEqual({ on: [`twin: ${INJECT} netem eth7 delay 500ms`], off: [`twin: ${INJECT} clear-netem eth7`] });
  });

  it("gives each form of a lease, and the client starts its interface again each time", async () => {
    const ask = `services: ${SERVICE} lease eth0`;
    const good = `dhcp: ${SERVICE} dhcp 10.0.0.3 10.0.0.2 3600`;
    expect(await commandsOf({ kind: "lease", form: "no-router" })).toEqual({ on: [`dhcp: ${SERVICE} dhcp 10.0.0.3 none 3600`, ask], off: [good, ask] });
    expect(await commandsOf({ kind: "lease", form: "dead-router" })).toEqual({ on: [`dhcp: ${SERVICE} dhcp 10.0.0.3 10.0.255.254 3600`, ask], off: [good, ask] });
    const { acts, log } = labOf({ lease: "udhcpc: no lease, failing" });
    await acts.applyFault({ kind: "lease", form: "silent" });
    expect(log).toEqual([`dhcp: ${SERVICE} stop dhcp`, ask]);
  });

  it("throws when the client does not have the outcome of the form of its lease", async () => {
    expect(leaseOf("udhcpc: started\nlease ip=1.2.3.4 router=none dns=none\n")).toBe("lease ip=1.2.3.4 router=none dns=none");
    await expect(takeLease(labOf({ lease: "udhcpc: no lease, failing" }).places, "eth0", "good")).rejects.toThrow("the client got no lease from a DHCP server of the form good");
    await expect(takeLease(labOf().places, "eth0", "silent")).rejects.toThrow("the client got the lease ip=10.0.0.3");
  });

  it("takes the route of IPv6 away, or starts a false router and waits until the client has its route", async () => {
    const route = "default via fd00::2 dev eth0 metric 2048";
    expect(await commandsOf({ kind: "ipv6", form: "no-route" })).toEqual({ on: [`client: ip -6 route del ${route}`], off: [`client: ip -6 route replace ${route}`] });
    expect(await commandsOf({ kind: "ipv6", form: "false-router" })).toEqual({
      on: [`notices: ${SERVICE} notices`, `services: ${SERVICE} await on`],
      off: [`notices: ${SERVICE} stop notices`, `services: ${SERVICE} await off`],
    });
  });

  it("moves the clock of the client by the offset, and back to 0", async () => {
    const { acts, offsets } = labOf();
    const fault: HostFault = { kind: "clock", offset: { value: -3, unit: "s" } };
    await acts.applyFault(fault);
    await acts.liftFault(fault);
    expect(offsets).toEqual([-3_000_000_000n, 0n]);
  });

  it("throws for a tier with no host part, and for a kernel that gives no time", async () => {
    const { acts } = labOf({ host: false });
    await expect(acts.applyFault({ kind: "clock", offset: { value: 1, unit: "s" } })).rejects.toThrow("the lab has no part for the host fault clock");
    await expect(acts.applyFault({ kind: "address-conflict", sibling: "twin" })).rejects.toThrow("no part for the host fault address-conflict");
    await expect(acts.fault("blackhole", { sibling: "twin" })).rejects.toThrow("a lab of this tier has no sibling twin");
    await expect(labOf().acts.fault("blackhole", { sibling: "other" })).rejects.toThrow("the lab has no sibling other");
    await expect(labOf({ clock: "no clock" }).acts.applyFault({ kind: "link-down" })).rejects.toThrow("gives no time of the kernel");
  });
});

describe("the play of timed faults", () => {
  it("applies and lifts each fault in sequence, no earlier than its time, and reads the client after each act", async () => {
    const ms = (value: number) => ({ value, unit: "ms" as const });
    const faults: TimedFault[] = [
      { fault: { kind: "ipv6", form: "no-route" }, start: ms(60), end: ms(80) },
      { fault: { kind: "link-down" }, start: ms(10), end: ms(30) },
    ];
    const { acts, log } = labOf();
    const reads: string[] = [];
    const started = performance.now();
    const played = await playFaults(acts, faults, async (edge) => {
      // a timer of Node can be 1 ms early
      expect(performance.now() - started).toBeGreaterThanOrEqual(edge.at * 1000 - 1);
      reads.push(`${edge.fault.kind} ${edge.state} after ${log.at(-1)!.split(" ").slice(1, 5).join(" ")}`);
    });
    expect(reads).toEqual(["link-down on after ip link set dev", "link-down off after ip -6 route replace", "ipv6 on after ip -6 route del", "ipv6 off after ip -6 route replace"]);
    expect(played.map(({ t0, t1 }) => [t0, t1])).toEqual([[1, 2], [3, 4], [5, 6], [7, 8]]);
    expect(await playFaults(acts, [])).toEqual([]);
  });
});
