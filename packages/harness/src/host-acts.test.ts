import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LabParts } from "./acts.ts";
import { labActs } from "./acts.ts";
import type { HostPlaces } from "./host-acts.ts";
import { CLOCK_COMMAND, playFaults, takeLease } from "./host-acts.ts";
import type { HostFault, TimedFault } from "./host-faults.ts";

/** A test can replace the timer of Node. With no replacement, the timer is the true one. */
const timer = vi.hoisted((): { early?: (ms: number) => void } => ({}));
vi.mock("node:timers/promises", async (original) => {
  const timers = await original<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: async (ms: number) => (timer.early === undefined ? timers.setTimeout(ms) : timer.early(ms)) };
});

const INJECT = "/opt/harness/inject";
const LEASE = "lease deconfig ip=none mask=none router=none dns=none\nlease bound ip=10.0.0.3 mask=16 router=10.0.0.2 dns=none";
const NO_LEASE = "udhcpc: no lease, failing";

/** This function gives the acts of a lab with each host part, and the log of each command with its place. The clock of its kernel goes up by 1 at each read. */
const labOf = ({ lease = LEASE, host = true, clock = "", without = [] as ReadonlyArray<keyof HostPlaces> } = {}) => {
  const log: string[] = [];
  let now = 0;
  const exec = (place: string) => async (argv: readonly string[]) => {
    if (argv[0] === "awk") return clock === "" ? String((now += 1)) : clock;
    log.push(`${place}: ${argv.join(" ")}`);
    if (argv[0] === "wpa_cli") return "wpa_state=COMPLETED\n";
    if (argv[0] === "iw") return argv.at(-1) === "link" ? `Connected to 02:00:00:00:00:00 (on wlan0)\n\tsignal: ${signal} dBm\n` : "BSS 02:00:00:00:00:00(on wlan0)\n\tSSID: lab\n\t\t * channel utilisation: 26/255\n";
    if (argv[0] === INJECT) return '{"t0":5,"t1":9}';
    if (argv[0] === "sh") {
      const path = argv.at(-1)!;
      if (path.endsWith("/stat")) return stopped.has(path) ? "" : "41 (server) S 1 1";
      if (path.endsWith("lease.sh")) return lease;
      const name = path.replace("/run/harness/", "").replace(".pid", "");
      return servers.has(name) ? (name === "dhcp" ? "41" : "42") : "";
    }
    if (argv[0] === "kill") stopped.add(`/proc/${argv.at(-1)}/stat`);
    if (argv[0] === "dnsmasq") servers.add("dhcp");
    if (argv[0] === "radvd") servers.add("notices");
    if (argv[0] === "rm" && argv[2]!.endsWith(".pid")) servers.delete(argv[2]!.replace("/run/harness/", "").replace(".pid", ""));
    if (argv.includes("ra")) return servers.has("notices") ? "default via fe80::9 proto ra metric 1024" : "";
    if (argv.includes("route") && argv.includes("show")) return argv[1] === "-4" ? "default via 10.0.0.2" : "default via fd00::2 metric 2048";
    return argv.includes("addr") && argv.includes("show") ? "7: eth0 inet6 fd00::1/64 scope global" : "";
  };
  /** These are the servers of the services image that operate. */
  const servers = new Set<string>();
  const stopped = new Set<string>();
  const offsets: bigint[] = [];
  let signal = 0;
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
    radio: {
      ap: exec("ap"),
      part: { ssid: "lab", passphrase: "lab-passphrase", signal: -50 },
      async signal(dbm) {
        signal = dbm;
        log.push(`signal ${dbm}`);
      },
    },
  };
  for (const part of without) delete (places as { -readonly [Part in keyof HostPlaces]?: HostPlaces[Part] })[part];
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
    const started = async (fault: HostFault) => {
      const { on, off } = await commandsOf(fault);
      return [on, off].map((commands) => commands.filter((line) => /dnsmasq/.test(line)).map((line) => /--dhcp-option=(\S+)/.exec(line)?.[1]));
    };
    expect(await started({ kind: "lease", form: "no-router" })).toEqual([["option:router"], ["option:router,10.0.0.2"]]);
    expect(await started({ kind: "lease", form: "dead-router" })).toEqual([["option:router,10.0.255.254"], ["option:router,10.0.0.2"]]);
    const { off } = await commandsOf({ kind: "lease", form: "no-router" });
    // the server of the fault stops first, and the client puts the good lease on its interface last
    expect(off.filter((line) => /kill|ip -4/.test(line))).toEqual([
      "dhcp: kill -TERM 41",
      "services: ip -4 addr flush dev eth0",
      "services: ip -4 addr replace 10.0.0.3/16 dev eth0",
      "services: ip -4 route replace default via 10.0.0.2 dev eth0",
    ]);
    const { acts, log } = labOf({ lease: NO_LEASE });
    await acts.applyFault({ kind: "lease", form: "silent" });
    expect(log.some((line) => /dnsmasq|addr replace/.test(line))).toBe(false);
  });

  it("throws when the client does not have the outcome of the form of its lease", async () => {
    await expect(takeLease(labOf({ lease: NO_LEASE }).places, "eth0", "good")).rejects.toThrow("the client got no lease from a DHCP server of the form good");
    await expect(takeLease(labOf().places, "eth0", "silent")).rejects.toThrow("the client got the address 10.0.0.3");
  });

  it("takes the route of IPv6 away, or starts a false router and waits until the client has its route", async () => {
    const route = "default via fd00::2 dev eth0 metric 2048";
    expect(await commandsOf({ kind: "ipv6", form: "no-route" })).toEqual({ on: [`client: ip -6 route del ${route}`], off: [`client: ip -6 route replace ${route}`] });
    const { on, off } = await commandsOf({ kind: "ipv6", form: "false-router" });
    expect(on.at(-2)).toMatch(/^notices: radvd --config=\/opt\/services\/radvd.conf /);
    expect(off).toContain("notices: kill -TERM 42");
    // the last command of each act is the look that found the wanted state
    expect([on.at(-1), off.at(-1)]).toEqual(["services: ip -6 route show default proto ra", "services: ip -6 route show default proto ra"]);
  });

  it("moves the clock of the client by the offset, and back to 0", async () => {
    const { acts, offsets } = labOf();
    const fault: HostFault = { kind: "clock", offset: { value: -3, unit: "s" } };
    await acts.applyFault(fault);
    await acts.liftFault(fault);
    expect(offsets).toEqual([-3_000_000_000n, 0n]);
  });

  it("lowers the signal of the radio of the client, and brings the good access point back", async () => {
    const { on, off } = await commandsOf({ kind: "radio", fault: { form: "weak", signal: -85 } });
    expect(on[0]).toBe("signal -85");
    // a weak signal changes no setting of the access point, and the good state starts it again
    expect([on, off].map((commands) => commands.some((line) => line.startsWith("ap: hostapd")))).toEqual([false, true]);
    expect(off[0]).toBe("signal -50");
  });

  it("names the kind of the fault for each part that a lab does not have", async () => {
    const missing: ReadonlyArray<readonly [HostFault, ReadonlyArray<keyof HostPlaces>]> = [
      [{ kind: "lease", form: "silent" }, ["services", "dhcp"]],
      [{ kind: "ipv6", form: "no-route" }, ["route6"]],
      [{ kind: "ipv6", form: "false-router" }, ["notices", "services"]],
      [{ kind: "clock", offset: { value: 1, unit: "s" } }, ["clock"]],
      [{ kind: "radio", fault: { form: "refused" } }, ["services", "radio"]],
    ];
    for (const [fault, parts] of missing) {
      const message = `the lab has no part for the host fault ${fault.kind}: `;
      // a lab with no host part at all gives the same error as a lab with one part less
      await expect(labOf({ host: false }).acts.applyFault(fault), fault.kind).rejects.toThrow(message);
      for (const part of parts) await expect(labOf({ without: [part] }).acts.applyFault(fault), `${fault.kind} with no ${part}`).rejects.toThrow(message);
    }
  });

  it("reads the time of the kernel from its list of timers, and takes no time of 0", async () => {
    const [program, script, file] = CLOCK_COMMAND;
    expect(file).toBe("/proc/timer_list");
    const dir = mkdtempSync(join(tmpdir(), "harness-timers-"));
    try {
      const list = join(dir, "timer_list");
      writeFileSync(list, "Timer List Version: v0.9\nHRTIMER_MAX_CLOCK_BASES: 8\nnow at 5218360442 nsecs\n\ncpu: 0\n now at 7 nsecs\nnow at 9 nsecs\n");
      expect(execFileSync(program!, [script!, list], { encoding: "utf8" })).toBe("5218360442\n");
    } finally {
      rmSync(dir, { recursive: true });
    }
    for (const clock of ["0", "-1"]) await expect(labOf({ clock }).acts.applyFault({ kind: "link-down" }), clock).rejects.toThrow("gives no time of the kernel");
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
  afterEach(() => {
    delete timer.early;
    vi.restoreAllMocks();
  });

  it("waits again after a timer that is early, and does not wait for a time that passed", async () => {
    let now = 5000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const waits: number[] = [];
    timer.early = (ms) => {
      waits.push(ms);
      // the first timer stops at half of its time
      now += waits.length === 1 ? ms / 2 : ms;
    };
    const s = (value: number) => ({ value, unit: "s" as const });
    const faults: TimedFault[] = [
      { fault: { kind: "link-down" }, start: s(0), end: s(8) },
      { fault: { kind: "sibling", sibling: "twin", fault: "silence" }, start: s(8), end: s(9) },
    ];
    await playFaults(labOf().acts, faults);
    expect(waits).toEqual([8000, 4000, 1000]);
  });

  it("does not end a fault again that ended before the error", async () => {
    const ms = (value: number) => ({ value, unit: "ms" as const });
    const lifted: string[] = [];
    const acts = {
      applyFault: async (fault: HostFault) => (fault.kind === "clock" ? Promise.reject(new Error("no clock")) : { t0: 1, t1: 2 }),
      liftFault: async (fault: HostFault) => {
        lifted.push(fault.kind);
        return { t0: 3, t1: 4 };
      },
    };
    const faults: TimedFault[] = [
      { fault: { kind: "link-down" }, start: ms(0), end: ms(1) },
      { fault: { kind: "clock", offset: ms(9) }, start: ms(2), end: ms(3) },
    ];
    await expect(playFaults(acts, faults)).rejects.toThrow("no clock");
    expect(lifted).toEqual(["link-down", "clock"]);
  });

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
      expect(performance.now() - started).toBeGreaterThanOrEqual(edge.at * 1000);
      reads.push(`${edge.fault.kind} ${edge.state} after ${log.at(-1)!.split(" ").slice(1, 5).join(" ")}`);
    });
    expect(reads).toEqual(["link-down on after ip link set dev", "link-down off after ip -6 route replace", "ipv6 on after ip -6 route del", "ipv6 off after ip -6 route replace"]);
    expect(played.map(({ t0, t1 }) => [t0, t1])).toEqual([[1, 2], [3, 4], [5, 6], [7, 8]]);
    expect(await playFaults(acts, [])).toEqual([]);
  });

  it("ends each fault that is on when a read throws, and gives the error of a repair that fails", async () => {
    const at = (value: number) => ({ value, unit: "ms" as const });
    const faults: TimedFault[] = [
      { fault: { kind: "link-down" }, start: at(0), end: at(60_000) },
      { fault: { kind: "sibling", sibling: "twin", fault: "silence" }, start: at(1), end: at(60_000) },
    ];
    const broken = new Error("the tool stopped");
    const onEdge = async ({ fault }: { fault: HostFault }) => {
      if (fault.kind === "sibling") throw broken;
    };
    const { acts, log } = labOf();
    await expect(playFaults(acts, faults, onEdge)).rejects.toBe(broken);
    expect(log).toContain("client: ip link set dev eth0 up");
    expect(log).toContain(`twin: ${INJECT} clear-silence`);
    const stuck = { ...acts, liftFault: async (fault: HostFault) => (fault.kind === "sibling" ? Promise.reject(new Error("no sidecar")) : acts.liftFault(fault)) };
    const error = await playFaults(stuck, faults, onEdge).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).message).toBe("the play of the faults stopped, and 1 of them did not end: the tool stopped");
    expect((error as AggregateError).cause).toBe(broken);
    expect((error as AggregateError).errors.map(String)).toEqual(["Error: the tool stopped", "Error: no sidecar"]);
  });
});
